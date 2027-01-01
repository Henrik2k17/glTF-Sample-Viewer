// "Decal Livery": turns parts cut out of a Substance Painter export (a .glb whose node names are
// those of the aircraft) into the models of a livery: decals just above the aircraft's surface.
//
// A livery has a model per tag of the aircraft's attachments: model.<tag>/livery.xml and its
// glTFs. The sim merges them into the attachment by unique ID, so a decal follows the animations
// of the node its original hangs on. It is added in one of the ways the sim's exporters use:
// below a copy of that node, if the file has one, or else in a scene with that node's unique ID.
//
// The glTFs are written like the package builder compiles them (the builder takes compiled ones
// as they are), because the parts are added to the models the base livery already has.
//
// The aircraft's surface is a slightly different one in each LOD, so decals made from LOD 0
// disappear in the others. The cut tool writes X_LOD<n>.glb next to X.glb for them (see its
// docs/lod-files.md). The tab shows LOD 0; the others get the same materials and a glTF per LOD.
//
// Ready-made decals (a .glb with "decals" in its name, or objects named X_decals like the Decal
// Placer of the projection tool writes them) come with a picture, the sheet. Each of their
// materials becomes an MSFS decal material with the picture, which can be edited like in 3ds Max.

import { CompiledModel, localMatrix, multiplyMatrices } from "./msfs_compiled_writer.js";
import { readMaterial, writeMaterial } from "./msfs_material_model.js";
import { lodGltfs, mergeHost, normalizePath } from "./msfs_package.js";
import { materialTextureSlots, sourceTextureXml } from "./msfs_texture_xml.js";

const NamePrefix = "LIV_";
const GlbMagic = 0x46546c67;
const JsonChunk = 0x4e4f534a;
const BinaryChunk = 0x004e4942;
const Triangles = 4;
const DecalFile = /decals/i;
const DecalNode = /_decals(\.\d+)?$/i; // .001: added by Blender
const LodFile = /_LOD([1-9])(\.glb)$/i;
const Identity = localMatrix({});

const uniqueId = (object) => object?.extensions?.ASOBO_unique_id?.id;
const baseName = (path) => path.substring(path.lastIndexOf("/") + 1);
const folderOf = (path) => path.substring(0, path.lastIndexOf("/"));

/** Name for nodes, materials and texture files. */
const safeName = (text) => text.replace(/[^\w-]+/g, "_");

/** @returns {{json: object, binary: Uint8Array, maskColors: object[]}} maskColors: see readMaskColors */
function readGlb(data) {
    const view = new DataView(data);
    if (data.byteLength < 20 || view.getUint32(0, true) !== GlbMagic || view.getUint32(4, true) !== 2) {
        throw new Error("This is not a .glb file (glTF 2.0).");
    }
    let json = undefined;
    let binary = new Uint8Array();
    for (let offset = 12; offset + 8 <= data.byteLength; ) {
        const length = view.getUint32(offset, true);
        const type = view.getUint32(offset + 4, true);
        if (offset + 8 + length > data.byteLength) {
            throw new Error("The .glb file is incomplete.");
        }
        const chunk = new Uint8Array(data, offset + 8, length);
        if (type === JsonChunk) {
            json = JSON.parse(new TextDecoder().decode(chunk));
        } else if (type === BinaryChunk) {
            binary = chunk;
        }
        offset += 8 + length;
    }
    if (json === undefined) {
        throw new Error("The .glb file has no glTF content.");
    }
    return { json, binary, maskColors: readMaskColors(json) };
}

const ComponentTypes = {
    5120: [Int8Array, 127],
    5121: [Uint8Array, 255],
    5122: [Int16Array, 32767],
    5123: [Uint16Array, 65535],
    5125: [Uint32Array, 1],
    5126: [Float32Array, 1]
};
const ComponentCount = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

/** An accessor's elements, tightly packed; normalized integers as floats. */
function readAccessor({ json, binary }, index) {
    const accessor = json.accessors[index];
    const bufferView = json.bufferViews?.[accessor.bufferView];
    if (bufferView === undefined || accessor.sparse !== undefined || (bufferView.buffer ?? 0) !== 0) {
        throw new Error("The .glb file stores geometry in a way that isn't supported (sparse or external data).");
    }
    const [Type, maximum] = ComponentTypes[accessor.componentType];
    const components = ComponentCount[accessor.type];
    const size = components * Type.BYTES_PER_ELEMENT;
    const stride = bufferView.byteStride ?? size;
    const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const bytes = new Uint8Array(accessor.count * size);
    for (let i = 0; i < accessor.count; i++) {
        bytes.set(binary.subarray(start + i * stride, start + i * stride + size), i * size);
    }
    const data = new Type(bytes.buffer);
    return accessor.normalized ? Float32Array.from(data, (value) => Math.max(value / maximum, -1)) : data;
}

const countTriangles = (json, mesh) =>
    mesh.primitives.reduce(
        (sum, primitive) =>
            sum + Math.floor(json.accessors[primitive.indices ?? primitive.attributes.POSITION].count / 3),
        0
    );

/** @returns {(index: number) => number[]} a node's matrix in the scene */
function worldMatrices(nodes) {
    const parents = parentsOf(nodes);
    const worlds = [];
    const worldOf = (index) =>
        (worlds[index] ??=
            parents[index] === undefined
                ? localMatrix(nodes[index])
                : multiplyMatrices(worldOf(parents[index]), localMatrix(nodes[index])));
    return worldOf;
}

/** The index of each node's parent. */
function parentsOf(nodes) {
    const parents = [];
    nodes.forEach((node, index) => node.children?.forEach((child) => (parents[child] = index)));
    return parents;
}

/**
 * What the loaded preset offers for decals.
 * @param {object[]} nodes of the assembled glTF, see assemblePreset
 * @param {Map<string, object>} items its entries by ID
 * @returns {{parts: object[], names: Set<string>, modelXml: Map<string, string>, items: object[],
 *   describeTags: (item: object) => object}}
 *   parts: nodes with a mesh, without those of the livery: { name, path: glTF file, index: in that
 *   file, world: matrix at rest, tags: where a livery model is merged into it, sharedTags: those
 *   other entries have too }; names: all names and unique IDs; modelXml: tag -> model XML;
 *   describeTags: an entry's { tags, sharedTags }
 */
function aircraftParts(nodes, items) {
    // A livery has models for the tags of attachments and for the exterior and interior model
    const hostOf = (item) => (item.kind === "merge" && item.parent?.kind === "attachment" ? item.parent : item);
    const tagsOf = (item) => (hostOf(item).kind === "attachment" ? hostOf(item).tags : [item.model]);
    const hostsOfTag = new Map();
    for (const item of items.values()) {
        for (const tag of item.kind === "merge" ? [] : tagsOf(item)) {
            hostsOfTag.set(tag.toLowerCase(), [...(hostsOfTag.get(tag.toLowerCase()) ?? []), item]);
        }
    }

    const describeTags = (item) => {
        const tags = tagsOf(item);
        return { tags, sharedTags: tags.filter((tag) => hostsOfTag.get(tag.toLowerCase())?.length > 1) };
    };

    const worldOf = worldMatrices(nodes);
    const parts = [];
    const names = new Set();
    nodes.forEach((node, index) => {
        const { path, index: sourceIndex, item } = node.extras?.msfsSource ?? {};
        [node.name, uniqueId(node)].filter(Boolean).forEach((name) => names.add(name));
        if (node.mesh === undefined || path === undefined || /\/liveries\//i.test(path)) {
            return;
        }
        const tags = describeTags(items.get(item));
        parts.push({ name: node.name, path, index: sourceIndex, world: worldOf(index), ...tags });
    });
    return {
        parts,
        names,
        hostsOfTag,
        items: [...items.values()],
        describeTags,
        modelXml: new Map([...hostsOfTag].map(([tag, [host]]) => [tag, host.path]))
    };
}

