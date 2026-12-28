// "Export MSFS textures": writes the compiled textures of a package (.ktx2) back as source
// images, <name>.png with the MSFS settings in <name>.png.xml (see msfs_texture_xml.js), in the
// package's folder structure.

import { materialTextureSlots, textureXml } from "./msfs_texture_xml.js";

const CompiledTexture = /\.ktx2$/i;

/**
 * The package textures an assembled preset uses.
 * @param {object} json the merged glTF (see assemblePreset)
 * @param {PackageFiles} files
 * @returns {Map<string, Set<string>>} path of the .ktx2 -> slots the materials use it for
 */
function presetTextures(json, files) {
    const pathOfUrl = new Map(
        files.list().filter((path) => CompiledTexture.test(path)).map((path) => [files.url(path), path])
    );
    const textures = new Map();
    const pathOfImage = (json.images ?? []).map((image) => pathOfUrl.get(image.extras?.sourcePath));
    for (const path of pathOfImage) {
        if (path !== undefined) {
            textures.set(path, new Set());
        }
    }
    for (const material of json.materials ?? []) {
        for (const [index, slot] of materialTextureSlots(material)) {
            const texture = json.textures?.[index];
            const sources = [texture?.source, ...Object.values(texture?.extensions ?? {}).map((e) => e?.source)];
            for (const source of sources) {
                textures.get(pathOfImage[source])?.add(slot);
            }
        }
    }
    return textures;
}

/** Paths of all compiled textures of a package. */
function packageTextures(files) {
    return files.list().filter((path) => CompiledTexture.test(path));
}

/**
 * The .png path of each compiled texture: X.PNG.KTX2 -> X.png, X.TIF.KTX2 -> X.png too, or
 * X.TIF.png if the folder has both.
 * @returns {Map<string, string>}
 */
function imagePaths(paths) {
    const extension = /\.(png|tiff?|tga|dds|jpe?g|bmp|psd)$/i;
    const sources = new Map(paths.map((path) => [path, path.replace(CompiledTexture, "")]));
    const pngs = new Set([...sources.values()].filter((path) => /\.png$/i.test(path)).map((path) => path.toLowerCase()));
    const result = new Map();
    const taken = new Set();
    for (const [path, source] of sources) {
        let image = source.replace(extension, "") + ".png";
        if (!/\.png$/i.test(source) && (pngs.has(image.toLowerCase()) || taken.has(image.toLowerCase()))) {
            image = source + ".png";
        }
        taken.add(image.toLowerCase());
        result.set(path, image);
    }
    return result;
}

/** Creates a folder that doesn't exist yet: name, name (2), ... */
async function createNewFolder(parent, name) {
    for (let number = 1; ; number++) {
        const candidate = number === 1 ? name : `${name} (${number})`;
        try {
            await parent.getDirectoryHandle(candidate);
        } catch (error) {
            if (error?.name === "NotFoundError") {
                return await parent.getDirectoryHandle(candidate, { create: true });
            }
            if (error?.name !== "TypeMismatchError") {
                throw error;
            }
        }
    }
}

async function writeFile(root, path, content) {
    const parts = path.split("/");
    let folder = root;
    for (const part of parts.slice(0, -1)) {
        folder = await folder.getDirectoryHandle(part, { create: true });
    }
    const handle = await folder.getFileHandle(parts.at(-1), { create: true });
    const writable = await handle.createWritable();
    await writable.write(content);
    await writable.close();
}

/**
 * Exports textures of a package into a new folder.
 * @param {object} options
 * @param {FileSystemDirectoryHandle} options.directory the new folder is created in it
 * @param {string} options.name name of the new folder
 * @param {PackageFiles} options.files
 * @param {string[]} options.paths the .ktx2 files to export
 * @param {Map<string, Set<string>>} options.usedSlots see presetTextures
 * @param {(bytes: Uint8Array) => Promise<object>} options.convert see CompiledTextureExporter.export
 * @param {number} options.parallel how many textures to export at the same time
 * @param {(done: number, total: number) => void} options.onProgress
 * @param {AbortSignal} options.signal finishes the textures being written, then stops
 * @returns {Promise<{folder: string, exported: number, renamed: string[], problems: string[]}>}
 *   A texture that can't be read or converted is a problem; a failing write throws.
 */
async function exportTextures({ directory, name, files, paths, usedSlots, convert, parallel, onProgress, signal }) {
    const root = await createNewFolder(directory, name);
    const images = imagePaths(paths);
    const renamed = [];
    const problems = [];
    let exported = 0;
    const exportTexture = async (path) => {
        const image = images.get(path);
        let texture;
        let settings; // [file name suffix, text]
        try {
            const response = await fetch(files.url(path), { signal });
            if (!response.ok) {
                throw new Error(`${response.status} ${response.statusText}`);
            }
            texture = await convert(new Uint8Array(await response.arrayBuffer()));
            // Material libraries use <image>.FLAGS instead, which the builder copies.
            if (files.has(`${path}.FLAGS`)) {
                settings = [".FLAGS", await files.text(`${path}.FLAGS`)];
            } else if (!/^MaterialLibs\//i.test(path)) {
                settings = [".xml", textureXml(texture, usedSlots.get(path) ?? [])];
            }
        } catch (error) {
            if (signal.aborted) {
                return;
            }
            problems.push(`${path}: ${error?.message ?? error}`);
            if (texture === undefined) {
                return;
            }
        }
        await writeFile(root, image, texture.png);
        if (settings !== undefined) {
            await writeFile(root, image + settings[0], settings[1]);
        }
        const source = path.replace(CompiledTexture, "");
        if (image.toLowerCase() !== source.toLowerCase()) {
            renamed.push(`${source} -> ${image.split("/").pop()}`);
        }
        exported++;
    };
    let next = 0;
    let done = 0;
    let failed = false;
    const run = async () => {
        while (next < paths.length && !signal.aborted && !failed) {
            onProgress(done, paths.length);
            try {
                await exportTexture(paths[next++]);
            } catch (error) {
                failed = true; // e.g. the disk is full: the others stop too
                throw error;
            }
            done++;
        }
    };
    await Promise.all(Array.from({ length: parallel }, run));
    if (renamed.length > 0 || problems.length > 0) {
        const notes = [];
        if (renamed.length > 0) {
            notes.push(
                "These textures were not built from .png files. Rebuilt from the exported .png they get another",
                "name, so models and effects that use the original name don't find them:",
                ...renamed,
                ""
            );
        }
        if (problems.length > 0) {
            notes.push("Problems:", ...problems, "");
        }
        await writeFile(root, "export_notes.txt", notes.join("\r\n"));
    }
    return { folder: root.name, exported, renamed, problems };
}

export { exportTextures, imagePaths, packageTextures, presetTextures };
