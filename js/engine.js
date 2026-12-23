// The video engine, built like an editing app's viewer (same design as the Android app):
// the browser's hardware decoder (WebCodecs) fills a frame cache around the current frame, in the
// direction you are heading; what is on screen is always a cached frame, in every mode.

import { HdrConverter } from './hdr.js';
import { Settings } from './store.js';
import { snapFps } from './source.js';

const PAUSED = 'paused', PLAY = 'play', FWD = 'fwd', BACK = 'back';

export class FrameEngine {
  constructor(media, { budgetBytes, log, onShown, onSharp, targetWidth, hdrScreen }) {
    this.m = media;
    this.hdrOut = hdrScreen || null; // HDR screen: HDR films stay HDR (hdrout.js)
    this.log = log || (() => {});
    this.onShown = onShown || (() => {});
    this.fps = media.fps;
    this.firstPtsUs = media.firstPtsUs;
    this.totalFrames = media.durationUs ? Math.max(1, Math.floor((media.durationUs - this.firstPtsUs) * this.fps / 1e6)) : Infinity;
    // frames are cached at the size the picture is shown (a 4K frame on a 2K-wide view needs a quarter
    // of the memory); a full-size copy of the frame on screen is made when zooming in while paused
    const dw = media.displayWidth || media.width, dh = media.displayHeight || media.height;
    // …and small enough for a useful number of frames: rewinding needs seconds of them, because the
    // decoder only goes forwards from keyframes that can be 10 s apart. Paused, the frame on screen is
    // replaced by a full-size copy.
    const fits = Math.sqrt(budgetBytes / (150 * 4) * dw / dh);
    const tw = Math.min(dw, Math.max(960, Math.round(Math.min(targetWidth || dw, Math.max(1600, fits)))));
    this.cacheW = tw; this.cacheH = Math.max(2, Math.round(tw * dh / dw));
    this.fullW = dw; this.fullH = dh;
    this.onSharp = onSharp || (() => {});
    this.sharp = null; this.sharpWant = -1;
    this.frameBytes = this.cacheW * this.cacheH * 4;
    this.maxFrames = Math.max(24, Math.min(1500, Math.floor(budgetBytes / this.frameBytes)));
    this.cache = new Map(); // frame -> ImageBitmap
    this.holes = new Set();
    this.failures = new Map();
    this.mode = PAUSED;
    this.focus = 0;
    this.shown = -1;
    this.urgent = -1;
    this.urgentApprox = false;
    this.gen = 0;
    this.closed = false;
    this.nextOut = -1;
    this.cursor = null;
    this.keyUs = -Infinity;
    this.lastOut = -1;
    this.job = null;
    this.pendingBitmaps = 0;
    this.making = new Set(); // frames being turned into pictures right now
    this.jumpTo = -1;
    this.clock = null; // () => media µs or null, while playing
    this._wake = null;
    this.decoder = null;
    this._makeDecoder();
    this.log(`frames: ${media.decoderConfig.codec} ${media.width}x${media.height}${media.hdr ? ' HDR' : ''}, cache up to ${this.maxFrames} frames at ${this.cacheW}x${this.cacheH}`);
    this._loop();
  }

  _makeDecoder() {
    if (this.decoder && this.decoder.state !== 'closed') try { this.decoder.close(); } catch (e) {}
    this.decoder = new VideoDecoder({
      output: f => this._output(f),
      error: e => {
        this.log('frames: decoder error ' + e.message);
        // nothing came out since starting at this keyframe: the decoder can't start there (some open-GOP
        // keyframes) – next time start at the keyframe before it
        if (this.startKeyUs != null && !this.outSinceStart) { (this.badKeys = this.badKeys || new Set()).add(this.startKeyUs); this.log(`frames: can't start decoding at ${(this.startKeyUs / 1e6).toFixed(2)} s – will start a keyframe earlier`); }
        this.decoderBroken = true; this.nextOut = -1; this.cursor = null;
        this.errors = (this.errors || 0) + 1;
        if (this.errors > 5 && this.onFatal) this.onFatal(e.message);
        this._signal();
      },
    });
    this.decoder.configure(this.m.decoderConfig);
    this.decoderBroken = false;
  }

  frameOf(us) { return Math.max(0, Math.round((us - this.firstPtsUs) * this.fps / 1e6)); }
  usOf(frame) { return this.firstPtsUs + Math.round(frame * 1e6 / this.fps); }
  clamp(f) { return Math.max(0, Math.min(f, this.totalFrames - 1)); }

  /**
   * The frame rate the file states (or that was guessed from a few timestamps) can be wrong; the
   * frames the decoder hands out, one after another, show the real one. Two measurements in a row
   * that disagree by more than 3% call onFpsWrong(measured).
   */
  _probeFps(ts) {
    const last = this.probeLast; this.probeLast = ts;
    if (last == null || ts <= last) return;
    const d = ts - last;
    const pr = this.probe = this.probe || { d: [] };
    pr.d.push(d);
    (this.recentDeltas = this.recentDeltas || []).push(Math.round(d)); if (this.recentDeltas.length > 64) this.recentDeltas.shift();
    if (pr.d.length < 48) return;
    const v = pr.d.slice().sort((a, b) => a - b), med = v[v.length >> 1];
    const ok = pr.d.filter(x => x > med * 0.5 && x < med * 1.5);
    pr.d = [];
    if (ok.length < 40) return; // too uneven to tell (variable frame rate)
    const fps = snapFps(1e6 * ok.length / ok.reduce((a, b) => a + b, 0));
    this.measuredFps = fps;
    if (Math.abs(fps - this.fps) / this.fps < 0.03 || fps < 5 || fps > 300) { pr.wrong = 0; return; }
    pr.wrong = (pr.wrong || 0) + 1;
    if (pr.wrong >= 2 && this.onFpsWrong && !this.fpsFixed) {
      this.fpsFixed = true;
      this.log(`frames: the frames come ${fps.toFixed(3)} per second, not ${this.fps.toFixed(3)} – frame rate corrected`);
      const at = this.urgent >= 0 ? this.urgent : this.focus; // where the picture is going, in old frame numbers
      setTimeout(() => this.onFpsWrong(fps, at), 0);
    }
  }

