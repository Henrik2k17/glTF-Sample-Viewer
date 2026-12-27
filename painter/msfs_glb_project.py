"""Substance 3D Painter plugin: creates a project from a GLB of the viewer's "Export for Painter".

Painter's own glTF import assigns all textures, but ignores transparency (checked with 12.2): every
texture set gets an opaque shader, and the base colour is mixed towards white where it is
transparent. This plugin creates the project and then gives the transparent materials
- a shader that shows their opacity, blending MSFS decals like the simulator does,
- their base colour without the alpha channel; the opacity channel stays as imported.
"""

import json
import os
import re
import shutil
import struct
import tempfile

from PySide6 import QtGui, QtWidgets

import substance_painter.event as event
import substance_painter.js as js
import substance_painter.layerstack as layerstack
import substance_painter.logging as log
import substance_painter.project as project
import substance_painter.resource as resource
import substance_painter.textureset as textureset
import substance_painter.ui as ui

TITLE = "New project from MSFS GLB"
# the fill layer Painter creates, "Imported textures (transformed)" with UV transforms
IMPORTED_LAYER = "Imported textures"

# folder: images imported into the open project. Painter reads them late, at the latest when the
# project is saved for the first time, so they stay until it is closed.
_state = {"action": None, "glb": None, "folder": None}

ALPHA_TEST_SHADER = "pbr-metal-rough-with-alpha-test"  # Painter's own

# MSFS blends the channels of a geometry decal separately. As in the viewer, the decal's colour
# covers the surface by opacity * color weight, and its normal map relights the surface below it.
DECAL_SHADER = """
import lib-pbr.glsl
import lib-bent-normal.glsl
import lib-emissive.glsl
import lib-utils.glsl

//: state cull_face off
//: state blend add_multiply

//: param auto channel_basecolor
uniform SamplerSparse basecolor_tex;
//: param auto channel_roughness
uniform SamplerSparse roughness_tex;
//: param auto channel_metallic
uniform SamplerSparse metallic_tex;
//: param auto channel_opacity
uniform SamplerSparse opacity_tex;

//: param custom {
//:   "default": 1.0, "min": 0.0, "max": 1.0, "label": "Color weight", "group": "MSFS decal",
//:   "description": "How much the decal's color covers the surface. 0: it only adds its normal map."
//: }
uniform float decal_color;
//: param custom {
//:   "default": 0.0, "min": 0.0, "max": 1.0, "label": "Normal weight", "group": "MSFS decal",
//:   "description": "How much the decal's normal map changes the lighting of the surface below it."
//: }
uniform float decal_normal;

float luminance(vec3 color) {
    return dot(color, vec3(0.2126, 0.7152, 0.0722));
}

void shade(V2F inputs) {
    float opacity = getOpacity(opacity_tex, inputs.sparse_coord);
    float roughness = getRoughness(roughness_tex, inputs.sparse_coord);
    float metallic = getMetallic(metallic_tex, inputs.sparse_coord);
    vec3 baseColor = getBaseColor(basecolor_tex, inputs.sparse_coord);
    float occlusion = getAO(inputs.sparse_coord, true, use_bent_normal) * getShadowFactor();
    LocalVectors vectors = computeLocalFrame(inputs);

    // Painter sorts a limited number of transparent layers per pixel: leave out invisible ones.
    // After the texture reads, which need the derivatives.
    if (opacity < 0.004) discard;

    float weight = opacity * decal_color;
    float below = luminance(envIrradiance(normalize(inputs.normal)));
    float relight = below > 1e-4 ? luminance(envIrradiance(vectors.normal)) / below : 1.0;
    relight = mix(1.0, relight, opacity * decal_normal);

    alphaOutput(weight);  // Painter merges stacked layers with it
    emissiveColorOutput(weight * pbrComputeEmissive(emissive_tex, inputs.sparse_coord));
    diffuseShadingOutput(weight * occlusion
        * pbrComputeDiffuse(vectors.normal, generateDiffuseColor(baseColor, metallic)));
    specularShadingOutput(weight * specularOcclusionCorrection(occlusion, metallic, roughness)
        * pbrComputeSpecular(vectors, generateSpecularColor(0.5, baseColor, metallic), roughness));
    color1Output(vec4(vec3((1.0 - weight) * relight), 1.0));
}
"""


class Glb:
    """The JSON and the images of a GLB file."""

    def __init__(self, path):
        self.path = path
        with open(path, "rb") as file:
            magic, _, _, length, kind = struct.unpack("<4sIIII", file.read(20))
            if magic != b"glTF" or kind != 0x4E4F534A:
                raise ValueError("This is not a GLB file.")
            self.json = json.loads(file.read(length))
        self.binary_offset = 20 + length + 8

    def base_color_image(self, material):
        """Index of the material's base colour image, None without one."""
        texture = material.get("pbrMetallicRoughness", {}).get("baseColorTexture")
        return None if texture is None else self.json["textures"][texture["index"]].get("source")

    def read_image(self, index):
        view = self.json["bufferViews"][self.json["images"][index]["bufferView"]]
        with open(self.path, "rb") as file:
            file.seek(self.binary_offset + view.get("byteOffset", 0))
            return QtGui.QImage.fromData(file.read(view["byteLength"]))


