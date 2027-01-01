// The Windows app around the viewer (desktop/). Its folder dialog gives the viewer an address to read
// the folder from: unlike the browser's folder handles, with .cfg files and linked folders.

const app = globalThis.chrome?.webview; // only there inside the app

const isDesktopApp = app !== undefined;

/** @returns {Promise<{ url: string, path: string } | undefined>} undefined if it was cancelled */
function chooseFolder() {
    return new Promise((resolve) => {
        app.addEventListener("message", ({ data }) => resolve(data ?? undefined), { once: true });
        app.postMessage("chooseFolder");
    });
}

export { chooseFolder, isDesktopApp };
