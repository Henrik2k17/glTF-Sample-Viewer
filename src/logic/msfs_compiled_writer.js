// Adds meshes to a glTF compiled by the MSFS 2024 package builder (ASOBO_asset_optimized), in the
// builder's own layout. The renderer's msfs_compiled.js describes and reads that layout.

const ArrayBufferTarget = 34962;
const IndexBufferTarget = 34963;
const [Byte, Short, UnsignedShort, UnsignedInt, Float] = [5120, 5122, 5123, 5125, 5126];
const VertexView = "BufferViewVertexND";
const IndexViews = { [UnsignedShort]: "BufferViewIndexU16", [UnsignedInt]: "BufferViewIndexU32" };
const VertexStride = 36;
const HalfOne = 0x3c00;

// VertexType "VTX", in the order of the builder's accessors
const VertexLayout = [
    ["POSITION", 0, Float, "VEC3"],
    ["TANGENT", 12, Byte, "VEC4"],
    ["NORMAL", 16, Byte, "VEC4"],
    ["TEXCOORD_0", 20, Short, "VEC2"], // half floats
    ["TEXCOORD_1", 24, Short, "VEC2"], // half floats
    ["COLOR_0", 28, UnsignedShort, "VEC4"] // half floats
];

const align4 = (length) => Math.ceil(length / 4) * 4;

const halfScratch = new DataView(new ArrayBuffer(4));

/** Bits of the nearest 16 bit float. */
function toHalf(value) {
    halfScratch.setFloat32(0, value);
    const bits = halfScratch.getUint32(0);
    const sign = (bits >>> 16) & 0x8000;
    const size = Math.abs(value);
    if (size >= 65520) {
        return sign | 0x7c00;
    }
    if (size < 2 ** -14) {
        return sign | Math.round(size * 2 ** 24);
    }
    const exponent = ((bits >>> 23) & 0xff) - 127;
    // a mantissa rounded up to 1024 carries into the exponent, as it should
    return sign | (((exponent + 15) << 10) + Math.round((size / 2 ** exponent - 1) * 1024));
}

const toSignedByte = (value) => Math.round(Math.min(Math.max(value, -1), 1) * 127);

/**
 * The builder's UVLength. How it is calculated isn't known; half the diagonal of the UVs' bounds
 * is what it writes for some meshes, and of the same order for the others.
 */
function estimateUvLength(uvs) {
    const [low, high] = [
        [Infinity, Infinity],
        [-Infinity, -Infinity]
    ];
    uvs.forEach((value, i) => {
        low[i % 2] = Math.min(low[i % 2], value);
        high[i % 2] = Math.max(high[i % 2], value);
    });
    return Math.hypot(high[0] - low[0], high[1] - low[1]) / 2;
}

/** A glTF node's own transform (column-major). */
function localMatrix({ matrix, translation, rotation, scale }) {
    if (matrix !== undefined) {
        return matrix;
    }
    const [x, y, z, w] = rotation ?? [0, 0, 0, 1];
    const [sx, sy, sz] = scale ?? [1, 1, 1];
    return [
        ...[1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)].map((value) => value * sx),
        0,
        ...[2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)].map((value) => value * sy),
        0,
        ...[2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)].map((value) => value * sz),
        0,
        ...(translation ?? [0, 0, 0]),
        1
    ];
}

/** a * b: first b, then a. */
const multiplyMatrices = (a, b) =>
    Array.from({ length: 16 }, (_, i) =>
        [0, 1, 2, 3].reduce((sum, k) => sum + a[k * 4 + (i % 4)] * b[Math.floor(i / 4) * 4 + k], 0)
    );

class CompiledModel {
    /**
     * @param {object} json the glTF, with a single buffer
     * @param {Uint8Array} binary its buffer
     */
    constructor(json, binary) {
        if (
            json.asset?.extensions?.ASOBO_asset_optimized === undefined ||
            json.buffers?.length !== 1 ||
            json.bufferViews.some(({ extensions }) => extensions !== undefined)
        ) {
            throw new Error("it isn't compiled, or its geometry is compressed");
        }
        this.json = json;
        for (const list of ["nodes", "meshes", "materials", "accessors", "scenes"]) {
            json[list] ??= [];
        }
        // Buffer views grow, so each keeps its content as a list of pieces until finish()
        this.contents = json.bufferViews.map(({ byteOffset = 0, byteLength }) => [
            binary.subarray(byteOffset, byteOffset + byteLength)
        ]);
    }

