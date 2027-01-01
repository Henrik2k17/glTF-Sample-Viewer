MSFS 2024 models in Substance 3D Painter
Version: {{version}}

This package takes an MSFS 2024 model or aircraft into Substance 3D Painter with its PBR textures
already assigned, and exports the painted textures under their original file names.

You need: Windows 10 or 11, Chrome or Edge, an internet connection (icons, fonts and lighting are
loaded online) and Substance 3D Painter (tested with 12.2.1). Nothing else has to be installed.


SET UP (ONCE)

1. Extract the whole zip file to a folder.
2. Double-click "Install Painter plugin.cmd".
3. Start Painter and enable "msfs_glb_project" in the Python menu.

Windows may warn about an unknown publisher for the .cmd files: choose More info > Run anyway.
To install the plugin by hand, copy painter\msfs_glb_project.py to
Documents\Adobe\Adobe Substance 3D Painter\python\plugins.


1. EXPORT FROM THE VIEWER

1. Double-click "Start viewer.cmd". The viewer opens in your browser. Keep the black window open
   while you use it. Use Chrome or Edge: if another browser opens, copy the address into one of them.
2. On the Models tab, switch to "MSFS package", choose "Open folder..." and select the package (the
   folder with layout.json). Choose a preset and, if there are any, a livery, then press Load.
   The last five packages are listed at the top of the tab; Chrome and Edge may ask for access again.
   If the viewer says that the browser hides .cfg files, click "Read .cfg files..." and choose the same
   folder again. The viewer keeps a copy, so this is needed once per package (and after updates to it).
   For a single model, drop the folder with its .gltf, .bin and textures onto the view.
3. Untick the parts you don't want to paint. Fewer parts make Painter faster.
4. On the Liveries tab, under "Export for Substance Painter", choose "Open export workspace". It opens in another
   browser tab with the parts, pose and view shown now. Combine materials into UDIMs if you like, then export and
   save the .glb file. There you can also edit materials, change the pose, and remove mesh nodes, elements, UV islands or faces.


2. PAINT

1. In Painter, choose File > New project from MSFS GLB... and select the .glb file. Don't use
   File > New: it shows transparent parts such as decals and glass wrongly.
2. Paint on the layers above "Imported textures".


3. EXPORT THE TEXTURES

Choose File > Export MSFS textures..., tick the texture sets you want, choose a resolution for each
and then a folder. You get PNG files with the original names in the layout MSFS uses: base color,
COMP, normal and emissive. To write only one kind, choose ALBD, COMP or NORM under "Textures".


GOOD TO KNOW

- To see liveries from other packages, choose a preset and then "Add liveries..." below the livery
  list on the Models tab. Pick a livery package, a folder with several of them, or the
  PackageSources folder of a project to see a livery before it is built; pick it again after changing
  its textures. The browser may call it an upload, but the files stay on your PC.
- "Create livery..." on the Liveries tab makes an MSFS 2024 SDK project for a new livery of the loaded
  aircraft. Extract the .zip, replace the textures with the painted ones of the same name, and open
  the project's .xml in the simulator's Project Editor to build it.
- The Decal Livery tab turns parts cut out of the exported .glb into decal models of a livery. Import
  the cut .glb files (one or several) with the same aircraft loaded, make a list of materials (colors or textures) and choose
  one for each color of the cut masks, or for single parts. Check the result with "Show on the aircraft", then use "Create livery..." or
  export the models. A .glb with "decals" in its name that brings its picture, like the Decal Placer
  exports it, gets an MSFS decal material with that picture; edit it on the same tab like in 3ds Max.
  Parts that bend, such as wing skins, aren't supported yet.
- With "With LODs for Baker" ticked, the Painter export also writes the lower LODs (_LOD1.glb, ...).
  Baker cuts them too. Import them on the Decal Livery tab together with the main file, so that the
  paint is also visible from further away.
- To get a package's own textures as .png with their MSFS settings (.png.xml), use "Export MSFS
  textures" on the viewer's Liveries tab. The menu item of the same name in Painter exports what you
  painted.
  For some materials only, tick them in the export workspace and choose "Export textures of ticked...".
- The Configs tab saves the current view under a name: camera, display settings, hidden parts and
  materials, moved animations and behavior variables. It is stored in your browser, per aircraft or
  model, and also works after you switch to another livery.
- Define UDIMs before the export. Painter can't add them to an existing project.
- Hide parts of a large aircraft before the export: Adobe recommends at most 10 million triangles.
- If the viewer is slow, turn on hardware acceleration in the browser's system settings.
- The models you open stay on your PC, nothing is uploaded.
- For an update, replace the whole folder and run "Install Painter plugin.cmd" again.

The details are in painter\README.md.