/**
 * Like the parts of aircraftParts, for a lower LOD, which isn't loaded: the nodes a .glb was
 * exported from.
 */
function lodParts({ json }, lod, { items, describeTags }, files) {
    const itemOf = new Map(
        items.flatMap((item) => lodGltfs(files, item, lod).map((path) => [path.toLowerCase(), item]))
    );
    const worldOf = worldMatrices(json.nodes ?? []);
    return (json.nodes ?? []).flatMap((node, index) => {
        const { path, index: sourceIndex } = node.extras?.msfsSource ?? {};
        const item = itemOf.get(path?.toLowerCase());
        return item === undefined
            ? []
            : [{ name: node.name, path, index: sourceIndex, world: worldOf(index), ...describeTags(item) }];
    });
}

/** How far two transforms are apart: the largest difference of their matrices. */
const matrixDistance = (a, b) => a.reduce((largest, value, i) => Math.max(largest, Math.abs(value - b[i])), 0);

/**
 * The aircraft's node a node of the .glb was exported from: by its source if the export wrote
 * it, else by name. Equal names (e.g. on all engines) are told apart by where they are.
 * @param {number[]} world the node's matrix in the scene of the .glb
 * @returns {{original?: object, problem?: string}}
 */
function findOriginal(node, world, originals, byName) {
    const candidates = byName.get(node.name) ?? [];
    const source = node.extras?.msfsSource;
    const exact = source && originals.find(({ path, index }) => path === source.path && index === source.index);
    if (exact !== undefined || candidates.length === 1) {
        return { original: exact ?? candidates[0] };
    }
    if (candidates.length === 0) {
        return { problem: "The loaded aircraft has no part with this name." };
    }
    if (matrixDistance(world, Identity) > 0) {
        const [first, second] = candidates
            .map((original) => ({ original, distance: matrixDistance(world, original.world) }))
            .sort((a, b) => a.distance - b.distance);
        if (second.distance > 2 * first.distance + 0.01) {
            return { original: first.original };
        }
    }
    return { problem: `The aircraft has ${candidates.length} parts with this name and none is in this place.` };
}

/**
 * The node of a .glb whose name is that of the aircraft's part: for a decal object (X_decals) the
 * part it is below or, without one, named after.
 * @returns {{node: object, index: number, offset?: number[]}} offset: matrix of the decal object
 *   within the part, if it was moved
 */
function findHost({ nodes }, parents, index, byName) {
    const node = nodes[index];
    if (byName.has(node.name) || !DecalNode.test(node.name ?? "")) {
        return { node, index };
    }
    const parent = nodes[parents[index]];
    if (!byName.has(parent?.name)) {
        return { node: { ...node, name: node.name.replace(DecalNode, "") }, index };
    }
    const offset = localMatrix(node);
    return {
        node: parent,
        index: parents[index],
        offset: matrixDistance(offset, Identity) > 0 ? offset : undefined
    };
}

/**
 * Where a decal has to hang so that it moves like the original.
 * @param {object} json the glTF file of the original
 * @returns {{target?: string, transform: object}} target: unique ID of the parent, or of the next
 *   one above that has an ID: the sim merges by them. Undefined at the top of the model.
 */
function placeOf(json, index) {
    const { translation, rotation, scale, matrix } = json.nodes[index];
    let transform = { translation, rotation, scale, matrix };
    const parentOf = (child) => json.nodes.findIndex(({ children }) => children?.includes(child));
    let top = index;
    for (let parent = parentOf(index); parent >= 0; parent = parentOf(parent)) {
        const target = uniqueId(json.nodes[parent]);
        if (target !== undefined) {
            return { target, transform };
        }
        transform = { matrix: multiplyMatrices(localMatrix(json.nodes[parent]), localMatrix(transform)) };
        top = parent;
    }
    return { target: uniqueId(json.scenes?.find(({ nodes }) => nodes?.includes(top))), transform };
}

/** The file of LOD 0 and the LOD of a .glb: "X_LOD2.glb" -> { file: "X.glb", lod: 2 }. */
function splitLod(name) {
    const lod = Number(LodFile.exec(name)?.[1] ?? 0);
    return { file: lod === 0 ? name : name.replace(LodFile, "$2"), lod };
}

/**
 * Finds the original of each part of a .glb.
 * @param {string} file name of the .glb of LOD 0, tells the parts of several files apart
 * @param {number} lod the LOD this one is for; the lower ones have no sheets
 * @param {ArrayBuffer} data the .glb
 * @param {object} aircraft see aircraftParts
 * @param {PackageFiles} files of the aircraft
 * @returns {Promise<object>} { file, parts, tiles, sheets, removed }
 *   parts: { key, file, glb, index: node in the .glb, name, triangles, areas, target, tags, transform, world,
 *   problem, warning }; areas: what a part has of each material of the .glb, i.e. of each color of
 *   the mask it was cut with: { key, material: name without the color, color: "#rrggbb", undefined
 *   for white or without a mask, triangles, tiles: keys, isCut: whether to use it by default, sheet:
 *   key, for ready-made decals, index: of the material in the .glb };
 *   tiles: what a texture can be painted for, a material or a UV tile of it, the same in all files
 *   of an aircraft: { key, material: name, udim, name, texture: file name of the original }; sheets: materials of
 *   ready-made decals: { key, name, color: linear RGBA, picture: File }; removed: number of parts the
 *   cut left nothing of
 */