    /** A model without any meshes. */
    static create(binaryName) {
        const json = {
            asset: {
                version: "2.0",
                generator: "MSFS 2024 glTF viewer",
                extensions: {
                    ASOBO_asset_optimized: {
                        MajorVersion: 4,
                        MinorVersion: 8,
                        UseCheckerboardMaterialForMissingTextures: true,
                        UseOnlyFilenameForImageURI: true
                    },
                    ASOBO_normal_map_convention: { tangent_space_convention: "DirectX" }
                }
            },
            extensionsUsed: ["ASOBO_normal_map_convention", "ASOBO_asset_optimized"],
            scene: 0,
            scenes: [],
            nodes: [],
            meshes: [],
            materials: [],
            accessors: [],
            bufferViews: [],
            buffers: [{ byteLength: 0, uri: binaryName }]
        };
        return new CompiledModel(json, new Uint8Array());
    }

    /**
     * Appends data to the buffer view of a name.
     * @returns {{bufferView: number, byteOffset?: number}} where it is, for an accessor
     */
    append(name, properties, data) {
        let index = this.json.bufferViews.findIndex((bufferView) => bufferView.name === name);
        if (index < 0) {
            index = this.json.bufferViews.push({ buffer: 0, byteLength: 0, ...properties, name }) - 1;
            this.contents.push([]);
        }
        const bufferView = this.json.bufferViews[index];
        const byteOffset = bufferView.byteLength;
        bufferView.byteLength += data.byteLength;
        this.contents[index].push(data);
        return { bufferView: index, ...(byteOffset > 0 && { byteOffset }) };
    }

    /**
     * @param {string} name
     * @param {object[]} ranges one per material: { material, positions, normals, tangents, uvs,
     *   indices }, triangles counter-clockwise as in glTF
     * @returns {number} index of the new mesh
     */
    addMesh(name, ranges) {
        const { accessors, meshes } = this.json;
        const vertexCount = ranges.reduce((sum, { positions }) => sum + positions.length / 3, 0);
        const indexCount = ranges.reduce((sum, { indices }) => sum + indices.length, 0);
        const isLarge = ranges.some(({ positions }) => positions.length / 3 > 65535);
        const vertices = new DataView(new ArrayBuffer(vertexCount * VertexStride));
        const indices = new (isLarge ? Uint32Array : Uint16Array)(indexCount);
        const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };

        const primitives = [];
        const attributes = Object.fromEntries(
            VertexLayout.map(([attribute], i) => [attribute, accessors.length + i])
        );
        let [firstVertex, firstIndex] = [0, 0];
        for (const range of ranges) {
            const count = range.positions.length / 3;
            for (let i = 0; i < count; i++) {
                const offset = (firstVertex + i) * VertexStride;
                for (let c = 0; c < 3; c++) {
                    const position = Math.fround(range.positions[i * 3 + c]);
                    bounds.min[c] = Math.min(bounds.min[c], position);
                    bounds.max[c] = Math.max(bounds.max[c], position);
                    vertices.setFloat32(offset + c * 4, position, true);
                    vertices.setInt8(offset + 16 + c, toSignedByte(range.normals[i * 3 + c]));
                }
                vertices.setInt8(offset + 19, 127);
                for (let c = 0; c < 4; c++) {
                    vertices.setInt8(offset + 12 + c, toSignedByte(range.tangents[i * 4 + c]));
                    // the first UV set also serves as the second one
                    vertices.setUint16(offset + 20 + c * 2, toHalf(range.uvs[i * 2 + (c % 2)]), true);
                    vertices.setUint16(offset + 28 + c * 2, HalfOne, true);
                }
            }
            for (let i = 0; i < range.indices.length; i += 3) {
                // clockwise
                indices[firstIndex + i] = range.indices[i];
                indices[firstIndex + i + 1] = range.indices[i + 2];
                indices[firstIndex + i + 2] = range.indices[i + 1];
            }
            const uvLength = estimateUvLength(range.uvs);
            primitives.push({
                attributes,
                indices: accessors.length + VertexLayout.length,
                material: range.material,
                mode: 4,
                extras: {
                    ASOBO_primitive: {
                        ...(firstVertex > 0 && { BaseVertexIndex: firstVertex }),
                        PrimitiveCount: range.indices.length / 3,
                        ...(firstIndex > 0 && { StartIndex: firstIndex }),
                        UV2Length: uvLength,
                        UVLength: uvLength,
                        VertexCount: count,
                        VertexType: "VTX",
                        VertexVersion: 2
                    }
                }
            });
            firstVertex += count;
            firstIndex += range.indices.length;
        }

