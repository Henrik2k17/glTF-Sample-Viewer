"""Substance 3D Painter plugin: creates a project from a GLB of the viewer's "Export for Painter".

Painter's own glTF import assigns all textures, but ignores transparency (checked with 12.2): every
texture set gets an opaque shader, and the base colour is mixed towards white where it is
transparent. This plugin creates the project and then gives the transparent materials
- a shader that shows their opacity, blending MSFS decals like the simulator does,
- their base colour without the alpha channel; the opacity channel stays as imported.

Materials the viewer combined into a UDIM arrive as one material without textures, which lists the
original materials per tile (extras.msfsTiles). The plugin gives its texture set their textures.

"Export MSFS textures" writes the textures back under the names of the files they came from.
"""

import contextlib
import filecmp
import json
import os
import re
import shutil
import struct
import tempfile

from PySide6 import QtCore, QtGui, QtWidgets

import substance_painter.application as application
import substance_painter.colormanagement as colormanagement
import substance_painter.event as event
import substance_painter.export as export
import substance_painter.js as js
import substance_painter.layerstack as layerstack
import substance_painter.logging as log
import substance_painter.project as project
import substance_painter.resource as resource
import substance_painter.textureset as textureset
import substance_painter.ui as ui

TITLE = "New project from MSFS GLB"
EXPORT_TITLE = "Export MSFS textures"
# the fill layer Painter creates, "Imported textures (transformed)" with UV transforms
IMPORTED_LAYER = "Imported textures"

# folder: images imported into the open project. Painter reads them late, at the latest when the
# project is saved for the first time, so they stay until it is closed.
_state = {"actions": [], "glb": None, "folder": None}

# What to export: label -> key of the texture's slot (see texture_maps), None for all
EXPORT_KINDS = {"ALL": None, "ALBD": "baseColor", "COMP": "comp", "NORM": "normal"}
EXPORT_RESOLUTIONS = (512, 1024, 2048, 4096, 8192)
MAX_TEXTURE_SET_WIDTH = 4096  # Painter's limit; only files can be larger
PADDING_PER_PIXEL = 16 / 8192  # of a texture's width, as in PMDG's own textures
MIN_PADDING = 4  # one block of a compressed texture

# Layers and effects that show a material's color factors. The sim applies those itself, so they
# are hidden while textures are exported.
TINT_LAYER = "Material tint"
IMPORTED_TINT_EFFECT = "Multiply factors"  # Painter's own

Channel = textureset.ChannelType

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

    def image_index(self, texture):
        """Index of the image of a texture info, None without one."""
        return None if texture is None else self.json["textures"][texture["index"]].get("source")

    def base_color_image(self, material):
        return self.image_index(material.get("pbrMetallicRoughness", {}).get("baseColorTexture"))

    def image_bytes(self, index):
        view = self.json["bufferViews"][self.json["images"][index]["bufferView"]]
        with open(self.path, "rb") as file:
            file.seek(self.binary_offset + view.get("byteOffset", 0))
            return file.read(view["byteLength"])

    def read_image(self, index):
        return QtGui.QImage.fromData(self.image_bytes(index))

    def udim_materials(self):
        return [m for m in self.json.get("materials", []) if "msfsTiles" in m.get("extras", {})]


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


class TileTextures:
    """Writes the textures of a UDIM's tiles as image sequences, one per channel."""

    def __init__(self, glb, name, folder):
        self.glb = glb
        self.path = os.path.join(folder, re.sub(r"[^\w-]", "_", name))
        self.first = {}  # channel -> a file of its sequence

    def file(self, channel, udim):
        path = f"{self.path}_{channel.name}.{udim}.png"
        self.first.setdefault(channel, path)
        return path

    def constant(self, channel, udim, values):
        image = QtGui.QImage(8, 8, QtGui.QImage.Format_RGB888)
        image.fill(QtGui.QColor.fromRgbF(*values))
        self.save(image, channel, udim)

    def copy(self, channel, udim, index):
        with open(self.file(channel, udim), "wb") as file:
            file.write(self.glb.image_bytes(index))

    def plane(self, channel, udim, image, component):
        """One component (0-3: RGBA) of an RGBA8888 image as a grey image."""
        width, height = image.width(), image.height()
        data = bytes(image.constBits())[component::4]
        self.save(
            QtGui.QImage(data, width, height, width, QtGui.QImage.Format_Grayscale8), channel, udim
        )

    def save(self, image, channel, udim):
        path = self.file(channel, udim)
        if not image.save(path, "PNG", 80):  # little compression: Painter reads it once
            raise OSError(f"Could not write {path}")