  /** Timing details for picture reports. */
  timing() {
    return { firstPtsUs: this.firstPtsUs, startPtsUs: this.m.startPtsUs, slots: this.maxFrames, fps: this.fps, measuredFps: this.measuredFps || null, keyframeStretchFrames: this.gopFrames || null, holesNearby: [...this.holes].filter(h => Math.abs(h - this.shown) < 200).slice(0, 40),
      cachedNearby: [...this.cache.keys()].filter(k => Math.abs(k - this.shown) < 30).sort((a, b) => a - b), recentFrameGapsUs: this.recentDeltas || [], badKeyframesS: [...(this.badKeys || [])].map(u => +(u / 1e6).toFixed(3)), stride: this.stride || 1 };
  }

  setFps(f) {
    if (!f || Math.abs(f - this.fps) < 1e-9) return;
    this.fps = f;
    this.firstPtsUs = this.m.firstPtsFor ? this.m.firstPtsFor(f) : this.firstPtsUs;
    this.totalFrames = this.m.durationUs ? Math.max(1, Math.floor((this.m.durationUs - this.firstPtsUs) * f / 1e6)) : Infinity;
    for (const b of this.cache.values()) b.close();
    this.cache.clear(); this.holes.clear(); this.failures.clear(); this.nextOut = -1;
    // the decoder's position is counted in frame numbers too: start again from a keyframe
    this.cursor = null; this.lastOut = -1; this.runFrom = null; this.probeLast = null;
    this.shown = -1;
    this.gen++; this._signal();
  }

  // ------------------------------------------------------------------ cache

  isCached(f) { return this.cache.has(f); }

  _store(f, bmp) {
    if (this.cache.has(f)) { this.cache.get(f).close(); this.cache.set(f, bmp); return true; }
    if (this.cache.size >= this.maxFrames) {
      let far = -1, farDist = -1;
      for (const k of this.cache.keys()) {
        if (k === this.shown) continue;
        const d = this._dist(k);
        if (d > farDist) { farDist = d; far = k; }
      }
      if (far < 0 || this._dist(f) >= farDist) { bmp.close(); return false; }
      this.cache.get(far).close(); this.cache.delete(far);
    }
    this.cache.set(f, bmp);
    return true;
  }

  /** How far a cached frame is from where the picture is going: frames already passed count 3× while moving. */
  _dist(k) {
    const d = k - this.focus;
    if (this.mode === PLAY || this.mode === FWD) return d < 0 ? -d * 3 : d;
    if (this.mode === BACK) return d > 0 ? d * 3 : -d;
    return Math.abs(d);
  }

  /** Draws frame f now if cached. */
  showNow(f) {
    const b = this.cache.get(f);
    if (!b) return false;
    if (this.placeholder && this.placeholder !== b) { this.placeholder.close(); this.placeholder = null; }
    this.shown = f;
    this.onShown(f, b);
    return true;
  }

  get bitmap() { return this.cache.get(this.shown) || this.placeholder || null; }

  /** True once HDR frames are being converted by the page (the brightness slider then works inside the conversion). */
  get isHdr() { return !!this.hdr; }

  /** HDR exposure (brightness slider): rebuilds the cached frames, keeping the picture up meanwhile. */
  setExposure(v) {
    this.exposure = v;
    if (this.hdr && this.hdr === this.hdrOut) return; // applied when drawing: nothing to rebuild
    if (!this.hdr || Math.abs(this.hdr.exposure - v) < 1e-6) return;
    this.hdr.exposure = v;
    const keep = this.shown;
    if (this.placeholder && this.placeholder !== this.cache.get(keep)) this.placeholder.close();
    this.placeholder = this.cache.get(keep) || null;
    for (const [k, b] of this.cache) if (b !== this.placeholder) b.close();
    this.cache.clear();
    if (this.sharp) { this.sharp.bmp.close(); this.sharp = null; }
    this.nextOut = -1; this.cursor = null;
    if (keep >= 0) this._want(keep, false);
  }

  /** Throws away every cached picture and makes the one on screen again (after a graphics reset). */
  _rebuild() {
    if (this.closed) return;
    const keep = this.shown;
    if (this.placeholder) { this.placeholder.close(); this.placeholder = null; }
    for (const b of this.cache.values()) b.close();
    this.cache.clear();
    if (this.sharp) { this.sharp.bmp.close(); this.sharp = null; }
    this.nextOut = -1; this.cursor = null;
    if (keep >= 0) this._want(keep, false);
  }

  /** True when cached frames are HDR for the HDR screen (drawn by the player through hdrout.js). */
  get hdrScreen() { return this.hdr && this.hdr === this.hdrOut ? this.hdrOut : null; }