        const { bufferView, byteOffset = 0 } = this.append(
            VertexView,
            { byteStride: VertexStride, target: ArrayBufferTarget },
            new Uint8Array(vertices.buffer)
        );
        for (const [attribute, offset, componentType, type] of VertexLayout) {
            accessors.push({
                bufferView,
                ...(byteOffset + offset > 0 && { byteOffset: byteOffset + offset }),
                componentType,
                count: vertexCount,
                ...(attribute === "POSITION" && bounds),
                type,
                name: `${name}_vertices#0_${attribute}`
            });
        }
        const componentType = isLarge ? UnsignedInt : UnsignedShort;
        accessors.push({
            ...this.append(
                IndexViews[componentType],
                { target: IndexBufferTarget },
                new Uint8Array(indices.buffer)
            ),
            componentType,
            count: indexCount,
            type: "SCALAR",
            name: `${name}_indices#0`
        });
        return meshes.push({ primitives, name }) - 1;
    }

    /** Extends the model's bounding box by a node with a mesh, once the node has its place. */
    includeInBounds(nodeIndex) {
        const { nodes, meshes, accessors, asset } = this.json;
        let world = localMatrix(nodes[nodeIndex]);
        const parentOf = (index) => nodes.findIndex(({ children }) => children?.includes(index));
        for (let i = parentOf(nodeIndex); i >= 0; i = parentOf(i)) {
            world = multiplyMatrices(localMatrix(nodes[i]), world);
        }
        const { min, max } = accessors[meshes[nodes[nodeIndex].mesh].primitives[0].attributes.POSITION];
        const box = asset.extensions.ASOBO_asset_optimized;
        const low = box.BoundingBoxMin ?? [Infinity, Infinity, Infinity];
        const high = box.BoundingBoxMax ?? [-Infinity, -Infinity, -Infinity];
        for (let corner = 0; corner < 8; corner++) {
            const local = min.map((value, axis) => ((corner >> axis) & 1 ? max[axis] : value));
            [0, 1, 2].forEach((axis) => {
                const value = local.reduce((sum, v, k) => sum + world[k * 4 + axis] * v, world[12 + axis]);
                low[axis] = Math.min(low[axis], value);
                high[axis] = Math.max(high[axis], value);
            });
        }
        Object.assign(box, { BoundingBoxMax: high, BoundingBoxMin: low });
    }

    /** @returns {{json: object, binary: Uint8Array}} the glTF and its buffer */
    finish() {
        let length = 0;
        this.json.bufferViews.forEach((bufferView) => {
            const byteOffset = align4(length);
            delete bufferView.byteOffset;
            if (byteOffset > 0) {
                bufferView.byteOffset = byteOffset;
            }
            length = byteOffset + bufferView.byteLength;
        });
        const binary = new Uint8Array(length);
        this.json.bufferViews.forEach(({ byteOffset = 0 }, index) => {
            let offset = byteOffset;
            for (const piece of this.contents[index]) {
                binary.set(piece, offset);
                offset += piece.byteLength;
            }
        });
        this.json.buffers[0].byteLength = length;
        return { json: this.json, binary };
    }
}

export { CompiledModel, localMatrix, multiplyMatrices };
