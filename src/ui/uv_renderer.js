// Draws the UV layout of a mesh with WebGL: a 2D canvas takes seconds for the paths of a fuselage.
// The layout is uploaded once; a selection only changes the state of the islands.

/** What an island is drawn as, later ones on top; the value is used by the shader. */
const IslandState = { kept: 0, removed: 1, selected: 2 };
const Colors = [
    [0.75, 0.78, 0.84, 0.45],
    [0.86, 0.27, 0.24, 0.35],
    [0.53, 0.77, 0.25, 0.85]
];
const StateWidth = 1024; // of the texture with the states

const LayoutVertex = `#version 300 es
in vec2 a_uv;
in uint a_island;
uniform vec4 u_view; // scale and offset from UVs to clip space
uniform uint u_state;
uniform highp usampler2D u_states;
void main() {
    uint state = texelFetch(u_states, ivec2(a_island % ${StateWidth}u, a_island / ${StateWidth}u), 0).r;
    gl_Position = state == u_state ? vec4(a_uv * u_view.xy + u_view.zw, 0.0, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}`;
const LayoutFragment = `#version 300 es
precision mediump float;
uniform vec4 u_color;
out vec4 color;
void main() { color = vec4(u_color.rgb * u_color.a, u_color.a); }`;

// The texture's tile: a unit square
const TileVertex = `#version 300 es
uniform vec4 u_view;
out vec2 v_uv;
void main() {
    v_uv = vec2[4](vec2(0, 0), vec2(1, 0), vec2(1, 1), vec2(0, 1))[gl_VertexID];
    gl_Position = vec4(v_uv * u_view.xy + u_view.zw, 0.0, 1.0);
}`;
const TileFragment = `#version 300 es
precision mediump float;
uniform sampler2D u_texture;
uniform bool u_outline;
in vec2 v_uv;
out vec4 color;
void main() { color = u_outline ? vec4(0.47, 0.47, 0.47, 1.0) : vec4(texture(u_texture, v_uv).rgb * 0.5, 0.5); }`;

class UvRenderer {
    constructor(canvas) {
        this.canvas = canvas;
        const gl = canvas.getContext("webgl2", { antialias: true, depth: false });
        this.gl = gl;
        this.layout = this.createProgram(LayoutVertex, LayoutFragment);
        this.tile = this.createProgram(TileVertex, TileFragment);
        this.uvBuffer = gl.createBuffer();
        this.islandBuffer = gl.createBuffer();
        this.triangleBuffer = gl.createBuffer();
        this.edgeBuffer = gl.createBuffer();
        this.states = gl.createTexture();
        this.image = gl.createTexture();
        this.hasImage = false;
        this.triangleCount = 0;
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

        this.vertexArray = gl.createVertexArray();
        gl.bindVertexArray(this.vertexArray);
        const uv = gl.getAttribLocation(this.layout.program, "a_uv");
        gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
        gl.enableVertexAttribArray(uv);
        gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
        const island = gl.getAttribLocation(this.layout.program, "a_island");
        gl.bindBuffer(gl.ARRAY_BUFFER, this.islandBuffer);
        gl.enableVertexAttribArray(island);
        gl.vertexAttribIPointer(island, 1, gl.UNSIGNED_INT, 0, 0);
    }

    createProgram(vertex, fragment) {
        const { gl } = this;
        const program = gl.createProgram();
        for (const [type, source] of [
            [gl.VERTEX_SHADER, vertex],
            [gl.FRAGMENT_SHADER, fragment]
        ]) {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            gl.attachShader(program, shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
            throw new Error(`UV layout shader: ${gl.getProgramInfoLog(program)}`);
        }
        const uniforms = ["u_view", "u_state", "u_states", "u_color", "u_texture", "u_outline"];
        return { program, ...Object.fromEntries(uniforms.map((name) => [name, gl.getUniformLocation(program, name)])) };
    }

    /** @param {object} geometry see MeshEditor.geometry */
    setGeometry({ triangles, uvs, islandOf, count }) {
        const { gl } = this;
        const islands = new Uint32Array(uvs.length / 2); // triangles with a common vertex are in one island
        const edges = new Uint32Array(triangles.length * 2);
        for (let i = 0; i < triangles.length; i++) {
            islands[triangles[i]] = islandOf[Math.floor(i / 3)];
            edges[i * 2] = triangles[i];
            edges[i * 2 + 1] = triangles[i % 3 === 2 ? i - 2 : i + 1];
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, Float32Array.from(uvs), gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.islandBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, islands, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.edgeBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, edges, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, triangles, gl.STATIC_DRAW);
        this.triangleCount = triangles.length / 3;
        this.islandCount = count;
    }

    setIslands(selected, removed) {
        const { gl } = this;
        const height = Math.max(1, Math.ceil(this.islandCount / StateWidth));
        const states = new Uint8Array(StateWidth * height);
        for (const island of removed) {
            states[island] = IslandState.removed;
        }
        for (const island of selected) {
            states[island] = IslandState.selected;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.states);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, StateWidth, height, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, states);
    }

    /** @param {OffscreenCanvas} [image] shown in the tile from 0 to 1 */
    setImage(image) {
        const { gl } = this;
        this.hasImage = image !== undefined;
        if (this.hasImage) {
            gl.bindTexture(gl.TEXTURE_2D, this.image);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
            gl.generateMipmap(gl.TEXTURE_2D);
        }
    }

    /**
     * @param {[number, number]} center UV in the middle of the canvas
     * @param {number} scale CSS pixels per UV unit
     */
    draw(center, scale) {
        const { gl, canvas, layout, tile } = this;
        const width = Math.round(canvas.clientWidth * window.devicePixelRatio);
        const height = Math.round(canvas.clientHeight * window.devicePixelRatio);
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        gl.viewport(0, 0, width, height);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const x = (2 * scale) / canvas.clientWidth;
        const y = (-2 * scale) / canvas.clientHeight; // v points down
        const view = [x, y, -center[0] * x, -center[1] * y];

        gl.useProgram(tile.program);
        gl.uniform4fv(tile.u_view, view);
        gl.bindTexture(gl.TEXTURE_2D, this.image);
        if (this.hasImage) {
            gl.uniform1i(tile.u_outline, 0);
            gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
        }
        gl.uniform1i(tile.u_outline, 1);
        gl.drawArrays(gl.LINE_LOOP, 0, 4);

        gl.useProgram(layout.program);
        gl.uniform4fv(layout.u_view, view);
        gl.bindTexture(gl.TEXTURE_2D, this.states);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.triangleBuffer);
        for (const state of Object.values(IslandState)) {
            gl.uniform1ui(layout.u_state, state);
            gl.uniform4fv(layout.u_color, Colors[state]);
            gl.drawElements(gl.TRIANGLES, this.triangleCount * 3, gl.UNSIGNED_INT, 0);
        }
        // the edges keep small selected islands visible
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.edgeBuffer);
        gl.drawElements(gl.LINES, this.triangleCount * 6, gl.UNSIGNED_INT, 0);
    }

    dispose() {
        this.gl.getExtension("WEBGL_lose_context")?.loseContext(); // browsers allow only a few
    }
}

export { UvRenderer };
