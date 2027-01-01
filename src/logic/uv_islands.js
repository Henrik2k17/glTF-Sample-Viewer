// UV islands of a mesh, to remove faces by the part of the texture they use, and finding the same
// faces in another LOD.

/** For each vertex the first one that has the same values in all given arrays. */
function weldVertices(count, attributes) {
    const first = new Uint32Array(count);
    const size = 2 ** Math.ceil(Math.log2(count * 2 + 1));
    const slots = new Int32Array(size).fill(-1); // hash table with a vertex per slot
    const number = new Float32Array(1);
    const bits = new Int32Array(number.buffer);
    const isSame = (a, b) =>
        attributes.every(({ data, components }) => {
            for (let k = 0; k < components; k++) {
                if (data[a * components + k] !== data[b * components + k]) {
                    return false;
                }
            }
            return true;
        });
    for (let vertex = 0; vertex < count; vertex++) {
        let hash = 0;
        for (const { data, components } of attributes) {
            for (let k = vertex * components; k < (vertex + 1) * components; k++) {
                number[0] = data[k] + 0; // -0 is the same as 0
                hash = Math.imul(hash ^ bits[0], 0x9e3779b1);
                hash ^= hash >>> 15;
            }
        }
        let slot = hash & (size - 1);
        while (slots[slot] !== -1 && !isSame(slots[slot], vertex)) {
            slot = (slot + 1) & (size - 1);
        }
        if (slots[slot] === -1) {
            slots[slot] = vertex;
        }
        first[vertex] = slots[slot];
    }
    return first;
}

/**
 * Triangles belong to the same island when they are connected on the mesh as well as in the UVs.
 * So stacked islands (e.g. mirrored parts that share their texture) are separate ones. Without
 * UVs, these are the connected pieces of the mesh.
 * @param {{triangles: Uint32Array, positions: Float32Array, uvs: Float32Array | undefined}} mesh
 * @returns {{islandOf: Uint32Array, count: number}} island of each triangle
 */
function findIslands({ triangles, positions, uvs }) {
    const parent = weldVertices(positions.length / 3, [
        { data: positions, components: 3 },
        ...(uvs === undefined ? [] : [{ data: uvs, components: 2 }])
    ]);
    const root = (vertex) => {
        while (parent[vertex] !== vertex) {
            parent[vertex] = parent[parent[vertex]];
            vertex = parent[vertex];
        }
        return vertex;
    };
    for (let i = 0; i < triangles.length; i += 3) {
        const a = root(triangles[i]);
        parent[root(triangles[i + 1])] = a;
        parent[root(triangles[i + 2])] = a;
    }
    const numbers = new Map(); // root vertex -> island
    const islandOf = new Uint32Array(triangles.length / 3);
    for (let i = 0; i < islandOf.length; i++) {
        const key = root(triangles[i * 3]);
        if (!numbers.has(key)) {
            numbers.set(key, numbers.size);
        }
        islandOf[i] = numbers.get(key);
    }
    return { islandOf, count: numbers.size };
}

/** Barycentric coordinates of a UV point in a triangle, undefined outside of it. */
function locateInTriangle(uvs, [a, b, c], u, v) {
    const [ua, va, ub, vb, uc, vc] = [a, b, c].flatMap((i) => [uvs[i * 2], uvs[i * 2 + 1]]);
    const area = (ub - ua) * (vc - va) - (uc - ua) * (vb - va);
    if (area === 0) {
        return undefined;
    }
    const wb = ((u - ua) * (vc - va) - (uc - ua) * (v - va)) / area;
    const wc = ((ub - ua) * (v - va) - (u - ua) * (vb - va)) / area;
    return wb >= 0 && wc >= 0 && wb + wc <= 1 ? [1 - wb - wc, wb, wc] : undefined;
}

/** All faces at a UV point, also those on top of each other. */
function facesAt({ triangles, uvs, islandOf, bounds }, u, v) {
    const faces = [];
    const isNear = bounds.map(([u0, v0, u1, v1]) => u >= u0 && u <= u1 && v >= v0 && v <= v1);
    for (let face = 0; face < islandOf.length; face++) {
        if (isNear[islandOf[face]] && locateInTriangle(uvs, triangles.subarray(face * 3, face * 3 + 3), u, v)) {
            faces.push(face);
        }
    }
    return faces;
}

