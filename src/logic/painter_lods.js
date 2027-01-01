// The lower LODs of the Painter export, X_LOD<n>.glb next to X.glb. The projection tool ("Baker")
// cuts them like X.glb, because decals made from LOD 0 disappear in the surface of the others.
// Its docs/lod-files.md describes the files. They have what X.glb has: the parts shown, in the
// same place and pose, with the same materials and without the faces removed with the mesh tool;
// only the textures are empty.

import { applyToLod } from "./mesh_editor.js";
import { assembleLod, flattenTree } from "./msfs_package.js";

const MaxLod = 9;

const isNodeHidden = (node) => node.extensions?.KHR_node_visibility?.visible === false;

/** What has the same key is the same node, material or animation of an entry in all LODs. */
const keyOf = (item, name) => `${item}/${name?.toLowerCase()}`;
const nodeKey = ({ extras, name }) => keyOf(extras?.msfsSource?.item, name);
const itemKey = ({ extras, name }) => keyOf(extras?.msfsPackageItem, name);

/**
 * What of the loaded preset is shown, and how.
 * @param {GltfView} view
 * @param {GltfState} state
 * @param {object[]} items of the preset, see assemblePreset
 * @param {MeshEditor} [meshEditor]
 */
function takeSnapshot(view, state, items, meshEditor) {
    const { gltf, hiddenMaterialIndices, isolatedMaterialIndices } = state;
    const { shownNodes, isPrimitiveShown } = view.exportOptions(state);

    const wanted = new Set(); // IDs of the entries with visible geometry
    const nodes = new Map(); // key -> whether one of them is shown
    for (const node of gltf.nodes) {
        const item = node.extras?.msfsSource?.item;
        if (item === undefined) {
            continue;
        }
        const isShown = shownNodes.has(node);
        nodes.set(nodeKey(node), isShown || nodes.get(nodeKey(node)) === true);
        if (isShown && node.mesh !== undefined && gltf.meshes[node.mesh].primitives.some(isPrimitiveShown)) {
            wanted.add(item);
        }
    }
    const materials = new Map(); // key -> whether one of them is shown
    gltf.materials.forEach((material, index) => {
        const isShown =
            !hiddenMaterialIndices?.has(index) &&
            (isolatedMaterialIndices === undefined || isolatedMaterialIndices.has(index));
        materials.set(itemKey(material), isShown || materials.get(itemKey(material)) === true);
    });
    const poses = new Map(); // key of an animation -> its time
    for (const index of state.animationIndices) {
        const time = state.animationTimeOverrides.get(index) ?? state.animationTimer.elapsedSec();
        poses.set(itemKey(gltf.animations[index]), time);
    }
    const placements = new Map(
        flattenTree(items).map(({ item: { id, wrapperNode } }) => {
            const node = gltf.nodes[wrapperNode];
            return [id, { matrix: Array.from(node.worldTransform), visible: shownNodes.has(node) }];
        })
    );
    const meshEdits = meshEditor?.snapshot(nodeKey, itemKey);
    return { wanted, nodes, materials, poses, placements, meshEdits };
}

/**
 * Shows of a loaded LOD what the snapshot has, in the same pose.
 * @param {GltfState} own of the LOD
 * @param {Object<string, number>} [wrapperNodes] entry ID -> index of its node, to place them again
 */
function applySnapshot(view, own, { nodes, materials, poses, placements }, wrapperNodes = {}) {
    const { gltf } = own;
    const setVisible = (node, visible) => {
        if (visible === isNodeHidden(node)) {
            node.extensions = { ...node.extensions, KHR_node_visibility: { visible } };
        }
    };
    for (const [id, index] of Object.entries(wrapperNodes)) {
        const { matrix, visible } = placements.get(id);
        gltf.nodes[index].applyMatrix(matrix);
        setVisible(gltf.nodes[index], visible);
    }
    // What LOD 0 doesn't have stays: whether it is needed can't be told by names
    for (const node of gltf.nodes) {
        const isShown = nodes.get(nodeKey(node));
        if (isShown !== undefined) {
            setVisible(node, isShown);
        }
    }
    own.hiddenMaterialIndices = new Set(
        gltf.materials.map((_, index) => index).filter((index) => materials.get(itemKey(gltf.materials[index])) === false)
    );
    own.animationIndices = [];
    own.animationTimeOverrides = new Map();
    gltf.animations.forEach((animation, index) => {
        const time = poses.get(itemKey(animation));
        if (time !== undefined) {
            own.animationIndices.push(index);
            own.animationTimeOverrides.set(index, time);
        }
    });
    view.applyPose(own);
}

/** The state for a loaded LOD that shows of it what the snapshot has. */
function lodState(view, state, gltf, snapshot) {
    const own = view.createState();
    own.gltf = gltf;
    own.renderingParameters = state.renderingParameters;
    applySnapshot(view, own, snapshot);
    applyToLod(snapshot.meshEdits, view, own, nodeKey, itemKey);
    return own;
}

/** How many LODs the shown entries of a preset have beside LOD 0. */
function countLowerLods(items) {
    const entries = flattenTree(items).map(({ item }) => item);
    // Entries whose XML can't be read have their LODs by file name
    const counts = entries.map(({ gltfs, lods }) => (lods !== undefined ? lods.length : gltfs.length > 0 ? MaxLod + 1 : 0));
    return Math.min(MaxLod, Math.max(0, ...counts) - 1);
}

/**
 * Prepares the export of the lower LODs of what the state shows now; it may change afterwards.
 * @param {object} options
 * @param {GltfView} options.view
 * @param {ResourceLoader} options.resourceLoader
 * @param {GltfState} options.state
 * @param {object} options.preset
 * @param {object[]} options.items
 * @param {object} [options.livery]
 * @param {boolean} options.foldersFirst
 * @param {object[]} options.udims see exportPainterGlb
 * @param {MeshEditor} options.meshEditor
 * @returns {AsyncGenerator<{lod: number, blob: Blob}>} one file per LOD that has visible geometry
 */
function exportPainterLods({ view, resourceLoader, state, preset, items, livery, foldersFirst, udims, meshEditor }) {
    const snapshot = takeSnapshot(view, state, items, meshEditor);
    const { materials: reference } = view.summarizePainterGlb(state);
    const count = countLowerLods(items);
    return (async function* () {
        for (let lod = 1; lod <= count; lod++) {
            const json = await assembleLod(preset, items, livery, foldersFirst, { ...snapshot, lod });
            if (json.meshes === undefined) {
                continue;
            }
            const url = URL.createObjectURL(new Blob([JSON.stringify(json)], { type: "model/gltf+json" }));
            let gltf = undefined;
            try {
                gltf = await resourceLoader.loadGltf(url, undefined, false, { textures: false });
                const own = lodState(view, state, gltf, snapshot);
                // LODFriend, the last entry of many lists, has only invisible geometry
                if (view.summarizePainterGlb(own).triangles > 0) {
                    const { blob } = await view.exportPainterGlb(own, { udims, reference });
                    yield { lod, blob };
                }
            } finally {
                URL.revokeObjectURL(url);
                if (gltf !== undefined) {
                    resourceLoader.unloadGltf(gltf);
                }
            }
        }
    })();
}

export { applySnapshot, countLowerLods, exportPainterLods, takeSnapshot };
