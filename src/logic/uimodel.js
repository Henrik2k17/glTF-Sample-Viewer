import { Observable, Subject, merge, fromEvent } from "rxjs";
import {
    map,
    filter,
    tap,
    startWith,
    pluck,
    takeUntil,
    mergeMap,
    pairwise,
    share
} from "rxjs/operators";
import { GltfState } from "@khronosgroup/gltf-viewer";
import { SimpleDropzone } from "simple-dropzone";
import normalizeWheel from "normalize-wheel";

// Debug channel groups shown (GltfState.DebugOutput keys) with their dropdown labels; the KHR-only
// groups are left out. MSFS clear coat and iridescent materials render through the KHR ones.
const DebugChannelGroups = {
    NONE: undefined,
    generic: "Geometry & Common",
    mr: "Base Color, Metallic, Roughness",
    clearcoat: "MSFS Clear Coat",
    iridescence: "MSFS Iridescent",
    msfs: "MSFS"
};

// this class wraps all the observables for the gltf sample viewer state
// the data streams coming out of this should match the data required in GltfState
// as close as possible
class UIModel {
    constructor(app, environments) {
        this.app = app;

        const queryString = window.location.search;
        const urlParams = new URLSearchParams(queryString);
        const modelURL = urlParams.get("model");

        this.scene = app.sceneChanged.pipe();
        this.environmentRotation = app.environmentRotationChanged.pipe();
        this.app.environments = environments;
        const selectedEnvironment = app.selectedEnvironmentChanged.pipe(
            map((environmentName) => this.app.environments[environmentName])
        );
        const initialEnvironment = "Cannon_Exterior";
        this.app.selectedEnvironment = initialEnvironment;

        this.app.tonemaps = Object.keys(GltfState.ToneMaps).map((key) => ({
            title: GltfState.ToneMaps[key]
        }));
        this.tonemap = app.tonemapChanged.pipe(startWith(GltfState.ToneMaps.KHR_PBR_NEUTRAL));

        // channels of the material features MSFS materials use (KHR-only ones left out)
        this.app.debugchannels = Object.entries(DebugChannelGroups).map(([key, group]) => ({
            title: GltfState.DebugOutput[key],
            group: group
        }));
        this.debugchannel = app.debugchannelChanged.pipe(startWith(GltfState.DebugOutput.NONE));

        this.exposure = app.exposureChanged.pipe();
        this.skinningEnabled = app.skinningChanged.pipe();
        this.inputSmoothingEnabled = app.inputSmoothingChanged.pipe();
        this.floatingPointFramebufferEnabled = app.floatingPointFramebufferChanged.pipe();
        this.showMsfsInvisibleMaterials = app.showMsfsInvisibleMaterialsChanged.pipe();
        this.msfsNightLighting = app.msfsNightLightingChanged.pipe();
        this.msfsF0Fade = app.msfsF0FadeChanged.pipe();
        this.showMsfsColliders = app.showMsfsCollidersChanged.pipe();
        this.showMsfsLights = app.showMsfsLightsChanged.pipe();
        this.msfsAnimationSelection = app.msfsAnimationSelectionChanged.pipe();
        this.msfsAnimationControl = app.msfsAnimationControl.pipe();
        this.msfsAnimationReset = app.msfsAnimationReset.pipe();
        this.inspectorSelection = app.inspectorSelectionChanged.pipe();
        this.inspectorFocus = app.inspectorFocus.pipe();
        this.highlight = app.highlightChanged.pipe();
        this.materialSelection = app.materialSelectionChanged.pipe();
        this.materialView = app.materialViewChanged.pipe();
        this.materialHidden = app.materialHiddenChanged.pipe();
        this.materialTextureToggle = app.materialTextureToggled.pipe();
        this.materialReset = app.materialReset.pipe();
        this.materialTextureOpen = app.materialTextureOpened.pipe();
        this.textureViewer = app.textureViewerChanged.pipe();
        this.textureFolderAdd = app.textureFolderAdd.pipe();
        this.textureFolderRemove = app.textureFolderRemove.pipe();
        this.textureFolderMove = app.textureFolderMove.pipe();
        this.textureFolderRescan = app.textureFolderRescan.pipe();
        this.textureFolderAccess = app.textureFolderAccess.pipe();
        this.iblEnabled = app.iblChanged.pipe();
        this.iblIntensity = app.iblIntensityChanged.pipe();
        this.punctualLightsEnabled = app.punctualLightsChanged.pipe();
        this.renderEnvEnabled = app.renderEnvChanged.pipe();
        this.blurEnvEnabled = app.blurEnvChanged.pipe();
        this.addEnvironment = app.addEnvironmentChanged.pipe();
        this.captureCanvas = app.captureCanvas.pipe();
        this.cameraValuesExport = app.cameraExport.pipe();

        const initialClearColor = "#303542";
        this.app.clearColor = initialClearColor;
        this.clearColor = app.colorChanged.pipe(
            startWith(initialClearColor),
            map((hex) => /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex)),
            filter((color) => color !== null),
            map((color) => [
                parseInt(color[1], 16) / 255.0,
                parseInt(color[2], 16) / 255.0,
                parseInt(color[3], 16) / 255.0,
                1.0
            ])
        );

