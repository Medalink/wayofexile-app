import { drawnAscendancy, nodeView } from "./tree-model.js";

const STATE_UNALLOCATED = 0;
const STATE_PATH = 1;
const STATE_ALLOCATED = 2;

const SPRITE_FLOATS = 17;
const EDGE_FLOATS = 24;
const GLOW_FLOATS = 12;
const MAX_CLASS_ART = 4;
const CLASS_ART_MIN_PX = 96;
const DIM_TINT = 0.28;
const MIN_TIER = 1 / 8;
const DOWNGRADE_RATIO = 8;
const RETRY_SECONDS = 5;
const MODE_PLAIN = 0;
const MODE_ICON_DISABLED = 1;
const MODE_MASTERY_DISABLED = 2;
const MODE_FADE_IN = 3;
const MODE_FADE_OUT = 4;
const MODE_WS_TINT = 5;
const WS_COLORS = [
  [0.88, 0.20, 0.20],
  [0.18, 0.88, 0.42],
  [0.22, 0.66, 1.00],
];
const WS_COLORS_FLAT = new Float32Array(WS_COLORS.flat());
const LIGHT_SECONDS = 0.5;
const FADE_OUT_SECONDS = 1.4;

const SPRITE_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec2 a_center;
layout(location=2) in vec2 a_size;
layout(location=3) in vec4 a_uv;
layout(location=4) in float a_rot;
layout(location=5) in vec4 a_tint;
layout(location=6) in float a_mode;
layout(location=7) in vec3 a_fx;
uniform vec3 u_view;
uniform vec2 u_res;
out vec2 v_uv;
out vec4 v_tint;
flat out float v_mode;
flat out vec3 v_fx;
void main() {
  float c = cos(a_rot);
  float s = sin(a_rot);
  vec2 local = a_corner * a_size;
  vec2 world = a_center + vec2(local.x * c - local.y * s, local.x * s + local.y * c);
  vec2 px = (world - u_view.xy) * u_view.z;
  gl_Position = vec4(px.x * 2.0 / u_res.x, -px.y * 2.0 / u_res.y, 0.0, 1.0);
  v_uv = mix(a_uv.xy, a_uv.zw, a_corner + 0.5);
  v_tint = a_tint;
  v_mode = a_mode;
  v_fx = a_fx;
}`;

const SPRITE_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform mat3 u_disM[2];
uniform vec3 u_disO[2];
uniform float u_time;
in vec2 v_uv;
in vec4 v_tint;
flat in float v_mode;
flat in vec3 v_fx;
out vec4 o;
void main() {
  vec4 texel = texture(u_tex, v_uv);
  int mode = int(v_mode + 0.5);
  bool timed = v_fx.y > 0.0;
  float on = timed ? clamp((u_time - v_fx.x) / v_fx.y, 0.0, 1.0) : 0.0;
  float off = timed && v_fx.z > 0.0 ? smoothstep(0.0, 1.0, (u_time - v_fx.z) / ${FADE_OUT_SECONDS.toFixed(2)}) : 0.0;
  float k = on * (1.0 - off);
  vec3 rgb = texel.rgb;
  if (mode == 1 || mode == 2) {
    int i = mode - 1;
    rgb = mix(u_disM[i] * texel.rgb + u_disO[i] * texel.a, texel.rgb, k);
  }
  float fade = mode == 3 ? k : (mode == 4 ? 1.0 - k : 1.0);
  float flash = timed && u_time >= v_fx.x ? 1.0 + 1.7 * exp(-(u_time - v_fx.x) * 3.0) * (1.0 - off) : 1.0;
  vec3 outRgb = rgb * v_tint.rgb * flash;
  if (mode == 5) {
    float lum = max(rgb.r, max(rgb.g, rgb.b));
    outRgb = v_tint.rgb * clamp(lum * 1.15, 0.0, 1.3) * flash;
  }
  o = vec4(outRgb, texel.a) * v_tint.a * fade;
}`;

const TILE_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
uniform vec3 u_view;
uniform vec2 u_res;
out vec2 v_world;
void main() {
  vec2 clip = a_corner * 2.0;
  v_world = u_view.xy + vec2(clip.x * u_res.x * 0.5, -clip.y * u_res.y * 0.5) / u_view.z;
  gl_Position = vec4(clip, 0.0, 1.0);
}`;

const TILE_FS = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform float u_tile;
in vec2 v_world;
out vec4 o;
void main() {
  o = texture(u_tex, v_world / u_tile);
}`;

