// Decodes audio formats browsers can't (AC3, E-AC3, DTS, TrueHD…) with FFmpeg compiled to WebAssembly.
// Input: a run of raw audio frames; output: 48 kHz stereo float PCM.
// FFmpeg core 0.12.10 (@ffmpeg/core), shipped with the site
const BASE = new URL('../vendor/ffmpeg/', self.location.href).href;
let core = null;
let loading = null;

async function load() {
  importScripts(BASE + 'ffmpeg-core.js');
  // eslint-disable-next-line no-undef
  const urls = btoa(JSON.stringify({ wasmURL: BASE + 'ffmpeg-core.wasm', workerURL: '' }));
  core = await createFFmpegCore({ mainScriptUrlOrBlob: BASE + 'ffmpeg-core.js#' + urls });
  core.setLogger(() => {});
}

self.onmessage = async e => {
  const { id, format, data } = e.data;
  try {
    if (!core) { loading = loading || load(); await loading; }
    core.FS.writeFile('in', data);
    core.exec('-f', format, '-i', 'in', '-ac', '2', '-ar', '48000', '-f', 'f32le', 'out');
    let out;
    try { out = core.FS.readFile('out'); } catch (x) { out = new Uint8Array(0); }
    try { core.FS.unlink('in'); } catch (x) {}
    try { core.FS.unlink('out'); } catch (x) {}
    core.reset();
    self.postMessage({ id, pcm: out.buffer }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