async function importDecals(file, lod, data, aircraft, files) {
    const sources = new Map(); // glTF path -> its JSON
    const readSource = (path) => {
        if (!sources.has(path)) {
            sources.set(path, files.text(path).then(JSON.parse));
        }
        return sources.get(path);
    };
    const glb = readGlb(data);
    const { json } = glb;
    const originals = lod === 0 ? aircraft.parts : lodParts(glb, lod, aircraft, files);
    const byName = new Map();
    for (const node of originals) {
        byName.set(node.name, [...(byName.get(node.name) ?? []), node]);
    }
    const parts = [];
    const tiles = new Map(); // key -> tile
    const cutMaterials = new Set();
    const sheetAreas = []; // of ready-made decals
    const parents = parentsOf(json.nodes ?? []);
    const worldOf = worldMatrices(json.nodes ?? []);
    let removed = 0;
    for (const [index, node] of (json.nodes ?? []).entries()) {
        const host = findHost(json, parents, index, byName);
        const { original, problem } = findOriginal(host.node, worldOf(host.index), originals, byName);
        if (node.mesh === undefined) {
            const hasDecals = node.children?.some((child) => DecalNode.test(json.nodes[child].name ?? ""));
            removed += original === undefined || hasDecals ? 0 : 1;
            continue;
        }
        const mesh = json.meshes[node.mesh];
        const part = {
            key: lod === 0 ? `${file}/${index}` : `${file} LOD ${lod}/${index}`,
            file,
            glb,
            index,
            name: node.name ?? `Node ${index}`,
            triangles: countTriangles(json, mesh),
            problem
        };
        part.areas = listAreas(part, tiles);
        parts.push(part);
        if (original === undefined) {
            continue;
        }
        const source = await readSource(original.path);
        const sourceNode = source.nodes[original.index];
        const place = placeOf(source, original.index);
        const { offset } = host;
        Object.assign(part, {
            target: place.target,
            transform:
                offset === undefined
                    ? place.transform
                    : { matrix: multiplyMatrices(localMatrix(place.transform), offset) },
            world: offset === undefined ? original.world : multiplyMatrices(original.world, offset),
            // a tag only this part of the aircraft has, if there is one
            tags: [...original.tags].sort(
                (a, b) => original.sharedTags.includes(a) - original.sharedTags.includes(b)
            )
        });
        if (sourceNode.skin !== undefined) {
            part.problem = "It bends with a skeleton, which isn't supported yet.";
        } else if (part.tags.length === 0) {
            part.problem = "Its part of the aircraft has no tag, so a livery can't add a model to it.";
        } else if (original.sharedTags.includes(part.tags[0])) {
            part.warning = `Several parts of the aircraft have the tag ${part.tags[0]}: the simulator adds the decal to all that have its node.`;
        }
        const isDecalNode = host.node !== node;
        const isComplete = !isDecalNode && part.triangles >= sourceTriangles(source, sourceNode);
        for (const area of part.areas) {
            const hasSheet = (isDecalNode || DecalFile.test(file)) && findPicture(json, area.index) !== undefined;
            if (hasSheet && !isComplete && part.problem === undefined) {
                sheetAreas.push(area);
            } else if (!isComplete) {
                cutMaterials.add(area.material);
            }
        }
    }
    // The other materials' parts are complete, so they weren't meant to be decals
    const areas = parts.flatMap((part) => part.areas);
    areas.filter(({ color }) => color !== undefined).forEach(({ material }) => cutMaterials.add(material));
    for (const { areas: own, problem } of parts) {
        own.forEach((area) => (area.isCut = problem === undefined && cutMaterials.has(area.material)));
    }
    if (lod > 0) {
        return { file, lod, parts };
    }
    const sheets = await readSheets(file, glb, new Set(sheetAreas.map(({ index }) => index)));
    for (const area of sheetAreas) {
        area.isCut = true;
        area.sheet = sheets.get(area.index).key;
    }
    return { file, parts, tiles: [...tiles.values()], sheets: [...sheets.values()], removed };
}

/** The image in the .glb a material has as its base color. */
function findPicture(json, materialIndex) {
    const texture = json.materials?.[materialIndex]?.pbrMetallicRoughness?.baseColorTexture;
    const image = json.images?.[json.textures?.[texture?.index]?.source];
    return image?.bufferView === undefined ? undefined : image;
}

/**
 * The materials of ready-made decals, see importDecals.
 * @param {Set<number>} indices of the materials
 * @returns {Promise<Map<number, object>>} material index -> sheet
 */
async function readSheets(file, { json, binary }, indices) {
    const pictures = new Map(); // image -> File, the same for all materials with it
    const sheets = new Map();
    for (const index of indices) {
        const { name = `Material ${index}`, pbrMetallicRoughness } = json.materials[index];
        const image = findPicture(json, index);
        if (!pictures.has(image)) {
            const { byteOffset = 0, byteLength } = json.bufferViews[image.bufferView];
            const content = new Blob([binary.subarray(byteOffset, byteOffset + byteLength)], { type: image.mimeType });
            const fileName = `${safeName(textureName(image.name || name))}.png`;
            pictures.set(image, new File([await toPng(content)], fileName, { type: "image/png" }));
        }
        sheets.set(index, {
            key: `${file}/${name}`,
            name,
            color: pbrMetallicRoughness.baseColorFactor ?? [1, 1, 1, 1],
            picture: pictures.get(image)
        });
    }
    return sheets;
}

/** The package builder is given .png files; Blender also puts .jpg ones into a .glb. */
async function toPng(blob) {
    if (blob.type === "image/png") {
        return blob;
    }
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    return await canvas.convertToBlob({ type: "image/png" });
}

/**
 * The content of several imported files, which are made into the same livery.
 * @param {object[]} imported see importDecals, each with lods: Map of LOD -> what importDecals has
 *   for it, empty if the file is for all LODs
 * @returns {{parts: object[], tiles: object[], sheets: object[], removed: number, lods:
 *   Map<string, Map<number, object[]>>}} lods: file -> LOD -> parts, for those with LODs
 */
function combineDecals(imported) {
    const tiles = new Map(imported.flatMap((one) => one.tiles).map((tile) => [tile.key, tile]));
    return {
        parts: imported.flatMap(({ parts }) => parts),
        tiles: [...tiles.values()].sort(
            (a, b) => a.material.localeCompare(b.material) || (a.udim ?? 0) - (b.udim ?? 0)
        ),
        sheets: imported.flatMap(({ sheets }) => sheets),
        removed: imported.reduce((sum, { removed }) => sum + removed, 0),
        lods: new Map(
            imported
                .filter(({ lods }) => lods.size > 0)
                .map(({ file, lods }) => [file, new Map([...lods].map(([lod, { parts }]) => [lod, parts]))])
        )
    };
}

/** Bounds of an area in the scene: minimum and maximum. */
function areaBounds({ glb: { json }, index, world }, area) {
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    for (const { material = -1, attributes } of json.meshes[json.nodes[index].mesh].primitives) {
        const { min, max } = json.accessors[attributes.POSITION];
        for (let corner = 0; material === area.index && min && max && corner < 8; corner++) {
            const local = min.map((value, axis) => ((corner >> axis) & 1 ? max[axis] : value));
            for (let axis = 0; axis < 3; axis++) {
                const value = local.reduce((sum, v, k) => sum + world[k * 4 + axis] * v, world[12 + axis]);
                low[axis] = Math.min(low[axis], value);
                high[axis] = Math.max(high[axis], value);
            }
        }
    }
    return [...low, ...high];
}

/**
 * The materials for the areas of the lower LODs, which the tab doesn't show: those of the areas of
 * LOD 0 with the same material of the .glb. If these differ, the one of the part with the same
 * name counts, or else of the one in the same place, as parts can have other names in other LODs.
 * @param {object} decals see combineDecals
 * @param {Object<string, number>} assigned see assignMaterials
 * @returns {Object<string, number>} the same for the areas of the lower LODs
 */
function assignLods({ parts, lods }, assigned) {
    const result = {};
    const materialOf = ({ material, color }) => `${material}/${color}`;
    for (const [file, byLod] of lods) {
        const known = new Map(); // material -> areas of LOD 0
        for (const part of parts.filter((one) => one.file === file && one.problem === undefined)) {
            for (const area of part.areas) {
                const key = materialOf(area);
                known.set(key, [...(known.get(key) ?? []), { part, area, id: assigned[area.key] }]);
            }
        }
        for (const part of [...byLod.values()].flat().filter(({ problem }) => problem === undefined)) {
            for (const area of part.areas) {
                let candidates = known.get(materialOf(area)) ?? [];
                if (new Set(candidates.map(({ id }) => id)).size > 1) {
                    const sameName = candidates.filter((one) => one.part.name === part.name);
                    candidates = sameName.length > 0 ? sameName : candidates;
                    const bounds = areaBounds(part, area);
                    const distance = (one) =>
                        (one.distance ??= Math.hypot(...areaBounds(one.part, one.area).map((value, i) => value - bounds[i])));
                    candidates = candidates.map((one) => ({ ...one })).sort((a, b) => distance(a) - distance(b));
                }
                if (candidates[0]?.id !== undefined) {
                    result[area.key] = candidates[0].id;
                }
            }
        }
    }
    return result;
}

