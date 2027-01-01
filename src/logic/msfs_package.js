// MSFS 2024 modular SimObject packages: a preset (presets/<author>/<name>/config/attached_objects.cfg)
// lists sim_attachments (an attachment folder with a model XML, attached to a node of the
// exterior or interior model) and merge_models (glTFs merged into a model, e.g. the attach point
// nodes). Attachments list further attachments in their own config/attached_objects.cfg, and
// attachment.cfg can [inherit] those of another attachment. The base exterior/interior models
// come from common/model/model.cfg.
//
// The viewer loads LOD 0 of every model (or the next one the package has) and merges all glTFs
// into one, so that the Inspector, Materials and Animations tabs work on the whole SimObject.
// Every attachment gets a wrapper node (KHR_node_visibility, to toggle it) under its
// attach_to_node.
//
// Non-modular SimObjects (the MSFS 2020 layout, still valid in 2024) have an aircraft.cfg or
// sim.cfg in their own folder. Each [FLTSIM.N] is a variation with its model.<model> and
// texture.<texture> folders; they are offered like presets.
//
// A model XML can attach further models to its nodes itself (<AttachModel>, <ModelAttachments>).

import { sanitizeBehaviorXml } from "./msfs_behavior_templates.js";

const VirtualPrefix = "/__msfs_package__/";
const ConfigArchive = "minimal.fsarchive";
const CompiledTexture = /\.ktx2$/i;
const SourceTexture = /^texture[^/]*\/.+\.(png|tiff?|tga|jpe?g)$/i; // path in a livery's folder

/** Normalizes a package path: forward slashes, no "." or ".." segments, no leading slash. */
function normalizePath(path) {
    const parts = [];
    for (const part of path.replace(/\\/g, "/").split("/")) {
        if (part === "" || part === ".") {
            continue;
        }
        if (part === "..") {
            parts.pop();
        } else {
            parts.push(part);
        }
    }
    return parts.join("/");
}

const folderOf = (path) => path.substring(0, path.lastIndexOf("/") + 1);
const baseName = (path) => path.substring(path.lastIndexOf("/") + 1);
const joinPath = (folder, relative) => normalizePath(folder + "/" + relative);

/**
 * The files of one package, looked up case-insensitively like the sim does. Zlib-compressed
 * files (X.gltf.fsc, X.bin.fsc) are listed and read as X.gltf and X.bin.
 */
class PackageFiles {
    /**
     * @param {string[]} paths all file paths relative to the package root
     * @param {string} baseUrl absolute URL of the package root, with a trailing slash
     * @param {string} label shown in the UI
     */
    constructor(paths, baseUrl, label) {
        this.paths = new Map(); // lower case path -> path
        this.compressed = new Set(); // lower case paths (without .fsc) of the compressed files
        this.add(paths);
        this.baseUrl = baseUrl;
        this.label = label;
        this.mounts = new Map(); // lower case folder -> base URL, see mount
        this.archived = new Set(); // lower case paths of the files read from ConfigArchive
        this.archiveUrl = undefined; // their base URL
    }

    /**
     * Adds the files of minimal.fsarchive: the sim's own packages have their .cfg files in it.
     * Format: 32 bytes header (index length at 12), JSON index, contents. The other archives of
     * these packages (e.g. with the model XMLs) are encrypted and stay closed.
     */
    async openConfigArchive() {
        if (!this.has(ConfigArchive)) {
            return;
        }
        const archive = await (await this.read(ConfigArchive)).blob();
        const start = 32;
        const indexLength = new DataView(await archive.slice(0, start).arrayBuffer()).getUint32(12, true);
        const indexText = await archive.slice(start, start + indexLength).text();
        const index = JSON.parse(indexText.replace(/\0+$/, ""));
        if (index.encryptionSetup?.scheme !== "notEncrypted") {
            return;
        }
        const files = index.fileInfoList
            .map(({ path, byteOffset, byteSize }) => {
                const offset = start + indexLength + byteOffset;
                return [normalizePath(path), archive.slice(offset, offset + byteSize)];
            })
            .filter(([path]) => !this.has(path.replace(/\.fsc$/i, "")));
        this.archiveUrl = virtualUrl(registerVirtualFiles(files));
        this.archived = new Set(files.map(([path]) => path.toLowerCase()));
        this.add(files.map(([path]) => path));
        this.folders = undefined;
    }

    add(paths) {
        const isCompressed = (path) => /\.fsc$/i.test(path);
        for (const path of paths.map(normalizePath).filter((path) => !isCompressed(path))) {
            this.paths.set(path.toLowerCase(), path);
        }
        for (const path of paths.map(normalizePath).filter(isCompressed)) {
            const name = path.slice(0, -".fsc".length);
            if (!this.paths.has(name.toLowerCase())) {
                this.paths.set(name.toLowerCase(), name);
                this.compressed.add(name.toLowerCase());
            }
        }
    }

    /**
     * Adds a folder of another package, as the sim does with all packages: they share one file
     * system. Replaces a folder of the same path.
     * @param {string} folder its path in the package
     * @param {Array<[string, File]>} entries paths relative to the folder
     */
    mount(folder, entries) {
        const root = normalizePath(folder);
        for (const path of this.list(root)) {
            this.paths.delete(path.toLowerCase());
            this.compressed.delete(path.toLowerCase());
        }
        const files = entries.map(([path, file]) => [`${root}/${normalizePath(path)}`, file]);
        this.add(files.map(([path]) => path));
        this.folders = undefined;
        this.mounts.set(root.toLowerCase(), virtualUrl(registerVirtualFiles(files)));
    }

    /** Base URL of the added folder a file or folder is in, undefined for the package's own. */
    mountOf(path) {
        const key = normalizePath(path).toLowerCase();
        return [...this.mounts].find(([folder]) => key === folder || key.startsWith(folder + "/"))?.[1];
    }

    /** @returns {string|undefined} the path as stored in the package */
    resolve(path) {
        return this.paths.get(normalizePath(path).toLowerCase());
    }

    has(path) {
        return this.resolve(path) !== undefined;
    }

    /** True if a folder contains files. */
    hasFolder(path) {
        if (this.folders === undefined) {
            this.folders = new Set();
            for (const key of this.paths.keys()) {
                for (let end = key.indexOf("/"); end >= 0; end = key.indexOf("/", end + 1)) {
                    this.folders.add(key.substring(0, end));
                }
            }
        }
        return this.folders.has(normalizePath(path).toLowerCase());
    }

    isCompressed(path) {
        return this.compressed.has(normalizePath(path).toLowerCase());
    }

    /** URL of the file as it is stored: ends with .fsc if it is compressed. */
    url(path) {
        const stored = (this.resolve(path) ?? normalizePath(path)) + (this.isCompressed(path) ? ".fsc" : "");
        const base = this.archived.has(stored.toLowerCase()) ? this.archiveUrl : this.mountOf(stored);
        return (base ?? this.baseUrl) + encodePath(stored);
    }

    /** @returns {Promise<Response>} the uncompressed content */
    async read(path) {
        const response = await fetch(this.url(path));
        if (!response.ok) {
            throw new Error(`${path}: ${response.status} ${response.statusText}`);
        }
        return this.isCompressed(path)
            ? new Response(response.body.pipeThrough(new DecompressionStream("deflate")))
            : response;
    }

    async text(path) {
        return await (await this.read(path)).text();
    }

    /** Paths below a folder ("" for all). */
    list(folder = "") {
        const prefix = normalizePath(folder).toLowerCase();
        return [...this.paths.entries()]
            .filter(([key]) => prefix === "" || key.startsWith(prefix + "/"))
            .map(([, path]) => path);
    }

    /**
     * A package served over HTTP. Built packages list all their files in layout.json.
     * @param {string} url the package root (the folder with layout.json) or layout.json itself
     */
    static async fromUrl(url) {
        const base = new URL(url.replace(/layout\.json$/i, "").replace(/\/?$/, "/"), location.href);
        const response = await fetch(new URL("layout.json", base));
        if (!response.ok) {
            throw new Error(
                `No layout.json in ${base.href}. Use the root of a built package (the folder with layout.json and manifest.json).`
            );
        }
        const layout = await response.json();
        const paths = (layout.content ?? []).map((entry) => entry.path);
        const label = base.pathname.split("/").filter((part) => part !== "").pop() ?? base.href;
        const files = new PackageFiles(paths, base.href, label);
        await openArchive(files);
        return [files];
    }

    /**
     * Packages in local files (a picked or dropped folder). A folder can hold several packages
     * (e.g. Packages/ and PackageSources/ of an SDK project): every folder that contains a
     * SimObjects folder is one. The files are served to fetch() under a virtual URL.
     * @param {Array<[string, File]>} entries paths relative to the picked folder
     * @param {string} label
     */
    static async fromFiles(entries, label) {
        entries = entries.map(([path, file]) => [normalizePath(path), file]);
        const roots = new Map(); // root prefix -> [relative path, File][]
        const addFile = (root, relativePath, file) => {
            if (!roots.has(root)) {
                roots.set(root, []);
            }
            roots.get(root).push([relativePath, file]);
        };
        // Package roots: the folders with a SimObjects folder. Every file below a root belongs
        // to it (also ModelBehaviorDefs, MaterialLibs, ... next to SimObjects); with nested
        // roots the deepest one wins.
        const rootPaths = new Set();
        for (const [path] of entries) {
            const match = /(^|\/)simobjects\//i.exec(path);
            if (match !== null) {
                rootPaths.add(path.substring(0, match.index + match[1].length));
            }
        }
        const sortedRoots = [...rootPaths].sort((a, b) => b.length - a.length);
        for (const [path, file] of entries) {
            const root = sortedRoots.find((prefix) => path.toLowerCase().startsWith(prefix.toLowerCase()));
            if (root !== undefined) {
                addFile(root, path.substring(root.length), file);
            }
        }
        // A folder inside a package (the SimObjects folder, a category, a SimObject): the
        // SimObject is the folder with presets/; its package path comes from the configs.
        if (roots.size === 0) {
            for (const [simObject, inside] of await findSimObjectFolders(entries, label)) {
                for (const [path, file] of entries) {
                    if (path.toLowerCase().startsWith(simObject.toLowerCase())) {
                        addFile("", inside + path.substring(simObject.length), file);
                    }
                }
            }
        }
        shareSimObjects([...roots.values()]);
        const packages = [...roots.entries()].map(([root, files]) => {
            const base = virtualUrl(registerVirtualFiles(files));
            return new PackageFiles(
                files.map(([path]) => path),
                base,
                (label + "/" + root).replace(/\/$/, "")
            );
        });
        await Promise.all(packages.map(openArchive));
        return packages;
    }

    /**
     * Makes a structured clone of a PackageFiles from another tab usable in this one.
     * @param {object} copy
     * @param {Map<string, Map<string, File>>} files that tab's localFiles()
     */
    static adopt(copy, files) {
        installFetchShim();
        files.forEach((content, id) => virtualFiles.set(id, content));
        nextVirtualId = Math.max(nextVirtualId, ...[...files.keys()].map((id) => Number(id) + 1));
        Object.setPrototypeOf(copy, PackageFiles.prototype);
    }
}

/** A damaged archive doesn't keep the package's other files from being used. */
const openArchive = (files) =>
    files.openConfigArchive().catch((error) => console.warn(`${files.label}: ${ConfigArchive}`, error));

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");

/**
 * SimObject folders among files picked below a package root, with the package path they have.
 * Modular ones (presets/.../config/attached_objects.cfg): SimObjects/<category>/<name>/, read
 * from the preset's attachment paths (e.g. attachment_root = "SimObjects/Airplanes/DA62_SDK/...").
 * Non-modular ones (aircraft.cfg or sim.cfg in the folder) can use the models and textures of
 * the SimObjects next to them, so the folder they are in is mapped: SimObjects/<category>/.
 * @returns {Promise<Array<[string, string]>>} [folder in the picked files, package path]
 */