const EDGE_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_bounds;
layout(location=2) in vec4 a_geo0;
layout(location=3) in vec4 a_geo1;
layout(location=4) in vec4 a_strip;
layout(location=5) in vec4 a_glow;
layout(location=6) in vec4 a_anim;
uniform vec3 u_view;
uniform vec2 u_res;
uniform float u_width;
uniform float u_pxWorld;
out vec2 v_world;
flat out vec4 v_geo0;
flat out vec4 v_geo1;
flat out vec4 v_strip;
flat out vec4 v_glow;
flat out vec4 v_anim;
void main() {
  float grow = max(0.0, 1.5 * u_pxWorld - 0.5 * u_width);
  vec2 world = mix(a_bounds.xy - grow, a_bounds.zw + grow, a_corner + 0.5);
  vec2 px = (world - u_view.xy) * u_view.z;
  gl_Position = vec4(px.x * 2.0 / u_res.x, -px.y * 2.0 / u_res.y, 0.0, 1.0);
  v_world = world;
  v_geo0 = a_geo0;
  v_geo1 = a_geo1;
  v_strip = a_strip;
  v_glow = a_glow;
  v_anim = a_anim;
}`;

const EDGE_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray u_lines;
uniform vec3 u_wsColor[3];
uniform float u_width;
uniform float u_tile;
uniform float u_time;
uniform float u_pxWorld;
in vec2 v_world;
flat in vec4 v_geo0;
flat in vec4 v_geo1;
flat in vec4 v_strip;
flat in vec4 v_glow;
flat in vec4 v_anim;
out vec4 o;
const float TAU = 6.28318530718;
vec4 strip(int state, float along, float across) {
  return texture(u_lines, vec3(along / u_tile, across, float(state)));
}
void main() {
  float along;
  float across;
  float len;
  if (v_geo1.w < 0.5) {
    vec2 a = v_geo0.xy;
    vec2 d = v_geo0.zw - a;
    len = length(d);
    vec2 dir = d / len;
    vec2 rel = v_world - a;
    along = dot(rel, dir);
    if (along < 0.0 || along > len) discard;
    across = dot(rel, vec2(-dir.y, dir.x));
  } else {
    vec2 q = v_world - v_geo0.xy;
    float r = v_geo0.z;
    float relAngle = mod(atan(q.y, q.x) - v_geo0.w + 2.0 * TAU, TAU);
    if (relAngle > v_geo1.x) discard;
    along = relAngle * r;
    len = v_geo1.x * r;
    across = length(q) - r;
  }
  float width = max(u_width, 2.5 * u_pxWorld);
  float v = across / width + 0.5;
  if (v < 0.0 || v > 1.0) discard;
  float f = clamp(along / len, 0.0, 1.0);
  if (v_geo1.y < 0.0) f = 1.0 - f;
  float progress = v_anim.y;
  if (v_anim.z > 0.0) progress = clamp((u_time - v_anim.x) / v_anim.z, 0.0, 1.0);
  float gone = v_strip.z > 0.0 ? smoothstep(0.0, 1.0, (u_time - v_strip.z) / ${FADE_OUT_SECONDS.toFixed(2)}) : 0.0;
  bool lit = f <= progress && progress > 0.0 && gone < 1.0;
  int base = int(v_strip.x + 0.5);
  vec4 baseTexel = strip(base, along, v);
  vec4 litTexel = strip(2, along, v);
  vec4 texel = lit ? mix(litTexel, baseTexel, gone) : baseTexel;
  int ws = int(v_strip.w + 0.5);
  if (ws >= 1 && ws <= 3) {
    float lum = max(texel.r, max(texel.g, texel.b));
    float gain = base == 2 ? 1.25 : 0.85;
    texel.rgb = u_wsColor[ws - 1] * clamp(lum * gain, 0.0, 1.35);
  }
  float core = 1.0 - abs(v - 0.5) * 2.0;
  vec3 rgb = texel.rgb * v_strip.y;
  float alpha = texel.a * v_strip.y;
  if (lit && v_glow.a > 0.0) {
    bool moving = v_anim.z > 0.0 && progress < 1.0;
    float behind = (progress - f) * len;
    float head = moving ? exp(-pow(behind / (width * 2.5), 2.0)) : 0.0;
    float tail = moving ? exp(-behind / (width * 9.0)) : 0.0;
    float pulse = v_anim.w > 0.0 ? 0.75 + 0.25 * sin(u_time * 3.0 - f * 6.0) : 1.0;
    float glow = (core * core * v_glow.a * pulse + head * 2.4 * core + tail * 0.7 * core) * (1.0 - gone);
    rgb += v_glow.rgb * glow;
    alpha = max(alpha, clamp(glow, 0.0, 1.0));
  }
  o = vec4(rgb, alpha);
}`;

