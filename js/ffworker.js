// Decodes audio formats browsers can't (AC3, E-AC3, DTS, TrueHD…) with FFmpeg compiled to WebAssembly.
// Input: a run of raw audio frames; output: 48 kHz stereo float PCM.
// FFmpeg core 0.12.10 (@ffmpeg/core), shipped with the site
const BASE = new URL('../vendor/ffmpeg/', self.location.href).href;
let core = null;
let loading = null;
const logs = [];

async function load() {
  importScripts(BASE + 'ffmpeg-core.js');
  // eslint-disable-next-line no-undef
  const urls = btoa(JSON.stringify({ wasmURL: BASE + 'ffmpeg-core.wasm', workerURL: '' }));
  core = await createFFmpegCore({ mainScriptUrlOrBlob: BASE + 'ffmpeg-core.js#' + urls });
  core.setLogger(({ message }) => { logs.push(message); if (logs.length > 40) logs.shift(); });
}

self.onmessage = async e => {
  const { id, format, data } = e.data;
  try {
    if (!core) { loading = loading || load(); await loading; }
    logs.length = 0;
    core.FS.writeFile('in', data);
    core.exec('-f', format, '-i', 'in', '-ac', '2', '-ar', '48000', '-f', 'f32le', 'out');
    let out;
    try { out = core.FS.readFile('out'); } catch (x) { out = new Uint8Array(0); }
    try { core.FS.unlink('in'); } catch (x) {}
    try { core.FS.unlink('out'); } catch (x) {}
    core.reset();
    // nothing came out: pass FFmpeg's last words on, so the page can say why
    self.postMessage({ id, pcm: out.buffer, log: out.length ? '' : logs.slice(-12).join(' | ') }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