  /** HDR output stopped working: rebuild the frames as ordinary tone-mapped pictures. */
  dropHdrOut(why) {
    if (!this.hdrOut) return;
    this.log('screen: HDR output stopped (' + why + ') – HDR films are tone-mapped');
    const keep = this.shown;
    this.hdrOut = null; this.hdr = null;
    if (this.placeholder) { this.placeholder.close(); this.placeholder = null; }
    for (const b of this.cache.values()) b.close();
    this.cache.clear();
    if (this.sharp) { this.sharp.bmp.close(); this.sharp = null; }
    this.nextOut = -1; this.cursor = null;
    if (keep >= 0) this._want(keep, false);
  }

  nearestCached(from, to) {
    if (to >= from) { for (let f = to; f >= from; f--) if (this.cache.has(f)) return f; }
    else { for (let f = to; f <= from; f++) if (this.cache.has(f)) return f; }
    return -1;
  }

  // ------------------------------------------------------------------ requests

  _signal() { const w = this._wake; this._wake = null; if (w) w(); }

  /** Get frame f on screen as soon as possible. Resolves when it is shown. */
  show(f) {
    f = this.clamp(f);
    if (this.mode !== PAUSED && this.mode !== PLAY) this.stopScan();
    if (this.mode === PLAY) { this._playJump(f); return Promise.resolve(); }
    if (this.showNow(f)) { this.focus = f; this._signal(); return Promise.resolve(); }
    return this._want(f, false);
  }

  /** Any frame near f will do (scrubbing): the first decoded after the seek. */
  showApprox(f) {
    f = this.clamp(f);
    if (this.mode === PLAY) { this._playJump(f); return Promise.resolve(); }
    if (this.showNow(f)) { this.focus = f; this._signal(); return Promise.resolve(); }
    return this._want(f, true);
  }

  _want(f, approx) {
    this.urgent = f; this.urgentApprox = approx; this.focus = f; this.gen++;
    if (this.errors > 3) this.errors = 3; // a jump: the decoder gets another go
    return new Promise(res => { this._urgentDone = res; this._signal(); });
  }

  _urgentStored(f, approx) {
    if (this.mode === PAUSED) this.showNow(f);
    const r = this._urgentDone; this._urgentDone = null;
    if (r) r(f);
  }

  // ------------------------------------------------------------------ planner

  _missing(f) { return f >= 0 && f < this.totalFrames && !this.holes.has(f) && !this.cache.has(f); }
  _firstMissing(a, b, k = 1) { for (let x = Math.max(0, a); x <= Math.min(b, this.totalFrames - 1); x++) if ((k <= 1 || x % k === 0) && this._missing(x)) return x; return -1; }
  _lastMissing(a, b, k = 1) { for (let x = Math.min(b, this.totalFrames - 1); x >= Math.max(0, a); x--) if ((k <= 1 || x % k === 0) && this._missing(x)) return x; return -1; }
  /** Frames kept while playing fast: every k-th (k = this.stride, chosen by _adapt). */
  get _k() { return this.mode === PAUSED ? 1 : (this.stride || 1); }

  /** A full-size copy of frame f (for zooming in while paused). */
  requestSharp(f, now) {
    this.sharpNow = !!now; // zoomed in: before anything else; otherwise once the frames around are ready
    if (this.cacheW >= this.fullW || (this.sharp && this.sharp.frame === f) || this.sharpWant === f) return;
    this.sharpWant = f;
    this._signal();
  }

  _choose() {
    const u = this.urgent;
    if (u >= 0) {
      if (!this._missing(u)) { this.urgent = -1; if (this.cache.has(u) || this.holes.has(u)) this._urgentStored(u, false); }
      else return { lo: this.urgentApprox ? u : Math.max(0, u - 8), hi: u, urgent: true, approx: this.urgentApprox, keepFrom: this.urgentApprox ? u : Math.max(0, u - 8) };
    }
    const f = this.focus, slots = this.maxFrames;
    const sharp = this.mode === PAUSED && this.sharpWant >= 0 && this.sharpWant === f && this.cache.has(f) ? { lo: f, hi: f, keepFrom: f, sharp: true } : null;
    if (sharp && this.sharpNow) return sharp;
    if (this.mode === PAUSED) {
      const fwd = Math.min(120, Math.floor(slots / 4)), back = Math.min(720, Math.floor(slots / 2));
      if (this._missing(f)) return { lo: f, hi: f, keepFrom: f };
      // a second ahead, then the stretch behind (so holding ← works right away), then further ahead
      const near = Math.min(fwd, Math.round(this.fps));
      let m = this._firstMissing(f + 1, f + near); if (m >= 0) return { lo: m, hi: f + near, keepFrom: m };
      m = this._lastMissing(f - back, f - 1); if (m >= 0) return { lo: Math.max(f - back, m - 47), hi: m, keepFrom: Math.max(f - back, m - 200) };
      m = this._firstMissing(f + 1, f + fwd); if (m >= 0) return { lo: m, hi: f + fwd, keepFrom: m };
      if (sharp) return sharp;
    } else if (this.mode === PLAY || this.mode === FWD) {
      // fast playing: further ahead, and only the frames that will be shown (every k-th)
      const k = this._k, r = Math.max(1, this.mode === PLAY ? (this.rate || 1) : (this.scanSpeed || 1));
      const ahead = Math.min(Math.round(96 * r), Math.floor(slots * (r > 1 ? 0.7 : 0.5)) * k);
      const m = this._firstMissing(f, f + ahead, k); if (m >= 0) return { lo: m, hi: f + ahead, keepFrom: m, k };
    } else if (this.mode === BACK) {
      const k = this._k;
      const behind = Math.max(16, Math.floor(slots * 0.8)) * k;
      const hi = this._lastMissing(f - behind, f, k);
      // nearest frames first: the decoder only goes forwards, so a big chunk would deliver the frame
      // needed next last of all
      if (hi >= 0) { const chunk = hi >= f - 2 * this.fps ? Math.max(8, Math.round(this.fps / 2)) : Math.round(this.fps * 2); return { lo: Math.max(f - behind, hi - chunk * k + 1, 0), hi, keepFrom: Math.max(f - behind, hi - chunk * 4 * k), k }; }
    }
    return null;
  }

