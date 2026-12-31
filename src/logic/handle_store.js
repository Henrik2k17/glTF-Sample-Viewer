// Folder handles (File System Access API) that outlast the session, in IndexedDB: localStorage
// can't hold them. The browser asks again for read access each session.

const DbName = "gltf-sample-viewer";
const StoreName = "textureFolders"; // the viewer's one store, named after its first use

function openDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DbName, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(StoreName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

/**
 * @param {"readonly" | "readwrite"} mode
 * @param {(store: IDBObjectStore) => IDBRequest} action
 * @returns {Promise<any>} the request's result
 */
async function dbAccess(mode, action) {
    const db = await openDb();
    try {
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction(StoreName, mode);
            const request = action(transaction.objectStore(StoreName));
            transaction.oncomplete = () => resolve(request?.result);
            transaction.onerror = () => reject(transaction.error);
        });
    } finally {
        db.close();
    }
}

export { dbAccess };
