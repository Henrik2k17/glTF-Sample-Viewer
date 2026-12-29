// Dialog of "Create livery": the data of a new livery (see logic/livery_project.js).

// Text fields: [key of the form, label, hint, options]
const TextFields = [
    ["creator", "Creator", "e.g. your name or studio", { required: true }],
    ["name", "Livery name", "shown in the simulator, e.g. Lufthansa D-AIXA", { required: true }],
    ["airline", "Airline name", "e.g. Lufthansa"],
    ["icao", "Airline ICAO code", "e.g. DLH", { upperCase: true }],
    ["callsign", "ATC callsign", "spoken by ATC, e.g. Lufthansa"],
    ["registration", "Registration", "e.g. D-AIXA", { upperCase: true }],
    [
        "parkingCodes",
        "Parking codes",
        "airlines whose gates it uses, e.g. DLH",
        { upperCase: true }
    ],
    ["version", "Version", "1.0.0", { required: true }]
].map(([key, label, placeholder, options = {}]) => ({ key, label, placeholder, ...options }));

export const LiveryDialog = {
    props: {
        form: { type: Object, required: true },
        // { aircraft, base, tags, textures, decals: number of parts, takesAircraftOptions,
        //   inheritsAircraftOptions }
        choices: { type: Object, required: true },
        check: { type: Object, required: true }, // { errors, warnings, packageName }
        exporting: Boolean,
        status: { type: String, default: "" }
    },
    emits: ["change", "create", "cancel", "close"],
    data() {
        return { TextFields, filter: "", allTags: false };
    },
    computed: {
        shownTags() {
            const chosen = this.form.requiredTags;
            return this.choices.tags.filter(
                ({ name, selecting }) => this.allTags || selecting || chosen.includes(name)
            );
        },
        shownTextures() {
            const filter = this.filter.trim().toLowerCase();
            return this.choices.textures.filter(({ name }) => name.toLowerCase().includes(filter));
        },
        groups() {
            const groups = new Map();
            for (const texture of this.shownTextures) {
                groups.set(texture.group, [...(groups.get(texture.group) ?? []), texture]);
            }
            return [...groups].map(([name, textures]) => ({ name, textures }));
        }
    },
    mounted() {
        this.$refs.dialog.focus();
    },
    methods: {
        setText({ key, upperCase }, value) {
            this.$emit("change", { [key]: upperCase ? value.toUpperCase() : value });
        },
        toggle(key, value, on) {
            const others = this.form[key].filter(
                (other) => other.toLowerCase() !== value.toLowerCase()
            );
            this.$emit("change", { [key]: on ? [...others, value] : others });
        },
        hasTag(name) {
            return this.form.requiredTags.some((tag) => tag.toLowerCase() === name.toLowerCase());
        },
        isGroupSelected({ textures }) {
            return textures.every(({ path }) => this.form.textures.includes(path));
        },
        toggleGroup(group) {
            const paths = group.textures.map(({ path }) => path);
            this.$emit("change", {
                textures: this.isGroupSelected(group)
                    ? this.form.textures.filter((path) => !paths.includes(path))
                    : [...new Set([...this.form.textures, ...paths])]
            });
        },
        async chooseOptions(event) {
            const file = event.target.files[0];
            this.$emit("change", {
                aircraftOptions: file && { name: file.name, text: await file.text() }
            });
        }
    },
    template: `
<div class="textureViewer" ref="dialog" tabindex="-1" role="dialog" aria-modal="true" aria-label="Create livery"
    v-on:keydown.esc="$emit('close')">
    <div class="textureViewerPanel painterDialog">
        <div class="textureViewerHeader">
            <div class="textureViewerTitle">
                <span>Create livery for {{ choices.aircraft }}</span>
                <span class="textureViewerFile">{{ choices.base ? "Starts as a copy of " + choices.base + ": its settings, models and the selected textures." : "Starts from the aircraft without a livery." }}</span>
            </div>
            <button class="delete" aria-label="Close" v-on:click="$emit('close')"></button>
        </div>
        <div class="painterColumns">
            <div class="painterColumn liveryForm">
                <label class="liveryField" v-for="field in TextFields" v-bind:key="field.key">
                    <span>{{ field.label }}{{ field.required ? " *" : "" }}</span>
                    <input class="input is-small" v-bind:value="form[field.key]" v-bind:placeholder="field.placeholder" v-bind:required="field.required"
                        v-on:input="setText(field, $event.target.value)">
                </label>
                <label class="liveryField">
                    <span>Package name</span>
                    <input class="input is-small" v-bind:value="form.packageName ?? check.packageName"
                        v-on:change="$emit('change', { packageName: $event.target.value.trim() || undefined })">
                </label>
                <div class="liveryField" v-if="choices.takesAircraftOptions">
                    <span>LiveryConfig.cfg</span>
                    <span>
                        <input type="file" accept=".cfg" aria-label="LiveryConfig.cfg" v-on:change="chooseOptions">
                        <span class="painterTexture">{{ form.aircraftOptions ? "Adds " + form.aircraftOptions.name : choices.inheritsAircraftOptions ? "Copies the base livery's options" : "Optional: the aircraft's options, from the paint kit" }}</span>
                    </span>
                </div>
                <label class="liveryField" v-if="choices.decals > 0">
                    <span>Decals</span>
                    <span>
                        <input type="checkbox" v-bind:checked="form.decals" v-on:change="$emit('change', { decals: $event.target.checked })">
                        Add the {{ choices.decals }} parts with a material on the Decal Livery tab
                    </span>
                </label>
                <fieldset class="liveryTags" v-if="choices.tags.length > 0">
                    <legend>Required tags: the variants the livery is for (all ticked tags must match)</legend>
                    <label v-for="tag in shownTags" v-bind:key="tag.name">
                        <input type="checkbox" v-bind:checked="hasTag(tag.name)" v-on:change="toggle('requiredTags', tag.name, $event.target.checked)">
                        {{ tag.name }}
                    </label>
                    <button class="button is-small is-text" v-on:click="allTags = !allTags">{{ allTags ? "Fewer tags" : "All tags" }}</button>
                </fieldset>
            </div>
            <div class="painterColumn">
                <div class="painterColumnHeader">
                    <span>Textures to paint ({{ form.textures.length }})</span>
                    <input class="input is-small" type="search" placeholder="Filter, e.g. fuse" aria-label="Filter textures" v-model="filter">
                </div>
                <div class="painterList">
                    <div v-for="group in groups" v-bind:key="group.name">
                        <label class="painterRow painterGroup">
                            <input type="checkbox" v-bind:checked="isGroupSelected(group)" v-on:change="toggleGroup(group)">
                            <span class="painterName">{{ group.name }}</span>
                            <span class="painterTexture">{{ group.textures.length }}</span>
                        </label>
                        <label class="painterRow" v-for="texture in group.textures" v-bind:key="texture.path" v-bind:title="texture.path">
                            <input type="checkbox" v-bind:checked="form.textures.includes(texture.path)" v-on:change="toggle('textures', texture.path, $event.target.checked)">
                            <span class="painterName">{{ texture.name }}</span>
                            <span class="painterWarning" v-if="texture.count > 1" title="A livery replaces every texture of this name; this one is exported.">{{ texture.count }} textures of this name</span>
                        </label>
                    </div>
                </div>
                <div class="painterColumnFooter textureFoldersInfo">Only select what you want to change. The aircraft's own textures are used for everything else.</div>
            </div>
        </div>
        <ul class="liveryWarnings" v-if="check.warnings.length > 0">
            <li class="painterWarning" v-for="warning in check.warnings" v-bind:key="warning">{{ warning }}</li>
        </ul>
        <div class="painterFooter">
            <span class="painterStatus" role="status" v-bind:class="{ painterWarning: check.errors.length > 0 }">{{ check.errors[0] ?? status }}</span>
            <button class="button is-small is-rounded" v-if="exporting" v-on:click="$emit('cancel')">Cancel</button>
            <button class="button is-small is-rounded" v-else v-bind:disabled="check.errors.length > 0" v-on:click="$emit('create')">Create project (.zip)</button>
        </div>
    </div>
</div>`
};