        this.animationPlay = app.animationPlayChanged.pipe();
        this.animationReset = app.animationResetChanged.pipe();
        this.activeAnimations = app.selectedAnimationsChanged.pipe();


        const canvas = document.getElementById("canvas");
        canvas.addEventListener("dragenter", () => (this.app.showDropDownOverlay = true));
        canvas.addEventListener("dragleave", () => (this.app.showDropDownOverlay = false));

        const inputObservables = getInputObservables(canvas, this.app);

        // "Reload model" re-emits the last model, e.g. after adding a texture folder
        let lastModel = undefined;
        const selectedModel = inputObservables.droppedGltf.pipe(
            map((model) => {
                lastModel = model;
                return model;
            }),
            share()
        );
        this.model = selectedModel;

        this.hdr = merge(
            selectedEnvironment,
            this.addEnvironment,
            inputObservables.droppedHdr
        ).pipe(startWith(environments[initialEnvironment]));

        merge(this.addEnvironment, inputObservables.droppedHdr).subscribe((hdr) => {
            const hdrPath = hdr.hdr_path;
            this.app.environments[hdrPath.name] = {
                title: hdrPath.name,
                hdr_path: hdrPath
            };
            this.app.selectedEnvironment = hdrPath.name;
        });

        if (modelURL !== null) {
            const loadFromUrlObservable = new Observable((subscriber) => {
                lastModel = { mainFile: modelURL };
                subscriber.next(lastModel);
            });
            this.model = merge(this.model, loadFromUrlObservable);
        }

        // MSFS packages: main.js assembles a preset into one glTF and passes it here
        this.packageModels = new Subject();
        this.droppedPackage = inputObservables.droppedPackage;
        this.model = merge(
            this.model,
            this.packageModels.pipe(tap((model) => (lastModel = model)))
        );

        const reloadedModel = app.modelReloadRequested.pipe(
            filter(() => lastModel !== undefined),
            map(() => lastModel)
        );
        this.model = merge(this.model, reloadedModel);