/** All faces that are completely in a UV rectangle. */
function facesInside({ triangles, uvs, islandOf }, [u0, v0, u1, v1]) {
    const isInside = (vertex) =>
        uvs[vertex * 2] >= u0 && uvs[vertex * 2] <= u1 && uvs[vertex * 2 + 1] >= v0 && uvs[vertex * 2 + 1] <= v1;
    const faces = [];
    for (let face = 0; face < islandOf.length; face++) {
        if (isInside(triangles[face * 3]) && isInside(triangles[face * 3 + 1]) && isInside(triangles[face * 3 + 2])) {
            faces.push(face);
        }
    }
    return faces;
}

/** All faces of some islands. */
function facesOfIslands({ islandOf }, islands) {
    const wanted = new Set(islands);
    const faces = [];
    islandOf.forEach((island, face) => wanted.has(island) && faces.push(face));
    return faces;
}

/** UV bounds of each island: [minU, minV, maxU, maxV] per island. */
function islandBounds({ triangles, uvs, islandOf, count }) {
    const bounds = Array.from({ length: count }, () => [Infinity, Infinity, -Infinity, -Infinity]);
    triangles.forEach((vertex, i) => {
        const box = bounds[islandOf[Math.floor(i / 3)]];
        box[0] = Math.min(box[0], uvs[vertex * 2]);
        box[1] = Math.min(box[1], uvs[vertex * 2 + 1]);
        box[2] = Math.max(box[2], uvs[vertex * 2]);
        box[3] = Math.max(box[3], uvs[vertex * 2 + 1]);
    });
    return bounds;
}

/** Squared distance of a point to a triangle (Ericson, Real-Time Collision Detection, 5.1.5). */
function distanceToTriangle(p, a, b, c) {
    const sub = (x, y) => [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
    const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
    const ab = sub(b, a);
    const ac = sub(c, a);
    const distance = (s, t) => {
        const d = sub(p, a).map((value, k) => value - ab[k] * s - ac[k] * t);
        return dot(d, d);
    };
    const ap = sub(p, a);
    const d1 = dot(ab, ap);
    const d2 = dot(ac, ap);
    if (d1 <= 0 && d2 <= 0) return distance(0, 0);
    const bp = sub(p, b);
    const d3 = dot(ab, bp);
    const d4 = dot(ac, bp);
    if (d3 >= 0 && d4 <= d3) return distance(1, 0);
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) return distance(d1 / (d1 - d3), 0);
    const cp = sub(p, c);
    const d5 = dot(ab, cp);
    const d6 = dot(ac, cp);
    if (d6 >= 0 && d5 <= d6) return distance(0, 1);
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) return distance(0, d2 / (d2 - d6));
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
        const t = (d4 - d3) / (d4 - d3 + (d5 - d6));
        return distance(1 - t, t);
    }
    const sum = va + vb + vc;
    return sum === 0 ? Infinity : distance(vb / sum, vc / sum);
}

/** The triangle closest to a point, of those wanted. */
function closestTriangle({ triangles, positions }, point, isWanted) {
    let closest = undefined;
    let least = Infinity;
    const corner = (i) => positions.subarray(triangles[i] * 3, triangles[i] * 3 + 3);
    /** Whether the triangle's bounding box is closer than the closest triangle so far. */
    const isNear = (i) => {
        let distance = 0;
        for (let axis = 0; axis < 3; axis++) {
            const a = positions[triangles[i] * 3 + axis];
            const b = positions[triangles[i + 1] * 3 + axis];
            const c = positions[triangles[i + 2] * 3 + axis];
            distance += Math.max(0, Math.min(a, b, c) - point[axis], point[axis] - Math.max(a, b, c)) ** 2;
        }
        return distance < least;
    };
    for (let i = 0; i < triangles.length; i += 3) {
        if (isNear(i) && isWanted(i / 3)) {
            const distance = distanceToTriangle(point, corner(i), corner(i + 1), corner(i + 2));
            if (distance < least) {
                least = distance;
                closest = i / 3;
            }
        }
    }
    return closest;
}

