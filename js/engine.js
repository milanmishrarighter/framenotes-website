// The video engine, built like an editing app's viewer (same design as the Android app):
// the browser's hardware decoder (WebCodecs) fills a frame cache around the current frame, in the
// direction you are heading; what is on screen is always a cached frame, in every mode.

import { HdrConverter } from './hdr.js';
import { Settings } from './store.js';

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
    const tw = Math.min(dw, Math.max(960, Math.round(targetWidth || dw)));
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

  setFps(f) {
    if (!f || Math.abs(f - this.fps) < 1e-9) return;
    this.fps = f;
    this.totalFrames = this.m.durationUs ? Math.max(1, Math.floor((this.m.durationUs - this.firstPtsUs) * f / 1e6)) : Infinity;
    for (const b of this.cache.values()) b.close();
    this.cache.clear(); this.holes.clear(); this.nextOut = -1;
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
        const d = Math.abs(k - this.focus);
        if (d > farDist) { farDist = d; far = k; }
      }
      if (far < 0 || Math.abs(f - this.focus) >= farDist) { bmp.close(); return false; }
      this.cache.get(far).close(); this.cache.delete(far);
    }
    this.cache.set(f, bmp);
    return true;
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
    return new Promise(res => { this._urgentDone = res; this._signal(); });
  }

  _urgentStored(f, approx) {
    if (this.mode === PAUSED) this.showNow(f);
    const r = this._urgentDone; this._urgentDone = null;
    if (r) r(f);
  }

  // ------------------------------------------------------------------ planner

  _missing(f) { return f >= 0 && f < this.totalFrames && !this.holes.has(f) && !this.cache.has(f); }
  _firstMissing(a, b) { for (let x = Math.max(0, a); x <= Math.min(b, this.totalFrames - 1); x++) if (this._missing(x)) return x; return -1; }
  _lastMissing(a, b) { for (let x = Math.min(b, this.totalFrames - 1); x >= Math.max(0, a); x--) if (this._missing(x)) return x; return -1; }

  /** A full-size copy of frame f (for zooming in while paused). */
  requestSharp(f) {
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
    if (this.mode === PAUSED && this.sharpWant >= 0 && this.sharpWant === f && this.cache.has(f)) return { lo: f, hi: f, keepFrom: f, sharp: true };
    if (this.mode === PAUSED) {
      const fwd = Math.min(120, Math.floor(slots / 4)), back = Math.min(720, Math.floor(slots / 2));
      if (this._missing(f)) return { lo: f, hi: f, keepFrom: f };
      // a second ahead, then the stretch behind (so holding ← works right away), then further ahead
      const near = Math.min(fwd, Math.round(this.fps));
      let m = this._firstMissing(f + 1, f + near); if (m >= 0) return { lo: m, hi: f + near, keepFrom: m };
      m = this._lastMissing(f - back, f - 1); if (m >= 0) return { lo: Math.max(f - back, m - 47), hi: m, keepFrom: Math.max(f - back, m - 200) };
      m = this._firstMissing(f + 1, f + fwd); if (m >= 0) return { lo: m, hi: f + fwd, keepFrom: m };
    } else if (this.mode === PLAY || this.mode === FWD) {
      const ahead = Math.min(96, Math.floor(slots / 2));
      const m = this._firstMissing(f, f + ahead); if (m >= 0) return { lo: m, hi: f + ahead, keepFrom: m };
    } else if (this.mode === BACK) {
      const behind = Math.max(16, Math.floor(slots * 0.6));
      const hi = this._lastMissing(f - behind, f);
      // nearest frames first: the decoder only goes forwards, so a big chunk would deliver the frame
      // needed next last of all
      if (hi >= 0) { const chunk = hi >= f - 2 * this.fps ? Math.max(8, Math.round(this.fps / 2)) : Math.round(this.fps * 2); return { lo: Math.max(f - behind, hi - chunk + 1, 0), hi, keepFrom: Math.max(f - behind, hi - chunk * 4) }; }
    }
    return null;
  }

  async _loop() {
    while (!this.closed) {
      if (this.errors > 5) { await new Promise(r => { this._wake = r; }); continue; } // decoder can't work: stop trying
      const job = this._choose();
      if (!job) { await new Promise(r => { this._wake = r; }); continue; }
      try { await this._run(job, this.gen); }
      catch (e) { this.log('frames: decode error ' + (e && e.message)); this.nextOut = -1; await new Promise(r => setTimeout(r, 50)); }
    }
  }

  async _waitQueue() {
    while (this.decoder.decodeQueueSize > 6 || this.pendingBitmaps > 6) await new Promise(r => setTimeout(r, 2));
  }

  async _run(job, gen) {
    if (this.decoderBroken) this._makeDecoder();
    const canContinue = this.cursor && this.nextOut >= 0 && this.nextOut <= job.lo && job.lo - this.nextOut < 6 * this.fps;
    if (!canContinue) {
      this.decoder.reset();
      this.decoder.configure(this.m.decoderConfig);
      this.cursor = await this.m.videoCursor(this.usOf(job.lo) + Math.round(250000 / this.fps));
      this.keyUs = this.cursor.keyPts;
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
        const p = await this.cursor.next();
        if (!p) { eof = true; break; }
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
      else if (!seen.has(job.lo) && !this.cache.has(job.lo)) {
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
    if (frame.timestamp < this.keyUs) { frame.close(); return; } // leading frames of an open GOP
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
    if (job) want = (idx >= job.keepFrom && idx <= job.hi && !this.cache.has(idx)) || (job.approx && !this.storedApprox);
    else want = !this.cache.has(idx) && Math.abs(idx - this.focus) < this.maxFrames / 2;
    if (!want) { frame.close(); return; }
    if (job && job.approx) this.storedApprox = true;
    this.pendingBitmaps++;
    this._toBitmap(frame).then(bmp => {
      frame.close();
      this.pendingBitmaps--;
      if (this.closed) { bmp.close(); return; }
      if (this._store(idx, bmp)) {
        if (job && job.urgent && (idx === job.hi || job.approx) && (this.urgent === job.hi)) { this.urgent = -1; this._urgentStored(idx, job.approx); }
        else if (this.mode === PAUSED && idx === this.focus && this.shown !== idx && this.urgent < 0) this.showNow(idx);
      }
    }, () => { frame.close(); this.pendingBitmaps--; });
  }

  /** HDR frames are converted to normal brightness here; others the browser turns into bitmaps. */
  _toBitmap(frame, full) {
    const w = full ? this.fullW : this.cacheW, h = full ? this.fullH : this.cacheH;
    const plain = () => (w === frame.displayWidth && h === frame.displayHeight) ? createImageBitmap(frame) : createImageBitmap(frame, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    const conv = this._hdrConverter(frame);
    if (!conv) return plain();
    const job = (this._hdrChain || Promise.resolve()).then(() => conv.convert(frame, w, h)).catch(e => {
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
    if (target > cur) { const pick = this.nearestCached(cur + 1, target); if (pick > cur) this.showNow(pick); }
    if (target >= this.totalFrames - 1 && this.shown >= this.totalFrames - 1 && this.onEnded) this.onEnded();
  }

  /**
   * Press-and-hold: exactly one frame at a time, never skipping. Each next frame is due one frame
   * interval after the previous one; if the decoder (or the computer) can't keep up, the hold simply
   * runs slower instead of jumping ahead to catch up.
   */
  _scanTick(now, dir) {
    const cur = this.shown, next = cur + dir;
    if (next < 0 || next >= this.totalFrames) return;
    if (this.focus !== cur) { this.focus = cur; this._signal(); }
    const interval = 1000 / (this.fps * (this.scanSpeed || 1));
    if (this.scanDue == null) this.scanDue = this.scanStart + interval;
    if (now < this.scanDue - 2) return;
    if (!this.cache.has(next)) return; // decoder behind: wait for the frame
    this.showNow(next);
    this.focus = next;
    this._signal();
    // the next frame is due one interval later – but never earlier than half an interval from now,
    // so a late frame isn't followed by a burst
    this.scanDue = Math.max(this.scanDue + interval, now + interval * 0.5);
  }

  close() {
    this.closed = true;
    this._signal();
    try { this.decoder.close(); } catch (e) {}
    for (const b of this.cache.values()) b.close();
    this.cache.clear();
    if (this.sharp) { this.sharp.bmp.close(); this.sharp = null; }
  }
}
