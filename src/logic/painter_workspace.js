// The export workspace for Substance Painter: a second browser tab with the viewer
// (?workspace=painter) that shows what the viewer's own tab shows, and nothing else. It asks the
// tab that opened it for the model, so both stay independent afterwards. main.js sends and loads.

import { getShownParts } from "./materials.js";
import { isAnimationShown } from "./msfs_animations.js";

/** The workspace's address is the viewer's own with this query. */
const WorkspaceQuery = "?workspace=painter";

const RequestType = "painterWorkspaceRequest"; // workspace -> viewer: loaded, send the model
const ModelType = "painterWorkspaceModel"; // viewer -> workspace: { model } or { error }

const EmptyBuffer = "data:application/octet-stream;base64,";
const EmptyImage =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/**
 * Answers the workspace's requests in the viewer's tab, also when the workspace is reloaded.
 * @param {() => Promise<object>} readModel throws an Error with a message for the user
 */
function serveWorkspace(readModel) {
    window.addEventListener("message", async ({ data, origin, source }) => {
        if (origin !== location.origin || data?.type !== RequestType) {
            return;
        }
        try {
            source.postMessage({ type: ModelType, model: await readModel() }, origin);
        } catch (error) {
            console.error("Handing the model to the export workspace failed", error);
            source.postMessage({ type: ModelType, error: error?.message ?? String(error) }, origin);
        }
    });
}

/**
 * Asks the tab that opened the workspace for its model.
 * @returns {Promise<object>} what its readModel returned
 */
function requestModel() {
    const viewer = window.opener;
    return new Promise((resolve, reject) => {
        const fail = () => reject(new Error("The viewer tab is closed. Open this workspace from the viewer again."));
        if (!viewer) {
            fail();
            return;
        }
        const timeout = setTimeout(fail, 15000);
        window.addEventListener("message", function receive({ data, origin, source }) {
            if (origin !== location.origin || source !== viewer || data?.type !== ModelType) {
                return;
            }
            clearTimeout(timeout);
            window.removeEventListener("message", receive);
            if (data.error !== undefined) {
                reject(new Error(data.error));
            } else {
                resolve(data.model);
            }
        });
        viewer.postMessage({ type: RequestType }, location.origin);
    });
}

/**
 * What of the loaded glTF is shown, by index.
 * @param {GltfView} view
 * @param {GltfState} state
 */
function readShown(view, state) {
    const { gltf, hiddenMaterialIndices, isolatedMaterialIndices } = state;
    const { shownNodes } = view.exportOptions(state);
    const indicesOf = (objects, isWanted) => [...objects.keys()].filter((index) => isWanted(objects[index], index));
    const shownParts = getShownParts(gltf, state.sceneIndex ?? 0);
    return {
        sceneIndex: state.sceneIndex,
        hiddenNodes: indicesOf(gltf.nodes, (node) => !shownNodes.has(node)),
        hiddenMaterials: indicesOf(
            gltf.materials,
            (_, index) =>
                hiddenMaterialIndices?.has(index) === true ||
                (isolatedMaterialIndices !== undefined && !isolatedMaterialIndices.has(index))
        ),
        // the pose: animation -> its time in seconds
        animations: state.animationIndices.map((index) => [
            index,
            state.animationTimeOverrides.get(index) ?? state.animationTimer.elapsedSec()
        ]),
        movable: indicesOf(gltf.animations, (animation) => isAnimationShown(animation, shownParts)),
        emissiveScales: state.nodeEmissiveScales
    };
}

/** Shows of the same glTF, loaded in another tab, what readShown found, except for the materials. */
function applyShown(state, { sceneIndex, hiddenNodes, animations, emissiveScales }) {
    state.sceneIndex = sceneIndex;
    for (const index of hiddenNodes) {
        const node = state.gltf.nodes[index];
        node.extensions = { ...node.extensions, KHR_node_visibility: { visible: false } };
    }
    state.animationIndices = animations.map(([index]) => index);
    state.animationTimeOverrides = new Map(animations);
    state.nodeEmissiveScales = emissiveScales;
}