async function findSimObjectFolders(entries, label) {
    const found = new Map();
    for (const [path] of entries) {
        const match = /^((?:.*\/)?)(aircraft|sim)\.cfg$/i.exec(path);
        if (match === null || /(^|\/)config\/$/i.test(match[1])) {
            continue; // presets/.../config and common/config belong to a modular SimObject
        }
        const segments = match[1].split("/").filter((segment) => segment !== "");
        const anyCategory = /^aircraft$/i.test(match[2]) ? "Airplanes" : "Misc";
        if (segments.length === 0) {
            // the SimObject itself was picked
            found.set("", ["", `SimObjects/${anyCategory}/${label}/`]);
        } else {
            // a dropped folder is part of the paths, a picked one is only the label
            const parent = segments.slice(0, -1).map((segment) => segment + "/").join("");
            const category = segments.at(-2) ?? (segments[0] === label ? anyCategory : label);
            found.set(parent.toLowerCase(), [parent, `SimObjects/${category}/`]);
        }
    }
    for (const [path, file] of entries) {
        const match = /(^|\/)presets\/.+\/config\/attached_objects\.cfg$/i.exec(path);
        if (match === null) {
            continue;
        }
        const folder = path.substring(0, match.index + match[1].length);
        if (found.has(folder.toLowerCase())) {
            continue;
        }
        const segments = folder.split("/").filter((segment) => segment !== "");
        const name = segments.at(-1) ?? label;
        let category = segments.at(-2);
        try {
            const blob = typeof file.getFile === "function" ? await file.getFile() : file;
            const text = await blob.text();
            for (const reference of text.matchAll(/simobjects[\\/]+([^\\/"]+)[\\/]+([^\\/"]+)/gi)) {
                if (reference[2].toLowerCase() === name.toLowerCase()) {
                    category = reference[1];
                    break;
                }
            }
        } catch {
            // keep the folder's parent as the category
        }
        found.set(folder.toLowerCase(), [folder, `SimObjects/${category ?? "Airplanes"}/${name}/`]);
    }
    return [...found.values()];
}

/**
 * Built packages can split a SimObject: the Fenix A320's presets use the cockpit and engines in
 * fnx-aircraft-a32x-common. The sim has the files of all packages in one file system, so each package
 * gets what the others have in the folders of its SimObjects and it lacks itself. Presets and liveries
 * stay with their package. Left out are sources, which have the SimObjects of their built package
 * again, and the sim's own packages, whose models are partly found by what no config mentions.
 * @param {Array<Array<[string, File]>>} packages files of each package by path, gets the added ones
 */
function shareSimObjects(packages) {
    const shared = new Map(); // lower case SimObject folder -> the packages that have it, with these files
    for (const files of packages) {
        const names = new Set(files.map(([path]) => path.toLowerCase()));
        if (!names.has("layout.json") || names.has(ConfigArchive)) {
            continue;
        }
        const folders = new Map();
        for (const entry of files) {
            const match = /^(simobjects\/[^/]+\/[^/]+)\/([^/]+)\//i.exec(entry[0]);
            if (match === null) {
                continue;
            }
            const folder = match[1].toLowerCase();
            if (!folders.has(folder)) {
                folders.set(folder, []);
            }
            if (!/^(presets|liveries)$/i.test(match[2])) {
                folders.get(folder).push(entry);
            }
        }
        for (const [folder, inside] of folders) {
            if (!shared.has(folder)) {
                shared.set(folder, []);
            }
            shared.get(folder).push({ files, names, inside });
        }
    }
    for (const owners of shared.values()) {
        for (const { files, names } of owners) {
            for (const other of owners.filter((owner) => owner.files !== files)) {
                for (const entry of other.inside) {
                    const name = entry[0].toLowerCase();
                    if (!names.has(name)) {
                        names.add(name);
                        files.push(entry);
                    }
                }
            }
        }
    }
}

// Virtual files: fetch() of <origin>/__msfs_package__/<id>/<path> is answered from local files,
// so the renderer can resolve relative URIs (buffers, textures, texture.cfg fallbacks) as usual.
const virtualFiles = new Map(); // id -> Map(lower case path -> File, FileSystemFileHandle or ServedFile)
let nextVirtualId = 1;
const virtualUrl = (id) => `${location.origin}${VirtualPrefix}${id}/`;

function registerVirtualFiles(files) {
    installFetchShim();
    const id = String(nextVirtualId++);
    virtualFiles.set(id, new Map(files.map(([path, file]) => [path.toLowerCase(), file])));
    return id;
}

/** The files of the local packages and added folders, to hand them to another tab. */
const localFiles = () => virtualFiles;

/** Forgets earlier local packages (their File objects). */
function releaseVirtualFiles() {
    virtualFiles.clear();
}

let fetchShimInstalled = false;
function installFetchShim() {
    if (fetchShimInstalled) {
        return;
    }
    fetchShimInstalled = true;
    const originalFetch = globalThis.fetch.bind(globalThis);
    const prefix = location.origin + VirtualPrefix;
    globalThis.fetch = (input, init) => {
        const url = typeof input === "string" ? input : (input?.url ?? String(input));
        if (!url.startsWith(prefix)) {
            return originalFetch(input, init);
        }
        const rest = new URL(url).pathname.substring(VirtualPrefix.length);
        const id = rest.substring(0, rest.indexOf("/"));
        const path = normalizePath(decodeURIComponent(rest.substring(id.length + 1))).toLowerCase();
        const entry = virtualFiles.get(id)?.get(path);
        if (entry === undefined) {
            return Promise.resolve(new Response(null, { status: 404, statusText: "Not Found" }));
        }
        if (entry.servedUrl !== undefined) {
            return originalFetch(entry.servedUrl, init);
        }
        // a File, or a FileSystemFileHandle of a picked folder (read on demand)
        const file = typeof entry.getFile === "function" ? entry.getFile() : Promise.resolve(entry);
        // "bytes=start-end" ranges: the renderer reads texture headers this way
        const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get("range") ?? "");
        return file.then(
            (contents) => {
                if (range === null) {
                    return new Response(contents, { status: 200 });
                }
                const start = Number(range[1]);
                const end = Math.min(Number(range[2]) + 1, contents.size);
                return new Response(contents.slice(start, end), {
                    status: 206,
                    headers: { "Content-Range": `bytes ${start}-${end - 1}/${contents.size}` }
                });
            },
            () => new Response(null, { status: 404, statusText: "Not Found" })
        );
    };
}

/**
 * Lists a picked folder (File System Access API) as [relative path, FileSystemFileHandle].
 * Version control and build cache folders are skipped.
 */
const ProbedCfgNames = ["attached_objects.cfg", "aircraft.cfg", "sim.cfg", "model.cfg", "attachment.cfg", "texture.cfg"];

async function scanDirectory(directory, onProgress) {
    // Each folder is listed completely before its subfolders are (no listing is held open
    // while another one runs), and a folder that can't be listed doesn't end the scan.
    const entries = [];
    const failed = [];
    const queue = [[directory, ""]];
    const visited = [];
    let folders = 0;
    while (queue.length > 0) {
        const [folder, prefix] = queue.shift();
        visited.push([folder, prefix]);
        const listing = [];
        try {
            for await (const handle of folder.values()) {
                listing.push(handle);
            }
        } catch (error) {
            failed.push(`${prefix || "./"}: ${error?.name ?? "Error"} ${error?.message ?? ""}`);
        }
        folders++;
        for (const handle of listing) {
            if (handle.kind === "directory") {
                if (!/^(\.git|\.svn|node_modules|_temp)$/i.test(handle.name)) {
                    queue.push([handle, prefix + handle.name + "/"]);
                }
            } else {
                entries.push([prefix + handle.name, handle]);
            }
        }
        onProgress?.(entries.length);
    }
    // Chrome and Edge leave .cfg files out of picked folders' listings (seen with the MSFS SDK
    // samples). Ask for the config files the package reader needs by name instead.
    entries.cfgHidden = false;
    if (!entries.some(([path]) => /\.cfg$/i.test(path)) && visited.length > 1) {
        entries.cfgHidden = true;
        let probed = 0;
        for (const [folder, prefix] of visited) {
            for (const name of ProbedCfgNames) {
                try {
                    entries.push([prefix + name, await folder.getFileHandle(name)]);
                    probed++;
                } catch {
                    // not there, or refused as well
                }
            }
        }
        entries.cfgProbed = probed;
        console.info(`Package folder scan: no .cfg files listed; ${probed} found by name`);
    }
    console.info(`Package folder scan: ${entries.length} files in ${folders} folders`, failed);
    entries.failedFolders = failed;
    return entries;
}

/** A file in a folder the desktop app serves. In another tab only servedUrl is left of it (see adopt). */
class ServedFile {
    constructor(servedUrl) {
        this.servedUrl = servedUrl;
    }

    /** Like a FileSystemFileHandle's. */
    async getFile() {
        const response = await fetch(this.servedUrl);
        if (!response.ok) {
            throw new Error(`${this.servedUrl}: ${response.status} ${response.statusText}`);
        }
        return await response.blob();
    }
}

/**
 * Lists a folder the desktop app serves like scanDirectory, as [relative path, ServedFile].
 * @param {string} url see desktop/SharedFolders.cs
 */
async function listServedFolder(url) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error("The folder can't be read. It may have been moved, renamed or deleted. Choose it again.");
    }
    const { files, failed } = await response.json();
    const entries = files.map((path) => [path, new ServedFile(url + encodePath(path))]);
    entries.failedFolders = failed;
    return entries;
}

/**
 * Parses an MSFS .cfg file.
 * @returns {Map<string, Map<string, string>>} lower case section -> lower case key -> value
 */
function parseCfg(text) {
    const sections = new Map();
    let section = new Map();
    sections.set("", section);
    for (const rawLine of text.split(/\r?\n/)) {
        const line = stripCfgComment(rawLine).trim();
        if (line === "") {
            continue;
        }
        const header = /^\[(.+)\]$/.exec(line);
        if (header !== null) {
            section = new Map();
            sections.set(header[1].trim().toLowerCase(), section);
            continue;
        }
        const equals = line.indexOf("=");
        if (equals < 0) {
            continue;
        }
        const key = line.substring(0, equals).trim().toLowerCase();
        let value = line.substring(equals + 1).trim();
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
            value = value.substring(1, value.length - 1);
        }
        section.set(key, value);
    }
    return sections;
}

/** Removes a ";" comment outside of quotes. */
function stripCfgComment(line) {
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') {
            quoted = !quoted;
        } else if (line[i] === ";" && !quoted) {
            return line.substring(0, i);
        }
    }
    return line;
}

/** Numbered sections "<name>.<n>" in order of n. */
function numberedSections(cfg, name) {
    return [...cfg.entries()]
        .map(([key, values]) => [new RegExp(`^${name}\\.(\\d+)$`).exec(key), values])
        .filter(([match]) => match !== null)
        .sort(([a], [b]) => Number(a[1]) - Number(b[1]))
        .map(([, values]) => values);
}

async function readCfg(files, path) {
    if (!files.has(path)) {
        return undefined;
    }
    return parseCfg(await files.text(path));
}

/** The aircraft.cfg or sim.cfg in a folder (path with a trailing slash). */
const objectCfgPath = (files, folder) => files.resolve(folder + "aircraft.cfg") ?? files.resolve(folder + "sim.cfg");

/**
 * The variations of a non-modular SimObject: [FLTSIM.N] of its aircraft.cfg or sim.cfg. An empty
 * model or texture is the folder without a suffix. [VARIATION] base_container is the SimObject a
 * livery is made for: what the livery doesn't have itself comes from there.
 * @returns {Promise<object[]>} empty for a SimObject without any model (e.g. the seats of a cockpit,
 *   which only have interactions)
 */
async function findVariations(files, cfgPath) {
    const simObject = folderOf(cfgPath).replace(/\/$/, "");
    const cfg = await readCfg(files, cfgPath);
    const base = cfg.get("variation")?.get("base_container");
    const containers = base ? [simObject, joinPath(simObject, base)] : [simObject];
    const folders = (name, suffix) =>
        containers.map((container) => `${container}/${name}${suffix ? `.${suffix}` : ""}`);
    const variations = numberedSections(cfg, "fltsim").map((fltsim, index) => {
        const [model, texture] = [fltsim.get("model"), fltsim.get("texture")];
        const title = fltsim.get("title") || `${baseName(simObject)} ${index}`;
        return {
            id: `${files.label}|${simObject}|${index}`,
            files,
            simObject,
            modelFolders: folders("model", model),
            variationTextureFolders: folders("texture", texture),
            textureFolders: folders("texture"),
            name: title,
            title,
            group: `${files.label} › ${baseName(simObject)}`
        };
    });
    // Stops at the first model: a SimObject can have thousands of variations
    for (const { modelFolders } of variations) {
        if ((await readModelEntries(files, modelFolders)).length > 0) {
            return variations;
        }
    }
    return [];
}

/** The models of a model.cfg ([models] exterior = exterior.xml): [name, path of the XML]. */
async function readModelEntries(files, modelFolders) {
    const folder = modelFolders.find((candidate) => files.has(candidate + "/model.cfg"));
    const cfg = folder === undefined ? undefined : await readCfg(files, folder + "/model.cfg").catch(() => undefined);
    return [...(cfg?.get("models") ?? [])]
        .filter(([, xml]) => xml !== "")
        .map(([model, xml]) => [model, joinPath(folder, xml)]);
}

/**
 * All presets of all modular SimObjects in the packages, and all variations of the others.
 * @returns {Promise<object[]>} { id, files, simObject, name, title, group, modelFolders: the first
 *   one with a model.cfg is used; textureFolders: where textures are looked up last; modular
 *   only: folder; non-modular only: variationTextureFolders }
 */
