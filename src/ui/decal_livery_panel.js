// Content of the "Decal Livery" tab: decals for the loaded aircraft from a cut Painter export
// (see logic/decal_livery.js), or ready-made ones, whose materials can be edited like in 3ds Max.

import { buildMaterialEditor, changedKeys, setMaterialParam, setMaterialTexture } from "../logic/msfs_material_editor.js";
import { setMaterialType } from "../logic/msfs_material_model.js";
import { MaterialEditor } from "./material_editor.js";

const NewColors = ["#c8102e", "#0b2f6b", "#f2a900", "#1f7a3d", "#111111", "#8a8d8f", "#ffffff"];

export const DecalLiveryPanel = {
    components: { MaterialEditor },
    props: {
        // undefined before the first import, else { files: { name, count: of parts, lods: numbers of the lower ones, lodProblems }[], parts: { key,
        // file, name, target, tag, areas: { key, material, color, triangles, tiles: keys, isCut, sheet }[],
        // problem, warning }[], tiles: { key, udim, name, texture }[], removed, materials: { id, name, color: "#rrggbb", textures: tile key
        // -> File, for ready-made decals also sheet, model, original, files }[], assigned: area key -> material ID (areas without one aren't used), lift: mm, lodLifts: lower LOD -> mm (else lift), isShown: on the aircraft, shownLod }
        decals: { type: Object, default: undefined },
        base: { type: String, default: undefined }, // title of the base livery
        busy: Boolean,
        status: { type: String, default: "" }
    },
    emits: ["import", "remove", "change", "textures", "export"],
    data() {
        return {
            filter: "",
            show: "all", // or "cut", "unused", a material's ID
            opened: {}, // key of a group -> whether its parts are listed
            rollouts: { parameters: true, textures: true }, // of the material editors
            textureSize: "medium"
        };
    },
    created() {
        this.urls = new Map(); // File -> URL to show it
    },
    beforeUnmount() {
        this.urls.forEach((url) => URL.revokeObjectURL(url));
    },
    computed: {
        areas() {
            return this.decals.parts.flatMap(({ areas, ...part }) => areas.map((area) => ({ ...part, ...area })));
        },
        /** The areas that pass the filters by file and color of the mask, the brightest first, or sheet. */
        groups() {
            const filter = this.filter.trim().toLowerCase();
            const isShown = {
                all: () => true,
                cut: ({ isCut }) => isCut,
                unused: ({ key }) => this.decals.assigned[key] === undefined
            };
            const matches = isShown[this.show] ?? (({ key }) => this.decals.assigned[key] === this.show);
            const groups = new Map(); // file -> color or sheet -> areas
            for (const area of this.areas.filter((one) => matches(one) && one.name.toLowerCase().includes(filter))) {
                const color = area.sheet ?? area.color ?? "#ffffff";
                const byColor = groups.get(area.file) ?? groups.set(area.file, new Map()).get(area.file);
                byColor.set(color, [...(byColor.get(color) ?? []), area]);
            }
            return [...groups].flatMap(([file, byColor]) =>
                [...byColor].sort(([a], [b]) => (a < b ? 1 : -1)).map(([color, areas], index) => {
                    const usable = areas.filter(({ problem }) => problem === undefined);
                    const ids = new Set(usable.map(({ key }) => this.decals.assigned[key] ?? ""));
                    const { sheet, material } = areas[0];
                    const maskName = color === "#ffffff" ? "White or not cut" : color.substring(1).toUpperCase();
                    return {
                        key: `${file}/${color}`,
                        file: index === 0 && this.decals.files.length > 1 ? file : undefined, // its heading
                        color: sheet === undefined ? color : undefined,
                        name: sheet === undefined ? maskName : material,
                        areas,
                        usable,
                        assigned: ids.size > 1 ? "mixed" : [...ids][0]
                    };
                })
            );
        },
        /** The LODs the files have, each with its height. */
        lifts() {
            const lods = new Set([0, ...this.decals.files.flatMap((file) => file.lods)]);
            const { lift, lodLifts } = this.decals;
            return [...lods].sort((a, b) => a - b).map((lod) => ({ lod, lift: lodLifts[lod] ?? lift }));
        },
        usedCount() {
            return Object.keys(this.decals.assigned).length;
        },
        materialById() {
            return new Map(this.decals.materials.map((material) => [material.id, material]));
        },
        /** Material ID -> what the material editor shows, for ready-made decals */
        editors() {
            const sheets = this.decals.materials.filter(({ model }) => model !== undefined);
            return new Map(
                sheets.map(({ id, model, original, files }) => {
                    const changed = changedKeys(model, original);
                    const editor = buildMaterialEditor(model, {
                        msfs: true,
                        changed,
                        describeTexture: (index) => ({
                            file: files[index].name,
                            thumbnail: this.urlOf(files[index]),
                            status: "ok"
                        }),
                        textureChoices: files.map(({ name }, index) => ({ index, label: name }))
                    });
                    return [id, { ...editor, isEdited: changed.size > 0 }];
                })
            );
        },
        /** Material ID -> { count: of its areas, tiles: those its areas are in } */
        usage() {
            const usage = new Map(this.decals.materials.map(({ id }) => [id, { count: 0, keys: new Set() }]));
            for (const { key: area, tiles } of this.areas) {
                const used = usage.get(this.decals.assigned[area]);
                if (used !== undefined) {
                    used.count++;
                    tiles.forEach((key) => used.keys.add(key));
                }
            }
            return new Map(
                [...usage].map(([id, { count, keys }]) => [
                    id,
                    { count, tiles: this.decals.tiles.filter(({ key }) => keys.has(key)) }
                ])
            );
        }
    },
    watch: {
        "decals.materials"() {
            if (typeof this.show === "number" && !this.materialById.has(this.show)) {
                this.show = "all";
            }
        }
    },
    methods: {
        /** @param {string} value of a dropdown: ID of the material, or "": the areas aren't used */
        assign(areas, value) {
            const assigned = { ...this.decals.assigned };
            for (const { key } of areas) {
                if (value === "") {
                    delete assigned[key];
                } else {
                    assigned[key] = Number(value);
                }
            }
            this.$emit("change", { assigned });
        },
        isOpen({ key }) {
            return this.opened[key] ?? (this.groups.length === 1 || this.filter.trim() !== "");
        },
        urlOf(file) {
            return this.urls.get(file) ?? this.urls.set(file, URL.createObjectURL(file)).get(file);
        },
        /** Style of the swatch of a material: its color, or its picture. */
        swatchOf(id) {
            const { color, model, files } = this.materialById.get(id) ?? {};
            const picture = files?.[model.textures.BaseColor?.index];
            return picture === undefined
                ? { background: color }
                : { background: `#ffffff url("${this.urlOf(picture)}") center / cover` };
        },
        /** @param {(model: object) => void} edit changes a copy of the material's model */
        editModel({ id, model }, edit) {
            const edited = structuredClone(model);
            edit(edited);
            this.editMaterial(id, { model: Object.freeze(edited) });
        },
        setParam(material, { param, value }) {
            this.editModel(material, (model) => setMaterialParam(model, param, value));
        },
        setType(material, type) {
            this.editModel(material, (model) => setMaterialType(model, type));
        },
        setSlot(material, { slot, textureIndex }) {
            this.editModel(material, (model) => setMaterialTexture(model, slot, textureIndex));
        },
        /** Adds files to those the slots can have; one of the same name replaces the old one. */
        addFiles({ id, files: old }, files) {
            const added = new Map([...old, ...files].map((file) => [file.name, file]));
            this.editMaterial(id, { files: [...added.values()] });
        },
        openTexture({ files }, { textureIndex }) {
            window.open(this.urlOf(files[textureIndex]), "_blank", "noopener");
        },
        addMaterial() {
            const { materials } = this.decals;
            const id = Math.max(0, ...materials.map((material) => material.id)) + 1;
            const color = NewColors[(id - 2 + NewColors.length) % NewColors.length];
            this.$emit("change", { materials: [...materials, { id, name: `Material ${id}`, color, textures: {} }] });
        },
        editMaterial(id, change) {
            const materials = this.decals.materials.map((material) =>
                material.id === id ? { ...material, ...change } : material
            );
            this.$emit("change", { materials });
        },
        rename(material, event) {
            const name = event.target.value.trim();
            event.target.value = name || material.name;
            if (name !== "") {
                this.editMaterial(material.id, { name });
            }
        },
        removeMaterial(id) {
            this.$emit("change", { materials: this.decals.materials.filter((material) => material.id !== id) });
        },
        /** @param {File} [file] without one the texture is removed */
        setTexture({ id, textures }, key, file) {
            const others = Object.entries(textures).filter(([other]) => other !== key);
            this.editMaterial(id, { textures: Object.fromEntries(file === undefined ? others : [...others, [key, file]]) });
        },
        texturedCount({ id, textures }) {
            return this.usage.get(id).tiles.filter(({ key }) => textures[key] !== undefined).length;
        },
        /** Emits the chosen files; the input is cleared, so that the same file can be chosen again. */
        choose(event, emit) {
            const files = [...event.target.files];
            event.target.value = "";
            if (files.length > 0) {
                emit(files);
            }
        },
        setLift({ lod, lift: old }, event) {
            const lift = Number(event.target.value);
            const isValid = event.target.value !== "" && lift >= 0 && lift <= 50;
            event.target.value = isValid ? lift : old;
            if (isValid) {
                this.$emit("change", lod === 0 ? { lift } : { lodLifts: { ...this.decals.lodLifts, [lod]: lift } });
            }
        }
    },
    template: `
<div>
    <p class="textureFoldersInfo">
        Turns parts cut out of the Substance Painter export, or decals with their own picture, into decal models of a livery. They hang on the same nodes as their originals, so they move with doors and flaps.
    </p>
    <label class="liveryField">
        <span>Decal meshes (.glb)</span>
        <input type="file" accept=".glb" multiple title="Choose one or several, with their _LOD1.glb, _LOD2.glb, …; more can be added later" v-bind:disabled="busy" v-on:change="choose($event, (files) => $emit('import', files))">
    </label>

    <template v-if="decals?.files.length > 0">
        <div v-for="file in decals.files" v-bind:key="file.name" class="textureFolderRow">
            <span class="decalText">
                <span class="decalName">{{ file.name }}</span>
                <span class="painterTexture" v-if="file.lods.length > 0">With LOD {{ file.lods.join(", ") }}</span>
                <span class="painterTexture" v-else title="Paint made from LOD 0 can disappear in the surface of the lower LODs. Choose the _LOD1.glb, _LOD2.glb, … files that Baker writes next to this one together with it.">Used for all LODs</span>
                <span class="painterWarning" v-if="file.lodProblems.length > 0" v-bind:title="file.lodProblems.join('\\n')">{{ file.lodProblems.length }} {{ file.lodProblems.length === 1 ? "part" : "parts" }} of the LODs can't be used</span>
            </span>
            <span class="decalCount">{{ file.count }} {{ file.count === 1 ? "part" : "parts" }}</span>
            <button class="button is-small textureFolderBtn" title="Remove" v-bind:aria-label="'Remove ' + file.name"
                v-bind:disabled="busy" v-on:click="$emit('remove', file.name)">&#10005;</button>
        </div>
        <label class="checkbox decalShown">
            <input type="checkbox" v-bind:checked="decals.isShown" v-on:change="$emit('change', { isShown: $event.target.checked })">
            Show on the aircraft
        </label>
        <div class="decalLods" role="group" aria-label="LOD shown" v-if="lifts.length > 1">
            <button v-for="{ lod } in lifts" v-bind:key="lod" class="button is-small is-rounded" v-bind:class="{ 'is-outlined': decals.shownLod !== lod }"
                v-bind:aria-pressed="decals.shownLod === lod" title="Shows this LOD of the aircraft and its decals while this tab is open"
                v-on:click="$emit('change', { shownLod: lod })">LOD {{ lod }}</button>
        </div>
        <p class="textureFoldersInfo">More files are added to these. A file with the same name replaces the old one, and its materials stay. A .glb with "decals" in its name gets an MSFS decal material with the picture in it.</p>
        <div class="modelExport">
            <label class="label">Materials</label>
            <p class="textureFoldersInfo">At first one per color of the cut masks. A material is a color, or painted .png textures; the color is used wherever there is no texture.</p>
            <div v-for="material in decals.materials" v-bind:key="material.id" class="decalMaterial">
                <div class="textureFolderRow">
                    <span v-if="material.model" class="decalSwatch decalPicture" v-bind:style="swatchOf(material.id)"></span>
                    <input v-else type="color" v-bind:aria-label="'Color of ' + material.name" v-bind:value="material.color"
                        v-on:change="editMaterial(material.id, { color: $event.target.value })">
                    <input class="input is-small" type="text" aria-label="Name of the material" v-bind:value="material.name" v-on:change="rename(material, $event)">
                    <span class="decalCount">{{ usage.get(material.id).count }} {{ usage.get(material.id).count === 1 ? "area" : "areas" }}</span>
                    <button class="button is-small textureFolderBtn" v-bind:disabled="usage.get(material.id).count > 0"
                        v-bind:title="usage.get(material.id).count > 0 ? 'Give its areas another material first' : 'Remove'"
                        v-bind:aria-label="'Remove ' + material.name" v-on:click="removeMaterial(material.id)">&#10005;</button>
                </div>
                <details v-if="material.model" v-bind:open="editors.size === 1">
                    <summary>MSFS material: {{ editors.get(material.id).type }}{{ editors.get(material.id).isEdited ? " (edited)" : "" }}</summary>
                    <div class="maxEditor">
                        <material-editor v-bind:editor="editors.get(material.id)" v-bind:edited="editors.get(material.id).isEdited" v-bind:rollouts="rollouts"
                            v-model:texture-size="textureSize"
                            v-on:param="setParam(material, $event)" v-on:type="setType(material, $event)" v-on:texture="setSlot(material, $event)"
                            v-on:open="openTexture(material, $event)" v-on:reset="editMaterial(material.id, { model: material.original })">
                            <template #textures>
                                <label class="button is-small is-rounded is-outlined decalFile" title="More textures for the slots below, e.g. a normal map">
                                    Add textures…
                                    <input type="file" accept=".png" multiple v-bind:aria-label="'Add textures to ' + material.name" v-bind:disabled="busy"
                                        v-on:change="choose($event, (files) => addFiles(material, files))">
                                </label>
                            </template>
                        </material-editor>
                    </div>
                </details>
                <details v-else-if="usage.get(material.id).count > 0">
                    <summary>Textures ({{ texturedCount(material) }} of {{ usage.get(material.id).tiles.length }})</summary>
                    <div class="textureFolderRow">
                        <span class="decalText"><span class="painterTexture">Assigned by the names of the originals</span></span>
                        <label class="button is-small is-rounded is-outlined decalFile">
                            Several…
                            <input type="file" accept=".png" multiple v-bind:aria-label="'Textures of ' + material.name" v-bind:disabled="busy"
                                v-on:change="choose($event, (files) => $emit('textures', { id: material.id, files }))">
                        </label>
                    </div>
                    <div v-for="tile in usage.get(material.id).tiles" v-bind:key="tile.key" class="textureFolderRow">
                        <span class="decalText">
                            <span class="decalName">{{ tile.udim ? tile.udim + " " : "" }}{{ tile.name }}</span>
                            <span class="painterTexture">{{ material.textures[tile.key]?.name ?? "Color" }}</span>
                        </span>
                        <button class="button is-small textureFolderBtn" v-if="material.textures[tile.key] !== undefined" title="Use the color instead"
                            v-bind:aria-label="'Remove the texture of ' + tile.name" v-on:click="setTexture(material, tile.key)">&#10005;</button>
                        <label class="button is-small is-rounded is-outlined decalFile" v-else>
                            Texture…
                            <input type="file" accept=".png" v-bind:aria-label="'Texture of ' + tile.name" v-bind:disabled="busy"
                                v-on:change="choose($event, ([file]) => setTexture(material, tile.key, file))">
                        </label>
                    </div>
                </details>
            </div>
            <button class="button is-small is-rounded is-outlined" v-on:click="addMaterial">Add material</button>
        </div>

        <div class="modelExport">
            <label class="label">Parts</label>
            <p class="textureFoldersInfo">
                Choose a material for all areas under a color of the mask or with the same picture, or open the row to choose one per part.
                {{ usedCount }} of {{ areas.length }} areas are used; those that weren't cut are not at first.
                <span v-if="decals.removed > 0">{{ decals.removed }} more parts are empty after the cut.</span>
            </p>
            <div class="decalTools">
                <input class="input is-small" type="search" placeholder="Filter, e.g. door" aria-label="Filter parts" v-model="filter">
                <span class="select is-small decalSelect"><select aria-label="Show" v-model="show">
                    <option value="all">All</option>
                    <option value="cut">Cut</option>
                    <option value="unused">Not used</option>
                    <option v-for="material in decals.materials" v-bind:key="material.id" v-bind:value="material.id">{{ material.name }}</option>
                </select></span>
            </div>
            <div class="painterList decalList">
                <template v-for="group in groups" v-bind:key="group.key">
                    <p class="decalFileName" v-if="group.file">{{ group.file }}</p>
                    <div class="decalGroup">
                        <button class="decalToggle" v-bind:aria-expanded="isOpen(group)" v-on:click="opened[group.key] = !isOpen(group)">
                            <span class="decalSwatch" v-if="group.color" v-bind:style="{ background: group.color }"></span>
                            <span class="decalName">{{ group.name }}</span>
                            <span class="decalCount">{{ group.areas.length }}</span>
                        </button>
                        <span class="decalSwatch" v-bind:class="{ 'is-empty': !materialById.has(group.assigned) }" v-bind:style="swatchOf(group.assigned)"></span>
                        <span class="select is-small decalSelect"><select v-bind:aria-label="'Material of all shown areas of ' + group.name" v-bind:disabled="group.usable.length === 0"
                            v-bind:value="group.assigned" v-on:change="assign(group.usable, $event.target.value)">
                            <option value="mixed" disabled v-if="group.assigned === 'mixed'">Several</option>
                            <option value="">Not used</option>
                            <option v-for="material in decals.materials" v-bind:key="material.id" v-bind:value="material.id">{{ material.name }}</option>
                        </select></span>
                    </div>
                    <template v-if="isOpen(group)">
                        <div v-for="area in group.areas" v-bind:key="area.key" class="painterRow decalPart decalGroupPart" v-bind:class="{ painterMissing: area.problem }"
                            v-bind:title="area.tag ? 'In model.' + area.tag + ', on ' + (area.target ?? 'the top of the model') : ''">
                            <span class="decalText">
                                <span class="decalName">{{ area.name }}</span>
                                <span class="painterTexture">{{ area.material }}, {{ area.triangles.toLocaleString("en-US") }} triangles</span>
                                <span class="painterWarning" v-if="area.problem ?? area.warning">{{ area.problem ?? area.warning }}</span>
                            </span>
                            <template v-if="area.problem === undefined">
                                <span class="decalSwatch" v-bind:class="{ 'is-empty': !materialById.has(decals.assigned[area.key]) }" v-bind:style="swatchOf(decals.assigned[area.key])"></span>
                                <span class="select is-small decalSelect"><select v-bind:aria-label="'Material of ' + area.name + ', ' + group.name"
                                    v-bind:value="decals.assigned[area.key] ?? ''" v-on:change="assign([area], $event.target.value)">
                                    <option value="">Not used</option>
                                    <option v-for="material in decals.materials" v-bind:key="material.id" v-bind:value="material.id">{{ material.name }}</option>
                                </select></span>
                            </template>
                        </div>
                    </template>
                </template>
            </div>
            <label class="liveryField" v-for="entry in lifts" v-bind:key="entry.lod">
                <span>{{ lifts.length > 1 ? "Height LOD " + entry.lod : "Height" }} (mm)</span>
                <input class="input is-small" type="number" min="0" max="50" step="0.5" title="Distance from the aircraft's surface"
                    v-bind:value="entry.lift" v-on:change="setLift(entry, $event)">
            </label>
            <p class="textureFoldersInfo" v-if="lifts.length > 1">
                The lower LODs use the height of LOD 0 until you change theirs. Choose a LOD at the top to see it on the aircraft.
            </p>
        </div>

        <div class="modelExport">
            <label class="label">Result</label>
            <p class="textureFoldersInfo">
                {{ base ? "The models of the livery " + base + " are kept and extended." : "No livery is chosen on the Models tab, so the models only have the decals." }}
                Create livery on the Liveries tab adds the decals to a new livery. The .zip has only the model and texture folders, for the livery folder of an SDK project{{ base ? " made from the same livery" : "" }}.
            </p>
            <button class="button is-small is-rounded is-outlined" v-bind:disabled="busy || usedCount === 0"
                v-on:click="$emit('export')">Export models (.zip)</button>
        </div>
    </template>
    <p class="packageStatus" role="status" v-if="status">{{ status }}</p>
</div>`
};