  async _loop() {
    while (!this.closed) {
      if (this.errors > 5) { await new Promise(r => { this._wake = r; }); continue; } // decoder can't work: stop trying
      const job = this._choose();
      if (!job) { await new Promise(r => { this._wake = r; }); continue; }
      const before = this.cache.size + ':' + this.holes.size + ':' + this.lastOut + ':' + this.urgent;
      let waited = false;
      try { waited = await this._run(job, this.gen) === 'waited'; }
      catch (e) { this.log('frames: decode error ' + (e && e.message)); this.nextOut = -1; await new Promise(r => setTimeout(r, 50)); }
      // safety net: a job that changes nothing must not run again at once (the page would hang) –
      // start the decoder afresh, and give up on that frame if it still doesn't come
      if (!waited && !job.sharp && before === this.cache.size + ':' + this.holes.size + ':' + this.lastOut + ':' + this.urgent) {
        this.stuck = (this.stuck || 0) + 1;
        this.cursor = null; this.nextOut = -1;
        if (this.stuck >= 4) { this.holes.add(job.hi); this.log(`frames: frame ${job.hi} doesn't come – skipped`); this.stuck = 0; }
        await new Promise(r => setTimeout(r, 15));
      } else this.stuck = 0;
    }
  }

  async _waitQueue() {
    const st = this.st;
    while (this.decoder.decodeQueueSize > 6 || this.pendingBitmaps > 6) {
      const t = performance.now(), dec = this.decoder.decodeQueueSize > 6;
      await new Promise(r => setTimeout(r, 2));
      const w = performance.now() - t;
      if (dec) this.waitDecAll = (this.waitDecAll || 0) + w; else this.waitConvAll = (this.waitConvAll || 0) + w;
      if (st && this.st === st) { if (dec) st.waitDecoder += w; else st.waitConvert += w; }
    }
  }