async function findPresets(packages) {
    const presets = [];
    for (const files of packages) {
        const presetFolders = new Set();
        for (const path of files.list()) {
            if (/^simobjects\/[^/]+\/[^/]+\/(aircraft|sim)\.cfg$/i.test(path)) {
                if (path === objectCfgPath(files, folderOf(path))) {
                    try {
                        presets.push(...(await findVariations(files, path)));
                    } catch (error) {
                        console.warn("MSFS package:", error); // the other SimObjects are still offered
                    }
                }
                continue;
            }
            // attached_objects.cfg is optional: without it, a preset is just the common model
            const match =
                /^(simobjects\/[^/]+\/[^/]+)\/presets\/(.+)\/config\/(attached_objects|aircraft|sim)\.cfg$/i.exec(path);
            if (match === null) {
                continue;
            }
            const simObject = path.substring(0, match[1].length);
            const presetFolder = folderOf(path).slice(0, -"config/".length);
            const modelFolders = [simObject + "/common/model"];
            if (
                presetFolders.has(presetFolder.toLowerCase()) ||
                (!files.has(presetFolder + "config/attached_objects.cfg") && !files.has(modelFolders[0] + "/model.cfg"))
            ) {
                continue;
            }
            presetFolders.add(presetFolder.toLowerCase());
            let title = baseName(match[2]);
            try {
                const cfgPath = objectCfgPath(files, presetFolder + "config/");
                const fltsim = cfgPath === undefined ? undefined : (await readCfg(files, cfgPath)).get("fltsim.0");
                // title is unique per preset; ui_variation is not (e.g. "Standard")
                title = fltsim?.get("title") || fltsim?.get("ui_variation") || title;
            } catch {
                // keep the folder name
            }
            presets.push({
                id: `${files.label}|${presetFolder}`,
                files,
                simObject,
                folder: presetFolder,
                modelFolders,
                // e.g. the Saab 340's, whose texture.cfg lists common/texture for all attachments
                textureFolders: [presetFolder + "texture"],
                name: baseName(match[2]),
                title,
                group: `${files.label} › ${baseName(simObject)}`
            });
        }
    }
    // modular ones first: the others in such a package are accessories (e.g. ground equipment)
    const isVariation = (preset) => (preset.folder === undefined ? 1 : 0);
    return presets.sort(
        (a, b) => isVariation(a) - isVariation(b) || a.group.localeCompare(b.group) || a.name.localeCompare(b.name)
    );
}

const elementsByName = (parent, name) =>
    [...parent.children].filter((element) => element.localName.toLowerCase() === name);

const attributeOf = (element, name) =>
    [...element.attributes].find((attribute) => attribute.localName.toLowerCase() === name)?.value;

/**
 * The path of a glTF, or of its next LOD in the package if it isn't there (X_LOD00.gltf ->
 * X_LOD01.gltf): the sim's own packages often come without LOD 0.
 */
function availableLod(files, path) {
    const match = /^(.*lod_?)(\d+)(\.gltf)$/i.exec(path);
    if (files.has(path) || match === null) {
        return path;
    }
    for (let lod = Number(match[2]) + 1; lod < 10; lod++) {
        for (const digits of [`${lod}`, `0${lod}`]) {
            if (files.has(match[1] + digits + match[3])) {
                return match[1] + digits + match[3];
            }
        }
    }
    return path;
}

/**
 * The model a missing model XML most likely stands for: the glTF named like the XML, or the only
 * one in its folder. For the sim's own packages, whose model XMLs are encrypted.
 * @returns {{gltfs: string[], attachments: object[], note?: string}} see readModelXml
 */
function guessModel(files, xmlPath) {
    const folder = folderOf(xmlPath);
    const models = new Map(
        [...mostDetailedModels(files, folder)].filter(([name]) => !name.substring(folder.length).includes("/"))
    );
    const xmlName = baseName(xmlPath);
    if (models.size === 0) {
        return { gltfs: [], attachments: [], note: `${xmlName} is encrypted; there are no models in its folder` };
    }
    // X_LOD00.xml for X_LOD01.gltf, TireRearLeft.xml for TireRear.gltf, X.xml for X_EmirAir.gltf
    const wanted = xmlPath.replace(/(?:[-_]?lod_?\d+)?\.xml$/i, "").toLowerCase();
    const similar = [...models.keys()].filter((name) => name.startsWith(wanted) || wanted.startsWith(name));
    const found =
        models.get(wanted) ??
        (similar.length === 1 ? models.get(similar[0]) : undefined) ??
        (models.size === 1 ? [...models.values()][0] : undefined);
    if (found === undefined) {
        throw new Error(`${xmlName} is encrypted, and none of the ${models.size} models in its folder has its name`);
    }
    return { gltfs: [found], attachments: [], note: `${xmlName} is encrypted, showing ${baseName(found)} by its name` };
}

/** A glTF's file name without LOD and extension, lower case. */
const modelName = (path) => baseName(path).replace(/(?:[-_]?lod_?\d+)?\.gltf$/i, "").toLowerCase();

/** The glTFs below a folder, only the most detailed LOD of each: lower case path without LOD -> path. */
function mostDetailedModels(files, folder) {
    const models = new Map();
    for (const path of files.list(folder)) {
        const match = /^(.+?)(?:[-_]?lod_?(\d+))?\.gltf$/i.exec(path);
        if (match === null) {
            continue;
        }
        const name = match[1].toLowerCase();
        const lod = Number(match[2] ?? 0);
        if (!models.has(name) || lod < models.get(name).lod) {
            models.set(name, { lod, path });
        }
    }
    return new Map([...models].map(([name, { path }]) => [name, path]));
}

/**
 * Encrypted model XMLs can also use glTFs of other folders, e.g. the 737 MAX's fuselage or the
 * Saab 340's attach points. Finds them by the attach nodes the tree lacks and adds them to the
 * attachment all of these hang on if its own model is unknown, otherwise to the base model.
 */
async function addModelsWithAttachNodes(files, simObject, items) {
    const ancestors = new Map(); // item -> the attachments and models it is below, outermost first
    const walk = (list, above) =>
        list.forEach((item) => {
            ancestors.set(item, above);
            walk(item.children, [...above, item]);
        });
    walk(items, []);
    const nodeNames = async (path) => {
        try {
            const { nodes } = JSON.parse(await files.text(path));
            return new Set((nodes ?? []).map((node) => node.name?.toLowerCase()));
        } catch {
            return new Set(); // reported when the model is loaded
        }
    };
    const used = new Set([...ancestors.keys()].flatMap((item) => item.gltfs));
    const present = await Promise.all([...used].map(nodeNames));
    let lacking = [...ancestors.keys()].filter(
        ({ node, external }) => node && !external && !present.some((names) => names.has(node.toLowerCase()))
    );
    if (lacking.length === 0) {
        return;
    }
    const paths = [...mostDetailedModels(files, simObject + "/attachments").values()].filter((path) => !used.has(path));
    const candidates = await Promise.all(paths.map(async (path) => ({ path, names: await nodeNames(path) })));
    while (lacking.length > 0) {
        const matches = candidates.map(({ path, names }) => ({
            path,
            found: lacking.filter((item) => names.has(item.node.toLowerCase()) && item.model === lacking[0].model)
        }));
        const best = matches.reduce((a, b) => (b.found.length > a.found.length ? b : a), { found: [] });
        if (best.found.length === 0) {
            lacking = lacking.filter((item) => item.model !== lacking[0].model);
            continue;
        }
        const [first, ...others] = best.found.map((item) => ancestors.get(item));
        const shared = first.filter((item) => others.every((above) => above.includes(item))).at(-1);
        const host =
            shared !== undefined && shared.gltfs.length === 0
                ? shared
                : items.find((item) => item.kind === "model" && item.model === best.found[0].model);
        if (host !== undefined) {
            host.gltfs.push(best.path);
            host.note = `Its XML is encrypted, showing ${baseName(best.path)} because it has the attach nodes`;
        }
        lacking = lacking.filter((item) => !best.found.includes(item));
    }
}

/** The words of an MSFS name, lower case: "Part_A330-300_Fuse" -> part, a330, 300, fuse. */
const wordsOf = (...names) => new Set(names.flatMap((name) => name.toLowerCase().split(/[^a-z0-9]+/)).filter(Boolean));

/** The folder of an attachment of an attached_objects.cfg, "" if it isn't one of the package. */
function attachmentRoot(files, values) {
    // attachment = ".../X/model/X.xml" without a root: the attachment is the folder X
    const file = normalizePath(values.get("attachment") ?? "");
    const fileRoot = /^(.+)\/model[^/]*\/[^/]+$/i.exec(file)?.[1] ?? "";
    return normalizePath(values.get("attachment_root") ?? "") || (files.hasFolder(fileRoot) ? fileRoot : "");
}

/**
 * Encrypted model XMLs of Function_* attachments show Part_* models that no .cfg mentions, e.g.
 * the 747-8's fuselage and most cockpits. Adds each of these to the function of the tree that
 * its name fits: both interior or both exterior, a word in common, and no word that is only in
 * the names of other functions (the variants, e.g. "freighter").
 */
async function addUnmentionedModels(files, simObject, items) {
    const mentioned = new Set(); // lower case attachment folders and merged glTFs
    const functionWords = new Set(); // of all functions, not just this preset's
    for (const path of files.list(simObject).filter((path) => /\/attached_objects\.cfg$/i.test(path))) {
        const cfg = await readCfg(files, path).catch(() => undefined);
        if (cfg === undefined) {
            continue;
        }
        for (const merge of numberedSections(cfg, "merge_model")) {
            mentioned.add(normalizePath(merge.get("merge_file") ?? "").toLowerCase());
        }
        for (const attachment of numberedSections(cfg, "sim_attachment")) {
            const root = attachmentRoot(files, attachment);
            mentioned.add(root.toLowerCase());
            if (/^function/i.test(baseName(root))) {
                const xml = baseName(attachment.get("attachment_file") ?? attachment.get("attachment") ?? "");
                wordsOf(baseName(root), xml.replace(/\.xml$/i, "")).forEach((word) => functionWords.add(word));
            }
        }
    }

    const all = flattenTree(items).map(({ item }) => item);
    const used = new Set(all.flatMap((item) => item.gltfs));
    const functions = all
        .filter(({ root, path, external }) => /^function/i.test(baseName(root ?? "")) && !external && !files.has(path))
        .map((item) => {
            const names = wordsOf(baseName(item.root), baseName(item.path).replace(/\.xml$/i, ""));
            return { item, names, words: new Set([...names, ...wordsOf(...item.tags)]) };
        });
    const parts = [];
    for (const [name, path] of mostDetailedModels(files, simObject + "/attachments")) {
        const root = /^(.+)\/model[^/]*\/[^/]+$/i.exec(name)?.[1] ?? "";
        if (/^part/i.test(baseName(root)) && !used.has(path) && !mentioned.has(root) && !mentioned.has(path.toLowerCase())) {
            const words = wordsOf(baseName(root), baseName(name));
            const isInterior = ["interior", "cockpit", "cabin"].some((word) => words.has(word));
            parts.push({ name: baseName(name), path, words, model: isInterior ? "interior" : "exterior" });
        }
    }
    const readJson = async (path) => {
        try {
            return JSON.parse(await files.text(path));
        } catch {
            return {}; // reported when the model is loaded
        }
    };
    const hasMeshes = async (path) => (await readJson(path)).meshes?.length > 0;
    const add = async (part, anyVariant) => {
        const extraWords = ({ names }) => [...names].filter((word) => !part.words.has(word)).length;
        const [host] = functions
            .filter(
                ({ item, words }) =>
                    item.model === part.model &&
                    [...part.words].some((word) => words.has(word)) &&
                    (anyVariant || [...part.words].every((word) => words.has(word) || !functionWords.has(word)))
            )
            .sort((a, b) => extraWords(a) - extraWords(b));
        if (host === undefined || !(await hasMeshes(part.path))) {
            return undefined;
        }
        const { item } = host;
        // The 747-8's Function_Exterior_Passenger has an old model of the same name itself
        item.gltfs = item.gltfs.filter((path) => modelName(path) !== part.name);
        item.gltfs.push(part.path);
        item.note = `Its XML is encrypted, showing ${baseName(part.path)} because its name fits`;
        return host;
    };
    for (const part of parts) {
        await add(part, false);
    }
    // Variants can share a cockpit: the A330-300's own one has no meshes, just nodes of the
    // A330-200's where they are in the longer A330-300 (and in the A330-300P2F)
    const shown = [...new Set(all.flatMap((item) => item.gltfs))].filter((path) => wordsOf(modelName(path)).has("cockpit"));
    if ((await Promise.all(shown.map(hasMeshes))).includes(true)) {
        return;
    }
    const cockpits = parts.filter(({ words }) => words.has("cockpit"));
    for (const part of cockpits) {
        const host = await add(part, true);
        if (host === undefined) {
            continue;
        }
        const isOfVariant = ({ words }) =>
            [...words].every((word) => !functionWords.has(word) || [...host.names].some((name) => name.startsWith(word)));
        const own = cockpits.find((other) => other !== part && isOfVariant(other));
        if (own !== undefined) {
            host.item.placement = offsetOfRoots(await readJson(part.path), await readJson(own.path));
        }
        break;
    }
}

