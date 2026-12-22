// Timeline hover pictures: the exact frame under the mouse, made when asked by a small second decoder.
// Nothing is stored on disk – only small pictures in memory. While the mouse moves fast
// the keyframe before it shows first (one frame to decode); once the mouse slows down the decoder
// carries on from that keyframe to the exact frame. Frames the player already has are used directly.

const KEEP = 1000;         // small pictures kept in memory (about 80 MB)
const IDLE_CLOSE_MS = 6000; // the decoder is let go when the mouse is not over the timeline

export class HoverFrames {
  constructor(media, engine, { width, log, onReady }) {
    this.m = media; this.engine = engine;
    this.log = log || (() => {});
    this.onReady = onReady || (() => {});
    const dw = media.displayWidth || media.width, dh = media.displayHeight || media.height;
    this.w = Math.max(64, Math.round(width)); this.h = Math.max(36, Math.round(this.w * dh / dw));
    this.pics = new Map(); // frame -> ImageBitmap (oldest first)
    this.keyOf = new Map(); // frame -> its keyframe, learnt while decoding
    this.want = -1;
    this.running = false;
    this.closed = false;
    this.stats = { keys: 0, exact: 0, ms: 0 };
  }

  /**
   * The best picture for frame f right now: { bmp, frame, exact } or null. Asks for the exact frame
   * (onReady(frame) is called when it is there).
   */
  get(f) {
    const own = this.pics.get(f);
    if (own) { this.pics.delete(f); this.pics.set(f, own); return { bmp: own, frame: f, exact: true }; }
    const e = this.engine;
    if (!e.hdrScreen && e.cache.has(f)) return { bmp: e.cache.get(f), frame: f, exact: true };
    this.request(f);
    // meanwhile: the nearest picture there is (its keyframe, usually)
    let best = null, bd = Infinity;
    const k = this.keyOf.get(f);
    if (k != null && this.pics.has(k)) return { bmp: this.pics.get(k), frame: k, exact: false };
    for (const [g, b] of this.pics) { const d = Math.abs(g - f); if (d < bd) { bd = d; best = { bmp: b, frame: g, exact: false }; } }
    if (!e.hdrScreen) {
      const near = e.nearestCached(f + 6, f - 6);
      if (near >= 0 && Math.abs(near - f) < bd) { bd = Math.abs(near - f); best = { bmp: e.cache.get(near), frame: near, exact: false }; }
    }
    return bd <= Math.max(48, e.fps * 10) ? best : null;
  }

  request(f) {
    this.want = f;
    clearTimeout(this.idleT);
    if (!this.running) this._loop();
  }

  /** The mouse left the timeline: stop, and let the decoder go after a while. */
  idle() {
    this.want = -1;
    clearTimeout(this.idleT);
    this.idleT = setTimeout(() => this._release(), IDLE_CLOSE_MS);
  }

  async _loop() {
    this.running = true;
    try {
      while (!this.closed && this.want >= 0) {
        const f = this.want;
        if (this.pics.has(f)) { if (this.want === f) this.want = -1; continue; }
        const t = performance.now();
        await this._make(f);
        this.stats.ms = performance.now() - t;
        if (this.want === f) this.want = -1;
      }
    } catch (e) {
      this.log('hover pictures: ' + (e && e.message));
      this._release();
      this.want = -1;
    } finally {
      this.running = false;
    }
  }

  /** Keyframe first (cheap) unless the mouse is resting on this frame; then on to the exact frame. */
  async _make(f) {
    const e = this.engine;
    const cur = await this.m.videoCursor(e.usOf(f) + Math.round(250000 / e.fps));
    const key = e.frameOf(cur.keyPts);
    this.keyOf.set(f, key);
    if (key !== f && !this.pics.has(key)) {
      await this._decode(cur, key, () => false);
      this.stats.keys++;
      if (this.want !== f) return; // the mouse moved on: the keyframe is all this place gets for now
      const again = await this.m.videoCursor(e.usOf(f) + Math.round(250000 / e.fps));
      return this._run(again, f);
    }
    return this._run(cur, f);
  }

  async _run(cur, f) {
    // give up on this frame if the mouse moves to another keyframe's stretch (or back before f)
    const key = this.engine.frameOf(cur.keyPts);
    const stop = () => this.want !== f && !(this.want > f && this.keyOf.get(this.want) === key);
    await this._decode(cur, f, stop);
    if (this.pics.has(f)) { this.stats.exact++; this.onReady(f); }
  }

  /** Feeds packets from the keyframe until frame `target` is fed, then flushes; keeps `target` and the keyframe. */
  async _decode(cur, target, stop) {
    const e = this.engine;
    const dec = this._decoder();
    dec.reset();
    dec.configure(this.m.decoderConfig);
    const key = e.frameOf(cur.keyPts);
    this.keep = new Set([target, key]);
    this.keyUs = cur.keyPts;
    let fedPast = 0;
    for (let n = 0; n < 2000; n++) {
      if (this.closed) return;
      if (stop()) { dec.reset(); return; }
      while (dec.decodeQueueSize > 4) await new Promise(r => setTimeout(r, 2));
      const p = await cur.next();
      if (!p) break;
      if (!p.key && p.ptsUs < cur.keyPts) continue; // open GOP: frames that need the stretch before the keyframe
      dec.decode(new EncodedVideoChunk({ type: p.key ? 'key' : 'delta', timestamp: p.ptsUs, data: p.data }));
      const pf = e.frameOf(p.ptsUs);
      if (pf === target) break;
      if (pf > target && ++fedPast > 32) break; // no packet for exactly this frame: take what came out
    }
    await dec.flush();
    await this.pending;
  }

  _decoder() {
    if (this.dec && this.dec.state !== 'closed') return this.dec;
    this.pending = Promise.resolve();
    this.dec = new VideoDecoder({
      output: frame => this._output(frame),
      error: err => this.log('hover pictures: decoder error ' + err.message),
    });
    return this.dec;
  }

  _output(frame) {
    const idx = this.engine.frameOf(frame.timestamp);
    if (frame.timestamp < this.keyUs || !this.keep || !this.keep.has(idx) || this.pics.has(idx)) { frame.close(); return; }
    // conversions one after another (the HDR converter has one canvas)
    this.pending = this.pending.then(() => this._picture(frame)).then(bmp => {
      frame.close();
      if (!bmp) return;
      if (this.closed) { bmp.close(); return; }
      this.pics.set(idx, bmp);
      while (this.pics.size > KEEP) { const [k, b] = this.pics.entries().next().value; b.close(); this.pics.delete(k); }
      this.onReady(idx);
    }, err => { frame.close(); this.log('hover pictures: ' + err.message); });
  }

  /** Small and quick: the browser shrinks the frame (HDR films too – the colours only need to be recognisable). */
  _picture(frame) {
    return createImageBitmap(frame, { resizeWidth: this.w, resizeHeight: this.h, resizeQuality: 'low' });
  }

  /** Frees the decoder (kept pictures stay). */
  _release() {
    if (this.running) return;
    if (this.dec && this.dec.state !== 'closed') try { this.dec.close(); } catch (e) {}
    this.dec = null;
  }

  close() {
    this.closed = true;
    clearTimeout(this.idleT);
    for (const b of this.pics.values()) b.close();
    this.pics.clear();
    if (this.dec && this.dec.state !== 'closed') try { this.dec.close(); } catch (e) {}
  }
}
