import {
    addMaterials,
    commonName,
    countTextureSets,
    findUdimProblem,
    suggestUdims
} from "../logic/udims.js";

/** A block of the workspace: title, hint, content and a footer for its buttons. */
export const WorkspaceModule = {
    props: {
        title: { type: String, required: true },
        hint: { type: String, default: "" }
    },
    template: `
<section class="workspaceModule" v-bind:aria-label="title">
    <div class="painterColumnHeader">
        <h2>{{ title }}</h2>
        <slot name="tools"></slot>
    </div>
    <p class="textureFoldersInfo" v-if="hint">{{ hint }}</p>
    <slot></slot>
    <div class="painterColumnFooter" v-if="$slots.actions"><slot name="actions"></slot></div>
</section>`
};

// The workspace of the Substance Painter export, next to the view in a browser tab of its own (see
// logic/painter_workspace.js). The export's features are WorkspaceModules that share the ticked
// materials; the other tools are slots named like them, filled with components of the app.
const Tools = [
    { id: "export", title: "Export" },
    { id: "materials", title: "Materials" },
    { id: "animations", title: "Animations" },
    { id: "mesh", title: "Mesh" }
];
export const PainterWorkspace = {
    components: { WorkspaceModule },
    props: {
        tool: { type: String, required: true }, // ID of the open one of Tools
        model: { type: String, default: "" },
        error: { type: String, default: "" }, // why there is no model
        triangles: { type: Number, default: 0 },
        materials: { type: Array, required: true }, // { name, kind, textures }
        udims: { type: Array, required: true },
        textureSize: { type: Number, required: true },
        exporting: Boolean,
        texturesAvailable: Boolean, // the original textures can be exported too
        texturesRunning: Boolean,
        lodCount: { type: Number, default: 0 }, // 0: the model has no lower LODs, or they can't be written
        withLods: Boolean,
        status: { type: String, default: "" }
    },
    emits: ["update:tool", "update:withLods", "update:udims", "update:textureSize", "export", "exportTextures", "cancelTextures"],
    data() {
        return { tools: Tools, filter: "", selected: [] };
    },
    computed: {
        materialByName() {
            return new Map(this.materials.map((material) => [material.name, material]));
        },
        freeMaterials() {
            const used = new Set(
                this.udims.flatMap(({ tiles }) => tiles.map(({ material }) => material))
            );
            return this.materials.filter(({ name }) => !used.has(name));
        },
        /** Free materials matching the filter, by kind: only one kind fits into a UDIM. */
        groups() {
            const filter = this.filter.trim().toLowerCase();
            const groups = new Map();
            for (const material of this.freeMaterials) {
                const text = [material.name, ...material.textures].join(" ").toLowerCase();
                if (text.includes(filter)) {
                    groups.set(material.kind, [...(groups.get(material.kind) ?? []), material]);
                }
            }
            return [...groups]
                .map(([kind, materials]) => ({
                    kind,
                    materials: materials.sort((a, b) =>
                        a.name.localeCompare(b.name, undefined, { numeric: true })
                    )
                }))
                .sort((a, b) => b.materials.length - a.materials.length);
        },
        /** Selected materials that are still free: hidden parts and changed UDIMs drop out. */
        selection() {
            return this.freeMaterials.filter(({ name }) => this.selected.includes(name));
        },
        /** All ticked materials, also those in UDIMs: their textures can be exported. */
        ticked() {
            return this.materials.filter(({ name }) => this.selected.includes(name));
        },
        selectionKind() {
            const kinds = new Set(this.selection.map(({ kind }) => kind));
            return kinds.size === 1 ? [...kinds][0] : undefined;
        },
        suggestions() {
            const names = new Set(this.udims.map(({ name }) => name));
            return suggestUdims(this.freeMaterials).filter(({ name }) => !names.has(name));
        },
        problem() {
            return findUdimProblem(this.udims, this.materials);
        },
        statusText() {
            const counts = `${this.materials.length} materials, ${this.textureSets} texture sets`;
            return [this.problem, this.status].filter((text) => text).join(" ") || counts;
        },
        textureSets() {
            return countTextureSets(this.udims, this.materials);
        },
        /** Texture name -> materials using it */
        textureUsers() {
            const users = new Map();
            for (const { name, textures } of this.materials) {
                for (const texture of new Set(textures)) {
                    users.set(texture, [...(users.get(texture) ?? []), name]);
                }
            }
            return users;
        }
    },
    methods: {
        update(udims) {
            this.$emit("update:udims", udims);
        },
        replace(index, change) {
            this.update(
                this.udims.map((udim, i) => (i === index ? { ...udim, ...change } : udim))
            );
        },
        isGroupSelected({ materials }) {
            return materials.length > 0 && materials.every(({ name }) => this.selected.includes(name));
        },
        toggleGroup(group) {
            const names = group.materials.map(({ name }) => name);
            this.selected = this.isGroupSelected(group)
                ? this.selected.filter((name) => !names.includes(name))
                : [...new Set([...this.selected, ...names])];
        },
        /** In the order shown, which becomes the order of the tiles. */
        takeSelection() {
            const names = this.selection
                .map(({ name }) => name)
                .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
            this.selected = this.selected.filter((name) => !names.includes(name));
            return names;
        },
        createUdim() {
            const names = this.takeSelection();
            const taken = new Set(this.udims.map(({ name }) => name.toLowerCase()));
            const base = commonName(names) || "UDIM";
            let name = base;
            for (let i = 2; taken.has(name.toLowerCase()); i++) {
                name = `${base}_${i}`;
            }
            this.update([...this.udims, { name, tiles: addMaterials([], names) }]);
        },
        /** The materials of a UDIM that are shown, as a group to tick. */
        shownTiles({ tiles }) {
            return {
                materials: tiles.map(({ material }) => this.materialByName.get(material)).filter((material) => material)
            };
        },
        kindOf(udim) {
            return udim.tiles
                .map(({ material }) => this.materialByName.get(material)?.kind)
                .find((kind) => kind !== undefined);
        },
        canAdd(udim) {
            const kind = this.kindOf(udim);
            return (
                this.selectionKind !== undefined &&
                (kind === undefined || kind === this.selectionKind)
            );
        },
        addSelection(index) {
            this.replace(index, {
                tiles: addMaterials(this.udims[index].tiles, this.takeSelection())
            });
        },
        setTileNumber(index, tile, value) {
            const tiles = this.udims[index].tiles.map((entry) =>
                entry === tile ? { ...entry, udim: Number(value) } : entry
            );
            this.replace(index, { tiles: tiles.sort((a, b) => a.udim - b.udim) });
        },
        removeTile(index, tile) {
            this.replace(index, {
                tiles: this.udims[index].tiles.filter((entry) => entry !== tile)
            });
        },
        removeUdim(index) {
            this.update(this.udims.filter((_, i) => i !== index));
        },
        /** Other materials painted into the same texture files, as a warning. */
        sharedTextures(name) {
            return (this.materialByName.get(name)?.textures ?? [])
                .map((texture) => [
                    texture,
                    this.textureUsers.get(texture).filter((user) => user !== name)
                ])
                .filter(([, users]) => users.length > 0)
                .map(([texture, users]) => `${texture} is also used by ${users.join(", ")}`)
                .join("\n");
        }
    },
    template: `
<main class="painterWorkspace">
    <header>
        <h1>Substance Painter export<span v-if="model">: {{ model }}</span></h1>
        <p class="textureFoldersInfo">Exports the parts on the left in this pose. Changes made here stay in this tab. For other parts, open the workspace from the viewer tab again; that starts over.</p>
        <p class="painterWarning" v-if="triangles > 10000000">{{ triangles.toLocaleString("en-US") }} triangles. Adobe recommends at most 10 million: hide the parts you don't want to paint.</p>
    </header>
    <p class="packageError" role="alert" v-if="error">{{ error }}</p>
    <p class="packageStatus" v-else-if="!model">Taking over the model from the viewer tab…</p>
    <template v-else>
        <nav class="workspaceTools" aria-label="Tools">
            <button v-for="{ id, title } in tools" v-bind:key="id" v-bind:aria-current="id === tool ? 'page' : undefined" v-on:click="$emit('update:tool', id)">{{ title }}</button>
        </nav>
        <div class="workspacePanel tabContent" v-if="tool === 'materials' || tool === 'animations'"><slot v-bind:name="tool"></slot></div>
        <slot name="mesh" v-else-if="tool === 'mesh'"></slot>
        <div class="workspaceModules" v-show="tool === 'export'">
            <workspace-module v-bind:title="'Single materials (' + freeMaterials.length + ')'">
                <template #tools>
                    <input class="input is-small" type="search" placeholder="Filter" aria-label="Filter materials" v-model="filter">
                </template>
                <div class="painterList">
                    <div v-for="group in groups" v-bind:key="group.kind">
                        <label class="painterRow painterGroup">
                            <input type="checkbox" v-bind:checked="isGroupSelected(group)" v-on:change="toggleGroup(group)">
                            <span class="painterName">{{ group.kind }}</span>
                            <span class="painterTexture">{{ group.materials.length }}</span>
                        </label>
                        <label class="painterRow" v-for="material in group.materials" v-bind:key="material.name" v-bind:title="material.textures.join('\\n')">
                            <input type="checkbox" v-bind:value="material.name" v-model="selected">
                            <span class="painterName">{{ material.name }}</span>
                            <span class="painterTexture">{{ material.textures[0] ?? "no texture" }}</span>
                        </label>
                    </div>
                </div>
                <template #actions>
                    <button class="button is-small is-rounded" v-bind:disabled="selectionKind === undefined" v-on:click="createUdim">New UDIM from selection ({{ selection.length }})</button>
                    <span v-if="selection.length > 0 && selectionKind === undefined">A UDIM takes materials of one kind only.</span>
                </template>
            </workspace-module>

            <workspace-module v-bind:title="'UDIMs (' + udims.length + ')'">
                <div class="painterSuggestion" v-for="suggestion in suggestions" v-bind:key="suggestion.name + suggestion.tiles[0].material">
                    <span>{{ suggestion.tiles.length }} materials are numbered like UDIM tiles: {{ suggestion.name }}
                        {{ suggestion.tiles.map((tile) => tile.udim).join(", ") }}</span>
                    <button class="button is-small is-rounded" v-on:click="update([...udims, suggestion])">Create UDIM</button>
                </div>
                <div class="painterList">
                    <p class="textureFoldersInfo" v-if="udims.length === 0">None. Without UDIMs every material becomes its own texture set. Combine materials to paint them as one:
                        each becomes a tile, and the plugin exports every tile to its original texture names.</p>
                    <div class="painterUdim" v-for="(udim, index) in udims" v-bind:key="index">
                        <div class="painterRow">
                            <input type="checkbox" v-if="texturesAvailable" aria-label="Tick all materials of this UDIM" title="Tick all, to export their textures"
                                v-bind:checked="isGroupSelected(shownTiles(udim))" v-on:change="toggleGroup(shownTiles(udim))">
                            <input class="input is-small painterUdimName" aria-label="UDIM name" v-bind:value="udim.name"
                                v-on:change="replace(index, { name: $event.target.value.trim() })">
                            <button class="button is-small is-rounded" v-bind:disabled="!canAdd(udim)" v-on:click="addSelection(index)">Add selection</button>
                            <button class="delete is-small" title="Remove this UDIM" aria-label="Remove this UDIM" v-on:click="removeUdim(index)"></button>
                        </div>
                        <div class="painterTexture">{{ kindOf(udim) }}</div>
                        <div class="painterRow" v-for="tile in udim.tiles" v-bind:key="tile.material" v-bind:class="{ painterMissing: !materialByName.has(tile.material) }">
                            <input type="checkbox" v-if="texturesAvailable" v-bind:disabled="!materialByName.has(tile.material)" v-bind:value="tile.material" v-model="selected"
                                v-bind:aria-label="'Tick ' + tile.material" title="Tick to export its textures">
                            <input class="input is-small painterTile" type="number" min="1001" max="1999" aria-label="Tile number"
                                v-bind:value="tile.udim" v-on:change="setTileNumber(index, tile, $event.target.value)">
                            <span class="painterName">{{ tile.material }}</span>
                            <span class="painterWarning" v-if="sharedTextures(tile.material)" v-bind:title="sharedTextures(tile.material)">shared texture</span>
                            <span class="painterTexture">{{ materialByName.has(tile.material) ? materialByName.get(tile.material).textures[0] ?? "no texture" : "not shown, left out" }}</span>
                            <button class="delete is-small" title="Remove from the UDIM" aria-label="Remove from the UDIM" v-on:click="removeTile(index, tile)"></button>
                        </div>
                    </div>
                </div>
            </workspace-module>

            <workspace-module title="Export original textures" v-if="texturesAvailable"
                hint="Writes the original textures of the ticked materials at full size as .png with their MSFS settings (.png.xml) directly into the folder you pick.">
                <template #actions>
                    <button class="button is-small is-rounded" v-if="texturesRunning" v-on:click="$emit('cancelTextures')">Cancel</button>
                    <button class="button is-small is-rounded" v-else v-bind:disabled="exporting || ticked.length === 0"
                        v-on:click="$emit('exportTextures', ticked.map(({ name }) => name))">Export textures of ticked ({{ ticked.length }})…</button>
                </template>
            </workspace-module>

            <workspace-module title="Export model" hint="Saves the .glb to open in Painter with the plugin from the painter folder.">
                <label class="workspaceOption">Max texture size
                    <span class="select is-small"><select v-bind:value="textureSize" v-bind:disabled="exporting" v-on:change="$emit('update:textureSize', Number($event.target.value))">
                        <option v-for="size in [4096, 2048, 1024, 512]" v-bind:key="size" v-bind:value="size">{{ size }}</option>
                    </select></span>
                </label>
                <label class="workspaceOption" v-if="lodCount > 0" title="Writes the lower LODs of the shown parts next to it as _LOD1.glb, _LOD2.glb, … for Baker, which cuts them like the main file. Asks for a folder.">
                    <input type="checkbox" v-bind:checked="withLods" v-bind:disabled="exporting" v-on:change="$emit('update:withLods', $event.target.checked)">
                    With LODs for Baker
                </label>
                <template #actions>
                    <button class="button is-small is-rounded" v-bind:disabled="exporting || problem !== undefined || materials.length === 0" v-on:click="$emit('export')">Export .glb{{ lodCount > 0 && withLods ? "…" : "" }}</button>
                </template>
            </workspace-module>
        </div>
        <p class="painterStatus" role="status" v-bind:class="{ painterWarning: problem }">{{ statusText }}</p>
    </template>
</main>`
};
