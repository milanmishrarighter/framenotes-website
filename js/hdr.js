// HDR (HDR10 / PQ and HLG) to normal brightness, done by the page itself on the GPU.
// The browser's own conversion of HDR frames comes out too dark, so the raw 10-bit picture is read
// from the decoder (YCbCr planes) and converted here: YCbCr -> RGB (BT.2020), PQ/HLG -> light,
// BT.2020 -> BT.709 colours, gentle highlight roll-off, display gamma. Same formula as the Android app.

const VS = `#version 300 es
in vec2 p;
out vec2 uv;
void main() { uv = p * 0.5 + 0.5; uv.y = 1.0 - uv.y; gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
precision highp usampler2D;
in vec2 uv;
out vec4 o;
uniform usampler2D Y;
uniform usampler2D U;
uniform usampler2D V;
uniform int uvInterleaved; // NV12-style: U holds both chroma values
uniform float maxv;        // 1023 for 10-bit, 4095 for 12-bit, 255 for 8-bit
uniform bool fullRange;
uniform int mode;          // 1 = PQ, 2 = HLG
uniform float refWhite;    // nits shown as full white
uniform vec4 vis;          // visible rect x, y, w, h (luma pixels)

vec3 pqToNits(vec3 e) {
  e = clamp(e, 0.0, 1.0);
  vec3 p = pow(e, vec3(1.0 / 78.84375));
  return 10000.0 * pow(max(p - 0.8359375, 0.0) / (18.8515625 - 18.6875 * p), vec3(1.0 / 0.1593017578125));
}
vec3 hlgToNits(vec3 e) {
  e = clamp(e, 0.0, 1.0);
  const float a = 0.17883277, b = 0.28466892, c = 0.55991073;
  vec3 lo = e * e / 3.0;
  vec3 hi = (exp((e - c) / a) + b) / 12.0;
  vec3 s = mix(lo, hi, step(vec3(0.5), e));
  float y = dot(s, vec3(0.2627, 0.6780, 0.0593));
  return 1000.0 * s * pow(max(y, 1e-6), 0.2);
}

void main() {
  ivec2 pc = ivec2(vis.xy + uv * vis.zw);
  pc = min(pc, textureSize(Y, 0) - 1);
  ivec2 cc = min(pc / 2, textureSize(U, 0) - 1);
  float y = float(texelFetch(Y, pc, 0).r) / maxv;
  float cb, cr;
  if (uvInterleaved == 1) { uvec4 t = texelFetch(U, cc, 0); cb = float(t.r) / maxv; cr = float(t.g) / maxv; }
  else { cb = float(texelFetch(U, cc, 0).r) / maxv; cr = float(texelFetch(V, cc, 0).r) / maxv; }
  if (!fullRange) { y = (y - 16.0 / 255.0) * (255.0 / 219.0); cb = (cb - 128.0 / 255.0) * (255.0 / 224.0); cr = (cr - 128.0 / 255.0) * (255.0 / 224.0); }
  else { cb -= 0.5; cr -= 0.5; }
  // BT.2020 non-constant luminance
  vec3 e = vec3(y + 1.4746 * cr, y - 0.16455 * cb - 0.57135 * cr, y + 1.8814 * cb);
  vec3 nits = mode == 2 ? hlgToNits(e) : pqToNits(e);
  vec3 x = nits / refWhite;
  x = mat3(1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187) * x; // BT.2020 -> BT.709
  x = max(x, 0.0);
  float m = max(max(x.r, x.g), x.b);
  const float k = 0.7;
  if (m > k) { float over = m - k; x *= (k + (1.0 - k) * over / (over + (1.0 - k))) / m; }
  o = vec4(pow(x, vec3(1.0 / 2.2)), 1.0);
}`;