/** How far a root node that both glTFs have (same unique ID) is moved in the second one. */
function offsetOfRoots(from, to) {
    const rootsOf = ({ nodes = [], scenes = [] }) => scenes.flatMap((scene) => scene.nodes ?? []).map((node) => nodes[node]);
    const origins = new Map(rootsOf(from).map((node) => [uniqueId(node), node.translation ?? [0, 0, 0]]));
    return rootsOf(to)
        .filter((node) => uniqueId(node) !== undefined && origins.has(uniqueId(node)))
        .map((node) => origins.get(uniqueId(node)).map((value, axis) => (node.translation?.[axis] ?? 0) - value))
        .find((offset) => offset.some((value) => Math.abs(value) > 0.001));
}

const lodNote = (path) => `LOD 0 isn't in this package, showing ${baseName(path)}`;

/**
 * The glTFs of the most detailed LOD of a model XML that the package has (<LODS Template="...">
 * plus the LOD's ModelFile and MergeModel entries). Paths relative to the package root.
 * @returns {Promise<{gltfs: string[], lods: string[][], attachments: object[], note?: string}>}
 *   lods: the glTFs of each entry of <LODS> that the package has; attachments: the
 *   LOD's <AttachModel>, as { id, node: name of the node it hangs on, path: its model XML };
 *   note: set if it isn't LOD 0
 */
async function readModelXml(files, xmlPath, depth = 0) {
    if (!files.has(xmlPath)) {
        if (files.archived.size > 0) {
            return guessModel(files, xmlPath);
        }
        throw new Error(`model file ${xmlPath} not found`);
    }
    // the XML also holds the model's behaviors, whose code often isn't valid XML (a bare &)
    const doc = new DOMParser().parseFromString(sanitizeBehaviorXml(await files.text(xmlPath)), "text/xml");
    if (doc.querySelector("parsererror") !== null) {
        throw new Error(`${xmlPath} is not valid XML`);
    }
    const folder = folderOf(xmlPath);
    const lods = elementsByName(doc.documentElement, "lods")[0];
    const gltfs = [];
    const lodFiles = [];
    const attachments = [];
    let note = undefined;
    if (lods === undefined) {
        return { gltfs, lods: lodFiles, attachments };
    }
    const template = attributeOf(lods, "template");
    if (template && depth < 8) {
        const base = await readModelXml(files, joinPath(folder, template), depth + 1);
        gltfs.push(...base.gltfs);
        attachments.push(...base.attachments);
        lodFiles.push(...base.lods);
        note = base.note;
    }
    const lodElements = elementsByName(lods, "lod");
    const lod0 = lodElements.find((lod) => attributeOf(lod, "index") === "0") ?? lodElements[0];
    const pathOf = (lod) => {
        const modelFile = attributeOf(lod, "modelfile");
        return modelFile ? joinPath(folder, modelFile) : undefined;
    };
    const gltfsOf = (lod) =>
        [pathOf(lod), ...elementsByName(lod, "mergemodel").map((merge) => joinPath(folder, merge.textContent.trim()))].filter(
            (path) => path !== undefined
        );
    lodElements.forEach((lod, position) => {
        const index = Number(attributeOf(lod, "index") ?? position);
        lodFiles[index] = [...(lodFiles[index] ?? []), ...gltfsOf(lod).filter((path) => files.has(path))];
    });
    const isMissing = (path) => path !== undefined && !files.has(path);
    const first =
        lod0 !== undefined && isMissing(pathOf(lod0))
            ? (lodElements.find((lod) => files.has(pathOf(lod) ?? "")) ?? lod0)
            : lod0;
    if (first !== undefined) {
        for (const path of gltfsOf(first)) {
            const available = availableLod(files, path);
            gltfs.push(available);
            if (available !== path || first !== lod0) {
                note ??= lodNote(available);
            }
        }
        // <AttachModel id> in the LOD, <ModelAttachments><ModelAttachment id> with the details
        const definitions = elementsByName(doc.documentElement, "modelattachments").flatMap((list) =>
            elementsByName(list, "modelattachment")
        );
        for (const reference of elementsByName(first, "attachmodel")) {
            const id = attributeOf(reference, "id");
            const definition = definitions.find((element) => attributeOf(element, "id") === id);
            const textOf = (name) => definition && elementsByName(definition, name)[0]?.textContent.trim();
            const model = textOf("model");
            attachments.push({
                id,
                node: textOf("attachtonode") || undefined,
                path: model ? joinPath(folder, model) : undefined
            });
        }
    }
    return { gltfs, lods: lodFiles, attachments, note };
}

/**
 * The glTFs of an entry of the preset tree for a LOD: those at this position of its model XML's
 * <LODS>, as the sim pairs the LODs of models it merges. Without a readable XML, by file name.
 */
function lodGltfs(files, { gltfs, lods }, lod) {
    if (lods !== undefined) {
        return lods[lod] ?? [];
    }
    return gltfs
        .map((path) => {
            const match = /^(.*lod_?)\d+(\.gltf)$/i.exec(path);
            return match && [`${lod}`, `0${lod}`].map((digits) => match[1] + digits + match[2]).find((name) => files.has(name));
        })
        .filter((path) => path);
}

/** tag.N values of an attachment.cfg [Tags] section. */
const tagsOf = (cfg) =>
    [...(cfg?.get("tags") ?? new Map()).entries()]
        .filter(([key, value]) => key.startsWith("tag") && value !== "")
        .map(([, value]) => value);

const parseVector = (value, fallback) => {
    const numbers = (value ?? "").split(",").map((part) => Number(part.trim()));
    return numbers.length === 3 && numbers.every(Number.isFinite) ? numbers : fallback;
};

/**
 * Builds the attachment tree of a preset.
 * @returns {Promise<{items: object[], models: Map<string, object>}>} items: tree of
 *   { id, kind: "model"|"merge"|"attachment", name, model, node, gltfs, children, problems, ... }
 */
async function buildPresetTree(preset) {
    const files = preset.files;
    let nextId = 0;
    const items = [];

    // Reads the item's model XML (item.path): its glTFs, and the models attached to it as
    // children (hosts: the XMLs it is attached to itself).
    const readModel = async (item, hosts = []) => {
        const { gltfs, lods, attachments, note } = await readModelXml(files, item.path);
        item.gltfs = gltfs;
        item.lods = lods;
        item.note = note;
        const stack = [...hosts, item.path.toLowerCase()];
        for (const { id, node, path } of attachments) {
            const child = {
                id: `i${nextId++}`,
                kind: "attachment",
                name: id || (path && baseName(path).replace(/\.xml$/i, "")) || "attached model",
                model: item.model,
                node,
                nodeInParent: true,
                offset: [0, 0, 0],
                pbh: [0, 0, 0],
                scale: 1,
                gltfs: [],
                children: [],
                problems: [],
                tags: [],
                path
            };
            item.children.push(child);
            if (path === undefined) {
                child.problems.push("no <ModelAttachment> with this id and a <Model>");
            } else if (!files.has(path) && !files.hasFolder(path.split("/").slice(0, 3).join("/"))) {
                child.external = true;
                child.note = "In another package: its SimObject isn't part of this one";
            } else if (stack.includes(path.toLowerCase())) {
                child.problems.push("attaches itself (cycle), skipped");
            } else {
                try {
                    await readModel(child, stack);
                } catch (error) {
                    child.problems.push(error.message);
                }
            }
        }
    };

    // Base models: model.cfg [models] exterior = exterior.xml, interior = ..., or a single
    // normal = ... (e.g. ground vehicles). The XML can be in another folder (..\..\other\model\).
    for (const [model, path] of await readModelEntries(files, preset.modelFolders)) {
        const item = {
            id: `i${nextId++}`,
            kind: "model",
            name: model.charAt(0).toUpperCase() + model.substring(1),
            model,
            gltfs: [],
            children: [],
            problems: [],
            path
        };
        try {
            await readModel(item);
        } catch (error) {
            item.problems.push(error.message);
        }
        items.push(item);
    }

    // attached_objects.cfg of the preset, then recursively of every attachment
    // (host: that attachment, its merge_models merge into it; else into merge_to_model)
    const readAttachedObjects = async (cfgPaths, stack, host = undefined) => {
        const children = [];
        for (const cfgPath of cfgPaths) {
            const cfg = await readCfg(files, cfgPath).catch(() => undefined);
            if (cfg === undefined) {
                continue;
            }
            for (const merge of numberedSections(cfg, "merge_model")) {
                const lod0 = normalizePath(merge.get("merge_file") ?? "");
                const file = availableLod(files, lod0);
                children.push({
                    id: `i${nextId++}`,
                    kind: "merge",
                    name: baseName(file).replace(/\.gltf$/i, ""),
                    model: host?.model ?? (merge.get("merge_to_model") ?? "exterior").toLowerCase(),
                    gltfs: file ? [file] : [],
                    children: [],
                    problems: [],
                    path: file,
                    note: file === lod0 ? undefined : lodNote(file),
                    source: cfgPath
                });
            }
            for (const attachment of numberedSections(cfg, "sim_attachment")) {
                children.push(await readAttachment(attachment, cfgPath, stack, host));
            }
        }
        return children;
    };

    const readAttachment = async (values, cfgPath, stack, host) => {
        const file = normalizePath(values.get("attachment") ?? "");
        const root = attachmentRoot(files, values);
        // The 747-8 names models that model.cfg doesn't have (e.g. "airframe"): those of the host
        const model = (values.get("attach_to_model") ?? "exterior").toLowerCase();
        const isKnown = items.some((item) => item.kind === "model" && item.model === model);
        const item = {
            id: `i${nextId++}`,
            kind: "attachment",
            name:
                values.get("alias") ||
                baseName(root) ||
                baseName(file).replace(/\.xml$/i, "") ||
                "attachment",
            model: isKnown ? model : (host?.model ?? model),
            node: values.get("attach_to_node") || undefined,
            offset: parseVector(values.get("attach_offset"), [0, 0, 0]),
            pbh: parseVector(values.get("attach_pbh"), [0, 0, 0]),
            scale: Number(values.get("attach_scale") ?? 1) || 1,
            texture: values.get("texture") || undefined,
            root,
            gltfs: [],
            children: [],
            problems: [],
            tags: [],
            source: cfgPath
        };
        if (values.get("attach_to_reference_point")) {
            item.problems.push("attach_to_reference_point is not supported");
        }
        let xml = undefined;
        if (root && values.get("attachment_file")) {
            xml = joinPath(root, values.get("attachment_file"));
        } else if (file) {
            xml = file;
        }
        // Shared sim content (SimAttachments/...) ships with the sim, not with the package
        item.external = xml !== undefined && !files.has(xml) && /^simattachments\//i.test(xml);
        item.path = xml ?? root;
        if (xml !== undefined) {
            if (item.external) {
                item.note = "Sim content (SimAttachments), not part of this package";
            } else {
                try {
                    await readModel(item);
                } catch (error) {
                    item.problems.push(error.message);
                }
            }
        }
        if (root && !item.external) {
            if (stack.includes(root.toLowerCase())) {
                item.problems.push("attaches itself (cycle), children skipped");
                return item;
            }
            // attachment.cfg: tags, and [inherit] base = another attachment whose attached objects apply too
            const cfgPaths = [root + "/config/attached_objects.cfg"];
            const attachmentCfg = await readCfg(files, root + "/attachment.cfg").catch(() => undefined);
            item.tags.push(...tagsOf(attachmentCfg));
            const base = attachmentCfg?.get("inherit")?.get("base");
            if (base) {
                item.inherits = normalizePath(base);
                cfgPaths.unshift(normalizePath(base) + "/config/attached_objects.cfg");
                // the base's tags apply too (livery required_tags and model.<tag> / texture.<tag> folders)
                const baseCfg = await readCfg(files, item.inherits + "/attachment.cfg").catch(() => undefined);
                for (const tag of tagsOf(baseCfg)) {
                    if (!item.tags.some((other) => other.toLowerCase() === tag.toLowerCase())) {
                        item.tags.push(tag);
                    }
                }
            }
            item.children.push(...(await readAttachedObjects(cfgPaths, [...stack, root.toLowerCase()], item)));
        }
        return item;
    };

    if (preset.folder !== undefined) {
        items.push(...(await readAttachedObjects([preset.folder + "config/attached_objects.cfg"], [])));
        if (files.archived.size > 0) {
            await addModelsWithAttachNodes(files, preset.simObject, items);
            await addUnmentionedModels(files, preset.simObject, items);
        }
    }
    return items;
}