def fix_base_colors(glb, folder):
    """Replaces the base colour of materials with transparency. Returns how many were changed."""
    texture_sets = {texture_set.name: texture_set for texture_set in textureset.all_texture_sets()}
    resources = {}  # image index -> imported resource, None for images without alpha
    changed = 0
    with layerstack.ScopedModification(TITLE):
        for material in glb.json.get("materials", []):
            index = glb.base_color_image(material)
            texture_set = texture_sets.get(material.get("name"))
            if index is None or texture_set is None:
                continue
            if index not in resources:
                resources[index] = import_without_alpha(glb, index, folder)
            if resources[index] is None:
                continue
            for layer in layerstack.get_root_layer_nodes(texture_set.all_stacks()[0]):
                if layer.get_name().startswith(IMPORTED_LAYER):
                    layer.set_source(textureset.ChannelType.BaseColor, resources[index].identifier())
                    changed += 1
                    break
    return changed


def assign_shaders(glb, folder):
    """Gives transparent materials a shader that shows it. Returns how many were changed."""
    # Painter creates one shader instance per texture set, labelled like it
    instances = {item["label"]: item["id"] for item in js.evaluate("alg.shaders.instances()")}
    urls = {}  # alpha mode -> shader URL
    changed = 0
    for material in glb.json.get("materials", []):
        mode = material.get("alphaMode", "OPAQUE")
        shader_id = instances.get(material.get("name"))
        if mode == "OPAQUE" or shader_id is None:
            continue
        if mode not in urls:
            urls[mode] = alpha_test_shader() if mode == "MASK" else import_decal_shader(folder)
        if mode == "MASK":
            parameters = {"alpha_threshold": material.get("alphaCutoff", 0.5)}
        else:
            decal = material.get("extras", {}).get("msfsDecal", {"color": 1, "normal": 0})
            parameters = {"decal_color": decal["color"], "decal_normal": decal["normal"]}
        js.evaluate(f"alg.shaders.updateShaderInstance({shader_id}, {json.dumps(urls[mode])})")
        js.evaluate(f"alg.shaders.setParameters({shader_id}, {json.dumps(parameters)})")
        changed += 1
    return changed


def alpha_test_shader():
    for shader in resource.search(f"u:shader n:{ALPHA_TEST_SHADER}"):
        if shader.identifier().name == ALPHA_TEST_SHADER:
            return shader.identifier().url()
    raise LookupError(f"Painter's shader {ALPHA_TEST_SHADER} was not found.")


def import_decal_shader(folder):
    path = os.path.join(folder, "msfs-decal.glsl")
    with open(path, "w", encoding="utf-8") as file:
        file.write(DECAL_SHADER)
    return resource.import_project_resource(path, resource.Usage.SHADER).identifier().url()


def import_without_alpha(glb, index, folder):
    image = glb.read_image(index)
    if not image.hasAlphaChannel():
        return None
    name = re.sub(r"[^\w.-]", "_", glb.json["images"][index].get("name") or "texture")
    path = os.path.join(folder, f"{name}_{index}_color.png")
    if not image.convertToFormat(QtGui.QImage.Format_RGB888).save(path):
        raise OSError(f"Could not write {path}")
    return resource.import_project_resource(path, resource.Usage.TEXTURE)


def create_project(path):
    """Creates the project; on_edition_entered finishes it once Painter has loaded the mesh."""
    glb = Glb(path)
    settings = project.Settings(normal_map_format=project.NormalMapFormat.OpenGL)
    project.create(mesh_file_path=path, settings=settings)
    _state["glb"] = glb


def on_edition_entered(_event):
    glb, _state["glb"] = _state["glb"], None
    if glb is None:
        return  # a project not created by this plugin
    try:
        _state["folder"] = tempfile.mkdtemp(prefix="msfs_glb_project_")
        changed = fix_base_colors(glb, _state["folder"])
        shaders = assign_shaders(glb, _state["folder"])
        log.info(f"{TITLE}: {shaders} transparent materials, {changed} base colors corrected.")
    except Exception as error:  # the project itself is usable
        show_error(f"Transparent materials could not be set up.\n\n{error}")


def on_project_closed(_event):
    folder, _state["folder"] = _state["folder"], None
    if folder is not None:
        shutil.rmtree(folder, ignore_errors=True)


def show_error(text):
    log.error(f"{TITLE}: {text}")
    QtWidgets.QMessageBox.warning(ui.get_main_window(), TITLE, text)


def on_action():
    if project.is_open():
        show_error("Save and close the open project first.")
        return
    path, _ = QtWidgets.QFileDialog.getOpenFileName(
        ui.get_main_window(), TITLE, "", "glTF binary (*.glb)"
    )
    if not path:
        return
    try:
        create_project(path)
    except Exception as error:
        show_error(f"The project could not be created.\n\n{error}")


def start_plugin():
    _state["action"] = QtGui.QAction(f"{TITLE}...", triggered=on_action)
    ui.add_action(ui.ApplicationMenu.File, _state["action"])
    event.DISPATCHER.connect_strong(event.ProjectEditionEntered, on_edition_entered)
    event.DISPATCHER.connect_strong(event.ProjectClosed, on_project_closed)


def close_plugin():
    event.DISPATCHER.disconnect(event.ProjectEditionEntered, on_edition_entered)
    event.DISPATCHER.disconnect(event.ProjectClosed, on_project_closed)
    ui.delete_ui_element(_state["action"])
    _state["action"] = None


if __name__ == "__main__":
    start_plugin()