def fill_udim(glb, udim_material, texture_set, folder):
    """Gives the texture set of a UDIM the textures of its materials, as Painter's import does."""
    stack = texture_set.all_stacks()[0]
    tiles = udim_material["extras"]["msfsTiles"]
    materials = [tile["material"] for tile in tiles]
    channels = [Channel.BaseColor, Channel.Roughness, Channel.Metallic]
    if any("normalTexture" in material for material in materials):
        channels.append(Channel.Normal)
    if any("occlusionTexture" in material for material in materials):
        channels.append(Channel.AO)
    if any(any(material.get("emissiveFactor", [])) for material in materials):
        channels.append(Channel.Emissive)
    if udim_material.get("alphaMode", "OPAQUE") != "OPAQUE":
        channels.append(Channel.Opacity)

    textures = TileTextures(glb, udim_material["name"], folder)
    tints = []  # (uv tile, material name, {channel: factors})
    resolutions = {}
    for tile in tiles:
        udim, material = tile["udim"], tile["material"]
        uv_tile = texture_set.uv_tile((udim - 1001) % 10, (udim - 1001) // 10)
        size, tint = write_tile(textures, udim, material, channels)
        resolutions[uv_tile] = textureset.Resolution(size, size)
        if tint:
            tints.append((uv_tile, material["name"], tint))
        name_tile(uv_tile, material)
    texture_set.set_resolution(max(resolutions.values(), key=lambda size: size.width))
    texture_set.set_uvtiles_resolution(resolutions)

    for channel, channel_format in (
        (Channel.AO, textureset.ChannelFormat.L8),
        (Channel.Opacity, textureset.ChannelFormat.L8),
        (Channel.Normal, textureset.ChannelFormat.RGB16F),
        (Channel.Emissive, textureset.ChannelFormat.sRGB8),
    ):
        if channel in channels and not stack.has_channel(channel):
            stack.add_channel(channel, channel_format)

    for node in layerstack.get_root_layer_nodes(stack):
        if node.get_name().startswith("Imported"):  # the UDIM material's own, white
            layerstack.delete_node(node)
    layer = insert_fill_below_paint(stack, IMPORTED_LAYER, channels)
    for channel in channels:
        sequence = resource.import_project_resource(textures.first[channel], resource.Usage.TEXTURE)
        source = layer.set_source(channel, sequence.identifier())
        if channel == Channel.Normal:  # taken for DirectX otherwise
            source.set_color_space(colormanagement.NormalColorSpace.NormalXYZRight)
    for uv_tile, name, tint in tints:
        insert_tint(layer, uv_tile, name, tint)


def write_tile(textures, udim, material, channels):
    """Returns the size of the tile's textures and the factors to multiply them with."""
    glb = textures.glb
    pbr = material["pbrMetallicRoughness"]
    *color, alpha = pbr.get("baseColorFactor", [1, 1, 1, 1])
    roughness, metallic = pbr.get("roughnessFactor", 1), pbr.get("metallicFactor", 1)
    emissive = material.get("emissiveFactor", [0, 0, 0])
    sizes = [128]
    tint = {}

    def constant_or_tint(channel, factors, has_texture):
        if channel not in channels:
            return
        if not has_texture:
            textures.constant(channel, udim, factors)
        elif any(factor != 1 for factor in factors):
            tint[channel] = factors

    def read(index):
        image = glb.read_image(index).convertToFormat(QtGui.QImage.Format_RGBA8888)
        sizes.append(max(image.width(), image.height()))
        return image

    index = glb.base_color_image(material)
    if index is not None:
        image = read(index)
        if Channel.Opacity in channels:
            textures.save(
                image.convertToFormat(QtGui.QImage.Format_RGB888), Channel.BaseColor, udim
            )
            textures.plane(Channel.Opacity, udim, image, 3)
        else:
            textures.copy(Channel.BaseColor, udim, index)
    constant_or_tint(Channel.BaseColor, color, index is not None)
    constant_or_tint(Channel.Opacity, [alpha] * 3, index is not None)

    index = glb.image_index(pbr.get("metallicRoughnessTexture"))
    comp = None if index is None else read(index)
    if comp is not None:
        textures.plane(Channel.Roughness, udim, comp, 1)
        textures.plane(Channel.Metallic, udim, comp, 2)
    constant_or_tint(Channel.Roughness, [roughness] * 3, comp is not None)
    constant_or_tint(Channel.Metallic, [metallic] * 3, comp is not None)

    if Channel.AO in channels:
        occlusion = glb.image_index(material.get("occlusionTexture"))
        if occlusion is None:
            textures.constant(Channel.AO, udim, [1, 1, 1])
        else:
            textures.plane(Channel.AO, udim, comp if occlusion == index else read(occlusion), 0)

    if Channel.Normal in channels:
        index = glb.image_index(material.get("normalTexture"))
        if index is None:
            textures.constant(Channel.Normal, udim, [128 / 255, 128 / 255, 1])
        else:
            textures.copy(Channel.Normal, udim, index)

    index = glb.image_index(material.get("emissiveTexture"))
    if index is not None and Channel.Emissive in channels:
        textures.copy(Channel.Emissive, udim, index)
    constant_or_tint(Channel.Emissive, emissive, index is not None)

    size = max(sizes)
    return min(1 << (size - 1).bit_length(), MAX_TEXTURE_SET_WIDTH), tint


def name_tile(uv_tile, material):
    """Names the tile after its textures, for export presets with $uvTileName."""
    names = list(msfs_texture_names(material).values())
    prefix = os.path.commonprefix(names) if len(names) > 1 else ""
    try:
        uv_tile.name = prefix.rstrip("_-. ") or material["name"]
        uv_tile.description = material["name"]
    except ValueError:  # the name is taken by another tile or has reserved characters
        pass


def insert_fill_below_paint(stack, name, channels):
    nodes = layerstack.get_root_layer_nodes(stack)
    if nodes:
        position = layerstack.InsertPosition.below_node(nodes[-1])
    else:
        position = layerstack.InsertPosition.from_textureset_stack(stack)
    layer = layerstack.insert_fill(position)
    layer.set_name(name)
    layer.active_channels = set(channels)
    return layer


def insert_tint(layer, uv_tile, name, tint):
    """A layer above the textures that multiplies one tile with its material's factors."""
    node = layerstack.insert_fill(layerstack.InsertPosition.above_node(layer))
    node.set_name(f"{TINT_LAYER} {name} (not exported)")
    node.active_channels = set(tint)
    node.set_geometry_mask(layerstack.GeometryMaskUVTilesParams(uv_tiles=[uv_tile]))
    for channel, factors in tint.items():
        node.set_source(channel, colormanagement.Color(*factors))
        node.set_blending_mode(layerstack.BlendingMode.Multiply, channel)


def msfs_texture_names(material):
    names = material.get("extras", {}).get("msfsTextures", {})
    return {key: name for key, name in names.items() if isinstance(name, str)}


def remember_textures(glb):
    """Stores in the project which texture files its texture sets and tiles came from."""
    entries = []
    for material in glb.json.get("materials", []):
        tiles = material.get("extras", {}).get("msfsTiles", [{"udim": None, "material": material}])
        for tile in tiles:
            original = tile["material"]
            names = msfs_texture_names(original)
            if not names:
                continue
            entries.append(
                {
                    "textureSet": material["name"],
                    "udim": tile["udim"],
                    "names": names,
                    "directX": original["extras"]["msfsTextures"].get("directX", True),
                    "alpha": original.get("alphaMode", "OPAQUE") != "OPAQUE",
                }
            )
    project.Metadata("msfs_glb_project").set("textures", json.dumps(entries))


def texture_maps(entry, stack):
    """Export maps of a texture set or tile, in the channel layout of the MSFS textures."""

    def source(channel, name, components):
        if channel is not None and not stack.has_channel(channel):
            return None
        kind = "documentMap" if channel is not None else "defaultMap"
        return [{"srcMapType": kind, "srcMapName": name, "srcChannel": c} for c in components]

    occlusion = source(Channel.AO, "ambientOcclusion", "L") or source(None, "white", "R")
    roughness = source(Channel.Roughness, "roughness", "L")
    metallic = source(Channel.Metallic, "metallic", "L")
    color = source(Channel.BaseColor, "basecolor", "RGB")
    if color and entry["alpha"]:
        color += source(Channel.Opacity, "opacity", "L") or source(None, "white", "R")
    normal = "Normal_DirectX" if entry["directX"] else "Normal_OpenGL"
    layouts = {
        "baseColor": color,
        "comp": occlusion + roughness + metallic if roughness and metallic else None,
        "normal": [
            {"srcMapType": "virtualMap", "srcMapName": normal, "srcChannel": c} for c in "RGB"
        ],
        "emissive": source(Channel.Emissive, "emissive", "RGB"),
    }
    parameters = {
        "fileFormat": "png",
        "bitDepth": "8",
        "dithering": False,
        # The original outside of the UV islands too: hidden parts may use it. What was painted at
        # the border of an island is padded afterwards, see pad_painted_borders.
        "paddingAlgorithm": "passthrough",
    }
    return {
        entry["names"][key]: {
            "fileName": entry["names"][key],
            "channels": [{"destChannel": d, **c} for d, c in zip("RGBA", channels)],
            "parameters": parameters,
        }
        for key, channels in layouts.items()
        if channels and key in entry["names"]
    }


def export_config(entries, folder):
    """
    Returns the export configuration and the textures several materials share: name -> (texture
    set that writes it, all texture sets that use it).
    """
    texture_sets = {item.original_name: item for item in textureset.all_texture_sets()}
    config = {
        "exportPath": folder,
        "exportShaderParams": False,
        "exportPresets": [],
        "exportList": [],
    }
    users = {}  # lower case name -> texture sets, the first one writes it
    shared = {}
    # Transparent materials first: only they have the alpha of a texture shared with opaque ones
    for entry in sorted(entries, key=lambda entry: not entry["alpha"]):
        texture_set = texture_sets.get(entry["textureSet"])
        if texture_set is None:
            continue
        maps = []
        for name, export_map in texture_maps(entry, texture_set.all_stacks()[0]).items():
            sets = users.setdefault(name.lower(), [])
            if sets:
                shared[name] = (sets[0], sets)
            else:
                maps.append(export_map)
            sets.append(texture_set.name)
        if not maps:
            continue
        preset = f"msfs{len(config['exportPresets'])}"
        config["exportPresets"].append({"name": preset, "maps": maps})
        item = {"rootPath": texture_set.name, "exportPreset": preset}
        if entry["udim"] is not None:
            tile = entry["udim"] - 1001
            item["filter"] = {"uvTiles": [[tile % 10, tile // 10]]}
        config["exportList"].append(item)
    return config, shared


def keep_textures(config, names):
    """Leaves only the textures with these names in the export configuration."""
    presets = [
        {**preset, "maps": [m for m in preset["maps"] if m["fileName"] in names]}
        for preset in config["exportPresets"]
    ]
    presets = [preset for preset in presets if preset["maps"]]
    left = {preset["name"] for preset in presets}
    items = [item for item in config["exportList"] if item["exportPreset"] in left]
    return {**config, "exportPresets": presets, "exportList": items}


def tint_nodes():
    """Visible layers and effects that apply material factors."""
    for texture_set in textureset.all_texture_sets():
        for layer in layerstack.get_root_layer_nodes(texture_set.all_stacks()[0]):
            if layer.get_name().startswith(TINT_LAYER):
                nodes = [layer]
            elif layer.get_name().startswith(IMPORTED_LAYER):
                nodes = [e for e in layer.content_effects() if e.get_name() == IMPORTED_TINT_EFFECT]
            else:
                nodes = []
            yield from (node for node in nodes if node.is_visible())


@contextlib.contextmanager
def hidden(nodes):
    """Hides visible layers or effects for a while."""
    try:
        for node in nodes:
            node.set_visible(False)
        yield
    finally:
        for node in nodes:
            node.set_visible(True)


def export_textures(config, widths):
    """
    widths: texture set name -> width of its files; the others have the resolution of their
    texture set or tile. Returns the files written and the messages of failed exports.
    """
    files, problems = [], []
    engine_enabled = application.engine_computations_status()
    try:
        with hidden(list(tint_nodes())):
            application.enable_engine_computations(False)  # no viewport updates in between
            for texture_set in textureset.all_texture_sets():
                items = [i for i in config["exportList"] if i["rootPath"] == texture_set.name]
                if items:
                    part = {**config, "exportList": items}
                    result = export_texture_set(part, texture_set, widths.get(texture_set.name))
                    files += exported_files(result)
                    if result.status != export.ExportStatus.Success:
                        problems.append(f"{texture_set.name}: {result.message}")
        return files, problems
    finally:
        application.enable_engine_computations(engine_enabled)


def export_texture_set(config, texture_set, width):
    """
    A reopened project only holds the pixels inside of the UV islands, and exports padding
    elsewhere. Other parts of the aircraft may use those areas. Exporting at another resolution
    first makes Painter compute all pixels again. This has to be done for one texture set at a
    time: when many are exported at once, the last ones can have padding again.
    """
    sizes = get_sizes(texture_set)
    paint = paint_layers(texture_set)
    try:
        used = {width, *(size.width for size in sizes.values())}
        set_width(texture_set, next(w for w in (1024, 512, 2048, 256) if w not in used))
        painted = painted_textures(config, paint)
        if width is None:
            set_sizes(texture_set, sizes)
        else:
            set_width(texture_set, min(width, MAX_TEXTURE_SET_WIDTH))
            if width > MAX_TEXTURE_SET_WIDTH:
                size = {"sizeLog2": width.bit_length() - 1}
                config = {**config, "exportParameters": [{"parameters": size}]}
        result = export.export_project_textures(config)
        if painted and result.status == export.ExportStatus.Success:
            width = width or max(size.width for size in sizes.values())
            pad_painted_borders(config, paint, painted, exported_files(result), width)
        return result
    finally:
        set_sizes(texture_set, sizes)


def exported_files(result):
    return [path for paths in result.textures.values() for path in paths]


def paint_layers(texture_set):
    """Visible layers that aren't from the import. Painter adds an empty one to all projects."""
    return [
        layer
        for layer in layerstack.get_root_layer_nodes(texture_set.all_stacks()[0])
        if layer.is_visible() and not layer.get_name().startswith((IMPORTED_LAYER, TINT_LAYER))
    ]


def export_with_and_without(config, paint, folder):
    """Exports twice. Returns file name -> paths with and without the paint, and failed results."""
    folders = [os.path.join(folder, name) for name in ("painted", "original")]
    painted = export.export_project_textures({**config, "exportPath": folders[0]})
    with hidden(paint):
        original = export.export_project_textures({**config, "exportPath": folders[1]})
    failed = [r for r in (painted, original) if r.status != export.ExportStatus.Success]
    names = [os.path.basename(path) for path in exported_files(painted)]
    return {name: [os.path.join(f, name) for f in folders] for name in names}, failed


def painted_textures(config, paint):
    """The names of the textures that differ from the original."""
    with tempfile.TemporaryDirectory(prefix="msfs_glb_export_") as folder:
        files, failed = export_with_and_without(config, paint, folder)
        if failed:  # the actual export will tell
            return set()
        pairs = files.items()
        return {os.path.splitext(n)[0] for n, p in pairs if not filecmp.cmp(*p, shallow=False)}


def pad_painted_borders(config, paint, painted, files, width):
    """
    Continues what was painted at the border of a UV island outside of it. The original there would
    show as a line along the seam. Two more exports, with and without the paint, have Painter's
    padding. They differ where the paint is or continues; only these pixels are replaced.
    """
    maps = {p["name"]: [m["fileName"] for m in p["maps"]] for p in config["exportPresets"]}
    items = []
    for item in config["exportList"]:
        names = [name for name in maps[item["exportPreset"]] if name in painted]
        if names:
            items.append({**item, "filter": {**item.get("filter", {}), "outputMaps": names}})
    padding = {
        "paddingAlgorithm": "color",  # the same color in both exports beyond the distance
        "dilationDistance": max(round(width * PADDING_PER_PIXEL), MIN_PADDING),
    }
    rules = [*config.get("exportParameters", []), {"parameters": padding}]
    config = {**config, "exportList": items, "exportParameters": rules}
    with tempfile.TemporaryDirectory(prefix="msfs_glb_padding_") as folder:
        padded, failed = export_with_and_without(config, paint, folder)
        if failed:
            raise RuntimeError(f"No padding for {', '.join(sorted(painted))}: {failed[0].message}")
        for path in files:
            if os.path.basename(path) in padded:
                replace_differing(path, *padded[os.path.basename(path)])


def replace_differing(path, painted_path, original_path):
    """Replaces the pixels of an image where the painted image differs from the original one."""
    image, painted, original = map(read_pixels, (path, painted_path, original_path))
    pixels, new, old = image.bits(), painted.constBits(), original.constBits()
    stride = image.bytesPerLine()
    # Painter's Python has no numpy. A row as one large number, 32 bits per pixel, is fast too.
    ones = int.from_bytes(b"\1\0\0\0" * image.width(), "little")
    low, high = ones * 0x7FFFFFFF, ones << 31
    changed = False
    for start in range(0, stride * image.height(), stride):
        row = slice(start, start + stride)
        if new[row] == old[row] or new[row] == pixels[row]:
            continue
        before, after = int.from_bytes(pixels[row], "little"), int.from_bytes(new[row], "little")
        difference = after ^ int.from_bytes(old[row], "little")
        differs = (((difference & low) + low) | difference) & high  # the top bit of each pixel
        mask = (differs << 1) - (differs >> 31)  # all bits of each pixel
        pixels[row] = (before ^ ((before ^ after) & mask)).to_bytes(stride, "little")
        changed = True
    if changed and not image.save(path, "PNG", 80):
        raise OSError(f"Could not write {path}")


def read_pixels(path):
    image = QtGui.QImage(path)
    if image.isNull():
        raise OSError(f"Could not read {path}")
    kind = QtGui.QImage.Format_ARGB32 if image.hasAlphaChannel() else QtGui.QImage.Format_RGB32
    return image.convertToFormat(kind)


def get_sizes(texture_set):
    """The resolution of the texture set (key None) and its tiles."""
    tiles = texture_set.all_uv_tiles() if texture_set.has_uv_tiles() else []
    return {None: texture_set.get_resolution(), **{tile: tile.get_resolution() for tile in tiles}}


def set_sizes(texture_set, sizes):
    own = {tile: size for tile, size in sizes.items() if tile and size != sizes[None]}
    texture_set.set_resolution(sizes[None])
    if texture_set.has_uv_tiles():
        texture_set.reset_uvtiles_resolution(texture_set.all_uv_tiles())
        texture_set.set_uvtiles_resolution(own)


def set_width(texture_set, width):
    size = texture_set.get_resolution()
    height = width * size.height // size.width
    set_sizes(texture_set, {None: textureset.Resolution(width, height)})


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
    raise LookupError(
        f"Painter's shader {ALPHA_TEST_SHADER} was not found. If Painter has just started, "
        "wait until it has loaded its library."
    )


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
    if any(m.get("alphaMode") == "MASK" for m in glb.json.get("materials", [])):
        alpha_test_shader()  # fails before there is a project
    workflow = project.ProjectWorkflow
    settings = project.Settings(
        normal_map_format=project.NormalMapFormat.OpenGL,
        project_workflow=workflow.UVTile if glb.udim_materials() else workflow.Default,
    )
    project.create(mesh_file_path=path, settings=settings)
    _state["glb"] = glb


def on_edition_entered(_event):
    glb, _state["glb"] = _state["glb"], None
    if glb is None:
        return  # a project not created by this plugin
    try:
        remember_textures(glb)
        _state["folder"] = tempfile.mkdtemp(prefix="msfs_glb_project_")
        udims = glb.udim_materials()
        with layerstack.ScopedModification(TITLE):
            for material in udims:
                texture_set = textureset.TextureSet.from_name(material["name"])
                fill_udim(glb, material, texture_set, _state["folder"])
        changed = fix_base_colors(glb, _state["folder"])
        shaders = assign_shaders(glb, _state["folder"])
        log.info(
            f"{TITLE}: {len(udims)} UDIMs, {shaders} transparent materials, "
            f"{changed} base colors corrected."
        )
    except Exception as error:  # the project itself is usable
        show_error(f"The materials could not be set up completely.\n\n{error}")


def on_project_closed(_event):
    folder, _state["folder"] = _state["folder"], None
    if folder is not None:
        shutil.rmtree(folder, ignore_errors=True)


def show_error(text, title=TITLE):
    log.error(f"{title}: {text}")
    QtWidgets.QMessageBox.warning(ui.get_main_window(), title, text)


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


class ExportDialog(QtWidgets.QDialog):
    """Asks which textures of which texture sets to export, and the resolution of each set."""

    def __init__(self, texture_sets, widths, skipped, kind):
        super().__init__(ui.get_main_window())
        self.setWindowTitle(EXPORT_TITLE)
        self.checks = {}  # texture set name -> its checkbox
        self.boxes = {}  # texture set name -> its combo box

        rows = QtWidgets.QWidget()
        form = QtWidgets.QFormLayout(rows)
        for texture_set in texture_sets:
            box = QtWidgets.QComboBox()
            box.addItem(f"Same as texture set ({own_resolution(texture_set)})", None)
            for width in EXPORT_RESOLUTIONS:
                box.addItem(str(width), width)
            box.setCurrentIndex(max(box.findData(widths.get(texture_set.name)), 0))
            box.setFocusPolicy(QtCore.Qt.StrongFocus)
            box.wheelEvent = lambda event: event.ignore()  # scrolls the list instead
            self.boxes[texture_set.name] = box
            check = QtWidgets.QCheckBox(texture_set.name.replace("&", "&&"))  # & marks a shortcut
            check.toggled.connect(box.setEnabled)
            check.setChecked(texture_set.name not in skipped)
            box.setEnabled(check.isChecked())
            check.clicked.connect(self.update_selection)
            self.checks[texture_set.name] = check
            form.addRow(check, box)

        scroll = QtWidgets.QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setWidget(rows)

        all_box = QtWidgets.QComboBox()
        all_box.addItems(["Same as texture set", *map(str, EXPORT_RESOLUTIONS)])
        all_box.setPlaceholderText("Choose...")
        all_box.setCurrentIndex(-1)
        all_box.activated.connect(self.set_all)
        self.kind_box = QtWidgets.QComboBox()
        self.kind_box.addItems(list(EXPORT_KINDS))
        self.kind_box.setCurrentIndex(max(self.kind_box.findText(kind), 0))
        all_row = QtWidgets.QFormLayout()
        all_row.addRow("Textures", self.kind_box)
        all_row.addRow("Set all to", all_box)
        self.all_check = QtWidgets.QCheckBox()
        self.all_check.clicked.connect(self.check_all)
        all_row.addRow(self.all_check)

        standard = QtWidgets.QDialogButtonBox.StandardButton
        buttons = QtWidgets.QDialogButtonBox(standard.Ok | standard.Cancel)
        self.ok_button = buttons.button(standard.Ok)
        self.ok_button.setText("Choose folder...")
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)

        layout = QtWidgets.QVBoxLayout(self)
        layout.addLayout(all_row)
        layout.addWidget(scroll)
        layout.addWidget(buttons)
        self.resize(480, 600)
        self.update_selection()

    def check_all(self):
        """Ticks all texture sets, or none if all are ticked."""
        checked = len(self.skipped()) > 0
        for check in self.checks.values():
            check.setChecked(checked)
        self.update_selection()

    def update_selection(self):
        total = len(self.checks)
        count = total - len(self.skipped())
        state = QtCore.Qt.CheckState
        some = state.PartiallyChecked if count > 0 else state.Unchecked
        self.all_check.setCheckState(state.Checked if count == total else some)
        self.all_check.setText(f"All texture sets ({count} of {total} selected)")
        self.ok_button.setEnabled(count > 0)

    def skipped(self):
        """Names of the texture sets that aren't ticked."""
        return [name for name, check in self.checks.items() if not check.isChecked()]

    def set_all(self, index):
        for box in self.boxes.values():
            box.setCurrentIndex(index)

    def widths(self):
        """The chosen widths, without the texture sets that keep their own resolution."""
        chosen = {name: box.currentData() for name, box in self.boxes.items()}
        return {name: width for name, width in chosen.items() if width is not None}


def own_resolution(texture_set):
    sizes = get_sizes(texture_set)
    if len(sizes) > 1:
        del sizes[None]  # only the tiles have textures
    widths = [size.width for size in sizes.values()]
    return " to ".join(str(width) for width in sorted({min(widths), max(widths)}))


def on_export_action():
    metadata = project.Metadata("msfs_glb_project") if project.is_open() else None
    entries = json.loads(metadata and metadata.get("textures") or "[]")
    if not entries:
        show_error(f'Open a project created with "{TITLE}" first.', EXPORT_TITLE)
        return
    config, shared = export_config(entries, "")
    exported = {item["rootPath"] for item in config["exportList"]}
    texture_sets = [item for item in textureset.all_texture_sets() if item.name in exported]
    dialog = ExportDialog(
        texture_sets,
        json.loads(metadata.get("resolutions") or "{}"),
        json.loads(metadata.get("skipped") or "[]"),
        metadata.get("kind") or "ALL",
    )
    if dialog.exec() != QtWidgets.QDialog.DialogCode.Accepted:
        return
    widths = dialog.widths()
    skipped = dialog.skipped()
    metadata.set("resolutions", json.dumps(widths))  # preselected the next time
    metadata.set("skipped", json.dumps(skipped))
    kind = dialog.kind_box.currentText()
    metadata.set("kind", kind)
    # Only now, so that a shared texture is always written from the same texture set: from another
    # one it would replace the painted file with an unpainted one.
    config["exportList"] = [i for i in config["exportList"] if i["rootPath"] not in skipped]
    exported.difference_update(skipped)
    key = EXPORT_KINDS[kind]
    if key is not None:
        names = {entry["names"][key] for entry in entries if key in entry["names"]}
        config = keep_textures(config, names)
        shared = {name: sets for name, sets in shared.items() if name in names}
    if not config["exportList"]:
        text = f"The ticked texture sets have no {kind} textures to write."
        show_error(text + shared_notes(shared, exported), EXPORT_TITLE)
        return
    folder = QtWidgets.QFileDialog.getExistingDirectory(ui.get_main_window(), EXPORT_TITLE)
    if not folder:
        return
    try:
        config["exportPath"] = folder
        files = [f for names in export.list_project_textures(config).values() for f in names]
        existing = [f for f in files if os.path.exists(f)]
        if existing and not confirm(f"Overwrite {len(existing)} textures in\n{folder}?"):
            return
        written, problems = export_textures(config, widths)
        text = "\n\n".join([f"{len(written)} textures written to\n{folder}", *problems])
        text += shared_notes(shared, exported)
        QtWidgets.QMessageBox.information(ui.get_main_window(), EXPORT_TITLE, text)
    except Exception as error:
        show_error(f"The textures could not be exported.\n\n{error}", EXPORT_TITLE)


def shared_notes(shared, exported):
    """What to know about shared textures the exported texture sets use."""
    written, missing = [], []
    for name, (writer, users) in sorted(shared.items()):
        if writer in exported:
            written.append(name)
        elif exported.intersection(users):
            missing.append(f"{name}: tick {writer}")
    text = ""
    if written:
        text += "\n\nUsed by several materials, written from the first one only:\n"
        text += "\n".join(written)
    if missing:
        text += "\n\nNot written, as they belong to a texture set that isn't ticked:\n"
        text += "\n".join(missing)
    return text


def confirm(text):
    buttons = QtWidgets.QMessageBox.StandardButton
    answer = QtWidgets.QMessageBox.question(ui.get_main_window(), EXPORT_TITLE, text)
    return answer == buttons.Yes


def start_plugin():
    for title, callback in ((TITLE, on_action), (EXPORT_TITLE, on_export_action)):
        action = QtGui.QAction(f"{title}...", triggered=callback)
        ui.add_action(ui.ApplicationMenu.File, action)
        _state["actions"].append(action)
    event.DISPATCHER.connect_strong(event.ProjectEditionEntered, on_edition_entered)
    event.DISPATCHER.connect_strong(event.ProjectClosed, on_project_closed)


def close_plugin():
    event.DISPATCHER.disconnect(event.ProjectEditionEntered, on_edition_entered)
    event.DISPATCHER.disconnect(event.ProjectClosed, on_project_closed)
    for action in _state["actions"]:
        ui.delete_ui_element(action)
    _state["actions"].clear()


if __name__ == "__main__":
    start_plugin()