/**
 * Empties what isn't shown, so that its geometry and textures aren't loaded: two complete
 * aircraft don't fit into the graphics memory. Hidden materials are kept, they can be shown again.
 * All indices stay the same, except those of animations: what only moves hidden parts is removed.
 * @param {object} json glTF with its buffers and images in files of their own; changed
 * @param {object} shown see readShown
 * @param {Array<[number, object]>} shown.materialEdits glTF materials to replace, by index
 * @returns {object} shown for the changed glTF
 */
function leaveOutHidden(json, shown) {
    const { hiddenNodes, animations, movable, materialEdits } = shown;
    const nodes = json.nodes ?? [];
    for (const node of hiddenNodes.map((index) => nodes[index]).filter((node) => node !== undefined)) {
        delete node.mesh;
        delete node.skin;
        delete node.extensions?.EXT_mesh_gpu_instancing;
    }
    const shownMeshes = new Set(nodes.map(({ mesh }) => mesh));
    json.meshes?.forEach((mesh, index) => {
        if (!shownMeshes.has(index)) {
            mesh.primitives = [];
        }
    });
    json.animations = movable.map((index) => json.animations[index]);

    const primitives = (json.meshes ?? []).flatMap((mesh) => mesh.primitives);
    const usedImages = imagesOf(json, primitives, new Map(materialEdits));
    json.images = json.images?.map((image, index) =>
        usedImages.has(index) ? image : { name: image.name, uri: EmptyImage, mimeType: "image/png", extras: { leftOut: true } }
    );

    const usedViews = bufferViewsOf(json, primitives);
    const usedBuffers = new Set();
    json.bufferViews?.forEach((view, index) => {
        if (usedViews.has(index)) {
            usedBuffers.add(view.buffer);
            Object.values(view.extensions ?? {}).forEach(({ buffer }) => usedBuffers.add(buffer));
        } else {
            delete view.extensions; // nothing to decompress
        }
    });
    json.buffers = json.buffers?.map((buffer, index) =>
        usedBuffers.has(index) ? buffer : { name: buffer.name, byteLength: buffer.byteLength, uri: EmptyBuffer }
    );
    const pose = animations.map(([index, time]) => [movable.indexOf(index), time]);
    return { ...shown, animations: pose.filter(([index]) => index >= 0) };
}

/** Images of the materials the primitives use. */
function imagesOf(json, primitives, edits) {
    const textures = new Set();
    const collect = (value) => {
        if (typeof value !== "object" || value === null) {
            return;
        }
        if (Number.isInteger(value.index)) {
            textures.add(value.index); // a textureInfo, also those in extensions
        }
        Object.values(value).forEach(collect);
    };
    for (const material of new Set(primitives.map((primitive) => primitive.material))) {
        if (material !== undefined) {
            collect(json.materials[material]);
            collect(edits.get(material));
        }
    }
    const images = new Set();
    for (const texture of [...textures].map((index) => json.textures?.[index])) {
        images.add(texture?.source);
        Object.values(texture?.extensions ?? {}).forEach(({ source }) => images.add(source));
    }
    return images;
}

/** Buffer views of the primitives, of the shown nodes' skins and of the animations. */
function bufferViewsOf(json, primitives) {
    const accessors = new Set();
    const views = new Set((json.images ?? []).map(({ bufferView }) => bufferView));
    const add = (indices) => Object.values(indices ?? {}).forEach((index) => accessors.add(index));
    for (const { attributes, indices, targets = [], extensions } of primitives) {
        add(attributes);
        accessors.add(indices);
        targets.forEach(add);
        views.add(extensions?.KHR_draco_mesh_compression?.bufferView);
    }
    for (const { skin, extensions } of json.nodes ?? []) {
        accessors.add(json.skins?.[skin]?.inverseBindMatrices);
        add(extensions?.EXT_mesh_gpu_instancing?.attributes);
    }
    for (const { samplers = [], extensions } of json.animations ?? []) {
        // MSFS material animations have samplers of their own
        const own = Object.values(extensions ?? {}).flatMap((extension) => extension.samplers ?? []);
        for (const { input, output } of [...samplers, ...own]) {
            add([input, output]);
        }
    }
    for (const accessor of [...accessors].map((index) => json.accessors?.[index])) {
        views.add(accessor?.bufferView);
        views.add(accessor?.sparse?.indices.bufferView);
        views.add(accessor?.sparse?.values.bufferView);
    }
    return views;
}

export { WorkspaceQuery, applyShown, leaveOutHidden, readShown, requestModel, serveWorkspace };