  async _run(job, gen) {
    if (this.decoderBroken) this._makeDecoder();
    // the wanted frame is already decoded and just being turned into a picture: going back to the
    // keyframe for it would throw away the decoder's place
    if (!job.sharp && this.making.has(job.lo)) { while (this.making.has(job.lo) && !this.closed) await new Promise(r => setTimeout(r, 1)); return 'waited'; }
    // carrying on is cheaper than starting again at a keyframe unless the gap is longer than a keyframe stretch
    const reach = Math.max(6 * this.fps, (this.gopFrames || 0) * 1.2);
    const canContinue = this.cursor && this.nextOut >= 0 && this.nextOut <= job.lo && this.lastOut < job.lo && job.lo - this.nextOut < reach;
    if (!canContinue) {
      this.decoder.reset();
      this.decoder.configure(this.m.decoderConfig);
      if (this.st) this.st.seeks++;
      let cur = await this.m.videoCursor(this.usOf(job.lo) + Math.round(250000 / this.fps));
      for (let n = 0; n < 3 && this.badKeys && this.badKeys.has(cur.keyPts) && cur.keyPts > this.firstPtsUs; n++) cur = await this.m.videoCursor(cur.keyPts - 1);
      this.cursor = cur;
      this.keyUs = cur.keyPts;
      this.startKeyUs = cur.keyPts; this.outSinceStart = false; this.lastKeyF = this.frameOf(cur.keyPts);
      this.probeLast = null; this.runFrom = this.lastKeyF;
      // filling in behind (paused, rewinding): keep everything decoded from the keyframe on, so a long
      // keyframe stretch (10 s in many x265 encodes) is decoded once, not once for every piece
      if (!job.urgent && !job.sharp && (this.mode === PAUSED || this.mode === BACK)) {
        const limit = this.focus - (this.mode === BACK ? Math.floor(this.maxFrames * 0.8) * this._k : Math.min(720, Math.floor(this.maxFrames / 2)));
        job.keepFrom = Math.max(Math.min(job.keepFrom, this.lastKeyF), limit, 0);
      }
      this.nextOut = -1;
      this.lastOut = -1;
      this.storedApprox = false;
    }
    this.job = job;
    this.jobStored = 0;
    this.jobSeen = new Set();
    let fedPastHi = 0, eof = false;
    const t0 = performance.now();
    try {
      while (!this.closed) {
        if (gen !== this.gen && !(job.urgent && this.urgent === job.hi)) return;
        if (this.lastOut >= job.hi || (job.approx && this.storedApprox)) break;
        if (this.decoderBroken) return;
        await this._waitQueue();
        const tr = performance.now();
        const cur = this.cursor; if (!cur) return; // the decoder failed meanwhile
        const p = await cur.next();
        if (this.st) { this.st.readMs += performance.now() - tr; if (p) this.st.readBytes += p.data.length; }
        if (!p) { eof = true; break; }
        if (this.decoderBroken || this.cursor !== cur) return;
        // frames just after a keyframe that are shown before it (open GOP) need the stretch before it:
        // after starting at that keyframe they can't be decoded – and aren't shown anyway
        if (!p.key && p.ptsUs < this.keyUs) continue;
        if (p.key) { const kf = this.frameOf(p.ptsUs); if (this.lastKeyF != null && kf > this.lastKeyF) this.gopFrames = Math.max(this.gopFrames || 0, Math.min(kf - this.lastKeyF, Math.round(20 * this.fps))); this.lastKeyF = kf; }
        this.decoder.decode(new EncodedVideoChunk({ type: p.key ? 'key' : 'delta', timestamp: p.ptsUs, data: p.data }));
        if (this.frameOf(p.ptsUs) > job.hi) fedPastHi++;
        // the decoder keeps a few frames back for reordering; if it holds on too long, wait for it
        if (fedPastHi > 24) {
          const until = performance.now() + 1500;
          while (this.lastOut < job.hi && performance.now() < until && gen === this.gen) await new Promise(r => setTimeout(r, 4));
          if (this.lastOut < job.hi) { await this.decoder.flush(); this.nextOut = -1; this.cursor = null; }
          break;
        }
        if (performance.now() - t0 > 30000) { this.log(`frames: decoding ${job.lo}-${job.hi} too slow`); break; }
      }
      if (eof) { await this.decoder.flush(); this.cursor = null; this.nextOut = -1; }
      while (this.pendingBitmaps > 0) await new Promise(r => setTimeout(r, 1));
    } finally {
      this.job = null;
    }
    if (job.sharp) { if (this.sharpWant === job.hi && !(this.sharp && this.sharp.frame === job.hi)) this.sharpWant = -1; return; }
    // only frames the decoder really never produced are skipped from now on (end of file, damaged data);
    // a frame that came out but wasn't kept (cache full) is simply decoded again when it is needed
    if (!job.approx && gen === this.gen) {
      const seen = this.jobSeen || new Set();
      if (eof) { for (let f = job.lo; f <= Math.min(job.hi, this.totalFrames - 1); f++) if (!seen.has(f) && !this.cache.has(f)) this.holes.add(f); }
      else {
        // numbers the decoder went past without a frame (frames come out in order): this file has no
        // frame there – a frame rate that doesn't fit, or an uneven one. Skipped from now on.
        const from = Math.max(job.lo, this.runFrom ?? job.lo), to = Math.min(job.hi, this.lastOut - 1);
        for (let f = from; f <= to; f++) if (!seen.has(f) && !this.cache.has(f)) this.holes.add(f);
      }
      if (!eof && !seen.has(job.lo) && !this.cache.has(job.lo) && !this.holes.has(job.lo)) {
        const n = (this.failures.get(job.lo) || 0) + 1;
        this.failures.set(job.lo, n);
        if (n >= 3) { this.holes.add(job.lo); this.log(`frames: frame ${job.lo} can't be decoded – skipped`); }
      }
    }
    if (job.urgent && this.urgent === job.hi && (this.holes.has(job.hi) || !this.cache.has(job.hi))) {
      if (this.holes.has(job.hi) || eof) { this.urgent = -1; this._urgentStored(this.nearestCached(job.hi - 30, job.hi), true); }
    }
  }

  _output(frame) {
    const idx = this.frameOf(frame.timestamp);
    if (!this.frameInfo) {
      // what the decoder hands over (for picture reports)
      let cs = null; try { cs = frame.colorSpace && frame.colorSpace.toJSON ? frame.colorSpace.toJSON() : null; } catch (e) {}
      this.frameInfo = { format: frame.format, colorSpace: cs, codedWidth: frame.codedWidth, codedHeight: frame.codedHeight, displayWidth: frame.displayWidth, displayHeight: frame.displayHeight };
    }
    this.outSinceStart = true; this.errors = 0;
    if (frame.timestamp < this.keyUs) { frame.close(); return; } // leading frames of an open GOP
    this._probeFps(frame.timestamp);
    this.lastOut = Math.max(this.lastOut, idx);
    this.nextOut = idx + 1;
    const job = this.job;
    if (job && this.jobSeen) this.jobSeen.add(idx);
    if (job && job.sharp && idx === job.hi) {
      this._toBitmap(frame, true).then(bmp => {
        frame.close();
        if (this.closed) { bmp.close(); return; }
        if (this.sharp) this.sharp.bmp.close();
        this.sharp = { frame: idx, bmp };
        this.sharpWant = -1;
        this.onSharp(idx);
      }, () => frame.close());
      return;
    }
    let want = false;
    // the decoder runs a little past what was asked for: keep those frames too, they are needed next
    // (dropping them meant decoding again from the keyframe)
    const room = this.maxFrames * 0.8 * this._k, extra = this.mode !== BACK && idx > this.focus && idx - this.focus < room && !this.cache.has(idx) && !(this._k > 1 && idx % this._k !== 0);
    if (job) want = (idx > job.hi && !job.sharp && !job.approx && extra) || (idx >= job.keepFrom && idx <= job.hi && !this.cache.has(idx) && !(job.k > 1 && idx % job.k !== 0)) || (job.approx && !this.storedApprox);
    else want = extra || (!this.cache.has(idx) && Math.abs(idx - this.focus) < this.maxFrames / 2);
    if (!want) { frame.close(); return; }
    if (job && job.approx) this.storedApprox = true;
    this.pendingBitmaps++; this.making.add(idx);
    this._toBitmap(frame).then(bmp => {
      frame.close();
      this.pendingBitmaps--; this.making.delete(idx);
      if (this.closed) { bmp.close(); return; }
      if (this._store(idx, bmp)) {
        if (job && job.urgent && (idx === job.hi || job.approx) && (this.urgent === job.hi)) { this.urgent = -1; this._urgentStored(idx, job.approx); }
        else if (this.mode === PAUSED && idx === this.focus && this.shown !== idx && this.urgent < 0) this.showNow(idx);
      }
    }, () => { frame.close(); this.pendingBitmaps--; this.making.delete(idx); });
  }

