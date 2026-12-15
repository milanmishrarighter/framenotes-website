// Real HDR on HDR screens (Windows "Use HDR", Mac XDR, HDR TVs): like PotPlayer, VLC and Chrome's own
// video playback, the film's light goes to the screen as HDR – highlights brighter than page white –
// instead of being squeezed into page white (that is only for ordinary screens: see hdr.js).
//
//   decoder frame -> (raw 10-bit YCbCr, or Chrome's float upload) -> PQ BT.2020, 10 bits per colour,
//   kept in the frame cache on the graphics card (same memory as an ordinary cached frame)
//   -> on screen: PQ -> nits x brightness slider -> relative to page white (203 nits, the HDR
//   reference white of ITU-R BT.2408) -> Display P3 -> WebGPU canvas in "extended" (HDR) mode.
// Previews that need an ordinary picture (line-up window, library thumbnails) use the libplacebo table.

const CONVERT = /* wgsl */`
struct P { vis: vec4f, a: vec4f, m: vec4u };   // a = (outW, outH, maxv, -), m = (mode, fullRange, transfer, -)
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var Y: texture_2d<u32>;
@group(0) @binding(2) var U: texture_2d<u32>;
@group(0) @binding(3) var V: texture_2d<u32>;
@group(0) @binding(4) var F: texture_2d<f32>;
@group(0) @binding(5) var S: sampler;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let q = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(q[i], 0.0, 1.0);
}

const m1 = 0.1593017578125; const m2 = 78.84375; const c1 = 0.8359375; const c2 = 18.8515625; const c3 = 18.6875;
fn pqEncode(nits: vec3f) -> vec3f { let y = pow(max(nits, vec3f(0.0)) / 10000.0, vec3f(m1)); return pow((c1 + c2 * y) / (1.0 + c3 * y), vec3f(m2)); }
fn hlgToNits(e0: vec3f) -> vec3f {
  let e = clamp(e0, vec3f(0.0), vec3f(1.0));
  let a = 0.17883277; let b = 0.28466892; let c = 0.55991073;
  let lo = e * e / 3.0;
  let hi = (exp((e - c) / a) + b) / 12.0;
  let s = select(lo, hi, e >= vec3f(0.5));
  let yy = dot(s, vec3f(0.2627, 0.6780, 0.0593));
  return 1000.0 * s * pow(max(yy, 1e-6), 0.2);
}
const BT709_TO_2020 = mat3x3f(0.6274, 0.0691, 0.0164, 0.3293, 0.9195, 0.0880, 0.0433, 0.0114, 0.8956);

fn yuv(uv: vec2f) -> vec3f {
  let ys = vec2i(textureDimensions(Y)); let cs = vec2i(textureDimensions(U));
  let pc = min(vec2i(p.vis.xy + uv * p.vis.zw), ys - 1);
  let cc = min(pc / 2, cs - 1);
  var y = f32(textureLoad(Y, pc, 0).r) / p.a.z;
  var cb: f32; var cr: f32;
  if (p.m.x == 1u) { let t = textureLoad(U, cc, 0); cb = f32(t.r) / p.a.z; cr = f32(t.g) / p.a.z; }
  else { cb = f32(textureLoad(U, cc, 0).r) / p.a.z; cr = f32(textureLoad(V, cc, 0).r) / p.a.z; }
  if (p.m.y == 0u) { y = (y - 16.0 / 255.0) * (255.0 / 219.0); cb = (cb - 128.0 / 255.0) * (255.0 / 224.0); cr = (cr - 128.0 / 255.0) * (255.0 / 224.0); }
  else { cb -= 0.5; cr -= 0.5; }
  return vec3f(y, cb, cr);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // 4 samples per output pixel: a smooth picture when a 4K frame is cached at screen size
  let px = 1.0 / p.a.xy;
  var acc = vec3f(0.0);
  for (var k = 0; k < 4; k++) {
    let o = vec2f(select(-0.25, 0.25, (k & 1) == 1), select(-0.25, 0.25, k >= 2));
    let uv = clamp((pos.xy + o) * px, vec2f(0.0), vec2f(1.0));
    if (p.m.x == 2u) { acc += textureSampleLevel(F, S, uv, 0.0).rgb; } else { acc += yuv(uv); }
  }
  acc *= 0.25;
  var e: vec3f;
  if (p.m.x == 2u) {
    // Chrome's float upload: extended sRGB-encoded BT.709, 1.0 = 203 nits
    let a = abs(acc);
    let lin = sign(acc) * select(a / 12.92, pow((a + 0.055) / 1.055, vec3f(2.4)), a >= vec3f(0.04045));
    e = pqEncode(max(BT709_TO_2020 * lin, vec3f(0.0)) * 203.0);
  } else {
    let y = acc.x; let cb = acc.y; let cr = acc.z;
    let rgb = clamp(vec3f(y + 1.4746 * cr, y - 0.16455 * cb - 0.57135 * cr, y + 1.8814 * cb), vec3f(0.0), vec3f(1.0));
    e = select(rgb, pqEncode(hlgToNits(rgb)), p.m.z == 2u);   // PQ stays as it is
  }
  return vec4f(clamp(e, vec3f(0.0), vec3f(1.0)), 1.0);
}`;