function sourceTriangles(json, node) {
    return json.meshes[node.mesh].primitives.reduce((sum, primitive) => {
        const count = primitive.extras?.ASOBO_primitive?.PrimitiveCount;
        return sum + (count ?? json.accessors[primitive.indices ?? primitive.attributes.POSITION].count / 3);
    }, 0);
}

/**
 * The cut tool gives what is under each color of a mask a copy of the material with the color
 * added to its name (Tail -> Tail_FF0000, in Blender also Tail_FF0000.001); white keeps the
 * material itself.
 * @returns {{base: number, color?: string}[]} per material: the original's index and "#rrggbb"
 */
function readMaskColors(json) {
    const names = (json.materials ?? []).map(({ name }) => name);
    return names.map((name, index) => {
        const [, original, color] = /^(.*)_([0-9A-F]{6})(?:\.\d+)?$/.exec(name ?? "") ?? [];
        if (original === undefined) {
            return { base: index };
        }
        // A file with only the cut parts can lack the material itself
        const base = names.indexOf(original);
        return { base: base < 0 ? index : base, color: `#${color.toLowerCase()}` };
    });
}

const areaKey = (part, material) => `${part.key}/${material}`;

/** Whether a primitive's UV tiles have different original materials. */
const hasUdims = ({ json }, { attributes }, materialIndex) =>
    json.materials?.[materialIndex]?.extras?.msfsTiles !== undefined && attributes.TEXCOORD_0 !== undefined;

/**
 * What a texture can be painted for, see importDecals.
 * @param {number} [udim] undefined for a material without UDIMs, which counts as one tile
 */
function describeTile({ json }, materialIndex, udim) {
    const material = json.materials?.[materialIndex] ?? {};
    const original = udim === undefined ? material : material.extras.msfsTiles.find((tile) => tile.udim === udim)?.material;
    const materialName = material.name ?? "Material";
    const name = original?.name ?? materialName;
    const texture = original?.extras?.msfsTextures?.baseColor;
    // By content, not by index: that is another one in each file
    return { key: JSON.stringify([materialName, udim, name, texture]), material: materialName, udim, name, texture };
}

/** The UV tile a triangle is in: its column and row, tile 1001 is [0, 0]. glTF's V points down. */
const tileOf = (uvs, corners) =>
    [0, 1].map((axis) => {
        const center = corners.reduce((sum, corner) => sum + uvs[corner * 2 + axis], 0) / 3;
        return axis === 0 ? Math.floor(center) : -Math.floor(center);
    });
const udimOf = ([column, row]) => 1001 + column + 10 * row;

/**
 * The areas of a part, see importDecals.
 * @param {Map<string, object>} tiles key -> tile, gets those of the part
 */
function listAreas(part, tiles) {
    const { glb } = part;
    const { json, maskColors } = glb;
    const areas = new Map(); // material index -> area
    for (const primitive of json.meshes[json.nodes[part.index].mesh].primitives) {
        const index = primitive.material ?? -1;
        const { base, color } = maskColors[index] ?? { base: index };
        if (!areas.has(index)) {
            const material = json.materials?.[base]?.name ?? "Material";
            areas.set(index, { key: areaKey(part, index), index, material, color, triangles: 0, tiles: [] });
        }
        const area = areas.get(index);
        area.triangles += countTriangles(json, { primitives: [primitive] });
        for (const tile of usedTiles(glb, primitive, base)) {
            tiles.set(tile.key, tile);
            area.tiles = [...new Set([...area.tiles, tile.key])];
        }
    }
    return [...areas.values()];
}

/** The UV tiles a primitive is in, see describeTile. */
function usedTiles(glb, primitive, materialIndex) {
    if (!hasUdims(glb, primitive, materialIndex)) {
        return [describeTile(glb, materialIndex)];
    }
    const { attributes, indices } = primitive;
    const uvs = readAccessor(glb, attributes.TEXCOORD_0);
    const corners =
        indices === undefined
            ? Uint32Array.from({ length: uvs.length / 2 }, (_, i) => i)
            : readAccessor(glb, indices);
    const used = new Set();
    for (let t = 0; t + 2 < corners.length; t += 3) {
        used.add(udimOf(tileOf(uvs, [corners[t], corners[t + 1], corners[t + 2]])));
    }
    return [...used].map((udim) => describeTile(glb, materialIndex, udim));
}

/**
 * The materials to begin with and the areas they are on: one per color of the masks for all cut
 * areas, and one per material of ready-made decals. Those from before are kept, e.g. after adding a file or cutting one again.
 * @param {object} imported see combineDecals
 * @param {object} [previous] { parts, materials, assigned }
 * @returns {{materials: object[], assigned: Object<string, number>}} materials: { id, name, color:
 *   "#rrggbb", textures: tile key -> File, mask: color of the masks it was made for }, for ready-made
 *   decals also { sheet: key, model: see readMaterial, its textures are indices of files, original:
 *   the model before any edit, files: File[], the first one is the picture of the sheet }; assigned:
 *   area key -> material ID
 */
function assignMaterials(imported, previous) {
    const sheets = new Map(imported.sheets.map((sheet) => [sheet.key, sheet]));
    // A file imported again can have a new picture
    const materials = (previous?.materials ?? []).map((material) => {
        const picture = sheets.get(material.sheet)?.picture;
        return picture === undefined || picture === material.files[0]
            ? material
            : { ...material, files: [picture, ...material.files.slice(1)] };
    });
    // The same name can be in several places, e.g. on all engines
    const listPlaces = ({ parts }) =>
        parts
            .filter(({ problem }) => problem === undefined)
            .flatMap(({ file, name, world, areas }) =>
                areas.map((area) => ({
                    file,
                    area,
                    place: [file, name, area.material, area.color, ...world.map((value) => value.toFixed(3))].join()
                }))
            );
    const before = new Map(); // place -> its area and material ID
    // Color of the mask, with and without the file -> ID of the material for new areas
    const byColor = new Map();
    const inFile = (file, color) => `${file}/${color}`;
    for (const { file, area, place } of previous === undefined ? [] : listPlaces(previous)) {
        const id = previous.assigned[area.key];
        before.set(place, { area, id });
        for (const key of id === undefined || area.sheet !== undefined ? [] : [inFile(file, area.color), area.color]) {
            byColor.set(key, byColor.get(key) ?? id);
        }
    }
    const newId = () => Math.max(0, ...materials.map((one) => one.id)) + 1;
    const materialForSheet = (key) => {
        let material = materials.find(({ sheet }) => sheet === key);
        if (material === undefined) {
            const { name, color, picture } = sheets.get(key);
            const model = sheetModel(color);
            material = { id: newId(), name, color: "#ffffff", textures: {}, sheet: key, model, original: model, files: [picture] };
            materials.push(material);
        }
        return material.id;
    };
    const materialFor = (file, { sheet, color }) => {
        if (sheet !== undefined) {
            return materialForSheet(sheet);
        }
        const known = byColor.get(inFile(file, color)) ?? byColor.get(color);
        if (known !== undefined) {
            return known;
        }
        const mask = color ?? "#ffffff";
        let material = materials.find((one) => one.mask === mask); // its file was removed
        if (material === undefined) {
            const id = newId();
            const name = color === undefined ? "White" : color.substring(1).toUpperCase();
            material = { id, name, color: mask, textures: {}, mask };
            materials.push(material);
        }
        byColor.set(color, material.id);
        return material.id;
    };
    const assigned = {};
    const brightness = ({ area }) => area.color ?? "#ffffff";
    for (const { file, area, place } of listPlaces(imported).sort((a, b) => (brightness(a) < brightness(b) ? 1 : -1))) {
        const old = before.get(place);
        const wasLeftOut = old?.area.isCut && old.id === undefined;
        if (old?.id !== undefined || (area.isCut && !wasLeftOut)) {
            assigned[area.key] = old?.id ?? materialFor(file, area);
        }
    }
    return { materials, assigned };
}