/**
 * livery.cfg [EDITABLE_COLORS]: editable_color.N = color: R, G, B #materials: "tag:name", ...
 * #fallback: N. Returns [{ color: [r, g, b] (0-255), materials: [{ name, tag, alias }] }].
 */
function parseEditableColors(section) {
    const colors = [];
    for (const [key, value] of section ?? []) {
        const index = /^editable_color\.(\d+)$/.exec(key)?.[1];
        if (index === undefined) {
            continue;
        }
        const entry = { index: Number(index), color: undefined, materials: [] };
        for (const part of value.split("#")) {
            const colon = part.indexOf(":");
            if (colon < 0) {
                continue;
            }
            const name = part.substring(0, colon).trim().toLowerCase();
            const rest = part.substring(colon + 1);
            if (name === "color") {
                const rgb = rest.split(",").map((component) => Number(component.trim()));
                if (rgb.length === 3 && rgb.every(Number.isFinite)) {
                    entry.color = rgb;
                }
            } else if (name === "materials") {
                for (const quoted of rest.match(/"[^"]*"/g) ?? []) {
                    const text = quoted.slice(1, -1).trim();
                    if (text === "" || /^no_?material$/i.test(text)) {
                        continue;
                    }
                    const at = text.indexOf("@");
                    const tagEnd = text.indexOf(":");
                    entry.materials.push({
                        tag: tagEnd >= 0 ? text.substring(0, tagEnd) : undefined,
                        name: text.substring(tagEnd + 1, at >= 0 ? at : undefined),
                        alias: at >= 0 ? text.substring(at + 1) : undefined
                    });
                }
            }
        }
        if (entry.color !== undefined) {
            colors.push(entry);
        }
    }
    return colors.sort((a, b) => a.index - b.index);
}

/**
 * The liveries of a preset's SimObject (liveries/<author>/<livery>/livery.cfg). A livery is
 * available when all its [Selection] required_tags are tags of the preset's attachments
 * (attachment.cfg [Tags]); A32X base liveries use "Disabled" to never match.
 * @returns {Promise<object[]>} { id, folder, title, requiredTags, missingTags, available, added }
 *   added: from addLiveries
 */
async function findLiveries(preset, items) {
    const files = preset.files;
    const tags = new Set(flattenTree(items).flatMap(({ item }) => item.tags ?? []).map((tag) => tag.toLowerCase()));
    const liveries = [];
    for (const path of files.list(preset.simObject + "/liveries")) {
        const match = /\/liveries\/([^/]+)\/([^/]+)\/livery\.cfg$/i.exec(path);
        if (match === null) {
            continue;
        }
        const cfg = await readCfg(files, path).catch(() => undefined);
        const requiredTags = (cfg?.get("selection")?.get("required_tags") ?? "")
            .split(",")
            .map((tag) => tag.trim().replace(/^"|"$/g, ""))
            .filter((tag) => tag !== "");
        const missingTags = requiredTags.filter((tag) => !tags.has(tag.toLowerCase()));
        liveries.push({
            editableColors: parseEditableColors(cfg?.get("editable_colors")),
            id: folderOf(path).replace(/\/$/, ""),
            folder: folderOf(path).replace(/\/$/, ""),
            name: match[2],
            title: cfg?.get("general")?.get("name") || match[2],
            requiredTags,
            missingTags,
            available: missingTags.length === 0,
            added: files.mountOf(path) !== undefined
        });
    }
    return liveries.sort((a, b) => a.folder.localeCompare(b.folder));
}

/**
 * Adds the liveries in a picked folder to an aircraft's package: livery packages, a folder with
 * several of them, or a folder inside one (down to the livery itself).
 * @param {object} preset any preset of the aircraft
 * @param {Array<[string, File]>} entries paths starting with the picked folder's name
 * @returns {{added: string[], unbuilt: string[], builtInstead: string[], otherAircraft: string[]}}
 *   added: ids as in findLiveries; unbuilt: names of those shown from their sources (an SDK
 *   project's PackageSources); builtInstead: names of those whose sources were left out, because
 *   the built livery is there too; otherAircraft: names of the SimObjects of liveries left out
 */
function addLiveries({ files, simObject }, entries) {
    entries = entries.map(([path, file]) => [normalizePath(path), file]);
    const folders = new Map(); // lower case folder of a livery.cfg -> { id, name, content }
    const packageRoots = new Set(); // lower case, of the liveries that are in a package
    const otherAircraft = new Set();
    // The aircraft's package may be among them (e.g. in Community): its liveries are known
    const aircraftRoots = new Set();
    for (const [path] of entries) {
        const [, root, object] = /^(.*?)(simobjects\/[^/]+\/[^/]+)\/presets\//i.exec(path) ?? [];
        if (object?.toLowerCase() === simObject.toLowerCase()) {
            aircraftRoots.add(root.toLowerCase());
        }
    }
    for (const [path] of entries) {
        if (!/\/livery\.cfg$/i.test(path)) {
            continue;
        }
        const folder = folderOf(path);
        const root = /^(.*?)simobjects\//i.exec(folder)?.[1].toLowerCase();
        if (aircraftRoots.has(root)) {
            continue;
        }
        const [name, author, liveries, owner] = path.split("/").slice(0, -1).reverse();
        if (liveries?.toLowerCase() === "liveries" && owner !== undefined &&
            owner.toLowerCase() !== baseName(simObject).toLowerCase()) {
            otherAircraft.add(owner);
            continue;
        }
        const id = `${simObject}/liveries/${author ?? "added"}/${name}`;
        folders.set(folder.toLowerCase(), { id, name, content: [] });
        if (root !== undefined) {
            packageRoots.add(root);
        }
    }
    const options = new Map(); // Config/<airline> of these packages, for "Create livery"
    for (const [path, file] of entries) {
        for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) {
            folders.get(path.substring(0, end + 1).toLowerCase())?.content.push([path.substring(end + 1), file]);
        }
        const [, root, folder, rest] = /^(.*?)(config\/[^/]+)\/(.+)$/i.exec(path) ?? [];
        if (packageRoots.has(root?.toLowerCase())) {
            options.set(folder, [...(options.get(folder) ?? []), [rest, file]]);
        }
    }
    // An SDK project has a livery's sources and the built one: the latter is used
    const isBuilt = ({ content }) => content.some(([path]) => /\.(ktx2|dds)$/i.test(path));
    const isUnbuilt = (livery) =>
        !isBuilt(livery) && livery.content.some(([path]) => SourceTexture.test(path));
    const added = new Map();
    const sources = new Set(); // lower case ids
    for (const livery of folders.values()) {
        const key = livery.id.toLowerCase();
        if (isUnbuilt(livery)) {
            sources.add(key);
        }
        if (!added.has(key) || isBuilt(livery)) {
            added.set(key, livery);
        }
    }
    added.forEach(({ id, content }) => files.mount(id, content));
    options.forEach((content, folder) => files.mount(folder, content));
    const namesOf = (isWanted) => [...added.values()].filter(isWanted).map(({ name }) => name);
    return {
        added: [...added.values()].map(({ id }) => id),
        unbuilt: namesOf(isUnbuilt),
        builtInstead: namesOf((livery) => isBuilt(livery) && sources.has(livery.id.toLowerCase())),
        otherAircraft: [...otherAircraft]
    };
}

// ---------------------------------------------------------------------------------------------
// Merging glTFs

const TopLevelArrays = [
    "accessors",
    "animations",
    "buffers",
    "bufferViews",
    "cameras",
    "images",
    "materials",
    "meshes",
    "nodes",
    "samplers",
    "skins",
    "textures"
];

const PointerArrays = new Set(TopLevelArrays);

// Images, textures and samplers that are equal are shared between the merged glTFs (many parts
// use the same textures), nodes with the same unique ID between the glTFs of one model (see
// mapNodes); everything else is appended with an index offset.
const SharedArrays = new Set(["images", "nodes", "samplers", "textures"]);

/** Index offsets of everything a glTF appends to the merged one. */
function offsetsOf(merged) {
    const offsets = {};
    for (const key of TopLevelArrays) {
        offsets[key] = merged[key].length;
    }
    offsets.lights = merged.extensions.KHR_lights_punctual.lights.length;
    offsets.variants = merged.extensions.KHR_materials_variants.variants.length;
    return offsets;
}

/** Remaps "/nodes/3/translation" style pointers (KHR_animation_pointer, ASOBO_property_animation). */
function remapPointer(pointer, mapIndex, o) {
    if (typeof pointer !== "string") {
        return pointer;
    }
    return pointer
        .replace(/^(\/?)([A-Za-z]+)\/(\d+)/, (match, slash, array, index) =>
            PointerArrays.has(array) ? `${slash}${array}/${mapIndex(array, Number(index))}` : match
        )
        .replace(/^(\/?extensions\/KHR_lights_punctual\/lights\/)(\d+)/, (match, head, index) => head + (Number(index) + o.lights));
}

/** Remaps every texture info ({ index, texCoord, ... }) inside a material. */
function remapTextureInfos(value, textureMap, isRoot = true) {
    if (Array.isArray(value)) {
        value.forEach((entry) => remapTextureInfos(entry, textureMap, false));
    } else if (value !== null && typeof value === "object") {
        if (!isRoot && typeof value.index === "number") {
            value.index = textureMap[value.index];
        }
        for (const [key, child] of Object.entries(value)) {
            if (key !== "extras") {
                remapTextureInfos(child, textureMap, false);
            }
        }
    }
}

/** Appends an entry unless an equal one (same key) was appended before. */
function shareEntry(merged, shared, array, key, value) {
    const registry = (shared[array] ??= new Map());
    if (key !== undefined && registry.has(key)) {
        return registry.get(key);
    }
    merged[array].push(value);
    const index = merged[array].length - 1;
    if (key !== undefined) {
        registry.set(key, index);
    }
    return index;
}

const uniqueId = (object) => object?.extensions?.ASOBO_unique_id?.id;

/** What a model's glTFs are merged into: its nodes by unique ID and animations by name so far. */
const createDestination = () => ({ nodes: new Map(), idsByName: new Map(), animations: new Map() });

/** Whether a node holds a mesh, camera, light, ... and not just a transform. */
const hasObject = (node) =>
    node.mesh !== undefined ||
    node.camera !== undefined ||
    Object.keys(node.extensions ?? {}).some((name) => name !== "ASOBO_unique_id");

/**
 * The sim merges the glTFs of a model (MergeModel, merge_model, livery models) by the unique ID
 * of their nodes: a node the model already has is not added again, so that what hangs below it
 * follows the model's animations. (SDK: Submodel Merging, The Merge Process)
 * Where the sim gives up on a file, the difference is reported and the parts are still shown.
 * @returns {object} map: merged index per node of the file; added: nodes to append;
 *   isShared(index); parents: parent per node of the file; finish(): moves children and objects of shared nodes to the model's nodes,
 *   once the file's nodes are remapped
 */
function mapNodes(merged, json, destination, problems) {
    const nodes = json.nodes ?? [];
    const parents = [];
    nodes.forEach((node, index) => node.children?.forEach((child) => (parents[child] = index)));
    const sceneTargets = [];
    (json.scenes ?? []).forEach((scene) => scene.nodes?.forEach((node) => (sceneTargets[node] = uniqueId(scene))));
    const parentId = (index) =>
        parents[index] !== undefined ? uniqueId(nodes[parents[index]]) : sceneTargets[index];

    const map = [];
    const added = [];
    const first = merged.nodes.length;
    const add = (node) => first + added.push(node) - 1;
    const sharedNodes = [];
    const isMerge = destination.nodes.size > 0;
    nodes.forEach((node, index) => {
        const id = uniqueId(node);
        const known = id !== undefined ? destination.nodes.get(id) : undefined;
        if (known === undefined) {
            map[index] = add(node);
            const sameName = destination.idsByName.get(node.name);
            if (isMerge && sameName !== undefined && parents[index] === undefined && sceneTargets[index] === undefined) {
                problems.push(
                    `node "${node.name}" has the unique ID "${id}", in the model it merges into "${sameName}": ` +
                        "not linked (as in the sim), its parts don't follow the model's animations"
                );
            }
            return;
        }
        map[index] = known.index;
        const parent = parentId(index);
        if (parent !== undefined && parent !== known.parent) {
            problems.push(
                `node "${id}" is below "${parent}", in the model it merges into below "${known.parent ?? "the root"}": ` +
                    "the sim does not merge this file"
            );
        }
        const target = merged.nodes[known.index];
        const isConflict = hasObject(node) && hasObject(target);
        if (isConflict) {
            problems.push(`node "${id}" has an object in both files: the sim does not merge this file`);
        }
        sharedNodes.push({ node, target, conflict: isConflict ? add({ name: node.name }) : undefined });
    });
    const isShared = (index) => map[index] < first;

    // children by merged index; a shared child keeps its place in the model
    for (const node of nodes) {
        node.children = node.children?.filter((child) => !isShared(child)).map((child) => map[child]);
    }
    nodes.forEach((node, index) => {
        const id = uniqueId(node);
        if (id !== undefined && !destination.nodes.has(id)) {
            destination.nodes.set(id, { index: map[index], parent: parentId(index) });
        }
        if (id !== undefined && node.name !== undefined && !destination.idsByName.has(node.name)) {
            destination.idsByName.set(node.name, id);
        }
    });

    const finish = () => {
        for (const { node, target, conflict } of sharedNodes) {
            if (node.children?.length > 0) {
                (target.children ??= []).push(...node.children);
            }
            if (!hasObject(node)) {
                continue;
            }
            const holder = conflict !== undefined ? merged.nodes[conflict] : target;
            for (const key of ["mesh", "skin", "weights", "camera"]) {
                if (node[key] !== undefined) {
                    holder[key] = node[key];
                }
            }
            const extensions = { ...node.extensions };
            delete extensions.ASOBO_unique_id;
            holder.extensions = { ...holder.extensions, ...extensions };
            if (conflict !== undefined) {
                (target.children ??= []).push(conflict);
            }
        }
    };
    return { map, added, isShared, finish, parents };
}