const SHOW = /* wgsl */`
struct Q { rect: vec4f, q: vec4f };   // rect = picture in target pixels; q = (exposure, white nits, mode, -)
@group(0) @binding(0) var<uniform> u: Q;
@group(0) @binding(1) var T: texture_2d<f32>;
@group(0) @binding(2) var S: sampler;
@group(0) @binding(3) var L: texture_3d<f32>;
@group(0) @binding(4) var LS: sampler;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let q = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(q[i], 0.0, 1.0);
}
const m1 = 0.1593017578125; const m2 = 78.84375; const c1 = 0.8359375; const c2 = 18.8515625; const c3 = 18.6875;
fn pqEncode(nits: vec3f) -> vec3f { let y = pow(max(nits, vec3f(0.0)) / 10000.0, vec3f(m1)); return pow((c1 + c2 * y) / (1.0 + c3 * y), vec3f(m2)); }
fn pqDecode(e: vec3f) -> vec3f { let p = pow(clamp(e, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / m2)); return 10000.0 * pow(max(p - c1, vec3f(0.0)) / (c2 - c3 * p), vec3f(1.0 / m1)); }
const BT2020_TO_P3 = mat3x3f(1.3435783, -0.0652975, 0.0028218, -0.2821797, 1.0757879, -0.0195985, -0.0613986, -0.0104905, 1.0167767);

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let uv = (pos.xy - u.rect.xy) / u.rect.zw;
  let e = textureSampleLevel(T, S, clamp(uv, vec2f(0.0), vec2f(1.0)), 0.0).rgb;
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let nits = pqDecode(e) * u.q.x;
  if (u.q.z > 0.5) {
    // ordinary picture: libplacebo table (as mpv/VLC on an SDR screen)
    let N = 65.0;
    return vec4f(textureSampleLevel(L, LS, (pqEncode(nits).bgr * (N - 1.0) + 0.5) / N, 0.0).rgb, 1.0);
  }
  // HDR screen: linear light relative to page white, Display P3, sRGB-encoded (extended past 1.0)
  let lin = max(BT2020_TO_P3 * (nits / u.q.y), vec3f(0.0));
  let enc = select(lin * 12.92, 1.055 * pow(lin, vec3f(1.0 / 2.4)) - 0.055, lin > vec3f(0.0031308));
  return vec4f(enc, 1.0);
}`;

import { HdrConverter } from './hdr.js';

const RAW = {
  I420P10: { bps: 2, max: 1023, nv: false }, I420P12: { bps: 2, max: 4095, nv: false },
  I420: { bps: 1, max: 255, nv: false }, NV12: { bps: 1, max: 255, nv: true },
};

