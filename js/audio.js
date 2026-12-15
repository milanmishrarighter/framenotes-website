// Sound: decodes the chosen audio track in chunks around the playhead and schedules it on the
// AudioContext clock. While playing, the picture follows this clock.

// FFmpeg (WebAssembly) wears out: after ~150 pieces its worker crashes, and the page would then wait
// for sound forever. So a fresh worker takes over every FF_RECYCLE pieces, and a worker that errors
// or doesn't answer in time is thrown away (the piece is retried on a new one).
const FF_RECYCLE = 40, FF_TIMEOUT = 15000;
let ffWorker = null, ffUses = 0, ffSeq = 0;
const ffWaiters = new Map();
function ffKill(why) {
  if (ffWorker) { try { ffWorker.terminate(); } catch (e) {} ffWorker = null; }
  for (const w of ffWaiters.values()) { clearTimeout(w.timer); w.reject(new Error(why)); }
  ffWaiters.clear();
}
function ffmpegDecode(format, data) {
  if (ffWorker && ffUses >= FF_RECYCLE && !ffWaiters.size) ffKill('recycled');
  if (!ffWorker) {
    const w = ffWorker = new Worker(new URL('./ffworker.js', import.meta.url));
    ffUses = 0;
    w.onmessage = e => {
      const x = ffWaiters.get(e.data.id); ffWaiters.delete(e.data.id);
      if (!x) return;
      clearTimeout(x.timer);
      if (e.data.error) { if (/abort|memory|unreachable|RuntimeError/i.test(e.data.error) && ffWorker === w) ffKill('FFmpeg crashed'); x.reject(new Error(e.data.error)); }
      else if (!e.data.pcm.byteLength && e.data.log) x.reject(new Error('FFmpeg: ' + e.data.log));
      else x.resolve(new Float32Array(e.data.pcm));
    };
    w.onerror = e => { if (ffWorker === w) ffKill('FFmpeg worker crashed' + (e && e.message ? ': ' + e.message : '')); };
  }
  ffUses++;
  const id = ++ffSeq, w = ffWorker;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (ffWaiters.has(id) && ffWorker === w) ffKill('FFmpeg did not answer'); }, FF_TIMEOUT);
    ffWaiters.set(id, { resolve, reject, timer });
    w.postMessage({ id, format, data }, [data.buffer]);
  });
}

function timeout(promise, ms, what) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' took too long')), ms); })]).finally(() => clearTimeout(t));
}

function downmix(planes) {
  const n = planes[0].length;
  if (planes.length === 1) return [planes[0], planes[0]];
  if (planes.length === 2) return planes;
  // assume WAV order: L R C LFE SL SR (BL BR)
  const L = new Float32Array(n), R = new Float32Array(n);
  const [l, r, c, , sl, sr, bl, br] = planes;
  const k = 0.7071;
  for (let i = 0; i < n; i++) {
    let a = l[i] + (c ? k * c[i] : 0) + (sl ? k * sl[i] : 0) + (bl ? k * bl[i] : 0);
    let b = r[i] + (c ? k * c[i] : 0) + (sr ? k * sr[i] : 0) + (br ? k * br[i] : 0);
    L[i] = a * 0.5; R[i] = b * 0.5;
  }
  return [L, R];
}

export class AudioPlayer {
  constructor(media, log) {
    this.m = media;
    this.log = log || (() => {});
    this.ctx = null;
    this.track = null;
    this.gen = 0;
    this.sources = [];
    this.started = false;
    this.volume = 1;
    const def = media.audioTracks.find(t => t.flagDefault && (t.how.webcodecs || t.how.ffmpeg || t.how.pcm)) ||
      media.audioTracks.find(t => t.how.webcodecs || t.how.ffmpeg || t.how.pcm);
    if (def) this.select(def.id);
  }

  get available() { return !!this.track; }

