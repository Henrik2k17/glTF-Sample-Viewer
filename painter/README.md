# MSFS GLB projects in Substance 3D Painter

`msfs_glb_project.py` is a plugin for Substance 3D Painter (tested with 12.2). It creates a project
from a GLB saved with **Export for Substance Painter** on the viewer's Models tab, with one texture
set per material and all PBR textures assigned.

## Install

1. Copy `msfs_glb_project.py` to `Documents/Adobe/Adobe Substance 3D Painter/python/plugins`.
2. Start Painter and enable *msfs_glb_project* in the *Python* menu.

## Use

1. In the viewer, load a model and hide the parts you don't want to paint. Then use
   *Export for Substance Painter*. The number of texture sets and triangles is shown above the button.
2. In Painter, choose *File > New project from MSFS GLB...* and select the file.

The textures are in the layer *Imported textures* of each texture set; paint on the layers above it.

Use the plugin, not *File > New*: Painter's own import shows transparent materials (decals, glass) as
opaque, with a base colour that is too bright where they are transparent.

## Transparent materials

The plugin gives them their own shader (*Shader Settings*):

- Decals and glass use *msfs-decal*. *Color weight* and *Normal weight* are the decal's blend factors
  from MSFS: rivets with a color weight of 0 only add their normal map to the surface below, so color
  painted on them doesn't show, as in the simulator.
- Cut-out materials use Painter's *pbr-metal-rough-with-alpha-test* with the material's threshold.

GLBs exported before the blend factors were added show normal-only decals with their color: export
them again.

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
- Materials that tile a small texture (UVs outside 0-1) are shown correctly, but Painter can only
  paint the 0-1 area.
