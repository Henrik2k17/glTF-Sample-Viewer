// "Export MSFS textures": writes the compiled textures of a package (.ktx2) back as source
// images, <name>.png with the MSFS settings in <name>.png.xml (see msfs_texture_xml.js), in the
// package's folder structure.

import { materialTextureSlots, textureXml } from "./msfs_texture_xml.js";

const CompiledTexture = /\.ktx2$/i;

/**
 * The package textures an assembled preset uses.
 * @param {object} json the merged glTF (see assemblePreset)
 * @param {PackageFiles} files
 * @returns {Map<string, {slots: Set<string>, items: Set<string>, materials: Set<number>}>} path of
 *   the .ktx2 -> the slots materials use it for, the ids of the preset's entries these materials
 *   are from, and the indices of the materials
 */
function presetTextures(json, files) {
    const pathOfUrl = new Map(
        files.list().filter((path) => CompiledTexture.test(path)).map((path) => [files.url(path), path])
    );
    const textures = new Map();
    const pathOfImage = (json.images ?? []).map((image) => pathOfUrl.get(image.extras?.sourcePath));
    for (const path of pathOfImage) {
        if (path !== undefined) {
            textures.set(path, { slots: new Set(), items: new Set(), materials: new Set() });
        }
    }
    for (const [materialIndex, material] of (json.materials ?? []).entries()) {
        for (const [index, slot] of materialTextureSlots(material)) {
            const texture = json.textures?.[index];
            const sources = [texture?.source, ...Object.values(texture?.extensions ?? {}).map((e) => e?.source)];
            for (const source of sources) {
                const usage = textures.get(pathOfImage[source]);
                usage?.slots.add(slot);
                usage?.items.add(material.extras?.msfsPackageItem);
                usage?.materials.add(materialIndex);
            }
        }
    }
    return textures;
}

