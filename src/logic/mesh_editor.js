// The mesh tool of the export workspace: takes nodes' meshes and single faces away, also by
// UV island or element (uv_islands.js). Faces are numbers of triangles in the primitive as loaded.
// Only the loaded model changes, so view and exports follow by themselves; the lower LODs are
// loaded for the export only and get the same changes there (applyToLod).

import { closestTriangle, facesOfIslands, findIslands, islandBounds, keepSameTriangles } from "./uv_islands.js";

class MeshEditor {
    constructor(view, state) {
        this.view = view;
        this.state = state;
        this.reset();
    }

    /** Forgets the edits, for a new model. */
    reset() {
        this.removedMeshes = new Map(); // node index -> its mesh index
        this.removedFaces = new Map(); // "node/primitive" -> Set of faces
        this.geometries = new Map(); // "node/primitive" -> see geometry
        this.elements = new Map(); // node -> see elementsOf
        this.sources = new Map(); // "node/primitive" -> see readPrimitive
        this.positions = new Map(); // "node/primitive" -> { pose, positions }, see worldPositions
    }

    get isEdited() {
        return this.removedMeshes.size > 0 || this.removedFaces.size > 0;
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
                const removedFaces = this.facesRemoved(index, primitiveIndex).size;
                if (primitive.mode < 4 || (removedFaces === 0 && !isPrimitiveShown(primitive))) {
                    return [];
                }
                const count = gltf.accessors[primitive.indices ?? primitive.attributes.POSITION].count;
                return {
                    primitive: primitiveIndex,
                    material: gltf.materials[primitive.material]?.name ?? "no material",
                    triangles: primitive.mode === 4 ? Math.floor(count / 3) : Math.max(0, count - 2),
                    removedFaces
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
     * A primitive as loaded, with its islands (see findIslands) and, if it has UVs, their bounds.
     */
    geometry(nodeIndex, primitiveIndex) {
        const key = `${nodeIndex}/${primitiveIndex}`;
        if (!this.geometries.has(key)) {
            const { triangles, uvs } = this.readPrimitive(nodeIndex, primitiveIndex);
            // islands don't depend on the pose
            const positions = this.worldPositions(nodeIndex, primitiveIndex);
            const geometry = { triangles, uvs, ...findIslands({ triangles, positions, uvs }) };
            if (uvs !== undefined) {
                geometry.bounds = islandBounds(geometry);
            }
            this.geometries.set(key, geometry);
        }
        return this.geometries.get(key);
    }

    /**
     * The elements of a node: pieces of its mesh that are connected, also across materials.
     * @returns {Map<number, Uint32Array>} primitive -> element of each face
     */
    elementsOf(nodeIndex) {
        if (!this.elements.has(nodeIndex)) {
            const parts = this.meshOf(nodeIndex).primitives.flatMap((primitive, index) =>
                primitive.mode < 4
                    ? []
                    : {
                          index,
                          triangles: this.readPrimitive(nodeIndex, index).triangles,
                          positions: this.worldPositions(nodeIndex, index)
                      }
            );
            // all primitives as one mesh
            const length = (name) => parts.reduce((sum, part) => sum + part[name].length, 0);
            const triangles = new Uint32Array(length("triangles"));
            const positions = new Float32Array(length("positions"));
            let corner = 0;
            let offset = 0;
            for (const part of parts) {
                part.firstFace = corner / 3;
                part.triangles.forEach((vertex) => (triangles[corner++] = vertex + offset / 3));
                positions.set(part.positions, offset);
                offset += part.positions.length;
            }
            const { islandOf } = findIslands({ triangles, positions });
            const elements = parts.map(({ index, firstFace, triangles }) => [
                index,
                islandOf.slice(firstFace, firstFace + triangles.length / 3)
            ]);
            this.elements.set(nodeIndex, new Map(elements));
        }
        return this.elements.get(nodeIndex);
    }

    /**
     * All faces that belong to a face.
     * @param {"face" | "element" | "island"} mode
     * @param {object} row of the node, see listNodes
     * @returns {{node: number, primitive: number, faces: number[]}[]}
     */
    facesWith(mode, row, primitiveIndex, face) {
        const node = row.index;
        if (mode === "face") {
            return [{ node, primitive: primitiveIndex, faces: [face] }];
        }
        if (mode === "island") {
            const geometry = this.geometry(node, primitiveIndex);
            return [{ node, primitive: primitiveIndex, faces: facesOfIslands(geometry, [geometry.islandOf[face]]) }];
        }
        const elements = this.elementsOf(node);
        const element = elements.get(primitiveIndex)[face];
        return row.parts
            .map(({ primitive }) => ({
                node,
                primitive,
                faces: facesOfIslands({ islandOf: elements.get(primitive) }, [element])
            }))
            .filter(({ faces }) => faces.length > 0);
    }

    /**
     * What is completely in a box, and has a visible face if the box asks for it.
     * @param {"node" | "face" | "element" | "island"} mode
     * @param {object[]} rows the nodes to look at, see listNodes
     * @param {ViewBox} box see GltfView.readViewBox
     * @returns {{node: number, primitive: number, faces: number[]}[]}
     */
    findInBox(mode, rows, box) {
        return rows.flatMap((row) => {
            const node = row.index;
            const parts = row.parts.flatMap(({ primitive }) => {
                const source = this.meshOf(node).primitives[primitive];
                const { triangles } = this.readPrimitive(node, primitive);
                const positions = this.worldPositions(node, primitive);
                const removed = this.facesRemoved(node, primitive);
                const inside = box.facesInside(triangles, positions);
                const faces = removed.size > 0 ? inside.filter((face) => !removed.has(face)) : inside;
                const facing = box.facingOf(this.state.gltf.nodes[node], source);
                const isVisible = (face) => box.isVisible(face, triangles, positions, facing);
                return { node, primitive, faces, isVisible, removed, count: triangles.length / 3 - removed.size };
            });
            const found = parts.filter(({ faces }) => faces.length > 0);
            if (found.length === 0) {
                return [];
            }
            if (mode === "node") {
                const isWhole = parts.every(({ faces, count }) => faces.length === count);
                return isWhole && found.some(({ faces, isVisible }) => faces.some(isVisible)) ? found : [];
            }
            if (mode === "face") {
                return found.map((part) => ({ ...part, faces: part.faces.filter(part.isVisible) }));
            }
            if (mode === "island") {
                return found.flatMap((part) => wholeGroups([part], [this.geometry(node, part.primitive).islandOf]));
            }
            const elements = this.elementsOf(node);
            return wholeGroups(
                parts,
                parts.map(({ primitive }) => elements.get(primitive))
            );
        });
    }

    worldPositions(nodeIndex, primitiveIndex) {
        const key = `${nodeIndex}/${primitiveIndex}`;
        const node = this.state.gltf.nodes[nodeIndex];
        const pose = this.view.readPose(this.state, node);
        const known = this.positions.get(key);
        if (known?.pose.every((matrix, i) => matrix.every((value, k) => value === pose[i][k]))) {
            return known.positions;
        }
        const primitive = this.meshOf(nodeIndex).primitives[primitiveIndex];
        const positions = this.view.readWorldPositions(this.state, node, primitive);
        this.positions.set(key, { pose, positions });
        return positions;
    }

    /** See GltfView.readTriangles. */
    readPrimitive(nodeIndex, primitiveIndex) {
        const key = `${nodeIndex}/${primitiveIndex}`;
        if (!this.sources.has(key)) {
            const primitive = this.meshOf(nodeIndex).primitives[primitiveIndex];
            this.sources.set(key, this.view.readTriangles(this.state, primitive));
        }
        return this.sources.get(key);
    }

    /** Reads the meshes of nodes while nothing else is to do, so that the first box is as fast as later ones. */
    prepare(rows) {
        const parts = rows.flatMap(({ index, parts }) => parts.map(({ primitive }) => [index, primitive]));
        const sources = this.sources; // another object after reset
        const work = (deadline) => {
            while (parts.length > 0 && sources === this.sources && deadline.timeRemaining() > 4) {
                const [node, primitive] = parts.pop();
                this.readPrimitive(node, primitive);
                this.worldPositions(node, primitive);
            }
            if (parts.length > 0 && sources === this.sources) {
                requestIdleCallback(work);
            }
        };
        requestIdleCallback(work);
    }

    facesRemoved(nodeIndex, primitiveIndex) {
        return this.removedFaces.get(`${nodeIndex}/${primitiveIndex}`) ?? new Set();
    }

    setFacesRemoved(nodeIndex, primitiveIndex, faces, removed) {
        const key = `${nodeIndex}/${primitiveIndex}`;
        const all = new Set(this.removedFaces.get(key));
        faces.forEach((face) => (removed ? all.add(face) : all.delete(face)));
        const { triangles } = this.readPrimitive(nodeIndex, primitiveIndex);
        const kept = all.size > 0 ? triangles.filter((_, i) => !all.has(Math.floor(i / 3))) : undefined;
        this.view.setTriangles(this.state, this.state.gltf.nodes[nodeIndex], primitiveIndex, kept);
        all.size > 0 ? this.removedFaces.set(key, all) : this.removedFaces.delete(key);
    }

    /** The face at a place on the node's surface, e.g. where the user clicked. */
    faceAt(nodeIndex, primitiveIndex, position) {
        const { triangles } = this.readPrimitive(nodeIndex, primitiveIndex);
        const removed = this.facesRemoved(nodeIndex, primitiveIndex);
        const mesh = { triangles, positions: this.worldPositions(nodeIndex, primitiveIndex) };
        return closestTriangle(mesh, position, (face) => !removed.has(face));
    }

    /** The edges of faces as lines in world space. */
    outline(nodeIndex, primitiveIndex, faces) {
        const { triangles } = this.readPrimitive(nodeIndex, primitiveIndex);
        const positions = this.worldPositions(nodeIndex, primitiveIndex);
        const lines = new Float32Array(faces.size * 18);
        let offset = 0;
        for (const face of faces) {
            for (let corner = 0; corner < 3; corner++) {
                for (const vertex of [triangles[face * 3 + corner], triangles[face * 3 + ((corner + 1) % 3)]]) {
                    for (let axis = 0; axis < 3; axis++) {
                        lines[offset++] = positions[vertex * 3 + axis];
                    }
                }
            }
        }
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
        const hasEdits = new Set([...this.removedFaces.keys()].map((key) => Number(key.split("/")[0])));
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
            const { triangles, uvs } = this.readPrimitive(nodeIndex, primitiveIndex);
            const removed = new Uint8Array(triangles.length / 3);
            if (this.removedMeshes.has(nodeIndex)) {
                removed.fill(1);
            } else {
                this.facesRemoved(nodeIndex, primitiveIndex).forEach((face) => (removed[face] = 1));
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
 * The faces of those groups (islands or elements) that are completely in a box and can be seen.
 * @param {object[]} parts see findInBox; a group can have faces in several
 * @param {Uint32Array[]} groupOf per part the group of each of its faces
 */
function wholeGroups(parts, groupOf) {
    const missing = new Map(); // group -> its faces that are not in the box
    const visible = new Set();
    parts.forEach(({ faces, removed }, i) => {
        groupOf[i].forEach((group, face) => {
            if (!removed.has(face)) {
                missing.set(group, (missing.get(group) ?? 0) + 1);
            }
        });
        for (const face of faces) {
            missing.set(groupOf[i][face], missing.get(groupOf[i][face]) - 1);
        }
    });
    parts.forEach(({ faces, isVisible }, i) => {
        for (const face of faces) {
            const group = groupOf[i][face];
            if (!visible.has(group) && missing.get(group) === 0 && isVisible(face)) {
                visible.add(group);
            }
        }
    });
    return parts.map((part, i) => ({ ...part, faces: part.faces.filter((face) => visible.has(groupOf[i][face])) }));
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
