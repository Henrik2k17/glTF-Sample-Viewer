# MSFS GLB projects in Substance 3D Painter

`msfs_glb_project.py` is a plugin for Substance 3D Painter (tested with 12.2). It creates a project
from a GLB saved with **Export for Substance Painter** on the viewer's Liveries tab, with one texture
set per material or UDIM and all PBR textures assigned. It also exports the painted textures under
their original names.

## Install

1. Copy `msfs_glb_project.py` to `Documents/Adobe/Adobe Substance 3D Painter/python/plugins`.
2. Start Painter and enable *msfs_glb_project* in the *Python* menu.

## Use

1. In the viewer, load a model and hide the parts you don't want to paint. Then choose
   *Open export workspace* on the Liveries tab. It opens in a browser tab of its own with the parts,
   pose and view shown at that moment. Combine materials there if you like (see below) and export.
   The workspace also has tools to change the model first, see *Tools of the workspace*.
2. In Painter, choose *File > New project from MSFS GLB...* and select the file. If Painter has just
   started, wait until it has loaded its library.
3. When you are done, choose *File > Export MSFS textures...*, tick the texture sets to export,
   choose the resolution of each, and then a folder.

The textures are in the layer *Imported textures* of each texture set; paint on the layers above it.

Use the plugin, not *File > New*: Painter's own import shows transparent materials (decals, glass) as
opaque, with a base colour that is too bright where they are transparent.

## Tools of the workspace

What you change here stays in this browser tab and goes into the export. Opening the workspace from the
viewer again, or reloading it, starts over with what the viewer shows; the browser asks first.

- *Materials*: the material editor of the viewer. Textures that only hidden parts use aren't loaded here,
  so they can't be assigned.
- *Animations*: move parts to the pose to export. Reset returns to the pose taken over from the viewer.
- *Mesh*: remove nodes or faces. *Select in the view* sets what a click in the view selects: the node, an
  element (a connected piece of its mesh, also across materials), a UV island, or a single face. Ctrl or
  Shift adds more, also of other parts. Dragging with Ctrl held draws a box that adds everything completely
  inside it; untick *Box: only what is visible* to also select what is hidden behind other parts. The UV layout selects
  faces in the mode *Face*, otherwise islands. The Delete key removes the selection. Everything can be
  restored.
  Islands that lie on top of each other in the UVs are all selected by a click in the layout; a click in
  the view selects only the one you see. The lower LODs lose the same parts and faces; they are matched
  by node name, and by their place in the texture and on the model. A face of a lower LOD goes only if
  most of it is removed, so removing a few small faces may change nothing there.

## UDIMs

A UDIM makes several materials one texture set, each material being a tile (1001, 1002, ...). You can
paint across them and use one layer stack.

- Select materials on the left and choose *New UDIM from selection*, or *Add selection* to extend a
  UDIM. Names and tile numbers can be edited. Materials that are already numbered, like *Fuse_1001*,
  are suggested as a UDIM.
- A texture set has one shader, so only materials that are blended the same way fit into a UDIM:
  opaque, transparent, or decals with the same blend factors.
- The viewer remembers the UDIMs per model. Tiles of hidden materials are kept but not exported.
- *Export textures of ticked* in the workspace writes the package's original textures of the materials
  you ticked, also inside UDIMs, at full size as .png with their MSFS settings (.png.xml)
  directly into the folder you pick.
- Painter can't add UDIMs to an existing project, so define them before the export.
- With UDIMs, Painter accepts only triangles inside a tile. Materials that repeat their texture are
  cut at the texture's edges, which adds triangles.

UDIMs are only for painting. The aircraft keeps its materials and UVs, and the export below writes
one file per tile and texture.

## Export MSFS textures

Writes PNG files named like the textures the materials came from, in the layout MSFS uses: base color
(with opacity for transparent materials), COMP (occlusion, roughness, metallic), normal and emissive.

- *Textures* chooses what to write: *ALL*, or only the base color (*ALBD*), *COMP* or normal (*NORM*)
  textures. Emissive textures are only written with *ALL*. The choice is stored in the project.
- Only ticked texture sets are exported. The selection is stored in the project.
- *Same as texture set* gives each file the resolution of its texture set or tile. Any other
  resolution applies to all files of the texture set, including all tiles of a UDIM. The choices are
  stored in the project.
- 8192 is larger than Painter's texture sets can be. As in Painter's own export, the layers are computed
  at that size for the file.
- Texture sets whose textures are all written by another one (see below) aren't in the list.
- Areas no exported part uses keep the original texture, for the parts you have hidden.
- What you paint up to the edge of a UV island is continued outside of it (padding: 16 pixels at 8192,
  8 at 4096, at least 4), so that no line shows along the seam in the simulator. Edges you haven't
  painted stay as they are. A hidden part that uses the texture this close to a painted edge gets the
  paint too.
- The padding compares your layers with the *Imported textures* layer. Changes made to that layer
  itself are exported, but not padded.
- Material colors and factors aren't included, as the simulator applies them itself. While exporting,
  the plugin hides its *Material tint* layers and Painter's *Multiply factors*.
- A texture used by several materials is written once, from the first of them. The plugin lists these
  textures, and the export workspace marks them as *shared texture*: paint them on one material only.
  If the material that writes one isn't ticked, the texture isn't written; the plugin then tells you
  which one to tick.
- Materials without a texture have no file. What you paint on them isn't exported.

## Transparent materials

The plugin gives them their own shader (*Shader Settings*):

- Decals and glass use *msfs-decal*. *Color weight* and *Normal weight* are the decal's blend factors
  from MSFS: rivets with a color weight of 0 only add their normal map to the surface below, so color
  painted on them doesn't show, as in the simulator.
- Cut-out materials use Painter's *pbr-metal-rough-with-alpha-test* with the material's threshold.

GLBs exported before the blend factors were added show normal-only decals with their color: export
them again.

## LODs for Baker

With *With LODs for Baker* ticked, the export asks for a folder and also writes the lower LODs of the
parts you export, as *X_LOD1.glb*, *X_LOD2.glb*, ... next to *X.glb*. Painter doesn't need them: Baker cuts
them like *X.glb*, because paint made from LOD 0 can disappear in the slightly different surface of the
other LODs. They have the same materials, UDIMs and texture names, but empty textures.

On the Decal Livery tab, select *X_cut.glb* together with its *X_cut_LOD1.glb*, ... files. Parts and materials
are listed for LOD 0 only and apply to all LODs. The livery then gets a model per LOD.

## What is exported

| Painter channel | From |
| --- | --- |
| Base color, Opacity | Base color texture and tint; opacity only for materials that use transparency |
| Roughness, Metallic | COMP texture, green and blue |
| Ambient occlusion | COMP texture, red (compiled packages store its square root, which is undone) |
| Normal | Normal texture, converted to OpenGL |
| Emissive | Emissive texture and color |

- Parts are exported in the pose shown; there are no animations.
- Identical materials of different models become one texture set.
- Not included: detail maps, dirt, clear coat, iridescence, and occlusion on the second UV set, which
  Painter doesn't support.
- Materials that tile a small texture (UVs outside 0-1) are shown correctly, but without UDIMs
  Painter can only paint the 0-1 area.