/**
 * Adds the channels of an animation to the model's animation with the same name. Targets that
 * the model's animation already moves are left out, as in the sim.
 */
function mergeAnimation(target, source) {
    const keyOf = (channel) =>
        channel.target?.extensions?.KHR_animation_pointer?.pointer ?? `${channel.target?.node}/${channel.target?.path}`;
    const property = "ASOBO_property_animation";
    const offset = target.samplers?.length ?? 0;
    const missing = (own, channels, key) => {
        const taken = new Set((own ?? []).map(key));
        return (channels ?? [])
            .filter((channel) => !taken.has(key(channel)))
            .map((channel) => ({ ...channel, sampler: channel.sampler + offset }));
    };
    const channels = missing(target.channels, source.channels, keyOf);
    const propertyChannels = missing(
        target.extensions?.[property]?.channels,
        source.extensions?.[property]?.channels,
        (channel) => channel.target
    );
    if (channels.length === 0 && propertyChannels.length === 0) {
        return;
    }
    target.samplers = [...(target.samplers ?? []), ...(source.samplers ?? [])];
    target.channels = [...(target.channels ?? []), ...channels];
    if (propertyChannels.length > 0) {
        target.extensions = {
            ...target.extensions,
            [property]: {
                ...target.extensions?.[property],
                channels: [...(target.extensions?.[property]?.channels ?? []), ...propertyChannels]
            }
        };
    }
}

/**
 * Appends a glTF JSON to the merged glTF.
 * @param {object} merged
 * @param {object} json the glTF (modified)
 * @param {object} options sourcePath: absolute URL of the file; textureFolders: texture folders
 *   relative to it, for images that were not resolved; resolvedImages: per image
 *   { key, sourcePath, uri } of the file found in the package, or undefined; shared: registries
 *   of shared entries
 * @returns {number[]} the merged indices of the glTF's scene root nodes
 */
function appendGltf(merged, json, { sourcePath, textureFolders, resolvedImages, shared, destination, problems }) {
    const o = offsetsOf(merged);
    const nodes = mapNodes(merged, json, destination, problems);
    const add = (index, key) => (typeof index === "number" ? index + o[key] : index);
    const compiled = json.asset?.extensions?.ASOBO_asset_optimized !== undefined;
    const convention = json.asset?.extensions?.ASOBO_normal_map_convention?.tangent_space_convention;

    const samplerMap = (json.samplers ?? []).map((sampler) =>
        shareEntry(merged, shared, "samplers", JSON.stringify({ ...sampler, name: undefined }), sampler)
    );
    const imageMap = (json.images ?? []).map((image, index) => {
        const resolved = resolvedImages?.[index];
        if (resolved !== undefined) {
            image.uri = resolved.uri;
            image.extras = { ...image.extras, sourcePath: resolved.sourcePath };
            if (resolved.isUncompiled) {
                image.extras.msfsUncompiled = true; // for the renderer, see initMsfsMaterial
            }
            const key = `${resolved.key}|${image.mimeType ?? ""}|${resolved.isUncompiled}`;
            return shareEntry(merged, shared, "images", key, image);
        }
        image.bufferView = add(image.bufferView, "bufferViews");
        image.extras = { ...image.extras, sourcePath, ...(textureFolders ? { textureFolders } : {}) };
        // Not in the package (e.g. the sim's shared materials): every copy would end in the same
        // lookup by file name (texture folders), so one is enough.
        const name = typeof image.uri === "string" && !image.uri.startsWith("data:")
            ? image.uri.replace(/\\/g, "/").split("/").pop().toLowerCase()
            : undefined;
        return shareEntry(merged, shared, "images", name && `unresolved|${name}|${image.mimeType ?? ""}`, image);
    });
    const textureMap = (json.textures ?? []).map((texture) => {
        if (typeof texture.source === "number") {
            texture.source = imageMap[texture.source];
        }
        if (typeof texture.sampler === "number") {
            texture.sampler = samplerMap[texture.sampler];
        }
        for (const extension of Object.values(texture.extensions ?? {})) {
            if (typeof extension?.source === "number") {
                extension.source = imageMap[extension.source];
            }
        }
        const key = JSON.stringify({ source: texture.source, sampler: texture.sampler, extensions: texture.extensions });
        return shareEntry(merged, shared, "textures", key, texture);
    });
    const maps = { images: imageMap, nodes: nodes.map, samplers: samplerMap, textures: textureMap };
    const mapIndex = (array, index) => (SharedArrays.has(array) ? maps[array][index] : index + o[array]);

    for (const accessor of json.accessors ?? []) {
        accessor.bufferView = add(accessor.bufferView, "bufferViews");
        if (accessor.sparse !== undefined) {
            accessor.sparse.indices.bufferView = add(accessor.sparse.indices.bufferView, "bufferViews");
            accessor.sparse.values.bufferView = add(accessor.sparse.values.bufferView, "bufferViews");
        }
    }
    for (const bufferView of json.bufferViews ?? []) {
        bufferView.buffer = add(bufferView.buffer, "buffers");
        for (const name of ["EXT_meshopt_compression", "KHR_meshopt_compression"]) {
            const extension = bufferView.extensions?.[name];
            if (extension !== undefined) {
                extension.buffer = add(extension.buffer, "buffers");
            }
        }
    }
    for (const buffer of json.buffers ?? []) {
        buffer.extras = { ...buffer.extras, sourcePath };
    }
    for (const material of json.materials ?? []) {
        remapTextureInfos(material, textureMap);
        if (convention !== undefined) {
            material.extras = { ...material.extras, tangentSpaceConvention: convention };
        }
    }
    for (const mesh of json.meshes ?? []) {
        if (compiled) {
            mesh.extras = { ...mesh.extras, msfsCompiled: true };
        }
        for (const primitive of mesh.primitives ?? []) {
            for (const name of Object.keys(primitive.attributes ?? {})) {
                primitive.attributes[name] += o.accessors;
            }
            primitive.indices = add(primitive.indices, "accessors");
            primitive.material = add(primitive.material, "materials");
            for (const target of primitive.targets ?? []) {
                for (const name of Object.keys(target)) {
                    target[name] += o.accessors;
                }
            }
            const draco = primitive.extensions?.KHR_draco_mesh_compression;
            if (draco !== undefined) {
                draco.bufferView += o.bufferViews;
            }
            for (const mapping of primitive.extensions?.KHR_materials_variants?.mappings ?? []) {
                mapping.material += o.materials;
                mapping.variants = mapping.variants.map((variant) => variant + o.variants);
            }
        }
    }
    for (const node of json.nodes ?? []) {
        node.mesh = add(node.mesh, "meshes");
        node.skin = add(node.skin, "skins");
        node.camera = add(node.camera, "cameras");
        const light = node.extensions?.KHR_lights_punctual;
        if (typeof light?.light === "number") {
            light.light += o.lights;
        }
        const instancing = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
        for (const name of Object.keys(instancing ?? {})) {
            instancing[name] += o.accessors;
        }
    }
    const rootOf = (node) => (nodes.parents[node] === undefined ? node : rootOf(nodes.parents[node]));
    for (const skin of json.skins ?? []) {
        if (new Set(skin.joints?.map(rootOf)).size > 1) {
            // matters for the space of compiled vertices, no longer visible once merged
            skin.extras = { ...skin.extras, msfsJointsAtFileRoot: true };
        }
        skin.inverseBindMatrices = add(skin.inverseBindMatrices, "accessors");
        skin.skeleton = nodes.map[skin.skeleton];
        skin.joints = skin.joints?.map((joint) => nodes.map[joint]);
    }
    for (const animation of json.animations ?? []) {
        for (const sampler of animation.samplers ?? []) {
            sampler.input += o.accessors;
            sampler.output += o.accessors;
        }
        for (const channel of animation.channels ?? []) {
            if (channel.target?.node !== undefined) {
                channel.target.node = nodes.map[channel.target.node];
            }
            const pointer = channel.target?.extensions?.KHR_animation_pointer;
            if (pointer !== undefined) {
                pointer.pointer = remapPointer(pointer.pointer, mapIndex, o);
            }
        }
        for (const channel of animation.extensions?.ASOBO_property_animation?.channels ?? []) {
            channel.target = remapPointer(channel.target, mapIndex, o);
        }
    }

    // animations with the same name in several glTFs of a model are one animation
    json.animations = json.animations?.filter((animation) => {
        const known = destination.animations.get(animation.name);
        if (known !== undefined) {
            mergeAnimation(known, animation);
        }
        return known === undefined;
    });
    for (const animation of json.animations ?? []) {
        if (animation.name !== undefined && !destination.animations.has(animation.name)) {
            destination.animations.set(animation.name, animation);
        }
    }

    for (const key of TopLevelArrays) {
        if (!SharedArrays.has(key)) {
            merged[key].push(...(json[key] ?? []));
        }
    }
    merged.nodes.push(...nodes.added);
    nodes.finish();
    merged.extensions.KHR_lights_punctual.lights.push(...(json.extensions?.KHR_lights_punctual?.lights ?? []));
    merged.extensions.KHR_materials_variants.variants.push(
        ...(json.extensions?.KHR_materials_variants?.variants ?? [])
    );
    for (const name of json.extensionsUsed ?? []) {
        if (!merged.extensionsUsed.includes(name)) {
            merged.extensionsUsed.push(name);
        }
    }
    for (const name of json.extensionsRequired ?? []) {
        if (!merged.extensionsRequired.includes(name)) {
            merged.extensionsRequired.push(name);
        }
    }

    // Submodels (MergeModel files, livery models; "Exported as submodel") have a scene per node
    // of the model they merge into, named by the scene's ASOBO_unique_id: those scenes' nodes
    // go below that node (e.g. A32X sharklets below the wingtips, DA62 livery decals below the doors).
    const roots = [];
    roots.targeted = [];
    const defaultScene = json.scene ?? 0;
    (json.scenes ?? []).forEach((scene, index) => {
        const target = uniqueId(scene);
        const sceneNodes = (scene.nodes ?? []).filter((node) => !nodes.isShared(node)).map((node) => nodes.map[node]);
        if (target && sceneNodes.length > 0) {
            roots.targeted.push({ target, nodes: sceneNodes });
        } else if (!target && index === defaultScene) {
            roots.push(...sceneNodes);
        }
    });
    if (json.scenes === undefined || json.scenes.length === 0) {
        // no scene: all nodes that are nobody's child
        const children = new Set((json.nodes ?? []).flatMap((node) => node.children ?? []));
        (json.nodes ?? []).forEach((_, index) => {
            if (!nodes.isShared(index) && !children.has(nodes.map[index])) {
                roots.push(nodes.map[index]);
            }
        });
    }
    // merged texture index of each of the file's textures (to save edits back to the file)
    roots.textureMap = textureMap;
    return roots;
}

/** Quaternion of MSFS pitch/bank/heading in degrees (heading about Y, pitch about X, bank about Z). */
function pbhToQuaternion([pitch, bank, heading]) {
    const toHalfRad = Math.PI / 360;
    const [hx, hy, hz] = [pitch * toHalfRad, heading * toHalfRad, bank * toHalfRad];
    const qx = [Math.sin(hx), 0, 0, Math.cos(hx)];
    const qy = [0, Math.sin(hy), 0, Math.cos(hy)];
    const qz = [0, 0, Math.sin(hz), Math.cos(hz)];
    const mul = (a, b) => [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
    ];
    return mul(mul(qy, qx), qz);
}

