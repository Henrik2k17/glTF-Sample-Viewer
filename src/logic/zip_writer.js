// Writes a .zip in memory. The entries are stored without compression (textures are compressed
// already).

const CrcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) {
        n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    }
    return n;
});

function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        crc = CrcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

const MaxSize = 0xffffffff; // more needs the Zip64 format

class ZipWriter {
    constructor() {
        this.parts = [];
        this.directory = [];
        this.size = 0;
        this.count = 0;
        const now = new Date();
        this.time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
        this.date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    }

    /**
     * @param {string} path with forward slashes
     * @param {Blob | string} content
     */
    async add(path, content) {
        const blob = content instanceof Blob ? content : new Blob([content]);
        const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
        const name = new TextEncoder().encode(path);
        // no await from here on: files may be added in parallel
        if (this.size + 30 + name.length + blob.size > MaxSize) {
            throw new Error("the .zip would be larger than 4 GB, select fewer textures");
        }
        // What the local header and the central directory have in common
        const fields = new DataView(new ArrayBuffer(26));
        fields.setUint16(0, 20, true); // version needed
        fields.setUint16(2, 0x0800, true); // UTF-8 names
        fields.setUint16(4, 0, true); // stored
        fields.setUint16(6, this.time, true);
        fields.setUint16(8, this.date, true);
        fields.setUint32(10, crc, true);
        fields.setUint32(14, blob.size, true);
        fields.setUint32(18, blob.size, true);
        fields.setUint16(22, name.length, true);

        const madeBy = new Uint8Array([20, 0]);
        const location = new DataView(new ArrayBuffer(14)); // comment, disk, attributes: 0
        location.setUint32(10, this.size, true); // offset of the local header
        this.directory.push("PK\x01\x02", madeBy, fields.buffer, location.buffer, name);
        this.parts.push("PK\x03\x04", fields.buffer, name, blob);
        this.size += 30 + name.length + blob.size;
        this.count++;
    }

    /** @returns {Blob} */
    finish() {
        const directory = new Blob(this.directory);
        const end = new DataView(new ArrayBuffer(18));
        end.setUint16(4, this.count, true);
        end.setUint16(6, this.count, true);
        end.setUint32(8, directory.size, true);
        end.setUint32(12, this.size, true);
        return new Blob([...this.parts, directory, "PK\x05\x06", end.buffer], {
            type: "application/zip"
        });
    }
}

export { ZipWriter };
