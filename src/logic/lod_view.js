// Shows a lower LOD of the loaded aircraft in its place (Decal Livery tab): loaded beside LOD 0,
// with the same textures, and shown like it, in the same pose.

import { applySnapshot, takeSnapshot } from "./painter_lods.js";
import { assembleLod } from "./msfs_package.js";

class LodView {
    /** @param {GltfState} state of LOD 0 */
    constructor(view, resourceLoader, state) {
        this.view = view;
        this.resourceLoader = resourceLoader;
        this.state = state;
        this.loaded = new Map(); // LOD -> see load
    }

    /**
     * @param {number} lod
     * @param {{preset: object, items: object[], livery: object, foldersFirst: boolean}} options
     * @returns {Promise<{state: GltfState, nodes: object[], wrapperNodes: Object<string, number>}
     *   | undefined>} nodes: as assembled; wrapperNodes: entry ID -> index of its node; undefined:
     *   the aircraft doesn't have the LOD, or another one was loaded meanwhile
     */
    async load(lod, { preset, items, livery, foldersFirst }) {
        const { gltf: shown } = this.state;
        const snapshot = this.#takeSnapshot(items);
        const known = this.loaded.get(lod);
        if (known !== undefined && [...snapshot.wanted].every((id) => known.wanted.has(id))) {
            applySnapshot(this.view, known.state, snapshot, known.wrapperNodes);
            return known;
        }
        const json = await assembleLod(preset, items, livery, foldersFirst, { ...snapshot, lod });
        if (json.meshes === undefined || shown !== this.state.gltf) {
            return undefined;
        }
        const url = URL.createObjectURL(new Blob([JSON.stringify(json)], { type: "model/gltf+json" }));
        let gltf;
        try {
            gltf = await this.resourceLoader.loadGltf(url, undefined, false, { texturesOf: shown });
        } finally {
            URL.revokeObjectURL(url);
        }
        if (shown !== this.state.gltf) {
            this.resourceLoader.unloadGltf(gltf);
            return undefined;
        }
        this.#unload(known);
        const state = this.view.createState();
        state.gltf = gltf;
        const { wrapperNodes } = json.extras;
        const entry = { state, nodes: json.nodes, wrapperNodes, wanted: snapshot.wanted };
        this.loaded.set(lod, entry);
        applySnapshot(this.view, state, this.#takeSnapshot(items), wrapperNodes);
        return entry;
    }

    /** Brings a loaded LOD into the pose LOD 0 has now. */
    update({ state, wrapperNodes }, items) {
        applySnapshot(this.view, state, this.#takeSnapshot(items), wrapperNodes);
    }

    /** Draws it with what is set for LOD 0. */
    render({ state }, width, height) {
        const { userCamera, environment, renderingParameters } = this.state;
        Object.assign(state, { userCamera, environment, renderingParameters });
        this.view.renderFrame(state, width, height);
    }

    /** Has to be called before LOD 0 is unloaded: its textures are used. */
    release() {
        this.loaded.forEach((entry) => this.#unload(entry));
        this.loaded.clear();
    }

    #takeSnapshot(items) {
        this.view.applyPose(this.state); // it isn't drawn while another LOD is shown
        return takeSnapshot(this.view, this.state, items);
    }

    #unload(entry) {
        if (entry !== undefined) {
            this.resourceLoader.unloadGltf(entry.state.gltf);
        }
    }
}

export { LodView };