  select(id) {
    this.stop();
    this.track = this.m.audioTracks.find(t => t.id === id) || null;
    this.wc = null;
    if (this.decoder) { try { this.decoder.close(); } catch (e) {} this.decoder = null; }
    if (this.track) this.log('sound: ' + this.track.label);
  }

  async _webcodecsOk() {
    if (this.wc != null) return this.wc;
    const cfg = this.track.how.webcodecs;
    if (!cfg) return (this.wc = false);
    try { this.wc = !!(await AudioDecoder.isConfigSupported(cfg)).supported; } catch (e) { this.wc = false; }
    if (!this.wc) this.log('sound: browser can\'t decode ' + cfg.codec + ', using FFmpeg');
    return this.wc;
  }

  /** Decodes packets to stereo PCM: { startUs, rate, L, R }. */
  async _decode(packets) {
    const how = this.track.how;
    const startUs = packets[0].ptsUs;
    if (await this._webcodecsOk()) {
      const planesOut = [];
      let rate = 48000;
      if (!this.decoder || this.decoder.state === 'closed' || this.needReset) {
        if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
        this.decoder = new AudioDecoder({ output: d => this._out && this._out(d), error: e => this.log('sound: ' + e.message) });
        this.decoder.configure(how.webcodecs);
        this.needReset = false;
      }
      let firstTs = null;
      this._out = d => {
        if (firstTs == null) firstTs = d.timestamp;
        rate = d.sampleRate;
        const ch = [];
        for (let i = 0; i < d.numberOfChannels; i++) { const a = new Float32Array(d.numberOfFrames); d.copyTo(a, { planeIndex: i, format: 'f32-planar' }); ch.push(a); }
        planesOut.push(downmix(ch));
        d.close();
      };
      for (const p of packets) this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.ptsUs, data: p.data }));
      await this.decoder.flush();
      const n = planesOut.reduce((a, c) => a + c[0].length, 0);
      const L = new Float32Array(n), R = new Float32Array(n);
      let o = 0; for (const [l, r] of planesOut) { L.set(l, o); R.set(r, o); o += l.length; }
      return { startUs: firstTs != null ? firstTs : startUs, rate, L, R };
    }
    if (how.ffmpeg && how.ffmpeg !== 'aac-raw') {
      const total = packets.reduce((a, p) => a + p.data.length, 0);
      const buf = new Uint8Array(total);
      let o = 0; for (const p of packets) { buf.set(p.data, o); o += p.data.length; }
      const pcm = await ffmpegDecode(how.ffmpeg, buf);
      const n = pcm.length >> 1;
      const L = new Float32Array(n), R = new Float32Array(n);
      for (let i = 0; i < n; i++) { L[i] = pcm[2 * i]; R[i] = pcm[2 * i + 1]; }
      // the decoder may skip frames before its first sync point, so time the sound from its end
      const last = packets[packets.length - 1];
      const step = packets.length > 1 ? (last.ptsUs - packets[0].ptsUs) / (packets.length - 1) : 0;
      const endUs = last.ptsUs + (last.durUs || step);
      return { startUs: Math.min(startUs + 1e6, endUs - n * 1e6 / 48000), rate: 48000, L, R };
    }
    if (how.pcm) {
      const t = this.track.track, ch = t.channels || 2, bits = how.pcm.bits, bps = bits / 8;
      const total = packets.reduce((a, p) => a + p.data.length, 0);
      const n = Math.floor(total / (bps * ch));
      const planes = Array.from({ length: ch }, () => new Float32Array(n));
      let s = 0;
      for (const p of packets) {
        const dv = new DataView(p.data.buffer, p.data.byteOffset, p.data.byteLength);
        for (let i = 0; i + bps * ch <= p.data.length; i += bps * ch, s++) for (let c = 0; c < ch; c++) {
          const off = i + c * bps;
          let v;
          if (how.pcm.float) v = bits === 64 ? dv.getFloat64(off, !how.pcm.big) : dv.getFloat32(off, !how.pcm.big);
          else if (bits === 16) v = dv.getInt16(off, !how.pcm.big) / 32768;
          else if (bits === 24) { const b0 = p.data[off], b1 = p.data[off + 1], b2 = p.data[off + 2]; let x = how.pcm.big ? (b0 << 16) | (b1 << 8) | b2 : (b2 << 16) | (b1 << 8) | b0; if (x & 0x800000) x -= 0x1000000; v = x / 8388608; }
          else if (bits === 32) v = dv.getInt32(off, !how.pcm.big) / 2147483648;
          else v = (p.data[off] - 128) / 128;
          planes[c][s] = v;
        }
      }
      const [L, R] = downmix(planes);
      return { startUs, rate: Math.round(t.sampleRate || 48000), L, R };
    }
    throw new Error('This audio format can\'t be played');
  }

  /** Loads the FFmpeg decoder ahead of time if this track needs it. */
  warmUp() {
    if (this.track && !this.track.how.webcodecs && this.track.how.ffmpeg) ffmpegDecode('ac3', new Uint8Array(1)).catch(() => {});
  }

  /** Start sound at media time fromUs. nowUs() tells where the picture is if the sound is late. */
  async play(fromUs, rate = 1, nowUs = null) {
    this.stop();
    if (!this.track) return;
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'playback' }); this.gain = this.ctx.createGain(); this.gain.connect(this.ctx.destination);
      this.ctx.onstatechange = () => { if (this.playingWanted && this.ctx.state !== 'running' && this.ctx.state !== 'closed') { this.log('sound: output ' + this.ctx.state + ', resuming'); this.ctx.resume().catch(() => {}); } };
    }
    this.gain.gain.value = this.volume;
    this.playingWanted = true;
    await this.ctx.resume();
    const gen = ++this.gen;
    this.rate = rate;
    this.started = false;
    this.mediaStartUs = fromUs;
    this.needReset = true;
    await this._webcodecsOk();
    if (gen !== this.gen) return;
    this.playAt = performance.now();
    this.lastFed = performance.now();
    this.scheduledUntil = fromUs;
    this.nowUs = nowUs;
    clearInterval(this.dog);
    this.dog = setInterval(() => this._watch(), 1000);
    this._feed(gen, fromUs, nowUs);
  }

  /**
   * Watchdog: whatever goes wrong underneath (a decoder that hangs or crashes, a file read that stalls),
   * if the sound has run dry while the film is playing, the feeding starts again where the film is.
   */
  _watch() {
    if (!this.playingWanted || !this.ctx) return;
    if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') this.ctx.resume().catch(() => {});
    const quietMs = performance.now() - this.lastFed;
    let atUs;
    if (this.started) {
      atUs = this.clock();
      if (atUs >= this.m.durationUs - 500000) return;
      if (!(atUs > this.scheduledUntil + 250000 && quietMs > 2000)) return;
    } else {
      if (performance.now() - this.playAt < 4000 || quietMs < 4000) return;
      atUs = this.nowUs ? this.nowUs() : this.mediaStartUs;
    }
    this.restarts = (this.restarts || 0) + 1;
    this.log('sound: ran dry at ' + (atUs / 1e6).toFixed(1) + ' s, restarting it (' + this.restarts + ')');
    if (!this.wc) ffKill('restart');
    this.needReset = true;
    const gen = ++this.gen;
    this.lastFed = performance.now();
    this.scheduledUntil = atUs;
    this._feed(gen, atUs, this.nowUs);
  }

  async _feed(gen, fromUs, nowUs) {
    // formats decoded by FFmpeg in pieces (TrueHD, DTS…) need a little of the previous piece to find
    // their sync point again; that overlap is decoded and then trimmed off
    const rate = this.rate;
    const overlapUs = this.wc ? 0 : 400000;
    let nextUs = fromUs, lastPts = -Infinity, scheduledUntil = fromUs, tail = [], failures = 0;
    while (gen === this.gen) {
      const now = this.clock();
      if (this.started && scheduledUntil - now > 3e6) { await new Promise(r => setTimeout(r, 150)); continue; }
      const chunkMs = this.started ? 2500 : 700; // a short first piece: sound starts sooner
      let fresh;
      try { fresh = (await timeout(this.m.audioPackets(this.track.id, nextUs, nextUs + chunkMs * 1000), 10000, 'reading sound')).filter(p => p.ptsUs > lastPts); }
      catch (e) { if (gen !== this.gen) return; this.log('sound: read failed ' + e.message); await new Promise(r => setTimeout(r, 300)); continue; }
      if (gen !== this.gen) return;
      if (!fresh.length) { if (nextUs >= this.m.durationUs) return; nextUs += chunkMs * 1000; continue; }
      const firstNew = fresh[0].ptsUs;
      lastPts = fresh[fresh.length - 1].ptsUs;
      const packets = overlapUs ? [...tail, ...fresh] : fresh;
      tail = overlapUs ? packets.filter(p => p.ptsUs >= lastPts - overlapUs) : [];
      nextUs = lastPts + 1;
      let pcm;
      try { pcm = await timeout(this._decode(packets), 12000, 'decoding sound'); failures = 0; }
      catch (e) {
        if (gen !== this.gen) return;
        // one bad piece must not silence the rest of the film: skip it and carry on (on a fresh decoder)
        this.log('sound: a piece could not be decoded (' + e.message + ')');
        this.needReset = true;
        if (!this.wc) ffKill('after a failed piece');
        if (++failures >= 8) { this.log('sound: giving up on this track'); this.playingWanted = false; return; }
        continue;
      }
      if (gen !== this.gen) return;
      const n = pcm.L.length;
      if (!n) continue;
      const buf = this.ctx.createBuffer(2, n, pcm.rate);
      buf.copyToChannel(pcm.L, 0); buf.copyToChannel(pcm.R, 1);
      const chunkEndUs = pcm.startUs + n * 1e6 / pcm.rate;
      if (!this.started) {
        // late (decoder loading…): join the picture where it is now rather than holding it back
        if (nowUs) { const at = nowUs(); if (at != null && at > this.mediaStartUs + 150000) this.mediaStartUs = at; }
        this.startCtx = this.ctx.currentTime + 0.06;
        this.started = true;
      }
      const segStart = Math.max(pcm.startUs, this.mediaStartUs, overlapUs ? firstNew : -Infinity, scheduledUntil > fromUs ? scheduledUntil - 2000 : -Infinity);
      let offset = (segStart - pcm.startUs) / 1e6;
      let when = this.startCtx + (segStart - this.mediaStartUs) / 1e6 / rate;
      const ahead = this.ctx.currentTime;
      if (when < ahead) { offset += (ahead - when) * rate; when = ahead; }
      if (offset < buf.duration) {
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.playbackRate.value = rate;
        src.connect(this.gain);
        src.start(when, offset);
        this.sources.push(src);
        src.onended = () => { const i = this.sources.indexOf(src); if (i >= 0) this.sources.splice(i, 1); };
      }
      scheduledUntil = Math.max(scheduledUntil, chunkEndUs);
      this.scheduledUntil = scheduledUntil;
      this.lastFed = performance.now();
    }
  }

  /** Media time being heard (µs), or null before sound has started. */
  clock() {
    if (!this.started || !this.ctx) return null;
    const lat = (this.ctx.outputLatency || this.ctx.baseLatency || 0);
    const t = this.ctx.currentTime - lat - this.startCtx;
    return this.mediaStartUs + Math.max(0, t) * 1e6 * this.rate;
  }

  stop() {
    this.gen++;
    this.playingWanted = false;
    clearInterval(this.dog);
    this.started = false;
    for (const s of this.sources) { try { s.stop(); } catch (e) {} }
    this.sources = [];
  }

  setVolume(v) { this.volume = v; if (this.gain) this.gain.gain.value = v; }

  close() { this.stop(); if (this.ctx) this.ctx.close(); if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); }
}
