// The parameters and textures of a material in the layout of the MSFS 2024 material in 3ds Max
// (see logic/msfs_material_editor.js), for the Materials and the Decal Livery tab.

export const MaterialEditor = {
    props: {
        editor: { type: Object, required: true }, // see buildMaterialEditor
        edited: Boolean,
        rollouts: { type: Object, required: true }, // { parameters, textures }: whether they are open
        textureSize: { type: String, default: "medium" }, // of the thumbnails: "small", "medium", "large"
        note: { type: String, default: "" } // below the parameters once something is edited
    },
    // param: { param, value }, type, texture: { slot, textureIndex: "" for none }, open: { textureIndex,
    // label }, toggle: { id, enabled }
    emits: ["param", "type", "texture", "open", "toggle", "reset", "update:textureSize"],
    methods: {
        // Spinners (3ds Max style): rounded display, range clamp, arrow steps
        formatNumber(field) {
            const value = Number(field.value);
            if (!Number.isFinite(value)) {
                return field.value;
            }
            return field.integer ? Math.round(value) : Math.round(value * 1000) / 1000;
        },
        clampNumber(field, value) {
            if (!Number.isFinite(value)) {
                return field.value;
            }
            const min = field.min ?? -Infinity;
            const max = field.max ?? Infinity;
            return Math.min(max, Math.max(min, value));
        },
        stepNumber(field, direction) {
            this.setNumber(field, Number(field.value) + direction * (field.step || 0.01));
        },
        // field.scale: shown scaled (glass width in mm); setMaterialParam converts back
        setNumber(field, value) {
            let clamped = this.clampNumber(field, value);
            clamped = field.integer ? Math.round(clamped) : Math.round(clamped * 100000) / 100000;
            this.$emit("param", { param: field.param, value: clamped });
        }
    },
    template: `
<div class="maxRollout">
    <div class="maxRolloutHeader" v-on:click="rollouts.parameters = !rollouts.parameters">
        <span class="maxTwisty">{{ rollouts.parameters ? '&#9662;' : '&#9656;' }}</span> Parameters
        <button class="maxResetButton" v-bind:disabled="!edited" title="Undo the live edits and texture switches of this material"
            v-on:click.stop="$emit('reset')">Reset</button>
    </div>
    <div class="maxRolloutBody" v-show="rollouts.parameters">
        <div class="maxTypeRow">
            <span class="maxLabel">Material Type:</span>
            <select class="maxSelect" v-bind:disabled="!editor.msfs"
                v-bind:title="editor.msfs ? 'Changes the material type like the 3ds Max material (written as the exporter would)' : 'Not an MSFS glTF'"
                v-on:change="$emit('type', $event.target.value)">
                <option v-for="type in editor.types" v-bind:key="type" v-bind:value="type" v-bind:selected="type === editor.type">{{ type }}</option>
            </select>
        </div>
        <div v-for="(section, sectionIndex) in editor.sections" v-bind:key="sectionIndex"
            class="maxSection" v-bind:class="{ maxSectionColumns: section.columns.length > 1 }">
            <div v-for="(column, columnIndex) in section.columns" v-bind:key="columnIndex" class="maxColumn">
                <fieldset v-for="(group, groupIndex) in column" v-bind:key="groupIndex" class="maxGroup"
                    v-bind:class="{ maxGroupPlain: group.plain, ['maxGrid' + (group.grid || 0)]: group.grid }">
                    <legend v-if="group.title">{{ group.title }}</legend>
                    <template v-for="(field, fieldIndex) in group.fields" v-bind:key="fieldIndex">
                        <div v-if="field.kind === 'radio'" class="maxRadios" v-bind:class="{ maxDisabled: field.enabled === false, maxEdited: field.edited }">
                            <label v-for="option in field.options" v-bind:key="option" class="maxRadio">
                                <input type="radio" v-bind:disabled="field.enabled === false" v-bind:checked="field.value === option"
                                    v-on:change="$emit('param', { param: field.param, value: option })"> {{ option }}
                            </label>
                        </div>
                        <label v-else-if="field.kind === 'check'" class="maxField maxCheck" v-bind:class="{ maxDisabled: field.enabled === false, maxEdited: field.edited }">
                            <input type="checkbox" v-bind:disabled="field.enabled === false" v-bind:checked="field.value"
                                v-on:change="$emit('param', { param: field.param, value: $event.target.checked })"> <span class="maxLabel">{{ field.label }}</span>
                        </label>
                        <div v-else class="maxField" v-bind:class="['maxField-' + field.kind, { maxDisabled: field.enabled === false, maxEdited: field.edited, maxInline: field.inline }]">
                            <span class="maxLabel">{{ field.label }}</span>
                            <input v-if="field.kind === 'color'" type="color" class="maxColor" v-bind:value="field.value"
                                v-bind:disabled="field.enabled === false"
                                v-on:change="$emit('param', { param: field.param, value: $event.target.value })">
                            <span v-else-if="field.kind === 'text'" class="maxText">{{ field.value }}</span>
                            <span v-else class="maxSpinner">
                                <input type="number" v-bind:step="field.step || 0.01" v-bind:value="formatNumber(field)"
                                    v-bind:disabled="field.enabled === false"
                                    v-on:change="setNumber(field, Number($event.target.value))">
                                <span class="maxSpinArrows" v-if="field.enabled !== false">
                                    <button tabindex="-1" v-on:click="stepNumber(field, 1)">&#9652;</button>
                                    <button tabindex="-1" v-on:click="stepNumber(field, -1)">&#9662;</button>
                                </span>
                            </span>
                            <span v-if="field.unit" class="maxUnit">{{ field.unit }}</span>
                        </div>
                    </template>
                </fieldset>
            </div>
        </div>
        <p v-if="edited && note" class="maxNote">{{ note }}</p>
    </div>
</div>

<div class="maxRollout">
    <div class="maxRolloutHeader" v-on:click="rollouts.textures = !rollouts.textures">
        <span class="maxTwisty">{{ rollouts.textures ? '&#9662;' : '&#9656;' }}</span> Textures
    </div>
    <div class="maxRolloutBody" v-show="rollouts.textures">
        <div class="maxTextureSizes">
            Display size:
            <label v-for="size in ['small', 'medium', 'large']" v-bind:key="size" class="maxRadio">
                <input type="radio" v-bind:value="size" v-bind:checked="textureSize === size" v-on:change="$emit('update:textureSize', size)"> {{ size }}
            </label>
        </div>
        <slot name="textures"></slot>
        <div v-for="row in editor.textures" v-bind:key="row.slot" class="maxSlot"
            v-bind:class="['maxSlot-' + textureSize, row.textureIndex !== undefined ? 'maxSlot-' + row.status : 'maxSlot-empty', { maxEdited: row.edited }]"
            v-bind:title="row.tooltip">
            <div v-if="row.textureIndex !== undefined && textureSize !== 'small'" class="maxSlotThumb"
                v-on:click="$emit('open', { textureIndex: row.textureIndex, label: row.label })">
                <img v-if="row.thumbnail" v-bind:src="row.thumbnail">
                <span v-else>{{ row.status === 'missing' ? '?' : '…' }}</span>
            </div>
            <div class="maxSlotText">
                <div class="maxSlotLabel">{{ row.label }}</div>
                <select class="maxSlotSelect" title="Texture in this slot (textures of this model file)"
                    v-on:change="$emit('texture', { slot: row.slot, textureIndex: $event.target.value })">
                    <option value="" v-bind:selected="row.textureIndex === undefined">None</option>
                    <option v-for="choice in row.choices" v-bind:key="choice.index" v-bind:value="choice.index"
                        v-bind:selected="choice.index === row.textureIndex">{{ choice.label }}</option>
                </select>
            </div>
            <template v-if="row.textureIndex !== undefined">
                <span class="materialStatus" v-bind:class="'materialStatus-' + row.status"
                    v-bind:title="{ ok: 'Used for rendering', off: 'Switched off: rendered as if absent', missing: 'The image could not be loaded', unused: 'Loaded, but this viewer does not render it' }[row.status]">{{ row.status }}</span>
                <input v-if="row.viewerId && (row.status === 'ok' || row.status === 'off')" type="checkbox" class="maxSlotToggle"
                    title="Switch the texture off to see the material without it (view only)" v-bind:checked="row.status === 'ok'"
                    v-on:change="$emit('toggle', { id: row.viewerId, enabled: $event.target.checked })">
            </template>
        </div>
    </div>
</div>`
};
