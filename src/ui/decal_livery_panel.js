// Content of the "Decal Livery" tab: decals for the loaded aircraft from a cut Painter export
// (see logic/decal_livery.js).

const NewColors = ["#c8102e", "#0b2f6b", "#f2a900", "#1f7a3d", "#111111", "#8a8d8f", "#ffffff"];

export const DecalLiveryPanel = {
    props: {
        // undefined before the first import, else { files: { name, count: of parts }[], parts: { key,
        // file, name, target, tag, areas: { key, material, color, triangles, tiles: keys, isCut }[],
        // problem, warning }[], tiles: { key, udim, name, texture }[], removed, materials: { id, name, color: "#rrggbb", textures: tile key
        // -> File }[], assigned: area key -> material ID (areas without one aren't used), lift: mm }
        decals: { type: Object, default: undefined },
        base: { type: String, default: undefined }, // title of the base livery
        busy: Boolean,
        status: { type: String, default: "" }
    },
    emits: ["import", "remove", "change", "textures", "preview", "export"],
    data() {
        return {
            filter: "",
            show: "all", // or "cut", "unused", a material's ID
            opened: {} // key of a group -> whether its parts are listed
        };
    },
    computed: {
        areas() {
            return this.decals.parts.flatMap(({ areas, ...part }) => areas.map((area) => ({ ...part, ...area })));
        },
        /** The areas that pass the filters by file and color of the mask, the brightest first. */
        groups() {
            const filter = this.filter.trim().toLowerCase();
            const isShown = {
                all: () => true,
                cut: ({ isCut }) => isCut,
                unused: ({ key }) => this.decals.assigned[key] === undefined
            };
            const matches = isShown[this.show] ?? (({ key }) => this.decals.assigned[key] === this.show);
            const groups = new Map(); // file -> color -> areas
            for (const area of this.areas.filter((one) => matches(one) && one.name.toLowerCase().includes(filter))) {
                const color = area.color ?? "#ffffff";
                const byColor = groups.get(area.file) ?? groups.set(area.file, new Map()).get(area.file);
                byColor.set(color, [...(byColor.get(color) ?? []), area]);
            }
            return [...groups].flatMap(([file, byColor]) =>
                [...byColor].sort(([a], [b]) => (a < b ? 1 : -1)).map(([color, areas], index) => {
                    const usable = areas.filter(({ problem }) => problem === undefined);
                    const ids = new Set(usable.map(({ key }) => this.decals.assigned[key] ?? ""));
                    return {
                        key: `${file}/${color}`,
                        file: index === 0 && this.decals.files.length > 1 ? file : undefined, // its heading
                        color,
                        name: color === "#ffffff" ? "White or not cut" : color.substring(1).toUpperCase(),
                        areas,
                        usable,
                        assigned: ids.size > 1 ? "mixed" : [...ids][0]
                    };
                })
            );
        },
        usedCount() {
            return Object.keys(this.decals.assigned).length;
        },
        materialById() {
            return new Map(this.decals.materials.map((material) => [material.id, material]));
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
        colorOf(id) {
            return this.materialById.get(id)?.color;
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
        setLift(event) {
            const lift = Number(event.target.value);
            const isValid = event.target.value !== "" && lift >= 0 && lift <= 50;
            event.target.value = isValid ? lift : this.decals.lift;
            if (isValid) {
                this.$emit("change", { lift });
            }
        }
    },
    template: `
<div>
    <p class="textureFoldersInfo">
        Turns parts cut out of the Substance Painter export into decal models of a livery. They hang on the same nodes as their originals, so they move with doors and flaps.
    </p>
    <label class="liveryField">
        <span>Decal meshes (.glb)</span>
        <input type="file" accept=".glb" multiple title="Choose one or several; more can be added later" v-bind:disabled="busy" v-on:change="choose($event, (files) => $emit('import', files))">
    </label>

    <template v-if="decals?.files.length > 0">
        <div v-for="file in decals.files" v-bind:key="file.name" class="textureFolderRow">
            <span class="decalText"><span class="decalName">{{ file.name }}</span></span>
            <span class="decalCount">{{ file.count }} {{ file.count === 1 ? "part" : "parts" }}</span>
            <button class="button is-small textureFolderBtn" title="Remove" v-bind:aria-label="'Remove ' + file.name"
                v-bind:disabled="busy" v-on:click="$emit('remove', file.name)">&#10005;</button>
        </div>
        <p class="textureFoldersInfo">More files are added to these. A file with the same name replaces the old one, and its materials stay.</p>
        <div class="modelExport">
            <label class="label">Materials</label>
            <p class="textureFoldersInfo">At first one per color of the cut masks. A material is a color, or painted .png textures; the color is used wherever there is no texture.</p>
            <div v-for="material in decals.materials" v-bind:key="material.id" class="decalMaterial">
                <div class="textureFolderRow">
                    <input type="color" v-bind:aria-label="'Color of ' + material.name" v-bind:value="material.color"
                        v-on:change="editMaterial(material.id, { color: $event.target.value })">
                    <input class="input is-small" type="text" aria-label="Name of the material" v-bind:value="material.name" v-on:change="rename(material, $event)">
                    <span class="decalCount">{{ usage.get(material.id).count }} {{ usage.get(material.id).count === 1 ? "area" : "areas" }}</span>
                    <button class="button is-small textureFolderBtn" v-bind:disabled="usage.get(material.id).count > 0"
                        v-bind:title="usage.get(material.id).count > 0 ? 'Give its areas another material first' : 'Remove'"
                        v-bind:aria-label="'Remove ' + material.name" v-on:click="removeMaterial(material.id)">&#10005;</button>
                </div>
                <details v-if="usage.get(material.id).count > 0">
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
                Choose a material for all areas under a color of the mask, or open the color to choose one per part.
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
                            <span class="decalSwatch" v-bind:style="{ background: group.color }"></span>
                            <span class="decalName">{{ group.name }}</span>
                            <span class="decalCount">{{ group.areas.length }}</span>
                        </button>
                        <span class="decalSwatch" v-bind:class="{ 'is-empty': !colorOf(group.assigned) }" v-bind:style="{ background: colorOf(group.assigned) }"></span>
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
                                <span class="decalSwatch" v-bind:class="{ 'is-empty': !colorOf(decals.assigned[area.key]) }" v-bind:style="{ background: colorOf(decals.assigned[area.key]) }"></span>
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
            <label class="liveryField">
                <span>Height (mm)</span>
                <input class="input is-small" type="number" min="0" max="50" step="0.5" title="Distance from the aircraft's surface"
                    v-bind:value="decals.lift" v-on:change="setLift">
            </label>
        </div>

        <div class="modelExport">
            <label class="label">Result</label>
            <p class="textureFoldersInfo">
                {{ base ? "The models of the livery " + base + " are kept and extended." : "No livery is chosen on the Models tab, so the models only have the decals." }}
                Create livery on the Liveries tab adds the decals to a new livery. The .zip has only the model and texture folders, for the livery folder of an SDK project{{ base ? " made from the same livery" : "" }}.
            </p>
            <button class="button is-small is-rounded is-outlined" v-bind:disabled="busy || usedCount === 0"
                v-on:click="$emit('preview')">Show on the aircraft</button>
            <button class="button is-small is-rounded is-outlined" v-bind:disabled="busy || usedCount === 0"
                v-on:click="$emit('export')">Export models (.zip)</button>
        </div>
    </template>
    <p class="packageStatus" role="status" v-if="status">{{ status }}</p>
</div>`
};
