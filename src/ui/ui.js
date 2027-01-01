import { createApp } from "vue/dist/vue.cjs.js";
import { Subject } from "rxjs";
import "./sass.scss";
import Buefy from "@ntohq/buefy-next";
import { AnimationsPanel } from "./animations_panel.js";
import { DecalLiveryPanel } from "./decal_livery_panel.js";
import { MaterialsPanel } from "./materials_panel.js";
import { MeshTool } from "./mesh_tool.js";
import { LiveryDialog } from "./livery_dialog.js";
import { MaterialTypes } from "../logic/msfs_material_model.js";
import { PainterWorkspace } from "./painter_workspace.js";

// Types only drawn with "Show Invisible / Collision / Occluder Meshes" (isMsfsInvisibleMaterial in the renderer)
const UndrawnMaterialTypes = ["Invisible", "Environment Occluder"];

// collapseActiveTab ids of the Animations, Inspector, Materials and Behavior tabs (index.html)
const AnimationsTab = 3;
const InspectorTab = 7;
const MaterialsTab = 8;
const DecalLiveryTab = 12;
const BehaviorTab = 9;
const MaxListedPresets = 500; // in the dropdown of the Models tab

const appCreated = createApp({
    data() {
        return {
            sceneChanged: new Subject(),

            debugchannelChanged: new Subject(),
            tonemapChanged: new Subject(),
            skinningChanged: new Subject(),
            inputSmoothingChanged: new Subject(),
            punctualLightsChanged: new Subject(),

            iblChanged: new Subject(),
            blurEnvChanged: new Subject(),
            colorChanged: new Subject(),

            environmentRotationChanged: new Subject(),
            animationPlayChanged: new Subject(),
            animationResetChanged: new Subject(),
            exposureChanged: new Subject(),

            cameraExport: new Subject(),

            captureCanvas: new Subject(),
            iblIntensityChanged: new Subject(),

            floatingPointFramebufferChanged: new Subject(),
            showMsfsInvisibleMaterialsChanged: new Subject(),
            msfsNightLightingChanged: new Subject(),
            msfsF0FadeChanged: new Subject(),
            emissiveMultiplierChanged: new Subject(),
            showMsfsCollidersChanged: new Subject(),
            showMsfsLightsChanged: new Subject(),
            msfsAnimationSelectionChanged: new Subject(),
            msfsAnimationControl: new Subject(),
            msfsAnimationReset: new Subject(),
            inspectorSelectionChanged: new Subject(),
            inspectorFocus: new Subject(),
            highlightChanged: new Subject(),
            maxTextureSizeChanged: new Subject(),
            materialSelectionChanged: new Subject(),
            materialViewChanged: new Subject(),
            materialHiddenChanged: new Subject(),
            // material editor (logic/msfs_material_editor.js): { param, value }, type, { slot, textureIndex }, "folder" | "download"
            materialParamChanged: new Subject(),
            materialTypeChanged: new Subject(),
            materialTextureAssigned: new Subject(),
            materialSaveRequested: new Subject(),
            materialTextureToggled: new Subject(),
            materialReset: new Subject(),
            materialTextureOpened: new Subject(),
            textureViewerChanged: new Subject(),
            modelReloadRequested: new Subject(),
            exportGlbRequested: new Subject(),
            exportTextureSize: 0, // largest exported texture side, 0: as loaded
            exportStatus: "",
            exportPainterRequested: new Subject(),
            // "painter": this browser tab is the export workspace (logic/painter_workspace.js)
            workspace: new URLSearchParams(window.location.search).get("workspace") === "painter" ? "painter" : undefined,
            workspaceTool: "export", // see PainterWorkspace
            workspaceModel: "", // name of the model shown in it
            workspaceError: "",
            painterWorkspaceOpened: new Subject(),
            // mesh tool (ui/mesh_tool.js, logic/mesh_editor.js)
            meshNodes: [], // see MeshEditor.listNodes
            meshNodesSelected: [], // node indices
            meshPrimitive: 0, // of the one selected node, whose UVs are shown
            meshGeometry: undefined, // see MeshEditor.geometry
            meshTexture: undefined, // canvas with its base colour
            meshSelectMode: "node", // what a click in the view selects: node, element, island or face
            meshBox: undefined, // while drawn in the view: { x0, y0, x1, y1 } in pixels of the page
            meshBoxOnlyVisible: true,
            // of the shown primitive, see MeshEditor; frozen, as Vue is slow with large sets
            meshFacesSelected: Object.freeze(new Set()),
            meshFacesRemoved: Object.freeze(new Set()),
            // selected faces of all parts; parts: how many have some
            meshFaceCounts: { removable: 0, restorable: 0, parts: 0 },
            meshNodeSelectionChanged: new Subject(), // node indices
            meshPrimitiveChanged: new Subject(),
            meshFaceSelectionChanged: new Subject(), // { faces, additive } of the shown primitive
            meshFacesInverted: new Subject(),
            meshNodesEdited: new Subject(), // { nodes, removed }
            meshFacesEdited: new Subject(), // { removed }: the selected faces
            painterUdimsChanged: new Subject(),
            painterTexturesRequested: new Subject(), // names of materials in painterSummary
            painterTexturesAvailable: false, // the model is a package, whose textures can be exported
            painterUdims: [], // materials combined into UDIMs (logic/udims.js)
            painterTextureSize: 4096,
            painterSummary: undefined, // what the Painter export would contain: { materials, triangles }
            painterStatus: "",
            painterLodCount: 0, // how many LODs the loaded package has beside LOD 0
            painterWithLods: true, // write them too
            painterLodsChosen: new Subject(),
            exporting: false,
            textureExportRequested: new Subject(), // export of the package's textures: "preset" | "package"
            textureExportCancelled: new Subject(),
            textureExportScope: "preset",
            textureExportStatus: "",
            textureExportRunning: false, // also while a livery is created
            liveryDialogOpened: new Subject(),
            liveryFormChanged: new Subject(), // the changed fields
            liveryCreateRequested: new Subject(),
            liveryDialogOpen: false,
            liveryForm: undefined, // see newLiveryForm in logic/livery_project.js
            liveryChoices: undefined, // what the dialog offers for the loaded aircraft
            liveryCheck: undefined, // { errors, warnings, packageName: the suggested one }
            liveryStatus: "",
            // Decal Livery tab, see ui/decal_livery_panel.js
            decalImported: new Subject(), // .glb files
            decalFileRemoved: new Subject(), // name of the .glb
            decalsChanged: new Subject(), // the changed fields of decals
            decalTexturesChosen: new Subject(), // { id: of the material, files }, assigned by name
            decalExportRequested: new Subject(),
            decals: undefined,
            decalBase: undefined, // title of the livery whose models are extended
            decalStatus: "",
            // Configs tab (logic/view_configs.js), each with the configuration's name
            viewConfigSaved: new Subject(),
            viewConfigApplied: new Subject(),
            viewConfigDeleted: new Subject(),
            viewConfigs: [], // of the shown model: { name, saved, content }
            viewConfigModel: "", // name of the shown model, "" without one
            viewConfigName: "", // the name typed in
            textureFolderAdd: new Subject(),
            textureFolderRemove: new Subject(),
            textureFolderMove: new Subject(),
            textureFolderRescan: new Subject(),
            textureFolderAccess: new Subject(),
            renderEnvChanged: new Subject(),
            addEnvironmentChanged: new Subject(),
            selectedAnimationsChanged: new Subject(),
            selectedEnvironmentChanged: new Subject(),


            validatorChanged: new Subject(),

            fullheight: true,
            right: true,
            scenes: [{ title: "0" }, { title: "1" }],

            animations: [{ title: "None" }],
            tonemaps: [{ title: "None" }],
            debugchannels: [{ title: "None" }],
            statistics: [],

            selectedScene: {},
            selectedAnimations: [],
            disabledAnimations: [],

            animationState: true,

            validationReport: {},
            validationReportDescription: {},
            // logic/validation_summary.js: {problems, expected, counts} for the Validator tab
            validationSummary: undefined,
            validationOpenGroups: {},

            ibl: true,
            iblIntensity: 0.0,
            punctualLights: true,
            renderEnv: true,
            blurEnv: true,
            clearColor: "",
            environmentRotations: [
                { title: "+Z" },
                { title: "-X" },
                { title: "-Z" },
                { title: "+X" }
            ],
            selectedEnvironmentRotation: "+Z",
            environments: [{ index: 0, name: "" }],
            selectedEnvironment: 0,

            debugChannel: "None",
            exposureSetting: 0,
            toneMap: "Khronos PBR Neutral",
            skinning: true,
            inputSmoothing: true,
            floatingPointFramebuffer: true,
            supportsFloatingPointFramebuffer: true,
            showMsfsInvisibleMaterials: false,
            msfsNightLighting: false,
            msfsF0Fade: false,
            // multiplies every material's emissive (Advanced Controls), see main.js. The default
            // was tuned by eye against the sim (A32X).
            emissiveMultiplierDefault: 0.00537,
            emissiveMultiplier: 0.00537,
            showMsfsColliders: true,
            showMsfsLights: false,
            frustumCulling: true,
            // performance overlay on the canvas (logic/perf_overlay.js)
            showPerfOverlay: false,
            // MSFS animation mode: one frame slider per animation instead of auto-play
            msfsAnimationMode: false,
            msfsAnimations: [],
            msfsFrameRate: 30,
            msfsAnimationFilter: "",
            msfsAnimationActiveOnly: false,
            // indices of the animations in the control dock; msfsAnimationAnchor for shift-click ranges
            msfsAnimationSelected: [],
            msfsAnimationAnchor: undefined,
            msfsAnimationGroupsOpen: {},
            msfsAnimationHighlight: true,
            msfsPlayMode: "once",
            msfsAnimationPickInfo: "",
            // Inspector tab: flat node tree (see logic/inspector.js) and the selected node's details
            inspectorNodes: [],
            inspectorExpanded: {},
            inspectorFilter: "",
            inspectorSelected: undefined,
            inspectorDetails: [],
            inspectorMaterialSummary: [],
            // Selection highlight (Display tab), used by the Inspector, Materials and Animations tabs.
            // sRGB hex from the colour picker; main.js converts it to linear for the renderer
            highlightColor: "#ffb33f",
            highlightStrength: 0.55,
            // Largest texture width/height loaded (0: full size), see main.js
            maxTextureSize: 0,
            maxTextureSizes: [
                { value: 0, title: "Full size" },
                { value: 8192, title: "8192" },
                { value: 4096, title: "4096" },
                { value: 2048, title: "2048" },
                { value: 1024, title: "1024" },
                { value: 512, title: "512" }
            ],
            // Materials tab (logic/materials.js): list, selected material's textures and factors
            materialsList: [],
            materialsFilter: "",
            // indices of materials drawn by parts that are not hidden (node visibility)
            materialsShown: [],
            materialsVisibleOnly: true,
            // MSFS packages: collapsed material groups (by sub model)
            materialsCollapsed: {},
            materialsSelected: undefined,
            materialHighlight: true,
            materialIsolate: false,
            // material indices whose parts are not drawn (and not pickable)
            materialsHidden: [],
            materialInfo: [],
            materialTextures: [],
            // Materials tab in the 3ds Max material editor layout (logic/msfs_material_editor.js)
            materialEditor: undefined,
            materialRollouts: { parameters: true, textures: true, info: false, users: false },
            materialTextureSize: "medium",
            materialUsers: [],
            materialEdited: false,
            materialEditedCount: 0,
            // Texture viewer dialog; the pixels are drawn by main.js into #textureViewerCanvas
            textureViewer: {
                open: false,
                title: "",
                file: "",
                textureIndex: undefined,
                channel: "rgb",
                maxSize: 1024,
                width: 0,
                height: 0,
                sourceWidth: 0,
                sourceHeight: 0,
                channelHints: {},
                pixel: ""
            },
            // Behavior tab (logic/msfs_behavior.js, filled by main.js)
            behaviorAvailable: false,
            behaviorSubTab: "visibility",
            behaviorStatus: "",
            behaviorProblems: [],
            // rows: { id, groupId, groupName, groupTitle, label, node, nodeName, code, keys, state }
            behaviorVisibility: [],
            // rows: { id, groupId, groupName, groupTitle, label, animation, name, frameText, code, keys, state }
            behaviorAnimations: [],
            // rows: { id, groupId, groupName, groupTitle, label, node, nodeName, valueText, code, keys, state }
            behaviorEmissive: [],
            // rows: { id, groupId, groupName, groupTitle, label, node, nodeName, flags, code, keys, state }
            behaviorInteractions: [],
            // rows: { key, kind, unit, label, title, users: { visibility, animations, emissive, interactions }, boolean, values, value }
            behaviorVariables: [],
            behaviorInteract: true, // clicking parts in the viewport runs their mouse rect code
            behaviorHover: "", // the clickable part under the cursor
            behaviorLog: [], // what the last clicks did: { id, part, lines, error }
            behaviorTouched: [], // keys of the variables clicks have set
            behaviorApply: true,
            behaviorAnimate: true, // animation codes drive the animations
            behaviorEmissiveApply: true, // emissive codes scale the emissive of their parts
            behaviorRunUpdates: true, // periodic update codes run
            behaviorUpdateCounts: { once: 0, periodic: 0, errors: 0 },
            behaviorVariablesOpen: true,
            behaviorVariableFilter: "",
            behaviorFilter: "",
            behaviorShow: "all",
            behaviorFocus: "", // variable key: list only the codes reading it
            behaviorCollapsed: {},
            behaviorStateIcons: { shown: "●", hidden: "○", parent: "◐", missing: "⚠" },
            behaviorVariableChanged: new Subject(),
            behaviorApplyChanged: new Subject(),
            behaviorAnimateChanged: new Subject(),
            behaviorEmissiveApplyChanged: new Subject(),
            behaviorRunUpdatesChanged: new Subject(),
            // SDK ModelBehaviorDefs folder (logic/behavior_defs.js): { name, status, fileCount, error }
            behaviorDefs: { name: "", status: "none", fileCount: undefined, error: undefined },
            behaviorDefsSupported: true,
            behaviorDefsMissing: false, // a template include was not found
            behaviorDefsPick: new Subject(),
            behaviorDefsAccess: new Subject(),
            behaviorDefsClear: new Subject(),
            behaviorVariablesReset: new Subject(),
            behaviorInteractChanged: new Subject(),
            // { id, events } from the Interactions list: run a mouse rect's code like a click
            behaviorInteractionRun: new Subject(),
            // Texture lookup folders (logic/texture_folders.js rows)
            textureFoldersSupported: true,
            textureFolders: [],
            // Models tab mode: "single" glTF or a whole MSFS "package" (logic/msfs_package.js)
            loadMode: "single",
            loadModeChanged: new Subject(),
            packageUrl: "",
            packageOpenUrl: new Subject(),
            packageOpenFolder: new Subject(),
            packageReadConfigs: new Subject(), // opens a folder dialog, see packageConfigsNeeded
            packageOpenRecent: new Subject(), // entry of recentPackages
            packageRemoveRecent: new Subject(), // entry of recentPackages
            recentPackages: [], // see logic/recent_packages.js
            packageLoadPreset: new Subject(),
            packagePresetSelected: new Subject(), // ID of the preset chosen in the list, "" for none
            packageLiveryChanged: new Subject(),
            packageTextureFoldersFirstChanged: new Subject(),
            packageAddLiveries: new Subject(), // opens a folder dialog
            packageAttachmentToggled: new Subject(),
            packageAttachmentSelected: new Subject(),
            packageSource: "",
            packageStatus: "",
            packageError: "",
            packageConfigsNeeded: false, // the browser hides the .cfg files of the picked folder
            packagePresets: [], // { id, title, group: the SimObject, modular }
            packagePresetFilter: "",
            packageFilterMinimum: 20, // no filter for fewer presets
            selectedPackagePreset: "",
            loadedPackagePreset: "", // preset of the shown model
            // liveries available for the chosen preset ({ id, title, added: from another package });
            // "none" = without livery
            packageLiveries: [],
            packageLiveriesPending: false, // still looking for them
            packageLiveryNote: "", // result of adding liveries
            selectedPackageLivery: "",
            // look for textures in the configured folders before the paths in the glTFs
            packageTextureFoldersFirst: false,
            // rows: { id, depth, name, kind, visible, problems, title, hasChildren }
            packageRows: [],
            packageCollapsed: {},


            activeTabIndex: 0,
            activeTab: 0,
            tabContentHidden: true,
            loadingComponent: undefined,
            showDropDownOverlay: false,
            uploadedHDR: undefined,
            uiVisible: false,
            isMobile: false,
            noUi: false,

            // these are handles for certain ui change related things
            environmentVisiblePrefState: true
        };
    },
    components: { AnimationsPanel, DecalLiveryPanel, LiveryDialog, MaterialsPanel, MeshTool, PainterWorkspace },
    watch: {
        selectedAnimations: function (newValue) {
            this.selectedAnimationsChanged.next(newValue);
        },
        selectedPackagePreset(id) {
            this.packagePresetSelected.next(id);
        },
        // keep a preset selected that the filter lists
        packagePresetFilter() {
            const groups = this.packagePresetGroups;
            if (!groups.some(({ presets }) => presets.some(({ id }) => id === this.selectedPackagePreset))) {
                this.selectedPackagePreset = groups[0]?.presets[0].id ?? "";
            }
        },
    },
    beforeMount: function () {
        // Definition of mobile: https://bulma.io/documentation/start/responsiveness/
        if (document.documentElement.clientWidth > 768) {
            this.uiVisible = true;
            this.isMobile = false;
        } else {
            this.uiVisible = false;
            this.isMobile = true;
        }
        if (this.workspace !== undefined) {
            this.uiVisible = true; // there is no button to show it
        }
        const queryString = window.location.search;
        const urlParams = new URLSearchParams(queryString);
        const noUI = urlParams.get("noUI");
        if (noUI !== null) {
            this.uiVisible = false;
            this.noUI = true;
        }
    },
    mounted: function () {
        // test if webgl is present
        const canvas = document.getElementById("canvas");
        const context = canvas.getContext("webgl2", {
            alpha: false,
            antialias: true
        });
        if (context === undefined || context === null) {
            this.error(
                "The sample viewer requires WebGL 2.0, which is not supported by this browser or device. " +
                    "Please try again with another browser, or check https://get.webgl.org/webgl2/ " +
                    "if you believe you are seeing this message in error.",
                15000
            );
        }

        if (this.workspace !== undefined) {
            return; // without the tabs
        }

        // remove input class from color picker (added by default by buefy)
        const colorPicker = document.getElementById("clearColorPicker");
        colorPicker.classList.remove("input");

        // change styling of tab-bar
        this.$nextTick(function () {
            // Code that will run only after the
            // entire view has been rendered

            let navElement = document.getElementById("tabsContainer").childNodes[0];

            if (!this.isMobile) {
                navElement.style.width = "100px";
            }

            let ulElement = navElement.childNodes[0];
            while (ulElement) {
                if (ulElement.nodeName === "UL") {
                    break;
                }
                ulElement = ulElement.nextElementSibling;
            }

            // Avoid margin on top for mobile devices
            if (this.isMobile) {
                let liElement = ulElement.childNodes[0];
                while (liElement) {
                    if (liElement.nodeName === "LI") {
                        break;
                    }
                    liElement = liElement.nextElementSibling;
                }
                liElement.style.marginTop = "0px";
            }
        });
    },
    computed: {
        viewConfigExists() {
            return this.viewConfigs.some(({ name }) => name === this.viewConfigName.trim());
        },
        // The SimObjects with their presets that match all words of the filter
        packagePresetGroups() {
            const words = this.packagePresetFilter.toLowerCase().split(/\s+/).filter((word) => word !== "");
            const groups = new Map();
            for (const preset of this.packagePresets) {
                const text = `${preset.group} ${preset.title}`.toLowerCase();
                if (!words.every((word) => text.includes(word))) {
                    continue;
                }
                if (!groups.has(preset.group)) {
                    groups.set(preset.group, { name: preset.group, presets: [] });
                }
                groups.get(preset.group).presets.push(preset);
            }
            return [...groups.values()];
        },
        // The SimObject of the selected preset; choosing another one selects its first preset
        selectedPackageObject: {
            get() {
                return this.packagePresets.find(({ id }) => id === this.selectedPackagePreset)?.group ?? "";
            },
            set(name) {
                this.selectedPackagePreset = this.packagePresetGroups.find((group) => group.name === name)?.presets[0].id ?? "";
            }
        },
        selectedPackageGroupPresets() {
            return this.packagePresetGroups.find(({ name }) => name === this.selectedPackageObject)?.presets ?? [];
        },
        // A SimObject can have thousands of variations, too many for a dropdown. The selected one
        // is always listed.
        listedPackagePresets() {
            const presets = this.selectedPackageGroupPresets;
            const listed = presets.slice(0, MaxListedPresets);
            const selected = presets.find(({ id }) => id === this.selectedPackagePreset);
            return selected === undefined || listed.includes(selected) ? listed : [selected, ...listed];
        },
        hiddenPackagePresetCount() {
            return this.selectedPackageGroupPresets.length - this.listedPackagePresets.length;
        },
        selectedPackagePresetIsModular() {
            return this.packagePresets.find(({ id }) => id === this.selectedPackagePreset)?.modular === true;
        },
        loadedPackagePresetIsModular() {
            return this.packagePresets.find(({ id }) => id === this.loadedPackagePreset)?.modular === true;
        },
        // rows whose ancestors are all expanded
        visiblePackageRows() {
            const rows = [];
            let hiddenBelow = Infinity;
            for (const row of this.packageRows) {
                if (row.depth > hiddenBelow) {
                    continue;
                }
                hiddenBelow = Infinity;
                rows.push(row);
                if (row.hasChildren && this.packageCollapsed[row.id]) {
                    hiddenBelow = row.depth;
                }
            }
            return rows;
        },
        packageProblemCount() {
            return this.packageRows.filter((row) => row.problems.length > 0).length;
        },
        textureFoldersNeedAccess() {
            return this.textureFolders.some((folder) => folder.status === "needsAccess");
        },
        inspectorOpen() {
            return this.activeTab === InspectorTab && !this.tabContentHidden;
        },
        materialsOpen() {
            if (this.workspace !== undefined) {
                return this.workspaceTool === "materials";
            }
            return this.activeTab === MaterialsTab && !this.tabContentHidden;
        },
        decalTabOpen() {
            return this.activeTab === DecalLiveryTab; // also while its content is collapsed
        },
        materialsSelectedRow() {
            return this.materialsList.find((row) => row.index === this.materialsSelected);
        },
        // Without those of hidden parts, unless they are to be listed too
        listedMaterials() {
            if (!this.materialsVisibleOnly) {
                return this.materialsList;
            }
            const shown = new Set(this.materialsShown);
            return this.materialsList.filter((row) => shown.has(row.index));
        },
        visibleMaterials() {
            const filter = this.materialsFilter.trim().toLowerCase();
            return this.listedMaterials.filter(
                (row) =>
                    filter === "" ||
                    row.search.includes(filter) ||
                    row.type?.toLowerCase().includes(filter) ||
                    String(row.index) === filter
            );
        },
        // The MSFS types of the listed materials, in the order of the 3ds Max material
        materialTypes() {
            const hidden = new Set(this.materialsHidden);
            return MaterialTypes.map((name) => {
                const rows = this.listedMaterials.filter((row) => row.type === name);
                const drawn = !UndrawnMaterialTypes.includes(name) || this.showMsfsInvisibleMaterials;
                const shown = drawn ? rows.filter((row) => !hidden.has(row.index)).length : 0;
                return { name, count: rows.length, shown };
            }).filter(({ count }) => count > 0);
        },
        // The list as displayed: material rows, under group headers when rows have a group
        materialDisplayRows() {
            const rows = this.visibleMaterials;
            if (!rows.some((row) => row.group !== undefined)) {
                return rows.map((row) => ({ type: "material", key: `m${row.index}`, row }));
            }
            const groups = new Map();
            for (const row of rows) {
                const group = row.group ?? { key: "other", label: "Other", order: Infinity };
                if (!groups.has(group.key)) {
                    groups.set(group.key, { ...group, rows: [] });
                }
                groups.get(group.key).rows.push(row);
            }
            const display = [];
            for (const group of [...groups.values()].sort((a, b) => a.order - b.order)) {
                const collapsed = this.materialsCollapsed[group.key] && this.materialsFilter.trim() === "";
                display.push({ type: "group", key: `g${group.key}`, group, count: group.rows.length, collapsed });
                if (!collapsed) {
                    display.push(...group.rows.map((row) => ({ type: "material", key: `m${row.index}`, row })));
                }
            }
            return display;
        },
        materialGroupCount() {
            return this.materialDisplayRows.filter((entry) => entry.type === "group").length;
        },
        inspectorSelectedRow() {
            return this.inspectorNodes.find((row) => row.index === this.inspectorSelected);
        },
        visibleInspectorRows() {
            const filter = this.inspectorFilter.trim().toLowerCase();
            if (filter !== "") {
                // matches plus their ancestors, so each match keeps its place in the hierarchy
                const byIndex = new Map(this.inspectorNodes.map((row) => [row.index, row]));
                const shown = new Set();
                for (const row of this.inspectorNodes) {
                    const haystack = [row.name, row.uniqueId ?? "", ...row.tags].join(" ").toLowerCase();
                    if (!haystack.includes(filter)) {
                        continue;
                    }
                    for (let index = row.index; index !== undefined && !shown.has(index); index = byIndex.get(index).parent) {
                        shown.add(index);
                    }
                }
                return this.inspectorNodes.filter((row) => shown.has(row.index));
            }
            const rows = [];
            let collapsedDepth = Infinity;
            for (const row of this.inspectorNodes) {
                if (row.depth > collapsedDepth) {
                    continue;
                }
                collapsedDepth = Infinity;
                rows.push(row);
                if (row.childCount > 0 && !this.inspectorExpanded[row.index]) {
                    collapsedDepth = row.depth;
                }
            }
            return rows;
        },
        meshToolOpen() {
            return this.workspace !== undefined && this.workspaceTool === "mesh";
        },
        animationsOpen() {
            if (this.workspace !== undefined) {
                return this.workspaceTool === "animations";
            }
            return this.activeTab === AnimationsTab && !this.tabContentHidden;
        },
        behaviorOpen() {
            return this.activeTab === BehaviorTab && !this.tabContentHidden && this.behaviorAvailable;
        },
        // [{name, count, open, entries}] by name prefix; filtering shows all matches expanded
        msfsAnimationGroups() {
            const filter = this.msfsAnimationFilter.trim().toLowerCase().replace(/_/g, " ");
            const filtering = filter !== "" || this.msfsAnimationActiveOnly;
            const groups = new Map();
            for (const entry of this.msfsAnimations) {
                let group = groups.get(entry.group);
                if (group === undefined) {
                    group = { name: entry.group, count: 0, entries: [] };
                    groups.set(entry.group, group);
                }
                group.count++;
                if ((filter === "" || entry.search.includes(filter)) && (!this.msfsAnimationActiveOnly || entry.active)) {
                    group.entries.push(entry);
                }
            }
            const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
            return [...groups.values()]
                .filter((group) => !filtering || group.entries.length > 0)
                .sort((a, b) => (a.name === "Other") - (b.name === "Other") || collator.compare(a.name, b.name))
                .map((group) => ({
                    ...group,
                    open: filtering || groups.size === 1 || this.msfsAnimationGroupsOpen[group.name] === true,
                    entries: group.entries.sort((a, b) => collator.compare(a.short, b.short))
                }));
        },
        visibleMsfsAnimations() {
            return this.msfsAnimationGroups.filter((group) => group.open).flatMap((group) => group.entries);
        },
        selectedMsfsAnimations() {
            return this.msfsAnimationSelected
                .map((index) => this.msfsAnimations.find((entry) => entry.index === index))
                .filter((entry) => entry !== undefined);
        },
        // Dock slider position: frames for one animation, 0..1 progress for several
        msfsDockProgress() {
            const entries = this.selectedMsfsAnimations;
            if (entries.length === 0) {
                return 0;
            }
            const entry = entries[0];
            return entry.maxFrame > entry.minFrame ? (entry.frame - entry.minFrame) / (entry.maxFrame - entry.minFrame) : 0;
        },
        behaviorHiddenCount() {
            return this.behaviorVisibility.filter((row) => row.state === "hidden" || row.state === "parent").length;
        },
        behaviorDarkCount() {
            return this.behaviorEmissive.filter((row) => row.state === "hidden").length;
        },
        behaviorAnimationCounts() {
            const rows = this.behaviorAnimations;
            return {
                bound: rows.filter((row) => row.state !== "missing").length,
                moving: rows.filter((row) => row.state === "parent").length,
                missing: rows.filter((row) => row.state === "missing").length
            };
        },
        // the variables read by the codes of the open sub-tab
        // (Interactions: the variables clicks have set so far)
        shownBehaviorVariables() {
            const filter = this.behaviorVariableFilter.trim().toLowerCase();
            const touched = this.behaviorSubTab === "interactions" ? new Set(this.behaviorTouched) : undefined;
            return this.behaviorVariables.filter(
                (variable) =>
                    (touched !== undefined ? touched.has(variable.key) : variable.users[this.behaviorSubTab] > 0) &&
                    (filter === "" || variable.key.toLowerCase().includes(filter))
            );
        },
        behaviorFocusLabel() {
            return this.behaviorVariables.find((variable) => variable.key === this.behaviorFocus)?.label ?? this.behaviorFocus;
        },
        // rows of the open sub-tab after the filters, grouped by the attachment they come from.
        // "hidden" counts hidden parts (visibility) or animations not at their keyframe yet.
        behaviorGroups() {
            const filter = this.behaviorFilter.trim().toLowerCase();
            const groups = [];
            const byId = new Map();
            const rows = {
                animations: this.behaviorAnimations,
                emissive: this.behaviorEmissive,
                interactions: this.behaviorInteractions
            }[this.behaviorSubTab] ?? this.behaviorVisibility;
            for (const row of rows) {
                if (this.behaviorFocus !== "" && !row.keys.includes(this.behaviorFocus)) {
                    continue;
                }
                if (this.behaviorShow === "hidden" && row.state !== "hidden" && row.state !== "parent") {
                    continue;
                }
                if (this.behaviorShow === "shown" && row.state !== "shown") {
                    continue;
                }
                if (filter !== "" && !row.label.toLowerCase().includes(filter) && !row.code.toLowerCase().includes(filter)) {
                    continue;
                }
                let group = byId.get(row.groupId);
                if (group === undefined) {
                    group = { id: row.groupId, name: row.groupName, title: row.groupTitle, rows: [], hidden: 0 };
                    byId.set(row.groupId, group);
                    groups.push(group);
                }
                group.rows.push(row);
                if (row.state === "hidden" || row.state === "parent") {
                    group.hidden++;
                }
            }
            return groups;
        },
        msfsDockPlaying() {
            return this.selectedMsfsAnimations.some((entry) => entry.playing);
        }
    },
    methods: {
        async copyToClipboard(text) {
            try {
                await navigator.clipboard.writeText(text);
                this.$buefy.toast.open({
                    message: "Copied to clipboard",
                    type: "is-success"
                });
                // eslint-disable-next-line no-unused-vars
            } catch (err) {
                this.error("Error copying to clipboard.");
            }
        },
        downloadJSON(filename, json) {
            const text = JSON.stringify(json, undefined, 4);
            const dataURL = "data:application/json;charset=utf-8," + encodeURIComponent(text);
            const element = document.createElement("a");
            element.setAttribute("href", dataURL);
            element.setAttribute("download", filename);
            element.style.display = "none";
            document.body.appendChild(element);
            element.click();
            document.body.removeChild(element);
        },

        /**
         * Creates a div string summarizing the given issues.
         *
         * If the given issues are empty or do not contain any errors,
         * warnings, or infos, then the empty string is returned.
         *
         * Otherwise, the div contains the number of errors/warnings/infos
         * with an appropriate background color. When all warnings of
         * the given report are ignored, then this will only be a
         * small "info" div. Clicking on that will expand the details
         * about the ignored warnings.
         *
         * @param {any} issues The `issues` property that is part of
         * the validation report of the glTF Validator
         * @returns The div string
         */
        getValidationInfoDiv: function (issues) {
            let info = "";
            let color = "white";
            const padding = this.isMobile ? "right:-3px;top:-18px;" : "right:-18px;top:-18px;";
            if (this.validationReport?.error) {
                info = "X";
                color = "red";
                return (
                    `<div style="display:flex;color:black; position:absolute; ${padding} ` +
                    `font-size:80%; font-weight:bold; background-color:${color}; border-radius:50%; width:fit-content; ` +
                    `min-width:2rem; align-items:center;aspect-ratio:1/1;justify-content:center;">${info}</div>`
                );
            }
            if (!issues) {
                return "";
            }
            if (issues.numErrors > 0) {
                info = `${issues.numErrors}`;
                color = "red";
            } else if (issues.numWarnings > 0) {
                const allIgnored =
                    issues.numWarnings === this.validationReportDescription?.numIgnoredWarnings;
                if (allIgnored) {
                    info = "i";
                    color = "lightBlue";
                } else {
                    info = `${issues.numWarnings}`;
                    color = "yellow";
                }
            } else if (issues.numInfos > 0) {
                info = `${issues.numInfos}`;
            }
            if (info.length > 3) {
                info = "999+";
            }
            if (info === "") {
                return "";
            }
            const infoDiv =
                `<div style="display:flex;color:black; position:absolute; ${padding} ` +
                `font-size:80%; font-weight:bold; background-color:${color}; border-radius:50%; width:fit-content; ` +
                `min-width:2rem; align-items:center;aspect-ratio:1/1;justify-content:center;">${info}</div>`;
            return infoDiv;
        },

        getValidationCounter: function () {
            // Expected and harmless messages (see validation_summary.js) do not count
            const infoDiv = this.getValidationInfoDiv(this.validationSummary?.counts ?? this.validationReport?.issues);
            if (this.tabContentHidden === false && this.activeTab === 2) {
                return (
                    `<div style="position:relative; width:50px; height:100%">` +
                    `<img src="assets/ui/Capture 50X50.svg" width="50px" height="100%">` +
                    infoDiv +
                    `</div>`
                );
            }
            return (
                `<div style="position:relative; width:50px; height:100%">` +
                `<img src="assets/ui/Capture 30X30.svg" width="30px">` +
                infoDiv +
                `</div>`
            );
        },
        iblTriggered: function (value) {
            if (value == false) {
                this.environmentVisiblePrefState = this.renderEnv;
                this.renderEnv = false;
                this.renderEnvChanged.next(false);
            } else {
                this.renderEnv = this.environmentVisiblePrefState;
                this.renderEnvChanged.next(this.renderEnv);
            }
        },
        collapseActiveTab: function (event, item) {
            if (item === this.activeTab) {
                this.tabContentHidden = !this.tabContentHidden;

                if (this.tabContentHidden) {
                    // remove is-active class if tabs are hidden
                    event.stopPropagation();

                    const navElements =
                        document.getElementById("tabsContainer").children[0].children[0].children;
                    for (let elem of navElements) {
                        elem.classList.remove("is-active");
                    }
                } else {
                    // add is-active class to correct element
                    const activeNavElement =
                        document.getElementById("tabsContainer").children[0].children[0].children[
                            this.activeTabIndex
                        ];
                    activeNavElement.classList.add("is-active");
                }
            } else {
                // reset tab visibility
                this.tabContentHidden = false;
            }
            this.activeTab = item;
        },
        textureFolderStatus(folder) {
            switch (folder.status) {
                case "scanning":
                    return "scanning…";
                case "ready":
                    return `${folder.fileCount.toLocaleString()}${folder.truncated ? "+" : ""} textures`;
                case "needsAccess":
                    return "access needed";
                default:
                    return `error: ${folder.error}`;
            }
        },
        msfsSummaryCount(status) {
            return this.inspectorMaterialSummary.filter((row) => row.status === status).length;
        },
        toggleInspectorNode(index) {
            this.inspectorExpanded[index] = !this.inspectorExpanded[index];
        },
        setInspectorExpandedAll(expanded) {
            const state = {};
            for (const row of this.inspectorNodes) {
                state[row.index] = expanded;
            }
            this.inspectorExpanded = state;
        },
        msfsAnimationProgress(entry) {
            return entry.maxFrame > entry.minFrame ? ((entry.frame - entry.minFrame) / (entry.maxFrame - entry.minFrame)) * 100 : 0;
        },
        // Click: select one; Ctrl/Cmd-click: add or remove; Shift-click: range in the visible order
        selectMsfsAnimation(index, event) {
            let selected;
            if (event?.shiftKey && this.msfsAnimationAnchor !== undefined) {
                const order = this.visibleMsfsAnimations.map((entry) => entry.index);
                const from = order.indexOf(this.msfsAnimationAnchor);
                const to = order.indexOf(index);
                if (from !== -1 && to !== -1) {
                    selected = order.slice(Math.min(from, to), Math.max(from, to) + 1);
                }
            }
            if (selected === undefined) {
                if (event?.ctrlKey || event?.metaKey) {
                    selected = this.msfsAnimationSelected.includes(index)
                        ? this.msfsAnimationSelected.filter((i) => i !== index)
                        : [...this.msfsAnimationSelected, index];
                } else {
                    selected = [index];
                }
                this.msfsAnimationAnchor = index;
            }
            this.msfsAnimationSelectionChanged.next(selected);
        },
        selectShownMsfsAnimations() {
            this.msfsAnimationSelectionChanged.next(this.visibleMsfsAnimations.map((entry) => entry.index));
        },
        toggleMsfsAnimationGroup(name) {
            this.msfsAnimationGroupsOpen[name] = !this.msfsAnimationGroupsOpen[name];
        },
        // After a viewport pick: open the groups of the selected animations and scroll to the first
        revealMsfsAnimations(indices) {
            for (const entry of this.msfsAnimations) {
                if (indices.includes(entry.index)) {
                    this.msfsAnimationGroupsOpen[entry.group] = true;
                }
            }
            this.$nextTick(() => {
                document.getElementById(`msfsAnimRow${indices[0]}`)?.scrollIntoView({ block: "nearest" });
            });
        },
        toggleValidationGroup(key) {
            this.validationOpenGroups[key] = !this.validationOpenGroups[key];
        },
        showValidationItem(item) {
            if (item.node !== undefined) {
                this.showInspectorNode(item.node);
            } else if (item.material !== undefined) {
                this.showMaterial(item.material);
            }
        },
        saveViewConfig() {
            const name = this.viewConfigName.trim();
            if (name !== "") {
                this.viewConfigSaved.next(name);
            }
        },
        deleteViewConfig(name) {
            this.$buefy.dialog.confirm({
                message: "Delete this configuration? It can't be restored.",
                confirmText: "Delete",
                type: "is-danger",
                onConfirm: () => this.viewConfigDeleted.next(name)
            });
        },
        // Switches to a sidebar tab by clicking its header, as the user would.
        showTab(id) {
            if (this.activeTab !== id || this.tabContentHidden) {
                document.getElementById(`tabHeader${id}`)?.click();
            }
        },
        showMaterial(index) {
            this.showTab(MaterialsTab);
            this.materialSelectionChanged.next(index);
        },
        // 3 significant digits, no trailing zeros
        formatEmissiveMultiplier(value) {
            return Number(value.toPrecision(3));
        },
        showMsfsAnimation(index) {
            this.showTab(AnimationsTab);
            this.msfsAnimationSelectionChanged.next([index]);
        },
        toggleBehaviorGroup(id) {
            this.behaviorCollapsed = { ...this.behaviorCollapsed, [id]: !this.behaviorCollapsed[id] };
        },
        showInspectorNode(index) {
            if (this.workspace !== undefined) {
                this.workspaceTool = "mesh"; // there is no Inspector
                this.$nextTick(() => this.meshNodeSelectionChanged.next([index]));
                return;
            }
            this.showTab(InspectorTab);
            this.inspectorSelectionChanged.next(index);
            this.revealInspectorNode(index);
        },
        // Shows or hides the parts using a material; main.js applies the new list.
        setMaterialHidden(index, hidden) {
            const others = this.materialsHidden.filter((other) => other !== index);
            this.materialHiddenChanged.next(hidden ? [...others, index] : others);
        },
        // Shows or hides all materials of an MSFS type, also those of parts that are hidden now
        setMaterialTypeShown(type, shown) {
            const hidden = new Set(this.materialsHidden);
            const setHidden = (name, hide) => {
                for (const { index } of this.materialsList.filter((row) => row.type === name)) {
                    hide ? hidden.add(index) : hidden.delete(index);
                }
            };
            setHidden(type, !shown);
            if (UndrawnMaterialTypes.includes(type)) {
                // drawn or not by one switch in the Advanced Controls: on while any of these types
                // is shown, with the others hidden
                const others = this.materialTypes.filter(({ name }) => name !== type && UndrawnMaterialTypes.includes(name));
                const draw = shown || others.some((other) => other.shown > 0);
                if (!draw) {
                    UndrawnMaterialTypes.forEach((name) => setHidden(name, false));
                } else if (!this.showMsfsInvisibleMaterials) {
                    others.forEach(({ name }) => setHidden(name, true));
                }
                if (draw !== this.showMsfsInvisibleMaterials) {
                    this.showMsfsInvisibleMaterials = draw;
                    this.showMsfsInvisibleMaterialsChanged.next(draw);
                }
            }
            this.materialHiddenChanged.next([...hidden]);
        },
        revealMeshNode(index) {
            this.$nextTick(() => {
                document.getElementById(`meshRow${index}`)?.scrollIntoView({ block: "nearest" });
            });
        },
        revealMaterial(index) {
            const group = this.materialsList.find((row) => row.index === index)?.group;
            if (group !== undefined && this.materialsCollapsed[group.key]) {
                this.materialsCollapsed = { ...this.materialsCollapsed, [group.key]: false };
            }
            this.$nextTick(() => {
                document.getElementById(`materialRow${index}`)?.scrollIntoView({ block: "nearest" });
            });
        },
        // Expands the selected node's ancestors and scrolls its row into view (after a viewport pick).
        revealInspectorNode(index) {
            const byIndex = new Map(this.inspectorNodes.map((row) => [row.index, row]));
            for (let parent = byIndex.get(index)?.parent; parent !== undefined; parent = byIndex.get(parent).parent) {
                this.inspectorExpanded[parent] = true;
            }
            this.$nextTick(() => {
                document.getElementById(`inspectorRow${index}`)?.scrollIntoView({ block: "nearest" });
            });
        },
        toggleMaterialGroup(key) {
            this.materialsCollapsed = { ...this.materialsCollapsed, [key]: !this.materialsCollapsed[key] };
        },
        setMaterialGroupsCollapsed(collapsed) {
            const state = {};
            for (const row of this.materialsList) {
                if (row.group !== undefined) {
                    state[row.group.key] = collapsed;
                }
            }
            this.materialsCollapsed = state;
        },
        togglePackageCollapsed(id) {
            this.packageCollapsed = { ...this.packageCollapsed, [id]: !this.packageCollapsed[id] };
        },
        setPackageCollapsedAll(collapsed) {
            const state = {};
            for (const row of this.packageRows) {
                if (row.hasChildren) {
                    state[row.id] = collapsed;
                }
            }
            this.packageCollapsed = state;
        },
        info(message) {
            this.$buefy.toast.open({
                message: message,
                type: "is-success",
                duration: 4000
            });
        },
        warn(message, duration = 2000) {
            this.$buefy.toast.open({
                message: message,
                type: "is-warning",
                duration: duration
            });
        },
        error(message, duration = 5000) {
            this.$buefy.toast.open({
                message: message,
                type: "is-danger",
                duration: duration
            });
        },
        goToLoadingState() {
            if (this.loadingComponent !== undefined) {
                return;
            }
            this.loadingComponent = this.$buefy.loading.open({
                container: null
            });
        },
        exitLoadingState() {
            if (this.loadingComponent === undefined) {
                return;
            }
            this.loadingComponent.close();
            this.loadingComponent = undefined;
        },
        onFileChange(e) {
            const file = e.target.files[0];
            this.addEnvironmentChanged.next({ hdr_path: file });
        },

        toggleUI() {
            this.uiVisible = !this.uiVisible;
        }
    }
});