/** Name of a texture file without folder and image extensions (X_ALBD.PNG.KTX2 -> X_ALBD). */
const textureName = (name) => baseName(name).replace(/(\.(png|tiff?|tga|dds|ktx2|jpe?g))+$/i, "");
const textureKey = (name) => textureName(name).toLowerCase();

/**
 * The tiles whose original texture an image file is named like, e.g. for a folder of Painter
 * exports.
 * @returns {Map<string, File>} tile key -> file
 */
function assignTextures(tiles, files) {
    const byKey = new Map(files.map((file) => [textureKey(file.name), file]));
    return new Map(
        tiles
            .map(({ key, texture }) => [key, texture && byKey.get(textureKey(texture))])
            .filter(([, file]) => file !== undefined)
    );
}

/** sRGB "#rrggbb" as linear factors. */
const linearColor = (hex) =>
    [1, 3, 5].map((start) => {
        const c = parseInt(hex.substring(start, start + 2), 16) / 255;
        return Number((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)).toFixed(6));
    });

// Below all decals of the aircraft, which use -1 to 100; ready-made decals lie on the colors of the livery
const DrawOrder = { livery: -100, readyMade: -99 };

/** A geometry decal that only changes the color, like the liveries of iniBuilds. */
const decalMaterial = (name, color, drawOrder = DrawOrder.livery) => ({
    name,
    alphaMode: "BLEND",
    pbrMetallicRoughness: { baseColorFactor: color, metallicFactor: 0 },
    extensions: {
        ASOBO_material_draw_order: { drawOrderOffset: drawOrder },
        ASOBO_material_geometry_decal: {
            blendSharpnessFactor: 1,
            emissiveBlendFactor: 0,
            metallicBlendFactor: 0,
            normalBlendFactor: 0,
            occlusionBlendFactor: 0,
            roughnessBlendFactor: 0
        }
    }
});

/** The model of the material of ready-made decals, never changed in place: Vue leaves it as it is. */
function sheetModel(color) {
    const material = decalMaterial(undefined, color, DrawOrder.readyMade);
    material.pbrMetallicRoughness.baseColorTexture = { index: 0 };
    return Object.freeze(readMaterial(material));
}

/** Position as a key: vertices split at UV seams and hard edges have the same one. */
const positionKey = (positions, i) =>
    `${Math.round(positions[i * 3] * 1e5)},${Math.round(positions[i * 3 + 1] * 1e5)},${Math.round(positions[i * 3 + 2] * 1e5)}`;

/**
 * Moves vertices outwards. Vertices in the same place move together, along the average of their
 * normals, so that no gaps open at seams and hard edges.
 */
function liftVertices(primitives, distance) {
    const normals = new Map();
    for (const { positions, normals: own } of primitives) {
        for (let i = 0; i < positions.length / 3; i++) {
            const key = positionKey(positions, i);
            const sum = normals.get(key) ?? [0, 0, 0];
            sum.forEach((value, axis) => (sum[axis] = value + own[i * 3 + axis]));
            normals.set(key, sum);
        }
    }
    for (const primitive of primitives) {
        const { positions, normals: own } = primitive;
        primitive.positions = positions.map((value, k) => {
            const i = Math.floor(k / 3);
            const sum = normals.get(positionKey(positions, i));
            const length = Math.hypot(...sum);
            // opposite normals (both sides of a thin sheet) cancel out: each side its own way
            return value + distance * (length > 0.1 ? sum[k % 3] / length : own[k]);
        });
    }
}

/** Uniform scale of a matrix: the lift is in metres, the vertices in the node's own units. */
function scaleOf(m) {
    const determinant =
        m[0] * (m[5] * m[10] - m[6] * m[9]) -
        m[4] * (m[1] * m[10] - m[2] * m[9]) +
        m[8] * (m[1] * m[6] - m[2] * m[5]);
    return Math.cbrt(Math.abs(determinant)) || 1;
}

/** One primitive of the .glb as { positions, normals, tangents, uvs, indices }. */
function readPrimitive(glb, primitive) {
    if (primitive.extensions?.KHR_draco_mesh_compression || (primitive.mode ?? Triangles) !== Triangles) {
        throw new Error("compressed meshes and triangle strips aren't supported");
    }
    const { POSITION, NORMAL, TANGENT, TEXCOORD_0 } = primitive.attributes;
    if (NORMAL === undefined) {
        throw new Error("it has no normals");
    }
    const positions = Float32Array.from(readAccessor(glb, POSITION));
    const count = positions.length / 3;
    const normals = readAccessor(glb, NORMAL);
    const uvs = TEXCOORD_0 === undefined ? new Float32Array(count * 2) : readAccessor(glb, TEXCOORD_0);
    const indices =
        primitive.indices === undefined
            ? Uint32Array.from({ length: count }, (_, i) => i)
            : readAccessor(glb, primitive.indices);
    const tangents =
        TANGENT === undefined ? calculateTangents(positions, normals, uvs, indices) : readAccessor(glb, TANGENT);
    return { positions, normals, tangents, uvs, indices };
}

/** Tangents for normal maps, which Blender leaves out by default: the direction of U at each vertex. */
function calculateTangents(positions, normals, uvs, indices) {
    const count = positions.length / 3;
    const along = [new Float64Array(count * 3), new Float64Array(count * 3)]; // U, V
    const edge = (values, size, from, to) =>
        Array.from({ length: size }, (_, c) => values[to * size + c] - values[from * size + c]);
    for (let t = 0; t + 2 < indices.length; t += 3) {
        const corners = [indices[t], indices[t + 1], indices[t + 2]];
        const [a, b, c] = corners;
        const [ab, ac] = [edge(positions, 3, a, b), edge(positions, 3, a, c)];
        const [[u1, v1], [u2, v2]] = [edge(uvs, 2, a, b), edge(uvs, 2, a, c)];
        const side = Math.sign(u1 * v2 - u2 * v1); // larger triangles count more
        for (const corner of corners) {
            for (let axis = 0; axis < 3; axis++) {
                along[0][corner * 3 + axis] += side * (ab[axis] * v2 - ac[axis] * v1);
                along[1][corner * 3 + axis] += side * (ac[axis] * u1 - ab[axis] * u2);
            }
        }
    }
    const tangents = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
        const [normal, u, v] = [normals, ...along].map((values) => [0, 1, 2].map((axis) => values[i * 3 + axis]));
        const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        const height = dot(u, normal);
        const tangent = u.map((value, axis) => value - height * normal[axis]);
        const length = Math.hypot(...tangent);
        if (length === 0) {
            tangents.set([1, 0, 0, 1], i * 4); // no UVs
            continue;
        }
        const [[nx, ny, nz], [tx, ty, tz]] = [normal, tangent];
        const bitangent = [ny * tz - nz * ty, nz * tx - nx * tz, nx * ty - ny * tx];
        // V points down in glTF, the bitangent up
        tangents.set([...tangent.map((value) => value / length), dot(bitangent, v) > 0 ? -1 : 1], i * 4);
    }
    return tangents;
}

