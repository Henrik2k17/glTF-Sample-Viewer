// The mesh tool of the export workspace: takes nodes' meshes away and faces by UV island
// (uv_islands.js). Only the loaded model changes, so view and exports follow by themselves; the
// lower LODs are loaded for the export only and get the same changes there (applyToLod).

import { closestTriangle, findIslands, islandBounds, keepSameTriangles } from "./uv_islands.js";

class MeshEditor {
    constructor(view, state) {
        this.view = view;
        this.state = state;
        this.reset();
    }

    /** Forgets the edits, for a new model. */
    reset() {
        this.removedMeshes = new Map(); // node index -> its mesh index
        this.removedIslands = new Map(); // "node/primitive" -> Set of islands
        this.geometries = new Map(); // "node/primitive" -> see geometry
    }

    get isEdited() {
        return this.removedMeshes.size > 0 || this.removedIslands.size > 0;
    }

    meshOf(nodeIndex) {
        const { gltf } = this.state;
        return gltf.meshes[gltf.nodes[nodeIndex].mesh ?? this.removedMeshes.get(nodeIndex)];
    }

    /**
     * The shown nodes with a mesh, and the removed ones.
     * @param {(node, index) => string} nameOf
     */
    listNodes(nameOf) {
        const { gltf } = this.state;
        const { shownNodes, isPrimitiveShown } = this.view.exportOptions(this.state);
        const rows = [];
        gltf.nodes.forEach((node, index) => {
            const mesh = this.meshOf(index);
            if (mesh === undefined || !shownNodes.has(node)) {
                return;
            }
            const parts = mesh.primitives.flatMap((primitive, primitiveIndex) => {
                const removedIslands = this.removedIslands.get(`${index}/${primitiveIndex}`)?.size ?? 0;
                if (primitive.mode < 4 || (removedIslands === 0 && !isPrimitiveShown(primitive))) {
                    return [];
                }
                const count = gltf.accessors[primitive.indices ?? primitive.attributes.POSITION].count;
                return {
                    primitive: primitiveIndex,
                    material: gltf.materials[primitive.material]?.name ?? "no material",
                    triangles: primitive.mode === 4 ? Math.floor(count / 3) : Math.max(0, count - 2),
                    removedIslands
                };
            });
            if (parts.length > 0) {
                rows.push({
                    index,
                    name: nameOf(node, index),
                    parts,
                    triangles: parts.reduce((sum, { triangles }) => sum + triangles, 0),
                    removed: this.removedMeshes.has(index)
                });
            }
        });
        return rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    }

    setNodesRemoved(nodeIndices, removed) {
        const { gltf } = this.state;
        for (const index of nodeIndices) {
            const node = gltf.nodes[index];
            if (removed && node.mesh !== undefined) {
                this.removedMeshes.set(index, node.mesh);
                node.mesh = undefined;
            } else if (!removed && this.removedMeshes.has(index)) {
                node.mesh = this.removedMeshes.get(index);
                this.removedMeshes.delete(index);
            }
        }
        this.view.updateDrawables(this.state);
    }

    /**
     * A primitive as loaded, with its islands (see findIslands).
     * @returns {object | undefined} undefined without UVs
     */
    geometry(nodeIndex, primitiveIndex) {
        const key = `${nodeIndex}/${primitiveIndex}`;
        if (!this.geometries.has(key)) {
            const primitive = this.meshOf(nodeIndex).primitives[primitiveIndex];
            const { triangles, uvs } = this.view.readTriangles(this.state, primitive);
            let geometry = undefined;
            if (uvs !== undefined) {
                // islands don't depend on the pose
                const positions = this.worldPositions(nodeIndex, primitiveIndex);
                const islands = findIslands({ triangles, positions, uvs });
                geometry = { triangles, uvs, ...islands };
                geometry.bounds = islandBounds(geometry);
            }
            this.geometries.set(key, geometry);
        }
        return this.geometries.get(key);
    }

    worldPositions(nodeIndex, primitiveIndex) {
        const node = this.state.gltf.nodes[nodeIndex];
        return this.view.readWorldPositions(this.state, node, this.meshOf(nodeIndex).primitives[primitiveIndex]);
    }

    islandsRemoved(nodeIndex, primitiveIndex) {
        return this.removedIslands.get(`${nodeIndex}/${primitiveIndex}`) ?? new Set();
    }

    setIslandsRemoved(nodeIndex, primitiveIndex, islands, removed) {
        const key = `${nodeIndex}/${primitiveIndex}`;
        const all = new Set(this.removedIslands.get(key));
        islands.forEach((island) => (removed ? all.add(island) : all.delete(island)));
        const { triangles, islandOf } = this.geometry(nodeIndex, primitiveIndex);
        const kept = all.size > 0 ? triangles.filter((_, i) => !all.has(islandOf[Math.floor(i / 3)])) : undefined;
        this.view.setTriangles(this.state, this.state.gltf.nodes[nodeIndex], primitiveIndex, kept);
        all.size > 0 ? this.removedIslands.set(key, all) : this.removedIslands.delete(key);
    }

