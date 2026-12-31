import {
    addMaterials,
    commonName,
    countTextureSets,
    findUdimProblem,
    suggestUdims
} from "../logic/udims.js";

// Dialog of the Substance Painter export: combines materials into UDIMs (see logic/udims.js).
export const PainterDialog = {
    props: {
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
    emits: ["update:withLods", "update:udims", "update:textureSize", "export", "exportTextures", "cancelTextures", "close"],
    data() {
        return { filter: "", selected: [] };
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
    mounted() {
        this.$refs.dialog.focus();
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
<div class="textureViewer" ref="dialog" tabindex="-1" role="dialog" aria-modal="true" aria-label="Export for Substance Painter"
    v-on:click.self="$emit('close')" v-on:keydown.esc="$emit('close')">
    <div class="textureViewerPanel painterDialog">
        <div class="textureViewerHeader">
            <div class="textureViewerTitle">
                <span>Export for Substance Painter</span>
                <span class="textureViewerFile">Combine materials into UDIMs to paint them as one texture set. Each material becomes a tile;
                    the plugin exports every tile to its original texture names.</span>
            </div>
            <button class="delete" aria-label="Close" v-on:click="$emit('close')"></button>
        </div>
        <div class="painterSuggestion" v-for="suggestion in suggestions" v-bind:key="suggestion.name + suggestion.tiles[0].material">
            <span>{{ suggestion.tiles.length }} materials are numbered like UDIM tiles: {{ suggestion.name }}
                {{ suggestion.tiles.map((tile) => tile.udim).join(", ") }}</span>
            <button class="button is-small is-rounded" v-on:click="update([...udims, suggestion])">Create UDIM</button>
        </div>
        <div class="painterColumns">
            <div class="painterColumn">
                <div class="painterColumnHeader">
                    <span>Single materials ({{ freeMaterials.length }})</span>
                    <input class="input is-small" type="search" placeholder="Filter" aria-label="Filter materials" v-model="filter">
                </div>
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
                <div class="painterColumnFooter">
                    <button class="button is-small is-rounded" v-bind:disabled="selectionKind === undefined" v-on:click="createUdim">New UDIM from selection ({{ selection.length }})</button>
                    <span v-if="selection.length > 0 && selectionKind === undefined">A UDIM takes materials of one kind only.</span>
                </div>
            </div>
            <div class="painterColumn">
                <div class="painterColumnHeader"><span>UDIMs ({{ udims.length }})</span></div>
                <div class="painterList">
                    <p class="textureFoldersInfo" v-if="udims.length === 0">None. Without UDIMs every material becomes its own texture set.</p>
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
            </div>
        </div>
        <div class="painterFooter">
            <span class="painterStatus" v-bind:class="{ painterWarning: problem }">{{ statusText }}</span>
            <button class="button is-small is-rounded" v-if="texturesRunning" v-on:click="$emit('cancelTextures')">Cancel</button>
            <button class="button is-small is-rounded" v-else-if="texturesAvailable" v-bind:disabled="exporting || ticked.length === 0"
                title="Writes the original textures of the ticked materials at full size as .png with their MSFS settings (.png.xml) directly into the folder you pick"
                v-on:click="$emit('exportTextures', ticked.map(({ name }) => name))">Export textures of ticked ({{ ticked.length }})…</button>
            <label>Max texture size
                <span class="select is-small"><select v-bind:value="textureSize" v-bind:disabled="exporting" v-on:change="$emit('update:textureSize', Number($event.target.value))">
                    <option v-for="size in [4096, 2048, 1024, 512]" v-bind:key="size" v-bind:value="size">{{ size }}</option>
                </select></span>
            </label>
            <label v-if="lodCount > 0" title="Writes the lower LODs of the shown parts next to it as _LOD1.glb, _LOD2.glb, … for Baker, which cuts them like the main file. Asks for a folder.">
                <input type="checkbox" v-bind:checked="withLods" v-bind:disabled="exporting" v-on:change="$emit('update:withLods', $event.target.checked)">
                With LODs for Baker
            </label>
            <button class="button is-small is-rounded" v-bind:disabled="exporting || problem !== undefined || materials.length === 0" v-on:click="$emit('export')">Export .glb{{ lodCount > 0 && withLods ? "…" : "" }}</button>
        </div>
    </div>
</div>`
};