export const HDR_WHITE = 203;

/** A cached HDR frame on the graphics card. Used like an ImageBitmap by the engine (width, height, close). */
class GpuFrame {
  constructor(tex, w, h) { this.tex = tex; this.width = w; this.height = h; this.gpu = true; }
  close() { if (this.tex) { this.tex.destroy(); this.tex = null; } }
}

export class HdrScreen {
  /** Sets up HDR output if this screen shows HDR and the browser can; otherwise null (with the reason logged). */
  static async create(canvas, log) {
    log = log || (() => {});
    try {
      if (!matchMedia('(dynamic-range: high)').matches) { log('screen: ordinary (SDR) screen – HDR films are tone-mapped like mpv/VLC'); return null; }
      if (!navigator.gpu) { log('screen: HDR screen, but this browser has no WebGPU – HDR films are tone-mapped'); return null; }
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) { log('screen: HDR screen, but no WebGPU graphics adapter – HDR films are tone-mapped'); return null; }
      const device = await adapter.requestDevice();
      const s = new HdrScreen(device, canvas, log);
      if (!s.ok) { device.destroy(); return null; }
      await s._loadLut();
      return s;
    } catch (e) { log('screen: HDR output unavailable (' + e.message + ') – HDR films are tone-mapped'); return null; }
  }

  constructor(device, canvas, log) {
    this.device = device; this.canvas = canvas; this.log = log;
    this.failed = false; this.route = null; this.badRoutes = new Set(); this.bridge = null;
    device.lost.then(i => { this.failed = true; if (!this.destroyed) this.log('screen: graphics device lost (' + (i && i.message) + ')'); });
    let errs = 0;
    device.addEventListener('uncapturederror', ev => { if (errs++ < 3) this.log('screen: graphics error ' + (ev.error && ev.error.message)); });
    if (!canvas) { this._setup(); this.ok = true; return; } // tests: conversion only
    const ctx = canvas.getContext('webgpu');
    ctx.configure({ device, format: 'rgba16float', colorSpace: 'display-p3', toneMapping: { mode: 'extended' }, alphaMode: 'opaque' });
    const conf = ctx.getConfiguration ? ctx.getConfiguration() : null;
    if (!conf || !conf.toneMapping || conf.toneMapping.mode !== 'extended') {
      this.log('screen: HDR screen, but this browser can\'t show HDR in a page (update Chrome) – HDR films are tone-mapped');
      this.ok = false; return;
    }
    this.ctx = ctx;
    this._setup();
    // a first frame, so a browser that can't present fails here and not during the film
    const enc = device.createCommandEncoder();
    enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] }).end();
    device.queue.submit([enc.finish()]);
    this.ok = true;
    this.log('screen: HDR screen – HDR films are shown in real HDR (like PotPlayer/VLC with HDR output), page white = 203 nits');
  }

  _setup() {
    const device = this.device;
    const mk = (code, format) => {
      const mod = device.createShaderModule({ code });
      return device.createRenderPipeline({ layout: 'auto', vertex: { module: mod, entryPoint: 'vs' }, fragment: { module: mod, entryPoint: 'fs', targets: [{ format }] }, primitive: { topology: 'triangle-list' } });
    };
    this.conv = mk(CONVERT, 'rgb10a2unorm');
    this.show = mk(SHOW, 'rgba16float');
    this.showSdr = mk(SHOW, 'rgba8unorm');
    this.linear = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.nearest = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
    this.cu = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.su = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.dummyU = device.createTexture({ size: [1, 1], format: 'r16uint', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.dummyF = device.createTexture({ size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.lut = device.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.lutPeak = 0; this.peak = 1000;
    this.planes = {}; this.ftex = null; this.buffer = null;
  }

  destroy() {
    this.destroyed = true; this.failed = true;
    try { if (this.ctx) this.ctx.unconfigure(); } catch (e) {}
    try { this.device.destroy(); } catch (e) {}
  }

  // ------------------------------------------------------------------ frame conversion

  _plane(key, w, h, format) {
    let t = this.planes[key];
    if (!t || t.width !== w || t.height !== h || t.format !== format) {
      if (t) t.destroy();
      t = this.planes[key] = this.device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    }
    return t;
  }

  async _raw(frame, plan) {
    const size = frame.allocationSize();
    if (!this.buffer || this.buffer.byteLength < size) this.buffer = new ArrayBuffer(size);
    const layout = await frame.copyTo(this.buffer);
    const cw = frame.codedWidth, ch = frame.codedHeight, cH = Math.ceil(ch / 2), cW = Math.ceil(cw / 2);
    const two = plan.bps === 2, q = this.device.queue;
    const put = (key, i, w, h, ch2) => {
      const t = this._plane(key, w, h, ch2 ? (two ? 'rg16uint' : 'rg8uint') : (two ? 'r16uint' : 'r8uint'));
      q.writeTexture({ texture: t }, this.buffer, { offset: layout[i].offset, bytesPerRow: layout[i].stride, rowsPerImage: h }, [w, h]);
      return t;
    };
    const y = put('y', 0, cw, ch, false);
    if (plan.nv) return { mode: 1, y, u: put('uv', 1, cW, cH, true), v: this.dummyU };
    return { mode: 0, y, u: put('u', 1, cW, cH, false), v: put('v', 2, cW, cH, false) };
  }

  _float(frame) {
    const w = frame.displayWidth, h = frame.displayHeight;
    if (!this.ftex || this.ftex.width !== w || this.ftex.height !== h) {
      if (this.ftex) this.ftex.destroy();
      this.ftex = this.device.createTexture({ size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    }
    this.device.queue.copyExternalImageToTexture({ source: frame }, { texture: this.ftex, colorSpace: 'srgb' }, [w, h]);
    return { mode: 2 };
  }

  _render(frame, plan, src, W, H, usage) {
    const d = this.device;
    const v = frame.visibleRect || { x: 0, y: 0, width: frame.displayWidth, height: frame.displayHeight };
    const ab = new ArrayBuffer(48), f = new Float32Array(ab), u = new Uint32Array(ab);
    f.set([v.x, v.y, v.width, v.height, W, H, plan ? plan.max : 1, 0]);
    const tf = HdrConverter.wants(frame) ? frame.colorSpace.transfer : (this.mediaHdr || 'pq');
    u.set([src.mode, frame.colorSpace.fullRange ? 1 : 0, tf === 'hlg' ? 2 : 1, 0], 8);
    d.queue.writeBuffer(this.cu, 0, ab);
    const out = d.createTexture({ size: [W, H], format: 'rgb10a2unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | (usage || 0) });
    const bg = d.createBindGroup({ layout: this.conv.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: this.cu } },
      { binding: 1, resource: (src.y || this.dummyU).createView() },
      { binding: 2, resource: (src.u || this.dummyU).createView() },
      { binding: 3, resource: (src.v || this.dummyU).createView() },
      { binding: 4, resource: (src.mode === 2 ? this.ftex : this.dummyF).createView() },
      { binding: 5, resource: this.linear },
    ] });
    const enc = d.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' }] });
    pass.setPipeline(this.conv); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
    d.queue.submit([enc.finish()]);
    return out;
  }

  async _readback10(tex) {
    const d = this.device, w = tex.width, h = tex.height, bpr = Math.ceil(w * 4 / 256) * 256;
    const buf = d.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = d.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr }, [w, h]);
    d.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const src = new Uint32Array(buf.getMappedRange()), out = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = src[y * bpr / 4 + x], i = (y * w + x) * 3;
      out[i] = (p & 1023) / 1023; out[i + 1] = ((p >> 10) & 1023) / 1023; out[i + 2] = ((p >> 20) & 1023) / 1023;
    }
    buf.unmap(); buf.destroy();
    return out;
  }

  /** WebGL reads the frame (Chrome's float upload, known to keep HDR light levels) and hands it over. */
  async _bridge(frame, W, H) {
    if (!this.bridge) { this.bridge = new HdrConverter(this.log, { pq: true }); this.bridge.useRaw = false; this.bridge.exposure = 1; this.bridge.mediaHdr = this.mediaHdr; }
    const bmp = await this.bridge.convert(frame, W, H);
    const tex = this.device.createTexture({ size: [W, H], format: 'rgb10a2unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    try { this.device.queue.copyExternalImageToTexture({ source: bmp }, { texture: tex, colorSpace: 'srgb' }, [W, H]); }
    catch (e) { tex.destroy(); throw e; }
    finally { bmp.close(); }
    return tex;
  }

  /** One frame by one route: 'raw' (exact pixels, copied), 'direct' (WebGPU copy) or 'bridge' (via WebGL). */
  async _make(route, frame, plan, W, H) {
    if (route === 'bridge') return this._bridge(frame, W, H);
    const src = route === 'raw' ? await this._raw(frame, plan) : this._float(frame);
    return this._render(frame, plan, src, W, H, GPUTextureUsage.COPY_SRC);
  }

  /**
   * Once per film: the fastest route that gives the right light levels. The raw pixels are exact;
   * without them, Chrome's WebGL float upload is the reference (it keeps the HDR range).
   */
  async _decide(frame, plan) {
    const small = async route => {
      if (this.badRoutes.has(route) || (route === 'raw' && !plan)) return null;
      try { const t = await this._make(route, frame, plan, 192, 108); const v = await this._readback10(t); t.destroy(); return v; }
      catch (e) { this.badRoutes.add(route); this.log(`frames: HDR route "${route}" unavailable (${e.message})`); return null; }
    };
    if (!HdrConverter.wants(frame)) {
      // frames not labelled HDR by the decoder: the WebGPU copy would read them as ordinary video
      this.badRoutes.add('direct');
      this.log(`frames: the decoder didn't label the frames HDR – treating them as ${(this.mediaHdr || 'pq').toUpperCase()} from the file`);
    }
    const diff = (A, B) => { let s = 0; for (let i = 0; i < A.length; i++) s += Math.abs(A[i] - B[i]); return s / A.length * 1023; };
    const direct = await small('direct');
    const ref = plan ? await small('raw') : null;
    const refName = ref ? 'raw' : 'bridge';
    const r = ref || await small('bridge');
    let pick;
    if (direct && r) {
      const d = diff(direct, r);
      pick = d > 12 ? refName : 'direct';
      this.log(`frames: HDR light levels – WebGPU copy vs ${refName === 'raw' ? 'raw pixels' : 'WebGL upload'} differ by ${d.toFixed(1)}/1023`);
    } else pick = r ? refName : direct ? 'direct' : null;
    if (!pick) throw new Error('no way to read this HDR frame on the graphics card');
    const names = { raw: 'raw pixels (' + frame.format + ')', direct: 'WebGPU copy', bridge: 'WebGL float upload' };
    this.log(`frames: HDR light read from ${names[pick]}, kept as 10-bit PQ for the HDR screen`);
    return pick;
  }

  /** HDR VideoFrame -> cached frame of outW x outH on the graphics card (the VideoFrame is not closed). */
  async convert(frame, outW, outH) {
    if (this.failed) throw new Error('graphics device lost');
    const W = outW || frame.displayWidth, H = outH || frame.displayHeight;
    const plan = this.forceNoRaw ? null : RAW[frame.format]; // forceNoRaw: tests
    for (let tries = 0; tries < 3; tries++) {
      if (!this.route) this.route = await this._decide(frame, plan);
      try { return new GpuFrame(await this._make(this.route, frame, plan, W, H), W, H); }
      catch (e) { this.log(`frames: HDR route "${this.route}" failed (${e.message})`); this.badRoutes.add(this.route); this.route = null; }
    }
    throw new Error('HDR frames could not be read');
  }

  // ------------------------------------------------------------------ showing

  _showGroup(pipe, item, rect, exposure, sdr, smooth, ub) {
    const d = this.device;
    d.queue.writeBuffer(ub, 0, new Float32Array([rect.x, rect.y, rect.w, rect.h, exposure, HDR_WHITE, sdr ? 1 : 0, 0]));
    const bg = d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: ub } },
      { binding: 1, resource: item.tex.createView() },
      { binding: 2, resource: smooth ? this.linear : this.nearest },
      { binding: 3, resource: this.lut.createView() },
      { binding: 4, resource: this.linear },
    ] });
    return { bg, ub };
  }

  /** Draws a cached frame onto the HDR canvas at rect (canvas pixels); null item = black. */
  draw(item, rect, exposure, smooth, target) {
    if (this.failed) throw new Error('graphics device lost');
    if (!target && (!this.canvas.width || !this.canvas.height)) return;
    const d = this.device, enc = d.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: (target || this.ctx.getCurrentTexture()).createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
    if (item && item.tex) {
      const g = this._showGroup(this.show, item, rect, exposure, false, smooth, this.su);
      pass.setPipeline(this.show); pass.setBindGroup(0, g.bg); pass.draw(3);
    }
    pass.end();
    d.queue.submit([enc.finish()]);
  }

  async _loadLut() {
    const peaks = [1000, 2000, 4000, 10000];
    const want = peaks.reduce((a, b) => Math.abs(Math.log(b / this.peak)) < Math.abs(Math.log(a / this.peak)) ? b : a);
    if (this.lutPeak === want) return;
    const r = await fetch(new URL(`../luts/hdr_${want}.bin`, import.meta.url));
    if (!r.ok) throw new Error('HDR table ' + r.status);
    const rgb = new Uint8Array(await r.arrayBuffer()), N = 65, rgba = new Uint8Array(N * N * N * 4);
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) { rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255; }
    const t = this.device.createTexture({ size: [N, N, N], dimension: '3d', format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.device.queue.writeTexture({ texture: t }, rgba, { bytesPerRow: N * 4, rowsPerImage: N }, [N, N, N]);
    this.lut.destroy(); this.lut = t; this.lutPeak = want;
  }

  /** An ordinary (SDR) ImageBitmap of a cached HDR frame, for previews: tone-mapped like mpv/VLC. */
  async sdrBitmap(item, w, h, exposure) {
    if (!item || !item.tex) return null;
    await this._loadLut();
    const d = this.device;
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    const out = d.createTexture({ size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const ub = d.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const g = this._showGroup(this.showSdr, item, { x: 0, y: 0, w, h }, exposure || 1, true, true, ub);
    const bpr = Math.ceil(w * 4 / 256) * 256;
    const buf = d.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = d.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: out.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' }] });
    pass.setPipeline(this.showSdr); pass.setBindGroup(0, g.bg); pass.draw(3); pass.end();
    enc.copyTextureToBuffer({ texture: out }, { buffer: buf, bytesPerRow: bpr }, [w, h]);
    d.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(buf.getMappedRange()), px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) px.set(src.subarray(y * bpr, y * bpr + w * 4), y * w * 4);
    buf.unmap(); buf.destroy(); out.destroy(); ub.destroy();
    return createImageBitmap(new ImageData(px, w, h));
  }
}

/** Something drawable with a 2D canvas: ordinary bitmaps as they are, HDR-screen frames tone-mapped. */
export async function drawable(b, screen, w, h, exposure) {
  if (!b || !b.gpu) return b;
  return screen ? screen.sdrBitmap(b, w || b.width, h || b.height, exposure) : null;
}