/**
 * Joins what gets the same material and texture.
 * @param {object[]} primitives see readPrimitive, with material: see assignMaterials, hasTiles: see
 *   hasUdims, and tileKeyOf: UDIM -> key of the tile
 * @returns {object[]} { material, tile: key, undefined without a texture (only a color), positions,
 *   normals, tangents, uvs, indices } (arrays)
 */
function joinRanges(primitives) {
    const result = new Map();
    for (const { material, hasTiles, tileKeyOf, positions, normals, tangents, uvs, indices } of primitives) {
        const vertices = new Map(); // tile and vertex -> new vertex
        for (let t = 0; t + 2 < indices.length; t += 3) {
            const corners = [indices[t], indices[t + 1], indices[t + 2]];
            const [column, row] = hasTiles ? tileOf(uvs, corners) : [0, 0];
            const uvTile = tileKeyOf(hasTiles ? udimOf([column, row]) : undefined);
            const tile = material.textures[uvTile] === undefined ? undefined : uvTile;
            const key = `${material.id}:${tile}`;
            if (!result.has(key)) {
                result.set(key, { material, tile, positions: [], normals: [], tangents: [], uvs: [], indices: [] });
            }
            const out = result.get(key);
            for (const corner of corners) {
                const id = `${uvTile}:${corner}`;
                if (!vertices.has(id)) {
                    vertices.set(id, out.positions.length / 3);
                    out.positions.push(positions[corner * 3], positions[corner * 3 + 1], positions[corner * 3 + 2]);
                    out.normals.push(normals[corner * 3], normals[corner * 3 + 1], normals[corner * 3 + 2]);
                    for (let c = 0; c < 4; c++) {
                        out.tangents.push(tangents[corner * 4 + c]);
                    }
                    out.uvs.push(uvs[corner * 2] - column, uvs[corner * 2 + 1] + row);
                }
                out.indices.push(vertices.get(id));
            }
        }
    }
    return [...result.values()];
}

/** A name nothing in the aircraft or the livery has yet, also when compared without case. */
function newName(name, taken) {
    let result = `${NamePrefix}${name}`;
    for (let i = 2; taken.has(result.toLowerCase()); i++) {
        result = `${NamePrefix}${name}_${i}`;
    }
    taken.add(result.toLowerCase());
    return result;
}

/** Adds a node with a mesh below the node or scene of its target. */
function placeNode(model, node, target) {
    const { nodes, scenes } = model.json;
    const index = nodes.push(node) - 1;
    const hasTargetId = (object) => uniqueId(object)?.toLowerCase() === target?.toLowerCase();
    const parent = target === undefined ? undefined : nodes.find(hasTargetId);
    if (parent !== undefined) {
        (parent.children ??= []).push(index);
    } else {
        let scene = scenes.find(hasTargetId); // without a target: the one without an ID
        if (scene === undefined) {
            scene = target === undefined ? {} : { extensions: { ASOBO_unique_id: { id: target } } };
            scenes.push(scene);
        }
        (scene.nodes ??= []).push(index);
    }
    model.includeInBounds(index);
}

/** The glTFs a livery model's XML lists, once each. */
const modelFilesOf = (xml) => [
    ...new Map(
        [...xml.matchAll(/ModelFile\s*=\s*"([^"]+)"/gi)].map(([, file]) => [file.toLowerCase(), file])
    ).values()
];

/** A compiled glTF of the base livery. */
async function openGltf(files, path) {
    try {
        const json = JSON.parse(await files.text(path));
        const buffer = await files.read(`${folderOf(path)}/${decodeURIComponent(json.buffers[0].uri)}`);
        return new CompiledModel(json, new Uint8Array(await buffer.arrayBuffer()));
    } catch (error) {
        throw new Error(`${path} of the base livery can't be extended: ${error.message}.`);
    }
}

/** How many LODs the aircraft's model XML of a tag has. */
async function countLods(files, modelXml) {
    const xml = modelXml && files.has(modelXml) ? await files.text(modelXml) : "";
    return Math.max(1, (xml.match(/<LOD\s/gi) ?? []).length);
}

const EmptyLivery = ['<?xml version="1.0" encoding="utf-8"?>', "<ModelInfo>", "\t<LODS>", "\t</LODS>", "</ModelInfo>", ""];

/**
 * Like openModel, with a glTF of its own for each LOD. One that the base livery has for several
 * LODs is repeated.
 * @param {number} count how many LODs are needed at least
 * @returns {Promise<{gltfs: Map<string, CompiledModel>, xml: [string, string], lodOf: Map<string, number>}>}
 */
async function openLodModels(files, base, tag, count) {
    const folder = `model.${tag}`;
    const root = `${base?.folder}/${folder}`;
    const hasBase = base !== undefined && files.hasFolder(root);
    const xmlPath = hasBase ? files.resolve(`${root}/livery.xml`) : undefined;
    const xml = xmlPath === undefined ? EmptyLivery.join("\r\n") : await files.text(xmlPath);
    const entries = [...xml.matchAll(/<LOD\s[^>]*>/gi)].map(([entry]) => ({
        file: /ModelFile\s*=\s*"([^"]+)"/i.exec(entry)?.[1],
        minSize: /minSize\s*=\s*"([^"]+)"/i.exec(entry)?.[1]
    }));
    if (hasBase && xmlPath === undefined) {
        // Without the XML the names tell the LOD
        for (const name of files.list(root).map(baseName)) {
            const lod = /^livery_lod(\d+)\.gltf$/i.exec(name)?.[1];
            if (lod !== undefined) {
                entries[Number(lod)] = { file: name };
            }
        }
    }
    const first = [...entries].find((entry) => entry?.file)?.file ?? "Livery_LOD00.gltf";
    const numbered = (lod) => `${first.replace(/\.gltf$/i, "").replace(/_?LOD_?\d+$/i, "")}_LOD${String(lod).padStart(2, "0")}`;
    const isOwn = (file) => entries.filter((entry) => entry?.file?.toLowerCase() === file.toLowerCase()).length === 1;

    const names = new Set();
    const gltfs = new Map();
    const lodOf = new Map();
    const lines = [];
    for (let lod = 0; lod < Math.max(count, entries.length); lod++) {
        const { file, minSize = `${lod + 1}` } = entries[lod] ?? {};
        let name = file !== undefined && isOwn(file) ? file.replace(/\.gltf$/i, "") : numbered(lod);
        while (names.has(name.toLowerCase())) {
            name += "_2";
        }
        names.add(name.toLowerCase());
        const source = file === undefined ? undefined : files.resolve(`${root}/${file}`);
        const model = source === undefined ? CompiledModel.create("") : await openGltf(files, source);
        model.json.buffers[0].uri = `${encodeURIComponent(baseName(name))}.bin`;
        const path = `${folder}/${name}.gltf`;
        gltfs.set(path, model);
        lodOf.set(path, lod);
        lines.push(`\t\t<LOD minSize="${minSize}" ModelFile="${name}.gltf"/>`);
    }
    const list = ["<LODS>", ...lines, "\t</LODS>"].join(xml.includes("\r\n") ? "\r\n" : "\n");
    const xmlName = xmlPath === undefined ? "livery.xml" : baseName(xmlPath);
    return { gltfs, lodOf, xml: [`${folder}/${xmlName}`, xml.replace(/<LODS\b[^>]*>[\s\S]*?<\/LODS>/i, () => list)] };
}