const GLOW_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec3 a_circle;
layout(location=2) in vec4 a_color;
layout(location=3) in vec4 a_timing;
layout(location=4) in float a_flash;
uniform vec3 u_view;
uniform vec2 u_res;
out vec2 v_local;
flat out vec4 v_color;
flat out vec4 v_timing;
flat out float v_radius;
flat out float v_flash;
void main() {
  float extent = a_circle.z * 1.9;
  vec2 world = a_circle.xy + a_corner * 2.0 * extent;
  vec2 px = (world - u_view.xy) * u_view.z;
  gl_Position = vec4(px.x * 2.0 / u_res.x, -px.y * 2.0 / u_res.y, 0.0, 1.0);
  v_local = a_corner * 2.0 * extent;
  v_color = a_color;
  v_timing = a_timing;
  v_radius = a_circle.z;
  v_flash = a_flash;
}`;

const GLOW_FS = `#version 300 es
precision highp float;
uniform float u_time;
in vec2 v_local;
flat in vec4 v_color;
flat in vec4 v_timing;
flat in float v_flash;
flat in float v_radius;
out vec4 o;
void main() {
  float appear = v_timing.y > 0.0 ? clamp((u_time - v_timing.x) / v_timing.y, 0.0, 1.0) : 1.0;
  float gone = v_timing.w > 0.0 ? smoothstep(0.0, 1.0, (u_time - v_timing.w) / ${FADE_OUT_SECONDS.toFixed(2)}) : 0.0;
  if (appear <= 0.0 || gone >= 1.0) discard;
  float d = length(v_local) / v_radius;
  float ring = exp(-pow((d - 1.0) * 7.0, 2.0));
  float halo = exp(-pow(max(d - 0.55, 0.0) * 2.2, 2.0)) * 0.55;
  float pulse = v_timing.z > 0.0 ? 0.7 + 0.3 * sin((u_time - v_timing.x) * v_timing.z) : 1.0;
  float burst = v_timing.y > 0.0 && v_flash > 0.0 ? 1.0 + 2.0 * exp(-(u_time - v_timing.x - v_timing.y) * 3.0) * step(v_timing.x + v_timing.y, u_time) : 1.0;
  float s = (u_time - v_timing.x) / 0.8;
  float shock = v_timing.y > 0.0 && v_flash > 0.0 && s >= 0.0 && s < 1.0 ? exp(-pow((d - 1.0 - 0.85 * s) * 8.0, 2.0)) * (1.0 - s) * 1.6 : 0.0;
  float a = ((ring + halo) * pulse * appear * burst + shock) * v_color.a * (1.0 - gone);
  o = vec4(v_color.rgb * a, a * 0.85);
}`;

function compile(gl, vs, fs) {
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader compile failed");
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "program link failed");
  const uniforms = {};
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i += 1) {
    const info = gl.getActiveUniform(program, i);
    const name = info.name.replace(/\[0\]$/, "");
    uniforms[name] = gl.getUniformLocation(program, info.name);
  }
  return { program, uniforms };
}

function instancedVao(gl, cornerBuffer, layout, stride) {
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  let offset = 0;
  layout.forEach((size, i) => {
    const loc = i + 1;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, offset * 4);
    gl.vertexAttribDivisor(loc, 1);
    offset += size;
  });
  gl.bindVertexArray(null);
  return { vao, buffer, count: 0, capacity: 0 };
}

function upload(gl, target, data, count) {
  gl.bindBuffer(gl.ARRAY_BUFFER, target.buffer);
  if (data.byteLength > target.capacity) {
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    target.capacity = data.byteLength;
  } else {
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
  }
  target.count = count;
}

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function packDisabled(disabled) {
  const kinds = [disabled?.skills, disabled?.mastery];
  if (kinds.some((kind) => !kind?.matrix || !kind?.offset)) return null;
  const m = new Float32Array(18);
  const o = new Float32Array(6);
  kinds.forEach((kind, k) => {
    for (let col = 0; col < 3; col += 1) {
      for (let row = 0; row < 3; row += 1) m[k * 9 + col * 3 + row] = kind.matrix[row][col];
    }
    o.set(kind.offset, k * 3);
  });
  return { m, o };
}

function hexColor(input, alpha = 1) {
  if (Array.isArray(input)) return [input[0], input[1], input[2], input[3] ?? alpha];
  const hex = String(input ?? "#ffd27a").replace("#", "");
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const n = Number.parseInt(full, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

export function createTreeRenderer(canvas, model, { loadSheet, onRestore, minZoom = 0.004, maxZoom = 3, maxTier = 1 } = {}) {
  const gl = canvas.getContext("webgl2", { antialias: true, premultipliedAlpha: true, alpha: true });
  if (!gl) throw new Error("WebGL2 is unavailable");

  const corner = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, corner);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);

  const spriteProgram = compile(gl, SPRITE_VS, SPRITE_FS);
  const tileProgram = compile(gl, TILE_VS, TILE_FS);
  const edgeProgram = compile(gl, EDGE_VS, EDGE_FS);
  const glowProgram = compile(gl, GLOW_VS, GLOW_FS);
  const edgeVao = instancedVao(gl, corner, [4, 4, 4, 4, 4, 4], EDGE_FLOATS);
  const glowVao = instancedVao(gl, corner, [3, 4, 4, 1], GLOW_FLOATS);
  const tileVao = gl.createVertexArray();
  gl.bindVertexArray(tileVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, corner);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  const textures = new Map();
  const pendingSheets = new Map();
  const failedSheets = new Set();
  const retryAt = new Map();
  const nodeLight = new Map();
  const choiceIcons = new Map();
  const disabledMatrices = packDisabled(model.disabled);
  const classArtUse = new Map();
  const batches = new Map();
  let destroyed = false;
  let lost = false;
  const onLost = (event) => {
    event.preventDefault();
    lost = true;
  };
  const onRestored = () => {
    if (!destroyed) onRestore?.();
  };
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);

  const nodeCount = model.nodes.length;
  const nodeState = new Uint8Array(nodeCount);
  const nodeWeaponSet = new Uint8Array(nodeCount);
  const nodeDim = new Uint8Array(nodeCount);
  const edgeGlow = new Map();
  const nodeGlows = new Map();
  let dimming = false;
  let centerClass = null;
  let shownAscendancy = null;
  let baseAscendancy = null;
  let swaps = null;
  let classSwaps = null;
  let dirtySprites = true;
  let dirtyEdges = true;
  let dirtyGlows = true;
  let frameQueued = false;
  let animatingUntil = 0;
  let camTweens = [];
  const listeners = new Set();
  const epoch = performance.now();

  const cam = { x: 0, y: 0, zoom: 0.05 };
  let width = 1;
  let height = 1;
  let dpr = 1;

  function drawable(node) {
    return !node.hidden && node.kind !== "classStart" && (!node.ascendancy || node.ascendancy === baseAscendancy);
  }

  const grid = new Map();
  const GRID = 400;
  for (const node of model.nodes) {
    if (node.hidden || node.kind === "classStart") continue;
    const key = `${Math.floor(node.x / GRID)},${Math.floor(node.y / GRID)}`;
    const cell = grid.get(key);
    if (cell) cell.push(node.index);
    else grid.set(key, [node.index]);
  }

  function now() {
    return (performance.now() - epoch) / 1000;
  }

  function wantedTier(info) {
    if (!Number.isFinite(info.density) || info.density <= 0) return 1;
    const need = (cam.zoom * dpr) / info.density;
    let tier = 1;
    while (tier / 2 >= need && tier / 2 >= MIN_TIER) tier /= 2;
    return Math.min(tier, maxTier);
  }

  function uploadSheet(info, image, tier) {
    const tex = gl.createTexture();
    const layers = info.layers ?? 0;
    const target = layers ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;
    gl.bindTexture(target, tex);
    if (layers) {
      gl.texImage3D(target, 0, gl.RGBA8, image.width, image.height / layers, layers, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    } else {
      gl.texImage2D(target, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    }
    if (Number.isFinite(info.maxLevel)) gl.texParameteri(target, gl.TEXTURE_MAX_LEVEL, Math.max(0, info.maxLevel - Math.round(Math.log2(1 / tier))));
    gl.generateMipmap(target);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, info.wrap === "repeat" || layers ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, info.wrap === "repeat" ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
    if (aniso) gl.texParameterf(target, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 4);
    gl.bindTexture(target, null);
    return { tex, tier };
  }

  function texture(sheet) {
    const info = model.sheets.get(sheet);
    if (!info) return null;
    const current = textures.get(sheet) ?? null;
    const tier = wantedTier(info);
    const stale = !current || current.tier < tier || current.tier >= tier * DOWNGRADE_RATIO;
    const waiting = (retryAt.get(sheet) ?? 0) > now();
    if (stale && !waiting && !pendingSheets.has(sheet) && !failedSheets.has(sheet) && loadSheet) {
      const failed = () => {
        if (textures.has(sheet)) retryAt.set(sheet, now() + RETRY_SECONDS);
        else failedSheets.add(sheet);
      };
      const pending = Promise.resolve(loadSheet(info, tier)).then((image) => {
        pendingSheets.delete(sheet);
        if (!image) {
          failed();
          return;
        }
        try {
          if (destroyed || lost) return;
          const previous = textures.get(sheet);
          if (previous && previous.tier >= wantedTier(info) && tier < previous.tier) return;
          const next = uploadSheet(info, image, tier);
          if (previous) gl.deleteTexture(previous.tex);
          textures.set(sheet, next);
          retryAt.delete(sheet);
          dirtySprites = true;
          dirtyEdges = true;
          requestDraw();
        } finally {
          if (typeof image.close === "function") image.close();
        }
      }, () => {
        pendingSheets.delete(sheet);
        failed();
      });
      pendingSheets.set(sheet, pending);
    }
    return current;
  }

  function dropTexture(sheet) {
    const entry = textures.get(sheet);
    if (!entry) return;
    gl.deleteTexture(entry.tex);
    textures.delete(sheet);
  }

  function batch(layer, sheet) {
    const key = `${layer}|${sheet}`;
    let entry = batches.get(key);
    if (!entry) {
      entry = { layer, sheet, data: [], bounds: [Infinity, Infinity, -Infinity, -Infinity], gpu: instancedVao(gl, corner, [2, 2, 4, 1, 4, 1, 3], SPRITE_FLOATS) };
      batches.set(key, entry);
    }
    return entry;
  }

  function pushSprite(layer, frame, x, y, tint, { rotation = 0, mode = MODE_PLAIN, light = null } = {}) {
    if (!frame) return;
    const sheetInfo = model.sheets.get(frame.sheet);
    if (!sheetInfo?.w) return;
    const entry = batch(layer, frame.sheet);
    const reach = rotation ? Math.hypot(frame.worldW, frame.worldH) / 2 : Math.max(frame.worldW, frame.worldH) / 2;
    const b = entry.bounds;
    b[0] = Math.min(b[0], x - reach);
    b[1] = Math.min(b[1], y - reach);
    b[2] = Math.max(b[2], x + reach);
    b[3] = Math.max(b[3], y + reach);
    const tr = Array.isArray(tint) ? tint[0] : tint;
    const tg = Array.isArray(tint) ? tint[1] : tint;
    const tb = Array.isArray(tint) ? tint[2] : tint;
    entry.data.push(
      x, y, frame.worldW, frame.worldH,
      frame.x / sheetInfo.w, frame.y / sheetInfo.h, (frame.x + frame.w) / sheetInfo.w, (frame.y + frame.h) / sheetInfo.h,
      rotation,
      tr, tg, tb, 1,
      mode,
      light?.start ?? 0, light ? LIGHT_SECONDS : 0, light?.end ?? 0,
    );
  }

  function tintFor(index) {
    return dimming && nodeDim[index] ? DIM_TINT : 1;
  }

  function rebuildSprites() {
    for (const entry of batches.values()) {
      entry.data.length = 0;
      entry.bounds.fill(Infinity, 0, 2).fill(-Infinity, 2, 4);
    }

    const centerArt = centerClass ? model.classArt(centerClass) : null;
    if (centerArt && classArtUse.has(centerArt.sheet)) pushSprite(0, centerArt, 0, 0, 1);
    const [circle, circleActive] = model.centerCircle;
    const startIndex = centerClass ? model.startByClass.get(model.classes.find((cls) => cls.name === centerClass)?.index) : undefined;
    if (circleActive && startIndex !== undefined) {
      const start = model.nodes[startIndex];
      pushSprite(1, circleActive, 0, 0, 1, { rotation: Math.PI / 2 + Math.atan2(start.y, start.x) });
    }
    pushSprite(2, circle, 0, 0, 1);

    for (const art of model.ascendancyArt) {
      if (art.ascendancy !== shownAscendancy || !classArtUse.has(art.frame.sheet)) continue;
      pushSprite(3, art.frame, art.x, art.y, 1);
    }

    for (const node of model.effects) {
      const members = model.groupMembers.get(node.group) ?? [];
      const tint = dimming && members.every((index) => nodeDim[index]) ? DIM_TINT : 1;
      if (members.some((index) => nodeState[index] === STATE_ALLOCATED && !nodeLight.has(index))) {
        pushSprite(4, node.effect, node.x, node.y, tint);
        continue;
      }
      const lights = members.map((index) => nodeLight.get(index)).filter(Boolean);
      const light = lights.length
        ? { start: Math.min(...lights.map((entry) => entry.start)), end: lights.every((entry) => entry.end) ? Math.max(...lights.map((entry) => entry.end)) : 0 }
        : null;
      pushSprite(4, node.effect, node.x, node.y, tint, { mode: MODE_MASTERY_DISABLED, light });
    }

    for (const node of model.nodes) {
      if (!drawable(node)) continue;
      const state = nodeState[node.index];
      const tint = tintFor(node.index);
      const light = nodeLight.get(node.index) ?? null;
      if (node.backing) pushSprite(6, node.backing, node.x, node.y, tint);
      const icon = choiceIcons.get(node.index) ?? swaps?.get(node.index)?.icon ?? classSwaps?.get(node.index)?.icon ?? node.icon;
      if (icon) {
        const plain = state === STATE_ALLOCATED && !light;
        pushSprite(7, icon, node.x, node.y, tint, { mode: plain ? MODE_PLAIN : MODE_ICON_DISABLED, light });
      }
      const frame = node.frames?.[state];
      const ws = nodeWeaponSet[node.index];
      const wsTint = ws >= 1 && ws <= 3 && (state === STATE_ALLOCATED || state === STATE_PATH) ? WS_COLORS[ws - 1] : null;
      if (light && node.frames) {
        if (state !== STATE_ALLOCATED) pushSprite(8, frame, node.x, node.y, tint, { mode: MODE_FADE_OUT, light });
        pushSprite(8, node.frames[STATE_ALLOCATED], node.x, node.y, tint, { mode: MODE_FADE_IN, light });
      } else if (frame && wsTint) {
        pushSprite(8, frame, node.x, node.y, [wsTint[0] * tint, wsTint[1] * tint, wsTint[2] * tint], { mode: MODE_WS_TINT });
      } else if (frame) {
        pushSprite(8, frame, node.x, node.y, tint);
      }
    }

    for (const entry of batches.values()) {
      const data = new Float32Array(entry.data);
      upload(gl, entry.gpu, data, entry.data.length / SPRITE_FLOATS);
    }
    dirtySprites = false;
  }

  function edgeState(edge) {
    const a = nodeState[edge.a];
    const b = nodeState[edge.b];
    if (a === STATE_ALLOCATED && b === STATE_ALLOCATED) return 2;
    if (a !== STATE_UNALLOCATED && b !== STATE_UNALLOCATED) return 1;
    return 0;
  }

  function edgeWeaponSet(edge) {
    const wa = nodeWeaponSet[edge.a];
    const wb = nodeWeaponSet[edge.b];
    if (wa > 0 && wb > 0 && wa !== wb) return -1;
    return wa || wb;
  }

  function rebuildEdges() {
    const data = new Float32Array(model.edges.length * EDGE_FLOATS);
    let o = 0;
    for (const edge of model.edges) {
      const a = model.nodes[edge.a];
      const b = model.nodes[edge.b];
      if (!drawable(a) || !drawable(b)) continue;
      const glow = edgeGlow.get(edge.index);
      const dim = dimming && (nodeDim[edge.a] || nodeDim[edge.b]) && !glow ? DIM_TINT : 1;
      const rawWs = edgeWeaponSet(edge);
      const state = rawWs === -1 ? 0 : edgeState(edge);
      const ws = rawWs > 0 && state > 0 ? rawWs : 0;
      data.set(edge.bounds, o);
      if (edge.arc) {
        const arc = edge.arc;
        const forward = glow ? glow.from === edge.a : true;
        data.set([arc.cx, arc.cy, arc.r, arc.start, arc.span, forward === arc.aAtStart ? 1 : -1, 0, 1], o + 4);
      } else {
        const forward = glow ? glow.from === edge.a : true;
        data.set([a.x, a.y, b.x, b.y, 0, forward ? 1 : -1, 0, 0], o + 4);
      }
      data.set([state, dim, glow?.end ?? 0, ws], o + 12);
      if (glow) {
        data.set([...glow.color.slice(0, 3), glow.color[3]], o + 16);
        data.set([glow.start, glow.progress, glow.duration, glow.pulse ? 1 : 0], o + 20);
      } else {
        data.set([0, 0, 0, 0, 0, 0, 0, 0], o + 16);
      }
      o += EDGE_FLOATS;
    }
    upload(gl, edgeVao, data.subarray(0, o), o / EDGE_FLOATS);
    dirtyEdges = false;
  }

  function rebuildGlows() {
    const list = [...nodeGlows.entries()]
      .filter(([index]) => drawable(model.nodes[index]))
      .flatMap(([index, glow]) => (glow.after ? [[index, glow], [index, glow.after]] : [[index, glow]]));
    const data = new Float32Array(list.length * GLOW_FLOATS);
    let o = 0;
    for (const [index, glow] of list) {
      const node = model.nodes[index];
      const alpha = glow.color[3] * (dimming && nodeDim[index] ? DIM_TINT : 1);
      data.set([node.x, node.y, Math.max(node.radius, 40) * (glow.scale ?? 1), glow.color[0], glow.color[1], glow.color[2], alpha, glow.start, glow.fade, glow.pulse, glow.end ?? 0, glow.flash === false ? 0 : 1], o);
      o += GLOW_FLOATS;
    }
    upload(gl, glowVao, data, list.length);
    dirtyGlows = false;
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    dpr = window.devicePixelRatio || 1;
    width = Math.max(1, Math.round(rect.width));
    height = Math.max(1, Math.round(rect.height));
    const pw = Math.round(width * dpr);
    const ph = Math.round(height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    return true;
  }

  function visibleWorld() {
    const halfW = width / 2 / cam.zoom;
    const halfH = height / 2 / cam.zoom;
    return [cam.x - halfW, cam.y - halfH, cam.x + halfW, cam.y + halfH];
  }

  function manageClassArt() {
    const [x0, y0, x1, y1] = visibleWorld();
    const wanted = new Set();
    const centerArt = centerClass ? model.classArt(centerClass) : null;
    if (centerArt) wanted.add(centerArt.sheet);
    for (const art of model.ascendancyArt) {
      if (art.ascendancy !== shownAscendancy) continue;
      const half = art.frame.worldW / 2;
      if (art.x + half < x0 || art.x - half > x1 || art.y + half < y0 || art.y - half > y1) continue;
      if (art.frame.worldW * cam.zoom < CLASS_ART_MIN_PX) continue;
      wanted.add(art.frame.sheet);
    }
    const t = now();
    let changed = false;
    for (const sheet of wanted) {
      if (!classArtUse.has(sheet)) changed = true;
      classArtUse.set(sheet, t);
      texture(sheet);
    }
    if (classArtUse.size > MAX_CLASS_ART) {
      const stale = [...classArtUse.entries()].filter(([sheet]) => !wanted.has(sheet)).sort((a, b) => a[1] - b[1]);
      while (classArtUse.size > MAX_CLASS_ART && stale.length) {
        const [sheet] = stale.shift();
        classArtUse.delete(sheet);
        dropTexture(sheet);
        changed = true;
      }
    }
    if (changed) dirtySprites = true;
  }

  function stepTween(t) {
    const camTween = camTweens[0];
    if (!camTween || t < camTween.start) return;
    if (!camTween.from) {
      camTween.from = { ...cam };
      camTween.start = Math.max(camTween.start, t);
    }
    const k = clamp((t - camTween.start) / camTween.duration, 0, 1);
    const e = k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
    const lz0 = Math.log(camTween.from.zoom);
    const lz1 = Math.log(camTween.to.zoom);
    cam.zoom = Math.exp(lz0 + (lz1 - lz0) * e);
    cam.x = camTween.from.x + (camTween.to.x - camTween.from.x) * e;
    cam.y = camTween.from.y + (camTween.to.y - camTween.from.y) * e;
    if (k >= 1) camTweens.shift();
  }

  function useView(program, time) {
    gl.useProgram(program.program);
    gl.uniform3f(program.uniforms.u_view, cam.x, cam.y, cam.zoom * dpr);
    gl.uniform2f(program.uniforms.u_res, canvas.width, canvas.height);
    if (program.uniforms.u_time) gl.uniform1f(program.uniforms.u_time, time);
  }

  function drawSprites(layer) {
    const [x0, y0, x1, y1] = visibleWorld();
    for (const entry of batches.values()) {
      if (entry.layer !== layer || !entry.gpu.count) continue;
      const b = entry.bounds;
      if (b[2] < x0 || b[0] > x1 || b[3] < y0 || b[1] > y1) continue;
      const tex = texture(entry.sheet);
      if (!tex) continue;
      gl.bindTexture(gl.TEXTURE_2D, tex.tex);
      gl.bindVertexArray(entry.gpu.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, entry.gpu.count);
    }
  }

  function render() {
    frameQueued = false;
    if (destroyed || lost) return;
    const t = now();
    stepTween(t);
    if (!resize()) return;
    manageClassArt();
    if (dirtySprites) rebuildSprites();
    if (dirtyEdges) rebuildEdges();
    if (dirtyGlows) rebuildGlows();

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.031, 0.035, 0.043, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const tile = model.backgroundTile;
    const tileTex = tile ? texture(tile.sheet) : null;
    if (tileTex) {
      useView(tileProgram, t);
      gl.uniform1f(tileProgram.uniforms.u_tile, tile.worldW);
      gl.bindTexture(gl.TEXTURE_2D, tileTex.tex);
      gl.bindVertexArray(tileVao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    useView(spriteProgram, t);
    if (disabledMatrices) {
      gl.uniformMatrix3fv(spriteProgram.uniforms.u_disM, false, disabledMatrices.m);
      gl.uniform3fv(spriteProgram.uniforms.u_disO, disabledMatrices.o);
    }
    for (const layer of [0, 1, 2, 3]) drawSprites(layer);
    gl.blendFunc(gl.ONE, gl.ONE);
    drawSprites(4);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const lineTex = model.line ? texture(model.line.sheet) : null;
    if (lineTex && edgeVao.count) {
      useView(edgeProgram, t);
      gl.uniform3fv(edgeProgram.uniforms.u_wsColor, WS_COLORS_FLAT);
      gl.uniform1f(edgeProgram.uniforms.u_width, model.lineWidth);
      gl.uniform1f(edgeProgram.uniforms.u_tile, model.line.tileWorld);
      gl.uniform1f(edgeProgram.uniforms.u_pxWorld, 1 / cam.zoom);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, lineTex.tex);
      gl.bindVertexArray(edgeVao.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, edgeVao.count);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    }

    useView(spriteProgram, t);
    for (const layer of [6, 7, 8]) drawSprites(layer);

    if (glowVao.count) {
      gl.blendFunc(gl.ONE, gl.ONE);
      useView(glowProgram, t);
      gl.bindVertexArray(glowVao.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, glowVao.count);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.bindVertexArray(null);

    for (const listener of listeners) listener();
    if (camTweens.length || t < animatingUntil) requestDraw();
  }

  function requestDraw() {
    if (frameQueued || destroyed) return;
    frameQueued = true;
    requestAnimationFrame(render);
  }

  function setNodeStates(allocated, path) {
    nodeState.fill(STATE_UNALLOCATED);
    for (const index of path ?? []) nodeState[index] = STATE_PATH;
    for (const index of allocated ?? []) nodeState[index] = STATE_ALLOCATED;
    dirtySprites = true;
    dirtyEdges = true;
    requestDraw();
  }

  function setWeaponSets(wsByIndex) {
    nodeWeaponSet.fill(0);
    if (wsByIndex) {
      for (const [index, ws] of wsByIndex) {
        if (ws >= 1 && ws <= 3) nodeWeaponSet[index] = ws;
      }
    }
    dirtySprites = true;
    dirtyEdges = true;
    requestDraw();
  }

  function setFocus(indices) {
    if (!indices) {
      dimming = false;
    } else {
      dimming = true;
      nodeDim.fill(1);
      for (const index of indices) nodeDim[index] = 0;
    }
    dirtySprites = true;
    dirtyEdges = true;
    dirtyGlows = true;
    requestDraw();
  }

  function setCenterClass(name) {
    const next = model.classes.some((cls) => cls.name === name && cls.ascendancies.length) ? name : null;
    if (next === centerClass) return;
    centerClass = next;
    classSwaps = next ? (model.classVariants?.get(next) ?? null) : null;
    dirtySprites = true;
    requestDraw();
  }

  function setAscendancy(id) {
    const next = id && model.ascendancyStart.has(id) ? id : null;
    if (next === shownAscendancy) return;
    shownAscendancy = next;
    baseAscendancy = drawnAscendancy(model, next);
    swaps = model.variants.get(next)?.swaps ?? null;
    dirtySprites = true;
    dirtyEdges = true;
    dirtyGlows = true;
    requestDraw();
  }

  const edgeLookup = new Map();
  for (const edge of model.edges) {
    edgeLookup.set(`${edge.a}:${edge.b}`, edge);
    edgeLookup.set(`${edge.b}:${edge.a}`, edge);
  }

  function highlight(indices, { color = "#ffd27a", alpha = 1, pulse = 0, scale = 1, fadeIn = 0, delay = 0 } = {}) {
    const start = now() + delay;
    for (const index of indices) nodeGlows.set(index, { color: hexColor(color, alpha), start, fade: fadeIn, pulse, scale, end: 0 });
    if (pulse || fadeIn || delay) animatingUntil = Infinity;
    dirtyGlows = true;
    requestDraw();
  }

  function unhighlight(indices) {
    for (const index of indices) nodeGlows.delete(index);
    dirtyGlows = true;
    requestDraw();
  }

  function highlightEdges(pairs, { color = "#ffd27a", alpha = 1, pulse = false } = {}) {
    for (const [a, b] of pairs) {
      const edge = edgeLookup.get(`${a}:${b}`);
      if (edge) edgeGlow.set(edge.index, { from: a, color: hexColor(color, alpha), start: 0, duration: 0, progress: 1, pulse });
    }
    if (pulse) animatingUntil = Infinity;
    dirtyEdges = true;
    requestDraw();
  }

  function animatePath(indices, { color = "#ffd27a", speed = 2600, delay = 0, nodeFade = 0.25, loop = false, pulse = true, light = true, keep = indices.length, fadeDelay = 0.8, maxTravel = Infinity } = {}) {
    const startTime = now() + delay;
    const glowColor = hexColor(color, 1);
    const legs = [];
    for (let i = 1; i < indices.length; i += 1) {
      const edge = edgeLookup.get(`${indices[i - 1]}:${indices[i]}`);
      legs.push(edge ? Math.max(0.12, edge.length / speed) : 0.12);
    }
    const total = legs.reduce((sum, leg) => sum + leg, 0);
    const pace = total > maxTravel ? maxTravel / total : 1;
    let t = startTime;
    const arrivals = [t];
    for (const leg of legs) {
      t += leg * pace;
      arrivals.push(t);
    }
    const fadeAt = t + fadeDelay;
    const endFor = (i) => (i >= keep ? fadeAt : 0);
    indices.forEach((index, i) => {
      const scale = keep < indices.length && i === keep - 1 ? 1.5 : i === indices.length - 1 ? 1.25 : 1;
      const prior = nodeGlows.get(index);
      const after = endFor(i) && prior && !prior.end ? { ...prior, start: fadeAt, fade: FADE_OUT_SECONDS, flash: false, after: null } : null;
      nodeGlows.set(index, { color: glowColor, start: arrivals[i], fade: nodeFade, pulse: pulse ? 3 : 0, scale, end: endFor(i), after });
      if (i === 0) return;
      const from = indices[i - 1];
      const edge = edgeLookup.get(`${from}:${index}`);
      if (edge) edgeGlow.set(edge.index, { from, color: glowColor, start: arrivals[i - 1], duration: arrivals[i] - arrivals[i - 1], progress: 0, pulse, end: endFor(i) });
      if (light && nodeState[index] !== STATE_ALLOCATED) nodeLight.set(index, { start: arrivals[i], end: endFor(i) });
    });
    animatingUntil = loop || pulse ? Infinity : Math.max(t + nodeFade + 1.5, keep < indices.length ? fadeAt + FADE_OUT_SECONDS : 0);
    dirtySprites = true;
    dirtyEdges = true;
    dirtyGlows = true;
    requestDraw();
    return t - startTime;
  }

  function setChoices(choices) {
    const next = new Map();
    for (const [index, choice] of choices ?? []) {
      const frame = model.attributeIcons?.get(choice);
      if (frame) next.set(index, frame);
    }
    if (next.size === choiceIcons.size && [...next].every(([index, frame]) => choiceIcons.get(index) === frame)) return;
    choiceIcons.clear();
    for (const [index, frame] of next) choiceIcons.set(index, frame);
    dirtySprites = true;
    requestDraw();
  }

  function clearEffects() {
    nodeGlows.clear();
    edgeGlow.clear();
    nodeLight.clear();
    dirtySprites = true;
    animatingUntil = 0;
    dirtyEdges = true;
    dirtyGlows = true;
    requestDraw();
  }

  function fitWorld(x0, y0, x1, y1, { padding = 48, duration = 0, delay = 0, maxZoom: zoomCap = 0.6 } = {}) {
    resize();
    const spanX = Math.max(1, x1 - x0);
    const spanY = Math.max(1, y1 - y0);
    const zoom = clamp(Math.min((width - padding * 2) / spanX, (height - padding * 2) / spanY), minZoom, Math.min(maxZoom, zoomCap));
    moveTo({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, zoom }, duration, delay);
  }

  function fit(indices, options = {}) {
    const list = [...indices].map((index) => model.nodes[index]).filter(Boolean);
    if (!list.length) return fitAll(options);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const node of list) {
      const r = Math.max(node.radius, 60);
      x0 = Math.min(x0, node.x - r);
      y0 = Math.min(y0, node.y - r);
      x1 = Math.max(x1, node.x + r);
      y1 = Math.max(y1, node.y + r);
    }
    fitWorld(x0, y0, x1, y1, options);
  }

  function fitAll(options = {}) {
    const b = model.bounds;
    fitWorld(b.minX, b.minY, b.maxX, b.maxY, { maxZoom: 1, ...options });
  }

  function moveTo(target, duration = 0, delay = 0) {
    const next = { x: target.x ?? cam.x, y: target.y ?? cam.y, zoom: clamp(target.zoom ?? cam.zoom, minZoom, maxZoom) };
    if (delay > 0) {
      camTweens.push({ from: null, to: next, start: now() + delay, duration: Math.max(duration, 1e-3) });
    } else if (duration > 0) {
      camTweens = [{ from: { ...cam }, to: next, start: now(), duration }];
    } else {
      camTweens = [];
      Object.assign(cam, next);
    }
    requestDraw();
  }

  function zoomAt(sx, sy, factor) {
    camTweens = [];
    const [wx, wy] = screenToWorld(sx, sy);
    cam.zoom = clamp(cam.zoom * factor, minZoom, maxZoom);
    cam.x = wx - (sx - width / 2) / cam.zoom;
    cam.y = wy - (sy - height / 2) / cam.zoom;
    requestDraw();
  }

  function panBy(dx, dy) {
    camTweens = [];
    cam.x -= dx / cam.zoom;
    cam.y -= dy / cam.zoom;
    requestDraw();
  }

  function worldToScreen(wx, wy) {
    return [(wx - cam.x) * cam.zoom + width / 2, (wy - cam.y) * cam.zoom + height / 2];
  }

  function screenToWorld(sx, sy) {
    return [(sx - width / 2) / cam.zoom + cam.x, (sy - height / 2) / cam.zoom + cam.y];
  }

  function hitTest(sx, sy) {
    const [wx, wy] = screenToWorld(sx, sy);
    const slack = 6 / cam.zoom;
    const gx = Math.floor(wx / GRID);
    const gy = Math.floor(wy / GRID);
    let best = null;
    let bestDist = Infinity;
    for (let i = -1; i <= 1; i += 1) {
      for (let j = -1; j <= 1; j += 1) {
        for (const index of grid.get(`${gx + i},${gy + j}`) ?? []) {
          const node = model.nodes[index];
          if (!drawable(node)) continue;
          const d = Math.hypot(node.x - wx, node.y - wy);
          if (d <= node.radius * 0.8 + slack && d < bestDist) {
            best = index;
            bestDist = d;
          }
        }
      }
    }
    return best;
  }

  function onFrame(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    canvas.removeEventListener("webglcontextlost", onLost);
    canvas.removeEventListener("webglcontextrestored", onRestored);
    listeners.clear();
    if (lost || gl.isContextLost()) return;
    for (const sheet of [...textures.keys()]) dropTexture(sheet);
    for (const target of [edgeVao, glowVao, ...[...batches.values()].map((entry) => entry.gpu)]) {
      gl.deleteVertexArray(target.vao);
      gl.deleteBuffer(target.buffer);
    }
    gl.deleteVertexArray(tileVao);
    gl.deleteBuffer(corner);
    for (const { program } of [spriteProgram, tileProgram, edgeProgram, glowProgram]) {
      for (const shader of gl.getAttachedShaders(program) ?? []) gl.deleteShader(shader);
      gl.deleteProgram(program);
    }
    batches.clear();
  }

  return {
    model,
    camera: cam,
    requestDraw,
    setNodeStates,
    setWeaponSets,
    setFocus,
    setCenterClass,
    setAscendancy,
    setChoices,
    isDrawn: (index) => drawable(model.nodes[index]),
    node: (index) => nodeView(model, index, shownAscendancy, centerClass),
    highlight,
    unhighlight,
    highlightEdges,
    animatePath,
    clearEffects,
    fit,
    fitAll,
    moveTo,
    zoomAt,
    panBy,
    worldToScreen,
    screenToWorld,
    hitTest,
    onFrame,
    destroy,
    size: () => ({ width, height }),
  };
}
