import { GltfView, Msfs } from "@khronosgroup/gltf-viewer";

import { UIModel } from "./logic/uimodel.js";
import {
    buildNodeTree,
    collectSubtree,
    getMsfsMaterialSummary,
    getNodeDetails,
    materialSections,
    nodeTitle
} from "./logic/inspector.js";
import {
    buildMaterialList,
    getShownParts,
    getChannelHints,
    getMaterialTextureSlots,
    getMaterialUsage,
} from "./logic/materials.js";
import { buildMaterialEditor, changedKeys, setMaterialParam, setMaterialTexture } from "./logic/msfs_material_editor.js";
import { detectMaterialType, readMaterial, writeMaterial, setMaterialType } from "./logic/msfs_material_model.js";
import { xplaneAnimationDrivers } from "./logic/xplane_datarefs.js";
import { materialForSource, replaceMaterialsInText, downloadText, writeFilesToDirectory } from "./logic/material_save.js";
import { buildMsfsAnimationEntries, findAnimationsForNode, getAnimatedTargets, isAnimationShown } from "./logic/msfs_animations.js";
import { summarizeValidation } from "./logic/validation_summary.js";
import { TextureFolders } from "./logic/texture_folders.js";
import { BehaviorDefs } from "./logic/behavior_defs.js";
import { RecentPackages, copyConfigs, layoutStamp } from "./logic/recent_packages.js";
import { chooseFolder, isDesktopApp } from "./logic/desktop_app.js";
import { MeshEditor } from "./logic/mesh_editor.js";
import { PerfOverlay } from "./logic/perf_overlay.js";
import {
    PackageFiles,
    addLiveries,
    assemblePreset,
    buildPresetTree,
    findLiveries,
    findPresets,
    flattenTree,
    listServedFolder,
    localFiles,
    noModelsReason,
    releaseVirtualFiles,
    scanDirectory
} from "./logic/msfs_package.js";
import { convertTextures, exportTextures, packageTextures, presetTextures } from "./logic/msfs_texture_export.js";
import { countLowerLods, exportPainterLods } from "./logic/painter_lods.js";
import {
    WorkspaceQuery,
    applyShown,
    leaveOutHidden,
    readShown,
    requestModel,
    serveWorkspace
} from "./logic/painter_workspace.js";
import {
    aircraftParts,
    assignTextures,
    assignMaterials,
    buildDecalModels,
    buildDecalOverlay,
    combineDecals,
    importDecals,
    linearColor,
    splitLod
} from "./logic/decal_livery.js";
import {
    checkLiveryForm,
    liveryProjectFiles,
    newLiveryForm,
    readLiverySource,
    renamedTextures,
    selectedImages,
    suggestPackageName
} from "./logic/livery_project.js";
import { describeConfig, itemKeys, objectKeys, readConfigs, uniqueKeys, writeConfigs } from "./logic/view_configs.js";
import { LodView } from "./logic/lod_view.js";
import { materialTextureSlots } from "./logic/msfs_texture_xml.js";
import { ZipWriter } from "./logic/zip_writer.js";
import { app } from "./ui/ui.js";
import { EMPTY, Observable, from, merge, of } from "rxjs";
import { mergeMap, map, share, catchError, switchMap, tap } from "rxjs/operators";
import { fillEnvironmentWithPaths } from "./model_path_provider.js";
import {
    VariableStore,
    buildBehaviors,
    evaluateAnimations,
    evaluateEmissive,
    evaluateVisibility,
    formatTooltip,
    interact,
    runUpdates
} from "./logic/msfs_behavior.js";