/**
 * Loads the glTFs of a preset tree and merges them into one glTF.
 * @param {object} preset from findPresets
 * @param {object[]} items from buildPresetTree (wrapperNode and problems are filled in)
 * @param {(done: number, total: number) => void} [progress]
 * @param {object} [livery] from findLiveries: its texture folders come first and its models
 *   (model.<tag>) are merged into the attachments with that tag
 * @param {boolean} [foldersFirst] whether the attachments' texture folders come before the paths
 *   in the glTFs. Those can name another variant's textures (the 747-8 freighter: the passenger's).
 * @param {object} [lower] for a lower LOD, see assembleLod: { lod, placements }
 * @returns {Promise<object>} the merged glTF JSON
 */
async function assemblePreset(preset, items, progress, livery = undefined, foldersFirst = false, lower = undefined) {
    const files = preset.files;
    const merged = {
        asset: { version: "2.0", generator: "glTF Sample Viewer: MSFS package assembly" },
        extensionsUsed: ["KHR_node_visibility"],
        extensionsRequired: [],
        extensions: { KHR_lights_punctual: { lights: [] }, KHR_materials_variants: { variants: [] } },
        scene: 0,
        scenes: [{ name: preset.title, nodes: [0] }],
        nodes: [{ name: baseName(preset.simObject), children: [] }]
    };
    for (const key of TopLevelArrays) {
        merged[key] ??= [];
    }

    const all = [];
    const walk = (list, parent) => {
        for (const item of list) {
            item.parent = parent;
            all.push(item);
            walk(item.children, item);
        }
    };
    walk(items, undefined);
    // Livery (sim order): texture.<tag> for each tag of the attachment, texture.<texture
    // variant>, texture.<model entry: exterior / interior>, texture; then the attachment's own
    // folders. Livery models: model.<tag> (attachments) or model.<exterior / interior> (the
    // common models), Livery_LOD00.gltf or the first LOD of livery.xml, merged like MergeModels.
    // A variation of a non-modular SimObject has the same role: its texture.<texture> folder
    // replaces textures that the glTF's URIs find elsewhere (the base livery).
    const liveryFolders = livery === undefined ? [] : [livery.folder];
    const overridingTextureFolders = (item) => {
        if (livery === undefined) {
            return preset.variationTextureFolders ?? [];
        }
        const names = [
            ...(item.tags ?? []).map((tag) => `texture.${tag}`),
            item.texture ? `texture.${item.texture}` : undefined,
            item.model ? `texture.${item.model}` : undefined,
            "texture"
        ];
        return liveryFolders.flatMap((folder) =>
            names.filter((name) => name !== undefined).map((name) => `${folder}/${name}`)
        );
    };
    for (const item of all) {
        item.liveryGltfs = [];
        if (livery === undefined || item.leftOut) {
            continue;
        }
        const tags = item.kind === "model" ? [item.model] : item.kind === "attachment" ? item.tags ?? [] : [];
        for (const tag of tags) {
            const folder = liveryFolders.map((root) => `${root}/model.${tag}`).find((root) => files.hasFolder(root));
            if (folder === undefined) {
                continue;
            }
            try {
                if (files.has(`${folder}/livery.xml`)) {
                    const model = await readModelXml(files, `${folder}/livery.xml`);
                    item.liveryGltfs.push(...(lower === undefined ? model.gltfs : lodGltfs(files, model, lower.lod)));
                } else if (lower !== undefined) {
                    const names = [`${folder}/Livery_LOD0${lower.lod}.gltf`, `${folder}/Livery_LOD${lower.lod}.gltf`];
                    item.liveryGltfs.push(...names.filter((path) => files.has(path)).slice(0, 1).map((path) => files.resolve(path)));
                } else {
                    const lod = [`${folder}/Livery_LOD00.gltf`, `${folder}/Livery_LOD0.gltf`]
                        .map((path) => availableLod(files, path))
                        .find((path) => files.has(path));
                    if (lod !== undefined) {
                        item.liveryGltfs.push(files.resolve(lod));
                    }
                }
            } catch (error) {
                item.problems.push(`livery model.${tag}: ${error.message}`);
            }
        }
    }
    const total = all.reduce((sum, item) => sum + item.gltfs.length + item.liveryGltfs.length, 0);
    let done = 0;

    // Texture lookup of a model: its own texture folder (model/../texture, or texture.<name>
    // first when the attachment selects a variant), then the texture folders of the attachment
    // and of the attachments it hangs below, each with its texture.cfg fallbacks. (A32X parts
    // without a texture.cfg rely on their parent Function attachment's fallbacks.)
    const textureFoldersOf = (item) => {
        const folders = [];
        const add = (folder) => {
            if (!folders.includes(folder)) {
                folders.push(folder);
            }
        };
        for (const folder of overridingTextureFolders(item)) {
            if (files.hasFolder(folder)) {
                add(files.url(folder) + "/");
            }
        }
        if (item.texture) {
            add(`../texture.${item.texture}/`);
        }
        add("../texture/");
        for (let owner = item; owner !== undefined; owner = owner.parent) {
            for (const root of [owner.root, owner.inherits]) {
                if (!root) {
                    continue;
                }
                for (const name of [owner.texture ? `texture.${owner.texture}` : undefined, "texture"]) {
                    if (name !== undefined && files.hasFolder(`${root}/${name}`)) {
                        add(files.url(`${root}/${name}`) + "/");
                    }
                }
            }
        }
        for (const folder of preset.textureFolders ?? []) {
            if (files.hasFolder(folder)) {
                add(files.url(folder) + "/");
            }
        }
        return folders.length === 1 ? undefined : folders;
    };

    // The same lookup on the package's file list, so that images point at the file the sim
    // would use and images resolving to the same file are loaded once.
    const fallbackCache = new Map(); // folder -> Promise<folders listed in its texture.cfg>
    const fallbacksOf = (folder) => {
        const key = folder.toLowerCase();
        if (!fallbackCache.has(key)) {
            fallbackCache.set(
                key,
                readCfg(files, folder + "/texture.cfg")
                    .catch(() => undefined)
                    .then((cfg) =>
                        [...(cfg?.get("fltsim") ?? new Map()).entries()]
                            .map(([name, value]) => [/^fallback\.(\d+)$/.exec(name), value])
                            .filter(([match]) => match !== null)
                            .sort(([a], [b]) => Number(a[1]) - Number(b[1]))
                            .map(([, value]) => joinPath(folder, value))
                            .filter((path) => files.hasFolder(path))
                    )
            );
        }
        return fallbackCache.get(key);
    };
    const searchFoldersOf = async (item, gltfPath, overridingOnly = false) => {
        const modelFolder = folderOf(gltfPath);
        const candidates = [...overridingTextureFolders(item)];
        if (overridingOnly) {
            // just the livery's or variation's folders (see resolveImages)
        } else if (item.texture) {
            candidates.push(joinPath(modelFolder, `../texture.${item.texture}`));
        }
        if (!overridingOnly) {
            candidates.push(joinPath(modelFolder, "../texture"));
        }
        for (let owner = overridingOnly ? undefined : item; owner !== undefined; owner = owner.parent) {
            // the attachment, then the one it inherits from ([inherit] base)
            for (const root of [owner.root, owner.inherits]) {
                if (root) {
                    if (owner.texture) {
                        candidates.push(`${root}/texture.${owner.texture}`);
                    }
                    candidates.push(`${root}/texture`);
                }
            }
        }
        if (!overridingOnly) {
            candidates.push(...(preset.textureFolders ?? []));
        }
        const folders = [];
        const add = (folder) => {
            if (!folders.some((other) => other.toLowerCase() === folder.toLowerCase())) {
                folders.push(folder);
            }
        };
        for (const folder of candidates.map(normalizePath)) {
            if (files.hasFolder(folder)) {
                add(folder);
                (await fallbacksOf(folder)).forEach(add);
            }
        }
        return folders;
    };
    const findByName = (folders, name) => {
        for (const folder of folders) {
            const found = files.resolve(`${folder}/${name}`);
            if (found !== undefined) {
                return found;
            }
        }
        return undefined;
    };
    // A livery that isn't built yet has X.png where compiled models ask for X.PNG.KTX2
    const findInLivery = (folders, name) => {
        for (const folder of folders) {
            const found = findByName([folder], name) ?? findByName([folder], name.replace(CompiledTexture, ""));
            if (found !== undefined) {
                return found;
            }
        }
        return undefined;
    };
    const resolveImages = async (json, item, gltfPath) => {
        let folders = undefined;
        const overriding = await searchFoldersOf(item, gltfPath, true);
        return await Promise.all(
            (json.images ?? []).map(async (image) => {
                if (typeof image.uri !== "string" || image.uri.startsWith("data:")) {
                    return undefined;
                }
                let uri = image.uri;
                try {
                    uri = decodeURIComponent(uri);
                } catch {
                    // keep it as is
                }
                uri = uri.replace(/\\/g, "/");
                // a livery's or variation's folders override everything (the sim only uses the file
                // name), then the URI itself (unless absolute, e.g. an exporter's C:\... path),
                // then by name; the last two the other way round with foldersFirst
                const name = baseName(uri);
                const byUri = () =>
                    /^[a-z]+:/i.test(uri) ? undefined : files.resolve(joinPath(folderOf(gltfPath), uri));
                const byName = async () => findByName((folders ??= await searchFoldersOf(item, gltfPath)), name);
                const found =
                    findInLivery(overriding, name) ??
                    (foldersFirst ? ((await byName()) ?? byUri()) : (byUri() ?? (await byName())));
                return found === undefined
                    ? undefined
                    : {
                        key: found.toLowerCase(),
                        sourcePath: files.url(found),
                        uri: encodeURIComponent(baseName(found)),
                        isUncompiled: CompiledTexture.test(name) && !CompiledTexture.test(found)
                    };
            })
        );
    };
    const shared = {};

    // One root node per model (exterior, interior)
    const modelRoots = new Map();
    const modelRoot = (model) => {
        if (!modelRoots.has(model)) {
            merged.nodes.push({ name: model.charAt(0).toUpperCase() + model.substring(1), children: [] });
            merged.nodes[0].children.push(merged.nodes.length - 1);
            modelRoots.set(model, merged.nodes.length - 1);
        }
        return modelRoots.get(model);
    };
    for (const item of items.filter((item) => item.kind === "model")) {
        modelRoot(item.model);
    }

    // Pass 1: every item's glTFs below its own wrapper node
    const owner = []; // merged node index -> item that added it
    const sourceTextures = {}; // glTF path -> merged texture index per texture of the file
    const submodelParts = []; // { item, target, nodes, file }: scenes of submodels, see appendGltf
    // A merge_model has the destination of the attachment or model it merges into.
    const destinations = new Map();
    const destinationOf = (item) => {
        const key = mergeHost(item);
        if (!destinations.has(key)) {
            destinations.set(key, createDestination());
        }
        return destinations.get(key);
    };
    const addGltf = async (item, gltfPath) => {
        progress?.(done++, total);
        const problem = await checkGltf(files, gltfPath);
        if (problem !== undefined) {
            item.problems.push(problem);
            return;
        }
        let json;
        try {
            json = JSON.parse(await files.text(gltfPath));
        } catch (error) {
            item.problems.push(`${baseName(gltfPath)}: ${error.message}`);
            return;
        }
        const ownFiles = (json.buffers ?? []).filter(
            (buffer) => buffer.uri !== undefined && !buffer.uri.startsWith("data:")
        );
        const pathOfBuffer = (buffer) => joinPath(folderOf(gltfPath), decodeURIComponent(buffer.uri));
        const missing = ownFiles.filter((buffer) => !files.has(pathOfBuffer(buffer)));
        if (missing.length > 0) {
            item.problems.push(`${baseName(gltfPath)}: buffer ${missing[0].uri} not found`);
            return;
        }
        for (const buffer of ownFiles) {
            if (files.isCompressed(pathOfBuffer(buffer))) {
                buffer.uri += ".fsc"; // uncompressed by the renderer
            }
        }
        const first = merged.nodes.length;
        const resolvedImages = await resolveImages(json, item, gltfPath);
        // the entry each material comes from (Materials tab groups by it) and its place in
        // the source file (material editor: saving)
        (json.materials ?? []).forEach((material, index) => {
            material.extras = { ...material.extras, msfsPackageItem: item.id, msfsSource: { path: gltfPath, index } };
        });
        // the same for the nodes (Decal Livery tab: finds the original of an exported part)
        (json.nodes ?? []).forEach((node, index) => {
            node.extras = { ...node.extras, msfsSource: { path: gltfPath, index, item: item.id } };
        });
        // the entry each animation comes from: behaviors drive the animations of their own model
        for (const animation of json.animations ?? []) {
            animation.extras = { ...animation.extras, msfsPackageItem: item.id };
        }
        const mergeProblems = [];
        const roots = appendGltf(merged, json, {
            sourcePath: files.url(gltfPath),
            textureFolders: textureFoldersOf(item),
            resolvedImages,
            shared,
            destination: destinationOf(item),
            problems: mergeProblems
        });
        item.problems.push(...mergeProblems.map((problem) => `${baseName(gltfPath)}: ${problem}`));
        for (let node = first; node < merged.nodes.length; node++) {
            owner[node] = item;
        }
        sourceTextures[gltfPath] = roots.textureMap;
        for (const { target, nodes } of roots.targeted) {
            submodelParts.push({ item, target, nodes, file: baseName(gltfPath) });
        }
        // one node per file when an item has several (template + merged models)
        const wrapper = merged.nodes[item.wrapperNode];
        if (roots.length > 0 && item.gltfs.length + item.liveryGltfs.length > 1) {
            merged.nodes.push({ name: baseName(gltfPath), children: roots });
            owner[merged.nodes.length - 1] = item;
            wrapper.children.push(merged.nodes.length - 1);
        } else {
            wrapper.children.push(...roots);
        }
    };
    for (const item of all) {
        // A model's own node is the root of everything in that model, so hiding it hides all
        // attachments of the model too.
        const isModel = item.kind === "model";
        const wrapper = isModel
            ? merged.nodes[modelRoot(item.model)]
            : { name: item.kind === "attachment" ? `[${item.name}]` : item.name, children: [] };
        wrapper.extras = { msfsPackageItem: item.id };
        wrapper.extensions = { KHR_node_visibility: { visible: true } };
        if (item.kind === "attachment") {
            if (item.offset.some((value) => value !== 0) || item.pbh.some((value) => value !== 0)) {
                item.problems.push("attach_offset/attach_pbh applied, axis convention not verified against the sim");
            }
            if (item.offset.some((value) => value !== 0)) {
                wrapper.translation = item.offset;
            } else if (item.placement !== undefined) {
                wrapper.translation = item.placement; // see addUnmentionedModels
            }
            if (item.pbh.some((value) => value !== 0)) {
                wrapper.rotation = pbhToQuaternion(item.pbh);
            }
            if (item.scale !== 1) {
                wrapper.scale = [item.scale, item.scale, item.scale];
            }
        }
        if (isModel) {
            item.wrapperNode = modelRoot(item.model);
        } else {
            merged.nodes.push(wrapper);
            item.wrapperNode = merged.nodes.length - 1;
        }
        owner[item.wrapperNode] = item;

        for (const gltfPath of item.gltfs) {
            await addGltf(item, gltfPath);
        }
    }
    // the sim merges a livery's models after the model's own
    for (const item of all) {
        for (const gltfPath of item.liveryGltfs) {
            await addGltf(item, gltfPath);
        }
    }
    progress?.(total, total);

    // A lower LOD can lack nodes that parts hang on, so it takes their places from LOD 0
    if (lower !== undefined) {
        for (const item of all) {
            const wrapper = merged.nodes[item.wrapperNode];
            const { matrix, visible } = lower.placements.get(item.id);
            ["translation", "rotation", "scale"].forEach((key) => delete wrapper[key]);
            wrapper.matrix = matrix;
            wrapper.extensions.KHR_node_visibility.visible = visible;
        }
    }

    // Pass 2: parent the wrappers. Attach nodes are looked up by name in the target model, in
    // order of appearance (base model, merged models, then the attachments in config order).
    const parents = new Map();
    merged.nodes.forEach((node, index) => node.children?.forEach((child) => parents.set(child, index)));
    // the nodes an item adds belong to the model it attaches or merges into
    const modelOf = (item) => item.model;
    const isInside = (node, wrapper) => {
        for (let current = node; current !== undefined; current = parents.get(current)) {
            if (current === wrapper) {
                return true;
            }
        }
        return false;
    };
    const setParent = (child, parent) => {
        (merged.nodes[parent].children ??= []).push(child);
        parents.set(child, parent);
    };
    for (const item of all) {
        if (lower !== undefined) {
            if (item.kind !== "model") {
                setParent(item.wrapperNode, 0);
            }
        } else if (item.kind === "merge" || (item.kind === "attachment" && item.node === undefined)) {
            const isInParent = item.nodeInParent || (item.kind === "merge" && item.parent?.kind === "attachment");
            const host = isInParent ? item.parent.wrapperNode : undefined;
            setParent(item.wrapperNode, host ?? modelRoot(item.model));
        }
    }
    // Submodel scenes: below the node with the scene's unique ID (or else that name), looked up in
    // what the item merges into first, then in its whole model.
    const hasId = (index, wanted) => uniqueId(merged.nodes[index])?.toLowerCase() === wanted;
    const hasName = (index, wanted) => merged.nodes[index].name?.toLowerCase() === wanted;
    for (const { item, target, nodes, file } of submodelParts) {
        const wanted = target.toLowerCase();
        const own = new Set(nodes);
        const isMergedWith = (other) => destinationOf(other) === destinationOf(item);
        const isSameModel = (other) => modelOf(other) === item.model;
        const find = (isEligible, matches) => {
            const found = merged.nodes.findIndex(
                (_, index) =>
                    owner[index] !== undefined &&
                    isEligible(owner[index]) &&
                    !own.has(index) &&
                    matches(index, wanted) &&
                    !nodes.some((node) => isInside(index, node))
            );
            return found >= 0 ? found : undefined;
        };
        let parent =
            find(isMergedWith, hasId) ??
            find(isMergedWith, hasName) ??
            find(isSameModel, hasId) ??
            find(isSameModel, hasName);
        if (parent === undefined) {
            item.problems.push(`${file}: node "${target}" for its submodel parts not found`);
            parent = item.wrapperNode;
        }
        nodes.forEach((node) => setParent(node, parent));
    }
    // Whether models are missing that could have the node, e.g. a Fenix A320 without its common package
    const lacksModels = (model) =>
        files.archived.size === 0 &&
        all.some(
            (item) =>
                item.model === model && !item.external && /\.(xml|gltf)$/i.test(item.path ?? "") && !files.has(item.path)
        );
    const incompleteModels = new Set([...new Set(all.map((item) => item.model))].filter(lacksModels));
    for (const item of all) {
        if (item.kind !== "attachment" || item.node === undefined || lower !== undefined) {
            continue;
        }
        const wanted = item.node.toLowerCase();
        let target = undefined;
        for (let index = 0; index < merged.nodes.length && target === undefined; index++) {
            const nodeOwner = owner[index];
            if (
                merged.nodes[index].name?.toLowerCase() === wanted &&
                nodeOwner !== undefined &&
                (item.nodeInParent ? nodeOwner === item.parent : modelOf(nodeOwner) === item.model) &&
                index !== item.wrapperNode &&
                !isInside(index, item.wrapperNode)
            ) {
                target = index;
            }
        }
        if (target === undefined) {
            if (!item.external) {
                // Without its node there is no place for it: hidden, but still in the list
                item.hidden = !incompleteModels.has(item.model);
                merged.nodes[item.wrapperNode].extensions.KHR_node_visibility.visible = !item.hidden;
                item.problems.push(
                    `${item.hidden ? "hidden: " : ""}attach node "${item.node}" not found in ${item.nodeInParent ? item.parent.name : `the ${item.model} model`}`
                );
            }
            target = item.nodeInParent ? item.parent.wrapperNode : modelRoot(item.model);
        }
        setParent(item.wrapperNode, target);
    }

    // Livery editable colours: the base colour of the listed materials ("tag:name" in the
    // attachments with that tag, "name@alias" in the attachment with that alias, "name" in the
    // common models). Multiplied into the base colour factor (linear), so a texture still shades.
    if (livery?.editableColors?.length > 0) {
        const itemsById = new Map(all.map((item) => [item.id, item]));
        const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
        const matches = (target, item) => {
            if (target.alias !== undefined) {
                return item.kind === "attachment" && item.name.toLowerCase() === target.alias.toLowerCase();
            }
            if (target.tag !== undefined) {
                return (item.tags ?? []).some((tag) => tag.toLowerCase() === target.tag.toLowerCase());
            }
            return item.kind === "model" || item.kind === "merge";
        };
        for (const material of merged.materials) {
            const item = itemsById.get(material.extras?.msfsPackageItem);
            const name = material.name?.toLowerCase();
            if (item === undefined || name === undefined) {
                continue;
            }
            const entry = livery.editableColors.find((colour) =>
                colour.materials.some((target) => target.name.toLowerCase() === name && matches(target, item))
            );
            if (entry === undefined) {
                continue;
            }
            const pbr = (material.pbrMetallicRoughness ??= {});
            const factor = pbr.baseColorFactor ?? [1, 1, 1, 1];
            pbr.baseColorFactor = [0, 1, 2].map((c) => factor[c] * srgbToLinear(entry.color[c] / 255)).concat(factor[3] ?? 1);
            material.extras.msfsEditableColor = entry.index;
        }
    }

    for (const key of [...TopLevelArrays, "extensionsRequired"]) {
        if (merged[key].length === 0) {
            delete merged[key];
        }
    }
    for (const [name, array] of [["KHR_lights_punctual", "lights"], ["KHR_materials_variants", "variants"]]) {
        if (merged.extensions[name][array].length === 0) {
            delete merged.extensions[name];
        } else if (!merged.extensionsUsed.includes(name)) {
            merged.extensionsUsed.push(name);
        }
    }
    // not glTF: for the material editor (texture indices of the source files), see main.js
    merged.extras = { ...merged.extras, msfsSourceTextures: sourceTextures };
    return merged;
}

