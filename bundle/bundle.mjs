// Packs the Substance Painter pipeline (viewer, Painter plugin, guide) into one zip that runs on
// any Windows PC without installing anything. Needs the .NET 10 SDK for the desktop app:
//
//     npm run bundle                 builds the renderer and the viewer, then packs
//     npm run bundle -- --no-build   packs the existing dist
//
// Result: release/msfs-painter-pipeline-<date>-<commit>.zip

import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const renderer = path.join(root, "glTF-Sample-Renderer");
const inRoot = (...parts) => path.join(root, ...parts);

function run(command, args, cwd, env = {}) {
    execFileSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

// The viewer bundles the renderer's dist, so the renderer has to be built first.
function build() {
    for (const cwd of [renderer, root]) {
        console.log(`\nBuilding ${path.basename(cwd)}...`);
        run(process.execPath, [path.join(cwd, "node_modules/rollup/dist/bin/rollup"), "-c"], cwd, {
            NODE_OPTIONS: "--max-old-space-size=4096"
        });
    }
}

if (process.platform !== "win32") {
    throw new Error("The bundle is for Windows and is packed with its tar.exe.");
}
if (!process.argv.includes("--no-build")) {
    build();
}
for (const file of ["index.html", "main.js", "GltfSVApp.js", "GltfSVApp.css", "validator.worker.js", "libs"]) {
    if (!fs.existsSync(inRoot("dist", file))) {
        throw new Error(`dist/${file} is missing, run without --no-build.`);
    }
}

const isModified = [renderer, root].some((cwd) => git(cwd, "status", "--porcelain", "--untracked-files=no") !== "");
const commit = git(root, "rev-parse", "--short", "HEAD") + (isModified ? "-modified" : "");
const now = new Date();
const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
const name = `msfs-painter-pipeline-${date}-${commit}`;

const release = inRoot("release");
const folder = path.join(release, name);
const zip = `${folder}.zip`;
fs.rmSync(folder, { recursive: true, force: true });
fs.rmSync(zip, { force: true });
fs.mkdirSync(folder, { recursive: true });

// The desktop app and the viewer folder with dist, see desktop/MsfsViewer.csproj
run("dotnet", ["publish", inRoot("desktop"), "-c", "Release", "-o", folder, "-v", "quiet", "-nologo"], root);
fs.mkdirSync(path.join(folder, "painter"));
for (const file of ["painter/msfs_glb_project.py", "painter/README.md", "LICENSE.md", "THIRDPARTY.md"]) {
    fs.copyFileSync(inRoot(file), path.join(folder, file));
}
// cmd.exe needs Windows line endings, whatever git checked out
for (const file of ["README.txt", "Install Painter plugin.cmd"]) {
    const text = fs.readFileSync(inRoot("bundle", file), "utf8").replaceAll("{{version}}", `${date}, ${commit}`);
    fs.writeFileSync(path.join(folder, file), text.replace(/\r?\n/g, "\r\n"));
}

// Windows' own tar writes zip files; a tar in the PATH (e.g. from Git) may not
const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
run(tar, ["-a", "-c", "-f", `${name}.zip`, name], release);
fs.rmSync(folder, { recursive: true, force: true });

console.log(`\n${path.relative(root, zip)} (${(fs.statSync(zip).size / 1024 / 1024).toFixed(1)} MB)`);
if (isModified) {
    console.warn("This bundle contains changes that are not committed.");
}