export default async () => {
    const canvas = document.getElementById("canvas");
    const context = canvas.getContext("webgl2", {
        alpha: false,
        antialias: true
    });
    // e.g. the GPU ran out of memory: the view stays black, so say why
    canvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        console.error("WebGL context lost", event.statusMessage ?? "");
        app.error(
            "The GPU ran out of memory or was reset (WebGL context lost), so nothing can be drawn any more. " +
                "Reload the page; for MSFS packages, try a smaller preset.",
            60000
        );
    });
    app.supportsFloatingPointFramebuffer =
        !!context.getExtension("EXT_color_buffer_half_float") ||
        !!context.getExtension("EXT_color_buffer_float");

    // Browsers fall back to drawing on the CPU, e.g. with graphics acceleration switched off:
    // everything works, but large models take most of a second per frame.
    const rendererInfo = context.getExtension("WEBGL_debug_renderer_info");
    const rendererName = String(context.getParameter(rendererInfo?.UNMASKED_RENDERER_WEBGL ?? context.RENDERER));
    const softwareRendering = /swiftshader|basic render|llvmpipe|softpipe|\bwarp\b/i.test(rendererName);
    if (softwareRendering) {
        console.warn(`Software rendering: ${rendererName}`);
        app.warn(
            "This browser draws without the graphics card, so large models are very slow. " +
                "Turn on graphics (hardware) acceleration in the browser's settings and restart it.",
            30000
        );
    }

    const view = new GltfView(context);
    const resourceLoader = view.createResourceLoader();

    // Texture lookup folders: searched for textures a model references but doesn't ship with
    const textureFolders = new TextureFolders((rows) => (app.textureFolders = rows));
    app.textureFoldersSupported = TextureFolders.isSupported();
    const textureFoldersRestored = textureFolders.restore();
    resourceLoader.textureFileResolver = async (uri) => {
        await textureFoldersRestored;
        return textureFolders.resolve(uri);
    };

    // Max texture size (Display tab, or ?maxTextureSize=): larger textures are shrunk while
    // loading, e.g. to fit an MSFS package into GPU memory. Remembered per browser; a change
    // reloads the model.
    const MaxTextureSizeStorageKey = "maxTextureSize";
    const applyMaxTextureSize = (size) => {
        size = Number(size);
        if (!app.maxTextureSizes.some((option) => option.value === size)) {
            return false;
        }
        resourceLoader.maxTextureSize = size;
        app.maxTextureSize = size;
        return true;
    };
    try {
        applyMaxTextureSize(
            new URLSearchParams(window.location.search).get("maxTextureSize") ??
                window.localStorage.getItem(MaxTextureSizeStorageKey)
        );
    } catch {
        // no limit
    }
    app.maxTextureSizeChanged.subscribe((size) => {
        if (!applyMaxTextureSize(size)) {
            return;
        }
        try {
            window.localStorage.setItem(MaxTextureSizeStorageKey, String(size));
        } catch {
            // not remembered, still applied
        }
        app.modelReloadRequested.next(undefined);
    });
    const state = view.createState();

    // The loaded MSFS package preset (see "MSFS packages" below); the Materials tab uses it too.
    const NoLivery = "none"; // livery selection: load without a livery
    const msfsPackage = {
        packages: [],
        presets: [],
        items: [], // tree of the loaded preset
        byId: new Map(),
        objectUrl: undefined,
        liveryParam: new URLSearchParams(window.location.search).get("livery") ?? undefined, // until used once
        loading: 0 // generation, to drop results of superseded loads
    };
    let textureExport = undefined; // AbortController of the running texture export or livery creation
    // Decal Livery tab
    let decalFiles = []; // see importDecals
    let decalData = undefined; // their content, see combineDecals
    // The decals on the aircraft: its glTF (one per LOD) -> { parts: loaded glTFs, materials: { id, index, json }[],
    // decals: what they were built from }
    const decalOverlays = new WeakMap();
    const lodView = new LodView(view, resourceLoader, state);
    let shownLod = undefined; // { entry: see LodView.load, pose: see poseOf }, drawn instead of LOD 0
    let decalOverlayTimer = undefined;
    let decalOverlayQueue = Promise.resolve();

    state.renderingParameters.useDirectionalLightsWithDisabledIBL = true;
    // MSFS assets have no behaviour graphs (KHR_interactivity); the physics engine
    // (KHR_physics_rigid_bodies) is not loaded at all.
    state.renderingParameters.enabledExtensions.KHR_interactivity = false;

    const emptyGltf = await resourceLoader.loadGltf(undefined, undefined, false);

    const environmentPaths = fillEnvironmentWithPaths(
        {
            Cannon_Exterior: "Cannon Exterior",
            footprint_court: "Footprint Court",
            pisa: "Pisa",
            doge2: "Doge's palace",
            ennis: "Dining room",
            field: "Field",
            helipad: "Helipad Goldenhour",
            papermill: "Papermill Ruins",
            neutral: "Studio Neutral",
            Colorful_Studio: "Colorful Studio",
            Wide_Street: "Wide Street"
        },
        "https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Environments/low_resolution_hdrs/"
    );

    const uiModel = new UIModel(app, environmentPaths);

    // The validator reads the whole asset again, so it runs in a worker to keep the main
    // thread free for loading and rendering.
    let validatorWorker = undefined;
    const validation = uiModel.model.pipe(
        switchMap((model) => {
            validatorWorker?.terminate();
            validatorWorker = undefined;
            if (model.package) {
                // The merged glTF only exists in memory; the validator checks files.
                return of({
                    error: "The validator checks single glTF files. Load a part in Single file mode to validate it."
                });
            }
            const worker = new Worker("./validator.worker.js");
            validatorWorker = worker;
            return new Observable((subscriber) => {
                const finish = (report) => {
                    subscriber.next(report);
                    subscriber.complete();
                    worker.terminate();
                };
                worker.onmessage = (event) => {
                    if (event.data?.error !== undefined) {
                        console.error(event.data.error);
                    }
                    finish(event.data);
                };
                worker.onerror = (event) => {
                    console.error(`Validation failed: ${event.message}`);
                    finish({ error: `Validation failed: ${event.message}` });
                };
                worker.postMessage({
                    mainFile: model.mainFile,
                    additionalFiles: model.additionalFiles,
                    options: {
                        // TODO: Remove ignoredIssues once validator is updated to support KHR_gaussian_splatting extension
                        ignoredIssues: ["MESH_PRIMITIVE_INVALID_ATTRIBUTE"],
                        // all messages, for the per-issue breakdown in the Validator tab
                        maxIssues: 0
                    }
                });
                return () => worker.terminate();
            });
        })
    );

    // Frees the shown model before the next one loads: two MSFS packages (~2 GB of textures
    // each) don't fit in memory at the same time.
    function releaseShownModel() {
        const shown = state.gltf;
        if (shown === undefined || shown === emptyGltf) {
            return;
        }
        shownLod = undefined;
        lodView.release();
        state.gltf = emptyGltf;
        state.sceneIndex = 0;
        state.cameraNodeIndex = undefined;
        state.animationIndices = [];
        state.animationTimeOverrides.clear();
        setupInspector(emptyGltf, 0);
        setupMaterials(emptyGltf);
        setupBehaviors(undefined);
        app.msfsAnimationMode = false;
        app.msfsAnimations = [];
        selectMsfsAnimations([]);
        refreshViewConfigs();
        refreshValidationSummary();
        resourceLoader.unloadGltf(shown);
        redraw = true;
    }

    let loadedModelSource = undefined; // { mainFile, package } of the shown model (material editor: saving)

    // whenever a new model is selected, load it and when complete pass the loaded gltf
    // into a stream back into the UI
    let modelLoadGeneration = 0;
    const gltfLoaded = uiModel.model.pipe(
        mergeMap((model) => {
            uiModel.goToLoadingState();
            const generation = ++modelLoadGeneration;
            releaseShownModel();

            // Workaround for errors in ktx lib after loading an asset with ktx2 files for the second time:
            resourceLoader.initKtxLib();

            return from(
                resourceLoader
                    .loadGltf(model.mainFile, model.additionalFiles, false)
                    .then((gltf) => {
                        if (generation !== modelLoadGeneration) {
                            // another model was chosen while this one loaded
                            resourceLoader.unloadGltf(gltf);
                            return state;
                        }
                        state.gltf = gltf;
                        loadedModelSource = model;
                        const missingImages = gltf.images.filter((image) => !image.isLoaded());
                        if (missingImages.length > 0) {
                            app.warn(
                                `${missingImages.length} of ${gltf.images.length} textures could not be loaded. ` +
                                    (textureFolders.needsAccess()
                                        ? "Allow access to your texture folders (Models tab), then reload the model."
                                        : "Add their folder under Texture folders (Models tab), then reload the model.")
                            );
                        }
                        const defaultScene = state.gltf.scene;
                        state.sceneIndex = defaultScene === undefined ? 0 : defaultScene;
                        state.cameraNodeIndex = undefined;

                        if (state.gltf.scenes.length != 0) {
                            if (state.sceneIndex > state.gltf.scenes.length - 1) {
                                state.sceneIndex = 0;
                            }
                            const scene = state.gltf.scenes[state.sceneIndex];
                            scene.applyTransformHierarchy(state.gltf);
                            state.userCamera.perspective.aspectRatio = canvas.width / canvas.height;
                            state.userCamera.resetView(state.gltf, state.sceneIndex);

                            const queryString = window.location.search;
                            const urlParams = new URLSearchParams(queryString);
                            let yaw = urlParams.get("yaw") ?? 0;
                            yaw = (yaw * (Math.PI / 180)) / state.userCamera.orbitSpeed;
                            let pitch = urlParams.get("pitch") ?? 0;
                            pitch = (pitch * (Math.PI / 180)) / state.userCamera.orbitSpeed;
                            const distance = urlParams.get("distance") ?? 0;
                            state.userCamera.orbit(yaw, pitch);
                            state.userCamera.zoomBy(distance);

                            state.animationIndices = [];
                            state.animationTimeOverrides.clear();
                            if (Msfs.isMsfsAsset(gltf) || app.workspace !== undefined) {
                                // MSFS animations are driven by sim variables, not played as
                                // clips: start in the rest pose and let the user scrub them. The
                                // export workspace poses all models like this.
                                setupMsfsAnimations(gltf);
                            } else {
                                app.msfsAnimationMode = false;
                                app.msfsAnimations = [];
                                selectMsfsAnimations([]);
                                for (let i = 0; i < gltf.animations.length; i++) {
                                    if (
                                        !gltf
                                            .nonDisjointAnimations(state.animationIndices)
                                            .includes(i)
                                    ) {
                                        state.animationIndices.push(i);
                                    }
                                }
                            }
                            state.animationTimer.start();
                        }
                        setupInspector(gltf, state.sceneIndex);
                        setupMaterials(gltf);
                        refreshValidationSummary();
                        setupPackageTree(model);
                        refreshDecalOverlay();
                        // the export workspace keeps the pose it was given
                        setupBehaviors(model.workspace === undefined ? model : undefined);
                        if (model.workspace !== undefined) {
                            showWorkspaceModel(model.workspace);
                        }
                        refreshViewConfigs();

                        uiModel.exitLoadingState();

                        return state;
                    })
                    .catch((error) => {
                        if (generation !== modelLoadGeneration) {
                            return state;
                        }
                        console.error("Loading failed: " + error);
                        state.gltf = emptyGltf;
                        state.sceneIndex = 0;
                        state.cameraNodeIndex = undefined;
                        setupInspector(emptyGltf, 0);
                        setupMaterials(emptyGltf);
                        refreshValidationSummary();
                        setupPackageTree(undefined);
                        setupBehaviors(undefined);
                        refreshViewConfigs();
                        if (model.package) {
                            app.packageError = `Loading the assembled model failed: ${error}`;
                        }
                        uiModel.exitLoadingState();
                        redraw = true;
                        return state;
                    })
            );
        }),
        catchError((error) => {
            console.error(error);
            uiModel.exitLoadingState();
            return EMPTY;
        }),
        share()
    );

    // Disable all animations which are not disjoint to the current selection of animations.
    uiModel.disabledAnimations(
        uiModel.activeAnimations.pipe(
            map((animationIndices) => state.gltf.nonDisjointAnimations(animationIndices))
        )
    );

    const sceneChangedObservable = uiModel.scene.pipe(
        map((sceneIndex) => {
            state.sceneIndex = sceneIndex;
            state.cameraNodeIndex = undefined;
            const scene = state.gltf.scenes[state.sceneIndex];
            if (scene !== undefined) {
                scene.applyTransformHierarchy(state.gltf);
                state.userCamera.resetView(state.gltf, state.sceneIndex);
            }
        }),
        share()
    );

    const statisticsUpdateObservable = merge(sceneChangedObservable, gltfLoaded).pipe(
        map(() => view.gatherStatistics(state))
    );

    const cameraExportChangedObservable = uiModel.cameraValuesExport.pipe(
        map(() => {
            const camera =
                state.cameraNodeIndex === undefined
                    ? state.userCamera
                    : state.gltf.cameras[state.cameraNodeIndex];
            return camera.getDescription(state.gltf);
        })
    );

    const downloadDataURL = (filename, dataURL) => {
        const element = document.createElement("a");
        element.setAttribute("href", dataURL);
        element.setAttribute("download", filename);
        element.style.display = "none";
        document.body.appendChild(element);
        element.click();
        document.body.removeChild(element);
    };

    cameraExportChangedObservable.subscribe((cameraDesc) => {
        const gltf = JSON.stringify(cameraDesc, undefined, 4);
        const dataURL = "data:text/plain;charset=utf-8," + encodeURIComponent(gltf);
        downloadDataURL("camera.gltf", dataURL);
    });

    uiModel.captureCanvas.subscribe(() => {
        renderAircraft(canvas.width, canvas.height);
        const dataURL = canvas.toDataURL();
        downloadDataURL("capture.png", dataURL);
    });

    // Only redraw glTF view upon user inputs, or when an animation is playing.
    let redraw = false;
    let shownParts = { materials: new Set(), nodes: new Set() }; // see refreshShownParts
    const listenForRedraw = (stream) => stream.subscribe(() => (redraw = true));

    uiModel.scene.subscribe((scene) => (state.sceneIndex = scene !== -1 ? scene : undefined));
    listenForRedraw(uiModel.scene);

    uiModel.tonemap.subscribe((tonemap) => (state.renderingParameters.toneMap = tonemap));
    listenForRedraw(uiModel.tonemap);

    uiModel.debugchannel.subscribe(
        (debugchannel) => (state.renderingParameters.debugOutput = debugchannel)
    );
    listenForRedraw(uiModel.debugchannel);

    uiModel.skinningEnabled.subscribe(
        (skinningEnabled) => (state.renderingParameters.skinning = skinningEnabled)
    );
    listenForRedraw(uiModel.skinningEnabled);

    uiModel.exposure.subscribe(
        (exposure) => (state.renderingParameters.exposure = 1.0 / Math.pow(2.0, exposure))
    );
    listenForRedraw(uiModel.exposure);

    uiModel.floatingPointFramebufferEnabled.subscribe(
        (enabled) => (state.renderingParameters.floatingPointFramebuffer = enabled)
    );
    listenForRedraw(uiModel.floatingPointFramebufferEnabled);

    uiModel.showMsfsInvisibleMaterials.subscribe(
        (show) => (state.renderingParameters.showMsfsInvisibleMaterials = show)
    );
    listenForRedraw(uiModel.showMsfsInvisibleMaterials);

    uiModel.msfsNightLighting.subscribe(
        (night) => (state.renderingParameters.msfsNightLighting = night)
    );
    listenForRedraw(uiModel.msfsNightLighting);
    uiModel.msfsF0Fade.subscribe((fade) => (state.renderingParameters.msfsF0Fade = fade));
    listenForRedraw(uiModel.msfsF0Fade);

    // Emissive multiplier (Advanced Controls, or ?emissive=): scales the emissive of every
    // material, to tune the brightness by eye. Remembered per browser.
    const EmissiveStorageKey = "emissiveMultiplier";
    const applyEmissiveMultiplier = (value) => {
        value = Number(value);
        if (!Number.isFinite(value) || value <= 0) {
            return false;
        }
        app.emissiveMultiplier = value;
        state.renderingParameters.emissiveMultiplier = value;
        redraw = true;
        return true;
    };
    {
        let stored = new URLSearchParams(window.location.search).get("emissive");
        if (stored === null) {
            try {
                stored = window.localStorage.getItem(EmissiveStorageKey);
            } catch {
                stored = null;
            }
        }
        if (stored === null || !applyEmissiveMultiplier(stored)) {
            applyEmissiveMultiplier(app.emissiveMultiplierDefault);
        }
    }
    app.emissiveMultiplierChanged.subscribe((value) => {
        if (!applyEmissiveMultiplier(value)) {
            return;
        }
        try {
            window.localStorage.setItem(EmissiveStorageKey, String(value));
        } catch {
            // not remembered, still applied
        }
    });

    uiModel.showMsfsColliders.subscribe(
        (show) => (state.renderingParameters.showMsfsColliders = show)
    );
    listenForRedraw(uiModel.showMsfsColliders);

    uiModel.showMsfsLights.subscribe((show) => (state.renderingParameters.showMsfsLights = show));
    listenForRedraw(uiModel.showMsfsLights);

    uiModel.iblEnabled.subscribe((iblEnabled) => (state.renderingParameters.useIBL = iblEnabled));
    listenForRedraw(uiModel.iblEnabled);

    uiModel.iblIntensity.subscribe(
        (iblIntensity) => (state.renderingParameters.iblIntensity = Math.pow(10, iblIntensity))
    );
    listenForRedraw(uiModel.iblIntensity);

    uiModel.renderEnvEnabled.subscribe(
        (renderEnvEnabled) => (state.renderingParameters.renderEnvironmentMap = renderEnvEnabled)
    );
    listenForRedraw(uiModel.renderEnvEnabled);

    uiModel.blurEnvEnabled.subscribe(
        (blurEnvEnabled) => (state.renderingParameters.blurEnvironmentMap = blurEnvEnabled)
    );
    listenForRedraw(uiModel.blurEnvEnabled);

    uiModel.punctualLightsEnabled.subscribe(
        (punctualLightsEnabled) => (state.renderingParameters.usePunctual = punctualLightsEnabled)
    );
    listenForRedraw(uiModel.punctualLightsEnabled);

    uiModel.environmentRotation.subscribe((environmentRotation) => {
        switch (environmentRotation) {
            case "+Z":
                state.renderingParameters.environmentRotation = 90.0;
                break;
            case "-X":
                state.renderingParameters.environmentRotation = 180.0;
                break;
            case "-Z":
                state.renderingParameters.environmentRotation = 270.0;
                break;
            case "+X":
                state.renderingParameters.environmentRotation = 0.0;
                break;
        }
    });
    listenForRedraw(uiModel.environmentRotation);

    uiModel.clearColor.subscribe(
        (clearColor) => (state.renderingParameters.clearColor = clearColor)
    );
    listenForRedraw(uiModel.clearColor);

    uiModel.animationPlay.subscribe((animationPlay) => {
        if (animationPlay) {
            state.animationTimer.unpause();
        } else {
            state.animationTimer.pause();
        }
    });

    uiModel.animationReset.subscribe(() => {
        state.animationTimer.reset();
        redraw = true;
    });

    uiModel.activeAnimations.subscribe((animations) => (state.animationIndices = animations));
    listenForRedraw(uiModel.activeAnimations);

    uiModel.hdr.subscribe((hdr) => {
        resourceLoader.loadEnvironment(hdr.hdr_path).then((environment) => {
            state.environment = environment;
            // We need to wait until the environment is loaded to redraw
            redraw = true;
        });
    });

    uiModel.attachGltfLoaded(gltfLoaded);
    // The breakdown names nodes and materials, so it is rebuilt when either the report or the
    // model arrives (the validator often finishes after the model on large files).
    let latestValidationReport = undefined;
    function refreshValidationSummary() {
        app.validationSummary = summarizeValidation(latestValidationReport, state.gltf);
    }
    uiModel.updateValidationReport(
        validation.pipe(
            tap((report) => {
                latestValidationReport = report;
                refreshValidationSummary();
            })
        )
    );
    uiModel.updateStatistics(statisticsUpdateObservable);

    // Smooths discrete drag/scroll input deltas into per-frame motion.
    // Each input delta becomes a short pulse that fades in then out following
    // easeInOutSine, so motion accelerates and decelerates smoothly instead of
    // snapping with raw mousemove/wheel timing.
    const dragSmoother = (() => {
        let smoothMs = 330;
        const easeInOutSine = (t) => 0.5 * (1 - Math.cos(Math.PI * t));
        const orbitPulses = [];
        const panPulses = [];
        const zoomPulses = [];
        const isEnabled = () => state.cameraNodeIndex === undefined;
        const push = (pulses, a, b) => {
            if (!isEnabled()) return;
            pulses.push({ a, b, startTime: performance.now(), appliedA: 0, appliedB: 0 });
        };
        const drain = (pulses, applyFn) => {
            if (pulses.length === 0) return false;
            const now = performance.now();
            let netA = 0;
            let netB = 0;
            for (let i = pulses.length - 1; i >= 0; i--) {
                const p = pulses[i];
                const t = smoothMs > 0 ? Math.min(1, (now - p.startTime) / smoothMs) : 1;
                const eased = easeInOutSine(t);
                const targetA = p.a * eased;
                const targetB = p.b * eased;
                netA += targetA - p.appliedA;
                netB += targetB - p.appliedB;
                p.appliedA = targetA;
                p.appliedB = targetB;
                if (t >= 1) pulses.splice(i, 1);
            }
            const moved = netA !== 0 || netB !== 0;
            if (moved) applyFn(netA, netB);
            return moved || pulses.length > 0;
        };
        return {
            pushOrbit: (dPhi, dTheta) => push(orbitPulses, dPhi, dTheta),
            pushPan: (dX, dY) => push(panPulses, dX, dY),
            pushZoom: (dZoom) => push(zoomPulses, dZoom, 0),
            setSmoothMs: (ms) => { smoothMs = Math.max(0, ms); },
            tick: () => {
                const o = drain(orbitPulses, (a, b) => state.userCamera.orbit(a, b));
                const p = drain(panPulses, (a, b) => state.userCamera.pan(a, b));
                const z = drain(zoomPulses, (a) => state.userCamera.zoomBy(a));
                return o || p || z;
            }
        };
    })();

    uiModel.orbit.subscribe((orbit) =>
        dragSmoother.pushOrbit(orbit.deltaPhi, orbit.deltaTheta)
    );
    listenForRedraw(uiModel.orbit);

    uiModel.pan.subscribe((pan) => dragSmoother.pushPan(pan.deltaX, -pan.deltaY));
    listenForRedraw(uiModel.pan);

    uiModel.zoom.subscribe((zoom) => dragSmoother.pushZoom(zoom.deltaZoom));
    listenForRedraw(uiModel.zoom);

    uiModel.inputSmoothingEnabled.subscribe((enabled) => dragSmoother.setSmoothMs(enabled ? 330 : 0));

    listenForRedraw(gltfLoaded);

    /** Picks what is at a place of the view, for state.selectionCallback. */
    function pickAt(selection) {
        const devicePixelRatio = window.devicePixelRatio || 1;
        state.selectionPositions[0].x = Math.floor(selection.x * devicePixelRatio);
        state.selectionPositions[0].y = Math.floor(selection.y * devicePixelRatio);
        state.triggerSelection = true;
        selectionAdditive = selection.additive === true;
        selectionHide = selection.hide === true;
        selectionButton = selection.button ?? 0;
    }
    uiModel.selection.subscribe(pickAt);
    listenForRedraw(uiModel.selection);

    uiModel.moveSelection.subscribe((selection) => {
        if (behaviorInteractActive()) {
            behaviorHoverAt(selection);
            return;
        }
        if (selection.x === undefined || selection.y === undefined) {
            state.hoverPositions[0].x = undefined;
            state.hoverPositions[0].y = undefined;
            return;
        }
        const devicePixelRatio = window.devicePixelRatio || 1;
        state.hoverPositions[0].x = Math.floor(selection.x * devicePixelRatio);
        state.hoverPositions[0].y = Math.floor(selection.y * devicePixelRatio);
    });
    listenForRedraw(uiModel.moveSelection);

    // Folder picker and permission prompts need the click's user activation, so these
    // handlers must call into TextureFolders synchronously (no await before it).
    uiModel.textureFolderAdd.subscribe(async () => {
        try {
            const result = await textureFolders.add();
            if (result === "added") {
                app.$buefy.toast.open({
                    message: "Texture folder added. Reload the model to use it.",
                    type: "is-info"
                });
            } else if (result === "duplicate") {
                app.warn("That folder is already in the list.");
            }
        } catch (error) {
            console.error("Adding a texture folder failed", error);
            app.error(`The folder could not be added: ${error?.name ?? "Error"}: ${error?.message ?? error}`, 10000);
        }
    });
    uiModel.textureFolderAccess.subscribe(() => textureFolders.requestAccess());
    uiModel.textureFolderRemove.subscribe((id) => textureFolders.remove(id));
    uiModel.textureFolderMove.subscribe(({ id, offset }) => textureFolders.move(id, offset));
    uiModel.textureFolderRescan.subscribe((id) => textureFolders.rescan(id));

    // MSFS packages (Models tab, package mode): a preset's attachments are merged into one glTF
    // (logic/msfs_package.js) and loaded like any other model. State: msfsPackage (top).
    app.loadModeChanged.subscribe((mode) => (app.loadMode = mode));

    // frozen: Vue must not wrap the folder handles
    const recentPackages = new RecentPackages((list) => (app.recentPackages = Object.freeze(list.map(Object.freeze))));
    recentPackages.restore();

    // Lists the presets; one is loaded when the user clicks Load, or right away for a ?preset=
    // URL parameter (autoLoad). origin: { url } or { handle, files } to open it
    // again (files: with the .cfg files, if they could be read), may be a promise.
    async function openPackages(load, sourceLabel, origin, autoLoad = false) {
        textureExport?.abort(); // its files may be gone
        const generation = ++msfsPackage.loading;
        app.packageError = "";
        app.packageConfigsNeeded = false;
        app.packageStatus = "Opening package…";
        app.packageSource = sourceLabel;
        app.packagePresets = [];
        app.packagePresetFilter = "";
        app.selectedPackagePreset = "";
        app.loadedPackagePreset = "";
        app.packageLiveries = [];
        app.packageLiveriesPending = false;
        app.packageLiveryNote = "";
        msfsPackage.prepared = undefined;
        msfsPackage.loadingPreset = undefined;
        app.selectedPackageLivery = "";
        app.packageTextureFoldersFirst = false;
        app.liveryDialogOpen = false;
        resetDecals();
        try {
            const packages = await load();
            if (generation !== msfsPackage.loading) {
                return;
            }
            app.packageStatus = "Looking for presets…";
            const presets = await findPresets(packages);
            if (generation !== msfsPackage.loading) {
                return;
            }
            msfsPackage.packages = packages;
            msfsPackage.presets = presets;
            // frozen: Vue doesn't have to track thousands of them
            app.packagePresets = Object.freeze(
                presets.map(({ id, title, group, folder }) => ({ id, title, group, modular: folder !== undefined }))
            );
            app.packageStatus = "";
            if (presets.length === 0) {
                const fileCount = packages.reduce((sum, files) => sum + files.paths.size, 0);
                console.info(
                    "MSFS package: no presets in",
                    packages.map((files) => `${files.label}: ${files.paths.size} files`),
                    msfsPackage.scannedFiles?.slice(0, 20)
                );
                if (msfsPackage.cfgBlocked) {
                    app.packageError =
                        `The browser hides the .cfg files in ${sourceLabel}. Drop the folder onto the view, or click ` +
                        "the button and choose the same folder again. This is only needed once: the viewer keeps a copy " +
                        "of these files. The browser may call this an upload, but the files stay on this computer.";
                    app.packageConfigsNeeded = true;
                    return;
                }
                if (packages.some((files) => files.list().some((path) => /\.fsarchive$/i.test(path)))) {
                    app.packageError =
                        `${sourceLabel} has no readable configuration (.cfg). Open the package's root folder, ` +
                        "the one with minimal.fsarchive and layout.json.";
                    return;
                }
                app.packageError =
                    `No presets found in ${sourceLabel} (${msfsPackage.scannedCount ?? fileCount} files read, ` +
                    `${packages.length} package${packages.length === 1 ? "" : "s"} recognized). ` +
                    "Open a package (the folder with SimObjects), a SimObject folder or a project folder. " +
                    "A SimObject has presets/<author>/<preset>/config/ or an aircraft.cfg or sim.cfg.";
                return;
            }
            rememberPackage(sourceLabel, presets, origin);
            const wanted = autoLoad ? (new URLSearchParams(window.location.search).get("preset") ?? "").toLowerCase() : "";
            const wantedPreset = presets.find(
                (entry) => wanted !== "" && (entry.name.toLowerCase() === wanted || entry.title.toLowerCase() === wanted)
            );
            app.selectedPackagePreset = (wantedPreset ?? presets[0]).id;
            if (wantedPreset !== undefined) {
                await loadPreset(wantedPreset.id);
            } else {
                app.packageStatus =
                    `${presets.length} preset${presets.length === 1 ? "" : "s"} found. Choose one and click Load.`;
            }
        } catch (error) {
            console.error("Opening the package failed", error);
            app.packageStatus = "";
            app.packageError = error?.message ?? String(error);
        }
    }

    async function rememberPackage(name, presets, origin) {
        try {
            const { url, handle, files, path } = (await origin) ?? {};
            if (url === undefined && handle === undefined) {
                return;
            }
            const objects = [...new Set(presets.map(({ group }) => group.split(" › ").pop()))]; // without the package
            const more = objects.length > 2 ? ` and ${objects.length - 2} more` : "";
            const root = url?.replace(/(\/|\/layout\.json)+$/i, ""); // the same for all ways to write it
            await recentPackages.add({
                name: (path === undefined && root?.split("/").pop()) || name,
                detail: objects.slice(0, 2).join(", ") + more,
                ...(url === undefined ? { handle } : { url: `${root}/`, path })
            }, files && (await copyConfigs(files)));
        } catch (error) {
            console.warn("The package can't be listed as recent", error);
        }
    }

    const presetById = (id) => msfsPackage.presets.find((entry) => entry.id === id);
    /** The tree of a preset that isn't loaded yet; reading it for its liveries is no extra work. */
    function preparedTree(preset) {
        if (msfsPackage.prepared?.preset !== preset) {
            msfsPackage.prepared = { preset, items: buildPresetTree(preset) };
        }
        return msfsPackage.prepared.items;
    }
    /**
     * The livery to load: the wanted one if the preset has it (NoLivery: undefined), otherwise that
     * of ?livery= (once) or the first one.
     */
    function chooseLivery(liveries, wantedId) {
        const param = (msfsPackage.liveryParam ?? "").toLowerCase();
        msfsPackage.liveryParam = undefined;
        if (wantedId === NoLivery) {
            return undefined;
        }
        return (
            liveries.find(({ id }) => id === wantedId) ??
            liveries.find(({ name, title }) => param !== "" && [name.toLowerCase(), title.toLowerCase()].includes(param)) ??
            liveries[0]
        );
    }
    const loadedLiveryId = () => msfsPackage.livery?.id ?? NoLivery;
    /** Lists the liveries whose required tags the preset has. */
    function showLiveries(liveries, chosen) {
        const titleCount = (title) => liveries.filter((other) => other.title === title).length;
        app.packageLiveries = liveries.map(({ id, title, name, added }) => ({
            id,
            title: titleCount(title) > 1 ? `${title} (${name})` : title,
            added
        }));
        app.packageLiveriesPending = false;
        app.selectedPackageLivery = chosen?.id ?? (liveries.length > 0 ? NoLivery : "");
    }
    // The liveries of the chosen preset, to choose one before loading it
    app.packagePresetSelected.subscribe(async (id) => {
        const preset = presetById(id);
        app.packageLiveriesPending = false;
        if (preset === undefined || id === msfsPackage.loadingPreset) {
            return; // loadPreset lists them
        }
        app.packageLiveries = [];
        if (preset.folder === undefined) {
            return; // not modular
        }
        app.packageLiveriesPending = true;
        try {
            const isLoaded = id === app.loadedPackagePreset;
            const wanted = isLoaded ? loadedLiveryId() : app.selectedPackageLivery;
            const all = await findLiveries(preset, isLoaded ? msfsPackage.items : await preparedTree(preset));
            if (app.selectedPackagePreset === id && msfsPackage.loadingPreset !== id && app.packageLiveriesPending) {
                const liveries = all.filter(({ available }) => available);
                showLiveries(liveries, chooseLivery(liveries, wanted));
            }
        } catch (error) {
            console.warn("The liveries could not be listed", error); // loading the preset shows the reason
            if (app.selectedPackagePreset === id) {
                app.packageLiveriesPending = false;
            }
        }
    });

    async function loadPreset(id, liveryId = app.selectedPackageLivery) {
        const preset = presetById(id);
        if (preset === undefined) {
            return;
        }
        const generation = ++msfsPackage.loading;
        msfsPackage.loadingPreset = id;
        app.selectedPackagePreset = id; // another one may be chosen while this one is reloaded
        app.packageLiveriesPending = false;
        if (id !== app.loadedPackagePreset) {
            resetDecals(); // made for another aircraft
        }
        app.packageError = "";
        app.packageStatus = `Reading the configuration of ${preset.title}…`;
        uiModel.goToLoadingState();
        try {
            const tree = preparedTree(preset);
            msfsPackage.prepared = undefined; // assemblePreset changes it
            const items = await tree;
            const allLiveries = await findLiveries(preset, items);
            if (generation !== msfsPackage.loading) {
                return;
            }
            const liveries = allLiveries.filter((livery) => livery.available);
            const livery = chooseLivery(liveries, liveryId);
            showLiveries(liveries, livery);
            const json = await assemblePreset(
                preset,
                items,
                (done, total) => {
                    app.packageStatus = `Reading models ${done} / ${total}…`;
                },
                livery,
                app.packageTextureFoldersFirst
            );
            if (generation !== msfsPackage.loading) {
                return;
            }
            msfsPackage.items = items;
            msfsPackage.byId = new Map(flattenTree(items).map(({ item }) => [item.id, item]));
            if (json.meshes === undefined) {
                app.packageError = noModelsReason(preset, items);
            }
            if (msfsPackage.objectUrl !== undefined) {
                URL.revokeObjectURL(msfsPackage.objectUrl);
            }
            msfsPackage.objectUrl = URL.createObjectURL(
                new Blob([JSON.stringify(json)], { type: "model/gltf+json" })
            );
            app.packageStatus = "Loading textures and geometry…";
            app.loadedPackagePreset = id;
            msfsPackage.preset = preset;
            msfsPackage.presetFiles = preset.files;
            msfsPackage.liveries = allLiveries;
            msfsPackage.livery = livery;
            msfsPackage.nodes = json.nodes;
            app.decalBase = livery?.title;
            msfsPackage.presetTextures = presetTextures(json, preset.files);
            msfsPackage.sourceTextures = json.extras?.msfsSourceTextures ?? {};
            uiModel.packageModels.next({ mainFile: msfsPackage.objectUrl, package: true, presetId: id });
        } catch (error) {
            console.error("Assembling the preset failed", error);
            app.packageStatus = "";
            app.packageError = error?.message ?? String(error);
            uiModel.exitLoadingState();
        } finally {
            if (generation === msfsPackage.loading) {
                msfsPackage.loadingPreset = undefined;
            }
        }
    }

    function setupPackageTree(model) {
        if (!model?.package) {
            app.packageRows = [];
            return;
        }
        app.packageStatus = "";
        const kindLabels = { model: "model", merge: "merge", attachment: "part" };
        msfsPackage.parents = new Map();
        state.gltf.nodes.forEach((node, index) =>
            node.children.forEach((child) => msfsPackage.parents.set(child, index))
        );
        app.packageRows = flattenTree(msfsPackage.items).map(({ item, depth }) => {
            const lines = [
                item.note,
                item.path,
                item.node !== undefined ? `Attached to node ${item.node} (${item.model})` : `In the ${item.model} model`,
                item.inherits ? `Inherits ${item.inherits}` : undefined,
                item.texture ? `Texture variant: texture.${item.texture}` : undefined,
                item.tags?.length ? `Tags: ${item.tags.join(", ")}` : undefined,
                ...item.gltfs.map((gltf) => `glTF: ${gltf}`),
                ...item.problems.map((problem) => `⚠ ${problem}`)
            ];
            return {
                id: item.id,
                depth,
                name: item.name,
                kind: item.external ? "external" : item.kind,
                kindLabel: item.external ? (item.nodeInParent ? "other" : "sim") : kindLabels[item.kind],
                visible: !item.hidden,
                shown: isNodeShown(item.wrapperNode),
                problems: item.problems,
                hasChildren: item.children.length > 0,
                title: lines.filter((line) => line).join("\n")
            };
        });
        app.packageCollapsed = {};
        const problems = app.packageRows.filter((row) => row.problems.length > 0).length;
        if (problems > 0) {
            app.packageStatus = `${problems} entries have problems (⚠, hover for details).`;
        }
    }

    /** Whether neither the node nor any above it is hidden (attachments sit on nodes of other entries). */
    function isNodeShown(nodeIndex) {
        for (let node = nodeIndex; node !== undefined; node = msfsPackage.parents.get(node)) {
            if (state.gltf.nodes[node]?.extensions?.KHR_node_visibility?.visible === false) {
                return false;
            }
        }
        return true;
    }

    // Hiding an entry hides everything configured below it too.
    app.packageAttachmentToggled.subscribe(({ id, visible }) => {
        const item = msfsPackage.byId.get(id);
        if (item === undefined || state.gltf === undefined) {
            return;
        }
        const ids = new Set(flattenTree([item]).map(({ item: entry }) => entry.id));
        setPackageRowsVisible((row) => (ids.has(row.id) ? visible : row.visible));
    });

    /** @param {(row) => boolean} isVisible for each row of the package tree */
    function setPackageRowsVisible(isVisible) {
        const visibleIds = new Set(app.packageRows.filter(isVisible).map((row) => row.id));
        for (const { id } of app.packageRows) {
            const extension = state.gltf.nodes[msfsPackage.byId.get(id).wrapperNode]?.extensions?.KHR_node_visibility;
            if (extension !== undefined) {
                extension.visible = visibleIds.has(id);
            }
        }
        app.packageRows = app.packageRows.map((row) => {
            const entry = msfsPackage.byId.get(row.id);
            return {
                ...row,
                visible: visibleIds.has(row.id),
                shown: isNodeShown(entry.wrapperNode)
            };
        });
        refreshShownParts();
        applyBehaviorVisibility(); // "hidden by a node above" states
        redraw = true;
    }
    app.packageAttachmentSelected.subscribe((id) => {
        const item = msfsPackage.byId.get(id);
        if (item?.wrapperNode !== undefined && state.gltf?.nodes[item.wrapperNode] !== undefined) {
            app.showInspectorNode(item.wrapperNode);
        }
    });
    app.packageLoadPreset.subscribe((id) => {
        app.packageLiveryNote = "";
        loadPreset(id);
    });

    // ---------------------------------------------------------------- MSFS model behaviors
    // Behavior tab: the behaviors of the loaded package, expanded from the templates.
    // Visibility codes hide nodes with KHR_node_visibility, so a hidden node hides its children
    // like in the sim. Animation codes give the position (0 .. Length) each animation goes to;
    // the animation follows it at its Lag (Length units per second) and is shown through the
    // frame overrides of the Animations tab, scaled onto the glTF animation's keyframes. Variable values are kept across preset reloads.
    const behavior = {
        data: undefined,
        rows: [], // visibility rows
        animationRows: [],
        emissiveRows: [],
        // update entry id -> store.time the periodic update runs next
        nextUpdate: new Map(),
        store: new VariableStore(),
        generation: 0,
        ready: Promise.resolve(), // settles when the shown model's behaviors are set up
        // animation entry id -> keyframe currently shown
        frames: new Map(),
        lastTick: undefined,
        // the frame tick changed values the lists of the Behavior tab show
        rowsStale: false,
        lastRowsRefresh: 0,
        // node index -> interaction entries whose mouse rect is that node
        interactionsByNode: new Map(),
        hovered: undefined, // interaction entry under the cursor
        // the part held with a mouse button: { entry, button, screen, drag }
        held: undefined,
        hoverTimer: undefined,
        logId: 0
    };

    // The SDK's ModelBehaviorDefs (Asobo templates for source behaviors): a folder picked once,
    // or ?behaviorDefs=<url>. A change expands the shown preset's behaviors again.
    const behaviorDefs = new BehaviorDefs((defsState) => (app.behaviorDefs = defsState));
    app.behaviorDefsSupported = BehaviorDefs.isSupported();
    const behaviorDefsParam = new URLSearchParams(window.location.search).get("behaviorDefs");
    if (behaviorDefsParam) {
        behaviorDefs.setUrl(behaviorDefsParam);
    }
    const behaviorDefsRestored = behaviorDefsParam ? Promise.resolve() : behaviorDefs.restore();
    const reexpandBehaviors = () => {
        if (behavior.model !== undefined) {
            setupBehaviors(behavior.model);
        }
    };
    // the picker and the permission prompt need the click: no await before them
    app.behaviorDefsPick.subscribe(() => {
        behaviorDefs
            .pick()
            .then((picked) => picked && reexpandBehaviors())
            .catch((error) => (app.behaviorStatus = `The folder could not be opened: ${error.message}`));
    });
    app.behaviorDefsAccess.subscribe(() => behaviorDefs.requestAccess().then(reexpandBehaviors));
    app.behaviorDefsClear.subscribe(() => behaviorDefs.clear().then(reexpandBehaviors));

    function setupBehaviors(model) {
        behavior.ready = expandBehaviors(model);
        return behavior.ready;
    }

    async function expandBehaviors(model) {
        const generation = ++behavior.generation;
        behavior.model = model;
        releaseBehaviorAnimations();
        behavior.data = undefined;
        behavior.rows = [];
        behavior.animationRows = [];
        behavior.emissiveRows = [];
        behavior.nextUpdate = new Map();
        state.nodeEmissiveScales = new Map();
        behavior.frames = new Map();
        behavior.lastTick = undefined;
        behavior.interactionsByNode = new Map();
        setBehaviorHover(undefined);
        app.behaviorVisibility = [];
        app.behaviorAnimations = [];
        app.behaviorEmissive = [];
        app.behaviorUpdateCounts = { once: 0, periodic: 0, errors: 0 };
        app.behaviorInteractions = [];
        app.behaviorLog = [];
        app.behaviorTouched = [];
        app.behaviorVariables = [];
        app.behaviorProblems = [];
        app.behaviorDefsMissing = false;
        app.behaviorFocus = "";
        const preset = model?.package ? msfsPackage.presets.find((entry) => entry.id === model.presetId) : undefined;
        app.behaviorAvailable = preset !== undefined;
        if (preset === undefined) {
            app.behaviorStatus = "";
            return;
        }
        app.behaviorStatus = "Expanding the behavior templates…";
        const gltf = state.gltf;
        const nodes = gltf.nodes.map((node) => ({ name: node.name, children: node.children }));
        const animations = gltf.animations.map((animation) => ({ name: animation.name, extras: animation.extras }));
        let data;
        try {
            await behaviorDefsRestored;
            const progress = (done, total) => {
                if (generation === behavior.generation) {
                    app.behaviorStatus = `Expanding the behavior templates ${done} / ${total}…`;
                }
            };
            data = await buildBehaviors(preset, msfsPackage.items, nodes, animations, progress, behaviorDefs);
        } catch (error) {
            console.error("Expanding the behaviors failed", error);
            if (generation === behavior.generation) {
                app.behaviorStatus = `Expanding the behaviors failed: ${error.message}`;
            }
            return;
        }
        if (generation !== behavior.generation || state.gltf !== gltf) {
            return;
        }
        behavior.data = data;
        app.behaviorProblems = data.problems;
        // includes of templates the package doesn't have: the SDK folder would have them
        app.behaviorDefsMissing = data.problems.some((problem) => problem.includes("not found (ModelBehaviorDefs)"));
        app.behaviorStatus =
            data.visibility.length === 0 && data.animations.length === 0 && data.emissive.length === 0 && data.interactions.length === 0
                ? "The behaviors of this preset have no visibility, animation, emissive or mouse rect codes."
                : "";
        const keysOf = (entry) => [
            ...new Set(entry.program.references.filter((ref) => !ref.write && ref.kind !== "O" && ref.kind !== "F").map((ref) => ref.key))
        ];
        const groupOf = (entry) => ({
            groupId: entry.itemId,
            groupName: entry.itemName,
            groupTitle: msfsPackage.byId.get(entry.itemId)?.path ?? entry.itemName
        });
        behavior.rows = data.visibility.map((entry) => ({
            id: entry.id,
            ...groupOf(entry),
            node: entry.node,
            nodeName: entry.nodeName,
            label: entry.nodeName,
            nodeTitle: entry.node === undefined
                ? `${entry.nodeName}: no node with this name in ${entry.itemName}`
                : `${entry.nodeName} (component ${entry.componentId})\nClick: show in the Inspector`,
            code: entry.code,
            keys: keysOf(entry)
        }));
        behavior.animationRows = data.animations.map((entry) => ({
            id: entry.id,
            ...groupOf(entry),
            animation: entry.animation,
            name: entry.name,
            label: entry.name,
            nameTitle: entry.animation === undefined
                ? `${entry.name}: no glTF animation with this name in ${entry.itemName}`
                : `${entry.name} (component ${entry.componentId}), length ${entry.length}, lag ${entry.lag}${entry.wrap ? ", wraps" : ""}\nClick: show in the Animations tab`,
            length: entry.length,
            code: entry.code,
            keys: keysOf(entry)
        }));
        behavior.emissiveRows = data.emissive.map((entry) => ({
            id: entry.id,
            ...groupOf(entry),
            node: entry.node,
            nodeName: entry.nodeName,
            label: entry.nodeName,
            nodeTitle: entry.node === undefined
                ? `${entry.nodeName}: no node with this name in ${entry.itemName}`
                : `${entry.nodeName} (component ${entry.componentId})\nClick: show in the Inspector`,
            code: entry.code,
            keys: keysOf(entry)
        }));
        for (const entry of data.interactions) {
            if (entry.node === undefined) {
                continue;
            }
            if (!behavior.interactionsByNode.has(entry.node)) {
                behavior.interactionsByNode.set(entry.node, []);
            }
            behavior.interactionsByNode.get(entry.node).push(entry);
        }
        app.behaviorInteractions = data.interactions.map((entry) => ({
            id: entry.id,
            ...groupOf(entry),
            node: entry.node,
            nodeName: entry.nodeName,
            label: entry.nodeName,
            nodeTitle:
                entry.node === undefined
                    ? `${entry.nodeName}: no node with this name in ${entry.itemName}`
                    : `${entry.nodeName} (component ${entry.componentId})${entry.tooltip ? "\n" + entry.tooltip : ""}` +
                      `\nMouse flags: ${entry.flags.join(", ") || "none"}\nClick: show in the Inspector`,
            state: entry.node === undefined ? "missing" : "shown",
            stateTitle: entry.node === undefined ? "The node was not found, the part can't be clicked in the view" : "Clickable in the view",
            actions: interactionActions(entry),
            code: entry.code,
            codeTitle: entry.code,
            keys: keysOf(entry)
        }));
        app.behaviorUpdateCounts = {
            once: data.updates.filter((entry) => entry.once).length,
            periodic: data.updates.filter((entry) => !entry.once).length,
            errors: 0
        };
        // like the sim when the aircraft loads: the Once codes set the initial states
        runBehaviorUpdates(data.updates.filter((entry) => entry.once), false);
        refreshBehaviorVariables();
        applyBehaviorVisibility();
        applyBehaviorAnimations(true);
        applyBehaviorEmissive();
        refreshPickableMouseRects();
    }

    function refreshBehaviorVariables() {
        const data = behavior.data;
        if (data === undefined) {
            app.behaviorVariables = [];
            return;
        }
        const count = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;
        app.behaviorVariables = data.variables.map((variable) => {
            const label = variable.index !== "" ? `${variable.name}:${variable.index}` : variable.name;
            const reference = `(${variable.kind}:${label}${variable.unit ? ", " + variable.unit : ""})`;
            const visibilityUsers = variable.users.visibility.length;
            const animationUsers = variable.users.animations.length;
            const emissiveUsers = variable.users.emissive.length;
            const interactionUsers = variable.users.interactions.length;
            return {
                key: variable.key,
                kind: variable.kind,
                unit: variable.unit,
                label,
                title: [
                    reference,
                    `Read by ${count(visibilityUsers, "visibility code")}, ${count(animationUsers, "animation")} and ${count(emissiveUsers, "emissive code")}` +
                        `, used by ${count(interactionUsers, "mouse rect")} (click: list them)`,
                    variable.values.length > 0 ? `Compared with ${variable.values.join(", ")}` : undefined
                ].filter((line) => line).join("\n"),
                users: { visibility: visibilityUsers, animations: animationUsers, emissive: emissiveUsers, interactions: interactionUsers },
                boolean: variable.boolean,
                values: variable.values,
                value: Number(behavior.store.valueOf(variable.key, variable.unit)) || 0
            };
        });
    }

    // The apply functions below return whether the view changed and only then ask for a redraw:
    // update codes of large aircraft write some variable every frame. The frame tick calls them
    // with refreshRows false, see refreshStaleBehaviorRows.

    /** Evaluates the visibility codes and shows / hides their nodes. */
    function applyBehaviorVisibility(refreshRows = true) {
        const data = behavior.data;
        if (data === undefined || state.gltf === undefined) {
            return false;
        }
        const results = evaluateVisibility(data, behavior.store);
        let changed = false;
        for (const [nodeIndex, visible] of results) {
            const node = state.gltf.nodes[nodeIndex];
            if (node === undefined) {
                continue;
            }
            node.extensions ??= {};
            node.extensions.KHR_node_visibility ??= { visible: true };
            const shown = app.behaviorApply ? visible : true;
            if (node.extensions.KHR_node_visibility.visible !== shown) {
                node.extensions.KHR_node_visibility.visible = shown;
                changed = true;
            }
        }
        if (refreshRows) {
            refreshBehaviorVisibilityRows();
        }
        if (changed) {
            refreshShownParts();
            redraw = true;
        }
        return changed;
    }

    /** The Visibility sub-tab rows. */
    function refreshBehaviorVisibilityRows() {
        const data = behavior.data;
        if (data === undefined || state.gltf === undefined) {
            return;
        }
        // hidden by a node above it (another code, or an attachment switched off in the Models tab)
        const hiddenAbove = (nodeIndex) => {
            for (let node = msfsPackage.parents.get(nodeIndex); node !== undefined; node = msfsPackage.parents.get(node)) {
                if (state.gltf.nodes[node]?.extensions?.KHR_node_visibility?.visible === false) {
                    return true;
                }
            }
            return false;
        };
        app.behaviorVisibility = behavior.rows.map((row) => {
            const entry = data.visibility[row.id];
            let rowState = "shown";
            let stateTitle = "Shown: the code is not 0";
            if (entry.node === undefined) {
                rowState = "missing";
                stateTitle = "The node was not found, the code has no effect";
            } else if (!entry.visible) {
                rowState = "hidden";
                stateTitle = app.behaviorApply ? "Hidden: the code is 0" : "The code is 0 (not applied)";
            } else if (hiddenAbove(entry.node)) {
                rowState = "parent";
                stateTitle = "The code is not 0, but a node above it is hidden";
            }
            return {
                ...row,
                state: rowState,
                stateTitle,
                codeTitle: `${entry.code}\n= ${entry.value}${entry.error ? "\n⚠ " + entry.error : ""}`
            };
        });
    }

    /** The variables and the rows of the shown sub-tab. */
    function refreshBehaviorRows() {
        behavior.rowsStale = false;
        behavior.lastRowsRefresh = performance.now();
        refreshBehaviorVariables();
        switch (app.behaviorSubTab) {
            case "visibility":
                refreshBehaviorVisibilityRows();
                break;
            case "animations":
                refreshBehaviorAnimationRows();
                break;
            case "emissive":
                refreshBehaviorEmissiveRows();
                break;
        }
    }

    /** Per frame: shows what the tick changed in the Behavior tab, a few times a second while it is open. */
    function refreshStaleBehaviorRows() {
        if (behavior.rowsStale && app.behaviorOpen && performance.now() - behavior.lastRowsRefresh >= 250) {
            refreshBehaviorRows();
        }
    }

    // ---- update codes
    // Once codes run when the behaviors are set up and after "Reset variables"; the others run
    // from the frame tick at their frequency (every frame without one). Their writes act like
    // clicks: L: variables, component variables (O:) and input events (B:).

    /**
     * Runs update codes; when they changed something, the codes are evaluated again. Returns
     * whether that changed the view.
     */
    function runBehaviorUpdates(entries, apply = true) {
        const data = behavior.data;
        if (data === undefined || entries.length === 0) {
            return false;
        }
        const result = runUpdates(data, behavior.store, entries);
        const errors = data.updates.filter((entry) => entry.error !== undefined).length;
        if (errors !== app.behaviorUpdateCounts.errors) {
            app.behaviorUpdateCounts = { ...app.behaviorUpdateCounts, errors };
            if (result.errors.length > 0) {
                console.warn("MSFS behavior update codes:", result.errors);
            }
        }
        if (!result.changed) {
            return false;
        }
        if (!apply) {
            return false;
        }
        behavior.rowsStale = true;
        const visibilityChanged = applyBehaviorVisibility(false);
        const animationsChanged = applyBehaviorAnimations(false, false);
        const emissiveChanged = applyBehaviorEmissive(undefined, false);
        return visibilityChanged || animationsChanged || emissiveChanged;
    }

    /** Per frame: the periodic update codes that are due. */
    function tickBehaviorUpdates() {
        const data = behavior.data;
        if (data === undefined || !app.behaviorRunUpdates) {
            return false;
        }
        const time = behavior.store.time;
        const due = [];
        for (const entry of data.updates) {
            if (entry.once) {
                continue;
            }
            const next = behavior.nextUpdate.get(entry.id) ?? 0;
            if (time < next) {
                continue;
            }
            due.push(entry);
            const period = entry.frequency > 0 ? 1 / entry.frequency : 0;
            // catch up at most one period when frames were slow
            behavior.nextUpdate.set(entry.id, Math.max(next + period, time));
        }
        return runBehaviorUpdates(due);
    }

    app.behaviorRunUpdatesChanged.subscribe((run) => {
        app.behaviorRunUpdates = run;
    });

    // ---- emissive
    // Emissive codes scale the emissive of their node's meshes (state.nodeEmissiveScales); the
    // scale also applies to the nodes below it that have no emissive code of their own.

    /** Evaluates the emissive codes (all, or the ones reading the clock) and applies them. */
    function applyBehaviorEmissive(entries = undefined, refreshRows = true) {
        const data = behavior.data;
        if (data === undefined || state.gltf === undefined) {
            return false;
        }
        const results = evaluateEmissive(data, behavior.store, entries ?? data.emissive);
        const scales = new Map();
        if (app.behaviorEmissiveApply) {
            const spread = (nodeIndex, scale) => {
                scales.set(nodeIndex, scale);
                for (const child of state.gltf.nodes[nodeIndex]?.children ?? []) {
                    if (!results.has(child)) {
                        spread(child, scale);
                    }
                }
            };
            for (const [nodeIndex, scale] of results) {
                spread(nodeIndex, scale);
            }
        }
        if (refreshRows) {
            refreshBehaviorEmissiveRows();
        }
        const previous = state.nodeEmissiveScales;
        if (scales.size === previous.size && [...scales].every(([node, scale]) => previous.get(node) === scale)) {
            return false;
        }
        state.nodeEmissiveScales = scales;
        redraw = true;
        return true;
    }

    /** The Emissive sub-tab rows. */
    function refreshBehaviorEmissiveRows() {
        const data = behavior.data;
        if (data === undefined) {
            app.behaviorEmissive = [];
            return;
        }
        app.behaviorEmissive = behavior.emissiveRows.map((row) => {
            const entry = data.emissive[row.id];
            let rowState = "shown";
            let stateTitle = `Lit: emissive x ${formatScale(entry.scale)}`;
            if (entry.node === undefined) {
                rowState = "missing";
                stateTitle = "The node was not found, the code has no effect";
            } else if (!(entry.scale > 0)) {
                rowState = "hidden";
                stateTitle = app.behaviorEmissiveApply ? "Dark: the code is 0" : "The code is 0 (not applied)";
            } else if (!app.behaviorEmissiveApply) {
                stateTitle = `The code gives x ${formatScale(entry.scale)} (not applied)`;
            }
            return {
                ...row,
                state: rowState,
                stateTitle,
                valueText: `x ${formatScale(entry.scale ?? 0)}`,
                codeTitle: `${entry.code}\n= ${entry.value}${entry.error ? "\n⚠ " + entry.error : ""}`
            };
        });
    }

    const formatScale = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/0+$/, ""));

    app.behaviorEmissiveApplyChanged.subscribe((apply) => {
        app.behaviorEmissiveApply = apply;
        applyBehaviorEmissive();
    });

    // ---- animations

    /**
     * Evaluates the animation codes and moves the animations: at once when instant (first
     * evaluation, or no lag), else at their lag in tickBehaviorAnimations.
     */
    function applyBehaviorAnimations(instant, refreshRows = true) {
        const data = behavior.data;
        if (data === undefined) {
            return false;
        }
        evaluateAnimations(data, behavior.store);
        for (const entry of data.animations) {
            if (instant || entry.lag <= 0 || !behavior.frames.has(entry.id)) {
                behavior.frames.set(entry.id, entry.target);
            }
        }
        const changed = showBehaviorFrames(data.animations);
        if (refreshRows) {
            refreshBehaviorAnimationRows();
        }
        return changed;
    }

    /**
     * Sets the frames of the glTF animations the entries drive (frame overrides of the
     * Animations tab). Returns whether something shown moved: e.g. the water of the A380's
     * cabin always flows, also with the cabin hidden.
     */
    function showBehaviorFrames(entries) {
        if (!app.behaviorAnimate || behavior.data === undefined) {
            return false;
        }
        // several codes can drive one animation: the last one counts
        const driving = new Map();
        for (const entry of entries) {
            if (entry.animation !== undefined) {
                driving.set(entry.animation, entry);
            }
        }
        const indices = new Set(state.animationIndices);
        let added = false;
        let changed = false;
        for (const [animation, entry] of driving) {
            const panelEntry = findMsfsAnimation(animation);
            if (panelEntry?.manual) {
                continue; // the Animations tab has priority
            }
            // the code's value runs over the behavior's Length, the sim plays that across the
            // whole glTF animation, whose keyframes may span another range (Length 100, 200 frames)
            let frame = behavior.frames.get(entry.id) ?? 0;
            if (panelEntry !== undefined && entry.length > 0) {
                frame = panelEntry.minFrame + (frame / entry.length) * (panelEntry.maxFrame - panelEntry.minFrame);
            }
            const time = frame / app.msfsFrameRate;
            const active = indices.has(animation);
            if (active && Object.is(state.animationTimeOverrides.get(animation), time)) {
                continue;
            }
            changed ||= isAnimationShown(state.gltf.animations[animation], shownParts);
            if (panelEntry !== undefined) {
                panelEntry.frame = frame;
                panelEntry.active = true;
            }
            state.animationTimeOverrides.set(animation, time);
            if (!active) {
                indices.add(animation);
                added = true;
            }
        }
        if (added) {
            // the last animation wins where several move the same node: the panel's stay last
            const isManual = (index) => findMsfsAnimation(index)?.manual === true;
            const all = [...indices];
            state.animationIndices = [...all.filter((index) => !isManual(index)), ...all.filter(isManual)];
        }
        if (changed) {
            redraw = true;
        }
        return changed;
    }

    /** Back to the rest pose for every animation the behaviors drove (not those moved in the Animations tab). */
    function releaseBehaviorAnimations() {
        const data = behavior.data;
        if (data === undefined || state.gltf === undefined) {
            return;
        }
        const driven = new Set(
            data.animations
                .map((entry) => entry.animation)
                .filter((index) => index !== undefined && !findMsfsAnimation(index)?.manual)
        );
        for (const index of driven) {
            state.animationTimeOverrides.delete(index);
            const panelEntry = findMsfsAnimation(index);
            if (panelEntry !== undefined) {
                panelEntry.active = false;
                panelEntry.frame = panelEntry.minFrame;
            }
        }
        state.animationIndices = state.animationIndices.filter((index) => !driven.has(index));
        redraw = true;
    }

    /** Per frame: the clock, codes that read it, and animations moving at their lag. */
    function tickBehaviorAnimations() {
        const data = behavior.data;
        const now = performance.now();
        const deltaTime = behavior.lastTick === undefined ? 0 : Math.min(0.25, (now - behavior.lastTick) / 1000);
        behavior.lastTick = now;
        if (data === undefined) {
            return false;
        }
        behavior.store.deltaTime = deltaTime;
        behavior.store.time += deltaTime;
        let changed = tickBehaviorUpdates();
        const clockedEmissive = data.emissive.filter((entry) => entry.timeDependent);
        if (clockedEmissive.length > 0) {
            behavior.rowsStale = true;
            changed = applyBehaviorEmissive(clockedEmissive, false) || changed;
        }
        if (!app.behaviorAnimate || data.animations.length === 0) {
            return changed;
        }
        const clocked = data.animations.filter((entry) => entry.timeDependent);
        if (clocked.length > 0) {
            behavior.rowsStale = true;
            evaluateAnimations(data, behavior.store, clocked);
        }
        const moved = [];
        for (const entry of data.animations) {
            const frame = behavior.frames.get(entry.id) ?? entry.target;
            if (frame === entry.target || entry.target === undefined) {
                continue;
            }
            let next = entry.target;
            if (entry.lag > 0 && !entry.timeDependent) {
                const step = entry.lag * deltaTime;
                let distance = entry.target - frame;
                if (entry.wrap && Math.abs(distance) > entry.length / 2) {
                    // the short way round
                    distance -= Math.sign(distance) * entry.length;
                }
                next = Math.abs(distance) <= step ? entry.target : frame + Math.sign(distance) * step;
                if (entry.wrap) {
                    next = ((next % entry.length) + entry.length) % entry.length;
                }
            }
            behavior.frames.set(entry.id, next);
            moved.push(entry);
        }
        if (moved.length === 0) {
            return changed;
        }
        behavior.rowsStale = true;
        return showBehaviorFrames(moved) || changed;
    }

    /** The Animations sub-tab rows. */
    function refreshBehaviorAnimationRows() {
        const data = behavior.data;
        if (data === undefined) {
            app.behaviorAnimations = [];
            return;
        }
        const format = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(1));
        app.behaviorAnimations = behavior.animationRows.map((row) => {
            const entry = data.animations[row.id];
            const frame = behavior.frames.get(entry.id) ?? entry.target ?? 0;
            let rowState = "shown";
            let stateTitle = "At the keyframe of its code";
            if (entry.animation === undefined) {
                rowState = "missing";
                stateTitle = "No glTF animation with this name, the code has no effect";
            } else if (!app.behaviorAnimate) {
                rowState = "hidden";
                stateTitle = "Not applied (Drive animations is off)";
            } else if (findMsfsAnimation(entry.animation)?.manual) {
                rowState = "hidden";
                stateTitle = "Not applied: moved in the Animations tab (reset it there to release it)";
            } else if (Math.abs(frame - entry.target) > 1e-6) {
                rowState = "parent";
                stateTitle = `Moving to keyframe ${format(entry.target)} (lag ${entry.lag})`;
            }
            return {
                ...row,
                state: rowState,
                stateTitle,
                frameText: `${format(frame)} / ${row.length}`,
                codeTitle: `${entry.code}\n= ${entry.value}${entry.error ? "\n⚠ " + entry.error : ""}`
            };
        });
    }

    app.$watch("behaviorSubTab", refreshBehaviorRows);

    app.behaviorVariableChanged.subscribe(({ key, value }) => {
        const variable = app.behaviorVariables.find((entry) => entry.key === key);
        behavior.store.setKey(key, value, variable?.unit ?? "");
        app.behaviorVariables = app.behaviorVariables.map((entry) => (entry.key === key ? { ...entry, value } : entry));
        applyBehaviorVisibility();
        applyBehaviorAnimations(false);
        applyBehaviorEmissive();
    });
    app.behaviorApplyChanged.subscribe((apply) => {
        app.behaviorApply = apply;
        applyBehaviorVisibility();
    });
    app.behaviorAnimateChanged.subscribe((animate) => {
        app.behaviorAnimate = animate;
        if (animate) {
            applyBehaviorAnimations(true);
        } else {
            releaseBehaviorAnimations();
            refreshBehaviorAnimationRows();
        }
    });
    app.behaviorVariablesReset.subscribe(() => {
        resetBehaviorState();
        refreshBehaviorVariables();
        applyBehaviorVisibility();
        applyBehaviorAnimations(false);
        applyBehaviorEmissive();
    });

    /** Component variables (O:): [name of the component, its Map] */
    function behaviorComponentStates() {
        const data = behavior.data;
        const names = new Map();
        for (const entry of [
            ...data.visibility,
            ...data.animations,
            ...data.emissive,
            ...data.interactions,
            ...data.inputEvents.values(),
            ...data.updates
        ]) {
            names.set(entry.componentState, `${entry.itemName}|${entry.componentId}`);
        }
        const keys = uniqueKeys([...names.values()]);
        return [...names.keys()].map((componentState, index) => [keys[index], componentState]);
    }

    /** All variables as right after loading. */
    function resetBehaviorState() {
        behavior.store.values.clear();
        const data = behavior.data;
        if (data !== undefined) {
            behaviorComponentStates().forEach(([, componentState]) => componentState.clear());
            behavior.nextUpdate = new Map();
            runBehaviorUpdates(data.updates.filter((entry) => entry.once), false);
        }
    }
    // ---- interactions
    // While the Behavior tab is open (and "Click parts in the view" is on), a click on a part
    // with a mouse rect runs its callback code: press events, then release events a moment
    // later so momentary buttons move. The wheel over such a part sends WheelUp / WheelDown
    // instead of zooming. Mouse rects are often invisible meshes (_Mouse nodes), which the
    // renderer then lets the picking pass see.

    const behaviorInteractActive = () => app.behaviorOpen && app.behaviorInteract && behavior.data?.interactions.length > 0;

    /** The mouse events a code reacts to ('LeftSingle' scmi ...). */
    const handledEvents = (entry) => {
        entry.handled ??= new Set([...entry.code.matchAll(/'([A-Za-z]+)'/g)].map((match) => match[1].toLowerCase()));
        return entry.handled;
    };
    const ButtonEvents = [
        { press: ["LeftSingle", "Lock"], release: ["LeftRelease", "Unlock"] },
        { press: ["MiddleSingle"], release: ["MiddleRelease"] },
        { press: ["RightSingle"], release: ["RightRelease"] }
    ];
    const eventsOf = (entry, names) => names.filter((name) => handledEvents(entry).has(name.toLowerCase()));

    /** Buttons of an Interactions row: the clicks its code reacts to. */
    function interactionActions(entry) {
        const actions = [];
        const left = eventsOf(entry, ButtonEvents[0].press);
        if (left.length > 0) {
            if (/\(M:Relative[XY]/i.test(entry.code)) {
                // codes that look at where the part was clicked (upper / lower half...)
                actions.push({ label: "click +", title: "Click its upper / right half", events: "left", mouse: 1 });
                actions.push({ label: "click −", title: "Click its lower / left half", events: "left", mouse: -1 });
            } else {
                actions.push({ label: "click", title: `Click it (${left.join(", ")})`, events: "left" });
            }
        }
        if (eventsOf(entry, ["RightSingle"]).length > 0) {
            actions.push({ label: "right", title: "Right click", events: "right" });
        }
        if (eventsOf(entry, ["WheelUp"]).length > 0) {
            actions.push({ label: "▲", title: "Mouse wheel up", events: ["WheelUp"] });
        }
        if (eventsOf(entry, ["WheelDown"]).length > 0) {
            actions.push({ label: "▼", title: "Mouse wheel down", events: ["WheelDown"] });
        }
        return actions;
    }

    /** The interaction of a picked node: its mouse rect node, or the closest one above it. */
    function interactionOfNode(nodeIndex) {
        for (let node = nodeIndex; node !== undefined; node = msfsPackage.parents.get(node)) {
            const entries = behavior.interactionsByNode.get(node);
            if (entries !== undefined) {
                return entries[0];
            }
        }
        return undefined;
    }

    /**
     * M:RelativeX / M:RelativeY: where the part was hit, from its centre, in the view's
     * right / up directions (-1 .. 1 across the part).
     */
    function relativeMouse(entry, position) {
        if (position === undefined || entry.node === undefined) {
            return { relativeX: 0, relativeY: 0 };
        }
        const min = [0, 0, 0];
        const max = [0, 0, 0];
        Msfs.getNodeExtents(state.gltf, entry.node, min, max);
        if (min[0] === Number.POSITIVE_INFINITY) {
            return { relativeX: 0, relativeY: 0 };
        }
        const camera = state.userCamera.getTransformMatrix();
        const delta = [0, 1, 2].map((i) => position[i] - (min[i] + max[i]) / 2);
        const radius = Math.max((max[0] - min[0]) / 2, 1e-6);
        const along = (offset) => (delta[0] * camera[offset] + delta[1] * camera[offset + 1] + delta[2] * camera[offset + 2]) / radius;
        return { relativeX: along(0), relativeY: along(4) };
    }

    /** Runs the code of a mouse rect for some events and applies what it changed. */
    function runInteraction(entry, events, mouse = {}) {
        if (events.length === 0 || behavior.data === undefined) {
            return;
        }
        const result = interact(behavior.data, behavior.store, entry, events, mouse);
        // the Interactions sub-tab lists the variables clicks have set
        const touched = [...result.writes].filter((key) => !app.behaviorTouched.includes(key));
        if (touched.length > 0) {
            app.behaviorTouched = [...app.behaviorTouched, ...touched];
        }
        const part = `${entry.itemName} / ${entry.nodeName} — ${events.join(", ")}`;
        // a release or wheel step that did nothing after the same part's event isn't worth a line
        const quiet = result.log.length === 0 && result.errors.length === 0;
        if (events.length === 1 && events[0] === "LeftDrag" && app.behaviorLog[0]?.part === part) {
            // one line per drag: the latest step replaces the one before
            app.behaviorLog = [{ ...app.behaviorLog[0], lines: result.log, error: result.errors[0] }, ...app.behaviorLog.slice(1)];
        } else if (!(quiet && app.behaviorLog[0]?.part.startsWith(`${entry.itemName} / ${entry.nodeName} — `))) {
            app.behaviorLog = [
                { id: ++behavior.logId, part, lines: result.log, error: result.errors[0] },
                ...app.behaviorLog
            ].slice(0, 30);
        }
        refreshBehaviorHoverText();
        refreshBehaviorVariables();
        applyBehaviorVisibility();
        applyBehaviorAnimations(false);
        applyBehaviorEmissive();
        redraw = true;
    }

    /** A press and, a moment later, the release. */
    function clickInteraction(entry, button, mouse) {
        const events = ButtonEvents[button] ?? ButtonEvents[0];
        runInteraction(entry, eventsOf(entry, events.press), mouse);
        const release = eventsOf(entry, events.release);
        if (release.length > 0) {
            setTimeout(() => {
                if (behavior.data?.interactions[entry.id] === entry) {
                    runInteraction(entry, release, mouse);
                }
            }, 150);
        }
    }

    function behaviorClick(pickingResult, button) {
        const entry = interactionOfNode(pickingResult.node?.gltfObjectIndex);
        if (entry === undefined) {
            return;
        }
        clickInteraction(entry, button, relativeMouse(entry, pickingResult.position));
    }

    app.behaviorInteractionRun.subscribe(({ id, events }) => {
        const entry = behavior.data?.interactions[id];
        const action = app.behaviorInteractions[id]?.actions.find((candidate) => candidate.events === events);
        if (entry === undefined) {
            return;
        }
        if (Array.isArray(events)) {
            runInteraction(entry, eventsOf(entry, events));
        } else {
            const mouse = { relativeX: action?.mouse ?? 0, relativeY: action?.mouse ?? 0 };
            clickInteraction(entry, events === "right" ? 2 : 0, mouse);
        }
    });

    // Holding a part: the press events run on mouse down (LeftSingle, Lock), LeftDrag while
    // the mouse moves (M:RelativeX / Y follow the pointer, in part radii from its centre)
    // and the release events on mouse up (LeftRelease, Unlock), like in the sim. Knobs that
    // keep turning while held do that in their update code.
    uiModel.inputHooks.pointerDown = (event) => {
        if (app.meshToolOpen) {
            return pressMeshBox(event);
        }
        const entry = behavior.hovered;
        if (!behaviorInteractActive() || entry === undefined || behavior.held !== undefined) {
            return false;
        }
        const button = event.button === 1 ? 1 : event.button === 2 ? 2 : 0;
        const press = eventsOf(entry, ButtonEvents[button].press);
        const drag = button === 0 && handledEvents(entry).has("leftdrag");
        if (press.length === 0 && !drag) {
            return false;
        }
        // the part on screen, taken when pressed: the camera doesn't move while it is held
        const screen = partOnScreen(entry);
        const held = { entry, button, screen, drag };
        behavior.held = held;
        runInteraction(entry, press, heldMouse(held, event));
        return true;
    };
    uiModel.inputHooks.pointerMove = (event) => {
        if (app.meshBox !== undefined) {
            app.meshBox = { ...app.meshBox, x1: event.clientX, y1: event.clientY };
            return;
        }
        const held = behavior.held;
        if (held === undefined || !held.drag || behavior.data?.interactions[held.entry.id] !== held.entry) {
            return;
        }
        runInteraction(held.entry, ["LeftDrag"], heldMouse(held, event));
    };
    uiModel.inputHooks.pointerUp = (event) => {
        if (app.meshBox !== undefined) {
            releaseMeshBox();
            return;
        }
        const held = behavior.held;
        behavior.held = undefined;
        if (held === undefined || behavior.data?.interactions[held.entry.id] !== held.entry) {
            return;
        }
        runInteraction(held.entry, eventsOf(held.entry, ButtonEvents[held.button].release), heldMouse(held, event));
    };

    /** M:RelativeX / Y of the pointer: from the part's centre on screen, in part radii (right / up). */
    const heldMouse = (held, event) =>
        held.screen === undefined
            ? { relativeX: 0, relativeY: 0 }
            : {
                  relativeX: (event.clientX - held.screen.x) / held.screen.radius,
                  relativeY: (held.screen.y - event.clientY) / held.screen.radius
              };

    /**
     * The part's centre on screen (client CSS pixels) and half its width in pixels, the units
     * of M:RelativeX / Y (like relativeMouse for a picked position). Undefined behind the camera.
     */
    function partOnScreen(entry) {
        const min = [0, 0, 0];
        const max = [0, 0, 0];
        Msfs.getNodeExtents(state.gltf, entry.node, min, max);
        if (min[0] === Number.POSITIVE_INFINITY) {
            return undefined;
        }
        const camera = state.userCamera.getTransformMatrix();
        const delta = [0, 1, 2].map((i) => (min[i] + max[i]) / 2 - camera[12 + i]);
        const along = (offset) => delta[0] * camera[offset] + delta[1] * camera[offset + 1] + delta[2] * camera[offset + 2];
        const depth = -along(8);
        if (depth <= 1e-6) {
            return undefined;
        }
        const rect = canvas.getBoundingClientRect();
        const focal = rect.height / 2 / Math.tan((state.userCamera.perspective?.yfov ?? Math.PI / 4) / 2);
        return {
            x: rect.left + rect.width / 2 + (along(0) / depth) * focal,
            y: rect.top + rect.height / 2 - (along(4) / depth) * focal,
            radius: Math.max(((max[0] - min[0]) / 2 / depth) * focal, 2)
        };
    }

    // The wheel over a clickable part runs its code (no zoom).
    uiModel.inputHooks.wheel = (event) => {
        const entry = behavior.hovered;
        if (!behaviorInteractActive() || entry === undefined || event.deltaY === 0) {
            return false;
        }
        const events = eventsOf(entry, [event.deltaY < 0 ? "WheelUp" : "WheelDown"]);
        if (events.length === 0) {
            return false;
        }
        runInteraction(entry, events);
        return true;
    };

    // Hover: picked once the cursor rests (a hover pick draws the scene again, which costs
    // as much as a frame on large packages), and cleared as soon as it moves.
    function behaviorHoverAt(position) {
        clearTimeout(behavior.hoverTimer);
        state.hoverPositions[0].x = undefined;
        state.hoverPositions[0].y = undefined;
        if (position.x === undefined || position.y === undefined) {
            setBehaviorHover(undefined);
            return;
        }
        behavior.hoverTimer = setTimeout(() => {
            const devicePixelRatio = window.devicePixelRatio || 1;
            state.hoverPositions[0].x = Math.floor(position.x * devicePixelRatio);
            state.hoverPositions[0].y = Math.floor(position.y * devicePixelRatio);
            redraw = true;
        }, 80);
    }
    state.hoverCallback = (pickingResult) => {
        // one pick per rest
        state.hoverPositions[0].x = undefined;
        state.hoverPositions[0].y = undefined;
        if (behaviorInteractActive() && behavior.held === undefined) {
            setBehaviorHover(interactionOfNode(pickingResult.node?.gltfObjectIndex));
        }
    };

    function setBehaviorHover(entry) {
        if (behavior.hovered === entry) {
            return;
        }
        behavior.hovered = entry;
        canvas.style.cursor = entry !== undefined ? "pointer" : "";
        refreshBehaviorHoverText();
        highlights.behaviorNodes = entry === undefined ? new Set() : interactionHighlight(entry);
        refreshHighlights();
    }

    function refreshBehaviorHoverText() {
        const entry = behavior.hovered;
        const tooltip = entry?.tooltip ? formatTooltip(entry.tooltip, behavior.data, behavior.store, entry) : "";
        app.behaviorHover = entry === undefined ? "" : `${entry.itemName} / ${entry.nodeName}${tooltip ? " — " + tooltip : ""}`;
    }

    /** What moves when the part is clicked: the animations of its component, else the part. */
    function interactionHighlight(entry) {
        const indices = new Set(
            behavior.data.animations
                .filter((animation) => animation.componentState === entry.componentState && animation.animation !== undefined)
                .map((animation) => animation.animation)
        );
        const nodes = getAnimatedTargets(state.gltf, app.msfsAnimations.filter((animation) => indices.has(animation.index))).nodes;
        if (entry.highlightNode !== undefined) {
            for (const index of collectSubtree(state.gltf, entry.highlightNode)) {
                nodes.add(index);
            }
        }
        return nodes;
    }

    /**
     * While parts are clicked, only mouse rects can be picked (like in the sim, where other
     * geometry doesn't stop the mouse): their nodes and what is below them, invisible meshes too.
     */
    function refreshPickableMouseRects() {
        const active = behaviorInteractActive();
        state.enableHover = active;
        let nodes = undefined;
        if (active) {
            nodes = new Set();
            for (const node of behavior.interactionsByNode.keys()) {
                for (const index of collectSubtree(state.gltf, node)) {
                    nodes.add(index);
                }
            }
        }
        state.pickingNodeIndices = nodes;
        if (!active) {
            clearTimeout(behavior.hoverTimer);
            state.hoverPositions[0].x = undefined;
            state.hoverPositions[0].y = undefined;
            setBehaviorHover(undefined);
        }
        redraw = true;
    }
    app.$watch(() => behaviorInteractActive(), refreshPickableMouseRects);
    app.behaviorInteractChanged.subscribe((enabled) => {
        app.behaviorInteract = enabled;
    });

    // a different livery reloads the shown preset with it
    app.packageLiveryChanged.subscribe((id) => {
        app.selectedPackageLivery = id;
        const preset = app.selectedPackagePreset;
        if (preset !== "" && [app.loadedPackagePreset, msfsPackage.loadingPreset].includes(preset)) {
            loadPreset(preset);
        }
    });
    app.packageTextureFoldersFirstChanged.subscribe((foldersFirst) => {
        app.packageTextureFoldersFirst = foldersFirst;
        loadPreset(app.loadedPackagePreset, loadedLiveryId());
    });
    // Liveries of other packages. The classic folder dialog, because showDirectoryPicker hides
    // .cfg files.
    app.packageAddLiveries.subscribe(() => {
        const input = document.createElement("input");
        input.type = "file";
        input.webkitdirectory = true;
        input.addEventListener("change", () => {
            const entries = [...input.files].map((file) => [file.webkitRelativePath, file]);
            addPackageLiveries(entries).catch((error) => {
                console.error("Adding liveries failed", error);
                app.error(`The liveries could not be added: ${error?.message ?? error}`, 10000);
            });
        });
        input.click();
    });
    async function addPackageLiveries(entries) {
        const preset = presetById(app.selectedPackagePreset);
        if (entries.length === 0 || preset === undefined) {
            return;
        }
        const isLoaded = preset.id === app.loadedPackagePreset;
        const folder = entries[0][0].split("/")[0];
        const { added, unbuilt, builtInstead, otherAircraft } = addLiveries(preset, entries);
        if (added.length === 0) {
            app.packageLiveryNote =
                otherAircraft.length > 0
                    ? `The liveries in ${folder} are for ${otherAircraft.join(", ")}, not for ${preset.simObject.split("/").pop()}.`
                    : `No liveries found in ${folder}. Choose a livery package or a folder with several of them.`;
            return;
        }
        const ids = new Set(added.map((id) => id.toLowerCase()));
        const all = await findLiveries(preset, isLoaded ? msfsPackage.items : await preparedTree(preset));
        const liveries = all.filter((livery) => ids.has(livery.id.toLowerCase()));
        if (preset.id !== app.selectedPackagePreset) {
            return; // another one was chosen meanwhile, with its own list
        }
        const available = liveries.filter((livery) => livery.available);
        const others = liveries.filter((livery) => !livery.available);
        const notes = [];
        if (available.length > 0) {
            notes.push(`Added ${available.length} ${available.length === 1 ? "livery" : "liveries"} from ${folder}.`);
        }
        if (others.length > 0) {
            const names = others.slice(0, 5).map((livery) => `${livery.title} (${livery.missingTags.join(", ")})`);
            notes.push(
                "For other presets, listed when you load one with the tag in brackets: " +
                    `${names.join("; ")}${others.length > names.length ? "; …" : ""}.`
            );
        }
        if (unbuilt.length > 0) {
            notes.push(`Not built yet, shown from the sources: ${unbuilt.join(", ")}. Add the folder again after changing files.`);
        }
        if (builtInstead.length > 0) {
            notes.push(`The built version is shown of: ${builtInstead.join(", ")}. Choose the project's PackageSources folder to see the sources.`);
        }
        app.packageLiveryNote = notes.join(" ");
        if (available.length > 0) {
            showLiveries(all.filter((livery) => livery.available), available[0]);
            app.packageLiveryChanged.next(available[0].id); // loads it, if the preset is loaded
        }
    }
    function openPackageUrl(url) {
        msfsPackage.scannedCount = undefined;
        msfsPackage.scannedFiles = undefined;
        releaseVirtualFiles();
        openPackages(() => PackageFiles.fromUrl(url), url, { url });
    }
    /** What the listed files of a folder are, after telling about folders that can't be read. */
    function packagesInFolder(entries, name) {
        msfsPackage.scannedCount = entries.length;
        msfsPackage.scannedFiles = entries.map(([path]) => path);
        const { failedFolders } = entries;
        if (entries.length === 0 && failedFolders.length > 0) {
            throw new Error(`The folder ${name} can't be read. It may have been moved, renamed or deleted.`);
        }
        if (failedFolders.length > 0) {
            app.warn(`${failedFolders.length} folders could not be read: ${failedFolders.slice(0, 3).join("; ")}`);
        }
        return PackageFiles.fromFiles(entries, name);
    }
    /** A folder chosen in the desktop app, which serves its files under the URL. */
    function openServedFolder({ url, path }) {
        const name = path.split("\\").findLast((part) => part !== "");
        msfsPackage.cfgBlocked = false;
        releaseVirtualFiles();
        openPackages(async () => packagesInFolder(await listServedFolder(url), name), name, { url, path });
    }
    /** @param {Array<[string, File]>} [files] the same folder's files, if .cfg files could be read */
    function openPackageFolder(handle, files) {
        msfsPackage.folder = handle;
        releaseVirtualFiles();
        openPackages(async () => {
            const entries = await scanDirectory(handle, (count) => {
                app.packageStatus = `Listing files… ${count}`;
            });
            if (entries.cfgHidden) {
                const configs = files === undefined ? await recentPackages.configsOf(handle) : await copyConfigs(files);
                const listed = new Set(entries.map(([path]) => path.toLowerCase()));
                const added = (configs?.files ?? []).filter(([path]) => !listed.has(path.toLowerCase()));
                entries.push(...added.map(([path, content]) => [path, new File([content], path.split("/").pop())]));
                entries.cfgProbed += added.length;
                if (added.length > 0 && configs.layout !== (await layoutStamp(entries))) {
                    app.warn(
                        `${handle.name} has changed since its .cfg files were saved. ` +
                            "If something is missing or wrong, drop the folder onto the view once to update them."
                    );
                }
            }
            msfsPackage.cfgBlocked = entries.cfgHidden && entries.cfgProbed === 0;
            return packagesInFolder(entries, handle.name);
        }, handle.name, { handle, files });
    }
    /** Paths relative to the folder: without its own name in front. */
    const insideFolder = (files) => files.map(([path, file]) => [path.substring(path.indexOf("/") + 1), file]);
    // Another dialog for the folder just opened: this one can read .cfg files, but gives no
    // handle to open the folder again.
    app.packageReadConfigs.subscribe(() => {
        const handle = msfsPackage.folder;
        const input = document.createElement("input");
        input.type = "file";
        input.webkitdirectory = true;
        input.addEventListener("change", () => {
            const files = [...input.files].map((file) => [file.webkitRelativePath, file]);
            const name = files[0]?.[0].split("/")[0];
            if (name !== handle.name) {
                app.packageError = `Choose the folder ${handle.name}${name ? `, not ${name}` : ""}.`;
                return;
            }
            openPackageFolder(handle, insideFolder(files));
        });
        input.click();
    });
    app.packageOpenUrl.subscribe((url) => {
        if (url.trim() !== "") {
            openPackageUrl(url.trim());
        }
    });
    // The browser may ask for access again, which needs the click's user activation: no await
    // before it.
    app.packageOpenRecent.subscribe(async ({ name, url, handle, path }) => {
        app.loadMode = "package";
        if (path !== undefined) {
            openServedFolder({ url, path });
            return;
        }
        if (url !== undefined) {
            app.packageUrl = url;
            openPackageUrl(url);
            return;
        }
        try {
            if ((await handle.requestPermission({ mode: "read" })) === "granted") {
                openPackageFolder(handle);
            } else {
                app.packageError = `The browser may not read the folder ${name}. Click it again and allow access.`;
            }
        } catch (error) {
            app.packageError = `The folder ${name} could not be opened: ${error?.message ?? error}`;
        }
    });
    app.packageRemoveRecent.subscribe((entry) => recentPackages.remove(entry));
    // The folder picker needs the click's user activation: no await before it.
    app.packageOpenFolder.subscribe(async () => {
        if (isDesktopApp) {
            const folder = await chooseFolder();
            if (folder !== undefined) {
                openServedFolder(folder);
            }
            return;
        }
        const picked = window.showDirectoryPicker({ id: "msfsPackage", mode: "read" });
        picked.then(
            (handle) => openPackageFolder(handle),
            (error) => {
                if (error?.name !== "AbortError") {
                    app.packageError = `The folder could not be opened: ${error?.message ?? error}`;
                }
            }
        );
    });
    uiModel.droppedPackage.subscribe((files) => {
        const entries = files.map(([path, file]) => [path.replaceAll("\\", "/").replace(/^\//, ""), file]);
        const top = entries[0]?.[0].split("/")[0] ?? "dropped files";
        msfsPackage.scannedCount = entries.length;
        msfsPackage.scannedFiles = entries.map(([path]) => path);
        msfsPackage.cfgBlocked = false;
        releaseVirtualFiles();
        openPackages(async () => PackageFiles.fromFiles(entries, top), top, files.folder?.then((handle) => ({ handle, files: insideFolder(entries) })));
    });
    {
        const packageParam = new URLSearchParams(window.location.search).get("package");
        if (packageParam !== null) {
            app.loadMode = "package";
            app.packageUrl = packageParam;
            openPackages(() => PackageFiles.fromUrl(packageParam), packageParam, { url: packageParam }, true);
        }
    }

    // Tinted nodes and materials come from several tabs; only the open tab's tint is shown.
    // Selections are kept, so the tint comes back when the tab is opened again.
    const highlights = {
        inspectorNodes: new Set(),
        animationNodes: new Set(),
        behaviorNodes: new Set(), // the clickable part under the cursor (Behavior tab)
        materialsMaterials: new Set(),
        animationMaterials: new Set(),
        meshNodes: new Set()
    };
    function refreshHighlights() {
        const empty = new Set();
        state.highlightedNodeIndices = new Set([
            ...(app.inspectorOpen ? highlights.inspectorNodes : empty),
            ...(app.animationsOpen ? highlights.animationNodes : empty),
            ...(app.behaviorOpen ? highlights.behaviorNodes : empty),
            ...(app.meshToolOpen ? highlights.meshNodes : empty)
        ]);
        state.highlightedMaterialIndices = new Set([
            ...(app.materialsOpen ? highlights.materialsMaterials : empty),
            ...(app.animationsOpen ? highlights.animationMaterials : empty)
        ]);
        redraw = true;
    }
    app.$watch(() => [app.inspectorOpen, app.materialsOpen, app.animationsOpen, app.behaviorOpen].join(), refreshHighlights);

    // Inspector: the selected node (and its subtree) is tinted in the view. While the tab is
    // open, clicking the model selects the part under the cursor; clicking empty space clears it.
    function setupInspector(gltf, sceneIndex) {
        app.inspectorNodes = buildNodeTree(gltf, sceneIndex);
        app.inspectorMaterialSummary = getMsfsMaterialSummary(gltf);
        app.inspectorFilter = "";
        const expanded = {};
        for (const row of app.inspectorNodes) {
            expanded[row.index] = row.depth < 1;
        }
        app.inspectorExpanded = expanded;
        selectInspectorNode(undefined);
    }

    function selectInspectorNode(index) {
        app.inspectorSelected = index;
        if (index === undefined || state.gltf?.nodes[index] === undefined) {
            app.inspectorSelected = undefined;
            app.inspectorDetails = [];
            highlights.inspectorNodes = new Set();
        } else {
            app.inspectorDetails = getNodeDetails(state.gltf, index);
            highlights.inspectorNodes = collectSubtree(state.gltf, index);
        }
        refreshHighlights();
    }

    uiModel.inspectorSelection.subscribe((index) => selectInspectorNode(index));

    // Highlight colour (Display tab): the picker gives sRGB, the shader blends in linear space.
    // Remembered per browser; storage may be unavailable (private mode), so it is optional.
    const HighlightStorageKey = "highlight";
    const LegacyHighlightStorageKey = "inspectorHighlight";
    const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const applyHighlight = ({ color, strength }) => {
        const match = /^#([0-9a-f]{6})$/i.exec(color ?? "");
        if (!match || !(strength >= 0 && strength <= 1)) {
            return false;
        }
        const value = parseInt(match[1], 16);
        state.renderingParameters.highlightColor = [16, 8, 0].map((shift) =>
            srgbToLinear(((value >> shift) & 0xff) / 255)
        );
        state.renderingParameters.highlightStrength = strength;
        app.highlightColor = color.toLowerCase();
        app.highlightStrength = strength;
        return true;
    };
    try {
        const stored =
            window.localStorage.getItem(HighlightStorageKey) ??
            window.localStorage.getItem(LegacyHighlightStorageKey);
        applyHighlight(JSON.parse(stored) ?? {});
    } catch {
        // keep the default highlight
    }
    uiModel.highlight.subscribe((highlight) => {
        if (!applyHighlight(highlight)) {
            return;
        }
        try {
            window.localStorage.setItem(HighlightStorageKey, JSON.stringify(highlight));
        } catch {
            // not remembered, still applied
        }
    });
    listenForRedraw(uiModel.highlight);

    uiModel.inspectorFocus.subscribe((index) => {
        if (state.gltf === undefined || state.cameraNodeIndex !== undefined) {
            return;
        }
        state.userCamera.focusOnNode(state.gltf, index);
        redraw = true;
    });

    // Ctrl/Cmd/Shift held on the last viewport click (see uiModel.selection)
    let selectionAdditive = false;
    // Alt held on the last viewport click
    let selectionHide = false;
    // mouse button of the last viewport click (0 left, 1 middle, 2 right)
    let selectionButton = 0;
    let ignoreNextPick = false; // see setupMeshTool
    state.selectionCallback = (pickingResult) => {
        if (ignoreNextPick) {
            ignoreNextPick = false;
            return;
        }
        if (behaviorInteractActive()) {
            behaviorClick(pickingResult, selectionButton);
            return;
        }
        // the other tabs select with the left button only
        if (selectionButton !== 0) {
            return;
        }
        if (app.animationsOpen && app.msfsAnimationMode) {
            const nodeIndex = pickingResult.node?.gltfObjectIndex;
            if (nodeIndex === undefined) {
                // A click into empty space clears the selection, unless it was meant to add.
                if (!selectionAdditive) {
                    selectMsfsAnimations([]);
                }
                return;
            }
            const found = findAnimationsForNode(state.gltf, app.msfsAnimations, nodeIndex);
            const name = state.gltf.nodes[nodeIndex].name ?? `Node ${nodeIndex}`;
            if (selectionAdditive) {
                // Add the part's animations; Ctrl-clicking a part whose animations are all
                // selected already removes them again.
                const current = app.msfsAnimationSelected;
                const allSelected = found.length > 0 && found.every((index) => current.includes(index));
                selectMsfsAnimations(
                    allSelected
                        ? current.filter((index) => !found.includes(index))
                        : [...current, ...found.filter((index) => !current.includes(index))]
                );
            } else {
                selectMsfsAnimations(found);
            }
            app.msfsAnimationPickInfo = found.length === 0 ? `No animation moves ${name}.` : "";
            if (found.length > 0) {
                app.revealMsfsAnimations(found);
            }
            return;
        }
        if (app.meshToolOpen) {
            pickMeshPart(pickingResult);
            return;
        }
        if (app.materialsOpen) {
            const mesh = state.gltf.meshes[pickingResult.node?.mesh];
            const material = mesh?.primitives[pickingResult.primitiveIndex]?.material;
            // Alt-click hides the part's material; the selection stays as it is.
            if (selectionHide) {
                if (material !== undefined) {
                    setHiddenMaterials([...app.materialsHidden, material]);
                }
                return;
            }
            // While isolated, a click next to the part should not bring everything back.
            if (material === undefined && app.materialIsolate) {
                return;
            }
            selectMaterial(material);
            if (material !== undefined) {
                app.revealMaterial(material);
            }
            return;
        }
        if (!app.inspectorOpen) {
            return;
        }
        const index = pickingResult.node?.gltfObjectIndex;
        selectInspectorNode(index);
        if (index !== undefined) {
            app.revealInspectorNode(index);
        }
    };

    // Materials tab: the selected material's parts are tinted (or shown alone), its textures are
    // read back from the GPU for thumbnails and the texture viewer, and it can be edited like the
    // 3ds Max MSFS material (logic/msfs_material_model.js): every change is written back to glTF
    // material JSON and replaces the material in the renderer; Save writes the edited materials
    // into their files (logic/material_save.js).
    const materialDocs = new Map(); // material index -> { model, changed: Set } of edited materials
    let materialEditQueue = Promise.resolve();
    let materialSlots = []; // [{slot, bound}] of the selected material; bound is the renderer's textureInfo
    let materialUsage = new Map();
    let thumbnails = new Map(); // texture index -> data URL, for the loaded glTF

    function setupMaterials(gltf) {
        materialDocs.clear();
        app.materialEditedCount = 0;
        thumbnails = new Map();
        materialUsage = getMaterialUsage(gltf);
        // MSFS packages: group by the entry (sub model) a material comes from, in tree order
        const order = new Map(flattenTree(msfsPackage.items).map(({ item }, index) => [item.id, index]));
        const groupOf = (material) => {
            const item = msfsPackage.byId.get(material.extras?.msfsPackageItem);
            if (item === undefined) {
                return undefined;
            }
            const names = [];
            for (let entry = item; entry !== undefined; entry = entry.parent) {
                // attachments are often named like the models (e.g. a cabin called "Interior")
                names.unshift(entry.kind === "model" ? `${entry.name} (model)` : entry.name);
            }
            return { key: item.id, label: names.join(" › "), order: order.get(item.id) ?? 0 };
        };
        const isMsfs = isMsfsGltf(gltf);
        const typeOf = (index) => {
            const json = gltf.sourceMaterialsJson?.[index];
            return json && detectMaterialType(json, isMsfs); // none: the renderer's default material
        };
        app.materialsList = buildMaterialList(gltf, groupOf, typeOf);
        app.materialsCollapsed = {};
        refreshShownParts();
        app.materialsFilter = "";
        app.materialEditedCount = 0;
        setHiddenMaterials([]);
        closeTextureViewer();
        selectMaterial(undefined);
    }

    /** Nodes and materials of the parts not hidden with KHR_node_visibility (MSFS package toggles). */
    function refreshShownParts() {
        shownParts =
            state.gltf === undefined
                ? { materials: new Set(), nodes: new Set() }
                : getShownParts(state.gltf, state.sceneIndex ?? 0);
        app.materialsShown = [...shownParts.materials];
        refreshPainterSummary();
    }

    let painterSummaryTimer = undefined;
    /** What the Painter export would contain, once the changes to the shown parts settled. */
    function refreshPainterSummary() {
        clearTimeout(painterSummaryTimer);
        painterSummaryTimer = setTimeout(() => {
            const loaded = state.gltf !== undefined && state.gltf !== emptyGltf;
            app.painterSummary = loaded ? view.summarizePainterGlb(state) : undefined;
        }, 300);
    }

    function setHiddenMaterials(indices) {
        app.materialsHidden = [...new Set(indices)];
        // A new set each time: the renderer rebuilds its draw lists when the reference changes.
        state.hiddenMaterialIndices = new Set(app.materialsHidden);
        refreshPainterSummary();
        redraw = true;
    }

    function pixelsToDataUrl({ width, height, pixels }) {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").putImageData(new ImageData(pixels, width, height), 0, 0);
        return canvas.toDataURL();
    }

    function getThumbnail(textureIndex) {
        if (textureIndex === undefined) {
            return undefined;
        }
        if (!thumbnails.has(textureIndex)) {
            const result = view.readTexture(state, textureIndex, 128);
            thumbnails.set(textureIndex, result === undefined ? undefined : pixelsToDataUrl(result));
        }
        return thumbnails.get(textureIndex);
    }

    function applyMaterialView() {
        const index = app.materialsSelected;
        highlights.materialsMaterials = index !== undefined && app.materialHighlight ? new Set([index]) : new Set();
        // A new set each time: the renderer rebuilds its draw lists when the reference changes.
        state.isolatedMaterialIndices =
            index !== undefined && app.materialIsolate ? new Set([index]) : undefined;
        refreshHighlights();
    }

    function refreshMaterialDetails() {
        const index = app.materialsSelected;
        const gltf = state.gltf;
        materialSlots = getMaterialTextureSlots(gltf, index);
        app.materialTextures = materialSlots.map(({ slot }) => ({ ...slot, thumbnail: getThumbnail(slot.textureIndex) }));
        app.materialEditor = buildEditorFor(index);
        app.materialEdited =
            (materialDocs.get(index)?.changed.size ?? 0) > 0 || materialSlots.some(({ slot }) => slot.status === "off");
        app.materialEditedCount = [...materialDocs.values()].filter((doc) => doc.changed.size > 0).length;
        const material = gltf.materials[index];
        const otherExtensions = Object.keys(material.extensions ?? {}).filter((name) => !name.startsWith("ASOBO_"));
        const info = [...(materialSections(gltf, index)[0]?.rows ?? [])];
        if (material.alphaMode === "MASK") {
            info.splice(1, 0, ["Alpha cutoff", String(material.alphaCutoff)]);
        }
        if (otherExtensions.length > 0) {
            info.push(["Extensions", otherExtensions.join(", ")]);
        }
        app.materialInfo = info;
        app.materialUsers = [...(materialUsage.get(index) ?? new Map())].map(([nodeIndex, primitives]) => ({
            nodeIndex,
            name: nodeTitle(gltf.nodes[nodeIndex], nodeIndex),
            primitives: primitives.length
        }));
    }

    function selectMaterial(index) {
        if (index !== undefined && state.gltf?.materials[index] === undefined) {
            index = undefined;
        }
        app.materialsSelected = index;
        if (index === undefined) {
            materialSlots = [];
            app.materialTextures = [];
            app.materialEditor = undefined;
            app.materialUsers = [];
            app.materialInfo = [];
            app.materialEdited = false;
        } else {
            refreshMaterialDetails();
        }
        applyMaterialView();
    }

    uiModel.materialSelection.subscribe((index) => selectMaterial(index));
    uiModel.materialView.subscribe(() => applyMaterialView());
    uiModel.materialHidden.subscribe((indices) => setHiddenMaterials(indices));

    const isMsfsGltf = (gltf) =>
        (gltf.extensionsUsed ?? []).some((name) => name.startsWith("ASOBO_")) ||
        gltf.asset?.extensions?.ASOBO_normal_map_convention !== undefined;
    // the material as loaded (package: with the viewer's extras, livery tint)
    const loadedMaterialJson = (index) => state.gltf?.sourceMaterialsJson?.[index];
    const materialModel = (index) =>
        materialDocs.get(index)?.model ?? readMaterial(loadedMaterialJson(index), isMsfsGltf(state.gltf));

    /** The material's type in the list, after an edit. */
    function refreshMaterialType(index) {
        if (isMsfsGltf(state.gltf)) {
            app.materialsList.find((row) => row.index === index).type = materialModel(index).type;
        }
    }

    // Package materials can only use textures of their own file (saving maps the indices back).
    function sourceTexturesOf(index) {
        const path = loadedMaterialJson(index)?.extras?.msfsSource?.path;
        return path === undefined ? undefined : msfsPackage.sourceTextures?.[path];
    }
    function textureLabel(textureIndex) {
        const texture = state.gltf.textures[textureIndex];
        const image = state.gltf.images[texture?.source];
        const uri = typeof image?.uri === "string" ? decodeURIComponent(image.uri.split(/[\\/]/).pop()) : undefined;
        return uri ?? image?.name ?? texture?.name ?? `texture ${textureIndex}`;
    }
    function buildEditorFor(index) {
        if (loadedMaterialJson(index) === undefined) {
            return undefined; // the renderer's default material
        }
        const gltf = state.gltf;
        const fileTextures = sourceTexturesOf(index);
        const indices = fileTextures ? [...new Set(fileTextures)] : gltf.textures.map((_, i) => i);
        const isLeftOut = (i) => gltf.images[gltf.textures[i]?.source]?.extras?.leftOut; // see leaveOutHidden
        const textureChoices = indices
            .filter((textureIndex) => !isLeftOut(textureIndex))
            .map((textureIndex) => ({ index: textureIndex, label: textureLabel(textureIndex) }))
            .sort((a, b) => a.label.localeCompare(b.label));
        const describeTexture = (textureIndex) => {
            const slot = materialSlots.find((entry) => entry.slot.textureIndex === textureIndex)?.slot;
            const image = gltf.images[gltf.textures[textureIndex]?.source];
            return {
                file: textureLabel(textureIndex),
                thumbnail: image?.isLoaded() ? getThumbnail(textureIndex) : undefined,
                status: slot?.status ?? (image?.isLoaded() ? "ok" : "missing"),
                viewerId: slot?.id,
                rows: slot?.rows
            };
        };
        return buildMaterialEditor(materialModel(index), {
            msfs: isMsfsGltf(gltf),
            changed: materialDocs.get(index)?.changed,
            describeTexture,
            textureChoices
        });
    }

    // Applies an edit to the selected material: model -> glTF JSON -> renderer. Edits run one
    // after the other (replacing a material may upload textures).
    function editSelectedMaterial(edit) {
        const index = app.materialsSelected;
        if (index === undefined || loadedMaterialJson(index) === undefined) {
            return;
        }
        workspaceEdited = true;
        materialEditQueue = materialEditQueue.then(async () => {
            let doc = materialDocs.get(index);
            if (doc === undefined) {
                // original: the material as loaded, to tell which edits are still changes
                doc = { model: materialModel(index), original: materialModel(index), changed: new Set() };
                materialDocs.set(index, doc);
            }
            edit(doc.model);
            doc.changed = changedKeys(doc.model, doc.original);
            await view.replaceMaterial(state, index, writeMaterial(doc.model));
            materialUsage = getMaterialUsage(state.gltf);
            refreshMaterialType(index);
            if (app.materialsSelected === index) {
                refreshMaterialDetails();
            }
            redraw = true;
        }).catch((error) => {
            console.error("Editing the material failed", error);
            app.error(`Editing the material failed: ${error?.message ?? error}`);
        });
    }

    app.materialParamChanged.subscribe(({ param, value }) =>
        editSelectedMaterial((model) => setMaterialParam(model, param, value))
    );
    app.materialTypeChanged.subscribe((type) => editSelectedMaterial((model) => setMaterialType(model, type)));
    app.materialTextureAssigned.subscribe(({ slot, textureIndex }) =>
        editSelectedMaterial((model) => setMaterialTexture(model, slot, textureIndex))
    );

    // Saving: the edited materials into their files, diff based (materialForSource)
    async function readModelFile(path) {
        if (loadedModelSource?.package) {
            return await msfsPackage.presetFiles.text(path);
        }
        const mainFile = loadedModelSource?.mainFile;
        const file = Array.isArray(mainFile) ? mainFile[1] : mainFile;
        if (typeof file === "string") {
            const response = await fetch(file);
            if (!response.ok) throw new Error(`${file}: ${response.status}`);
            return await response.text();
        }
        return await file.text();
    }
    function modelFileName() {
        const mainFile = loadedModelSource?.mainFile;
        if (Array.isArray(mainFile)) return mainFile[0].split("/").pop();
        if (typeof mainFile === "string") return decodeURIComponent(mainFile.split(/[?#]/)[0].split("/").pop());
        return mainFile?.name ?? "model.gltf";
    }
    function shownModelName() {
        const preset = loadedModelSource?.package && app.packagePresets.find((p) => p.id === app.loadedPackagePreset);
        return preset?.title ?? modelFileName().replace(/\.(gltf|glb)$/i, "");
    }
    const exportName = () => shownModelName().replace(/[\\/:*?"<>|]+/g, "_");
    /**
     * Downloads a GLB export of what the view shows.
     * @param {string} statusKey app property showing the progress
     * @param {string} suffix appended to the model's name in the file name
     * @param {(onProgress) => Promise<{blob, warnings}>} write
     * @param {() => string} [details] added to the final status
     */
    async function exportShownModel(statusKey, suffix, write, details = () => ".") {
        if (app.exporting) {
            return;
        }
        if (state.gltf === undefined || state.gltf === emptyGltf) {
            app.warn("Load a model first.");
            return;
        }
        const baseName = exportName();
        app.exporting = true;
        app[statusKey] = "Exporting…";
        try {
            const { blob, warnings } = await write(({ done, total }) => {
                app[statusKey] = `Writing textures: ${done} / ${total}`;
            });
            const fileName = `${baseName}${suffix}.glb`;
            const url = URL.createObjectURL(blob);
            downloadDataURL(fileName, url);
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            app[statusKey] = `Exported ${fileName} (${(blob.size / 2 ** 20).toFixed(1)} MB)${details()}`;
            warnings.forEach((warning) => app.warn(warning));
        } catch (error) {
            console.error(error);
            app[statusKey] = "";
            app.error(`Export failed: ${error?.message ?? error}`);
        } finally {
            app.exporting = false;
        }
    }

    // Export for Blender: a standard GLB (see GltfView.exportGlb)
    app.exportGlbRequested.subscribe((maxTextureSize) => {
        let drivers = new Map();
        exportShownModel(
            "exportStatus",
            "",
            async (onProgress) => {
                // which X-Plane dataref drives each behavior animation (see xplane_datarefs.js)
                if (behavior.data !== undefined) {
                    drivers = xplaneAnimationDrivers(behavior.data, state.gltf);
                }
                return await view.exportGlb(state, {
                    maxTextureSize,
                    onProgress,
                    animationExtras: (index) => (drivers.has(index) ? { xplane: drivers.get(index) } : undefined)
                });
            },
            () => (drivers.size > 0 ? `, ${drivers.size} animations with X-Plane datarefs.` : ".")
        );
    });

    // Export for Substance 3D Painter (see GltfView.exportPainterGlb). The UDIMs are kept per model.
    const painterUdimsKey = () => `painterUdims:${shownModelName()}`;
    // The workspace is a browser tab of its own (logic/painter_workspace.js). Opening it again
    // reloads that tab, which then asks for what is shown now.
    let workspaceEdited = false; // what a reload would lose
    app.painterWorkspaceOpened.subscribe(() => {
        const workspace = window.open(location.pathname + WorkspaceQuery, "msfsPainterWorkspace");
        if (workspace === null) {
            app.error("The browser blocked the new tab. Allow pop-ups for this page and try again.", 10000);
            return;
        }
        workspace.focus();
    });
    if (app.workspace === undefined) {
        serveWorkspace(readWorkspaceModel);
    }

    /** What the workspace gets: the shown model and how it is shown. */
    async function readWorkspaceModel() {
        if (app.loadingComponent !== undefined || state.gltf === undefined || state.gltf === emptyGltf) {
            throw new Error("The viewer tab shows no model yet. Load one there, then reload this page.");
        }
        await materialEditQueue;
        const shown = {
            ...readShown(view, state),
            settings: readViewSettings(),
            camera: readCamera(),
            maxTextureSize: app.maxTextureSize,
            materialEdits: [...materialDocs]
                .filter(([, doc]) => doc.changed.size > 0)
                .map(([index, doc]) => [index, writeMaterial(doc.model)])
        };
        if (!loadedModelSource.package) {
            const { mainFile, additionalFiles } = loadedModelSource;
            return { shown, source: { mainFile, additionalFiles } };
        }
        const { preset, items, livery, presetTextures: textures, sourceTextures, objectUrl } = msfsPackage;
        const { id, title, group, modular } = app.packagePresets.find((entry) => entry.id === app.loadedPackagePreset);
        return {
            shown,
            package: {
                preset,
                items,
                livery,
                presetTextures: textures,
                sourceTextures,
                files: localFiles(),
                json: await (await fetch(objectUrl)).blob(),
                listed: { id, title, group, modular },
                foldersFirst: app.packageTextureFoldersFirst
            }
        };
    }

    /** In the workspace: loads the viewer tab's model without its hidden parts. */
    async function loadWorkspaceModel() {
        uiModel.goToLoadingState();
        try {
            const model = await requestModel();
            applyMaxTextureSize(model.shown.maxTextureSize);
            if (model.package === undefined) {
                uiModel.packageModels.next({ ...model.source, workspace: model.shown });
                return;
            }
            const { files, json: blob, listed, foldersFirst, ...assembled } = model.package;
            PackageFiles.adopt(assembled.preset.files, files);
            const json = JSON.parse(await blob.text());
            const workspace = leaveOutHidden(json, model.shown);
            Object.assign(msfsPackage, assembled, {
                presetFiles: assembled.preset.files,
                byId: new Map(flattenTree(assembled.items).map(({ item }) => [item.id, item])),
                objectUrl: URL.createObjectURL(new Blob([JSON.stringify(json)], { type: "model/gltf+json" }))
            });
            app.packageTextureFoldersFirst = foldersFirst;
            app.packagePresets = Object.freeze([listed]);
            app.loadedPackagePreset = listed.id;
            uiModel.packageModels.next({ mainFile: msfsPackage.objectUrl, package: true, presetId: listed.id, workspace });
        } catch (error) {
            console.error("Loading the export workspace failed", error);
            app.workspaceError = error?.message ?? String(error);
            uiModel.exitLoadingState();
        }
    }

    /** Once it is loaded: the view, pose and material edits of the viewer tab. */
    function showWorkspaceModel(shown) {
        applyShown(state, shown);
        setHiddenMaterials(shown.hiddenMaterials);
        workspacePose = new Map(shown.animations);
        showWorkspacePose();
        setupMeshTool();
        state.gltf.scenes[state.sceneIndex].applyTransformHierarchy(state.gltf);
        applyViewSettings(shown.settings);
        applyCamera(shown.camera);
        refreshShownParts();
        openPainterExport();
        document.title = `${shownModelName()} – Substance Painter export`;
        for (const [index, json] of shown.materialEdits) {
            materialEditQueue = materialEditQueue
                .then(async () => {
                    const original = materialModel(index);
                    const model = readMaterial(json, isMsfsGltf(state.gltf));
                    materialDocs.set(index, { model, original, changed: changedKeys(model, original) });
                    await view.replaceMaterial(state, index, json);
                })
                .catch((error) => app.error(`An edited material could not be taken over: ${error?.message ?? error}`));
        }
        materialEditQueue.then(() => {
            app.materialEditedCount = materialDocs.size;
            refreshPainterSummary();
            redraw = true;
        });
    }

    /** Sets up the export of the shown model. */
    function openPainterExport() {
        app.painterUdims = [];
        try {
            app.painterUdims = JSON.parse(window.localStorage.getItem(painterUdimsKey())) ?? [];
        } catch {
            // storage may be blocked
        }
        app.painterLodCount =
            loadedModelSource?.package === true && typeof window.showDirectoryPicker === "function"
                ? countLowerLods(msfsPackage.items)
                : 0;
        app.painterTexturesAvailable = loadedModelSource?.package === true && app.textureFoldersSupported;
        app.workspaceModel = shownModelName();
    }
    app.painterUdimsChanged.subscribe((udims) => {
        app.painterUdims = udims;
        app.painterStatus = "";
        try {
            window.localStorage.setItem(painterUdimsKey(), JSON.stringify(udims));
        } catch {
            // storage may be blocked
        }
    });
    app.exportPainterRequested.subscribe(() => {
        const udims = JSON.parse(JSON.stringify(app.painterUdims));
        if (app.painterWithLods && app.painterLodCount > 0) {
            exportPainterWithLods(udims);
            return;
        }
        exportShownModel("painterStatus", "_Painter", (onProgress) =>
            view.exportPainterGlb(state, { maxTextureSize: app.painterTextureSize, onProgress, udims })
        );
    });

    const confirmReplace = (message) =>
        new Promise((resolve) =>
            app.$buefy.dialog.confirm({
                message,
                confirmText: "Replace",
                type: "is-danger",
                onConfirm: () => resolve(true),
                onCancel: () => resolve(false)
            })
        );
    /** X_Painter.glb and X_Painter_LOD<n>.glb in a folder (logic/painter_lods.js). */
    async function exportPainterWithLods(udims) {
        if (app.exporting) {
            return;
        }
        const name = `${exportName()}_Painter`;
        const pathOf = (lod) => (lod === 0 ? `${name}.glb` : `${name}_LOD${lod}.glb`);
        app.exporting = true;
        app.painterStatus = "";
        try {
            // needs the click's user activation: no await before it
            const directory = await window.showDirectoryPicker({ id: "msfsPainterExport", mode: "readwrite" });
            const existing = new Set();
            for await (const file of directory.keys()) {
                existing.add(file);
            }
            if (
                existing.has(pathOf(0)) &&
                !(await confirmReplace(`The folder already has ${pathOf(0)}. Replace it and its LODs?`))
            ) {
                return;
            }
            const write = async (lod, blob) => {
                const writable = await (await directory.getFileHandle(pathOf(lod), { create: true })).createWritable();
                await writable.write(blob);
                await writable.close();
            };
            app.painterStatus = "Exporting…";
            const lods = exportPainterLods({
                view,
                resourceLoader,
                state,
                preset: msfsPackage.preset,
                items: msfsPackage.items,
                livery: msfsPackage.livery,
                foldersFirst: app.packageTextureFoldersFirst,
                udims,
                meshEditor
            });
            // Both begin with what is shown now
            const { blob, warnings } = await view.exportPainterGlb(state, {
                maxTextureSize: app.painterTextureSize,
                udims,
                onProgress: ({ done, total }) => (app.painterStatus = `Writing textures: ${done} / ${total}`)
            });
            app.painterStatus = "Writing the LODs…";
            const written = [];
            for await (const { lod, blob: lodBlob } of lods) {
                await write(lod, lodBlob);
                written.push(lod);
                app.painterStatus = `Wrote LOD ${lod}…`;
            }
            await write(0, blob); // last: Baker looks for the others when it opens this one
            const outdated = Array.from({ length: 9 }, (_, i) => i + 1).filter(
                (lod) => existing.has(pathOf(lod)) && !written.includes(lod)
            );
            if (outdated.length > 0) {
                app.warn(
                    `${outdated.map(pathOf).join(", ")} in this folder ${outdated.length === 1 ? "is" : "are"} from another export. Delete ${outdated.length === 1 ? "it" : "them"} before you open ${pathOf(0)} in Baker.`,
                    20000
                );
            }
            app.painterStatus =
                `Exported ${pathOf(0)} (${(blob.size / 2 ** 20).toFixed(1)} MB) to ${directory.name}` +
                (written.length > 0 ? ` with LOD ${written.join(", ")}.` : ". The shown parts have no lower LODs.");
            warnings.forEach((warning) => app.warn(warning));
        } catch (error) {
            app.painterStatus = "";
            if (error?.name !== "AbortError") {
                console.error(error);
                app.error(`Export failed: ${error?.message ?? error}`, 10000);
            }
        } finally {
            app.exporting = false;
        }
    }
    const PainterLodsKey = "painterLods";
    try {
        app.painterWithLods = window.localStorage.getItem(PainterLodsKey) !== "false";
    } catch {
        // storage may be blocked
    }
    app.painterLodsChosen.subscribe((withLods) => {
        app.painterWithLods = withLods;
        try {
            window.localStorage.setItem(PainterLodsKey, withLods);
        } catch {
            // storage may be blocked
        }
    });

    // Export of the package's compiled textures as .png with their MSFS settings
    // (logic/msfs_texture_export.js). The folder picker needs the click's user activation: no
    // await before it.
    const TextureExportWorkers = 6; // each holds an uncompressed texture: 256 MB for 8192 x 8192
    app.textureExportCancelled.subscribe(() => textureExport?.abort());
    app.textureExportRequested.subscribe((scope) => {
        const { presetFiles: files, presetTextures: usage } = msfsPackage;
        const paths = scope === "package" ? packageTextures(files) : [...usage.keys()];
        const newFolder = `${files.label.split("/").pop()}_textures`.replace(/[\\/:*?"<>|]+/g, "_");
        exportPackageTextures(paths, "textureExportStatus", newFolder);
    });
    // From the export workspace: all textures of the ticked materials, also those Painter doesn't get
    app.painterTexturesRequested.subscribe((materials) => {
        const chosen = app.painterSummary.materials.filter((material) => materials.includes(material.name));
        const indices = new Set(chosen.flatMap((material) => material.indices));
        const paths = [...msfsPackage.presetTextures]
            .filter(([, usage]) => [...usage.materials].some((index) => indices.has(index)))
            .map(([path]) => path);
        exportPackageTextures(paths, "painterStatus");
    });

    /**
     * @param {string[]} paths the .ktx2 files
     * @param {string} statusKey app property showing the progress
     * @param {string} [newFolder] created for them, with the package's folder structure; without
     *   it they go directly into the picked folder
     */
    async function exportPackageTextures(paths, statusKey, newFolder) {
        if (app.exporting) {
            return;
        }
        const { presetFiles: files, presetTextures: usage } = msfsPackage;
        if (paths.length === 0) {
            app[statusKey] = "No compiled textures (.ktx2) of this package to export.";
            return;
        }
        app.exporting = true;
        textureExport = new AbortController();
        const { signal } = textureExport;
        const parallel = Math.min(TextureExportWorkers, navigator.hardwareConcurrency ?? 1);
        let exporter;
        try {
            const directory = await window.showDirectoryPicker({ id: "msfsTextureExport", mode: "readwrite" });
            app.textureExportRunning = true;
            exporter = view.createCompiledTextureExporter(parallel);
            const { folder, exported, renamed, numbered, problems } = await exportTextures({
                directory,
                newFolder,
                confirmReplace: (count) =>
                    confirmReplace(`The folder already has ${count} of the files to export (.png, .xml). Replace them?`),
                files,
                paths,
                usage,
                convert: (bytes, format) => exporter.export(bytes, format),
                parallel,
                onProgress: (done, total) => (app[statusKey] = `Writing textures: ${done} / ${total}`),
                signal
            });
            const notes = [];
            if (renamed.length > 0) notes.push(`${renamed.length} were not .png originally`);
            if (numbered.length > 0) notes.push(`${numbered.length} had the name of another one and were numbered`);
            if (problems.length > 0) notes.push(`${problems.length} had problems`);
            app[statusKey] =
                `${signal.aborted ? "Cancelled: exported" : "Exported"} ${exported} of ${paths.length} textures to ${folder}` +
                (notes.length > 0 ? `; ${notes.join(", ")} (see export_notes.txt there).` : ".");
        } catch (error) {
            app[statusKey] = "";
            if (error?.name !== "AbortError") {
                console.error("Exporting the textures failed", error);
                app.error(`Export failed: ${error?.message ?? error}`, 10000);
            }
        } finally {
            exporter?.dispose();
            textureExport = undefined;
            app.textureExportRunning = false;
            app.exporting = false;
        }
    }

    // "Create livery": an SDK project for a new livery of the loaded aircraft, as a .zip
    // (logic/livery_project.js). Browsers refuse to write .cfg files into a picked folder.
    const LiveryCreatorKey = "liveryCreator";
    let liverySource = undefined; // see readLiverySource
    const checkLivery = () => {
        app.liveryCheck = {
            ...checkLiveryForm(app.liveryForm, liverySource),
            packageName: suggestPackageName(app.liveryForm, liverySource)
        };
    };
    app.liveryDialogOpened.subscribe(async () => {
        const { preset } = msfsPackage;
        const { livery } = msfsPackage;
        app.liveryStatus = "";
        try {
            // another preset or livery changes the choices; the entered text is kept
            if (liverySource === undefined || liverySource.preset !== preset || liverySource.base !== livery) {
                const source = await readLiverySource({
                    preset,
                    items: [...msfsPackage.byId.values()],
                    liveries: msfsPackage.liveries,
                    base: livery,
                    usage: msfsPackage.presetTextures
                });
                if (preset !== msfsPackage.preset || livery !== msfsPackage.livery) {
                    return;
                }
                liverySource = { ...source, preset, usage: msfsPackage.presetTextures };
                let creator = "";
                try {
                    creator = window.localStorage.getItem(LiveryCreatorKey) ?? "";
                } catch {
                    // storage may be blocked
                }
                app.liveryForm = newLiveryForm(liverySource, creator, app.liveryForm);
                app.liveryChoices = {
                    aircraft: liverySource.simObject.split("/").pop(),
                    base: livery?.title,
                    tags: liverySource.tags,
                    textures: liverySource.textures,
                    takesAircraftOptions: liverySource.takesAircraftOptions,
                    inheritsAircraftOptions: liverySource.aircraftOptions !== undefined
                };
            }
            app.liveryChoices = { ...app.liveryChoices, decals: decalPartCount() };
            checkLivery();
            app.liveryDialogOpen = true;
        } catch (error) {
            console.error("Preparing the livery failed", error);
            app.error(`The livery can't be prepared: ${error?.message ?? error}`, 10000);
        }
    });
    app.liveryFormChanged.subscribe((change) => {
        app.liveryForm = { ...app.liveryForm, ...change };
        app.liveryStatus = "";
        checkLivery();
    });
    app.liveryCreateRequested.subscribe(async () => {
        if (app.exporting || app.liveryCheck.errors.length > 0) {
            return;
        }
        const source = liverySource;
        const form = JSON.parse(JSON.stringify(app.liveryForm));
        const packageName = form.packageName ?? suggestPackageName(form, source);
        app.exporting = true;
        app.textureExportRunning = true;
        app.liveryStatus = "Creating the project…";
        textureExport = new AbortController();
        const { signal } = textureExport;
        const parallel = Math.min(TextureExportWorkers, navigator.hardwareConcurrency ?? 1);
        let exporter;
        try {
            window.localStorage.setItem(LiveryCreatorKey, form.creator.trim());
        } catch {
            // storage may be blocked
        }
        try {
            const zip = new ZipWriter();
            const add = (path, content) => zip.add(`${packageName}/${path}`, content);
            const withDecals = form.decals && decalPartCount() > 0;
            const decals = withDecals ? (await buildDecalModels(decalData, { ...decalOptions(), base: source.base })).contents : undefined;
            for (const [path, content] of await liveryProjectFiles(form, source, decals)) {
                await add(path, content);
            }
            exporter = view.createCompiledTextureExporter(parallel);
            const { exported, problems } = await convertTextures({
                files: source.files,
                images: selectedImages(form, source),
                usage: source.usage,
                convert: (bytes, format) => exporter.export(bytes, format),
                parallel,
                onProgress: (done, total) => (app.liveryStatus = `Writing textures: ${done} / ${total}`),
                signal,
                write: add
            });
            if (signal.aborted) {
                app.liveryStatus = "Cancelled.";
                return;
            }
            problems.push(...renamedTextures(form, source).map((name) => `${name}: saved as .png, so the aircraft doesn't find it`));
            if (problems.length > 0) {
                await add("livery_notes.txt", ["Problems:", ...problems, ""].join("\r\n"));
            }
            const blob = zip.finish();
            const url = URL.createObjectURL(blob);
            downloadDataURL(`${packageName}.zip`, url);
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            app.liveryStatus =
                `Saved ${packageName}.zip (${(blob.size / 2 ** 20).toFixed(1)} MB, ${exported.length} textures). ` +
                `Extract it and open ${packageName}.xml in the simulator's Project Editor` +
                (problems.length > 0 ? `; ${problems.length} textures had problems, see livery_notes.txt.` : ".");
        } catch (error) {
            console.error("Creating the livery failed", error);
            app.liveryStatus = "";
            app.error(`The livery was not created: ${error?.message ?? error}`, 10000);
        } finally {
            exporter?.dispose();
            textureExport = undefined;
            app.textureExportRunning = false;
            app.exporting = false;
        }
    });

    // "Decal Livery": cut parts of the Painter export as models of a livery (logic/decal_livery.js)
    function resetDecals() {
        decalFiles = [];
        decalData = undefined;
        app.decals = undefined;
        app.decalStatus = "";
        refreshDecalOverlay();
    }
    const decalPartCount = () =>
        app.decals?.parts.filter(({ areas }) => areas.some(({ key }) => app.decals.assigned[key] !== undefined))
            .length ?? 0;
    /** See buildDecalModels. */
    const decalOptions = () => {
        const { materials, assigned, lift, lodLifts } = app.decals;
        return {
            materials,
            assigned,
            liftOf: (lod) => (lodLifts[lod] ?? lift) / 1000,
            files: msfsPackage.presetFiles,
            aircraft: aircraftParts(msfsPackage.nodes, msfsPackage.byId),
            base: msfsPackage.livery
        };
    };
    /** Runs an action of the tab, which shows its progress and result there. */
    async function runDecalAction(status, action) {
        if (app.exporting) {
            return;
        }
        app.exporting = true;
        app.decalStatus = status;
        try {
            app.decalStatus = await action();
        } catch (error) {
            console.error("Decal Livery failed", error);
            app.decalStatus = "";
            app.error(error?.message ?? String(error), 10000);
        } finally {
            app.exporting = false;
        }
    }
    /** Shows the content of the files; the materials and what they are on stay. */
    function setDecalFiles(imported) {
        const combined = combineDecals(imported);
        const previous = app.decals && { ...app.decals, parts: decalData.parts };
        decalFiles = imported;
        decalData = combined;
        app.decals = {
            files: Object.freeze(
                imported.map(({ file, parts, lods }) => ({
                    name: file,
                    count: parts.length,
                    lods: [...lods.keys()].sort(),
                    // parts of lower LODs that can't be used, though LOD 0 may have none
                    lodProblems: [...lods].flatMap(([lod, own]) =>
                        own.parts
                            .filter(({ problem }) => problem !== undefined)
                            .map(({ name, problem }) => `LOD ${lod}, ${name}: ${problem}`)
                    )
                }))
            ),
            parts: Object.freeze(
                combined.parts.map(({ key, file, name, target, tags, areas, problem, warning }) =>
                    Object.freeze({ key, file, name, target, tag: tags?.[0], areas, problem, warning })
                )
            ),
            tiles: Object.freeze(combined.tiles),
            removed: combined.removed,
            ...assignMaterials(combined, previous),
            lift: previous?.lift ?? 1,
            lodLifts: previous?.lodLifts ?? {},
            isShown: previous?.isShown ?? true,
            shownLod: imported.some(({ lods }) => lods.has(previous?.shownLod)) ? previous.shownLod : 0
        };
        refreshDecalOverlay();
    }
    // Files are added to those already there; one of the same name is a new cut and replaces it.
    app.decalImported.subscribe((files) =>
        runDecalAction("Reading the files…", async () => {
            const { preset, presetFiles, nodes, byId } = msfsPackage;
            const aircraft = aircraftParts(nodes, byId);
            const imported = new Map(decalFiles.map((one) => [one.file, one]));
            // LOD 0 first: the others belong to it
            const sorted = files
                .map((content) => ({ content, ...splitLod(content.name) }))
                .sort((a, b) => a.lod - b.lod);
            for (const { content: file, file: name, lod } of sorted) {
                app.decalStatus = `Reading ${file.name}…`;
                if (lod > 0 && !imported.has(name)) {
                    throw new Error(`${file.name} is a lower LOD. Choose ${name} together with it.`);
                }
                let result;
                try {
                    result = await importDecals(name, lod, await file.arrayBuffer(), aircraft, presetFiles);
                } catch (error) {
                    throw new Error(`${file.name}: ${error?.message ?? error}`);
                }
                if (preset !== msfsPackage.preset) {
                    return "";
                }
                if (lod > 0) {
                    const known = imported.get(name);
                    imported.set(name, { ...known, lods: new Map([...known.lods, [lod, result]]) });
                    continue;
                }
                if (result.parts.length === 0) {
                    throw new Error(`${file.name} has no parts with triangles.`);
                }
                // The LODs of an older cut don't fit the new one
                imported.set(name, { ...result, lods: new Map() });
            }
            setDecalFiles([...imported.values()]);
            return "";
        })
    );
    app.decalFileRemoved.subscribe((name) => {
        setDecalFiles(decalFiles.filter(({ file }) => file !== name));
        app.decalStatus = "";
    });
    app.decalsChanged.subscribe((change) => {
        app.decals = { ...app.decals, ...change };
        app.decalStatus = "";
        refreshDecalOverlay();
    });
    /** Brings the decals on the shown aircraft up to date. */
    function refreshDecalOverlay() {
        clearTimeout(decalOverlayTimer);
        decalOverlayTimer = setTimeout(() => {
            decalOverlayQueue = decalOverlayQueue.then(updateDecalOverlay).catch((error) => {
                console.error("Showing the decals failed", error);
                app.error(`The decals can't be shown on the aircraft: ${error?.message ?? error}`, 10000);
            });
        }, 50);
    }
    async function updateDecalOverlay() {
        if (state.gltf === undefined || app.loadingComponent !== undefined) {
            return; // runs again once the model is loaded
        }
        const lod = app.decalTabOpen ? (app.decals?.shownLod ?? 0) : 0;
        if (lod === 0) {
            await updateOverlayOf({ lod, state, nodes: msfsPackage.nodes, wrapperNodeOf: ({ wrapperNode }) => wrapperNode });
            if (shownLod !== undefined) {
                shownLod = undefined;
                view.applyPose(state); // it may have moved
                redraw = true;
            }
            return;
        }
        const { gltf } = state;
        const { preset, items, livery } = msfsPackage;
        const status = `Loading LOD ${lod}…`;
        app.decalStatus = status;
        let entry;
        try {
            entry = await lodView.load(lod, { preset, items, livery, foldersFirst: app.packageTextureFoldersFirst });
        } finally {
            if (app.decalStatus === status) {
                app.decalStatus = "";
            }
        }
        if (gltf !== state.gltf) {
            return; // runs again once the other model is loaded
        }
        if (entry === undefined) {
            app.decals = { ...app.decals, shownLod: 0 };
            app.decalStatus = `The visible parts of the aircraft have no LOD ${lod}.`;
            refreshDecalOverlay();
            return;
        }
        const pose = poseOf(state);
        await updateOverlayOf({ lod, ...entry, wrapperNodeOf: ({ id }) => entry.wrapperNodes[id] });
        if (gltf === state.gltf) {
            shownLod = { entry, pose };
            redraw = true;
        }
    }
    app.$watch("decalTabOpen", () => app.decals !== undefined && refreshDecalOverlay());
    /** Changes with the animations of the state. */
    const poseOf = ({ animationIndices, animationTimeOverrides }) =>
        JSON.stringify([animationIndices, [...animationTimeOverrides]]);
    /** Draws the aircraft, or its LOD chosen on the Decal Livery tab. */
    function renderAircraft(width, height) {
        if (shownLod === undefined) {
            view.renderFrame(state, width, height);
            return;
        }
        const pose = poseOf(state);
        if (pose !== shownLod.pose) {
            shownLod.pose = pose;
            lodView.update(shownLod.entry, msfsPackage.items);
        }
        state.triggerSelection = false; // only LOD 0 can be picked
        lodView.render(shownLod.entry, width, height);
    }
    /** @param {object} target see buildDecalOverlay, with the state the LOD is drawn with */
    async function updateOverlayOf(target) {
        const { state: shown, lod } = target;
        const { gltf } = shown;
        const { decals } = app;
        const decalOverlay = decalOverlays.get(gltf);
        const isShown = decals?.isShown && Object.keys(decals.assigned).length > 0;
        if (isShown && decalOverlay !== undefined && !needsNewOverlay(decalOverlay, decals, lod)) {
            await updateOverlayMaterials(shown, decalOverlay, decals);
            return;
        }
        const parts = [];
        const materials = [];
        if (isShown) {
            const overlays = await buildDecalOverlay(decalData, target, decalOptions());
            for (const { json, files, parents, materials: added } of overlays) {
                const overlay = await resourceLoader.loadGltf(
                    ["decals.gltf", new File([JSON.stringify(json)], "decals.gltf")],
                    files,
                    false
                );
                parts.push({ overlay, parents, materials: added.map((one) => ({ ...one, json: json.materials[one.index] })) });
            }
        }
        if (gltf !== shown.gltf || gltf.accessors.length === 0) { // unloaded
            parts.forEach(({ overlay }) => resourceLoader.unloadGltf(overlay));
            return; // runs again once the other model is loaded
        }
        decalOverlay?.parts.forEach((overlay) => view.removeOverlay(shown, overlay));
        decalOverlays.delete(gltf);
        for (const { overlay, parents, materials: added } of parts) {
            const textureOffset = gltf.textures.length;
            const offset = view.addOverlay(shown, overlay, parents);
            for (const { id, index, json } of added) {
                materialTextureSlots(json).forEach(([, , info]) => (info.index += textureOffset));
                materials.push({ id, index: index + offset, json });
            }
        }
        if (isShown) {
            decalOverlays.set(gltf, { parts: parts.map(({ overlay }) => overlay), materials, decals });
        }
        redraw = true;
    }
    /** Whether more changed than colors and parameters since the decals on the aircraft were made. */
    function needsNewOverlay({ decals: built }, decals, lod) {
        const { parts, assigned, materials } = decals;
        const liftOf = ({ lift, lodLifts }) => lodLifts[lod] ?? lift;
        const isSame = (a, b) =>
            Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) => b[key] === value);
        // the files and how they are used
        const texturesOf = ({ model, files }) =>
            Object.fromEntries(
                Object.entries(model?.textures ?? {}).flatMap(([slot, info]) => [
                    [slot, JSON.stringify(info)],
                    [`${slot} file`, files[info.index]]
                ])
            );
        return (
            parts !== built.parts ||
            liftOf(decals) !== liftOf(built) ||
            !isSame(assigned, built.assigned) ||
            materials.some((material) => {
                const old = built.materials.find(({ id }) => id === material.id);
                return (
                    old !== undefined && // else no area has it
                    !(isSame(material.textures, old.textures) && isSame(texturesOf(material), texturesOf(old)))
                );
            })
        );
    }
    async function updateOverlayMaterials(shown, decalOverlay, decals) {
        const { decals: built } = decalOverlay;
        decalOverlay.decals = decals;
        for (const entry of decalOverlay.materials) {
            const material = decals.materials.find(({ id }) => id === entry.id);
            const old = built.materials.find(({ id }) => id === entry.id);
            if (material.model === old.model && material.color === old.color) {
                continue;
            }
            const { json } = entry;
            if (material.model !== undefined) {
                entry.json = writeMaterial({ ...material.model, name: json.name, textures: readMaterial(json).textures });
            } else if (json.pbrMetallicRoughness.baseColorTexture === undefined) {
                const baseColorFactor = [...linearColor(material.color), 1];
                entry.json = { ...json, pbrMetallicRoughness: { ...json.pbrMetallicRoughness, baseColorFactor } };
            }
            await view.replaceMaterial(shown, entry.index, entry.json);
        }
        redraw = true;
    }
    app.decalTexturesChosen.subscribe(({ id, files }) => {
        const assigned = assignTextures(app.decals.tiles, files);
        app.decals = {
            ...app.decals,
            materials: app.decals.materials.map((material) =>
                material.id === id
                    ? { ...material, textures: { ...material.textures, ...Object.fromEntries(assigned) } }
                    : material
            )
        };
        const unused = files.filter((file) => ![...assigned.values()].includes(file));
        app.decalStatus =
            unused.length > 0
                ? `Not named like an original texture, so not assigned: ${unused.map(({ name }) => name).join(", ")}.`
                : "";
        refreshDecalOverlay();
    });
    app.decalExportRequested.subscribe(() =>
        runDecalAction("Building the models…", async () => {
            const { contents, names, lodCount } = await buildDecalModels(decalData, decalOptions());
            const zip = new ZipWriter();
            for (const [path, content] of contents) {
                await zip.add(path, content);
            }
            const { files } = app.decals;
            const fileName = `${files.length === 1 ? files[0].name.replace(/\.glb$/i, "") : "decals"}_livery.zip`;
            const url = URL.createObjectURL(zip.finish());
            downloadDataURL(fileName, url);
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            const lodNote = lodCount > 1 ? ` and models for ${lodCount} LODs` : "";
            return `Saved ${fileName} with ${names.size} parts${lodNote}. Extract it into the livery's folder in PackageSources and build the project.`;
        })
    );
    async function buildSavedFiles() {
        const byFile = new Map(); // path -> [{ sourceIndex, doc, toSource }]
        for (const [index, doc] of materialDocs) {
            if (doc.changed.size === 0) continue;
            let path = modelFileName();
            let sourceIndex = index;
            let toSource = (textureIndex) => textureIndex;
            if (loadedModelSource?.package) {
                const source = loadedMaterialJson(index)?.extras?.msfsSource;
                if (source === undefined) throw new Error(`Material ${index} has no source file`);
                path = source.path;
                sourceIndex = source.index;
                const map = msfsPackage.sourceTextures[path] ?? [];
                toSource = (textureIndex) => {
                    const found = map.indexOf(textureIndex);
                    return found < 0 ? undefined : found;
                };
            }
            if (!byFile.has(path)) byFile.set(path, []);
            byFile.get(path).push({ sourceIndex, doc, toSource });
        }
        const files = [];
        for (const [path, entries] of byFile) {
            const text = await readModelFile(path);
            const json = JSON.parse(text);
            const materials = new Map(
                entries.map(({ sourceIndex, doc, toSource }) => [
                    sourceIndex,
                    materialForSource(json.materials[sourceIndex], doc.model, doc.changed, toSource)
                ])
            );
            files.push({ path, text: replaceMaterialsInText(text, materials).text, count: entries.length });
        }
        return files;
    }
    let saveDirectory = undefined; // the folder chosen for "Save to folder" (this session)
    app.materialSaveRequested.subscribe(async (mode) => {
        try {
            const files = await buildSavedFiles();
            if (files.length === 0) {
                app.warn("No edited materials to save.");
                return;
            }
            const materialCount = files.reduce((sum, file) => sum + file.count, 0);
            if (mode === "download") {
                files.forEach(({ path, text }) => downloadText(path.split("/").pop(), text));
                app.info(`Downloaded ${files.length} file(s) with ${materialCount} edited material(s).`);
                return;
            }
            if (typeof window.showDirectoryPicker !== "function") {
                app.error("This browser cannot write files into folders; use Download.");
                return;
            }
            const permission = saveDirectory && (await saveDirectory.requestPermission({ mode: "readwrite" }));
            if (permission !== "granted") {
                saveDirectory = await window.showDirectoryPicker({ id: "msfs-material-save", mode: "readwrite" });
            }
            // package: paths are relative to the package root; single file: its folder
            const written = await writeFilesToDirectory(
                saveDirectory,
                files.map(({ path, text }) => ({ path: loadedModelSource?.package ? path : path.split("/").pop(), text }))
            );
            app.info(`Saved ${materialCount} material(s) into ${written.length} file(s) in ${saveDirectory.name} (with .bak copies).`);
        } catch (error) {
            if (error?.name === "AbortError") return; // picker cancelled
            console.error("Saving the materials failed", error);
            app.error(`Saving failed: ${error?.message ?? error}`, 10000);
        }
    });

    uiModel.materialTextureToggle.subscribe(({ id, enabled }) => {
        const entry = materialSlots.find(({ slot }) => slot.id === id);
        if (entry?.bound === undefined) {
            return;
        }
        entry.bound.debugDisabled = !enabled;
        refreshMaterialDetails();
        redraw = true;
    });

    uiModel.materialReset.subscribe((index) => {
        materialEditQueue = materialEditQueue.then(async () => {
            if (materialDocs.has(index)) {
                materialDocs.delete(index);
                await view.replaceMaterial(state, index, loadedMaterialJson(index));
                refreshMaterialType(index);
            }
            for (const { bound } of materialSlots) {
                if (bound !== undefined) bound.debugDisabled = false;
            }
            refreshMaterialDetails();
            redraw = true;
        });
    });

    // Texture viewer
    let viewerResult = undefined; // {width, height, pixels} read back at textureViewer.maxSize

    function closeTextureViewer() {
        app.textureViewer.open = false;
        viewerResult = undefined;
    }

    function drawTextureViewer() {
        const canvas = document.getElementById("textureViewerCanvas");
        if (canvas === null || viewerResult === undefined) {
            return;
        }
        const { width, height, pixels } = viewerResult;
        canvas.width = width;
        canvas.height = height;
        const out = new Uint8ClampedArray(pixels.length);
        const channel = app.textureViewer.channel;
        const single = { r: 0, g: 1, b: 2, a: 3 }[channel];
        for (let i = 0; i < pixels.length; i += 4) {
            if (single !== undefined) {
                out[i] = out[i + 1] = out[i + 2] = pixels[i + single];
                out[i + 3] = 255;
            } else {
                out[i] = pixels[i];
                out[i + 1] = pixels[i + 1];
                out[i + 2] = pixels[i + 2];
                out[i + 3] = channel === "rgba" ? pixels[i + 3] : 255;
            }
        }
        canvas.getContext("2d").putImageData(new ImageData(out, width, height), 0, 0);
        canvas.onmousemove = (event) => {
            const x = Math.min(width - 1, Math.floor((event.offsetX / canvas.clientWidth) * width));
            const y = Math.min(height - 1, Math.floor((event.offsetY / canvas.clientHeight) * height));
            const i = (y * width + x) * 4;
            const sourceX = Math.floor((x / width) * app.textureViewer.sourceWidth);
            const sourceY = Math.floor((y / height) * app.textureViewer.sourceHeight);
            const [r, g, b, a] = pixels.slice(i, i + 4);
            app.textureViewer.pixel = `x ${sourceX}, y ${sourceY}: R ${r} G ${g} B ${b} A ${a}`;
        };
        canvas.onmouseleave = () => (app.textureViewer.pixel = "");
    }

    function loadTextureViewer() {
        viewerResult = view.readTexture(state, app.textureViewer.textureIndex, app.textureViewer.maxSize);
        if (viewerResult === undefined) {
            closeTextureViewer();
            app.warn("The texture could not be read.");
            return;
        }
        Object.assign(app.textureViewer, {
            width: viewerResult.width,
            height: viewerResult.height,
            sourceWidth: viewerResult.sourceWidth,
            sourceHeight: viewerResult.sourceHeight
        });
        app.$nextTick(drawTextureViewer);
    }

    uiModel.materialTextureOpen.subscribe((id) => {
        if (typeof id === "object" && id?.textureIndex !== undefined) {
            Object.assign(app.textureViewer, {
                open: true,
                title: id.label,
                file: textureLabel(id.textureIndex),
                textureIndex: id.textureIndex,
                channelHints: getChannelHints(id.slotPath ?? ""),
                pixel: ""
            });
            loadTextureViewer();
            return;
        }
        const slot = materialSlots.find((entry) => entry.slot.id === id)?.slot;
        if (slot?.textureIndex === undefined) {
            return;
        }
        Object.assign(app.textureViewer, {
            open: true,
            title: slot.group ? `${slot.group} · ${slot.label}` : slot.label,
            file: slot.file,
            textureIndex: slot.textureIndex,
            channelHints: getChannelHints(slot.id),
            pixel: ""
        });
        loadTextureViewer();
    });

    uiModel.textureViewer.subscribe((change) => {
        if (change.open === false) {
            closeTextureViewer();
        } else if (change.channel !== undefined) {
            app.textureViewer.channel = change.channel;
            drawTextureViewer();
        } else if (change.maxSize !== undefined) {
            app.textureViewer.maxSize = change.maxSize;
            loadTextureViewer();
        }
    });

    window.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && app.textureViewer.open) {
            closeTextureViewer();
        }
    });

    // MSFS animations: each animation is positioned by frame, like the sim variable driving it.
    // Active animations (scrubbed or playing) are evaluated at their own time via
    // state.animationTimeOverrides; all others stay in the rest pose. The dock controls the
    // selected animations together.
    function setupMsfsAnimations(gltf) {
        const fps = Msfs.detectMsfsFrameRate(gltf);
        app.msfsFrameRate = fps;
        app.msfsAnimationFilter = "";
        app.msfsAnimationActiveOnly = false;
        app.msfsAnimationGroupsOpen = {};
        app.msfsAnimations = buildMsfsAnimationEntries(gltf, fps);
        app.msfsAnimationMode = true;
        selectMsfsAnimations([]);
    }

    function applyMsfsAnimation(entry) {
        const others = state.animationIndices.filter((index) => index !== entry.index);
        if (entry.active) {
            state.animationTimeOverrides.set(entry.index, entry.frame / app.msfsFrameRate);
            state.animationIndices = [...others, entry.index];
        } else {
            state.animationTimeOverrides.delete(entry.index);
            state.animationIndices = others;
        }
        redraw = true;
    }

    // one entry per glTF animation, in the same order (buildMsfsAnimationEntries)
    const findMsfsAnimation = (index) => app.msfsAnimations[index];
    const selectedMsfsEntries = () => app.msfsAnimationSelected.map(findMsfsAnimation).filter((entry) => entry !== undefined);

    function refreshMsfsAnimationHighlight() {
        const targets =
            app.msfsAnimationHighlight && state.gltf !== undefined
                ? getAnimatedTargets(state.gltf, selectedMsfsEntries())
                : { nodes: new Set(), materials: new Set() };
        highlights.animationNodes = targets.nodes;
        highlights.animationMaterials = targets.materials;
        refreshHighlights();
    }

    function selectMsfsAnimations(indices) {
        app.msfsAnimationSelected = indices;
        app.msfsAnimationPickInfo = "";
        refreshMsfsAnimationHighlight();
    }

    function setMsfsFrame(entry, frame) {
        entry.frame = Math.min(entry.maxFrame, Math.max(entry.minFrame, frame));
        entry.active = true;
        entry.manual = true;
        behavior.rowsStale = true;
        applyMsfsAnimation(entry);
    }

    uiModel.msfsAnimationSelection.subscribe((indices) => selectMsfsAnimations(indices));

    uiModel.msfsAnimationControl.subscribe((control) => {
        const entries = selectedMsfsEntries();
        switch (control.action) {
            case "play": {
                const pause = entries.some((entry) => entry.playing);
                for (const entry of entries) {
                    entry.playing = !pause;
                    if (entry.playing) {
                        entry.direction = 1;
                        if (entry.frame >= entry.maxFrame) {
                            entry.frame = entry.minFrame;
                        }
                    }
                    setMsfsFrame(entry, entry.frame);
                }
                break;
            }
            case "step":
                for (const entry of entries) {
                    entry.playing = false;
                    setMsfsFrame(entry, Math.round(entry.frame) + control.delta);
                }
                break;
            case "start":
            case "end":
                for (const entry of entries) {
                    entry.playing = false;
                    setMsfsFrame(entry, control.action === "start" ? entry.minFrame : entry.maxFrame);
                }
                break;
            case "frame":
                for (const entry of entries) {
                    setMsfsFrame(entry, control.frame);
                }
                break;
            case "progress":
                // Several animations of different lengths: the same fraction of each
                for (const entry of entries) {
                    setMsfsFrame(entry, Math.round(entry.minFrame + control.value * (entry.maxFrame - entry.minFrame)));
                }
                break;
            case "highlight":
                refreshMsfsAnimationHighlight();
                break;
        }
    });

    // indices undefined resets all animations: to the position of their behavior, or the rest pose
    uiModel.msfsAnimationReset.subscribe((indices) => {
        for (const entry of app.msfsAnimations) {
            if (indices === undefined || indices.includes(entry.index)) {
                entry.playing = false;
                entry.active = false;
                entry.manual = false;
                entry.direction = 1;
                entry.frame = entry.minFrame;
                applyMsfsAnimation(entry);
            }
        }
        showBehaviorFrames(behavior.data?.animations ?? []);
        behavior.rowsStale = true;
        showWorkspacePose();
    });

    /** In the export workspace: animations not moved there stay where the viewer tab had them. */
    let workspacePose = new Map(); // animation index -> time in seconds
    function showWorkspacePose() {
        for (const [index, time] of workspacePose) {
            const entry = findMsfsAnimation(index);
            if (!entry.manual) {
                entry.active = true;
                entry.frame = Math.min(entry.maxFrame, Math.max(entry.minFrame, time * app.msfsFrameRate));
                applyMsfsAnimation(entry);
                state.animationTimeOverrides.set(index, time); // not rounded to the frame rate
            }
        }
    }

    // Mesh tool of the export workspace (ui/mesh_tool.js, logic/mesh_editor.js)
    const meshEditor = new MeshEditor(view, state);
    function setupMeshTool() {
        meshEditor.reset();
        refreshMeshNodes();
        selectMeshNodes([]);
        // The first picking pass takes long (shaders): do it now instead of on the first click
        ignoreNextPick = true;
        state.selectionPositions[0] = { x: 0, y: 0 };
        state.triggerSelection = true;
    }

    function refreshMeshNodes() {
        app.meshNodes = Object.freeze(meshEditor.listNodes(nodeTitle));
    }

    // Selected faces: "node/primitive" -> { node, primitive, faces: Set }; nodes are selected
    // one at a time then, app.meshNodesSelected is the last one
    const selectedFaces = new Map();
    // Whether the nodes themselves are selected, or only shown because of their faces
    let wholeNodesSelected = false;

    const MaxOutlinedFaces = 1e6; // 72 bytes each

    /** What the view shows of the selection: tinted nodes, or the outlines of selected faces. */
    function refreshMeshHighlight() {
        const entries = [...selectedFaces.values()];
        const isOutlined = entries.reduce((sum, { faces }) => sum + faces.size, 0) <= MaxOutlinedFaces;
        const tinted = isOutlined ? [] : entries.map(({ node }) => node);
        highlights.meshNodes = new Set(wholeNodesSelected ? app.meshNodesSelected : tinted);
        state.overlayLines = app.meshToolOpen && isOutlined
            ? entries.map(({ node, primitive, faces }) => ({
                  color: [0.55, 1, 0.1],
                  positions: meshEditor.outline(node, primitive, faces)
              }))
            : [];
        refreshHighlights();
    }

    function refreshMeshFaces() {
        const [node] = app.meshNodesSelected;
        const removed = app.meshGeometry && meshEditor.facesRemoved(node, app.meshPrimitive);
        app.meshFacesSelected = Object.freeze(new Set(selectedFaces.get(`${node}/${app.meshPrimitive}`)?.faces));
        app.meshFacesRemoved = Object.freeze(new Set(removed));
        const counts = { removable: 0, restorable: 0, parts: selectedFaces.size };
        for (const { node, primitive, faces } of selectedFaces.values()) {
            const removed = meshEditor.facesRemoved(node, primitive);
            faces.forEach((face) => (removed.has(face) ? counts.restorable++ : counts.removable++));
        }
        app.meshFaceCounts = counts;
        refreshMeshHighlight();
    }

    /**
     * Selects faces; additive: deselects them if all of them are selected.
     * @param {{node: number, primitive: number, faces: number[]}[]} parts
     */
    function selectMeshFaces(parts, additive) {
        wholeNodesSelected = false;
        if (!additive) {
            selectedFaces.clear();
        }
        const entries = parts
            .filter(({ faces }) => faces.length > 0)
            .map(({ node, primitive, faces }) => {
                const key = `${node}/${primitive}`;
                return { key, node, primitive, faces, selected: new Set(selectedFaces.get(key)?.faces) };
            });
        const deselect = entries.every(({ faces, selected }) => faces.every((face) => selected.has(face)));
        for (const { key, node, primitive, faces, selected } of entries) {
            faces.forEach((face) => (deselect ? selected.delete(face) : selected.add(face)));
            selected.size > 0
                ? selectedFaces.set(key, { node, primitive, faces: selected })
                : selectedFaces.delete(key);
        }
        refreshMeshFaces();
    }

    /** Shows the UVs of a node's primitive; the selected faces stay selected. */
    function showMeshPrimitive(node, primitiveIndex) {
        const geometry = meshEditor.geometry(node, primitiveIndex);
        if (app.meshNodesSelected.length !== 1 || app.meshNodesSelected[0] !== node) {
            app.meshNodesSelected = [node];
        }
        app.meshPrimitive = primitiveIndex;
        app.meshGeometry = Object.freeze(geometry);
        app.meshTexture = geometry.uvs && readMeshTexture(meshEditor.meshOf(node).primitives[primitiveIndex].material);
        refreshMeshFaces();
    }

    /** The base colour as the background of the UVs, unless they are transformed. */
    function readMeshTexture(materialIndex) {
        const material = state.gltf.materials[materialIndex];
        const info = material?.pbrMetallicRoughness?.baseColorTexture;
        const { UVTilingU = 1, UVTilingV = 1, UVOffsetU = 0, UVOffsetV = 0, UVRotation = 0 } = material?.msfs?.uvOptions ?? {};
        const isPlain = [UVTilingU, UVTilingV, UVOffsetU, UVOffsetV, UVRotation].join() === "1,1,0,0,0";
        if (info?.index === undefined || info.texCoord > 0 || info.extensions?.KHR_texture_transform || !isPlain) {
            return undefined;
        }
        const result = view.readTexture(state, info.index, 1024);
        if (result === undefined) {
            return undefined;
        }
        const { width, height, pixels } = result;
        for (let i = 3; i < pixels.length; i += 4) {
            pixels[i] = 255;
        }
        const texture = new OffscreenCanvas(width, height);
        texture.getContext("2d").putImageData(new ImageData(pixels, width, height), 0, 0);
        return Object.freeze(texture);
    }

    function selectMeshNodes(nodes, primitiveIndex = undefined) {
        const wanted = new Set(nodes);
        const rows = app.meshNodes.filter(({ index }) => wanted.has(index));
        const listed = new Set(rows.map(({ index }) => index));
        app.meshNodesSelected = nodes.filter((index) => listed.has(index));
        app.meshGeometry = undefined;
        app.meshTexture = undefined;
        selectedFaces.clear();
        wholeNodesSelected = true;
        if (rows.length === 1 && !rows[0].removed) {
            showMeshPrimitive(rows[0].index, primitiveIndex ?? rows[0].parts[0].primitive);
        } else {
            refreshMeshFaces();
        }
    }

    /** A click selects the node or the faces there, see app.meshSelectMode. */
    function pickMeshPart({ node, primitiveIndex, position }) {
        document.activeElement?.blur(); // so that Delete isn't for the filter any more
        const index = node?.gltfObjectIndex;
        const selected = app.meshNodesSelected;
        if (index === undefined) {
            if (!selectionAdditive) {
                selectMeshNodes([]);
            }
            return;
        }
        if (app.meshSelectMode === "node") {
            if (!selectionAdditive) {
                selectMeshNodes([index], primitiveIndex);
            } else {
                selectMeshNodes(
                    selected.includes(index) ? selected.filter((other) => other !== index) : [...selected, index]
                );
            }
        } else {
            if (!selectionAdditive) {
                selectedFaces.clear();
            }
            wholeNodesSelected = false;
            showMeshPrimitive(index, primitiveIndex);
            const face = meshEditor.faceAt(index, primitiveIndex, position);
            const row = app.meshNodes.find((row) => row.index === index);
            if (face !== undefined && row !== undefined) {
                selectMeshFaces(meshEditor.facesWith(app.meshSelectMode, row, primitiveIndex, face), selectionAdditive);
            }
        }
        if (selected[0] !== index) {
            app.revealMeshNode(index);
        }
    }

    // Dragging with Ctrl draws a box, app.meshBox, in CSS pixels of the page
    function pressMeshBox({ button, ctrlKey, metaKey, clientX: x, clientY: y }) {
        if (button !== 0 || !(ctrlKey || metaKey)) {
            return false;
        }
        app.meshBox = { x0: x, y0: y, x1: x, y1: y };
        return true;
    }

    function releaseMeshBox() {
        const { x0, y0, x1, y1 } = app.meshBox;
        app.meshBox = undefined;
        if (Math.hypot(x1 - x0, y1 - y0) <= 4) {
            pickAt({ x: x0, y: y0, additive: true }); // a click
            redraw = true;
            return;
        }
        const area = canvas.getBoundingClientRect();
        const toPixels = (value, size, pixels) => Math.round(Math.min(Math.max(value / size, 0), 1) * pixels);
        const [left, right] = [Math.min(x0, x1), Math.max(x0, x1)].map((x) =>
            toPixels(x - area.left, area.width, canvas.width)
        );
        const [bottom, top] = [Math.max(y0, y1), Math.min(y0, y1)].map((y) =>
            toPixels(area.bottom - y, area.height, canvas.height)
        );
        if (right > left && top > bottom) {
            selectInMeshBox({ x: left, y: bottom, width: right - left, height: top - bottom });
        }
    }

    /** Adds what is in a region of the view to the selection. */
    function selectInMeshBox(region) {
        document.activeElement?.blur();
        const box = view.readViewBox(state, region, app.meshBoxOnlyVisible);
        redraw = true;
        const rows = app.meshNodes.filter(({ removed }) => !removed);
        const found = meshEditor.findInBox(app.meshSelectMode, rows, box).filter(({ faces }) => faces.length > 0);
        if (found.length === 0) {
            return;
        }
        if (app.meshSelectMode === "node") {
            const nodes = [...new Set(found.map(({ node }) => node))];
            const selected = new Set(app.meshNodesSelected);
            const deselect = nodes.every((node) => selected.has(node));
            nodes.forEach((node) => (deselect ? selected.delete(node) : selected.add(node)));
            selectMeshNodes([...selected]);
            return;
        }
        const [shown] = app.meshNodesSelected;
        if (!found.some(({ node, primitive }) => node === shown && primitive === app.meshPrimitive)) {
            const largest = found.reduce((a, b) => (b.faces.length > a.faces.length ? b : a));
            showMeshPrimitive(largest.node, largest.primitive);
            app.revealMeshNode(largest.node);
        }
        selectMeshFaces(found, true);
    }

    function editMesh(edit) {
        if (app.exporting) {
            return; // it reads the meshes until the end
        }
        edit();
        workspaceEdited = true;
        refreshShownParts();
        redraw = true;
    }

    app.meshNodeSelectionChanged.subscribe((nodes) => selectMeshNodes(nodes));
    app.meshPrimitiveChanged.subscribe((primitiveIndex) => showMeshPrimitive(app.meshNodesSelected[0], primitiveIndex));
    const ofShownPrimitive = (faces) => [{ node: app.meshNodesSelected[0], primitive: app.meshPrimitive, faces }];
    app.meshFaceSelectionChanged.subscribe(({ faces, additive }) => selectMeshFaces(ofShownPrimitive(faces), additive));
    app.meshFacesInverted.subscribe(() => {
        const all = Array.from(app.meshGeometry.islandOf, (_, face) => face);
        const others = all.filter((face) => !app.meshFacesSelected.has(face));
        // additive, for the selected faces of other parts
        selectMeshFaces(ofShownPrimitive([...app.meshFacesSelected]), true);
        selectMeshFaces(ofShownPrimitive(others), true);
    });
    app.meshNodesEdited.subscribe(({ nodes, removed }) =>
        editMesh(() => {
            meshEditor.setNodesRemoved(nodes, removed);
            refreshMeshNodes();
            selectMeshNodes(app.meshNodesSelected);
        })
    );
    app.meshFacesEdited.subscribe(({ removed }) =>
        editMesh(() => {
            for (const { node, primitive, faces } of selectedFaces.values()) {
                meshEditor.setFacesRemoved(node, primitive, faces, removed);
            }
            selectedFaces.clear();
            refreshMeshNodes();
            refreshMeshFaces();
        })
    );
    window.addEventListener("keydown", (event) => {
        const isTyping = event.target.matches?.("input:not([type=checkbox]), textarea");
        if (event.key !== "Delete" || event.repeat || isTyping || !app.meshToolOpen) {
            return;
        }
        if (app.meshFaceCounts.removable > 0) {
            app.meshFacesEdited.next({ removed: true });
        } else if (wholeNodesSelected && app.meshNodesSelected.length > 0) {
            app.meshNodesEdited.next({ nodes: app.meshNodesSelected, removed: true });
        }
    });
    app.$watch("meshToolOpen", () => {
        if (app.meshToolOpen) {
            const wholeNodes = wholeNodesSelected;
            refreshMeshNodes(); // materials may be hidden now
            selectMeshNodes(app.meshNodesSelected, app.meshPrimitive);
            wholeNodesSelected = wholeNodes;
            meshEditor.prepare(app.meshNodes);
            refreshMeshHighlight();
        } else {
            refreshMeshHighlight();
        }
    });

    let lastMsfsTick = undefined;
    const advanceMsfsAnimations = () => {
        const now = performance.now();
        const deltaSeconds = lastMsfsTick === undefined ? 0 : (now - lastMsfsTick) / 1000;
        lastMsfsTick = now;
        let advanced = false;
        for (const entry of app.msfsAnimations) {
            if (!entry.playing) {
                continue;
            }
            const length = entry.maxFrame - entry.minFrame;
            let frame = entry.frame + deltaSeconds * app.msfsFrameRate * entry.direction;
            if (length <= 0) {
                frame = entry.minFrame;
                entry.playing = false;
            } else if (app.msfsPlayMode === "loop") {
                frame = entry.minFrame + ((((frame - entry.minFrame) % length) + length) % length);
            } else if (app.msfsPlayMode === "pingpong") {
                if (frame >= entry.maxFrame) {
                    frame = entry.maxFrame - (frame - entry.maxFrame);
                    entry.direction = -1;
                } else if (frame <= entry.minFrame) {
                    frame = entry.minFrame + (entry.minFrame - frame);
                    entry.direction = 1;
                }
            } else if (frame >= entry.maxFrame || frame <= entry.minFrame) {
                // Play once and hold the end frame, like a door or gear reaching its end position
                frame = entry.direction > 0 ? entry.maxFrame : entry.minFrame;
                entry.playing = false;
            }
            entry.frame = Math.min(entry.maxFrame, Math.max(entry.minFrame, frame));
            state.animationTimeOverrides.set(entry.index, entry.frame / app.msfsFrameRate);
            advanced = true;
        }
        if (advanced && state.overlayLines.length > 0) {
            refreshMeshHighlight(); // the outlines move along
        }
        return advanced;
    };

    // Configurations (Configs tab, logic/view_configs.js): save what is set up now and bring it
    // back later, also with another livery. Not included: material edits (saved on the Materials
    // tab) and settings the browser remembers anyway (emissive, texture size, highlight).
    const configSettings = {
        ibl: app.iblChanged,
        iblIntensity: app.iblIntensityChanged,
        punctualLights: app.punctualLightsChanged,
        exposureSetting: app.exposureChanged,
        toneMap: app.tonemapChanged,
        renderEnv: app.renderEnvChanged,
        blurEnv: app.blurEnvChanged,
        clearColor: app.colorChanged,
        selectedEnvironmentRotation: app.environmentRotationChanged,
        selectedEnvironment: app.selectedEnvironmentChanged,
        debugChannel: app.debugchannelChanged,
        showMsfsInvisibleMaterials: app.showMsfsInvisibleMaterialsChanged,
        msfsNightLighting: app.msfsNightLightingChanged,
        msfsF0Fade: app.msfsF0FadeChanged,
        showMsfsColliders: app.showMsfsCollidersChanged,
        showMsfsLights: app.showMsfsLightsChanged
    };
    const configBehaviorSwitches = ["behaviorApply", "behaviorAnimate", "behaviorEmissiveApply", "behaviorRunUpdates"];

    /** Names of what the shown model consists of, see logic/view_configs.js */
    function configKeys() {
        const items = loadedModelSource?.package ? itemKeys([...msfsPackage.byId.values()]) : new Map();
        return {
            items,
            materials: objectKeys(state.gltf.materials, items),
            animations: objectKeys(state.gltf.animations, items)
        };
    }

    const readViewSettings = () => Object.fromEntries(Object.keys(configSettings).map((name) => [name, app[name]]));

    function applyViewSettings(settings) {
        for (const [name, changed] of Object.entries(configSettings)) {
            const value = settings[name];
            const unknown = value === undefined || (name === "selectedEnvironment" && app.environments[value] === undefined);
            if (!unknown && app[name] !== value) {
                app[name] = value;
                changed.next(value);
            }
        }
    }

    function readCamera() {
        const camera = state.userCamera;
        return {
            yaw: camera.rotAroundY,
            pitch: camera.rotAroundX,
            distance: camera.distance,
            target: [...camera.getTarget()]
        };
    }

    function applyCamera({ yaw, pitch, distance, target }) {
        const camera = state.userCamera;
        camera.rotAroundY = yaw;
        camera.rotAroundX = pitch;
        camera.setRotation(yaw, pitch);
        camera.setDistanceFromTarget(distance, target);
        camera.fitCameraPlanesToExtents(camera.sceneExtents.min, camera.sceneExtents.max);
        redraw = true;
    }

    function readViewConfig() {
        const keys = configKeys();
        const config = {
            settings: readViewSettings(),
            camera: readCamera(),
            hiddenParts: app.packageRows.filter((row) => !row.visible).map((row) => keys.items.get(row.id)),
            hiddenMaterials: app.materialsHidden.map((index) => keys.materials[index]),
            isolatedMaterial: app.materialIsolate ? keys.materials[app.materialsSelected] : undefined
        };
        if (app.msfsAnimationMode) {
            const moved = app.msfsAnimations.filter((entry) => entry.manual);
            config.frames = Object.fromEntries(moved.map((entry) => [keys.animations[entry.index], entry.frame]));
        } else {
            config.playback = {
                animations: app.selectedAnimations.map((index) => keys.animations[index]),
                playing: app.animationState,
                time: state.animationTimer.elapsedSec()
            };
        }
        if (behavior.data !== undefined) {
            config.behavior = {
                switches: Object.fromEntries(configBehaviorSwitches.map((name) => [name, app[name]])),
                time: behavior.store.time, // some codes keep the time they last ran in a variable
                variables: [...behavior.store.values],
                components: behaviorComponentStates()
                    .filter(([, componentState]) => componentState.size > 0)
                    .map(([key, componentState]) => [key, [...componentState]]),
                touched: app.behaviorTouched
            };
        }
        return config;
    }

    /** Returns how many saved parts, materials and animations the shown model doesn't have. */
    function applyViewConfig(config) {
        const keys = configKeys();
        let missing = 0;
        const indicesOf = (names, saved) => {
            const indices = saved.map((name) => names.indexOf(name)).filter((index) => index !== -1);
            missing += saved.length - indices.length;
            return indices;
        };

        applyViewSettings(config.settings);

        const itemIds = [...keys.items.keys()];
        const hiddenIds = new Set(indicesOf([...keys.items.values()], config.hiddenParts).map((index) => itemIds[index]));
        setPackageRowsVisible((row) => !hiddenIds.has(row.id));
        setHiddenMaterials(indicesOf(keys.materials, config.hiddenMaterials));
        const isolated = config.isolatedMaterial === undefined ? [] : indicesOf(keys.materials, [config.isolatedMaterial]);
        app.materialIsolate = isolated.length > 0;
        if (app.materialIsolate) {
            selectMaterial(isolated[0]);
        } else {
            applyMaterialView();
        }

        app.msfsAnimationReset.next(undefined);
        if (config.behavior !== undefined && behavior.data !== undefined) {
            Object.assign(app, config.behavior.switches);
            resetBehaviorState();
            behavior.store.time = config.behavior.time;
            config.behavior.variables.forEach(([key, value]) => behavior.store.values.set(key, value));
            const components = new Map(behaviorComponentStates());
            for (const [name, values] of config.behavior.components) {
                values.forEach(([key, value]) => components.get(name)?.set(key, value));
            }
            app.behaviorTouched = config.behavior.touched;
            if (!app.behaviorAnimate) {
                releaseBehaviorAnimations();
            }
            refreshBehaviorVariables();
            applyBehaviorVisibility();
            applyBehaviorAnimations(true);
            applyBehaviorEmissive();
        }
        if (config.frames !== undefined && app.msfsAnimationMode) {
            // after the behaviors: animations moved in the Animations tab have priority
            const frames = Object.entries(config.frames);
            for (const [name, frame] of frames) {
                indicesOf(keys.animations, [name]).forEach((index) => setMsfsFrame(findMsfsAnimation(index), frame));
            }
        }
        if (config.playback !== undefined && !app.msfsAnimationMode) {
            const { animations, playing, time } = config.playback;
            app.selectedAnimations = indicesOf(keys.animations, animations);
            app.animationState = playing;
            state.animationTimer.pausedTime = time * 1000;
            state.animationTimer.paused = true;
            if (playing) {
                state.animationTimer.unpause();
            }
        }

        applyCamera(config.camera);
        return missing;
    }

    let viewConfigs = []; // [{ name, savedAt, config }] of the shown model

    function refreshViewConfigs() {
        const loaded = state.gltf !== undefined && state.gltf !== emptyGltf;
        viewConfigs = loaded ? readConfigs(shownModelName()) : [];
        app.viewConfigModel = loaded ? shownModelName() : "";
        app.viewConfigs = viewConfigs.map(({ name, savedAt, config }) => ({
            name,
            saved: new Date(savedAt).toLocaleString(),
            content: describeConfig(config)
        }));
    }

    function storeViewConfigs(configs) {
        try {
            writeConfigs(shownModelName(), configs);
        } catch (error) {
            console.error(`The browser could not store the configuration: ${error.message}`);
            return false;
        }
        refreshViewConfigs();
        return true;
    }

    /** Runs once the shown model's behaviors are set up, unless another model was loaded meanwhile. */
    async function whenModelReady(run) {
        const gltf = state.gltf;
        await behavior.ready;
        if (state.gltf === gltf && gltf !== emptyGltf) {
            run();
        }
    }

    // Saving under the name of an existing configuration replaces it.
    app.viewConfigSaved.subscribe((name) =>
        whenModelReady(() => {
            const others = readConfigs(shownModelName()).filter((entry) => entry.name !== name);
            const configs = [...others, { name, savedAt: Date.now(), config: readViewConfig() }];
            configs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
            if (storeViewConfigs(configs)) {
                app.viewConfigName = "";
                app.info(`Saved "${name}"`);
            }
        })
    );
    app.viewConfigApplied.subscribe((name) =>
        whenModelReady(() => {
            const entry = viewConfigs.find((other) => other.name === name);
            const missing = entry === undefined ? 0 : applyViewConfig(entry.config);
            if (missing > 0) {
                app.warn(`"${name}": ${missing} saved parts, materials or animations aren't in this model.`, 6000);
            }
        })
    );
    app.viewConfigDeleted.subscribe((name) =>
        storeViewConfigs(readConfigs(shownModelName()).filter((entry) => entry.name !== name))
    );

    // Performance overlay (Advanced Controls, or ?perf=1 in the URL)
    const perfOverlay = new PerfOverlay(document.getElementById("canvasUI"), softwareRendering);
    app.$watch("showPerfOverlay", (visible) => {
        view.profiler.enabled = visible;
        perfOverlay.setVisible(visible);
        redraw = true;
    });
    if (new URLSearchParams(window.location.search).get("perf") === "1") {
        app.showPerfOverlay = true;
    }
    app.$watch("frustumCulling", (enabled) => {
        state.renderingParameters.frustumCulling = enabled;
        redraw = true;
    });

    // configure the animation loop
    const past = {};
    const update = () => {
        const devicePixelRatio = window.devicePixelRatio || 1;

        redraw |= dragSmoother.tick();
        const tickStart = performance.now();
        redraw |= advanceMsfsAnimations();
        redraw |= tickBehaviorAnimations();
        refreshStaleBehaviorRows();
        const tickTime = performance.now() - tickStart;

        // set the size of the drawingBuffer based on the size it's displayed.
        canvas.width = Math.floor(canvas.clientWidth * devicePixelRatio);
        canvas.height = Math.floor(canvas.clientHeight * devicePixelRatio);
        // animations with a time override hold that position, only the others follow the timer
        redraw |=
            !state.animationTimer.paused &&
            state.animationIndices.some((index) => !state.animationTimeOverrides.has(index));
        redraw |= past.width != canvas.width || past.height != canvas.height;
        redraw |= state.needsRedraw;

        // Do not redraw when loading is in progress
        if (app.loadingComponent !== undefined) {
            redraw = false;
        }

        // Refit view if canvas changes significantly
        if (
            canvas.width / past.width < 0.5 ||
            canvas.width / past.width > 2.0 ||
            canvas.height / past.height < 0.5 ||
            canvas.height / past.height > 2.0
        ) {
            state.userCamera.perspective.aspectRatio = canvas.width / canvas.height;
            state.userCamera.fitViewToScene(state.gltf, state.sceneIndex);
        }

        past.width = canvas.width;
        past.height = canvas.height;

        if (redraw) {
            redraw = false;
            renderAircraft(canvas.width, canvas.height);
            perfOverlay.recordFrame(view.profiler, performance.now(), tickTime);
        }
        perfOverlay.update(performance.now(), view.profiler, state, view.renderer, canvas);

        window.requestAnimationFrame(update);
    };

    // After this start executing animation loop.
    window.requestAnimationFrame(update);

    if (app.workspace !== undefined) {
        // opening the workspace again from the viewer reloads it
        window.addEventListener("beforeunload", (event) => (app.exporting || workspaceEdited) && event.preventDefault());
        loadWorkspaceModel();
    }
};
