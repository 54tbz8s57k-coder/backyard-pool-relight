/* Backyard Pool Relight. WebGL2 recombination of linear Cycles light layers (RGBE PNG) and the day sun sweep,
   developed like the finals (white balance, graduated ND, glare, vignetting, grain, exposure) and tone mapped with
   Blender's own AgX view baked into a 3-D LUT (lut/*.json, viewer/tools/bake_lut.py).
   Data: data/manifest.json written by scripts/encode_layers.py (falls back to _stub/manifest.json while building). */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const RM = window.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const COARSE = window.matchMedia ? matchMedia('(pointer: coarse)').matches : false;
  const TOUCH = COARSE || (navigator.maxTouchPoints || 0) > 0;
  const SMALL = (Math.min(screen.width, screen.height) <= 700 && TOUCH) || (navigator.deviceMemory && navigator.deviceMemory <= 2);
  // tablets (iPadOS reports a Mac user agent with touch points) and touch devices that do not report their memory:
  // a tighter texture budget and no idle preload of every night layer
  const TIGHT = SMALL || ((navigator.maxTouchPoints || 0) > 1 && /Macintosh|iPad|Android/.test(navigator.userAgent)) || (TOUCH && !navigator.deviceMemory);
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* storage unavailable */ } },
  };
  const LUT_FOR_LOOK = { 'AgX - Medium High Contrast': 'lut/agx_mhc.json', 'AgX - Base Contrast': 'lut/agx_base.json' };

  /* ------------------------------------------------------------------ colour */
  // scripts/assemble.py blackbody_rgb (Kim et al. Planckian locus -> linear Rec.709, Y = 1): every light colour in the renders.
  function blackbody(T) {
    let x, y;
    if (T < 4000) x = -0.2661239e9 / T ** 3 - 0.2343589e6 / T ** 2 + 0.8776956e3 / T + 0.179910;
    else x = -3.0258469e9 / T ** 3 + 2.1070379e6 / T ** 2 + 0.2226347e3 / T + 0.240390;
    if (T < 2222) y = -1.1063814 * x ** 3 - 1.34811020 * x ** 2 + 2.18555832 * x - 0.20219683;
    else if (T < 4000) y = -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867;
    else y = 3.0817580 * x ** 3 - 5.87338670 * x ** 2 + 3.75112997 * x - 0.37001483;
    const X = x / y, Y = 1, Z = (1 - x - y) / y;
    return [Math.max(0, 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z),
      Math.max(0, -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z),
      Math.max(0, 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z)];
  }
  const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const s2l = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const l2s = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  function hexToLin(hex) {
    const n = parseInt(hex.slice(1), 16);
    const c = [s2l(((n >> 16) & 255) / 255), s2l(((n >> 8) & 255) / 255), s2l((n & 255) / 255)];
    const Y = lum(c);
    return Y > 1e-4 ? c.map((v) => v / Y) : [1, 1, 1];          // same luminous flux, new colour
  }
  function linToHex(c) {
    const m = Math.max(c[0], c[1], c[2], 1e-6);
    return '#' + c.map((v) => Math.round(255 * l2s(Math.min(1, v / m))).toString(16).padStart(2, '0')).join('');
  }
  const PRESET_COLOURS = [
    { id: 'white', label: 'White (6500 K)', rgb: () => [1, 1, 1] },
    { id: 'warm', label: 'Warm (3000 K)', rgb: () => blackbody(3000) },
    { id: 'aqua', label: 'Aqua', rgb: () => hexToLin('#22e0d8') },
    { id: 'magenta', label: 'Magenta', rgb: () => hexToLin('#ff2bd0') },
    { id: 'blue', label: 'Blue', rgb: () => hexToLin('#3a6bff') },
  ];

  /* ------------------------------------------------------------------ WebGL */
  const canvas = $('gl');
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
  let floatFB = false;
  const VS = `#version 300 es
const vec2 P[3] = vec2[3](vec2(-1.0,-1.0), vec2(3.0,-1.0), vec2(-1.0,3.0));
out vec2 vUv;
void main(){ vec2 p = P[gl_VertexID]; vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
  const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp sampler3D;
`;
  const DEC = `
// RGBE: rgb = (byte + h) / 256 * 2^(a - 128).  h = 0 when the bytes hold bin centres (encode_layers.py, and enc(c, 0.0)
// below), 0.5 when they hold floor-quantised mantissas (the stub data).  enc(c, h) writes the same convention.
vec3 dec(vec4 t, float h){ float e = floor(t.a * 255.0 + 0.5); return e > 0.0 ? (floor(t.rgb * 255.0 + 0.5) + h) * exp2(e - 136.0) : vec3(0.0); }
vec4 enc(vec3 c, float h){ float m = max(c.r, max(c.g, c.b)); if (m < 1e-30) return vec4(0.0); float e = floor(log2(m)) + 1.0;
  if (exp2(e) <= m) e += 1.0; if (exp2(e - 1.0) > m) e -= 1.0;
  return vec4(clamp(floor(c / exp2(e) * 256.0 + 0.5 - h), 0.0, 255.0) / 255.0, clamp(e + 128.0, 1.0, 255.0) / 255.0); }
vec3 samp(sampler2D s, vec2 uv, float h){
  ivec2 sz = textureSize(s, 0); vec2 p = uv * vec2(sz) - 0.5; vec2 fl = floor(p); vec2 f = p - fl; ivec2 i = ivec2(fl); ivec2 m = sz - 1;
  vec3 a = dec(texelFetch(s, clamp(i, ivec2(0), m), 0), h);
  vec3 b = dec(texelFetch(s, clamp(i + ivec2(1, 0), ivec2(0), m), 0), h);
  vec3 c = dec(texelFetch(s, clamp(i + ivec2(0, 1), ivec2(0), m), 0), h);
  vec3 d = dec(texelFetch(s, clamp(i + ivec2(1, 1), ivec2(0), m), 0), h);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
vec3 s2l(vec3 v){ return mix(v / 12.92, pow((v + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), v)); }
vec3 l2s(vec3 v){ v = max(v, vec3(0.0)); return mix(v * 12.92, 1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), v)); }
vec3 lut(sampler3D L, vec3 x, vec3 sh, float n){
  vec3 t = clamp((log2(max(x, vec3(1e-12)) / sh.x) - sh.y) / (sh.z - sh.y), 0.0, 1.0);
  return texture(L, (t * (n - 1.0) + 0.5) / n).rgb;
}
vec3 inv(sampler2D I, vec3 d){   // display -> exposed linear along each channel's neutral tone curve
  vec3 q = d * (1023.0 / 1024.0) + 0.5 / 1024.0;
  return exp2(vec3(texture(I, vec2(q.r, 0.5)).r, texture(I, vec2(q.g, 0.5)).g, texture(I, vec2(q.b, 0.5)).b));
}`;
  let SLOTS = 16;
  const P = {};
  function compile(fs, name) {
    const mk = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(name + ': ' + gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, VS)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(name + ': ' + gl.getProgramInfoLog(p));
    const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, a.name); }
    return { p, u };
  }
  function buildPrograms() {
    let decl = '', body = '';
    for (let i = 0; i < SLOTS; i++) {
      decl += `uniform sampler2D uL${i};\n`;
      body += `  if (uW[${i}] != vec3(0.0)) s += uW[${i}] * samp(uL${i}, uv, uHalf);\n`;
    }
    // 1. linear sum of layers x colours, white balance, graduated ND (all linear, as render.py develop)
    P.combine = compile(HEAD + `${decl}uniform vec3 uW[${SLOTS}]; uniform vec3 uGain; uniform vec3 uND; uniform int uRgbeOut; uniform float uHalf;
in vec2 vUv; out vec4 o;${DEC}
void main(){
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y); vec3 s = vec3(0.0);
${body}  s *= uGain;
  if (uND.x > 0.0) { float t = clamp((uND.y + uND.z * 0.5 - vUv.y) / uND.z, 0.0, 1.0); s *= exp2(-uND.x * t * t * (3.0 - 2.0 * t)); }
  o = uRgbeOut == 1 ? enc(s, 0.0) : vec4(s, 1.0);
}`, 'combine');
    P.down = compile(HEAD + `uniform sampler2D uS; in vec2 vUv; out vec4 o; void main(){ o = vec4(texture(uS, vUv).rgb, 1.0); }`, 'down');
    P.blur = compile(HEAD + `uniform sampler2D uS; uniform vec2 uDir; uniform float uSig; uniform int uR; in vec2 vUv; out vec4 o;
void main(){ vec3 a = vec3(0.0); float ws = 0.0; float k = -0.5 / (uSig * uSig);
  for (int i = -48; i <= 48; i++) { if (i < -uR || i > uR) continue; float w = exp(float(i * i) * k); a += w * texture(uS, vUv + uDir * float(i)).rgb; ws += w; }
  o = vec4(a / ws, 1.0); }`, 'blur');
    // 2. glare, vignetting, grain, exposure, AgX LUT.  The float sum is mipmapped, so a canvas smaller than the layers
    //    is prefiltered rather than point-sampled (no shimmer in caustics and fronds).
    P.final = compile(HEAD + `uniform sampler2D uHdr, uG1, uG2, uG3; uniform sampler3D uLut; uniform int uRgbeIn;
uniform float uK; uniform vec3 uGW; uniform float uExp; uniform float uVig; uniform vec3 uShaper; uniform float uN;
uniform vec4 uGrain; in vec2 vUv; out vec4 o;${DEC}
float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
void main(){
  vec3 x = uRgbeIn == 1 ? dec(texelFetch(uHdr, ivec2(gl_FragCoord.xy), 0), 0.0) : texture(uHdr, vUv).rgb;
  if (uK > 0.0) x = (1.0 - uK) * x + uK * (uGW.x * texture(uG1, vUv).rgb + uGW.y * texture(uG2, vUv).rgb + uGW.z * texture(uG3, vUv).rgb);
  float rx = (vUv.x - 0.5) * 16.0 / 9.0, ry = vUv.y - 0.5;
  x *= exp2(uVig * (rx * rx + ry * ry) / (64.0 / 81.0 + 0.25));
  if (uGrain.x > 0.0) {
    float L = dot(x, vec3(0.2126, 0.7152, 0.0722)) * uExp;
    float sig = sqrt(uGrain.y * max(L, 0.0) + uGrain.z * uGrain.z) * uGrain.x;
    vec2 q = gl_FragCoord.xy + uGrain.w; float u1 = max(h21(q), 1e-6), u2 = h21(q + 17.7);
    x = max(x + vec3(sig * sqrt(-2.0 * log(u1)) * cos(6.2831853 * u2) / uExp), 0.0);
  }
  o = vec4(lut(uLut, x * uExp, uShaper, uN), 1.0);
}`, 'final');
    // day frames delivered developed (sRGB WebP, uploaded as SRGB8_ALPHA8 so filtering and the crossfade are linear).
    // Each frame is re-mapped by its own small exposure change through the inverse tone curve, then they are mixed.
    P.dayD = compile(HEAD + `uniform sampler2D uA, uB, uInv; uniform sampler3D uLut; uniform float uT; uniform vec2 uPush; uniform vec3 uShaper; uniform float uN;
in vec2 vUv; out vec4 o;${DEC}
vec3 dev(sampler2D S, vec2 uv, float push){ vec3 c = texture(S, uv).rgb; if (abs(push) < 1e-3) return c;
  return s2l(lut(uLut, inv(uInv, l2s(c)) * exp2(push), uShaper, uN)); }
void main(){ vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
  vec3 c = dev(uA, uv, uPush.x);
  if (uT > 0.0) c = mix(c, dev(uB, uv, uPush.y), uT);
  o = vec4(l2s(c), 1.0); }`, 'dayD');
    P.shrink = compile(HEAD + `uniform sampler2D uS; uniform float uHalf; in vec2 vUv; out vec4 o;${DEC}
void main(){ ivec2 d = ivec2(gl_FragCoord.xy); ivec2 sz = textureSize(uS, 0); ivec2 b = d * 2;
  vec3 a = vec3(0.0); for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) a += dec(texelFetch(uS, clamp(b + ivec2(i, j), ivec2(0), sz - 1), 0), uHalf);
  o = enc(a * 0.25, uHalf); }`, 'shrink');
  }

  function tex2D(w, h, internal, fmt, type, filter, data) {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, data || null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }
  function fbo(w, h, float) {
    const t = float ? tex2D(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR) : tex2D(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
    const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { t, f, w, h, ok };
  }
  function freeFbo(b) { if (b) { gl.deleteTexture(b.t); gl.deleteFramebuffer(b.f); } }
  let black = null;
  const T = {};
  const TK = ['H', 'D1', 'A1', 'G1', 'D2', 'A2', 'G2', 'G3'];
  function freeTargets() { for (const k of TK) { freeFbo(T[k]); T[k] = null; } T.w = T.h = undefined; }
  function allocTargets(m) {
    // float path: the linear sum is made at layer resolution and mipmapped (prefiltered minification to the canvas);
    // RGBE path (no float render targets): canvas resolution, read back texel for texel
    let w = canvas.width, h = canvas.height;
    if (floatFB) { w = SMALL ? m.width >> 1 : m.width; h = SMALL ? m.height >> 1 : m.height; }
    if (T.w === w && T.h === h && T.H) return;
    freeTargets();
    T.w = w; T.h = h;
    T.H = fbo(w, h, floatFB);
    if (floatFB) {
      gl.bindTexture(gl.TEXTURE_2D, T.H.t); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.generateMipmap(gl.TEXTURE_2D);
      const w2 = Math.max(1, w >> 1), h2 = Math.max(1, h >> 1), w4 = Math.max(1, w >> 2), h4 = Math.max(1, h >> 2);
      T.D1 = fbo(w2, h2, true); T.A1 = fbo(w2, h2, true); T.G1 = fbo(w2, h2, true);
      T.D2 = fbo(w4, h4, true); T.A2 = fbo(w4, h4, true); T.G2 = fbo(w4, h4, true); T.G3 = fbo(w4, h4, true);
    }
  }
  function pass(prog, target, setup) {
    gl.useProgram(prog.p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.f : null);
    gl.viewport(0, 0, target ? target.w : canvas.width, target ? target.h : canvas.height);
    setup(prog.u);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function bindTex(unit, t, target) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target || gl.TEXTURE_2D, t); }

  /* ------------------------------------------------------------------ loading */
  const cache = new Map();          // path -> entry | Promise
  // failed downloads: retried after a back-off (2 s, 8 s, 30 s), then left until the user changes mode, preset or light
  const failed = new Map();         // path -> { t, n }
  const BACKOFF = [2000, 8000, 30000];
  const isFailed = (path) => { const f = failed.get(path); return !!f && (f.n > BACKOFF.length || now() - f.t < BACKOFF[f.n - 1]); };
  function clearFailures() { failed.clear(); if (errPill && errPill.dataset.path) { errPill.remove(); errPill = null; } }
  let gpuBytes = 0, loadingCount = 0, GEN = 0;      // GEN: WebGL context generation (bumped on context loss)
  const LIMIT = SMALL ? 110e6 : TIGHT ? 220e6 : 420e6;
  let RGBE_HALF = 0.0;                               // set from the manifest's encoding (bytes hold bin centres -> 0)
  function setLoading(d) { loadingCount = Math.max(0, loadingCount + d); updateReadout(); }
  const displayPaths = new Set();                    // developed (display-referred) day frames; everything else is RGBE
  const isDisplay = (path) => displayPaths.has(path);
  async function decodeImage(blob, display) {
    if (window.createImageBitmap) {
      try {
        const o = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
        if (display && SMALL) { o.resizeWidth = 960; o.resizeHeight = 540; o.resizeQuality = 'high'; }   // never resize RGBE here
        return await createImageBitmap(blob, o);
      } catch (e) { /* fall back to <img> */ }
    }
    const url = URL.createObjectURL(blob);
    try { const im = new Image(); im.src = url; await im.decode(); return im; } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
  }
  function getTex(path) {
    const c = cache.get(path);
    if (c && !(c instanceof Promise)) { c.used = performance.now(); return c; }
    return null;
  }
  class Stale extends Error {}
  function loadTex(path) {
    const c = cache.get(path);
    if (c) return c instanceof Promise ? c : Promise.resolve(c);
    setLoading(1);
    const display = isDisplay(path); const gen = GEN;
    const p = (async () => {
      const r = await fetch(path);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const img = await decodeImage(await r.blob(), display);
      if (gen !== GEN || gl.isContextLost()) { if (img.close) img.close(); throw new Stale('context lost'); }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      const w = img.width, h = img.height;
      // developed frames: sRGB texture, so sampling, mipmaps and the crossfade work on linear light
      const fmt = display ? gl.SRGB8_ALPHA8 : gl.RGBA8;
      let t = tex2D(w, h, fmt, gl.RGBA, gl.UNSIGNED_BYTE, display ? gl.LINEAR : gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, fmt, gl.RGBA, gl.UNSIGNED_BYTE, img);
      if (img.close) img.close();
      let ow = w, oh = h;
      if (display) { gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); }
      else if (SMALL && w > 1000) {                       // phones: halve RGBE layers on the GPU (RGBE-aware box filter)
        const d = fbo(w >> 1, h >> 1, false);
        bindTex(0, t);
        pass(P.shrink, d, (u) => { gl.uniform1i(u.uS, 0); gl.uniform1f(u.uHalf, RGBE_HALF); });
        gl.deleteTexture(t); gl.deleteFramebuffer(d.f); t = d.t; ow = d.w; oh = d.h;
      }
      const e = { tex: t, w: ow, h: oh, used: performance.now(), bytes: ow * oh * 4 * (display ? 1.34 : 1), path, display };
      gpuBytes += e.bytes; cache.set(path, e); evict();
      return e;
    })();
    cache.set(path, p);
    p.then(() => { if (failed.has(path)) { failed.delete(path); if (errPill && errPill.dataset.path === path) { errPill.remove(); errPill = null; } } },
      (err) => {
        if (cache.get(path) === p) cache.delete(path);
        if (err instanceof Stale) return;
        const f = failed.get(path) || { n: 0 }; f.n += 1; f.t = now(); failed.set(path, f);
        if (f.n <= BACKOFF.length) setTimeout(req, BACKOFF[f.n - 1] + 50);
        showError('Could not load ' + path.split('/').pop() + ' (' + err.message + ')' + (f.n <= BACKOFF.length ? '; retrying.' : '.'), path);
      })
      .finally(() => { if (gen === GEN) setLoading(-1); req(); });
    return p;
  }
  function want(path) { if (path && !isFailed(path)) loadTex(path).catch(() => {}); }
  function evict() {
    if (gpuBytes <= LIMIT) return;
    const keep = new Set(activePaths);
    if (man.night) man.night.layers.forEach((l) => { if (l.defOn) keep.add(l.file); });
    const list = [...cache.values()].filter((e) => !(e instanceof Promise) && !keep.has(e.path)).sort((a, b) => a.used - b.used);
    while (gpuBytes > LIMIT && list.length) { const e = list.shift(); gl.deleteTexture(e.tex); gpuBytes -= e.bytes; cache.delete(e.path); }
  }
  async function loadJSON(path) { const r = await fetch(path); if (!r.ok) throw new Error(path + ': HTTP ' + r.status); return r.json(); }
  const luts = {};
  async function loadLut(path) {
    if (luts[path]) return luts[path];
    const gen = GEN; const j = await loadJSON(path);
    if (gen !== GEN || gl.isContextLost()) throw new Error('context lost');
    const bin = atob(j.data_b64); const n = j.size; const f = new Float32Array(n * n * n * 3);
    for (let i = 0; i < f.length; i++) f[i] = (bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8)) / 65535;
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, n, n, n, 0, gl.RGB, gl.FLOAT, f);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
    // inverse of each channel's neutral (grey-axis) curve, for exposure changes on developed day frames
    const sh = j.shaper; const diag = [];
    for (let i = 0; i < n; i++) { const o = ((i * n + i) * n + i) * 3; diag.push([f[o], f[o + 1], f[o + 2]]); }
    const iv = new Float32Array(1024 * 4);
    for (let c = 0; c < 3; c++) {
      let k = 0;
      for (let q = 0; q < 1024; q++) {
        const dv = q / 1023;
        while (k < n - 2 && diag[k + 1][c] < dv) k++;
        const a = diag[k][c], b = diag[k + 1][c];
        const tt = Math.min(1, Math.max(0, b > a ? (dv - a) / (b - a) : 0));
        iv[q * 4 + c] = Math.log2(sh.mid) + sh.ev_min + (k + tt) / (n - 1) * (sh.ev_max - sh.ev_min);
      }
    }
    const it = tex2D(1024, 1, gl.RGBA16F, gl.RGBA, gl.FLOAT, gl.LINEAR, iv);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    return (luts[path] = { tex: t, inv: it, n, shaper: sh, look: j.look });
  }

  /* ------------------------------------------------------------------ manifest -> page model */
  const man = { night: null, day: null, stub: false };
  const LABEL = { moon_sky: 'Moon and sky', pool: 'Pool lamps', sub: 'Sub headlight', path: 'Path lights' };
  function adaptNight(n, stub) {
    const d = n.develop_final || {};
    const [W, H] = n.res || [1600, 900];
    const defs = n.defaults || {};
    const layers = [], aims = [];
    let spotLm = null, spotBeam = null;
    for (const r of n.layers) {
      const lm = (r.lights || []).reduce((s, l) => s + (l.lumens || 0), 0);
      if (r.kind === 'spot') {
        const a = r.aim || {};
        spotLm = spotLm || lm || null; spotBeam = spotBeam || ((r.lights || [])[0] || {}).beam_deg || null;
        aims.push({ name: r.name, file: r.file, cell: a.cell || [0, 0], target_px: (a.px || [W / 2, H / 2]).slice(), reachable: a.reachable !== false,
          underwater: !!a.underwater, target_object: a.target_object || '' });
        continue;
      }
      const df = defs[r.name] || {};
      const K = df.cct_K || ((r.lights || []).find((l) => l.cct_K) || {}).cct_K || 6500;
      const wgt = df.weight != null ? df.weight : 1;
      layers.push({ id: r.name, file: r.file, label: LABEL[r.name] || r.name.replace(/^uplight_(\d+)$/, 'Palm uplight $1').replace(/_/g, ' '),
        recolour: r.name !== 'moon_sky', lumens: lm || null, cct_K: K, defOn: wgt > 0, defEv: wgt > 0 ? Math.log2(wgt) : 0, kind: r.kind });
    }
    const ORDER = ['pool', 'sub', 'uplight', 'path', 'moon_sky'];
    layers.sort((a, b) => ORDER.indexOf(a.id.replace(/_\d+$/, '')) - ORDER.indexOf(b.id.replace(/_\d+$/, '')) || (a.id < b.id ? -1 : 1));
    aims.sort((a, b) => a.cell[1] - b.cell[1] || a.cell[0] - b.cell[0]);
    const look = d.look || 'AgX - Medium High Contrast';
    return { width: W, height: H, stub, layers,
      spot: aims.length ? { lumens: spotLm, beam_deg: spotBeam, aims, defK: (defs.spot && defs.spot.cct_K) || 4000,
        grid: [Math.max(...aims.map((a) => a.cell[0])) + 1, Math.max(...aims.map((a) => a.cell[1])) + 1] } : null,
      develop: { exposure: d.exposure != null ? d.exposure : 7.2, white_balance_K: d.white_balance_K || null, white_balance_gains: d.white_balance_gains || [1, 1, 1],
        nd_grad: d.nd_grad || null, vignette_corner_EV: d.vignette_corner_EV || 0, lens_glare: d.glare || d.lens_glare || null, grain: d.grain || null,
        look, lut: LUT_FOR_LOOK[look] || 'lut/agx_base.json' },
      validation: n.validation || null };
  }
  function adaptDay(dy, res, stub, auto) {
    const af = (auto && auto.frames) || {};
    const frames = (dy.frames || []).map((f, k) => {
      const tm = String(f.time_local || f.time || '').match(/(\d+):(\d+)/);
      const minutes = tm ? +tm[1] * 60 + +tm[2] : 360 + 25 * (f.i != null ? f.i : k);
      const idx = f.i != null ? f.i : k; const a = af[String(idx)];
      const E0 = dy.exposure_final != null ? dy.exposure_final : -3.5;
      const versions = a && a.versions && a.versions.length ? a.versions.map((v) => ({ file: v.file, dev: v.dev_exposure })) : [{ file: f.file, dev: E0 }];
      return { index: idx, time: hm(minutes), minutes, file: f.file, versions, offset: a ? a.offset_ev : null,
        elevation_deg: f.sun_elevation_deg != null ? f.sun_elevation_deg : (f.elevation_deg || 0),
        bearing_deg: f.sun_azimuth_compass_deg != null ? f.sun_azimuth_compass_deg : (f.bearing_deg || 0) };
    }).filter((f) => f.file).sort((a, b) => a.minutes - b.minutes);
    if (!frames.length) return null;
    let def = 0; frames.forEach((f, i) => { if (Math.abs(f.minutes - 860) < Math.abs(frames[def].minutes - 860)) def = i; });
    const look = dy.look || 'AgX - Base Contrast';
    const display = frames.every((f) => /\.(jpe?g|webp)$/i.test(f.file));
    if (display) frames.forEach((f) => f.versions.forEach((v) => displayPaths.add(v.file)));
    return { width: res[0], height: res[1], stub, frames, default_frame: def, tz: 'PDT', date: (dy.site && dy.site.date) || '2026-06-21', display,
      auto: !!(auto && frames.every((f) => f.offset != null)),
      develop: { exposure: dy.exposure_final != null ? dy.exposure_final : -3.5, look, lut: LUT_FOR_LOOK[look] || 'lut/agx_base.json',
        lens_glare: display ? null : { k: 0.02, sigmas_px_at_2560: [2, 8, 24], weights: [0.55, 0.3, 0.15] }, vignette_corner_EV: display ? 0 : -0.7 },
      method: dy.method || '' };
  }

  /* ------------------------------------------------------------------ state */
  const S = { mode: 'night', night: null, day: null, nightDefaults: null };
  let activePaths = [];
  const now = () => performance.now();
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const hm = (m) => { m = Math.round(m); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
  function colourOf(K) { return K === 6500 ? { kind: 'preset', id: 'white', rgb: [1, 1, 1], label: 'White (6500 K)' } : { kind: 'cct', K, rgb: blackbody(K), label: K + ' K' }; }
  function nightDefaults(m) {
    const groups = [];
    for (const l of m.layers) {
      const key = l.id.replace(/_\d+$/, '');
      let g = groups.find((x) => x.key === key);
      if (!g) {
        g = { key, label: key === 'uplight' ? 'Palm uplights' : l.label, recolour: l.recolour, on: false, ev: l.defEv,
          colour: l.recolour ? colourOf(l.cct_K) : { kind: 'fixed', rgb: [1, 1, 1] }, defK: l.cct_K, members: [], lumens: 0 };
        groups.push(g);
      }
      g.members.push({ id: l.id, label: l.label, file: l.file, on: l.defOn });
      g.lumens += l.lumens || 0;
      g.on = g.on || l.defOn;
    }
    for (const g of groups) if (g.members.length > 1 && !g.members.some((x) => x.on)) g.members.forEach((x) => { x.on = true; });
    const sp = m.spot ? { on: false, ev: 0, colour: colourOf(m.spot.defK), defK: m.spot.defK, mode: 'snap', two: false, which: 0,
      beams: [{ aim: nearestAims(m, 0.62 * m.width, 0.38 * m.height, 1)[0].i, from: -1, t0: 0, req: null },
        { aim: nearestAims(m, 0.3 * m.width, 0.3 * m.height, 1)[0].i, from: -1, t0: 0, req: null }] } : null;
    const d = m.develop;
    return { groups, spot: sp, ev: d.exposure, wbK: d.white_balance_K, wbGains: d.white_balance_gains, nd: !!d.nd_grad, glare: true, grain: !!d.grain };
  }
  function nearestAims(m, x, y, k) {
    return m.spot.aims.map((a, i) => ({ i, d: Math.hypot(a.target_px[0] - x, a.target_px[1] - y) })).sort((p, q) => p.d - q.d).slice(0, k);
  }
  function wbGains(st) {
    if (st.wbK) { const b = blackbody(st.wbK); return [b[1] / b[0], 1, b[1] / b[2]]; }
    return st.wbGains || [1, 1, 1];
  }

  /* ------------------------------------------------------------------ draw */
  let raf = 0, animating = false, shownOnce = false;
  function req() { if (!raf && gl && !gl.isContextLost()) raf = requestAnimationFrame(frame); }
  const FADE = () => (RM.matches ? 0 : 220);
  function frame() {
    raf = 0; animating = false;
    try { draw(); } catch (e) { showError('Rendering failed: ' + e.message); console.error(e); return; }
    if (S.mode === 'day') updateReadout();
    if (animating) req();
  }
  function draw() {
    if (!P.final || gl.isContextLost()) return;
    const mode = S.mode; const m = man[mode]; if (!m) return;
    const lt = luts[m.develop.lut]; if (!lt) return;
    const list = mode === 'night' ? nightList() : dayList();
    if (!list) return;                                // defaults still loading: the poster stays up
    activePaths = list.map((x) => x.e.path);
    if (mode === 'day' && m.display) {
      if (T.H) freeTargets();                         // developed frames go straight to the canvas
      const A = list[0], B = list[1] || list[0];
      pass(P.dayD, null, (u) => {
        bindTex(0, A.e.tex); gl.uniform1i(u.uA, 0); bindTex(1, B.e.tex); gl.uniform1i(u.uB, 1);
        bindTex(2, lt.inv); gl.uniform1i(u.uInv, 2); bindTex(3, lt.tex, gl.TEXTURE_3D); gl.uniform1i(u.uLut, 3);
        gl.uniform1f(u.uT, list[1] ? list[1].t : 0);
        gl.uniform2f(u.uPush, A.push || 0, B.push || 0);
        gl.uniform3f(u.uShaper, lt.shaper.mid, lt.shaper.ev_min, lt.shaper.ev_max); gl.uniform1f(u.uN, lt.n);
      });
      markShown(); return;
    }
    const EV = effectiveEV();                         // computed before any pass (no GL work inside pass setup)
    allocTargets(m);
    const st = mode === 'night' ? S.night : S.day;
    const d = m.develop;
    pass(P.combine, T.H, (u) => {
      const w = new Float32Array(SLOTS * 3);
      for (let i = 0; i < SLOTS; i++) {
        const it = list[i];
        bindTex(i, it ? it.e.tex : black); gl.uniform1i(u['uL' + i], i);
        if (it) { w[3 * i] = it.w[0]; w[3 * i + 1] = it.w[1]; w[3 * i + 2] = it.w[2]; }
      }
      gl.uniform3fv(u.uW, w);
      gl.uniform3fv(u.uGain, mode === 'night' ? wbGains(st) : [1, 1, 1]);
      const nd = d.nd_grad && st.nd ? d.nd_grad : null;
      gl.uniform3f(u.uND, nd ? nd.stops : 0, nd ? nd.centre : 0, nd ? nd.width : 1);
      gl.uniform1i(u.uRgbeOut, floatFB ? 0 : 1);
      gl.uniform1f(u.uHalf, RGBE_HALF);
    });
    if (floatFB) { gl.bindTexture(gl.TEXTURE_2D, T.H.t); gl.generateMipmap(gl.TEXTURE_2D); }
    const gp = d.lens_glare; const glareOn = !!(floatFB && gp && st.glare && gp.k > 0);
    if (glareOn) {
      const sc = T.w / 2560; const sg = gp.sigmas_px_at_2560.map((s) => s * sc);
      pass(P.down, T.D1, (u) => { bindTex(0, T.H.t); gl.uniform1i(u.uS, 0); });
      blur(T.D1, T.A1, T.G1, sg[0] / 2);
      pass(P.down, T.D2, (u) => { bindTex(0, T.D1.t); gl.uniform1i(u.uS, 0); });
      blur(T.D2, T.A2, T.G2, sg[1] / 4);
      blur(T.D2, T.A2, T.G3, sg[2] / 4);
    }
    pass(P.final, null, (u) => {
      bindTex(0, T.H.t); gl.uniform1i(u.uHdr, 0);
      bindTex(1, glareOn ? T.G1.t : black); gl.uniform1i(u.uG1, 1);
      bindTex(2, glareOn ? T.G2.t : black); gl.uniform1i(u.uG2, 2);
      bindTex(3, glareOn ? T.G3.t : black); gl.uniform1i(u.uG3, 3);
      bindTex(4, lt.tex, gl.TEXTURE_3D); gl.uniform1i(u.uLut, 4);
      gl.uniform1i(u.uRgbeIn, floatFB ? 0 : 1);
      const ws = gp ? gp.weights.reduce((a, b) => a + b, 0) : 1;
      gl.uniform1f(u.uK, glareOn ? gp.k : 0);
      gl.uniform3f(u.uGW, gp ? gp.weights[0] / ws : 0, gp ? gp.weights[1] / ws : 0, gp ? gp.weights[2] / ws : 0);
      gl.uniform1f(u.uExp, Math.pow(2, EV));
      gl.uniform1f(u.uVig, st.glare ? (d.vignette_corner_EV || 0) : 0);
      gl.uniform3f(u.uShaper, lt.shaper.mid, lt.shaper.ev_min, lt.shaper.ev_max);
      gl.uniform1f(u.uN, lt.n);
      const g = d.grain;
      if (g && st.grain) gl.uniform4f(u.uGrain, Math.min(1, canvas.width / 2560) * 1.4, (0.18 / g.snr_mid) ** 2 / 0.18, g.read, (g.seed || 0) * 13.1);
      else gl.uniform4f(u.uGrain, 0, 0, 0, 0);
    });
    markShown();
  }
  function markShown() {
    if (!shownOnce) { shownOnce = true; canvas.classList.add('live'); }
    canvas.dataset.frame = String((+canvas.dataset.frame || 0) + 1);
  }
  function blur(src, tmp, dst, sigma) {
    const s = Math.max(0.35, sigma); const r = Math.min(48, Math.ceil(3 * s));
    pass(P.blur, tmp, (u) => { bindTex(0, src.t); gl.uniform1i(u.uS, 0); gl.uniform2f(u.uDir, 1 / src.w, 0); gl.uniform1f(u.uSig, s); gl.uniform1i(u.uR, r); });
    pass(P.blur, dst, (u) => { bindTex(0, tmp.t); gl.uniform1i(u.uS, 0); gl.uniform2f(u.uDir, 0, 1 / tmp.h); gl.uniform1f(u.uSig, s); gl.uniform1i(u.uR, r); });
  }
  function nightList() {
    const st = S.night; const out = [];
    let missing = false;
    for (const g of st.groups) {
      if (!g.on) continue;
      const k = Math.pow(2, g.ev);
      for (const mem of g.members) {
        if (!mem.on) continue;
        const e = getTex(mem.file);
        if (!e) { want(mem.file); if (!failed.has(mem.file)) missing = true; continue; }
        out.push({ e, w: g.colour.rgb.map((c) => c * k) });
      }
    }
    if (!shownOnce && missing) return null;
    const sp = st.spot;
    if (sp && sp.on) {
      const k = Math.pow(2, sp.ev);
      for (const b of (sp.two ? sp.beams : [sp.beams[0]])) for (const it of beamWeights(b)) out.push({ e: it.e, w: sp.colour.rgb.map((c) => c * k * it.w) });
    }
    return out.slice(0, SLOTS);
  }
  function beamWeights(b) {
    const m = man.night, sp = S.night.spot; const res = [];
    if (sp.mode === 'blend' && b.req) {
      let tot = 0;
      for (const n of nearestAims(m, b.req[0], b.req[1], 3)) {
        const e = getTex(m.spot.aims[n.i].file);
        if (!e) { want(m.spot.aims[n.i].file); continue; }
        const w = 1 / (n.d * n.d + 25); res.push({ e, i: n.i, w }); tot += w;
      }
      if (res.length) { res.forEach((r) => { r.w /= tot; }); return res; }
    }
    const cur = getTex(m.spot.aims[b.aim].file);
    if (!cur) want(m.spot.aims[b.aim].file);
    const t = FADE() ? Math.min(1, (now() - b.t0) / FADE()) : 1;
    const prev = b.from >= 0 ? getTex(m.spot.aims[b.from].file) : null;
    if (cur && prev && t < 1 && b.from !== b.aim) { animating = true; res.push({ e: prev, i: b.from, w: 1 - t }, { e: cur, i: b.aim, w: t }); }
    else if (cur) { res.push({ e: cur, i: b.aim, w: 1 }); if (t >= 1) b.from = b.aim; }
    else if (prev) { res.push({ e: prev, i: b.from, w: 1 }); b.t0 = now(); if (failed.has(m.spot.aims[b.aim].file)) { b.aim = b.from; setTimeout(() => { updateReadout(); drawOverlay(); }, 0); } }
    return res;
  }

  /* day */
  // Each sun position has one or two developed versions: the day final's fixed film exposure (-3.5 EV), and for dawn
  // and dusk a second one developed at its own metered exposure (viewer/tools/develop_day_auto.py).  The page shows the
  // version nearest the exposure asked for and re-maps only the remainder through the inverse tone curve, limited to
  // PUSH so 8-bit WebP frames are never stretched far enough to show compression blocks.
  const PUSH = [-4, 2];
  function frameIndexAt(min) {
    const f = man.day.frames; let best = 0;
    for (let i = 0; i < f.length; i++) if (Math.abs(f[i].minutes - min) < Math.abs(f[best].minutes - min)) best = i;
    return best;
  }
  const hasAuto = () => !!(man.day && man.day.auto);
  function dayWantEV(i) { const st = S.day, fr = man.day.frames[i]; return st.ev + (st.auto && hasAuto() && fr.offset != null ? fr.offset : 0); }
  function bestVersion(i) {
    const fr = man.day.frames[i], ev = dayWantEV(i);
    return fr.versions.reduce((p, q) => (Math.abs(q.dev - ev) < Math.abs(p.dev - ev) ? q : p));
  }
  const clampPush = (x) => Math.max(PUSH[0], Math.min(PUSH[1], x));
  function dayFrameTex(i) {                              // the best loaded version of frame i, and its exposure change
    const fr = man.day.frames[i], ev = dayWantEV(i), best = bestVersion(i);
    let v = best, e = getTex(best.file);
    if (!e) { want(best.file); for (const x of fr.versions) { const ex = getTex(x.file); if (ex) { e = ex; v = x; break; } } }
    return e ? { e, push: m_display() ? clampPush(ev - v.dev) : 0, ev: v.dev + clampPush(ev - v.dev), i } : null;
  }
  const m_display = () => !!(man.day && man.day.display);
  const frameFailed = (i) => { const fr = man.day.frames[i]; return isFailed(bestVersion(i).file) && !fr.versions.some((x) => getTex(x.file)); };
  let lastDayList = null, lastShownIdx = null;      // what the canvas is showing now
  function dayList() {
    const m = man.day, st = S.day, f = m.frames;
    let a, b, t = 0;
    if (st.drag) {                                       // between frames: a crossfade of two renders (labelled)
      let i = 0; while (i < f.length - 2 && f[i + 1].minutes <= st.minutes) i++;
      a = i; b = Math.min(i + 1, f.length - 1);
      t = b === a ? 0 : Math.min(1, Math.max(0, (st.minutes - f[a].minutes) / (f[b].minutes - f[a].minutes)));
      st.blend = t > 0.01 && t < 0.99 ? [a, b, t] : null;
    } else {
      a = st.shown; b = st.target; st.blend = null;
    }
    preloadDay(b);
    let A = dayFrameTex(a), B = a === b ? A : dayFrameTex(b);
    if (!st.drag && a !== b) {
      if (B) {                                           // the fade starts when the new frame has arrived
        if (st.t0 == null) st.t0 = now();
        t = FADE() ? Math.min(1, (now() - st.t0) / (FADE() * 1.4)) : 1;
        if (t >= 1 || !A) { st.shown = b; a = b; A = B; t = 0; } else animating = true;
      } else if (frameFailed(b)) {                       // the new frame could not be loaded: controls follow the image
        st.target = a; b = a; B = A; st.t0 = null; setTimeout(syncDay, 0);
      }
    }
    if (!A && !B) return shownOnce ? lastDayList : null;
    let out;
    if (A && B && t > 0 && a !== b) out = [{ e: A.e, push: A.push, ev: A.ev, w: [1 - t, 1 - t, 1 - t] }, { e: B.e, push: B.push, ev: B.ev, w: [t, t, t], t }];
    else { const X = A || B; out = [{ e: X.e, push: X.push, ev: X.ev, w: [1, 1, 1] }]; }
    lastDayList = out; lastShownIdx = out.length > 1 && t >= 0.5 ? b : (A ? a : b);
    return out;
  }
  function preloadDay(i) {
    const f = man.day.frames;
    for (const j of [i, i - 1, i + 1, i - 2, i + 2]) {
      if (j < 0 || j >= f.length) continue;
      const v = bestVersion(j).file;
      if (!cache.has(v) && !isFailed(v)) { want(v); break; }
    }
  }
  function effectiveEV() {                               // the film exposure actually shown (no GPU work)
    if (S.mode === 'night') return S.night.ev;
    const i = S.day.drag ? frameIndexAt(S.day.minutes) : S.day.target;
    const ev = dayWantEV(i); if (!m_display()) return ev;
    const v = bestVersion(i); return v.dev + clampPush(ev - v.dev);
  }

  /* ------------------------------------------------------------------ UI helpers */
  function el(tag, attrs, kids) {
    const e = document.createElement(tag);
    for (const k in attrs || {}) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), attrs[k]); else e.setAttribute(k, attrs[k]);
    }
    for (const c of kids || []) if (c) e.appendChild(c);
    return e;
  }
  function slider(id, label, min, max, step, val, fmt, oninput) {
    const inp = el('input', { id, type: 'range', min, max, step, value: val });
    const out = el('output', { for: id, text: fmt(+val) });
    inp.addEventListener('input', () => { out.textContent = fmt(+inp.value); oninput(+inp.value); markCustom(); req(); });
    const row = el('div', { class: 'sl' }, [el('label', { for: id, text: label }), inp, out]);
    row.set = (v) => { inp.value = v; out.textContent = fmt(+v); };
    return row;
  }
  function sw(id, checked, onchange, label) {
    const inp = el('input', { id, type: 'checkbox' }); inp.checked = checked;
    if (label) inp.setAttribute('aria-label', label);
    inp.addEventListener('change', () => { clearFailures(); onchange(inp.checked); markCustom(); req(); });
    const l = el('label', { class: 'sw' }, [inp, el('i')]); l.set = (v) => { inp.checked = v; }; return l;
  }
  const fmtMul = (v) => { const x = Math.pow(2, v); return '\u00d7' + (x >= 10 ? x.toFixed(0) : x.toFixed(2)); };
  const fmtEV = (v) => (v > 0.04 ? '+' : v < -0.04 ? '\u2212' : '') + Math.abs(v).toFixed(1) + ' EV';
  function colourRow(id, obj, defK, onchange) {
    const chips = el('div', { class: 'chips', role: 'group', 'aria-label': 'Colour' });
    const opts = [{ id: 'default', label: 'Default (' + defK + ' K)', rgb: () => (defK === 6500 ? [1, 1, 1] : blackbody(defK)) }, ...PRESET_COLOURS.filter((p) => !(p.id === 'white' && defK === 6500))];
    const btns = opts.map((o) => {
      const b = el('button', { type: 'button', class: 'chip', title: o.label, 'aria-label': o.label, 'aria-pressed': 'false' });
      b.style.background = linToHex(o.rgb());
      b.addEventListener('click', () => { obj.colour = { kind: 'preset', id: o.id, rgb: o.rgb(), label: o.label }; sync(); onchange(); markCustom(); req(); });
      b._id = o.id; chips.appendChild(b); return b;
    });
    const pick = el('input', { type: 'color', class: 'picker', id, 'aria-label': 'Custom colour', title: 'Custom colour', value: '#ffffff' });
    pick.addEventListener('input', () => { obj.colour = { kind: 'pick', id: 'pick', rgb: hexToLin(pick.value), label: pick.value }; sync(); onchange(); markCustom(); req(); });
    chips.appendChild(pick);
    const sync = () => {
      const c = obj.colour; const cid = (c.kind === 'cct' && c.K === defK) || (defK === 6500 && c.id === 'white') ? 'default' : c.id;
      btns.forEach((b) => b.setAttribute('aria-pressed', String(b._id === cid)));
      if (c.kind === 'pick' && /^#[0-9a-f]{6}$/i.test(c.label)) pick.value = c.label;
    };
    chips.sync = sync; sync();
    return chips;
  }

  /* ------------------------------------------------------------------ night UI */
  const ui = { cards: [] };
  function buildNight() {
    const st = S.night; const host = $('cards'); host.textContent = ''; ui.cards = [];
    for (const g of st.groups) {
      const sid = 'g-' + g.key;
      const swatch = el('span', { class: 'swatch' });
      const card = el('div', { class: 'card' });
      const toggle = sw(sid + '-on', g.on, (v) => { g.on = v; if (v) g.members.forEach((x) => x.on && want(x.file)); syncCard(); }, g.label + ' on or off');
      const sub = [g.lumens ? Math.round(g.lumens) + ' lm' : '', g.members.length > 1 ? g.members.length + ' lights' : '', g.recolour ? 'rendered white' : 'as rendered'].filter(Boolean).join(' \u00b7 ');
      card.appendChild(el('header', {}, [swatch, el('h3', { text: g.label }, [el('span', { text: sub })]), toggle]));
      const body = el('div', { class: 'body' });
      const sl = slider(sid + '-int', 'Intensity', -6, 3, 0.05, g.ev, fmtMul, (v) => { g.ev = v; });
      body.appendChild(sl);
      let col = null;
      if (g.recolour) { col = colourRow(sid + '-col', g, g.defK, () => syncCard()); body.appendChild(col); }
      else body.appendChild(el('p', { class: 'note', text: 'The moon lamp and the sky photograph are one layer, used as shot: it scales but does not recolour.' }));
      const memBtns = [];
      if (g.members.length > 1) {
        const row = el('div', { class: 'row', role: 'group', 'aria-label': 'Individual lights' });
        g.members.forEach((mem) => {
          const b = el('button', { type: 'button', class: 'btn', 'aria-pressed': String(mem.on), text: mem.label.replace(/^Palm uplight /, 'Palm ') });
          b.addEventListener('click', () => { clearFailures(); mem.on = !mem.on; if (mem.on) { want(mem.file); g.on = true; } syncCard(); markCustom(); req(); });
          memBtns.push(b); row.appendChild(b);
        });
        body.appendChild(row);
      }
      card.appendChild(body); host.appendChild(card);
      const syncCard = () => {
        card.classList.toggle('off', !g.on); swatch.style.background = linToHex(g.colour.rgb);
        toggle.set(g.on); sl.set(g.ev); if (col) col.sync(); memBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(g.members[i].on)));
      };
      syncCard(); ui.cards.push(syncCard);
    }
    if (st.spot) buildSpotCard(host);
    buildCameraCard(host);
  }
  function buildSpotCard(host) {
    const m = man.night, sp = S.night.spot;
    const card = el('div', { class: 'card' }); const swatch = el('span', { class: 'swatch' });
    const toggle = sw('spot-on', sp.on, (v) => { sp.on = v; if (v) primeAims(); syncCard(); drawOverlay(); }, 'Spotlight on or off');
    const sub = [m.spot.lumens ? Math.round(m.spot.lumens) + ' lm' : '', m.spot.beam_deg ? Math.round(m.spot.beam_deg) + '\u00b0 beam' : '', m.spot.aims.length + ' pre-rendered aims'].filter(Boolean).join(' \u00b7 ');
    card.appendChild(el('header', {}, [swatch, el('h3', { text: 'Spotlight' }, [el('span', { text: sub })]), toggle]));
    const body = el('div', { class: 'body' });
    body.appendChild(el('p', { class: 'note', text: (COARSE ? 'Tap or drag' : 'Click or drag') + ' on the image to aim it from its pole behind the camera (a narrow 20 deg beam with a fairly hard edge, as rendered). Arrow keys on the image step between aims.' }));
    const sl = slider('spot-int', 'Intensity', -6, 3, 0.05, sp.ev, fmtMul, (v) => { sp.ev = v; });
    body.appendChild(sl);
    const col = colourRow('spot-col', sp, sp.defK, () => syncCard()); body.appendChild(col);
    const modeSeg = el('div', { class: 'seg small', role: 'group', 'aria-label': 'Aim mode' });
    const bSnap = el('button', { type: 'button', text: 'Snap to aim' }), bBlend = el('button', { type: 'button', text: 'Blend aims' });
    bSnap.addEventListener('click', () => { sp.mode = 'snap'; syncCard(); updateReadout(); req(); });
    bBlend.addEventListener('click', () => { sp.mode = 'blend'; syncCard(); updateReadout(); req(); });
    modeSeg.append(bSnap, bBlend); modeSeg.style.justifySelf = 'start';
    body.appendChild(modeSeg);
    const two = sw('spot-two', sp.two, (v) => { sp.two = v; if (v) { sp.on = true; primeAims(); } if (!v) sp.which = 0; syncCard(); drawOverlay(); }, 'Second spotlight');
    body.appendChild(el('div', { class: 'row opt' }, [two, el('label', { for: 'spot-two', class: 'note', text: 'Second spotlight on the same pole (the beams add exactly)' })]));
    const whichSeg = el('div', { class: 'seg small', role: 'group', 'aria-label': 'Which spotlight to aim' });
    const bA = el('button', { type: 'button', text: 'Aim A' }), bB = el('button', { type: 'button', text: 'Aim B' });
    bA.addEventListener('click', () => { sp.which = 0; syncCard(); drawOverlay(); updateReadout(); });
    bB.addEventListener('click', () => { sp.which = 1; syncCard(); drawOverlay(); updateReadout(); });
    whichSeg.append(bA, bB); whichSeg.style.justifySelf = 'start';
    body.appendChild(whichSeg);
    card.appendChild(body); host.appendChild(card);
    const syncCard = () => {
      card.classList.toggle('off', !sp.on); swatch.style.background = linToHex(sp.colour.rgb);
      toggle.set(sp.on); sl.set(sp.ev); col.sync(); two.set(sp.two);
      bSnap.setAttribute('aria-pressed', String(sp.mode === 'snap')); bBlend.setAttribute('aria-pressed', String(sp.mode === 'blend'));
      whichSeg.hidden = !sp.two; bA.setAttribute('aria-pressed', String(sp.which === 0)); bB.setAttribute('aria-pressed', String(sp.which === 1));
    };
    syncCard(); ui.cards.push(syncCard);
  }
  function buildCameraCard(host) {
    const st = S.night, d = man.night.develop;
    const card = el('div', { class: 'card' });
    card.appendChild(el('header', {}, [el('h3', { text: 'Camera' }, [el('span', { text: 'Applied to the linear sum, then Blender AgX (' + d.look.replace('AgX - ', '') + ')' })])]));
    const body = el('div', { class: 'body' });
    const ev = slider('n-ev', 'Exposure', 1, 13, 0.1, st.ev, fmtEV, (v) => { st.ev = v; updateReadout(); });
    const wb = slider('n-wb', 'White bal.', 2500, 9000, 50, st.wbK || 5500, (v) => v + ' K', (v) => { st.wbK = v; updateReadout(); });
    const nd = sw('n-nd', st.nd, (v) => { st.nd = v; });
    const gl_ = sw('n-glare', st.glare, (v) => { st.glare = v; });
    const gr = sw('n-grain', st.grain, (v) => { st.grain = v; });
    const ndTxt = d.nd_grad ? 'Graduated ND filter, ' + d.nd_grad.stops + ' stops over the underwater half (as the final)' : 'Graduated ND filter';
    body.append(ev, wb,
      el('div', { class: 'row opt' }, [nd, el('label', { for: 'n-nd', class: 'note', text: ndTxt })]),
      el('div', { class: 'row opt' }, [gl_, el('label', { for: 'n-glare', class: 'note', text: 'Lens glare and vignetting' })]),
      el('div', { class: 'row opt' }, [gr, el('label', { for: 'n-grain', class: 'note', text: 'Sensor grain' })]));
    card.appendChild(body); host.appendChild(card);
    ui.cards.push(() => { ev.set(st.ev); wb.set(st.wbK || 5500); nd.set(st.nd); gl_.set(st.glare); gr.set(st.grain); });
  }
  function syncAll() { ui.cards.forEach((f) => f()); syncDay(); updateReadout(); drawOverlay(); req(); }
  function primeAims() { const sp = S.night.spot; (sp.two ? sp.beams : [sp.beams[0]]).forEach((b) => want(man.night.spot.aims[b.aim].file)); }

  /* presets */
  const presetBy = { night: 'final', day: 'final' };
  function markCustom() { if (presetBy[S.mode] !== null) { presetBy[S.mode] = null; $('presets').querySelectorAll('[data-p]').forEach((b) => b.setAttribute('aria-pressed', 'false')); } }
  function presetNight(name) {
    const st = clone(S.nightDefaults);
    const G = (k) => st.groups.find((g) => g.key === k);
    const set = (k, on, ev, rgb, id) => { const g = G(k); if (!g) return; g.on = on; if (ev != null) g.ev = ev; if (rgb) g.colour = { kind: 'preset', id, rgb, label: id }; if (on) g.members.forEach((x) => { x.on = true; }); };
    if (name === 'party') {
      set('pool', true, 0.3, hexToLin('#ff2bd0'), 'magenta'); set('sub', true, 0.5, hexToLin('#22e0d8'), 'aqua');
      set('uplight', true, 0.6, hexToLin('#3a6bff'), 'blue'); set('path', true, 0.5, blackbody(3000), 'warm');
      if (st.spot) { st.spot.on = true; st.spot.two = true; st.spot.colour = { kind: 'preset', id: 'warm', rgb: blackbody(3000), label: 'warm' }; st.spot.ev = 0; }
    } else if (name === 'moonlit') {
      st.groups.forEach((g) => { g.on = g.key === 'moon_sky' || g.key === 'path'; }); set('path', true, -1.5);
      st.ev = S.nightDefaults.ev + 3.0; st.nd = false; if (st.spot) st.spot.on = false;
    } else if (name === 'pool') {
      st.groups.forEach((g) => { g.on = g.key === 'pool'; }); if (st.spot) st.spot.on = false;
    }
    return st;
  }
  function presetList() {
    return S.mode === 'night'
      ? [['final', 'Final settings'], ['party', 'Party'], ['moonlit', 'Moonlit'], ['pool', 'Pool only']]
      : [['final', 'Final still (14:20)'], ['morning', 'Morning'], ['noon', 'Solar noon'], ['evening', 'Low sun']];
  }
  function buildPresets() {
    const host = $('presets'); host.textContent = '';
    host.appendChild(el('span', { class: 'lbl', text: 'Presets' }));
    for (const [id, label] of presetList()) {
      const b = el('button', { type: 'button', class: 'btn', text: label, 'aria-pressed': String(presetBy[S.mode] === id), 'data-p': id });
      b.addEventListener('click', () => applyPreset(id)); host.appendChild(b);
    }
    const r = el('button', { type: 'button', class: 'btn', text: 'Reset' }); r.addEventListener('click', () => applyPreset('final'));
    host.appendChild(r);
  }
  function applyPreset(id) {
    presetBy[S.mode] = id;
    clearFailures();
    if (S.mode === 'night') {
      if (!S.nightDefaults) return;
      const keep = S.night.spot ? S.night.spot.beams : null;
      S.night = id === 'final' ? clone(S.nightDefaults) : presetNight(id);
      if (S.night.spot && keep && id !== 'final' && id !== 'party') S.night.spot.beams = keep;
      if (id === 'party' && S.night.spot) { const m = man.night; aimTo(0, [0.6 * m.width, 0.42 * m.height], true); aimTo(1, [0.25 * m.width, 0.32 * m.height], true); }
      prefetchNight(); buildNight();
    } else {
      if (!man.day) return;
      const pick = { final: man.day.default_frame, morning: frameIndexAt(8 * 60 + 30), noon: frameIndexAt(12 * 60 + 50), evening: frameIndexAt(19 * 60) }[id];
      S.day.ev = man.day.develop.exposure; S.day.glare = true; S.day.auto = id !== 'final' && hasAuto();
      $('auto-ev').checked = S.day.auto; $('glare-day').checked = true;
      S.day.drag = false; goFrame(pick != null ? pick : man.day.default_frame);
    }
    buildPresets(); syncAll();
  }
  function prefetchNight() {
    const st = S.night; if (!st) return;
    for (const g of st.groups) if (g.on) g.members.forEach((x) => x.on && want(x.file));
    if (st.spot && st.spot.on) primeAims();
  }

  /* ------------------------------------------------------------------ spotlight aiming */
  function aimTo(which, px, quiet) {
    const m = man.night, sp = S.night.spot; if (!sp) return;
    const b = sp.beams[which]; b.req = px;
    const n = nearestAims(m, px[0], px[1], 1)[0].i;
    if (n !== b.aim) {
      if (getTex(m.spot.aims[b.aim].file)) b.from = b.aim;
      else if (!(b.from >= 0 && getTex(m.spot.aims[b.from].file))) b.from = -1;
      b.aim = n; b.t0 = now();
    }
    want(m.spot.aims[n].file);
    if (sp.mode === 'blend') nearestAims(m, px[0], px[1], 3).forEach((a) => want(m.spot.aims[a.i].file));
    const tp = m.spot.aims[n].target_px;
    nearestAims(m, tp[0], tp[1], 5).forEach((a) => { const f = m.spot.aims[a.i].file; if (!cache.has(f)) setTimeout(() => want(f), 150); });
    if (!quiet) { markCustom(); updateReadout(); drawOverlay(); req(); }
  }
  const stage = $('stage');
  // One pointer owns a drag (a second finger is ignored).  Touch: a tap aims the spotlight, a horizontal drag moves
  // it, and a vertical swipe scrolls the page (touch-action: pan-y; the browser then cancels the pointer).
  let dragging = false, dragId = null, dragX0 = 0, dragY0 = 0, dragM0 = 0, pendingTouch = false;
  function eventPx(ev) {
    const r = stage.getBoundingClientRect(); const m = man[S.mode];
    return [Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)) * m.width, Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)) * m.height];
  }
  function startAim(ev) {
    const sp = S.night.spot;
    if (!sp.on) { sp.on = true; primeAims(); ui.cards.forEach((f) => f()); }
    dragging = true; try { stage.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic event */ }
    aimTo(sp.which, eventPx(ev));
  }
  stage.addEventListener('pointerdown', (ev) => {
    if (!gl || !man[S.mode] || ev.button > 0 || dragId !== null) return;
    if (S.mode === 'night' && S.night && S.night.spot) {
      dragId = ev.pointerId; dragX0 = ev.clientX; dragY0 = ev.clientY;
      if (ev.pointerType === 'touch') { pendingTouch = true; return; }
      startAim(ev); ev.preventDefault();
    } else if (S.mode === 'day' && S.day && ev.pointerType === 'mouse') {
      dragId = ev.pointerId; dragging = true; try { stage.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic event */ }
      dragX0 = ev.clientX; dragM0 = S.day.minutes; S.day.drag = true; markCustom();
    }
  });
  stage.addEventListener('pointermove', (ev) => {
    if (ev.pointerId !== dragId) return;
    if (pendingTouch) {                                   // horizontal movement first: aim by dragging
      const dx = Math.abs(ev.clientX - dragX0), dy = Math.abs(ev.clientY - dragY0);
      if (dx > 10 && dx > dy) { pendingTouch = false; startAim(ev); } else if (dy > 10) { pendingTouch = false; dragId = null; }
      return;
    }
    if (!dragging) return;
    if (S.mode === 'night') aimTo(S.night.spot.which, eventPx(ev));
    else { const f = man.day.frames; const lo = f[0].minutes, hi = f[f.length - 1].minutes; S.day.minutes = Math.min(hi, Math.max(lo, dragM0 + (ev.clientX - dragX0) / stage.clientWidth * (hi - lo))); syncDay(); req(); }
  });
  function endDrag(ev) {
    if (ev && ev.pointerId !== dragId) return;
    if (pendingTouch && ev && ev.type === 'pointerup' && S.mode === 'night' && S.night && S.night.spot) { pendingTouch = false; dragId = null; startAim(ev); dragging = false; drawOverlay(); return; }
    pendingTouch = false; dragId = null;
    if (!dragging) return; dragging = false;
    if (S.mode === 'day') settleDay(); else drawOverlay();
  }
  stage.addEventListener('pointerup', endDrag); stage.addEventListener('pointercancel', endDrag); stage.addEventListener('lostpointercapture', endDrag);
  stage.addEventListener('keydown', (ev) => {
    const k = ev.key; if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(k) || !man[S.mode]) return;
    ev.preventDefault();
    if (S.mode === 'day') { stepFrame(k === 'ArrowLeft' || k === 'ArrowDown' ? -1 : 1); return; }
    const m = man.night, sp = S.night.spot; if (!sp) return;
    if (!sp.on) { sp.on = true; ui.cards.forEach((f) => f()); }
    const a = m.spot.aims[sp.beams[sp.which].aim];
    const c = [a.cell[0] + (k === 'ArrowRight' ? 1 : k === 'ArrowLeft' ? -1 : 0), a.cell[1] + (k === 'ArrowDown' ? 1 : k === 'ArrowUp' ? -1 : 0)];
    const nb = m.spot.aims.find((x) => x.cell[0] === c[0] && x.cell[1] === c[1]);
    if (nb) aimTo(sp.which, nb.target_px.slice());
  });

  /* overlay: pre-rendered aim points while aiming, and the beam markers */
  const ovl = $('ovl');
  function drawOverlay() {
    const m = man[S.mode]; if (!m) return;
    ovl.setAttribute('viewBox', `0 0 ${m.width} ${m.height}`);
    let s = '';
    const sp = S.mode === 'night' && S.night ? S.night.spot : null;
    if (sp && sp.on) {
      const r = Math.max(3, m.width / 420);
      if (dragging) for (const a of m.spot.aims) s += `<circle cx="${a.target_px[0]}" cy="${a.target_px[1]}" r="${r}" fill="#fff" fill-opacity="${a.reachable ? 0.6 : 0.15}" stroke="#000" stroke-opacity="0.35" stroke-width="1"/>`;
      (sp.two ? [0, 1] : [0]).forEach((w) => {
        const b = sp.beams[w]; const a = m.spot.aims[b.aim]; const R = m.width / 64;
        const op = w === sp.which ? 0.92 : 0.5;
        const blend = sp.mode === 'blend' && b.req;
        const x = blend ? b.req[0] : a.target_px[0], y = blend ? b.req[1] : a.target_px[1];
        const dash = a.reachable || blend ? '' : ` stroke-dasharray="${R * 0.35} ${R * 0.3}"`;   // blocked aim: dashed marker
        if (blend) {                                       // the aims actually mixed, as dots sized by their weight
          let tot = 0; const ns = nearestAims(m, x, y, 3).map((n) => { const wt = 1 / (n.d * n.d + 25); tot += wt; return [n, wt]; });
          for (const [n, wt] of ns) { const q = m.spot.aims[n.i].target_px; s += `<circle cx="${q[0]}" cy="${q[1]}" r="${r * (1.2 + 3 * wt / tot)}" fill="#fff" fill-opacity="${(0.25 + 0.7 * wt / tot) * op}" stroke="#000" stroke-opacity="0.35" stroke-width="1"/>`; }
        }
        s += `<g fill="none" stroke-width="${m.width / 700}"${dash}><circle cx="${x + 1.5}" cy="${y + 1.5}" r="${R}" stroke="#000" stroke-opacity="${op * 0.35}"/><g stroke="#fff" stroke-opacity="${op}"><circle cx="${x}" cy="${y}" r="${R}"/>`
          + `<path d="M${x - R * 1.6} ${y}h${R * 0.9}M${x + R * 0.7} ${y}h${R * 0.9}M${x} ${y - R * 1.6}v${R * 0.9}M${x} ${y + R * 0.7}v${R * 0.9}"/></g></g>`
          + (sp.two ? `<text x="${x + R * 1.2}" y="${y - R * 1.2}" fill="#fff" fill-opacity="${op}" font-size="${m.width / 60}" font-family="IBM Plex Mono, monospace">${w ? 'B' : 'A'}</text>` : '');
      });
    }
    ovl.innerHTML = s;
    $('hint-wrap').hidden = !(S.mode === 'night' && sp && !sp.on);
  }
  // plain names for what each pre-rendered aim hits (manifest target_object)
  function aimName(a) {
    const o = a.target_object || '';
    const T = [[/fronds|rachis/, 'palm fronds'], [/spathe/, 'palm flower stalk'], [/trunk/, 'palm trunk'], [/hedge/, 'hedge'],
      [/door_glass/, 'glass door'], [/gutter/, 'gutter'], [/ENV_house/, 'house wall'], [/wall_north_cap/, 'wall cap'], [/wall_east/, 'back wall'],
      [/wall/, 'garden wall'], [/coping/, 'pool edge'], [/lamp_ring/, 'pool lamp'], [/pool_shell/, a.underwater ? 'pool, under water' : 'pool wall']];
    for (const [re, n] of T) if (re.test(o)) return n;
    return o.replace(/^(ENV|PALM)_/, '').replace(/_/g, ' ') || 'aim ' + (a.cell[0] + 1) + '-' + (a.cell[1] + 1);
  }

  /* ------------------------------------------------------------------ day UI */
  const arc = $('arc'); const AX = { x0: 26, x1: 330, y0: 108, y1: 10 };
  let arcBuilt = false;
  function arcX(min) { const f = man.day.frames; const lo = f[0].minutes, hi = Math.max(lo + 1, f[f.length - 1].minutes); return AX.x0 + (min - lo) / (hi - lo) * (AX.x1 - AX.x0); }
  function arcY(e) { return AX.y0 + Math.max(-4, e) / 90 * (AX.y1 - AX.y0); }
  function sunAt(min) {
    const f = man.day.frames; let i = 0; while (i < f.length - 2 && f[i + 1].minutes <= min) i++;
    const a = f[i], b = f[Math.min(i + 1, f.length - 1)]; const t = b.minutes === a.minutes ? 0 : Math.min(1, Math.max(0, (min - a.minutes) / (b.minutes - a.minutes)));
    return { el: a.elevation_deg + (b.elevation_deg - a.elevation_deg) * t, br: a.bearing_deg + (b.bearing_deg - a.bearing_deg) * t };
  }
  function buildArc() {
    const f = man.day.frames; let s = '';
    for (const e of [30, 60, 90]) s += `<line class="grid" x1="${AX.x0}" x2="${AX.x1}" y1="${arcY(e)}" y2="${arcY(e)}"/><text x="2" y="${arcY(e) + 3}">${e}\u00b0</text>`;
    s += `<line class="horizon" x1="${AX.x0}" x2="${AX.x1}" y1="${arcY(0)}" y2="${arcY(0)}"/><text x="2" y="${arcY(0) + 3}">0\u00b0</text>`;
    for (const h of [6, 9, 12, 15, 18]) { const x = arcX(h * 60); if (x >= AX.x0 - 1 && x <= AX.x1 + 1) s += `<text x="${x - 11}" y="124">${String(h).padStart(2, '0')}:00</text>`; }
    s += `<polyline class="path" points="${f.map((p) => arcX(p.minutes).toFixed(1) + ',' + arcY(p.elevation_deg).toFixed(1)).join(' ')}"/>`;
    for (const p of f) s += `<circle class="frame" cx="${arcX(p.minutes).toFixed(1)}" cy="${arcY(p.elevation_deg).toFixed(1)}" r="1.7"><title>${p.time} PDT, sun ${p.elevation_deg.toFixed(1)}\u00b0</title></circle>`;
    s += `<circle class="sunglow" id="sun-glow" r="11"/><circle class="sunmk" id="sun-mk" r="6"/>`;
    arc.innerHTML = s; arcBuilt = true;
    const t = $('time'); t.min = f[0].minutes; t.max = f[f.length - 1].minutes;
  }
  function arcMinutes(clientX) {
    let x; const f = man.day.frames;
    try { const pt = arc.createSVGPoint(); pt.x = clientX; pt.y = 0; x = pt.matrixTransform(arc.getScreenCTM().inverse()).x; }
    catch (e) { const r = arc.getBoundingClientRect(); x = (clientX - r.left) / r.width * 340; }
    const lo = f[0].minutes, hi = f[f.length - 1].minutes;
    return Math.min(hi, Math.max(lo, lo + (x - AX.x0) / (AX.x1 - AX.x0) * (hi - lo)));
  }
  let arcDrag = false, arcId = null;
  arc.addEventListener('pointerdown', (ev) => { if (!man.day || !S.day || arcId !== null) return; arcDrag = true; arcId = ev.pointerId; try { arc.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic event */ } S.day.drag = true; S.day.minutes = arcMinutes(ev.clientX); markCustom(); syncDay(); req(); });
  arc.addEventListener('pointermove', (ev) => { if (!arcDrag || ev.pointerId !== arcId) return; S.day.minutes = arcMinutes(ev.clientX); syncDay(); req(); });
  const arcEnd = (ev) => { if (!arcDrag || (ev && ev.pointerId !== arcId)) return; arcDrag = false; arcId = null; settleDay(); };
  arc.addEventListener('pointerup', arcEnd); arc.addEventListener('pointercancel', arcEnd); arc.addEventListener('lostpointercapture', arcEnd);
  function settleDay() {
    const st = S.day; if (!st || !st.drag) return;
    const i = frameIndexAt(st.minutes); const vis = lastShownIdx != null ? lastShownIdx : i;
    st.drag = false; st.blend = null; goFrame(i, vis);
  }
  function goFrame(i, from) {
    const st = S.day; const f = man.day.frames[i]; st.minutes = f.minutes;
    st.shown = from != null ? from : st.shown; st.target = i; st.t0 = null;
    want(f.file); syncDay(); req();
  }
  function stepFrame(d) { markCustom(); goFrame(Math.min(man.day.frames.length - 1, Math.max(0, S.day.target + d))); }
  const time = $('time');
  time.addEventListener('input', () => { if (!S.day) return; S.day.drag = true; S.day.minutes = +time.value; markCustom(); syncDay(); req(); clearTimeout(time._t); time._t = setTimeout(settleDay, 700); });
  time.addEventListener('change', () => { clearTimeout(time._t); settleDay(); });
  $('ev-day').addEventListener('input', (e) => { if (!S.day) return; S.day.ev = +e.target.value; markCustom(); syncDay(); req(); });
  $('auto-ev').addEventListener('change', (e) => { if (!S.day) return; S.day.auto = e.target.checked; markCustom(); syncDay(); req(); });
  $('glare-day').addEventListener('change', (e) => { if (!S.day) return; S.day.glare = e.target.checked; markCustom(); req(); });
  function syncDay() {
    if (!man.day || !S.day) return;
    if (!arcBuilt) buildArc();
    const st = S.day; const fr = man.day.frames[st.target]; const min = st.drag ? st.minutes : fr.minutes;
    const e = st.drag ? sunAt(min) : { el: fr.elevation_deg, br: fr.bearing_deg };
    const mk = $('sun-mk'), gw = $('sun-glow');
    if (mk) { mk.setAttribute('cx', arcX(min)); mk.setAttribute('cy', arcY(e.el)); gw.setAttribute('cx', arcX(min)); gw.setAttribute('cy', arcY(e.el)); }
    time.value = Math.round(min); $('time-out').textContent = hm(min);
    $('day-big').innerHTML = hm(min) + ' <small>' + man.day.tz + (st.drag ? ' \u00b7 between renders' : '') + '</small>';
    $('day-sun').textContent = 'Sun ' + e.el.toFixed(1) + '\u00b0 up, bearing ' + Math.round(e.br) + '\u00b0' + (st.drag ? ' (interpolated)' : '');
    $('ev-day').value = st.ev; $('ev-day-out').textContent = fmtEV(st.ev);
    updateReadout();
  }

  /* ------------------------------------------------------------------ readout, mode, errors */
  let errPill = null;
  function updateReadout() {
    const r = $('readout'); const m = man[S.mode]; let s = '';
    const pill = (t, c) => `<span class="pill${c ? ' ' + c : ''}">${t}</span>`;
    if (man.stub) s += pill('Stub data, not the final layers', 'stub');
    if (S.mode === 'night' && S.night) {
      s += pill('Night \u00b7 ' + fmtEV(S.night.ev) + ' \u00b7 ' + Math.round(S.night.wbK || 0) + ' K');
      const sp = S.night.spot;
      if (sp && sp.on && m) {
        const b = sp.beams[sp.which]; const a = m.spot.aims[b.aim]; const who = 'Spot ' + (sp.two ? (sp.which ? 'B ' : 'A ') : '');
        if (sp.mode === 'blend' && b.req) s += pill(who + 'blend of 3 nearest aims');
        else s += pill(who + 'on ' + aimName(a) + (a.reachable ? '' : ' (blocked by the pool edge)'));
      }
    } else if (S.mode === 'day' && S.day && m) {
      const st = S.day; const min = st.drag ? st.minutes : m.frames[st.target].minutes;
      const e = st.drag ? sunAt(min) : { el: m.frames[st.target].elevation_deg };
      s += pill(hm(min) + ' ' + m.tz + ' \u00b7 sun ' + e.el.toFixed(0) + '\u00b0');
      s += pill((st.auto && hasAuto() ? 'auto ' : '') + fmtEV(effectiveEV()));
      if (st.blend) s += pill('blend of ' + m.frames[st.blend[0]].time + ' and ' + m.frames[st.blend[1]].time);
    }
    if (loadingCount > 0) s += pill('Loading ' + loadingCount + ' layer' + (loadingCount > 1 ? 's' : ''), 'load');
    if (r.innerHTML !== s) r.innerHTML = s;
  }
  function showError(msg, path) {
    console.warn(msg);
    if (!errPill) { errPill = el('span', { class: 'pill err' }); stage.appendChild(errPill); }
    errPill.textContent = msg; errPill.dataset.path = path || '';
  }
  const ALT = { night: $('poster').getAttribute('alt'), day: 'The backyard plunge pool on a June afternoon, half above and half below the water: sun caustics on the pool floor, the flamingo float, the RC boat and submarine, queen palms against a blue sky.' };
  async function setMode(mode, fromHash) {
    S.mode = mode;
    dragging = false; dragId = null; pendingTouch = false; arcDrag = false; arcId = null;
    if (S.day) { S.day.drag = false; S.day.blend = null; }
    clearFailures();
    $('btn-day').setAttribute('aria-pressed', String(mode === 'day')); $('btn-night').setAttribute('aria-pressed', String(mode === 'night'));
    $('panel-day').hidden = mode !== 'day'; $('panel-night').hidden = mode !== 'night';
    const poster = $('poster'); poster.src = 'img/poster_' + mode + '.jpg'; poster.alt = ALT[mode];
    canvas.classList.remove('live'); shownOnce = false;
    stage.classList.toggle('aiming', mode === 'night' && !!(S.night && S.night.spot));
    buildPresets();
    if (!fromHash) { try { history.replaceState(null, '', '#' + mode); } catch (e) { /* sandboxed frame */ } }
    store.set('pool-relight-mode', mode);
    $('day-glare-row').hidden = !!(man.day && man.day.display);
    const m = man[mode];
    if (m && gl && P.final) {
      await loadLut(m.develop.lut).catch((e) => showError('Tone curve missing: ' + e.message));
      if (mode === 'night') prefetchNight(); else want(bestVersion(S.day.target).file);
    }
    syncAll();
  }
  $('btn-day').addEventListener('click', () => { if (S.mode !== 'day') setMode('day'); });
  $('btn-night').addEventListener('click', () => { if (S.mode !== 'night') setMode('night'); });
  window.addEventListener('hashchange', () => { const h = location.hash.slice(1); if ((h === 'day' || h === 'night') && h !== S.mode && man[h]) setMode(h, true); });

  function resize() {
    const r = stage.getBoundingClientRect(); const m = man[S.mode] || { width: 1600 };
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(64, Math.min(Math.round(r.width * dpr), SMALL ? 1280 : m.width)); const h = Math.round(w * 9 / 16);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; req(); }
  }
  if (window.ResizeObserver) new ResizeObserver(resize).observe(stage); else window.addEventListener('resize', resize);

  function fillInfo() {
    const bits = [];
    if (man.night) bits.push('Night: ' + man.night.layers.length + ' light layers' + (man.night.spot ? ' and ' + man.night.spot.aims.length + ' spotlight aims (a ' + man.night.spot.grid.join(' \u00d7 ') + ' grid)' : '') + ', ' + man.night.width + ' \u00d7 ' + man.night.height + ', linear RGBE.');
    if (man.day) {
      const f = man.day.frames; const step = f.length > 1 ? f[1].minutes - f[0].minutes : 0;
      bits.push('Day: ' + f.length + ' sun positions on ' + man.day.date + ' from ' + f[0].time + ' to ' + f[f.length - 1].time + (step ? ', every ' + step + ' minutes' : '') + '.');
      if (man.day.display) bits.push('Day frames arrive already developed like the day final (AgX, vignetting, glare) at its fixed exposure' + (hasAuto() ? '; the ' + f.filter((x) => x.versions.length > 1).length + ' dawn and dusk frames also come developed at their own metered exposure, for auto-exposure' : '') + '. Other exposures re-map the nearest developed version through the inverse of the tone curve, by at most ' + PUSH[1] + ' EV up or ' + (-PUSH[0]) + ' EV down; this is approximate, and highlights clipped in a frame stay clipped.');
      if (man.day.method) bits.push('Each frame: ' + man.day.method + '.');
    }
    if (man.stub) bits.push('STUB DATA: these layers stand in for the real relight renders while they are made.');
    $('info-source').textContent = bits.join(' ');
    $('foot').textContent = 'Light layers are recombined on your GPU in linear light. ' + (SMALL ? 'This device uses half-resolution layers to save memory.' : '');
  }

  /* ------------------------------------------------------------------ boot, and recovery from a lost WebGL context */
  function gpuSetup() {
    floatFB = !!gl.getExtension('EXT_color_buffer_float');
    SLOTS = Math.min(16, gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS));
    buildPrograms();
    black = tex2D(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST, new Uint8Array(4));
    gl.bindVertexArray(gl.createVertexArray());
    if (floatFB) { const t = fbo(4, 4, true); if (!t.ok) floatFB = false; freeFbo(t); }
  }
  if (gl) {
    // Phones reclaim WebGL contexts in the background or under memory pressure.  Show the poster, drop every GPU object,
    // and rebuild everything when the browser gives the context back.
    canvas.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault(); GEN++;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      canvas.classList.remove('live'); shownOnce = false; loadingCount = 0; updateReadout();
    });
    canvas.addEventListener('webglcontextrestored', async () => {
      cache.clear(); gpuBytes = 0; failed.clear(); activePaths = []; lastDayList = null;
      for (const k of Object.keys(luts)) delete luts[k];
      for (const k of TK) T[k] = null; T.w = T.h = undefined; black = null;
      for (const k of Object.keys(P)) delete P[k];
      try { gpuSetup(); } catch (e) { showError('WebGL could not be restored: ' + e.message); return; }
      const m = man[S.mode];
      if (m) {
        await loadLut(m.develop.lut).catch(() => {});
        if (S.mode === 'night') prefetchNight(); else want(bestVersion(S.day.target).file);
      }
      req();
    });
  }
  async function boot() {
    const h = location.hash.slice(1);
    const start = h === 'day' || h === 'night' ? h : (store.get('pool-relight-mode') === 'day' ? 'day' : 'night');
    S.mode = start;
    $('poster').src = 'img/poster_' + start + '.jpg';
    if (!gl) showError('This browser has no WebGL2, so the page shows the finished stills only.');
    else {
      try { gpuSetup(); } catch (e) { showError('WebGL setup failed: ' + e.message); console.error(e); }
    }
    let page = null, auto = null;
    try { page = await loadJSON('data/manifest.json'); } catch (e) {
      try { page = await loadJSON('_stub/manifest.json'); page.stub = true; } catch (e2) { showError('The relight data is missing, so the page shows the finished still only.'); }
    }
    if (page && !page.stub) { try { auto = await loadJSON('data/day_auto.json'); } catch (e) { auto = null; } }
    if (page) {
      man.stub = !!page.stub;
      const enc = (page.night && page.night.encoding) || {};
      // encode_layers.py stores bin centres (7-bit mantissas); the stub's floor-quantised bytes need +0.5
      RGBE_HALF = man.stub || (enc.mantissa_bits || 8) >= 8 ? 0.5 : 0.0;
      try {
        if (page.night && page.night.layers && page.night.layers.length) man.night = adaptNight(page.night, man.stub);
        if (page.day && page.day.frames && page.day.frames.length) man.day = adaptDay(page.day, (page.night && page.night.res) || [1600, 900], man.stub, auto);
      } catch (e) { showError('The relight data could not be read: ' + e.message); console.error(e); }
    }
    if (man.night) { S.nightDefaults = nightDefaults(man.night); S.night = clone(S.nightDefaults); buildNight(); }
    if (man.day) { const d = man.day.default_frame; S.day = { ev: man.day.develop.exposure, auto: false, glare: true, drag: false, target: d, shown: d, t0: null, minutes: man.day.frames[d].minutes, blend: null }; buildArc(); }
    if (man.day && !hasAuto()) {
      const a = $('auto-ev'); a.disabled = true; a.checked = false;
      $('auto-ev-label').textContent = 'Camera auto-exposure is not available for these frames (no metered versions were shipped).';
    }
    $('btn-day').disabled = !man.day; $('btn-night').disabled = !man.night;
    fillInfo(); resize();
    await setMode(start === 'day' && !man.day ? 'night' : (start === 'night' && !man.night && man.day ? 'day' : start), true);
    setTimeout(() => {                                   // idle: get the other scene ready
      if (!gl || !P.final) return;
      if (man.day) { loadLut(man.day.develop.lut).catch(() => {}); want(bestVersion(man.day.default_frame).file); }
      if (man.night) { loadLut(man.night.develop.lut).catch(() => {}); if (!TIGHT) man.night.layers.forEach((l) => want(l.file)); }
    }, 1500);
    window.__relight = { S, man, cache, effectiveEV, setMode, applyPreset, aimTo, aimName,
      bench(n) { const px = new Uint8Array(4); const t0 = performance.now(); for (let i = 0; i < n; i++) { draw(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); } return (performance.now() - t0) / n; },
      info: () => ({ floatFB, SLOTS, SMALL, TIGHT, gpuBytes, canvas: [canvas.width, canvas.height], T: [T.w, T.h], stub: man.stub, RGBE_HALF, failed: [...failed.keys()], raf, loadingCount }),
      loseContext() { const x = gl.getExtension('WEBGL_lose_context'); x.loseContext(); setTimeout(() => x.restoreContext(), 1500); },
      setMix(mix) {            // test hook: weights x colours per layer, as the layers' validation mix ({name: {weight, rgb}})
        const st = S.night; st.groups.forEach((g) => { g.on = false; });
        for (const g of st.groups) for (const mm of g.members) {
          const v = mix[mm.id]; mm.on = !!v;
          if (v) { g.on = true; g.ev = Math.log2(v.weight); g.colour = { kind: 'pick', id: 'test', rgb: v.rgb, label: 'test' }; }
        }
        if (st.spot) st.spot.on = false;
        prefetchNight(); req();
      } };
  }
  boot();
})();