/**
 * The model of a tag the parts are added to: that of the base livery, or a new one with as many
 * LODs as the aircraft's: the sim merges them one by one.
 * @returns {Promise<{gltfs: Map<string, CompiledModel>, xml?: [string, string]}>} gltfs: path in
 *   the livery -> model; xml: path and text of its livery.xml
 */
async function openModel(files, base, tag, modelXml) {
    const folder = `model.${tag}`;
    const root = `${base?.folder}/${folder}`;
    if (base !== undefined && files.hasFolder(root)) {
        const xml = files.has(`${root}/livery.xml`) ? await files.text(`${root}/livery.xml`) : undefined;
        const names =
            xml === undefined
                ? files.list(root).map(baseName).filter((name) => /^livery_lod\d+\.gltf$/i.test(name))
                : modelFilesOf(xml);
        const gltfs = new Map();
        for (const name of names) {
            const path = files.resolve(`${root}/${name}`);
            if (path === undefined) {
                continue; // listed, but missing: nothing to keep
            }
            gltfs.set(path.substring(normalizePath(base.folder).length + 1), await openGltf(files, path));
        }
        if (gltfs.size > 0) {
            return { gltfs, xml: xml && [`${folder}/livery.xml`, xml] };
        }
    }
    const name = "Livery_LOD00";
    const lods = Array.from(
        { length: await countLods(files, modelXml) },
        () => `\t\t<LOD minSize="0" ModelFile="${name}.gltf"/>`
    );
    const lines = ['<?xml version="1.0" encoding="utf-8"?>', "<ModelInfo>", "\t<LODS>", ...lods, "\t</LODS>"];
    return {
        gltfs: new Map([[`${folder}/${name}.gltf`, CompiledModel.create(`${name}.bin`)]]),
        xml: [`${folder}/livery.xml`, [...lines, "</ModelInfo>", ""].join("\r\n")]
    };
}

/**
 * The files of the livery the decals are in.
 * @param {object} decals see combineDecals
 * @param {object} options
 * @param {object[]} options.materials see assignMaterials
 * @param {Object<string, number>} options.assigned area key -> material ID; the other areas
 *   aren't used
 * @param {(lod: number) => number} options.liftOf metres above the surface of the LOD
 * @param {PackageFiles} options.files of the aircraft
 * @param {object} options.aircraft see aircraftParts
 * @param {object} [options.base] base livery, whose models are kept
 * @returns {Promise<{contents: Map<string, Blob | string>, names: Map<string, string>, lodCount:
 *   number, added: object[]}>} contents: path in the livery -> content; names: part.key -> new name,
 *   of the parts of LOD 0; lodCount: how many LODs have parts of their own; added: the new
 *   materials of the glTFs: { id: see assignMaterials, path: of the glTF, index: in it }; lodOf:
 *   path of a glTF -> its LOD, if the model has one per LOD
 */
async function buildDecalModels(decals, options) {
    const { parts, tiles, lods } = decals;
    const { materials, liftOf, files, aircraft, base } = options;
    const assigned = { ...options.assigned, ...assignLods(decals, options.assigned) };
    const materialOf = (area) => materials.find(({ id }) => id === assigned[area]);
    const isChosen = ({ problem, areas }) =>
        problem === undefined && areas.some(({ key }) => materialOf(key) !== undefined);
    const chosen = parts.filter(isChosen);
    if (chosen.length === 0) {
        throw new Error("No part has a material.");
    }
    // The parts and the LOD they are for; those of a file without LODs are for all of them
    const placed = chosen
        .map((part) => ({ part, lod: lods.has(part.file) ? 0 : undefined }))
        .sort((a, b) => (a.lod === undefined ? 0 : 1) - (b.lod === undefined ? 0 : 1));
    for (const byLod of lods.values()) {
        for (const [lod, own] of byLod) {
            placed.push(...own.filter(isChosen).map((part) => ({ part, lod })));
        }
    }

    // Open all models first: their names are taken too
    const models = new Map();
    const taken = new Set([...aircraft.names].map((name) => name.toLowerCase()));
    // A part goes into the model the base livery has for one of its tags, if any
    const tagOf = ({ tags }) =>
        tags.find((tag) => base !== undefined && files.hasFolder(`${base.folder}/model.${tag}`)) ?? tags[0];
    for (const tag of new Set(placed.map(({ part }) => tagOf(part)))) {
        const modelXml = aircraft.modelXml.get(tag.toLowerCase());
        const own = placed.filter(({ part }) => tagOf(part) === tag).map(({ lod }) => lod);
        const counts = own.map((lod) => (lod === undefined ? 0 : lod + 1));
        const hasLods = Math.max(...counts) > 0;
        if (hasLods && own.includes(undefined)) {
            counts.push(await countLods(files, modelXml));
        }
        const model = hasLods
            ? await openLodModels(files, base, tag, Math.max(...counts))
            : await openModel(files, base, tag, modelXml);
        models.set(tag, model);
        for (const { json } of model.gltfs.values()) {
            json.nodes.forEach((node) => {
                [node.name, uniqueId(node)].filter(Boolean).forEach((name) => taken.add(name.toLowerCase()));
            });
        }
    }

    const contents = new Map();
    const textureNames = new Map(); // file -> slot -> name of the texture
    const usedNames = new Set(files.list().map(textureKey));
    /** @param {string} slot what it is used for, which decides how it is compiled */
    const textureOf = (file, slot) => {
        const bySlot = textureNames.get(file) ?? textureNames.set(file, new Map()).get(file);
        if (!bySlot.has(slot)) {
            const name = newName(safeName(textureKey(file.name)).toUpperCase(), usedNames);
            bySlot.set(slot, `${name}.png.KTX2`);
            contents.set(`texture/${name}.png`, file);
            contents.set(`texture/${name}.png.xml`, sourceTextureXml(slot));
        }
        return bySlot.get(slot);
    };
    const addTexture = (json, file, slot) => {
        (json.images ??= []).push({
            uri: `..\\TEXTURE\\${textureOf(file, slot)}`,
            extras: "ASOBO_image_converted_meta"
        });
        (json.textures ??= []).push({ extensions: { MSFT_texture_dds: { source: json.images.length - 1 } } });
        json.extensionsUsed = [...new Set([...(json.extensionsUsed ?? []), "MSFT_texture_dds"])];
        json.extensionsRequired = [...new Set([...(json.extensionsRequired ?? []), "MSFT_texture_dds"])];
        return json.textures.length - 1;
    };
    const added = new Map(); // glTF -> material ID and tile key -> index of the glTF's material
    /** @param {string} [tile] key of the tile whose texture is on it, else it has the color */
    const materialIndex = (json, { id, name: ownName, color, textures, model, files: ownFiles }, tile) => {
        if (!added.has(json)) {
            added.set(json, new Map());
        }
        const known = added.get(json);
        const key = `${id}:${tile}`;
        if (known.has(key)) {
            return known.get(key);
        }
        const file = textures[tile];
        const suffix = tile === undefined ? "" : `_${tiles.find((other) => other.key === tile).name}`;
        // The base livery can have a material of this name, e.g. if it was made here too
        const usedByModel = new Set(json.materials.map((material) => material.name?.toLowerCase()));
        const name = newName(safeName(ownName + suffix), usedByModel);
        let material;
        if (file !== undefined) {
            material = decalMaterial(name, [1, 1, 1, 1]);
            material.pbrMetallicRoughness.baseColorTexture = { index: addTexture(json, file, "DECAL0") };
        } else if (model !== undefined) {
            material = writeMaterial({ ...model, name });
            for (const [index, slot, info] of materialTextureSlots(material)) {
                info.index = addTexture(json, ownFiles[index], slot);
            }
        } else {
            material = decalMaterial(name, [...linearColor(color), 1]);
        }
        const used = ["ASOBO_unique_id", ...Object.keys(material.extensions ?? {})];
        json.extensionsUsed = [...new Set([...(json.extensionsUsed ?? []), ...used])];
        known.set(key, json.materials.push(material) - 1);
        return known.get(key);
    };

    const names = new Map();
    const takenByLod = new Map(); // a part has the same name in each LOD
    for (const { part, lod } of placed) {
        if (lod !== undefined && !takenByLod.has(lod)) {
            takenByLod.set(lod, new Set(taken));
        }
        const name = newName(part.name, takenByLod.get(lod) ?? taken);
        if (!(lod > 0)) {
            names.set(part.key, name);
        }
        const { glb } = part;
        const makeRanges = (lift) => {
            const mesh = glb.json.meshes[glb.json.nodes[part.index].mesh];
            const primitives = mesh.primitives.map((primitive) => {
                const index = primitive.material ?? -1;
                const base = glb.maskColors[index]?.base ?? index;
                const tileKeys = new Map(); // UDIM -> key, asked for each triangle
                const tileKeyOf = (udim) => {
                    if (!tileKeys.has(udim)) {
                        tileKeys.set(udim, describeTile(glb, base, udim).key);
                    }
                    return tileKeys.get(udim);
                };
                return {
                    ...readPrimitive(glb, primitive),
                    material: materialOf(areaKey(part, index)),
                    hasTiles: hasUdims(glb, primitive, base),
                    tileKeyOf
                };
            });
            // with the unused ones, so that the areas keep their shape at the borders between them
            liftVertices(primitives, lift / scaleOf(part.world));
            return joinRanges(primitives.filter(({ material }) => material !== undefined));
        };
        const rangesByLift = new Map(); // a part for all LODs can have several
        const { gltfs, lodOf } = models.get(tagOf(part));
        for (const [path, model] of gltfs) {
            const modelLod = lodOf?.get(path) ?? 0;
            if (lod !== undefined && modelLod !== lod) {
                continue;
            }
            const lift = liftOf(modelLod);
            if (!rangesByLift.has(lift)) {
                try {
                    rangesByLift.set(lift, makeRanges(lift));
                } catch (error) {
                    throw new Error(`${part.name}: ${error.message}.`);
                }
            }
            const node = structuredClone(part.transform);
            node.mesh = model.addMesh(
                name,
                rangesByLift.get(lift).map(({ material, tile, ...geometry }) => ({
                    ...geometry,
                    material: materialIndex(model.json, material, tile)
                }))
            );
            node.extensions = { ASOBO_unique_id: { id: name } };
            node.name = name;
            placeNode(model, node, part.target);
        }
    }

    const addedMaterials = [];
    for (const { gltfs, xml } of models.values()) {
        for (const [path, model] of gltfs) {
            for (const [key, index] of added.get(model.json) ?? []) {
                addedMaterials.push({ id: Number.parseInt(key), path, index });
            }
            if (model.json.scenes.length === 0) {
                model.json.scenes.push({}); // a LOD without paint before one with some
            }
            const { json, binary } = model.finish();
            contents.set(path, JSON.stringify(json));
            contents.set(`${folderOf(path)}/${decodeURIComponent(json.buffers[0].uri)}`, new Blob([binary]));
        }
        if (xml !== undefined) {
            contents.set(...xml);
        }
    }
    const lodCount = new Set(placed.map(({ lod }) => lod).filter((lod) => lod !== undefined)).size;
    const lodOf = new Map([...models.values()].flatMap((model) => [...(model.lodOf ?? [])]));
    return { contents, names, lodCount, added: addedMaterials, lodOf };
}

