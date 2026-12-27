// UDIMs for the Substance Painter export: several materials become the tiles of one texture set.
// A UDIM is { name, tiles: [{ udim, material }] }, with materials by their name in the summary of
// GltfView.summarizePainterGlb ({ name, kind, textures }).

const FirstUdim = 1001;
const LastUdim = 1999;

/** UDIMs for the materials that already carry a tile number, e.g. Fuse_1001, Fuse_1002. */
export function suggestUdims(materials) {
    const groups = new Map();
    for (const { name, kind } of materials) {
        const [, prefix, number] = /^(.*?[^ _.-])[ _.-]*(1\d{3})$/.exec(name) ?? [];
        const udim = Number(number);
        if (prefix === undefined || udim < FirstUdim) {
            continue;
        }
        const key = `${prefix}|${kind}`;
        if (!groups.has(key)) {
            groups.set(key, { name: prefix, tiles: [] });
        }
        const { tiles } = groups.get(key);
        if (!tiles.some((tile) => tile.udim === udim)) {
            tiles.push({ udim, material: name });
        }
    }
    const byNumber = (a, b) => a.udim - b.udim;
    return [...groups.values()]
        .filter(({ tiles }) => tiles.length > 1)
        .map(({ name, tiles }) => ({ name, tiles: tiles.sort(byNumber) }));
}

/** Adds materials to the tiles, each on the first free number. Returns the new tiles. */
export function addMaterials(tiles, names) {
    const result = [...tiles];
    let udim = FirstUdim;
    for (const material of names) {
        while (result.some((tile) => tile.udim === udim)) {
            udim++;
        }
        result.push({ udim, material });
    }
    return result.sort((a, b) => a.udim - b.udim);
}

/** What the materials' names start with, to name their UDIM; "" if they have too little in common. */
export function commonName(names) {
    let prefix = names[0] ?? "";
    for (const name of names) {
        while (!name.startsWith(prefix)) {
            prefix = prefix.slice(0, -1);
        }
    }
    prefix = prefix.replace(/[\s_.\-\d]+$/, "");
    return prefix.length > 2 ? prefix : "";
}

/** @returns {string | undefined} Why the UDIMs can't be exported. */
export function findUdimProblem(udims, materials) {
    const kinds = new Map(materials.map(({ name, kind }) => [name, kind]));
    const names = new Set();
    for (const { name, tiles } of udims) {
        const key = name.trim().toLowerCase();
        if (key === "") {
            return "A UDIM has no name.";
        }
        if (names.has(key)) {
            return `Two UDIMs are named ${name}.`;
        }
        names.add(key);
        const used = new Set();
        for (const { udim } of tiles) {
            if (!Number.isInteger(udim) || udim < FirstUdim || udim > LastUdim) {
                return `${name}: tile numbers go from ${FirstUdim} to ${LastUdim}.`;
            }
            if (used.has(udim)) {
                return `${name}: tile ${udim} is used twice.`;
            }
            used.add(udim);
        }
        const shownKinds = new Set(
            tiles.map(({ material }) => kinds.get(material)).filter((kind) => kind !== undefined)
        );
        if (shownKinds.size > 1) {
            return `${name}: its materials are blended differently (${[...shownKinds].join("; ")}).`;
        }
    }
    return undefined;
}

/** Texture sets the export will have. */
export function countTextureSets(udims, materials) {
    const shown = new Set(materials.map(({ name }) => name));
    let count = shown.size;
    for (const { tiles } of udims) {
        const members = tiles.filter(({ material }) => shown.has(material)).length;
        count -= Math.max(members - 1, 0);
    }
    return count;
}