/** Paths of all compiled textures of a package, without those of added liveries. */
function packageTextures(files) {
    return files.list().filter((path) => CompiledTexture.test(path) && files.mountOf(path) === undefined);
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

/**
 * The images without their folders. Files of the same name are numbered: X.png, X (2).png
 * @param {Map<string, string>} images see imagePaths
 */
function withoutFolders(images) {
    const taken = new Set();
    const result = new Map();
    for (const [path, image] of images) {
        const base = image.split("/").pop();
        let name = base;
        for (let number = 2; taken.has(name.toLowerCase()); number++) {
            name = base.replace(/\.png$/i, ` (${number})$&`);
        }
        taken.add(name.toLowerCase());
        result.set(path, name);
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
 * Turns compiled textures back into source images with their settings. Those that are source
 * images already are copied.
 * @param {object} options
 * @param {PackageFiles} options.files
 * @param {Map<string, string>} options.images the .ktx2 files to convert -> path of the image to
 *   write, .png or .tif
 * @param {Map<string, {slots: Set<string>}>} options.usage see presetTextures
 * @param {(bytes: Uint8Array, format: string) => Promise<object>} options.convert see
 *   CompiledTextureExporter.export
 * @param {number} options.parallel how many textures to convert at the same time
 * @param {(done: number, total: number) => void} options.onProgress
 * @param {AbortSignal} options.signal finishes the textures being written, then stops
 * @param {(path: string, content: Blob | string) => Promise<void>} options.write
 * @returns {Promise<{exported: string[], problems: string[]}>} exported: .ktx2 paths. A texture
 *   that can't be read or converted is a problem; a failing write throws.
 */
async function convertTextures({ files, images, usage, convert, parallel, onProgress, signal, write }) {
    const problems = [];
    const exported = [];
    const copySource = async (path, image) => {
        await write(image, await (await files.read(path)).blob());
        if (files.has(`${path}.xml`)) {
            await write(`${image}.xml`, await files.text(`${path}.xml`));
        }
        exported.push(path);
    };
    const convertTexture = async (path, image) => {
        if (!CompiledTexture.test(path)) {
            return await copySource(path, image);
        }
        let texture;
        let settings; // [file name suffix, text]
        try {
            const response = await fetch(files.url(path), { signal });
            if (!response.ok) {
                throw new Error(`${response.status} ${response.statusText}`);
            }
            const format = /\.tiff?$/i.test(image) ? "tiff" : "png";
            texture = await convert(new Uint8Array(await response.arrayBuffer()), format);
            // Material libraries use <image>.FLAGS instead, which the builder copies.
            if (files.has(`${path}.FLAGS`)) {
                settings = [".FLAGS", await files.text(`${path}.FLAGS`)];
            } else if (!/^MaterialLibs\//i.test(path)) {
                settings = [".xml", textureXml(texture, usage.get(path)?.slots ?? [])];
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
        await write(image, texture.image);
        if (settings !== undefined) {
            await write(image + settings[0], settings[1]);
        }
        exported.push(path);
    };
    const queue = [...images];
    let next = 0;
    let done = 0;
    let failed = false;
    const run = async () => {
        while (next < queue.length && !signal.aborted && !failed) {
            onProgress(done, queue.length);
            try {
                await convertTexture(...queue[next++]);
            } catch (error) {
                failed = true; // e.g. the disk is full: the others stop too
                throw error;
            }
            done++;
        }
    };
    await Promise.all(Array.from({ length: parallel }, run));
    return { exported, problems };
}

/** Files of a folder that exporting these images would replace. */
async function filesToReplace(folder, images) {
    const names = new Set(images.flatMap((image) => [image, `${image}.xml`, `${image}.FLAGS`]).map((name) => name.toLowerCase()));
    const found = [];
    for await (const name of folder.keys()) {
        if (names.has(name.toLowerCase())) {
            found.push(name);
        }
    }
    return found;
}

/**
 * Exports textures of a package as .png, in the package's folder structure into a new folder, or
 * all directly into the given one.
 * @param {object} options those of convertTextures without images and write, and:
 * @param {FileSystemDirectoryHandle} options.directory
 * @param {string} [options.newFolder] name of the folder to create; without it the files go
 *   directly into the directory
 * @param {string[]} options.paths the .ktx2 files to export
 * @param {(count: number) => Promise<boolean>} options.confirmReplace asked if files directly in
 *   the directory would be replaced; if false, an AbortError is thrown
 * @returns {Promise<{folder: string, exported: number, renamed: string[], numbered: string[], problems: string[]}>}
 */
async function exportTextures({ directory, newFolder, paths, confirmReplace, ...options }) {
    const images = imagePaths(paths);
    const written = newFolder === undefined ? withoutFolders(images) : images;
    let root = directory;
    if (newFolder !== undefined) {
        root = await createNewFolder(directory, newFolder);
    } else {
        const { length: count } = await filesToReplace(directory, [...written.values()]);
        if (count > 0 && !(await confirmReplace(count))) {
            throw new DOMException("Files would be replaced", "AbortError");
        }
    }
    const { exported, problems } = await convertTextures({
        ...options,
        images: written,
        write: (path, content) => writeFile(root, path, content)
    });
    const renamed = exported
        .map((path) => [path.replace(CompiledTexture, ""), images.get(path)])
        .filter(([source, image]) => source.toLowerCase() !== image.toLowerCase())
        .map(([source, image]) => `${source} -> ${image.split("/").pop()}`);
    const numbered = exported
        .filter((path) => written.get(path).split("/").pop() !== images.get(path).split("/").pop())
        .map((path) => `${images.get(path)} -> ${written.get(path)}`);
    if (renamed.length > 0 || numbered.length > 0 || problems.length > 0) {
        const notes = [];
        if (numbered.length > 0) {
            notes.push(
                "The package has several textures with these names in different folders, so they were numbered:",
                ...numbered,
                ""
            );
        }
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
    return { folder: root.name, exported: exported.length, renamed, numbered, problems };
}

export { convertTextures, exportTextures, imagePaths, packageTextures, presetTextures };
