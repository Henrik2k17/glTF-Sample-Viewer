// MSFS 2024 modular SimObject packages: a preset (presets/<author>/<name>/config/attached_objects.cfg)
// lists sim_attachments (an attachment folder with a model XML, attached to a node of the
// exterior or interior model) and merge_models (glTFs merged into a model, e.g. the attach point
// nodes). Attachments list further attachments in their own config/attached_objects.cfg, and
// attachment.cfg can [inherit] those of another attachment. The base exterior/interior models
// come from common/model/model.cfg.
//
// The viewer loads LOD 0 of every model and merges all glTFs into one, so that the Inspector,
// Materials and Animations tabs work on the whole SimObject. Every attachment gets a wrapper node
// (KHR_node_visibility, to toggle it) under its attach_to_node.

const VirtualPrefix = "/__msfs_package__/";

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

/** The files of one package, looked up case-insensitively like the sim does. */
class PackageFiles {
    /**
     * @param {string[]} paths all file paths relative to the package root
     * @param {(path: string) => string} urlFor absolute URL of a file
     * @param {string} label shown in the UI
     */
    constructor(paths, urlFor, label) {
        this.paths = new Map(paths.map((path) => [normalizePath(path).toLowerCase(), normalizePath(path)]));
        this.urlFor = urlFor;
        this.label = label;
        this.mounts = new Map(); // lower case folder -> base URL, see mount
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
        }
        const files = entries.map(([path, file]) => [`${root}/${normalizePath(path)}`, file]);
        files.forEach(([path]) => this.paths.set(path.toLowerCase(), path));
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

    url(path) {
        const stored = this.resolve(path) ?? normalizePath(path);
        const mount = this.mountOf(stored);
        return mount === undefined ? this.urlFor(stored) : mount + encodePath(stored);
    }

    async text(path) {
        const response = await fetch(this.url(path));
        if (!response.ok) {
            throw new Error(`${path}: ${response.status} ${response.statusText}`);
        }
        return await response.text();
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
        return [new PackageFiles(paths, (path) => new URL(encodePath(path), base).href, label)];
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
        return [...roots.entries()].map(([root, files]) => {
            const base = virtualUrl(registerVirtualFiles(files));
            return new PackageFiles(
                files.map(([path]) => path),
                (path) => base + encodePath(path),
                (label + "/" + root).replace(/\/$/, "")
            );
        });
    }
}

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");

/**
 * SimObject folders (those with presets/.../config/attached_objects.cfg) among files picked
 * below a package root, with the package path they have: SimObjects/<category>/<name>/, read
 * from the preset's attachment paths (e.g. attachment_root = "SimObjects/Airplanes/DA62_SDK/...").
 * @returns {Promise<Array<[string, string]>>} [folder in the picked files, package path]
 */
