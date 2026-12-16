// HDR (HDR10 / PQ and HLG) on an ordinary (SDR) screen, looking the way mpv and VLC show it (HDR screens: hdrout.js).
//   1. picture -> light: the raw 10-bit YCbCr from the decoder (BT.2020, PQ/HLG), or – for frames the
//      browser won't hand over raw – Chrome's floating-point upload (linear BT.709, 1.0 = 203 nits)
//   2. exposure (brightness slider) scales the light
//   3. a 65x65x65 lookup table made with libplacebo – the renderer of mpv and VLC – does the tone
//      mapping, gamut mapping and sRGB encoding exactly as those players do (default settings, the
//      film's peak from its metadata: tables for 1000 / 2000 / 4000 / 10000 nits; dynamic peak
//      detection, contrast recovery and dithering off). The tables are in /luts, made by
//      tools/make_hdr_luts.sh.

const VS = `#version 300 es
in vec2 p;
out vec2 uv;
void main() { uv = p * 0.5 + 0.5; uv.y = 1.0 - uv.y; gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
precision highp usampler2D;
precision highp sampler3D;
in vec2 uv;
out vec4 o;
uniform int srcMode;       // 0 = raw YCbCr planes, 1 = browser float texture (linear BT.709, 1.0 = 203 nits)
uniform usampler2D Y;
uniform usampler2D U;
uniform usampler2D V;
uniform sampler2D F;
uniform sampler3D LUT;     // PQ-encoded BT.2020 RGB -> display sRGB
uniform int uvInterleaved;
uniform float maxv;
uniform bool fullRange;
uniform int transfer;      // 1 = PQ, 2 = HLG
uniform vec4 vis;
uniform float exposure;
uniform int look;          // 0 = libplacebo table (mpv), 1 = VLC 3 for Windows (also close to PotPlayer)
uniform bool floatPQ;      // float route, but the browser handed over the PQ/HLG signal itself (seen on NVIDIA, Chrome 158)
uniform bool untagged;     // float route, but the decoder didn't label the frame HDR: undo the browser's ordinary-video reading
uniform bool outPQ;        // for the HDR screen (hdrout.js): PQ BT.2020 out instead of the SDR look
uniform float ditherAmp;   // PQ out into 8 bits: dithered

const float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
vec3 pqEncode(vec3 nits) { vec3 y = pow(max(nits, 0.0) / 10000.0, vec3(m1)); return pow((c1 + c2 * y) / (1.0 + c3 * y), vec3(m2)); }
vec3 pqDecode(vec3 e) { vec3 p = pow(clamp(e, 0.0, 1.0), vec3(1.0 / m2)); return 10000.0 * pow(max(p - c1, 0.0) / (c2 - c3 * p), vec3(1.0 / m1)); }
vec3 hlgToNits(vec3 e) {
  e = clamp(e, 0.0, 1.0);
  const float a = 0.17883277, b = 0.28466892, c = 0.55991073;
  vec3 lo = e * e / 3.0;
  vec3 hi = (exp((e - c) / a) + b) / 12.0;
  vec3 s = mix(lo, hi, step(vec3(0.5), e));
  float y = dot(s, vec3(0.2627, 0.6780, 0.0593));
  return 1000.0 * s * pow(max(y, 1e-6), 0.2);
}
const mat3 BT709_TO_2020 = mat3(0.6274, 0.0691, 0.0164, 0.3293, 0.9195, 0.0880, 0.0433, 0.0114, 0.8956);
const mat3 BT2020_TO_709 = mat3(1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187);
// VLC (modules/video_output/win32/d3d11_shaders.c): Hable's filmic curve, 1.0 = 100 nits, white at 11.2
vec3 hable(vec3 x) {
  const float A = 0.15, B = 0.50, C = 0.10, D = 0.20, E = 0.02, F = 0.30;
  return ((x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F)) - E / F;
}

void main() {
  vec3 nits; // BT.2020 light
  if (srcMode == 0) {
    ivec2 pc = min(ivec2(vis.xy + uv * vis.zw), textureSize(Y, 0) - 1);
    ivec2 cc = min(pc / 2, textureSize(U, 0) - 1);
    float y = float(texelFetch(Y, pc, 0).r) / maxv;
    float cb, cr;
    if (uvInterleaved == 1) { uvec4 t = texelFetch(U, cc, 0); cb = float(t.r) / maxv; cr = float(t.g) / maxv; }
    else { cb = float(texelFetch(U, cc, 0).r) / maxv; cr = float(texelFetch(V, cc, 0).r) / maxv; }
    if (!fullRange) { y = (y - 16.0 / 255.0) * (255.0 / 219.0); cb = (cb - 128.0 / 255.0) * (255.0 / 224.0); cr = (cr - 128.0 / 255.0) * (255.0 / 224.0); }
    else { cb -= 0.5; cr -= 0.5; }
    vec3 e = clamp(vec3(y + 1.4746 * cr, y - 0.16455 * cb - 0.57135 * cr, y + 1.8814 * cb), 0.0, 1.0);
    nits = transfer == 2 ? hlgToNits(e) : pqDecode(e);
  } else if (floatPQ) {
    // the browser converted the colours to RGB but left the HDR signal encoded: decode it here
    vec3 e = clamp(texture(F, uv).rgb, 0.0, 1.0);
    nits = transfer == 2 ? hlgToNits(e) : pqDecode(e);
  } else if (untagged) {
    // the browser read the HDR signal as ordinary video (Chrome: BT.601 colours, measured): back to
    // Y'CbCr, then BT.2020 + PQ/HLG. Very saturated colours were clipped by the browser and stay so.
    vec3 v = texture(F, uv).rgb;
    float y = dot(v, vec3(0.299, 0.587, 0.114));
    float cb = (v.b - y) / 1.772, cr = (v.r - y) / 1.402;
    vec3 e = clamp(vec3(y + 1.4746 * cr, y - 0.16455 * cb - 0.57135 * cr, y + 1.8814 * cb), 0.0, 1.0);
    nits = transfer == 2 ? hlgToNits(e) : pqDecode(e);
  } else {
    vec3 v = texture(F, uv).rgb;
    vec3 a = abs(v);
    vec3 lin = sign(v) * mix(a / 12.92, pow((a + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), a));
    nits = max(BT709_TO_2020 * lin, 0.0) * 203.0;
  }
  if (look == 1 && !outPQ) {
    vec3 l = max(BT2020_TO_709 * (nits * exposure), 0.0) / 100.0;
    o = vec4(pow(clamp(hable(l) / hable(vec3(11.2)), 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
    return;
  }
  vec3 e = pqEncode(nits * exposure);
  if (outPQ) {
    float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    o = vec4(clamp(e + n * ditherAmp, 0.0, 1.0), 1.0);
    return;
  }
  const float N = 65.0;
  o = vec4(texture(LUT, (e.bgr * (N - 1.0) + 0.5) / N).rgb, 1.0);
}`;