        this.orbit = inputObservables.orbit;
        this.pan = inputObservables.pan;
        this.zoom = inputObservables.zoom;
        this.selection = inputObservables.selection;
        this.moveSelection = inputObservables.move;
        // hooks.wheel(event) -> true when the viewer used the wheel event (no zoom then)
        this.inputHooks = inputObservables.hooks;
    }

    attachGltfLoaded(gltfLoaded) {
        gltfLoaded.subscribe((state) => {
            const gltf = state.gltf;

            this.app.selectedScene = state.sceneIndex;
            this.app.scenes = gltf.scenes.map((scene, index) => ({
                title: scene.name ?? `Scene ${index}`,
                index: index
            }));

            this.app.selectedAnimations = state.animationIndices;
            this.app.animationState = true;

            this.app.animations = gltf.animations.map((animation, index) => ({
                title: animation.name ?? `Animation ${index}`,
                index: index
            }));
        });
    }

    updateStatistics(statisticsUpdateObservable) {
        statisticsUpdateObservable.subscribe(
            (data) =>
                (this.app.statistics = {
                    "Mesh Count": data.meshCount,
                    "Triangle Count": data.faceCount,
                    "Opaque Material Count": data.opaqueMaterialsCount,
                    "Transparent Material Count": data.transparentMaterialsCount
                })
        );
    }

    /**
     * Creates a descriptive summary of the given validation report.
     *
     * If there are no issues, messages, or warnings in the given
     * report, then an empty object is returned.
     *
     * Otherwise, the result will be an object that contains
     * `numIgnoredWarnings:number` that counts the number of warnings
     * that are ignored by the sample viewer, and a `message:string`
     * that explains why these warnings are ignored.
     *
     * @param {any} validationReport The glTF validator validation report
     * @returns The description
     */
    createValidationReportDescription(validationReport) {
        const issues = validationReport?.issues;
        const messages = issues?.messages;
        const numWarnings = issues?.numWarnings ?? 0;
        if (!issues || !messages || numWarnings === 0) {
            return {};
        }
        let numIgnoredWarnings = 0;
        for (const message of messages) {
            if (message.code === "MESH_PRIMITIVE_GENERATED_TANGENT_SPACE") {
                numIgnoredWarnings++;
            }
        }
        if (numIgnoredWarnings === 0) {
            return {};
        }
        return {
            numIgnoredWarnings: numIgnoredWarnings,
            message:
                `The validation generated ${issues.numWarnings} warnings. ` +
                `${numIgnoredWarnings} of these warnings have been about missing ` +
                `tangent space information. Omitting the tangent space information ` +
                `may be a conscious decision by the designer, but it may limit ` +
                `the portability of the asset. The glTF-Sample-Viewer generates ` +
                `tangents using the default MikkTSpace algorithm in this case.`
        };
    }

    updateValidationReport(validationReportObservable) {
        validationReportObservable.subscribe((data) => {
            this.app.validationReport = data;
            this.app.validationReportDescription = this.createValidationReportDescription(data);
        });
    }

    disabledAnimations(disabledAnimationsObservable) {
        disabledAnimationsObservable.subscribe((data) => (this.app.disabledAnimations = data));
    }

    goToLoadingState() {
        this.app.goToLoadingState();
    }

    exitLoadingState() {
        this.app.exitLoadingState();
    }
}

/** Skips files and folders that can't be read. The library stops at the first one, without a result. */
class Dropzone extends SimpleDropzone {
    _onDrop(event) {
        // A dropped folder's handle, to open it again later; only available during the event
        const items = [...(event.dataTransfer?.items ?? [])];
        const isFolder = items.length === 1 && items[0].webkitGetAsEntry?.()?.isDirectory;
        this.folder = isFolder ? items[0].getAsFileSystemHandle?.() : undefined;
        this.folder?.catch(() => {}); // reported where it is used
        super._onDrop(event);
    }

    async _loadNextEntry(files, entries) {
        const { folder } = this;
        const failed = [];
        const queue = [...entries];
        while (queue.length > 0) {
            const entry = queue.pop();
            try {
                if (entry.isFile) {
                    files.set(entry.fullPath, await new Promise((resolve, reject) => entry.file(resolve, reject)));
                    continue;
                }
                const reader = entry.createReader();
                let batch; // a folder is listed in parts, the last one is empty
                do {
                    batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
                    queue.push(...batch);
                } while (batch.length > 0);
            } catch {
                failed.push(entry.fullPath);
            }
        }
        this._emit("drop", { files, failed, folder });
    }
}

