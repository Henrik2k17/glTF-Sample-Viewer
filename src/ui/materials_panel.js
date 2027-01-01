import { MaterialEditor } from "./material_editor.js";

// The Materials tab, also in the export workspace. Its state and actions are the app's (ui.js).
export const MaterialsPanel = {
    components: { MaterialEditor },
    props: {
        app: { type: Object, required: true } // the root component
    },
    template: `
<p class="inspectorInfo">{{ app.visibleMaterials.length }} of {{ app.materialsList.length }} materials &middot; click a part in the view to select its material, Alt+click to hide it</p>
<details class="inspectorSummary" open v-if="app.materialTypes.length > 0">
    <summary>Material types ({{ app.materialTypes.length }})</summary>
    <label class="materialType" v-for="type in app.materialTypes" v-bind:key="type.name"
        v-bind:title="type.name === 'Invisible' ? 'Show the invisible and collision meshes (same as the switch in the Advanced Controls)' : 'Show the parts with materials of this type'">
        <input type="checkbox" v-bind:checked="type.shown === type.count" v-bind:indeterminate="type.shown > 0 && type.shown < type.count"
            v-on:change="app.setMaterialTypeShown(type.name, $event.target.checked)">
        <span class="materialGroupName">{{ type.name }}</span>
        <span class="materialCount">{{ type.shown === type.count ? type.count : type.shown + ' of ' + type.count }}</span>
    </label>
</details>
<div class="inspectorToolbar">
    <input class="input is-small" type="search" placeholder="Filter by name, type or texture file" v-model="app.materialsFilter">
    <button v-if="app.materialsHidden.length > 0" class="button is-small is-rounded is-outlined"
        title="Show the parts of all hidden materials again"
        v-on:click="app.materialHiddenChanged.next([])">Show all ({{ app.materialsHidden.length }})</button>
</div>
<div class="materialListOptions">
    <label class="checkbox" title="Only list materials of parts that are shown (hidden attachments and nodes are left out; materials hidden here stay listed)">
        <input type="checkbox" v-model="app.materialsVisibleOnly"> Visible parts only
    </label>
    <template v-if="app.materialGroupCount > 0">
        <button class="button is-small is-text" v-on:click="app.setMaterialGroupsCollapsed(false)">Expand</button>
        <button class="button is-small is-text" v-on:click="app.setMaterialGroupsCollapsed(true)">Collapse</button>
    </template>
</div>
<div class="inspectorTree materialList">
    <template v-for="entry in app.materialDisplayRows" v-bind:key="entry.key">
    <div v-if="entry.type === 'group'" class="materialGroup" v-bind:title="entry.group.label"
        v-on:click="app.toggleMaterialGroup(entry.group.key)">
        <span class="packageTwisty">{{ entry.collapsed ? '&#9656;' : '&#9662;' }}</span>
        <span class="materialGroupName">{{ entry.group.label }}</span>
        <span class="materialCount">{{ entry.count }}</span>
    </div>
    <div v-else v-bind:id="'materialRow' + entry.row.index"
        class="inspectorRow" v-bind:class="{ inspectorRowSelected: entry.row.index === app.materialsSelected, materialRowHidden: app.materialsHidden.includes(entry.row.index) }"
        v-bind:title="entry.row.code ? entry.row.name + ' (' + entry.row.code + ')' : entry.row.name"
        v-on:click="app.materialSelectionChanged.next(entry.row.index)">
        <span class="materialVisibility" v-bind:title="app.materialsHidden.includes(entry.row.index) ? 'Hidden: click to show its parts' : 'Click to hide the parts using this material'"
            v-on:click.stop="app.setMaterialHidden(entry.row.index, !app.materialsHidden.includes(entry.row.index))">
            <svg v-if="!app.materialsHidden.includes(entry.row.index)" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>
            <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-7 0-11-7-11-7a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a18.5 18.5 0 0 1-2.16 3.19M1 1l22 22"/></svg>
        </span>
        <span class="materialIndex">{{ entry.row.index }}</span>
        <span class="inspectorName">{{ entry.row.name }}</span>
        <span v-if="entry.row.missing > 0" class="inspectorBadge inspectorBadge-tag" title="Textures that could not be loaded">{{ entry.row.missing }} missing</span>
        <span v-for="badge in entry.row.badges" v-bind:key="badge" class="inspectorBadge">{{ badge }}</span>
        <span v-if="entry.row.nodeCount === 0" class="inspectorBadge" title="Not used by any node">unused</span>
        <span class="materialCount" title="Textures">{{ entry.row.textureCount }} tex</span>
    </div>
    </template>
</div>
<template v-if="app.materialsSelectedRow">
    <div class="inspectorDetailsHeader">
        <span class="inspectorDetailsName" v-bind:title="app.materialsSelectedRow.name">{{ app.materialsSelectedRow.name }}</span>
        <button class="button is-small is-rounded is-outlined" v-on:click="app.materialSelectionChanged.next(undefined)">Clear</button>
    </div>
    <div class="materialViewOptions">
        <label class="checkbox" title="Tint the parts using this material (colour as set in the Display tab)">
            <input type="checkbox" v-model="app.materialHighlight"
                v-on:change="app.materialViewChanged.next({ highlight: app.materialHighlight, isolate: app.materialIsolate })">
            Highlight
        </label>
        <label class="checkbox" title="Show only the parts using this material">
            <input type="checkbox" v-model="app.materialIsolate"
                v-on:change="app.materialViewChanged.next({ highlight: app.materialHighlight, isolate: app.materialIsolate })">
            Isolate
        </label>
        <label class="checkbox" title="Do not draw the parts using this material (Alt+click a part in the view does the same)">
            <input type="checkbox" v-bind:checked="app.materialsHidden.includes(app.materialsSelected)"
                v-on:change="app.setMaterialHidden(app.materialsSelected, $event.target.checked)">
            Hide
        </label>
    </div>
    <!-- Material editor in the layout of the MSFS 2024 material in 3ds Max (logic/msfs_material_editor.js) -->
    <div class="maxSaveBar" v-if="app.materialsList.length > 0">
        <span class="maxSaveCount">{{ app.materialEditedCount }} edited material(s)</span>
        <button class="maxButton" v-bind:disabled="app.materialEditedCount === 0"
            title="Write the edited materials into their .gltf files in a folder you choose (the package root, or the folder of the .gltf); each file is copied to .bak first"
            v-on:click="app.materialSaveRequested.next('folder')">Save to folder…</button>
        <button class="maxButton" v-bind:disabled="app.materialEditedCount === 0"
            title="Download the .gltf files with the edited materials"
            v-on:click="app.materialSaveRequested.next('download')">Download</button>
    </div>
    <div class="maxEditor" v-if="app.materialEditor">
        <material-editor v-bind:editor="app.materialEditor" v-bind:edited="app.materialEdited" v-bind:rollouts="app.materialRollouts"
            v-model:texture-size="app.materialTextureSize" note="Edited (shown live; use Save to folder or Download to write it into the file)."
            v-on:param="app.materialParamChanged.next($event)" v-on:type="app.materialTypeChanged.next($event)" v-on:texture="app.materialTextureAssigned.next($event)"
            v-on:open="app.materialTextureOpened.next($event)" v-on:toggle="app.materialTextureToggled.next($event)" v-on:reset="app.materialReset.next(app.materialsSelected)"></material-editor>

        <div class="maxRollout">
            <div class="maxRolloutHeader" v-on:click="app.materialRollouts.info = !app.materialRollouts.info">
                <span class="maxTwisty">{{ app.materialRollouts.info ? '&#9662;' : '&#9656;' }}</span> Info (material {{ app.materialsSelected }})
            </div>
            <div class="maxRolloutBody" v-show="app.materialRollouts.info">
                <table class="inspectorTable">
                    <tr v-for="(row, rowIndex) in app.materialInfo" v-bind:key="rowIndex" v-bind:title="row[2]">
                        <th>{{ row[0] }}</th>
                        <td>{{ row[1] }}</td>
                    </tr>
                </table>
            </div>
        </div>

        <div class="maxRollout">
            <div class="maxRolloutHeader" v-on:click="app.materialRollouts.users = !app.materialRollouts.users">
                <span class="maxTwisty">{{ app.materialRollouts.users ? '&#9662;' : '&#9656;' }}</span> Used by ({{ app.materialUsers.length }} nodes)
            </div>
            <div class="maxRolloutBody" v-show="app.materialRollouts.users">
                <p v-if="app.materialUsers.length === 0" class="inspectorInfo">No node uses this material.</p>
                <div class="materialUsers">
                    <div v-for="user in app.materialUsers" v-bind:key="user.nodeIndex" class="inspectorRow"
                        v-bind:title="'Show ' + user.name + ' in the Inspector'"
                        v-on:click="app.showInspectorNode(user.nodeIndex)">
                        <span class="inspectorName">{{ user.name }}</span>
                        <span class="inspectorBadge" v-if="user.primitives > 1">{{ user.primitives }} primitives</span>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>`
};