/**
 * The decals alone, to show them on the loaded aircraft: a glTF per model of the livery.
 * @param {object} decals, options: see buildDecalModels
 * @param {object} target
 * @param {number} target.lod the one that is shown
 * @param {object[]} target.nodes of the assembled aircraft
 * @param {(item: object) => number} target.wrapperNodeOf index in nodes for an entry of the aircraft
 * @returns {Promise<{json: object, files: [string, File][], parents: number[], materials:
 *   object[]}[]>} files: of the glTF's URIs; parents: index in nodes for each node of its scene;
 *   materials: { id: see assignMaterials, index: in the glTF }
 */
async function buildDecalOverlay(decals, { lod, nodes, wrapperNodeOf }, options) {
    // of the files with LODs only the shown one
    const lods = new Map([...decals.lods].map(([file, byLod]) => [file, new Map([...byLod].filter(([own]) => own === lod))]));
    const { contents, added, lodOf } = await buildDecalModels({ ...decals, lods }, { ...options, base: undefined });
    const { hostsOfTag, items } = options.aircraft;
    const itemOf = new Map(items.map((item) => [item.id, item]));
    const owners = nodes.map((node) => itemOf.get(node.extras?.msfsSource?.item));
    // like the sim, see assemblePreset
    const findParent = (host, target) => {
        const wanted = target?.toLowerCase();
        const isMergedWith = (item) => mergeHost(item) === mergeHost(host);
        const isSameModel = (item) => item.model === host.model;
        for (const isEligible of wanted === undefined ? [] : [isMergedWith, isSameModel]) {
            for (const nameOf of [uniqueId, ({ name }) => name]) {
                const index = nodes.findIndex(
                    (node, i) => owners[i] !== undefined && isEligible(owners[i]) && nameOf(node)?.toLowerCase() === wanted
                );
                if (index !== -1) {
                    return index;
                }
            }
        }
        return wrapperNodeOf(host);
    };
    const overlays = [];
    for (const [path, content] of contents) {
        const tag = /^model\.(.+)\/[^/]+\.gltf$/i.exec(path)?.[1];
        // a model without LODs of its own is for all
        if (tag === undefined || (lodOf.get(path) ?? lod) !== lod) {
            continue;
        }
        const json = JSON.parse(content);
        const files = [];
        const useFile = (object, file, name) => {
            object.uri = `${files.length}_${name}`;
            files.push([object.uri, new File([file], object.uri)]);
        };
        for (const buffer of json.buffers) {
            useFile(buffer, contents.get(`${folderOf(path)}/${decodeURIComponent(buffer.uri)}`), "buffer.bin");
        }
        for (const image of json.images ?? []) {
            const name = baseName(image.uri.replace(/\\/g, "/")).replace(/\.KTX2$/i, "");
            useFile(image, contents.get(`texture/${name}`), name);
            image.extras = { msfsUncompiled: true };
        }
        // Once for each part of the aircraft with the tag, e.g. the same engine on both sides
        const parents = [];
        const placed = [];
        for (const host of hostsOfTag.get(tag.toLowerCase())) {
            for (const scene of json.scenes) {
                const parent = findParent(host, uniqueId(scene));
                for (const index of scene.nodes ?? []) {
                    parents.push(parent);
                    placed.push(structuredClone(json.nodes[index]));
                }
            }
        }
        json.nodes = placed;
        json.scenes = [{ nodes: placed.map((_, index) => index) }];
        json.scene = 0;
        const materials = added.filter((one) => one.path === path).map(({ id, index }) => ({ id, index }));
        overlays.push({ json, files, parents, materials });
    }
    return overlays;
}

export {
    aircraftParts,
    assignMaterials,
    assignTextures,
    buildDecalModels,
    buildDecalOverlay,
    combineDecals,
    importDecals,
    linearColor,
    splitLod
};