async function findSimObjectFolders(entries, label) {
    const found = new Map();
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

// Virtual files: fetch() of <origin>/__msfs_package__/<id>/<path> is answered from local files,
// so the renderer can resolve relative URIs (buffers, textures, texture.cfg fallbacks) as usual.
const virtualFiles = new Map(); // id -> Map(lower case path -> File)
let nextVirtualId = 1;
const virtualUrl = (id) => `${location.origin}${VirtualPrefix}${id}/`;

function registerVirtualFiles(files) {
    installFetchShim();
    const id = String(nextVirtualId++);
    virtualFiles.set(id, new Map(files.map(([path, file]) => [path.toLowerCase(), file])));
    return id;
}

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
const ProbedCfgNames = ["attached_objects.cfg", "aircraft.cfg", "model.cfg", "attachment.cfg", "texture.cfg"];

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

/** All presets of all SimObjects in the packages. */
async function findPresets(packages) {
    const presets = [];
    for (const files of packages) {
        for (const path of files.list()) {
            const match = /^(simobjects\/[^/]+\/[^/]+)\/presets\/(.+)\/config\/attached_objects\.cfg$/i.exec(path);
            if (match === null) {
                continue;
            }
            const simObject = path.substring(0, match[1].length);
            const presetFolder = path.substring(0, path.length - "config/attached_objects.cfg".length);
            let title = baseName(match[2]);
            try {
                const aircraft = await readCfg(files, presetFolder + "config/aircraft.cfg");
                const fltsim = aircraft?.get("fltsim.0");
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
                name: baseName(match[2]),
                title,
                group: `${files.label} › ${baseName(simObject)}`
            });
        }
    }
    return presets.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

const elementsByName = (parent, name) =>
    [...parent.children].filter((element) => element.localName.toLowerCase() === name);

/**
 * The glTFs of LOD 0 of a model XML (<LODS Template="..."> plus the LOD's ModelFile and
 * MergeModel entries). Paths relative to the package root.
 */
async function readModelXml(files, xmlPath, depth = 0) {
    if (!files.has(xmlPath)) {
        throw new Error(`model file ${xmlPath} not found`);
    }
    const doc = new DOMParser().parseFromString(await files.text(xmlPath), "text/xml");
    if (doc.querySelector("parsererror") !== null) {
        throw new Error(`${xmlPath} is not valid XML`);
    }
    const folder = folderOf(xmlPath);
    const lods = elementsByName(doc.documentElement, "lods")[0];
    if (lods === undefined) {
        return [];
    }
    const gltfs = [];
    const template = lods.getAttribute("Template") ?? lods.getAttribute("template");
    if (template && depth < 8) {
        gltfs.push(...(await readModelXml(files, joinPath(folder, template), depth + 1)));
    }
    const lodElements = elementsByName(lods, "lod");
    const first =
        lodElements.find((lod) => (lod.getAttribute("Index") ?? lod.getAttribute("index")) === "0") ??
        lodElements[0];
    if (first !== undefined) {
        const modelFile = first.getAttribute("ModelFile") ?? first.getAttribute("modelfile");
        if (modelFile) {
            gltfs.push(joinPath(folder, modelFile));
        }
        for (const merge of elementsByName(first, "mergemodel")) {
            gltfs.push(joinPath(folder, merge.textContent.trim()));
        }
    }
    return gltfs;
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

    // Base models (common/model/model.cfg [models] exterior = exterior.xml)
    const modelFolder = preset.simObject + "/common/model/";
    const modelCfg = await readCfg(files, modelFolder + "model.cfg").catch(() => undefined);
    const modelEntries = [...(modelCfg?.get("models") ?? new Map()).entries()];
    for (const [model, xml] of modelEntries) {
        const item = {
            id: `i${nextId++}`,
            kind: "model",
            name: model.charAt(0).toUpperCase() + model.substring(1),
            model,
            gltfs: [],
            children: [],
            problems: [],
            path: modelFolder + xml
        };
        try {
            item.gltfs = await readModelXml(files, modelFolder + xml);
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
                const file = normalizePath(merge.get("merge_file") ?? "");
                children.push({
                    id: `i${nextId++}`,
                    kind: "merge",
                    name: baseName(file).replace(/\.gltf$/i, ""),
                    model: host?.model ?? (merge.get("merge_to_model") ?? "exterior").toLowerCase(),
                    gltfs: file ? [file] : [],
                    children: [],
                    problems: [],
                    path: file,
                    source: cfgPath
                });
            }
            for (const attachment of numberedSections(cfg, "sim_attachment")) {
                children.push(await readAttachment(attachment, cfgPath, stack));
            }
        }
        return children;
    };

    const readAttachment = async (values, cfgPath, stack) => {
        const root = normalizePath(values.get("attachment_root") ?? "");
        const item = {
            id: `i${nextId++}`,
            kind: "attachment",
            name:
                values.get("alias") ||
                baseName(root) ||
                baseName(normalizePath(values.get("attachment") ?? "")).replace(/\.xml$/i, "") ||
                "attachment",
            model: (values.get("attach_to_model") ?? "exterior").toLowerCase(),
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
        } else if (values.get("attachment")) {
            xml = normalizePath(values.get("attachment"));
        }
        // Shared sim content (SimAttachments/...) ships with the sim, not with the package
        item.external = xml !== undefined && !files.has(xml) && /^simattachments\//i.test(xml);
        item.path = xml ?? root;
        if (xml !== undefined) {
            if (item.external) {
                item.note = "Sim content (SimAttachments), not part of this package";
            } else {
                try {
                    item.gltfs = await readModelXml(files, xml);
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
            item.children = await readAttachedObjects(cfgPaths, [...stack, root.toLowerCase()], item);
        }
        return item;
    };

    items.push(...(await readAttachedObjects([preset.folder + "config/attached_objects.cfg"], [])));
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
 * @returns {{added: string[], unbuilt: string[], otherAircraft: string[]}} added: ids as in
 *   findLiveries; unbuilt: names of those whose textures aren't compiled; otherAircraft: names of
 *   the SimObjects of liveries left out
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
    const added = new Map();
    for (const livery of folders.values()) {
        const key = livery.id.toLowerCase();
        if (!added.has(key) || isBuilt(livery)) {
            added.set(key, livery);
        }
    }
    added.forEach(({ id, content }) => files.mount(id, content));
    options.forEach((content, folder) => files.mount(folder, content));
    const isUnbuilt = (livery) =>
        !isBuilt(livery) && livery.content.some(([path]) => /^texture[^/]*\/.+\.(png|tiff?|tga|psd)$/i.test(path));
    return {
        added: [...added.values()].map(({ id }) => id),
        unbuilt: [...added.values()].filter(isUnbuilt).map(({ name }) => name),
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
 *   isShared(index); finish(): moves children and objects of shared nodes to the model's nodes,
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
    return { map, added, isShared, finish };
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
            return shareEntry(merged, shared, "images", `${resolved.key}|${image.mimeType ?? ""}`, image);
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
    for (const skin of json.skins ?? []) {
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
 * @returns {Promise<object>} the merged glTF JSON
 */
async function assemblePreset(preset, items, progress, livery = undefined) {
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
    const liveryTextureFolders = (item) => {
        if (livery === undefined) {
            return [];
        }
        const names = [
            ...(item.tags ?? []).map((tag) => `texture.${tag}`),
            item.texture ? `texture.${item.texture}` : undefined,
            item.model ? `texture.${item.model}` : undefined,
            "texture"
        ];
        return names.filter((name) => name !== undefined).map((name) => `${livery.folder}/${name}`);
    };
    for (const item of all) {
        item.liveryGltfs = [];
        if (livery === undefined) {
            continue;
        }
        const tags = item.kind === "model" ? [item.model] : item.kind === "attachment" ? item.tags ?? [] : [];
        for (const tag of tags) {
            const folder = `${livery.folder}/model.${tag}`;
            if (!files.hasFolder(folder)) {
                continue;
            }
            try {
                if (files.has(`${folder}/livery.xml`)) {
                    item.liveryGltfs.push(...(await readModelXml(files, `${folder}/livery.xml`)));
                } else {
                    const lod0 = [`${folder}/Livery_LOD00.gltf`, `${folder}/Livery_LOD0.gltf`].find((path) => files.has(path));
                    if (lod0 !== undefined) {
                        item.liveryGltfs.push(files.resolve(lod0));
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
        for (const folder of liveryTextureFolders(item)) {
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
    const searchFoldersOf = async (item, gltfPath, liveryOnly = false) => {
        const modelFolder = folderOf(gltfPath);
        const candidates = [...liveryTextureFolders(item)];
        if (liveryOnly) {
            // just the livery's folders (see resolveImages)
        } else if (item.texture) {
            candidates.push(joinPath(modelFolder, `../texture.${item.texture}`));
        }
        if (!liveryOnly) {
            candidates.push(joinPath(modelFolder, "../texture"));
        }
        for (let owner = liveryOnly ? undefined : item; owner !== undefined; owner = owner.parent) {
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
    const resolveImages = async (json, item, gltfPath) => {
        let folders = undefined;
        let liveryFolders = undefined;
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
                // a livery's folders override everything (the sim only uses the file name), then
                // the URI itself (unless absolute, e.g. an exporter's C:\... path), then by name
                const name = baseName(uri);
                let found = undefined;
                if (livery !== undefined) {
                    liveryFolders ??= await searchFoldersOf(item, gltfPath, true);
                    found = findByName(liveryFolders, name);
                }
                if (found === undefined && !/^[a-z]+:/i.test(uri)) {
                    found = files.resolve(joinPath(folderOf(gltfPath), uri));
                }
                if (found === undefined) {
                    folders ??= await searchFoldersOf(item, gltfPath);
                    found = findByName(folders, name);
                }
                return found === undefined
                    ? undefined
                    : { key: found.toLowerCase(), sourcePath: files.url(found), uri: encodeURIComponent(baseName(found)) };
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
        const host = item.kind === "merge" ? item.parent : item;
        const key = host?.kind === "attachment" ? host.id : `model ${item.model}`;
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
        const missing = (json.buffers ?? []).filter(
            (buffer) => buffer.uri !== undefined && !buffer.uri.startsWith("data:") &&
                !files.has(joinPath(folderOf(gltfPath), decodeURIComponent(buffer.uri)))
        );
        if (missing.length > 0) {
            item.problems.push(`${baseName(gltfPath)}: buffer ${missing[0].uri} not found`);
            return;
        }
        const first = merged.nodes.length;
        const resolvedImages = await resolveImages(json, item, gltfPath);
        // the entry each material comes from (Materials tab groups by it) and its place in
        // the source file (material editor: saving)
        (json.materials ?? []).forEach((material, index) => {
            material.extras = { ...material.extras, msfsPackageItem: item.id, msfsSource: { path: gltfPath, index } };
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
        if (item.kind === "merge" || (item.kind === "attachment" && item.node === undefined)) {
            const host = item.kind === "merge" && item.parent?.kind === "attachment" ? item.parent.wrapperNode : undefined;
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
    for (const item of all) {
        if (item.kind !== "attachment" || item.node === undefined) {
            continue;
        }
        const wanted = item.node.toLowerCase();
        let target = undefined;
        for (let index = 0; index < merged.nodes.length && target === undefined; index++) {
            const nodeOwner = owner[index];
            if (
                merged.nodes[index].name?.toLowerCase() === wanted &&
                nodeOwner !== undefined &&
                modelOf(nodeOwner) === item.model &&
                index !== item.wrapperNode &&
                !isInside(index, item.wrapperNode)
            ) {
                target = index;
            }
        }
        if (target === undefined) {
            if (!item.external) {
                item.problems.push(`attach node "${item.node}" not found in the ${item.model} model`);
            }
            target = modelRoot(item.model);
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
    PackageFiles,
    addLiveries,
    assemblePreset,
    buildPresetTree,
    findLiveries,
    findPresets,
    flattenTree,
    normalizePath,
    parseCfg,
    releaseVirtualFiles,
    scanDirectory
};
