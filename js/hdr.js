// HDR (HDR10 / PQ and HLG) to normal brightness, done by the page on the GPU.
//
// The browser's own conversion of HDR frames to ordinary pictures comes out much too dark. But when a
// frame is uploaded into a floating-point WebGL texture, Chrome hands over the real light levels:
// extended-sRGB values where 1.0 = 203 nits (HDR reference white) and brighter parts go above 1.0,
// already in BT.709 colours. That works for every frame, including ones decoded by the graphics
// card. From there the same tone mapping as the Android app is applied: light / reference white,
// a gentle roll-off of highlights towards white, display gamma.

const VS = `#version 300 es
in vec2 p;
out vec2 uv;
void main() { uv = p * 0.5 + 0.5; uv.y = 1.0 - uv.y; gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 o;
uniform sampler2D src;
uniform float scale;   // 203 / reference white
vec3 toLinear(vec3 v) { // extended sRGB (sign-preserving)
  vec3 a = abs(v);
  vec3 l = mix(a / 12.92, pow((a + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), a));
  return sign(v) * l;
}
void main() {
  vec3 x = max(toLinear(texture(src, uv).rgb) * scale, 0.0);
  float m = max(max(x.r, x.g), x.b);
  const float k = 0.7;
  if (m > k) { float over = m - k; x *= (k + (1.0 - k) * over / (over + (1.0 - k))) / m; }
  o = vec4(pow(x, vec3(1.0 / 2.2)), 1.0);
}`;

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
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(pr, 'src'), 0);
    this.uScale = gl.getUniformLocation(pr, 'scale');
    this.refWhite = 100;
  }

  static wants(frame) {
    const t = frame.colorSpace && frame.colorSpace.transfer;
    return t === 'pq' || t === 'hlg';
  }

  /** Converts an HDR VideoFrame to a normal-brightness ImageBitmap (the frame is not closed). */
  async convert(frame, outW, outH) {
    const gl = this.gl;
    const W = outW || frame.displayWidth, H = outH || frame.displayHeight;
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, frame.displayWidth, frame.displayHeight, 0, gl.RGBA, gl.HALF_FLOAT, frame);
    const err = gl.getError();
    if (err) throw new Error('WebGL error ' + err);
    gl.viewport(0, 0, W, H);
    gl.uniform1f(this.uScale, 203 / this.refWhite);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return this.canvas.transferToImageBitmap();
  }
}
