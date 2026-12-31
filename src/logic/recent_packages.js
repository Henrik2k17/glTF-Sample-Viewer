// The MSFS packages opened last (Models tab): URLs, and the handles of picked or dropped folders.

import { dbAccess } from "./handle_store.js";

const ListKey = "recentPackages";
const MaxCount = 5;

/** The list, the last opened one first: { name, detail, url } or { name, detail, handle }. */
const readList = async () => (await dbAccess("readonly", (store) => store.get(ListKey))) ?? [];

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
                const list = (await edit(await readList())).slice(0, MaxCount);
                await dbAccess("readwrite", (store) => store.put(list, ListKey));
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

    add(entry) {
        return this.update(async (list) => [entry, ...(await this.without(list, entry))]);
    }

    remove(entry) {
        return this.update((list) => this.without(list, entry));
    }

    async without(list, entry) {
        const same = await Promise.all(list.map((other) => isSame(other, entry)));
        return list.filter((_, index) => !same[index]);
    }
}

export { RecentPackages };