/** What an entry's glTFs are merged into: the attachment, or the common model (exterior, interior). */
function mergeHost(item) {
    const host = item.kind === "merge" ? item.parent : item;
    return host?.kind === "attachment" ? host.id : `model ${item.model}`;
}

/**
 * Like assemblePreset, for a lower LOD of the loaded preset.
 * @param {object[]} items as assemblePreset left them for LOD 0; not changed
 * @param {object} options
 * @param {number} options.lod position in the model XMLs' <LODS>
 * @param {Set<string>} options.wanted IDs of the entries that are needed
 * @param {Map<string, {matrix: number[], visible: boolean}>} options.placements entry ID -> where
 *   its node is in the scene and whether it is shown
 * @returns {Promise<object>} with extras.wrapperNodes: entry ID -> index of its node
 */
async function assembleLod(preset, items, livery, foldersFirst, { lod, wanted, placements }) {
    const own = structuredClone(items);
    const entries = flattenTree(own).map(({ item }) => item);
    const hosts = new Set(entries.filter(({ id }) => wanted.has(id)).map(mergeHost));
    for (const item of entries) {
        item.leftOut = !hosts.has(mergeHost(item));
        item.gltfs = item.leftOut ? [] : lodGltfs(preset.files, item, lod);
    }
    const json = await assemblePreset(preset, own, undefined, livery, foldersFirst, { lod, placements });
    json.extras.wrapperNodes = Object.fromEntries(entries.map(({ id, wrapperNode }) => [id, wrapperNode]));
    return json;
}

/** Why an assembled preset has no geometry at all, for the user. */
function noModelsReason({ files, title }, items) {
    const all = flattenTree(items).map(({ item }) => item);
    if (items.length === 0) {
        return `${title} has no model: its model.cfg is missing or names none.`;
    }
    const elsewhere = all.filter((item) => item.external && item.nodeInParent).length;
    if (elsewhere > 0) {
        return `${title} has no geometry in this package: ${elsewhere} of its attached models are in another package.`;
    }
    if (all.some((item) => item.gltfs.length > 0 && item.problems.length === 0)) {
        return `The models of ${title} contain no geometry (e.g. only lights).`;
    }
    // e.g. an SDK project's PackageSources: configs only, the models are elsewhere
    return files.list().some((path) => /\.gltf$/i.test(path))
        ? "None of this preset's models were found (hover the ⚠ entries for details)."
        : `${files.label} has the configuration but no models (.gltf / .xml). ` +
              "Open the built package instead (Packages\\<package name>, the folder with layout.json).";
}

async function checkGltf(files, path) {
    if (!files.has(path)) {
        return `${baseName(path)} not found`;
    }
    if (/\.glb$/i.test(path)) {
        return `${baseName(path)}: .glb files are not supported in packages`;
    }
    return undefined;
}

/** Flattens the tree into rows for the Models tab. */
function flattenTree(items, depth = 0, rows = []) {
    for (const item of items) {
        rows.push({ item, depth });
        flattenTree(item.children, depth + 1, rows);
    }
    return rows;
}

export {
    SourceTexture,
    PackageFiles,
    addLiveries,
    assembleLod,
    assemblePreset,
    buildPresetTree,
    findLiveries,
    findPresets,
    flattenTree,
    listServedFolder,
    localFiles,
    lodGltfs,
    mergeHost,
    noModelsReason,
    normalizePath,
    parseCfg,
    releaseVirtualFiles,
    scanDirectory
};