    /** The island at a place on the node's surface, e.g. where the user clicked. */
    islandAt(nodeIndex, primitiveIndex, position) {
        const geometry = this.geometry(nodeIndex, primitiveIndex);
        if (geometry === undefined) {
            return undefined;
        }
        const removed = this.islandsRemoved(nodeIndex, primitiveIndex);
        const mesh = { triangles: geometry.triangles, positions: this.worldPositions(nodeIndex, primitiveIndex) };
        const triangle = closestTriangle(mesh, position, (i) => !removed.has(geometry.islandOf[i]));
        return geometry.islandOf[triangle];
    }

    /** The edges of islands as lines in world space. */
    outline(nodeIndex, primitiveIndex, islands) {
        const { triangles, islandOf } = this.geometry(nodeIndex, primitiveIndex);
        const positions = this.worldPositions(nodeIndex, primitiveIndex);
        const wanted = new Set(islands);
        const shown = triangles.filter((_, i) => wanted.has(islandOf[Math.floor(i / 3)]));
        const lines = new Float32Array(shown.length * 6);
        shown.forEach((from, i) => {
            const to = shown[i % 3 === 2 ? i - 2 : i + 1];
            for (let axis = 0; axis < 3; axis++) {
                lines[i * 6 + axis] = positions[from * 3 + axis];
                lines[i * 6 + 3 + axis] = positions[to * 3 + axis];
            }
        });
        return lines;
    }

    /**
     * The edits for other LODs, to be made with applyToLod; later edits don't change it.
     * @param {(node) => string} nodeKey the same for the same node in all LODs
     * @param {(material) => string} materialKey
     * @returns {Map<string, object[] | undefined>} node key -> its primitives, see
     *   keepSameTriangles; undefined: removed completely
     */
    snapshot(nodeKey, materialKey) {
        const { gltf } = this.state;
        // several nodes can have the same key: their faces are told apart by their place
        const nodesByKey = new Map();
        gltf.nodes.forEach((node, index) => {
            if (this.meshOf(index) !== undefined) {
                const key = nodeKey(node);
                nodesByKey.set(key, [...(nodesByKey.get(key) ?? []), index]);
            }
        });
        const hasEdits = new Set([...this.removedIslands.keys()].map((key) => Number(key.split("/")[0])));
        const edits = new Map();
        for (const [key, nodes] of nodesByKey) {
            if (nodes.every((index) => this.removedMeshes.has(index))) {
                edits.set(key, undefined);
            } else if (nodes.some((index) => this.removedMeshes.has(index) || hasEdits.has(index))) {
                edits.set(
                    key,
                    nodes.flatMap((index) => this.readSources(index, materialKey))
                );
            }
        }
        return edits;
    }

    /** A node's primitives as loaded, with what is removed of them. */
    readSources(nodeIndex, materialKey) {
        return this.meshOf(nodeIndex).primitives.flatMap((primitive, primitiveIndex) => {
            if (primitive.mode < 4) {
                return [];
            }
            const islands = this.islandsRemoved(nodeIndex, primitiveIndex);
            const { triangles, uvs } = this.view.readTriangles(this.state, primitive);
            const removed = new Uint8Array(triangles.length / 3);
            if (this.removedMeshes.has(nodeIndex)) {
                removed.fill(1);
            } else if (islands.size > 0) {
                const { islandOf } = this.geometry(nodeIndex, primitiveIndex);
                islandOf.forEach((island, i) => (removed[i] = islands.has(island) ? 1 : 0));
            }
            return {
                material: materialKey(this.state.gltf.materials[primitive.material]),
                triangles,
                uvs,
                positions: this.worldPositions(nodeIndex, primitiveIndex),
                removed
            };
        });
    }
}

/**
 * Removes from a loaded LOD in the same pose what a snapshot has removed.
 * @param {Map} edits see MeshEditor.snapshot, which also describes the keys
 */
function applyToLod(edits, view, state, nodeKey, materialKey) {
    const { gltf } = state;
    for (const node of gltf.nodes) {
        const key = nodeKey(node);
        if (!edits.has(key) || node.mesh === undefined) {
            continue;
        }
        const sources = edits.get(key);
        if (sources === undefined) {
            node.mesh = undefined;
            continue;
        }
        gltf.meshes[node.mesh].primitives.forEach((primitive, primitiveIndex) => {
            if (primitive.mode < 4) {
                return;
            }
            const material = materialKey(gltf.materials[primitive.material]);
            const same = sources.filter((source) => source.material === material);
            const compared = same.length > 0 ? same : sources;
            if (!compared.some(({ removed }) => removed.includes(1))) {
                return;
            }
            const { triangles, uvs } = view.readTriangles(state, primitive);
            let kept = new Uint32Array(0);
            if (compared.some(({ removed }) => removed.includes(0))) {
                const comparable = compared.filter((source) => source.uvs !== undefined);
                if (uvs === undefined || comparable.length === 0) {
                    return;
                }
                const positions = view.readWorldPositions(state, node, primitive);
                kept = keepSameTriangles(comparable, { triangles, uvs, positions });
            }
            view.setTriangles(state, node, primitiveIndex, kept);
        });
    }
}

export { MeshEditor, applyToLod };