const getInputObservables = (inputElement, app) => {
    const observables = {};

    const droppedFiles = new Observable((subscriber) => {
        const dropZone = new Dropzone(inputElement, inputElement);
        dropZone.on("drop", ({ files, failed = [], folder }) => {
            app.showDropDownOverlay = false;
            if (failed.length > 0) {
                console.info("Dropped files that can't be read:", failed);
            }
            // <texture>.ktx2.json: only the simulator uses these
            const missing = failed.filter((path) => !/\.ktx2\.json$/i.test(path));
            if (missing.length > 0) {
                app.warn(
                    `${missing.length} files could not be read and were left out. ` +
                        "Windows paths of 260 characters or more are a common reason: move the folder to a shorter path.",
                    10000
                );
            }
            // folder: promise of its handle
            subscriber.next(Object.assign(Array.from(files.entries()), { folder }));
        });
        dropZone.on("droperror", () => {
            app.showDropDownOverlay = false;
            subscriber.error();
        });
    }).pipe(
        filter(() => app.workspace === undefined), // it has its model from the viewer tab
        share()
    );

    // In MSFS package mode a dropped folder is a package (see main.js), not a single model.
    observables.droppedPackage = droppedFiles.pipe(filter(() => app.loadMode === "package"));

    // Partition files into a .gltf or .glb and additional files like buffers and textures
    observables.droppedGltf = droppedFiles.pipe(
        filter(() => app.loadMode !== "package"),
        map((files) => {
            files = files.map((file) => {
                let filePath = file[0].replaceAll("\\", "/");
                return [filePath.substring(1), file[1]]; // remove leading slash
            });
            return {
                mainFile: files.find(([path]) => path.endsWith(".glb") || path.endsWith(".gltf")),
                additionalFiles: files.filter(
                    (file) => !file[0].endsWith(".glb") && !file[0].endsWith(".gltf")
                )
            };
        }),
        filter(({ mainFile, additionalFiles }) => {
            let isDefined = mainFile !== undefined;

            if (
                !isDefined &&
                !(additionalFiles.length === 1 && additionalFiles[0][0].endsWith(".hdr"))
            ) {
                console.warn("Only glTF, glb and hdr files can be loaded on drop.");
            }

            return isDefined;
        }),
        filter((files) => files.mainFile !== undefined)
    );

    observables.droppedHdr = droppedFiles.pipe(
        map((files) => files.find(([path]) => path.endsWith(".hdr"))),
        filter((file) => file !== undefined),
        pluck("1"),
        map((file) => ({ hdr_path: file }))
    );

    const mouseMove = merge(
        fromEvent(inputElement, "mousemove"),
        fromEvent(inputElement, "mouseout")
    );
    const mouseDown = fromEvent(inputElement, "mousedown");
    const mouseUp = merge(fromEvent(document, "mouseup"), fromEvent(document, "mouseleave"));
    const click = fromEvent(inputElement, "click");

    inputElement.addEventListener("mousemove", (event) => event.preventDefault());
    inputElement.addEventListener("mousedown", (event) => event.preventDefault());
    inputElement.addEventListener("mouseup", (event) => event.preventDefault());
    inputElement.addEventListener("dblclick", (event) => event.preventDefault());
    inputElement.addEventListener("click", (event) => event.preventDefault());
    inputElement.addEventListener("mouseout", (event) => event.preventDefault());

    // A click that ends an orbit or pan drag is not a selection.
    let mouseDownPosition = { x: 0, y: 0 };
    // hooks.pointerDown(event) returning true captures the press (e.g. holding a part with
    // a mouse rect): no orbit, pan or zoom, no selection; moves and the release go to
    // hooks.pointerMove / hooks.pointerUp. Added before the observables subscribe, so this
    // runs first.
    const hooks = { wheel: undefined, pointerDown: undefined, pointerMove: undefined, pointerUp: undefined };
    let captured = false;
    inputElement.addEventListener("mousedown", (event) => {
        mouseDownPosition = { x: event.pageX, y: event.pageY };
        captured = hooks.pointerDown?.(event) === true;
    });
    document.addEventListener("mousemove", (event) => {
        if (captured && (event.buttons & 7) !== 0) {
            hooks.pointerMove?.(event);
        }
    });
    const release = (event) => {
        if (captured) {
            hooks.pointerUp?.(event);
            // stays set until the next press, so the click that follows isn't a selection
        }
    };
    document.addEventListener("mouseup", release);
    document.addEventListener("mouseleave", release);
    // Middle and right clicks (auxclick) are selections too, with their button (most tabs
    // only use the left one).
    const selection = merge(
        click.pipe(filter((event) => event.button === 0)),
        fromEvent(inputElement, "auxclick").pipe(filter((event) => event.button === 1 || event.button === 2))
    ).pipe(
        filter(
            (event) =>
                !captured &&
                Math.hypot(event.pageX - mouseDownPosition.x, event.pageY - mouseDownPosition.y) <= 4
        ),
        map((clickEvent) => {
            return {
                x: clickEvent.pageX,
                y: clickEvent.pageY,
                button: clickEvent.button,
                // for adding to a selection in tabs that support several selected items
                additive: clickEvent.ctrlKey || clickEvent.metaKey || clickEvent.shiftKey,
                // for hiding the clicked part's material in the Materials tab
                hide: clickEvent.altKey
            };
        })
    );

    const move = mouseMove.pipe(
        map((moveEvent) => {
            if (moveEvent.type === "mouseout") {
                return { x: undefined, y: undefined };
            }
            return { x: moveEvent.pageX, y: moveEvent.pageY };
        })
    );

    const mouseOrbit = mouseDown.pipe(
        filter((event) => !captured && event.button === 0 && event.shiftKey === false),
        mergeMap(() =>
            mouseMove.pipe(
                pairwise(),
                map(([oldMouse, newMouse]) => {
                    return {
                        deltaPhi: newMouse.pageX - oldMouse.pageX,
                        deltaTheta: newMouse.pageY - oldMouse.pageY
                    };
                }),
                takeUntil(mouseUp)
            )
        )
    );

    const mousePan = mouseDown.pipe(
        filter((event) => !captured && (event.button === 1 || event.shiftKey === true)),
        mergeMap(() =>
            mouseMove.pipe(
                pairwise(),
                map(([oldMouse, newMouse]) => {
                    return {
                        deltaX: newMouse.pageX - oldMouse.pageX,
                        deltaY: newMouse.pageY - oldMouse.pageY
                    };
                }),
                takeUntil(mouseUp)
            )
        )
    );

    const dragZoom = mouseDown.pipe(
        filter((event) => !captured && event.button === 2),
        mergeMap(() => mouseMove.pipe(takeUntil(mouseUp))),
        map((mouse) => ({ deltaZoom: mouse.movementY }))
    );
    const wheelZoom = fromEvent(inputElement, "wheel").pipe(
        filter((wheelEvent) => hooks.wheel?.(wheelEvent) !== true),
        map((wheelEvent) => normalizeWheel(wheelEvent)),
        map((normalizedZoom) => ({ deltaZoom: normalizedZoom.spinY }))
    );
    inputElement.addEventListener("scroll", (event) => event.preventDefault(), {
        passive: false
    });
    inputElement.addEventListener("wheel", (event) => event.preventDefault(), {
        passive: false
    });
    const mouseZoom = merge(dragZoom, wheelZoom);

    const touchmove = fromEvent(document, "touchmove");
    const touchstart = fromEvent(inputElement, "touchstart");
    const touchend = merge(
        fromEvent(inputElement, "touchend"),
        fromEvent(inputElement, "touchcancel")
    );

    const touchOrbit = touchstart.pipe(
        filter((event) => event.touches.length === 1),
        mergeMap(() =>
            touchmove.pipe(
                filter((event) => event.touches.length === 1),
                map((event) => event.touches[0]),
                pairwise(),
                map(([oldTouch, newTouch]) => {
                    return {
                        deltaPhi: 2.0 * (newTouch.clientX - oldTouch.clientX),
                        deltaTheta: 2.0 * (newTouch.clientY - oldTouch.clientY)
                    };
                }),
                takeUntil(touchend)
            )
        )
    );

    const touchZoom = touchstart.pipe(
        filter((event) => event.touches.length === 2),
        mergeMap(() =>
            touchmove.pipe(
                filter((event) => event.touches.length === 2),
                map((event) => {
                    const dx = event.touches[1].clientX - event.touches[0].clientX;
                    const dy = event.touches[1].clientY - event.touches[0].clientY;
                    return Math.hypot(dx, dy);
                }),
                pairwise(),
                map(([oldDist, newDist]) => ({
                    deltaZoom: 0.1 * (oldDist - newDist)
                })),
                takeUntil(touchend)
            )
        )
    );

    inputElement.addEventListener("ontouchmove", (event) => event.preventDefault(), {
        passive: false
    });
    inputElement.addEventListener("ontouchstart", (event) => event.preventDefault(), {
        passive: false
    });
    inputElement.addEventListener("ontouchend", (event) => event.preventDefault(), {
        passive: false
    });

    observables.orbit = merge(mouseOrbit, touchOrbit);
    observables.pan = mousePan;
    observables.zoom = merge(mouseZoom, touchZoom);
    observables.selection = selection;
    observables.move = move;
    observables.hooks = hooks;
    // disable context menu
    inputElement.oncontextmenu = () => false;

    return observables;
};

export { UIModel };