const RAW = {
  I420P10: { bps: 2, max: 1023, nv: false }, I420P12: { bps: 2, max: 4095, nv: false },
  I420: { bps: 1, max: 255, nv: false }, NV12: { bps: 1, max: 255, nv: true },
};

export class HdrConverter {
  constructor(log, opts) {
    this.log = log || (() => {});
    this.outPQ = !!(opts && opts.pq);
    this.look = 'vlc';      // 'vlc' or 'mpv'
    this.mediaHdr = '';     // 'pq'/'hlg' from the file, for frames the decoder didn't label
    this.canvas = new OffscreenCanvas(16, 16);
    const gl = this.canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 not available');
    this.gl = gl;
    // the graphics driver can reset (out of graphics memory, driver hiccup): the engine then starts a new converter
    this.canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.lost = true; });
    const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    gl.useProgram(pr);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    // units 0-2: raw planes (integer, nearest), unit 3: float texture (linear)
    this.tex = [0, 1, 2, 3].map(i => {
      const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t);
      const f = i === 3 ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      // something valid in every unit, so the unused samplers are complete
      if (i < 3) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, 1, 1, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, new Uint16Array(1));
      return t;
    });
    const u = n => gl.getUniformLocation(pr, n);
    gl.uniform1i(u('Y'), 0); gl.uniform1i(u('U'), 1); gl.uniform1i(u('V'), 2); gl.uniform1i(u('F'), 3); gl.uniform1i(u('LUT'), 4);
    this.lut = gl.createTexture();
    this.lutPeak = 0;
    this.u = u;
    gl.uniform1i(u('outPQ'), this.outPQ ? 1 : 0);
    gl.uniform1f(u('ditherAmp'), 0);
    this.exposure = 1;   // brightness slider
    this.peak = 1000;    // the film's peak (nits)
    this.rawFailed = false;
    this.buffer = null;
    this.path = '';
  }

  /** PQ or HLG: from the frame's label, else from the file. */
  tf(frame) {
    const t = frame.colorSpace && frame.colorSpace.transfer;
    return t === 'pq' || t === 'hlg' ? t : (this.mediaHdr || 'pq');
  }

  static wants(frame) {
    const t = frame.colorSpace && frame.colorSpace.transfer;
    return t === 'pq' || t === 'hlg';
  }

  _upload(unit, data, w, h, stride, bps, channels) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[unit]);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, stride / (bps * channels));
    const two = bps === 2;
    gl.texImage2D(gl.TEXTURE_2D, 0, channels === 2 ? (two ? gl.RG16UI : gl.RG8UI) : (two ? gl.R16UI : gl.R8UI), w, h, 0,
      channels === 2 ? gl.RG_INTEGER : gl.RED_INTEGER, two ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE, data);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  }

  async _raw(frame, plan) {
    const size = frame.allocationSize();
    if (!this.buffer || this.buffer.byteLength < size) this.buffer = new ArrayBuffer(size);
    const layout = await frame.copyTo(this.buffer);
    const cw = frame.codedWidth, ch = frame.codedHeight, cH = Math.ceil(ch / 2), cW = Math.ceil(cw / 2);
    const view = (off, bytes) => plan.bps === 2 ? new Uint16Array(this.buffer, off, bytes / 2) : new Uint8Array(this.buffer, off, bytes);
    this._upload(0, view(layout[0].offset, layout[0].stride * ch), cw, ch, layout[0].stride, plan.bps, 1);
    if (plan.nv) this._upload(1, view(layout[1].offset, layout[1].stride * cH), cW, cH, layout[1].stride, plan.bps, 2);
    else {
      this._upload(1, view(layout[1].offset, layout[1].stride * cH), cW, cH, layout[1].stride, plan.bps, 1);
      this._upload(2, view(layout[2].offset, layout[2].stride * cH), cW, cH, layout[2].stride, plan.bps, 1);
    }
    const gl = this.gl, v = frame.visibleRect || { x: 0, y: 0, width: frame.displayWidth, height: frame.displayHeight };
    gl.uniform1i(this.u('srcMode'), 0);
    gl.uniform1i(this.u('uvInterleaved'), plan.nv ? 1 : 0);
    gl.uniform1f(this.u('maxv'), plan.max);
    gl.uniform1i(this.u('fullRange'), frame.colorSpace.fullRange ? 1 : 0);
    gl.uniform4f(this.u('vis'), v.x, v.y, v.width, v.height);
  }

  _float(frame) {
    const gl = this.gl;
    gl.uniform1i(this.u('untagged'), HdrConverter.wants(frame) ? 0 : 1);
    gl.uniform1i(this.u('floatPQ'), this.floatPQ ? 1 : 0);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[3]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, frame.displayWidth, frame.displayHeight, 0, gl.RGBA, gl.HALF_FLOAT, frame);
    const err = gl.getError();
    if (err) throw new Error('WebGL error ' + err);
    gl.uniform1i(this.u('srcMode'), 1);
  }

  /**
   * What the browser's float upload holds: light (1.0 = 203 nits, highlights above 1) or the encoded
   * HDR signal (never above 1). Measured on a real NVIDIA PC (Chrome 158, graphics-card frames): the
   * encoded signal. So for graphics-card frames the signal is assumed, unless values above 1 show up.
   * Returns the largest value in a sample of rows.
   */
  _floatMax(frame) {
    const gl = this.gl;
    this._float(frame);
    if (!gl.getExtension('EXT_color_buffer_float')) return -1;
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.tex[3], 0);
    let mx = -1;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
      const W = frame.displayWidth, H = frame.displayHeight, row = new Float32Array(W * 4);
      for (let i = 0; i < 48; i++) {
        gl.readPixels(0, Math.floor((i + 0.5) * H / 48), W, 1, gl.RGBA, gl.FLOAT, row);
        for (let j = 0; j < row.length; j += 4) mx = Math.max(mx, row[j], row[j + 1], row[j + 2]);
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    while (gl.getError()) {}
    return mx;
  }

  /** Once per film for the float route: light levels or encoded signal? */
  _checkFloat(frame) {
    if (this.floatChecked) return;
    this.floatChecked = true;
    let mx = -1;
    try { mx = this._floatMax(frame); } catch (e) {}
    this.floatPQ = this.forceFloatPQ != null ? this.forceFloatPQ : (frame.format == null && !(mx > 1.02));
    this.log(`frames: browser float upload ${this.floatPQ ? 'holds the encoded HDR signal – decoding it on the page' : 'holds light levels'} (largest value ${mx.toFixed(3)}, frame format ${frame.format})`);
  }

  /** Loads the libplacebo table for the film's peak (the nearest of 1000/2000/4000/10000 nits). */
  async _loadLut() {
    if (this.outPQ) return;
    if (this.look === 'vlc') {
      if (!this._lookLogged) { this._lookLogged = true; this.log('frames: HDR look of VLC (Hable curve, 100-nit white, as VLC 3 on Windows) – Settings can switch to mpv'); }
      return;
    }
    const peaks = [1000, 2000, 4000, 10000];
    const want = peaks.reduce((a, b) => Math.abs(Math.log(b / this.peak)) < Math.abs(Math.log(a / this.peak)) ? b : a);
    if (this.lutPeak === want) return;
    if (!this._lutLoading || this._lutFor !== want) {
      this._lutFor = want;
      this._lutLoading = fetch(new URL(`../luts/hdr_${want}.bin`, import.meta.url)).then(r => { if (!r.ok) throw new Error('HDR table ' + r.status); return r.arrayBuffer(); });
    }
    const data = new Uint8Array(await this._lutLoading);
    const gl = this.gl, N = 65;
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_3D, this.lut);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, N, N, N, 0, gl.RGB, gl.UNSIGNED_BYTE, data);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, p, gl.LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
    this.lutPeak = want;
    this.log(`frames: HDR look from libplacebo (as mpv/VLC), table for ${want} nits (film peak ${this.peak})`);
  }

  /**
   * Once per film: the GPU route (no copying, fast enough for 4K playback) is used if it gives the
   * same picture as the raw pixels; if the browser altered the light levels, the raw pixels are used.
   */
  async _choosePath(frame, plan) {
    this.useRaw = false;
    if (!HdrConverter.wants(frame)) {
      this.log(`frames: the decoder didn't label the frames HDR (colour ${JSON.stringify(frame.colorSpace && frame.colorSpace.toJSON ? frame.colorSpace.toJSON() : frame.colorSpace)}) – treating them as ${this.tf(frame).toUpperCase()} from the file`);
      if (plan) { this.useRaw = true; this.log('frames: using the raw pixels (' + frame.format + ')'); return; }
    }
    if (!plan) { this.log('frames: raw HDR pixels not offered by the browser – using GPU light levels'); return; }
    try {
      const gl = this.gl, w = 192, h = 108;
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      gl.viewport(0, 0, w, h);
      gl.uniform1i(this.u('transfer'), this.tf(frame) === 'hlg' ? 2 : 1);
      gl.uniform1f(this.u('exposure'), 1);
      gl.uniform1i(this.u('look'), this.look === 'vlc' ? 1 : 0);
      if (this.look !== 'vlc') await this._loadLut();
      const read = () => { const px = new Uint8Array(w * h * 4); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
      this._checkFloat(frame);
      await this._raw(frame, plan); const a = read();
      this._float(frame); const b = read();
      let d = 0; const per = [];
      for (let i = 0; i < a.length; i += 4) { const x = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])); per.push(x); d += x; }
      d /= per.length; per.sort((x, y) => x - y);
      const p99 = per[Math.floor(per.length * 0.99)];
      // the GPU route only if it gives the same picture everywhere (it can be off on very saturated colours)
      this.useRaw = d > 3 || p99 > 16;
      this.log(`frames: raw and GPU HDR pictures differ by ${d.toFixed(1)}/255 on average, ${p99}/255 at the most different 1% – using ${this.useRaw ? 'the raw pixels' : 'the GPU route'}`);
    } catch (e) { this.useRaw = false; this.log('frames: HDR route check failed (' + e.message + ')'); }
  }

  /** Converts an HDR VideoFrame to an SDR ImageBitmap of outW x outH (the frame is not closed). */
  async convert(frame, outW, outH) {
    await this._loadLut();
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) { this.lost = true; throw new Error('graphics reset'); }
    const W = outW || frame.displayWidth, H = outH || frame.displayHeight;
    const plan = RAW[frame.format];
    if (this.useRaw == null) await this._choosePath(frame, plan); // uses a small canvas: size it after
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W; this.canvas.height = H;
      if (this.outPQ) {
        // 16-bit float picture where the browser can (no banding); otherwise 8 bits, dithered
        let f16 = false;
        try { if (gl.drawingBufferStorage) { gl.drawingBufferStorage(gl.RGBA16F, W, H); f16 = gl.drawingBufferFormat === gl.RGBA16F; } } catch (e) {}
        while (gl.getError()) {}
        gl.uniform1f(this.u('ditherAmp'), f16 ? 0 : 1 / 255);
        if (this.f16 !== f16) { this.f16 = f16; this.log(`frames: HDR handed over in ${f16 ? '16-bit float' : '8 bits (dithered)'}`); }
      }
    }
    let path = 'GPU light levels';
    if (this.useRaw && plan && !this.rawFailed) {
      try { await this._raw(frame, plan); path = 'raw ' + frame.format; }
      catch (e) { this.rawFailed = true; this.log('frames: raw HDR pixels unavailable (' + e.message + ')'); this._checkFloat(frame); this._float(frame); }
    } else { this._checkFloat(frame); this._float(frame); }
    if (path !== this.path) { this.path = path; this.log(`frames: HDR light read from ${path} (frame format ${frame.format})`); }
    gl.uniform1i(this.u('transfer'), this.tf(frame) === 'hlg' ? 2 : 1);
    gl.uniform1f(this.u('exposure'), this.exposure);
    gl.uniform1i(this.u('look'), this.look === 'vlc' ? 1 : 0);
    gl.viewport(0, 0, W, H);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas.transferToImageBitmap();
  }
}