export class HdrConverter {
  constructor(log) {
    this.log = log || (() => {});
    this.canvas = new OffscreenCanvas(16, 16);
    const gl = this.canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('WebGL2 not available');
    this.gl = gl;
    const sh = (t, src) => { const s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    this.pr = pr;
    gl.useProgram(pr);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.tex = [0, 1, 2].map(i => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t); for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST); return t; });
    gl.uniform1i(gl.getUniformLocation(pr, 'Y'), 0);
    gl.uniform1i(gl.getUniformLocation(pr, 'U'), 1);
    gl.uniform1i(gl.getUniformLocation(pr, 'V'), 2);
    this.u = n => gl.getUniformLocation(pr, n);
    this.refWhite = 100;
    this.buffer = null;
  }

  /** True if this frame can be converted here (HDR, in a format whose pixels can be read). */
  static wants(frame) {
    const t = frame.colorSpace && frame.colorSpace.transfer;
    return t === 'pq' || t === 'hlg';
  }

  _upload(unit, data, w, h, stride, bytesPerSample, channels) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[unit]);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, stride / (bytesPerSample * channels));
    const two = bytesPerSample === 2;
    const fmt = channels === 2 ? (two ? gl.RG16UI : gl.RG8UI) : (two ? gl.R16UI : gl.R8UI);
    const ext = channels === 2 ? gl.RG_INTEGER : gl.RED_INTEGER;
    const type = two ? gl.UNSIGNED_SHORT : gl.UNSIGNED_BYTE;
    gl.texImage2D(gl.TEXTURE_2D, 0, fmt, w, h, 0, ext, type, data);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  }

  /** Converts an HDR VideoFrame to a normal-brightness ImageBitmap (the frame is not closed). */
  async convert(frame) {
    const fmt = frame.format;
    const plan = {
      I420P10: { bps: 2, max: 1023, nv: false }, I420P12: { bps: 2, max: 4095, nv: false },
      I420: { bps: 1, max: 255, nv: false }, NV12: { bps: 1, max: 255, nv: true },
    }[fmt];
    if (!plan) throw new Error('frame format ' + fmt + ' not readable');
    const size = frame.allocationSize();
    if (!this.buffer || this.buffer.byteLength < size) this.buffer = new ArrayBuffer(size);
    const layout = await frame.copyTo(this.buffer);
    const gl = this.gl;
    const cw = frame.codedWidth, ch = frame.codedHeight;
    const v = frame.visibleRect || { x: 0, y: 0, width: frame.displayWidth, height: frame.displayHeight };
    const W = v.width, H = v.height;
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    const view = (off, bytes) => plan.bps === 2 ? new Uint16Array(this.buffer, off, bytes / 2) : new Uint8Array(this.buffer, off, bytes);
    const cH = Math.ceil(ch / 2), cW = Math.ceil(cw / 2);
    this._upload(0, view(layout[0].offset, layout[0].stride * ch), cw, ch, layout[0].stride, plan.bps, 1);
    if (plan.nv) {
      this._upload(1, view(layout[1].offset, layout[1].stride * cH), cW, cH, layout[1].stride, plan.bps, 2);
      this._upload(2, view(layout[1].offset, layout[1].stride), 1, 1, layout[1].stride, plan.bps, 1); // unused
    } else {
      this._upload(1, view(layout[1].offset, layout[1].stride * cH), cW, cH, layout[1].stride, plan.bps, 1);
      this._upload(2, view(layout[2].offset, layout[2].stride * cH), cW, cH, layout[2].stride, plan.bps, 1);
    }
    gl.viewport(0, 0, W, H);
    gl.uniform1i(this.u('uvInterleaved'), plan.nv ? 1 : 0);
    gl.uniform1f(this.u('maxv'), plan.max);
    gl.uniform1i(this.u('fullRange'), frame.colorSpace.fullRange ? 1 : 0);
    gl.uniform1i(this.u('mode'), frame.colorSpace.transfer === 'hlg' ? 2 : 1);
    gl.uniform1f(this.u('refWhite'), this.refWhite);
    gl.uniform4f(this.u('vis'), v.x, v.y, W, H);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas.transferToImageBitmap();
  }
}
