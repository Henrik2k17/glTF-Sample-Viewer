// The Animations tab, also in the export workspace. Its state and actions are the app's (ui.js).
export const AnimationsPanel = {
    props: {
        app: { type: Object, required: true } // the root component
    },
    template: `
<!-- MSFS models: animations are positioned by frame, like a sim variable drives them -->
<template v-if="app.msfsAnimationMode">
    <label class="subtitle">MSFS Animations</label>
    <p class="msfsAnimInfo">{{ app.msfsAnimations.length }} animations &middot; {{ app.msfsFrameRate }} fps &middot; <template v-if="app.workspace">the pose is exported as shown; reset returns to the pose taken over from the viewer tab.</template><template v-else>untouched animations follow their behavior (packages) or stay in their rest pose; moved ones hold until reset.</template> Click a part in the view to find its animations, Ctrl/Shift-click to add more.</p>

    <!-- Control dock for the selected animation(s) -->
    <div class="msfsAnimDock">
        <template v-if="app.selectedMsfsAnimations.length > 0">
            <div class="msfsAnimDockTitle" v-if="app.selectedMsfsAnimations.length === 1">
                <span class="msfsAnimDockGroup" v-if="app.selectedMsfsAnimations[0].group !== 'Other'">{{ app.selectedMsfsAnimations[0].group }} &rsaquo; </span>{{ app.selectedMsfsAnimations[0].short }}
            </div>
            <div class="msfsAnimDockTitle" v-else>
                {{ app.selectedMsfsAnimations.length }} animations
                <div class="msfsAnimDockNames">{{ app.selectedMsfsAnimations.map((entry) => entry.short).join(', ') }}</div>
            </div>
            <div class="msfsAnimDockControls">
                <button class="button is-small msfsAnimBtn" title="To the first frame" v-on:click="app.msfsAnimationControl.next({ action: 'start' })">&#9198;</button>
                <button class="button is-small msfsAnimBtn" title="One frame back" v-on:click="app.msfsAnimationControl.next({ action: 'step', delta: -1 })">&#9664;&#8203;|</button>
                <button class="button is-small msfsAnimBtn msfsAnimPlayBtn" v-bind:title="app.msfsDockPlaying ? 'Pause' : 'Play'"
                    v-on:click="app.msfsAnimationControl.next({ action: 'play' })">{{ app.msfsDockPlaying ? '&#10074;&#10074;' : '&#9654;' }}</button>
                <button class="button is-small msfsAnimBtn" title="One frame forward" v-on:click="app.msfsAnimationControl.next({ action: 'step', delta: 1 })">|&#8203;&#9654;</button>
                <button class="button is-small msfsAnimBtn" title="To the last frame" v-on:click="app.msfsAnimationControl.next({ action: 'end' })">&#9197;</button>
                <span class="msfsAnimDockFrame" v-if="app.selectedMsfsAnimations.length === 1">
                    <input type="number" class="msfsAnimFrameInput" step="1"
                        v-bind:min="app.selectedMsfsAnimations[0].minFrame" v-bind:max="app.selectedMsfsAnimations[0].maxFrame"
                        v-bind:value="Math.round(app.selectedMsfsAnimations[0].frame)"
                        v-on:change="app.msfsAnimationControl.next({ action: 'frame', frame: Number($event.target.value) })">
                    / {{ app.selectedMsfsAnimations[0].maxFrame }}
                </span>
                <span class="msfsAnimDockFrame" v-else>{{ Math.round(app.msfsDockProgress * 100) }}%</span>
                <button class="button is-small msfsAnimBtn msfsAnimResetBtn" title="Reset: back to its behavior or the rest pose"
                    v-on:click="app.msfsAnimationReset.next(app.msfsAnimationSelected)">&#8634;</button>
            </div>
            <input v-if="app.selectedMsfsAnimations.length === 1" type="range" class="msfsAnimSlider"
                v-bind:min="app.selectedMsfsAnimations[0].minFrame" v-bind:max="app.selectedMsfsAnimations[0].maxFrame" step="1"
                v-bind:value="app.selectedMsfsAnimations[0].frame"
                v-on:input="app.msfsAnimationControl.next({ action: 'frame', frame: Number($event.target.value) })">
            <input v-else type="range" class="msfsAnimSlider" min="0" max="1" step="0.001"
                v-bind:value="app.msfsDockProgress"
                v-on:input="app.msfsAnimationControl.next({ action: 'progress', value: Number($event.target.value) })">
            <div class="msfsAnimDockOptions">
                <div class="select is-small">
                    <select v-model="app.msfsPlayMode" title="What happens at the last frame">
                        <option value="once">Play once</option>
                        <option value="loop">Loop</option>
                        <option value="pingpong">Ping-pong</option>
                    </select>
                </div>
                <label class="checkbox" title="Tint the parts the selected animations move">
                    <input type="checkbox" v-model="app.msfsAnimationHighlight"
                        v-on:change="app.msfsAnimationControl.next({ action: 'highlight' })"> Highlight parts
                </label>
                <a class="msfsAnimClear" v-on:click="app.msfsAnimationSelectionChanged.next([])">Clear</a>
            </div>
        </template>
        <p v-else class="msfsAnimDockHint">
            {{ app.msfsAnimationPickInfo || 'Select an animation below (Ctrl/Shift-click for several), or click a part in the view.' }}
        </p>
    </div>

    <div class="msfsAnimToolbar">
        <input class="input is-small" type="search" placeholder="Filter by name" v-model="app.msfsAnimationFilter">
        <label class="checkbox msfsAnimActiveOnly" title="Only animations that are not in their rest pose">
            <input type="checkbox" v-model="app.msfsAnimationActiveOnly"> Active
        </label>
    </div>
    <div class="msfsAnimToolbar msfsAnimToolbarButtons">
        <button class="button is-small is-rounded is-outlined" title="Select all animations shown in the list"
            v-bind:disabled="app.visibleMsfsAnimations.length === 0" v-on:click="app.selectShownMsfsAnimations()">Select shown</button>
        <button class="button is-small is-rounded is-outlined" v-on:click="app.msfsAnimationReset.next(undefined)">Reset all</button>
    </div>

    <div class="msfsAnimList">
        <template v-for="group in app.msfsAnimationGroups" v-bind:key="group.name">
            <div class="msfsAnimGroup" v-if="app.msfsAnimationGroups.length > 1" v-on:click="app.toggleMsfsAnimationGroup(group.name)">
                <span class="msfsAnimGroupToggle">{{ group.open ? '&#9662;' : '&#9656;' }}</span>
                <span class="msfsAnimGroupName">{{ group.name }}</span>
                <span class="msfsAnimGroupCount">{{ group.entries.length === group.count ? group.count : group.entries.length + ' / ' + group.count }}</span>
            </div>
            <template v-if="group.open">
                <div v-for="entry in group.entries" v-bind:key="entry.index" v-bind:id="'msfsAnimRow' + entry.index"
                    class="msfsAnimRow" v-bind:title="entry.title"
                    v-bind:class="{ msfsAnimRowSelected: app.msfsAnimationSelected.includes(entry.index), msfsAnimRowActive: entry.active }"
                    v-on:click="app.selectMsfsAnimation(entry.index, $event)">
                    <span class="msfsAnimRowName">{{ entry.short }}</span>
                    <span class="msfsAnimRowPlaying" v-if="entry.playing">&#9654;</span>
                    <span class="msfsAnimRowBar" v-bind:title="Math.round(entry.frame) + ' / ' + entry.maxFrame">
                        <span v-bind:style="{ width: app.msfsAnimationProgress(entry) + '%' }"></span>
                    </span>
                </div>
            </template>
        </template>
        <p v-if="app.msfsAnimationGroups.length === 0" class="msfsAnimInfo">No matching animations.</p>
    </div>
</template>
<template v-if="!app.msfsAnimationMode">
<label class="subtitle">Animation Controls</label>
<!-- Play/Pause and Reset buttons -->
<div style="display: flex; gap: 1em; align-items: center; margin-bottom: 1.5em; margin-top: 1em;">
    <toggle-button v-on:buttonclicked="app.animationPlayChanged.next($event)" ontext="Pause" offtext="Play"
        v-model="app.animationState"
        v-bind:style="[app.animations.length == 0 ? {'display': 'none'} : {}]"
        btn-class="round-green-btn">
    </toggle-button>
    <!-- Reset button -->
    <button class="button is-rounded reset-btn-green" style="border: 1.5px solid #87c540; color: #f2f2f2; background: transparent; min-width: 70px;"
        v-on:click="app.animationResetChanged.next($event)" v-bind:style="[app.animations.length == 0 ? {'display': 'none'} : {}]">
        Reset
    </button>
</div>
<!-- Hide if no animations -->
<label class="subtitle" v-bind:style="[app.animations.length != 0 ? {'display': 'none'} : {}]">No animations available</label>
<b-field label="Animations"
    v-bind:style="[app.animations.length == 0 ? {'display': 'none'} : {}]">
    <div v-for="animation in app.animations" v-bind:key="animation.index" style="margin-bottom: 0.5em;">
        <b-checkbox v-model="app.selectedAnimations" :native-value="animation.index"
            :disabled="app.disabledAnimations.includes(animation.index)">
            {{ animation.title }}
        </b-checkbox>
    </div>
</b-field>
</template>`
};