  /** HDR frames are converted to normal brightness here; others the browser turns into bitmaps. */
  _toBitmap(frame, full) {
    const w = full ? this.fullW : this.cacheW, h = full ? this.fullH : this.cacheH;
    const plain = () => (w === frame.displayWidth && h === frame.displayHeight) ? createImageBitmap(frame) : createImageBitmap(frame, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    const conv = this._hdrConverter(frame);
    const timed = make => { const t = performance.now(); return Promise.resolve(make()).then(b => { this._statConvert(performance.now() - t); return b; }); };
    if (!conv) return timed(plain);
    const job = (this._hdrChain || Promise.resolve()).then(() => timed(() => conv.convert(frame, w, h))).catch(e => {
      if (conv.lost && conv !== this.hdrOut && (this.gpuResets || 0) < 4) {
        // the graphics driver reset (often: out of graphics memory) – a new converter, and the cached
        // pictures (which lived in graphics memory) are made again
        this.gpuResets = (this.gpuResets || 0) + 1;
        this.log(`frames: graphics reset (${this.gpuResets}) – HDR conversion restarted, frames made again`);
        if (this.hdr === conv) this.hdr = null;
        setTimeout(() => this._rebuild(), 0);
        const c2 = this._hdrConverter(frame);
        return c2 ? c2.convert(frame, w, h) : plain();
      }
      if (this.hdr && this.hdr === this.hdrOut) {
        // HDR output failed: carry on with the ordinary tone-mapped conversion
        this.log('frames: HDR-screen conversion failed (' + e.message + ')');
        this.hdrOut = null; this.hdr = null;
        const c2 = this._hdrConverter(frame);
        return c2 ? c2.convert(frame, w, h) : plain();
      }
      if (!this.hdrFailed) this.log('frames: own HDR conversion failed (' + e.message + ') – using the browser\'s');
      this.hdrFailed = true;
      return plain();
    });
    this._hdrChain = job.catch(() => {});
    return job;
  }

  _hdrConverter(frame) {
    if (this.hdrFailed || !(HdrConverter.wants(frame) || this.m.hdr)) return null;
    if (!this.hdr && this.hdrOut && !this.hdrOut.failed) {
      this.hdr = this.hdrOut;
      this.hdr.mediaHdr = this.m.hdr;
      this.hdr.peak = this.m.hdrPeak || 1000; // for ordinary previews
      if (this.onHdr) setTimeout(() => this.onHdr(), 0);
      this.log(`frames: HDR (${frame.colorSpace.transfer}, ${frame.format}) shown as HDR on this HDR screen`);
    }
    if (!this.hdr) {
      try {
        this.hdr = new HdrConverter(this.log);
        this.hdr.mediaHdr = this.m.hdr;
        this.hdr.look = Settings.hdrLook;
        this.hdr.peak = this.m.hdrPeak || 1000;
        this.hdr.exposure = this.exposure || 1;
        if (this.onHdr) setTimeout(() => this.onHdr(), 0);
        this.log(`frames: HDR (${frame.colorSpace.transfer}, ${frame.format}) converted by the page (GPU light levels), white = ${Settings.hdrWhite} nits`);
      } catch (e) { this.log('frames: HDR conversion unavailable (' + e.message + ')'); this.hdrFailed = true; return null; }
    }
    return this.hdr;
  }

  // ------------------------------------------------------------------ playing & scanning

  /** Play from the frame on screen. clock() gives the media time (µs) or null until sound has started. */
  play(clock) {
    this.mode = PLAY;
    this.clock = clock;
    this.playStart = performance.now();
    this._statsStart();
    this.timerFrom = Math.max(0, this.shown);
    this.gen++; this._signal();
    this._tick();
  }

  _playJump(f) {
    this.jumpTo = f;
    this.urgent = f; this.urgentApprox = false; this.focus = f; this.gen++; this._signal();
    this.timerFrom = f; this.playStart = performance.now();
  }

  pause() {
    if (this.mode === PLAY) this._statsEnd();
    this.mode = PAUSED;
    this.jumpTo = -1;
    if (this.shown >= 0) this.focus = this.shown;
    this.gen++; this._signal();
  }

  startScan(forward, speed) {
    this.mode = forward ? FWD : BACK;
    this.scanFrom = Math.max(0, this.shown);
    this.scanSpeed = speed;
    this.scanStart = performance.now();
    this.scanStalled = 0;
    this.scanDue = null;
    this.lastTick = this.scanStart;
    this.focus = this.scanFrom;
    this.gen++; this._signal();
    this._tick();
  }

  stopScan() {
    if (this.mode !== FWD && this.mode !== BACK) return -1;
    this.mode = PAUSED;
    this.focus = Math.max(0, this.shown);
    this.gen++; this._signal();
    return this.shown;
  }

  get playing() { return this.mode === PLAY; }
  get scanning() { return this.mode === FWD || this.mode === BACK; }

  _tick() {
    if (this._ticking) return;
    this._ticking = true;
    const step = () => {
      if (this.closed || this.mode === PAUSED) { this._ticking = false; return; }
      const now = performance.now();
      this._adapt(now);
      if (this.mode === PLAY) this._playTick(now);
      else this._scanTick(now, this.mode === FWD ? 1 : -1);
      this.lastTick = now;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  _playTick(now) {
    if (this.jumpTo >= 0) { if (this.showNow(this.jumpTo)) this.jumpTo = -1; else return; }
    let us = this.clock ? this.clock() : null;
    if (us == null) {
      if (this.clock && now - this.playStart < 700) return; // let the sound start first
      us = this.usOf(this.timerFrom) + (now - this.playStart) * 1000 * (this.rate || 1);
    }
    const target = this.clamp(Math.floor((us - this.firstPtsUs) * this.fps / 1e6 + 1e-3));
    const cur = this.shown;
    if (target !== this.focus) { this.focus = target; this._signal(); }
    if (target > cur) { const pick = this.nearestCached(cur + 1, target); if (pick > cur) { this.showNow(pick); this._statShown(cur, pick); } }
    this._statTick(now, target);
    if (target >= this.totalFrames - 1 && this.shown >= this.totalFrames - 1 && this.onEnded) this.onEnded();
  }

  /**
   * Press-and-hold: exactly one frame at a time, never skipping. Each next frame is due one frame
   * interval after the previous one; if the decoder (or the computer) can't keep up, the hold simply
   * runs slower instead of jumping ahead to catch up.
   */
  _scanTick(now, dir) {
    const cur = this.shown, k = this._k;
    const next = k <= 1 ? cur + dir : dir > 0 ? (Math.floor(cur / k) + 1) * k : (Math.ceil(cur / k) - 1) * k;
    if (next < 0 || next >= this.totalFrames) return;
    if (this.focus !== cur) { this.focus = cur; this._signal(); }
    const interval = 1000 * (next - cur) * dir / (this.fps * (this.scanSpeed || 1));
    if (this.scanDue == null) this.scanDue = this.scanStart + interval;
    if (now < this.scanDue - 2) return;
    let nx = next;
    for (let n = 0; n < 8 && this.holes.has(nx); n++) nx += dir * Math.max(1, k); // frames that can't be decoded: step over them
    if (nx < 0 || nx >= this.totalFrames) return;
    if (!this.cache.has(nx)) return; // decoder behind: wait for the frame
    this.showNow(nx);
    this.focus = nx;
    this._signal();
    // the next frame is due one interval later – but never earlier than half an interval from now,
    // so a late frame isn't followed by a burst
    this.scanDue = Math.max(this.scanDue + interval, now + interval * 0.5);
  }

  /**
   * Faster than 1×: if this computer can't make every frame in time, keep every k-th frame only
   * (evenly spaced, like VLC/mpv drop frames at high speeds) – the picture keeps moving smoothly
   * instead of stopping and jumping. k follows the measured conversion time, and goes up while the
   * picture still falls behind (decoder too slow), back down once it keeps up.
   */
  _adapt(now) {
    const r = this.mode === PLAY ? (this.rate || 1) : (this.mode === FWD || this.mode === BACK) ? (this.scanSpeed || 1) : 1;
    if (r <= 1) { if (this.stride !== 1) { this.stride = 1; this.lateK = 1; } return; }
    if (this.lastAdapt && now - this.lastAdapt < 250) return;
    this.lastAdapt = now;
    const perS = this.fps * r; // frames per second of real time
    const conv = this.convAvg || 0;
    const need = Math.max(1, Math.ceil(perS * conv * 1.3 / 1000)); // conversions run one after another
    // still behind while frames wait for conversion: one more step; caught up for 3 s: one step less.
    // (Behind because the decoder is slow: leaving frames out doesn't help – it has to decode them all.)
    const behind = this.mode === PLAY ? (this.focus - this.shown) : 0;
    const k0 = this.stride || 1;
    this.lateK = this.lateK || 1;
    const dConv = (this.waitConvAll || 0) - (this.lastConvWait || 0), dDec = (this.waitDecAll || 0) - (this.lastDecWait || 0);
    this.lastConvWait = this.waitConvAll || 0; this.lastDecWait = this.waitDecAll || 0;
    if (behind > 3 * k0) {
      if (!this.lateSince) this.lateSince = now;
      else if (now - this.lateSince > 500) {
        if (dConv > dDec) this.lateK = Math.min(6, this.lateK + 1);
        else if (!this.decSlowSaid) { this.decSlowSaid = true; this.log(`frames: ${r}× – the decoder can't keep up at this speed`); }
        this.lateSince = now;
      }
      this.okSince = 0;
    }
    else { this.lateSince = 0; if (!this.okSince) this.okSince = now; else if (now - this.okSince > 3000 && this.lateK > 1) { this.lateK--; this.okSince = now; } }
    const k = Math.min(6, Math.max(need, this.lateK));
    if (k !== k0) {
      this.stride = k;
      this.log(`frames: ${r}× – ${k === 1 ? 'every frame' : `every ${k === 2 ? '2nd' : k === 3 ? '3rd' : k + 'th'} frame`} (making a frame takes ${conv.toFixed(1)} ms)`);
      if (this.onStride) this.onStride(k);
      this._signal();
    }
  }

  // ------------------------------------------------------------------ playback measurements
  // What playing costs on this computer, so a choppy film can be explained: frames shown late or
  // skipped, how far ahead the frames were ready, and which step was the slow one.

  _statsStart() {
    this.st = { t0: performance.now(), f0: Math.max(0, this.shown), due0: null, shown: 0, skipped: 0, lateMs: 0, lateTimes: 0, lateLongest: 0,
      lateSince: 0, aheadMin: Infinity, convN: 0, convMs: 0, convMax: 0, conv: [], waitDecoder: 0, waitConvert: 0, readMs: 0, readBytes: 0,
      seeks: 0, hiccups: 0, lastTick: 0, longTasks: 0, longMs: 0, recent: [] };
    if (!this._lto && typeof PerformanceObserver !== 'undefined') {
      try {
        this._lto = new PerformanceObserver(l => { const st = this.st; if (!st) return; for (const e of l.getEntries()) { st.longTasks++; st.longMs += e.duration; } });
        this._lto.observe({ type: 'longtask', buffered: false });
      } catch (e) { this._lto = null; }
    }
  }

  _statShown(cur, pick) {
    const st = this.st; if (!st) return;
    st.shown++;
    const k = this._k; // frames left out on purpose at high speed are not counted as skipped
    if (cur >= 0 && pick > cur + k) st.skipped += pick - cur - k;
    st.recent.push(performance.now()); if (st.recent.length > 48) st.recent.shift();
  }

  _statTick(now, target) {
    const st = this.st; if (!st) return;
    if (st.lastTick && now - st.lastTick > 60) st.hiccups++; // the page could not draw for a while
    st.lastTick = now;
    if (st.due0 == null) st.due0 = target;
    st.dueLast = target;
    // how many frames are ready beyond the one on screen
    const k = this._k, g0 = (Math.floor(this.shown / k) + 1) * k;
    let a = 0; while (a < 200 && this.cache.has(g0 + a * k)) a++;
    st.ahead = a;
    if (now - st.t0 > 1500) st.aheadMin = Math.min(st.aheadMin, a);
    const late = target - this.shown >= k + 1;
    if (late && !st.lateSince) { st.lateSince = now; st.lateTimes++; }
    if (!late && st.lateSince) { const d = now - st.lateSince; st.lateMs += d; st.lateLongest = Math.max(st.lateLongest, d); st.lateSince = 0; }
  }

  _statConvert(ms) {
    this.convAvg = this.convAvg == null ? ms : this.convAvg * 0.9 + ms * 0.1;
    const st = this.st; if (!st) return;
    st.convN++; st.convMs += ms; st.convMax = Math.max(st.convMax, ms);
    st.conv.push(ms); if (st.conv.length > 24) st.conv.shift();
  }

  /** Live numbers while playing (for the on-screen meter). */
  liveStats() {
    const st = this.st; if (!st || this.mode !== PLAY) return null;
    const r = st.recent, fps = r.length > 1 ? (r.length - 1) * 1000 / (r[r.length - 1] - r[0]) : 0;
    const conv = st.conv.length ? st.conv.reduce((a, c) => a + c, 0) / st.conv.length : 0;
    return { fps, stride: this._k, rate: this.rate || 1, ahead: st.ahead || 0, conv, skipped: st.skipped, late: st.lateTimes, waitDecoder: st.waitDecoder, waitConvert: st.waitConvert, readMs: st.readMs };
  }

  _statsEnd() {
    const st = this.st; this.st = null;
    if (!st) return;
    const secs = (performance.now() - st.t0) / 1000;
    if (st.lateSince) { const d = performance.now() - st.lateSince; st.lateMs += d; st.lateLongest = Math.max(st.lateLongest, d); }
    if (secs < 2) return;
    const due = st.dueLast != null ? st.dueLast - st.f0 : 0;
    const s1 = x => (x / 1000).toFixed(1) + ' s';
    this.lastPlayStats = `playback ${secs.toFixed(1)} s: ${st.shown} frames shown of ${due} due, ${st.skipped} skipped, ` +
      `late ${st.lateTimes}× (${s1(st.lateMs)} in all, longest ${Math.round(st.lateLongest)} ms), frames ready ahead at least ${st.aheadMin === Infinity ? '?' : st.aheadMin}; ` +
      `per frame: HDR/picture conversion ${st.convN ? (st.convMs / st.convN).toFixed(1) : '?'} ms avg, ${Math.round(st.convMax)} ms max; ` +
      `held up by: decoder ${s1(st.waitDecoder)}, conversion ${s1(st.waitConvert)}, file reading ${s1(st.readMs)} (${(st.readBytes / 1048576 / secs).toFixed(1)} MB/s of video); ` +
      `decoder restarts ${st.seeks}; page busy ${st.longTasks}× (${s1(st.longMs)}); screen hiccups ${st.hiccups}; cache ${this.maxFrames} frames at ${this.cacheW}x${this.cacheH}`;
    this.log(this.lastPlayStats);
  }

  close() {
    this.closed = true;
    if (this._lto) { try { this._lto.disconnect(); } catch (e) {} this._lto = null; }
    this._signal();
    try { this.decoder.close(); } catch (e) {}
    for (const b of this.cache.values()) b.close();
    this.cache.clear();
    if (this.sharp) { this.sharp.bmp.close(); this.sharp = null; }
  }
}
