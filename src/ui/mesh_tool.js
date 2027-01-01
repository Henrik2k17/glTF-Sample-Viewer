import { WorkspaceModule } from "./painter_workspace.js";
import { UvRenderer } from "./uv_renderer.js";
import { islandsAt } from "../logic/uv_islands.js";

/** The UV layout of one primitive: a click or a box selects islands. */
const UvView = {
    props: {
        geometry: { type: Object, required: true }, // see MeshEditor.geometry
        texture: { type: Object, default: undefined }, // canvas with the base colour texture
        selected: { type: Array, required: true },
        removed: { type: Array, required: true }
    },
    // { islands, additive }: additive with Ctrl or Shift held
    emits: ["select"],
    data() {
        return { box: undefined }; // while dragging: { x0, y0, x1, y1 } in CSS pixels
    },
    computed: {
        boxStyle() {
            const { x0, y0, x1, y1 } = this.box;
            return {
                left: `${Math.min(x0, x1)}px`,
                top: `${Math.min(y0, y1)}px`,
                width: `${Math.abs(x1 - x0)}px`,
                height: `${Math.abs(y1 - y0)}px`
            };
        }
    },
    watch: {
        geometry() {
            this.renderer.setGeometry(this.geometry);
            this.fit();
        },
        texture() {
            this.renderer.setImage(this.texture);
            this.draw();
        },
        selected() {
            this.draw();
        },
        removed() {
            this.draw();
        }
    },
    mounted() {
        this.renderer = new UvRenderer(this.$refs.canvas);
        this.renderer.setGeometry(this.geometry);
        this.renderer.setImage(this.texture);
        this.observer = new ResizeObserver(() => (this.scale === undefined ? this.fit() : this.draw()));
        this.observer.observe(this.$refs.canvas);
    },
    unmounted() {
        this.observer.disconnect();
        cancelAnimationFrame(this.frame);
        this.renderer.dispose();
    },
    methods: {
        /** Shows the texture's tile and all islands. */
        fit() {
            const { clientWidth: width, clientHeight: height } = this.$refs.canvas;
            if (width === 0 || height === 0) {
                return;
            }
            const bounds = this.geometry.bounds.reduce(
                (all, [u0, v0, u1, v1]) => [
                    Math.min(all[0], u0),
                    Math.min(all[1], v0),
                    Math.max(all[2], u1),
                    Math.max(all[3], v1)
                ],
                [0, 0, 1, 1]
            );
            this.scale = 0.94 * Math.min(width / (bounds[2] - bounds[0]), height / (bounds[3] - bounds[1]));
            this.center = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
            this.draw();
        },
        draw() {
            if (this.scale === undefined || this.frame !== undefined) {
                return;
            }
            this.frame = requestAnimationFrame(() => {
                this.frame = undefined;
                this.renderer.setIslands(this.selected, this.removed);
                this.renderer.draw(this.center, this.scale);
            });
        },
        toUv(x, y) {
            const { clientWidth, clientHeight } = this.$refs.canvas;
            return [this.center[0] + (x - clientWidth / 2) / this.scale, this.center[1] + (y - clientHeight / 2) / this.scale];
        },
        zoom(event) {
            const [u, v] = this.toUv(event.offsetX, event.offsetY);
            const factor = Math.exp(-event.deltaY * 0.0015);
            this.scale *= factor;
            this.center = [u - (u - this.center[0]) / factor, v - (v - this.center[1]) / factor];
            this.draw();
        },
        press(event) {
            this.$refs.canvas.setPointerCapture(event.pointerId);
            if (event.button === 0) {
                const { offsetX: x, offsetY: y } = event;
                this.box = { x0: x, y0: y, x1: x, y1: y };
            }
        },
        move(event) {
            if (this.box !== undefined) {
                this.box = { ...this.box, x1: event.offsetX, y1: event.offsetY };
            } else if (event.buttons & 6) {
                this.center = [this.center[0] - event.movementX / this.scale, this.center[1] - event.movementY / this.scale];
                this.draw();
            }
        },
        release(event) {
            if (this.box === undefined) {
                return;
            }
            const { x0, y0, x1, y1 } = this.box;
            this.box = undefined;
            const [u0, v0] = this.toUv(Math.min(x0, x1), Math.min(y0, y1));
            const [u1, v1] = this.toUv(Math.max(x0, x1), Math.max(y0, y1));
            const isClick = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) < 4;
            const islands = isClick
                ? islandsAt(this.geometry, u0, v0)
                : this.geometry.bounds.flatMap((box, island) =>
                      box[0] >= u0 && box[1] >= v0 && box[2] <= u1 && box[3] <= v1 ? [island] : []
                  );
            this.$emit("select", { islands, additive: event.ctrlKey || event.metaKey || event.shiftKey });
        }
    },
    template: `
<div class="uvView">
    <canvas ref="canvas" aria-label="UV layout" v-on:wheel.prevent="zoom" v-on:contextmenu.prevent
        v-on:pointerdown.prevent="press" v-on:pointermove="move" v-on:pointerup="release" v-on:pointercancel="box = undefined"></canvas>
    <div class="uvBox" v-if="box" v-bind:style="boxStyle"></div>
    <button class="button is-small is-rounded uvFit" v-on:click="fit">Fit</button>
</div>`
};

