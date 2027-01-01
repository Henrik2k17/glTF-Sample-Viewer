// The MSFS packages opened last (Models tab): URLs, and the handles of picked or dropped folders.
// Folders chosen in the desktop app have a URL and the path to show.
//
// Chrome and Edge hide .cfg files from folder handles, but not from dropped folders and the classic
// folder dialog. So a copy of those files is kept with a handle, to open the package from it later.

import { dbAccess } from "./handle_store.js";

const ListKey = "recentPackages";
const MaxCount = 5;

/**
 * The list, the last opened one first: { name, detail, url, path } or { name, detail, handle, configsKey }.
 * configsKey: where the copies are stored, undefined without any.
 */
const readList = async () => (await dbAccess("readonly", (store) => store.get(ListKey))) ?? [];

/**
 * Copies a package's .cfg files.
 * @param {Array<[string, File]>} files paths relative to the package folder
 * @returns {Promise<{ files: Array<[string, ArrayBuffer]>, layout: string | undefined }>}
 */
async function copyConfigs(files) {
    const configs = files.filter(([path]) => /\.cfg$/i.test(path));
    const copies = [];
    const batch = 200; // some packages have tens of thousands
    for (let start = 0; start < configs.length; start += batch) {
        const part = configs.slice(start, start + batch);
        copies.push(...(await Promise.all(part.map(async ([path, file]) => [path, await file.arrayBuffer()]))));
    }
    return { files: copies, layout: await layoutStamp(files) };
}

/** Changes when a built package is updated: its layout.json lists all files. */
async function layoutStamp(files) {
    const layout = files.find(([path]) => path.toLowerCase() === "layout.json")?.[1];
    const file = await (layout?.getFile?.() ?? layout);
    return file && `${file.size} ${Math.floor(file.lastModified / 1000)}`;
}

async function isSame(a, b) {
    if (a.handle !== undefined && b.handle !== undefined) {
        return await a.handle.isSameEntry(b.handle);
    }
    return a.url !== undefined && a.url === b.url;
}

class RecentPackages {
    /** @param {(list: object[]) => void} onChange called with the list */
    constructor(onChange) {
        this.onChange = onChange;
        this.queue = Promise.resolve();
    }

    /** Changes the list as it is stored: another tab of the viewer may have changed it. */
    update(edit) {
        this.queue = this.queue.then(async () => {
            try {
                const before = await readList();
                const list = (await edit(before)).slice(0, MaxCount);
                await dbAccess("readwrite", (store) => store.put(list, ListKey));
                const used = new Set(list.map(({ configsKey }) => configsKey));
                for (const { configsKey } of before) {
                    if (configsKey !== undefined && !used.has(configsKey)) {
                        await dbAccess("readwrite", (store) => store.delete(configsKey));
                    }
                }
                this.onChange(list);
            } catch (error) {
                console.warn("The recent packages could not be read or saved", error);
            }
        });
        return this.queue;
    }

    restore() {
        return this.update((list) => list);
    }

    /** @param {object} [configs] result of copyConfigs; without it, a known folder keeps its copies */
    add(entry, configs) {
        return this.update(async (list) => {
            let configsKey = (await this.find(list, entry))?.configsKey;
            if (configs !== undefined && configs.files.length > 0) {
                try {
                    const key = `packageConfigs ${crypto.randomUUID()}`;
                    await dbAccess("readwrite", (store) => store.put(configs, key));
                    configsKey = key;
                } catch (error) {
                    console.warn("The .cfg files could not be saved", error); // e.g. storage full
                }
            }
            return [{ ...entry, configsKey }, ...(await this.without(list, entry))];
        });
    }

    /** The copies kept for a folder, see copyConfigs. */
    async configsOf(handle) {
        await this.queue;
        try {
            const key = (await this.find(await readList(), { handle }))?.configsKey;
            return key && (await dbAccess("readonly", (store) => store.get(key)));
        } catch (error) {
            console.warn("The saved .cfg files could not be read", error);
            return undefined;
        }
    }

    remove(entry) {
        return this.update((list) => this.without(list, entry));
    }

    async find(list, entry) {
        const same = await Promise.all(list.map((other) => isSame(other, entry)));
        return list[same.indexOf(true)];
    }

    async without(list, entry) {
        const same = await Promise.all(list.map((other) => isSame(other, entry)));
        return list.filter((_, index) => !same[index]);
    }
}

export { RecentPackages, copyConfigs, layoutStamp };