// Places in a triangle that are looked up, as weights of its corners; the center comes first
const Samples = [
    [1 / 3, 1 / 3, 1 / 3],
    [0.7, 0.15, 0.15],
    [0.15, 0.7, 0.15],
    [0.15, 0.15, 0.7],
    [0.45, 0.45, 0.1],
    [0.45, 0.1, 0.45],
    [0.1, 0.45, 0.45]
];

const GridSize = 256; // cells of the UV bounds per side

/** Finds the triangles around a UV point. */
function triangleGrid({ triangles, uvs }) {
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const vertex of triangles) {
        for (const axis of [0, 1]) {
            bounds[axis] = Math.min(bounds[axis], uvs[vertex * 2 + axis]);
            bounds[axis + 2] = Math.max(bounds[axis + 2], uvs[vertex * 2 + axis]);
        }
    }
    const cellOf = (value, axis) => {
        const size = bounds[axis + 2] - bounds[axis] || 1;
        return Math.min(GridSize - 1, Math.max(0, Math.floor(((value - bounds[axis]) / size) * GridSize)));
    };
    const cells = new Map();
    for (let i = 0; i < triangles.length; i += 3) {
        const corners = [0, 1, 2].map((k) => triangles[i + k] * 2);
        const [us, vs] = [0, 1].map((axis) => corners.map((corner) => cellOf(uvs[corner + axis], axis)));
        for (let y = Math.min(...vs); y <= Math.max(...vs); y++) {
            for (let x = Math.min(...us); x <= Math.max(...us); x++) {
                const cell = y * GridSize + x;
                cells.has(cell) ? cells.get(cell).push(i / 3) : cells.set(cell, [i / 3]);
            }
        }
    }
    return (u, v) => cells.get(cellOf(v, 1) * GridSize + cellOf(u, 0)) ?? [];
}

/**
 * Finds the triangles of another LOD that are where triangles were removed: at the same place of
 * the texture, and with stacked islands at the same place of the model. Where the LOD's texture
 * layout has nothing to compare with, a triangle goes with the others of its island. A triangle
 * is removed only if most of it is: one of a lower LOD covers many of the original.
 * @param {{triangles, positions, uvs, removed: Uint8Array}[]} sources the original meshes;
 *   removed: per triangle
 * @param {{triangles, positions, uvs}} mesh of the LOD, positions in the same space
 * @returns {Uint32Array} the triangles to keep
 */
function keepSameTriangles(sources, mesh) {
    const { triangles, positions, uvs } = mesh;
    const grids = sources.map(triangleGrid);
    const { islandOf, count } = findIslands(mesh);
    const votes = new Int32Array(count); // > 0: most are removed
    /** 1: removed at this place of a triangle, -1: kept, 0: nothing to compare with */
    const decide = (corners, sample) => {
        const at = (data, components) =>
            Array.from({ length: components }, (_, k) =>
                corners.reduce((sum, corner, i) => sum + sample[i] * data[corner * components + k], 0)
            );
        const [u, v] = at(uvs, 2);
        const place = at(positions, 3);
        let least = Infinity;
        let decision = 0;
        sources.forEach((source, index) => {
            for (const candidate of grids[index](u, v)) {
                const vertices = source.triangles.subarray(candidate * 3, candidate * 3 + 3);
                const weights = locateInTriangle(source.uvs, vertices, u, v);
                if (weights === undefined) {
                    continue;
                }
                const offset = place.map(
                    (value, k) => value - weights.reduce((sum, w, i) => sum + w * source.positions[vertices[i] * 3 + k], 0)
                );
                const distance = Math.hypot(...offset);
                if (distance < least) {
                    least = distance;
                    decision = source.removed[candidate] ? 1 : -1;
                }
            }
        });
        return decision;
    };
    const decisions = Int8Array.from(islandOf, (island, triangle) => {
        const corners = triangles.subarray(triangle * 3, triangle * 3 + 3);
        let decision = decide(corners, Samples[0]);
        if (decision > 0) {
            const sum = Samples.slice(1).reduce((all, sample) => all + decide(corners, sample), decision);
            decision = sum > 0 ? 1 : -1;
        }
        votes[island] += decision;
        return decision;
    });
    return triangles.filter((_, i) => {
        const triangle = Math.floor(i / 3);
        return (decisions[triangle] || votes[islandOf[triangle]]) <= 0;
    });
}

export { closestTriangle, facesAt, facesInside, facesOfIslands, findIslands, islandBounds, keepSameTriangles };