// Mesh tool of the export workspace: removes nodes and, by UV island, faces (logic/mesh_editor.js).
// main.js keeps the selection, which a click in the view changes too.
export const MeshTool = {
    components: { UvView, WorkspaceModule },
    props: {
        app: { type: Object, required: true } // the root component
    },
    data() {
        return { filter: "", removedOnly: false };
    },
    computed: {
        rows() {
            const filter = this.filter.trim().toLowerCase();
            return this.app.meshNodes.filter(
                ({ name, parts, removed }) =>
                    (!this.removedOnly || removed || parts.some(({ removedIslands }) => removedIslands > 0)) &&
                    [name, ...parts.map(({ material }) => material)].join(" ").toLowerCase().includes(filter)
            );
        },
        selectedNodes() {
            return new Set(this.app.meshNodesSelected);
        },
        selectedRows() {
            return this.app.meshNodes.filter(({ index }) => this.selectedNodes.has(index));
        },
        removable() {
            return this.selectedRows.filter(({ removed }) => !removed).map(({ index }) => index);
        },
        restorable() {
            return this.selectedRows.filter(({ removed }) => removed).map(({ index }) => index);
        },
        removedCount() {
            return this.app.meshNodes.filter(({ removed }) => removed).length;
        },
        /** The one node whose islands are shown. */
        node() {
            return this.selectedRows.length === 1 && !this.selectedRows[0].removed ? this.selectedRows[0] : undefined;
        },
        islands() {
            const removed = new Set(this.app.meshIslandsRemoved);
            const selected = this.app.meshIslandsSelected;
            return {
                removable: selected.filter((island) => !removed.has(island)),
                restorable: selected.filter((island) => removed.has(island))
            };
        },
        islandsTitle() {
            const { meshGeometry: geometry, meshIslandsRemoved: removed } = this.app;
            return geometry === undefined
                ? "UV islands"
                : `UV islands (${geometry.count}${removed.length > 0 ? `, ${removed.length} removed` : ""})`;
        },
        uvHint() {
            if (this.selectedRows.length > 1) {
                return "Select a single node to see its UV islands.";
            }
            if (this.node === undefined) {
                return this.selectedRows.length === 1 ? "This node is removed." : "Select a node in the list or the view.";
            }
            return this.app.meshGeometry === undefined ? "This part has no UVs." : "";
        }
    },
    methods: {
        selectNode(index, event) {
            const selected = this.app.meshNodesSelected;
            let next = [index];
            if (event.shiftKey && selected.length > 0) {
                const order = this.rows.map((row) => row.index);
                const [from, to] = [order.indexOf(selected[selected.length - 1]), order.indexOf(index)].sort((a, b) => a - b);
                next = [...new Set([...selected, ...order.slice(Math.max(from, 0), to + 1)])];
            } else if (event.ctrlKey || event.metaKey) {
                next = selected.includes(index) ? selected.filter((other) => other !== index) : [...selected, index];
            }
            this.app.meshNodeSelectionChanged.next(next);
        },
        selectIslands({ islands, additive }) {
            const selected = new Set(additive ? this.app.meshIslandsSelected : []);
            const deselect = islands.length > 0 && islands.every((island) => selected.has(island));
            islands.forEach((island) => (deselect ? selected.delete(island) : selected.add(island)));
            this.app.meshIslandSelectionChanged.next([...selected]);
        },
        invertIslands() {
            const selected = new Set(this.app.meshIslandsSelected);
            const all = Array.from({ length: this.app.meshGeometry.count }, (_, island) => island);
            this.app.meshIslandSelectionChanged.next(all.filter((island) => !selected.has(island)));
        }
    },
    template: `
<div class="workspaceModules">
    <workspace-module v-bind:title="'Mesh nodes (' + app.meshNodes.length + (removedCount > 0 ? ', ' + removedCount + ' removed' : '') + ')'"
        hint="Click a part in the view or the list; Ctrl or Shift adds more. Double-click a row to look at it.">
        <template #tools>
            <input class="input is-small" type="search" placeholder="Filter by name or material" aria-label="Filter nodes" v-model="filter">
        </template>
        <label class="workspaceOption"><input type="checkbox" v-model="removedOnly"> Only nodes with something removed</label>
        <div class="painterList">
            <div class="painterRow meshRow" v-for="row in rows" v-bind:key="row.index" v-bind:id="'meshRow' + row.index" role="button" tabindex="0"
                v-bind:aria-pressed="selectedNodes.has(row.index)"
                v-bind:class="{ meshRowSelected: selectedNodes.has(row.index), meshRowRemoved: row.removed }"
                v-bind:title="row.parts.map((part) => part.material).join('\\n')"
                v-on:click="selectNode(row.index, $event)" v-on:keydown.enter="selectNode(row.index, $event)" v-on:dblclick="app.inspectorFocus.next(row.index)">
                <span class="painterName">{{ row.name }}</span>
                <span class="painterWarning" v-if="row.removed">removed</span>
                <span class="painterWarning" v-else-if="row.parts.some((part) => part.removedIslands > 0)">faces removed</span>
                <span class="painterTexture meshTriangles">{{ row.triangles.toLocaleString("en-US") }} tris</span>
            </div>
            <p class="textureFoldersInfo" v-if="rows.length === 0">No matching nodes.</p>
        </div>
        <template #actions>
            <button class="button is-small is-rounded" v-bind:disabled="removable.length === 0 || app.exporting"
                v-on:click="app.meshNodesEdited.next({ nodes: removable, removed: true })">Remove nodes ({{ removable.length }})</button>
            <button class="button is-small is-rounded" v-bind:disabled="restorable.length === 0 || app.exporting"
                v-on:click="app.meshNodesEdited.next({ nodes: restorable, removed: false })">Restore ({{ restorable.length }})</button>
        </template>
    </workspace-module>

    <workspace-module v-bind:title="islandsTitle"
        hint="Click islands or drag a box around them; Ctrl or Shift adds more. In the view, click the selected part again. Wheel: zoom, right drag: move.">
        <template #tools>
            <span class="select is-small" v-if="node && node.parts.length > 1"><select aria-label="Material" v-bind:value="app.meshPrimitive"
                v-on:change="app.meshPrimitiveChanged.next(Number($event.target.value))">
                <option v-for="part in node.parts" v-bind:key="part.primitive" v-bind:value="part.primitive">{{ part.material }}</option>
            </select></span>
            <span class="painterTexture" v-else-if="node">{{ node.parts[0].material }}</span>
        </template>
        <p class="textureFoldersInfo" v-if="uvHint">{{ uvHint }}</p>
        <uv-view v-else v-bind:geometry="app.meshGeometry" v-bind:texture="app.meshTexture" v-bind:selected="app.meshIslandsSelected"
            v-bind:removed="app.meshIslandsRemoved" v-on:select="selectIslands"></uv-view>
        <template #actions v-if="!uvHint">
            <button class="button is-small is-rounded" v-bind:disabled="islands.removable.length === 0 || app.exporting"
                v-on:click="app.meshIslandsEdited.next({ islands: islands.removable, removed: true })">Remove faces ({{ islands.removable.length }})</button>
            <button class="button is-small is-rounded" v-bind:disabled="islands.restorable.length === 0 || app.exporting"
                v-on:click="app.meshIslandsEdited.next({ islands: islands.restorable, removed: false })">Restore ({{ islands.restorable.length }})</button>
            <button class="button is-small is-rounded" v-on:click="invertIslands">Invert selection</button>
        </template>
    </workspace-module>
</div>`
};
