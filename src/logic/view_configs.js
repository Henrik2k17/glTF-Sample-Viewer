// Saved configurations (Configs tab): what the user set up in the viewer for a model, kept in the
// browser per model. main.js reads and applies them; this file names things and stores the list.
//
// Materials, animations and parts are saved by name, not by index: a package is merged into one
// glTF while loading, and another livery can shift the indices.

const StorageKey = (modelName) => `viewConfigs:${modelName}`;

/** The names, with "#2", "#3"... added to repeated ones. */
function uniqueKeys(names) {
    const counts = new Map();
    return names.map((name) => {
        const count = (counts.get(name) ?? 0) + 1;
        counts.set(name, count);
        return count === 1 ? name : `${name}#${count}`;
    });
}

/**
 * Keys of the entries of a preset tree: the names from the top down to the entry.
 * @param {object[]} items in tree order, with id, name and parent
 * @returns {Map<string, string>} item id -> key
 */
function itemKeys(items) {
    const pathOf = (item) => (item.parent === undefined ? item.name : `${pathOf(item.parent)}/${item.name}`);
    const keys = uniqueKeys(items.map(pathOf));
    return new Map(items.map((item, index) => [item.id, keys[index]]));
}

/**
 * Keys of a glTF's materials or animations, in their order.
 * @param {object[]} objects
 * @param {Map<string, string>} keysOfItems itemKeys of the package, empty for a single glTF
 */
function objectKeys(objects, keysOfItems) {
    return uniqueKeys(
        objects.map((object) => `${keysOfItems.get(object.extras?.msfsPackageItem) ?? ""}|${object.name ?? ""}`)
    );
}

/** The saved configurations of a model: [{ name, savedAt, config }], by name. */
function readConfigs(modelName) {
    try {
        const configs = JSON.parse(window.localStorage.getItem(StorageKey(modelName)));
        return Array.isArray(configs) ? configs : [];
    } catch {
        return [];
    }
}

/** Throws when the browser doesn't store them, e.g. without space. */
function writeConfigs(modelName, configs) {
    if (configs.length === 0) {
        window.localStorage.removeItem(StorageKey(modelName));
    } else {
        window.localStorage.setItem(StorageKey(modelName), JSON.stringify(configs));
    }
}

/** One line on what a configuration contains besides the camera and the display settings. */
function describeConfig(config) {
    const count = (n, what) => (n > 0 ? `${n} ${what}${n === 1 ? "" : "s"}` : undefined);
    const parts = [
        count(Object.keys(config.frames ?? {}).length, "moved animation"),
        count(config.hiddenParts?.length ?? 0, "hidden part"),
        count(config.hiddenMaterials?.length ?? 0, "hidden material"),
        config.behavior && "behavior variables"
    ].filter((part) => part);
    return parts.length > 0 ? parts.join(", ") : "Camera and display settings";
}

export { describeConfig, itemKeys, objectKeys, readConfigs, uniqueKeys, writeConfigs };
