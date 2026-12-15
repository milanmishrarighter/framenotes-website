// HDR (HDR10 / PQ and HLG) on an ordinary (SDR) screen, the way video players such as mpv, madVR and
// PotPlayer do it:
//   1. picture -> real light levels (nits)
//        best: the raw 10-bit YCbCr from the decoder -> BT.2020 RGB -> PQ / HLG decoding
//        fallback (frames the browser won't hand over raw, e.g. some hardware-decoded ones): Chrome's
//        floating-point texture upload, which gives extended linear BT.709 with 1.0 = 203 nits
//   2. exposure: reference white (203 nits, ITU-R BT.2408) / brightness slider = SDR white
//   3. highlights: ITU-R BT.2390 EETF roll-off in the PQ domain, from the film's own peak brightness
//      (MaxCLL / mastering display metadata, 1000 nits if unknown) down to SDR white, applied to the
//      brightest channel so hues stay the same
//   4. colours: BT.2020 -> BT.709; colours outside BT.709 are desaturated towards their own
//      luminance (hue kept) instead of being clipped channel by channel
//   5. sRGB encoding for the screen

const VS = `#version 300 es
in vec2 p;
out vec2 uv;
void main() { uv = p * 0.5 + 0.5; uv.y = 1.0 - uv.y; gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
precision highp usampler2D;
in vec2 uv;
out vec4 o;
uniform int srcMode;       // 0 = raw YCbCr planes, 1 = browser float texture (linear BT.709, 1.0 = 203 nits)
uniform usampler2D Y;
uniform usampler2D U;
uniform usampler2D V;
uniform sampler2D F;
uniform int uvInterleaved;
uniform float maxv;
uniform bool fullRange;
uniform int transfer;      // 1 = PQ, 2 = HLG
uniform vec4 vis;          // visible rect (luma pixels)
uniform float white;       // nits shown as SDR white (203 / brightness)
uniform float peak;        // the film's peak brightness (nits)

const float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
float pqEncode(float nits) { float y = pow(max(nits, 0.0) / 10000.0, m1); return pow((c1 + c2 * y) / (1.0 + c3 * y), m2); }
float pqDecode(float e) { float p = pow(clamp(e, 0.0, 1.0), 1.0 / m2); return 10000.0 * pow(max(p - c1, 0.0) / (c2 - c3 * p), 1.0 / m1); }
vec3 pqDecode3(vec3 e) { return vec3(pqDecode(e.r), pqDecode(e.g), pqDecode(e.b)); }
vec3 hlgToNits(vec3 e) {
  e = clamp(e, 0.0, 1.0);
  const float a = 0.17883277, b = 0.28466892, c = 0.55991073;
  vec3 lo = e * e / 3.0;
  vec3 hi = (exp((e - c) / a) + b) / 12.0;
  vec3 s = mix(lo, hi, step(vec3(0.5), e));
  float y = dot(s, vec3(0.2627, 0.6780, 0.0593));
  return 1000.0 * s * pow(max(y, 1e-6), 0.2);
}

// ITU-R BT.2390 EETF: maps source light (nits) so that 'peak' lands on 'white', in the PQ domain
float eetf(float nits) {
  float srcMax = pqEncode(peak);
  float e = pqEncode(nits) / srcMax;
  float maxLum = pqEncode(white) / srcMax;
  if (maxLum >= 1.0) return nits; // nothing in the film is brighter than SDR white
  float ks = 1.5 * maxLum - 0.5;
  if (e > ks) {
    float t = (e - ks) / (1.0 - ks), t2 = t * t, t3 = t2 * t;
    e = (2.0 * t3 - 3.0 * t2 + 1.0) * ks + (t3 - 2.0 * t2 + t) * (1.0 - ks) + (-2.0 * t3 + 3.0 * t2) * maxLum;
  }
  return pqDecode(min(e, 1.0) * srcMax);
}

vec3 toneMap(vec3 nits) {
  float m = max(max(nits.r, nits.g), nits.b);
  if (m <= 0.0) return vec3(0.0);
  return nits * (eetf(m) / m);
}

vec3 gamutClip(vec3 c) { // out-of-gamut: desaturate towards luminance, keeping the hue
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float lo = min(min(c.r, c.g), c.b);
  if (lo < 0.0 && y > 0.0) c = y + (c - y) * (y / (y - lo));
  float hi = max(max(c.r, c.g), c.b);
  if (hi > 1.0) c /= hi;
  return max(c, 0.0);
}

vec3 srgbEncode(vec3 x) { return mix(12.92 * x, 1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), x)); }

const mat3 BT2020_TO_709 = mat3(1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187);

void main() {
  vec3 lin709;
  if (srcMode == 0) {
    ivec2 pc = min(ivec2(vis.xy + uv * vis.zw), textureSize(Y, 0) - 1);
    ivec2 cc = min(pc / 2, textureSize(U, 0) - 1);
    float y = float(texelFetch(Y, pc, 0).r) / maxv;
    float cb, cr;
    if (uvInterleaved == 1) { uvec4 t = texelFetch(U, cc, 0); cb = float(t.r) / maxv; cr = float(t.g) / maxv; }
    else { cb = float(texelFetch(U, cc, 0).r) / maxv; cr = float(texelFetch(V, cc, 0).r) / maxv; }
    if (!fullRange) { y = (y - 16.0 / 255.0) * (255.0 / 219.0); cb = (cb - 128.0 / 255.0) * (255.0 / 224.0); cr = (cr - 128.0 / 255.0) * (255.0 / 224.0); }
    else { cb -= 0.5; cr -= 0.5; }
    vec3 e = clamp(vec3(y + 1.4746 * cr, y - 0.16455 * cb - 0.57135 * cr, y + 1.8814 * cb), 0.0, 1.0); // BT.2020 NCL
    vec3 nits2020 = transfer == 2 ? hlgToNits(e) : pqDecode3(e);
    lin709 = BT2020_TO_709 * (toneMap(nits2020) / white);
  } else {
    vec3 v = texture(F, uv).rgb;
    vec3 a = abs(v);
    vec3 lin = sign(v) * mix(a / 12.92, pow((a + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), a));
    vec3 nits = lin * 203.0;
    float m = max(max(nits.r, nits.g), nits.b);
    lin709 = (m > 0.0 ? nits * (eetf(m) / m) : vec3(0.0)) / white;
  }
  o = vec4(srgbEncode(gamutClip(lin709)), 1.0);
}`;