appCreated.use(Buefy);

// general components
appCreated.component("toggle-button", {
    props: ["ontext", "offtext", "btnClass", "modelValue"],
    emits: ["buttonclicked", "update:modelValue"],
    template: "#toggleButtonTemplate",
    data() {
        return {
            name: "Play",
            isOn: false
        };
    },
    mounted() {
        this.name = this.offtext;
        // Initialize state from modelValue prop if provided
        if (this.modelValue !== undefined) {
            this.isOn = this.modelValue;
            this.name = this.isOn ? this.ontext : this.offtext;
        }
    },
    watch: {
        // Watch for external changes to modelValue
        modelValue(newValue) {
            if (newValue !== this.isOn) {
                this.isOn = newValue;
                this.name = this.isOn ? this.ontext : this.offtext;
            }
        }
    },
    methods: {
        buttonclicked: function () {
            this.isOn = !this.isOn;
            this.name = this.isOn ? this.ontext : this.offtext;
            this.$emit("buttonclicked", this.isOn);
            this.$emit("update:modelValue", this.isOn);
        },
        setState: function (value) {
            this.isOn = value;
            this.name = this.isOn ? this.ontext : this.offtext;
            this.$emit("update:modelValue", this.isOn);
        }
    }
});
appCreated.component("json-to-ui-template", {
    props: ["data", "isinner"],
    template: "#jsonToUITemplate"
});

export const app = appCreated.mount("#app");

const canvasUI = createApp({
    data() {
        return {
            timer: null
        };
    },
    methods: {}
});

canvasUI.use(Buefy);

canvasUI.mount("#canvasUI");

// pipe error messages to UI
(() => {
    const originalWarn = console.warn;
    const originalError = console.error;

    console.warn = function (txt) {
        app.warn(txt);
        originalWarn.apply(console, arguments);
    };
    console.error = function (txt) {
        app.error(txt);
        originalError.apply(console, arguments);
    };

    window.onerror = function (msg, url, lineNo, columnNo, error) {
        // If error is not from the sample viewer, ignore it
        if (url === undefined || url === null || url === "") {
            return;
        }
        app.error(
            [
                "Message: " + msg,
                "URL: " + url,
                "Line: " + lineNo,
                "Column: " + columnNo,
                "Error object: " + JSON.stringify(error)
            ].join(" - ")
        );
    };
})();