const RAW = {
  I420P10: { bps: 2, max: 1023, nv: false }, I420P12: { bps: 2, max: 4095, nv: false },
  I420: { bps: 1, max: 255, nv: false }, NV12: { bps: 1, max: 255, nv: true },
};

export class HdrConverter {
  constructor(log) {
    this.log = log || (() => {});
    this.canvas = new OffscreenCanvas(16, 16);
    const gl = this.canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 not available');
    this.gl = gl;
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
    gl.uniform1i(u('Y'), 0); gl.uniform1i(u('U'), 1); gl.uniform1i(u('V'), 2); gl.uniform1i(u('F'), 3);
    this.u = u;
    this.exposure = 1;   // brightness slider
    this.peak = 1000;    // the film's peak (nits)
    this.rawFailed = false;
    this.buffer = null;
    this.path = '';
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
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[3]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, frame.displayWidth, frame.displayHeight, 0, gl.RGBA, gl.HALF_FLOAT, frame);
    const err = gl.getError();
    if (err) throw new Error('WebGL error ' + err);
    gl.uniform1i(this.u('srcMode'), 1);
  }

  /** Converts an HDR VideoFrame to an SDR ImageBitmap of outW x outH (the frame is not closed). */
  async convert(frame, outW, outH) {
    const gl = this.gl;
    const W = outW || frame.displayWidth, H = outH || frame.displayHeight;
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    const plan = RAW[frame.format];
    let path = 'browser light levels';
    if (plan && !this.rawFailed) {
      try { await this._raw(frame, plan); path = 'raw ' + frame.format; }
      catch (e) { this.rawFailed = true; this.log('frames: raw HDR pixels unavailable (' + e.message + ')'); this._float(frame); }
    } else this._float(frame);
    if (path !== this.path) { this.path = path; this.log(`frames: HDR conversion from ${path} (frame format ${frame.format}), film peak ${this.peak} nits`); }
    gl.uniform1i(this.u('transfer'), frame.colorSpace.transfer === 'hlg' ? 2 : 1);
    gl.uniform1f(this.u('white'), 203 / this.exposure);
    gl.uniform1f(this.u('peak'), Math.max(this.peak, 203 / this.exposure + 1));
    gl.viewport(0, 0, W, H);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas.transferToImageBitmap();
  }
}
