// The player screen: video stage (zoom/pan), frame-exact controls, keyboard, timeline, notes,
// quick note, IN/OUT ranges, colours, drawings, subtitles.
import { Media } from './source.js';
import { FrameEngine } from './engine.js';
import { AudioPlayer } from './audio.js';
import { Subtitles, drawSubtitles, subLabel, subKind } from './subs.js';
import { Store, Settings } from './store.js';
import { sync, putRepoFile } from './sync.js';
import { FM, PALETTE, css, newNote, noteTitle, sortNotes, fileEntry, merge, MARKER_TAG, MARKER_COLOR, isMarker } from './model.js';
import { dialog, choose, prompt, flash, esc, keyForControl } from './ui.js';
import { openLinkDialog } from './link.js';
import { HdrScreen, drawable } from './hdrout.js';
import { recordTitle, Titles } from './titles.js';
import { HoverFrames } from './hoverframes.js';

const $ = id => document.getElementById(id);
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4];
const TITLE_COLOR = '#ffb300';

export class Player {
  constructor(project, file, fileKey, onClose) {
    this.p = project;
    this.file = file;
    this.fileKey = fileKey;
    this.onClose = onClose;
    this.cur = 0;            // frame on screen (this file's frames)
    this.wantFrame = -1;     // frame being moved to
    this.inMark = null; this.outMark = null;
    this.selId = null;
    this.toolColor = Settings.noteColor ?? PALETTE[0];
    this.drawMode = false; this.tool = 'ARROW'; this.drawNoteId = null;
    this.view = { scale: 1, cx: 0.5, cy: 0.5 };
    this.dpr = window.devicePixelRatio || 1;
    this.sub = { text: null, img: null };
    this.speed = 1;
    this.titleMarks = [];
    this.dirty = true;
    this.closed = false;
    this.handlers = [];
  }

  get off() { const f = fileEntry(this.p, this.fileKey); return f ? (f.offsetUs || 0) : 0; }
  get fps() { return this.engine ? this.engine.fps : 24; }
  get playing() { return this.engine && this.engine.playing; }
  log(s) { console.log(s); if (/^screen:/.test(s)) this.screenNote = s.slice(8); (this.logLines = this.logLines || []).push(new Date().toISOString().slice(11, 19) + ' ' + s); }

  // note times (project timeline) <-> this file's frames
  noteStart(n) { return FM.usToFrame(n.startUs + this.off, this.fps); }
  noteEnd(n) { return Math.max(this.noteStart(n), FM.usToFrame(n.endUs + this.off, this.fps)); }
  frameUs(f) { return FM.frameToUs(f, this.fps) - this.off; }

  async open() {
    this._bindUi();
    this._loading('Opening ' + this.file.name + '…');
    try {
      this.media = await Media.open(this.file);
    } catch (e) {
      this._loading(null);
      await dialog({ title: 'Can\'t play this file', body: esc(e.message), buttons: [{ label: 'Back', value: 'ok' }] });
      this.close();
      return;
    }
    const m = this.media;
    const fpsOverride = await Store.get('fps:' + this.fileKey);
    if (fpsOverride) { m.fps = fpsOverride; m.firstPtsUs = m.firstPtsFor(m.fps); }
    const budget = this._cacheBudgetMB() * 1048576;
    const stageW = Math.round($('stagewrap').clientWidth * (window.devicePixelRatio || 1));
    // screen in HDR mode: HDR films shown in real HDR, like PotPlayer. Set up for every film – many
    // files only say they are HDR inside the video stream, which shows in the first decoded frame.
    this.hdrScreen = Settings.hdrOutput !== 'off' ? await HdrScreen.create($('hdrvideo'), s => this.log(s)) : null;
    if (Settings.hdrOutput === 'off') this.log('screen: HDR output switched off in Settings – HDR films are tone-mapped');
    this.engine = new FrameEngine(m, { budgetBytes: budget, targetWidth: stageW, hdrScreen: this.hdrScreen, log: s => this.log(s), onShown: f => this._shown(f), onSharp: () => { this.dirty = true; this._draw(); } });
    this.engine.exposure = Settings.brightness;
    this.engine.onHdr = () => { this._applyBrightness(Settings.brightness, false); this._hdrBadge(); }; // slider now works inside the HDR conversion
    this.engine.onEnded = () => this.pause();
    // the decoded frames show the file's real frame rate: use it (notes are kept by time, so they stay put)
    this.engine.onFpsWrong = async (v, at) => {
      const was = this.fps, us = FM.frameToUs(Math.max(0, at ?? this.cur), was), play = this.playing;
      if (play) this.pause();
      await Store.set('fps:' + this.fileKey, v);
      if (this.hover) { this.hover.close(); this.hover = null; }
      this.engine.setFps(v);
      this.goTo(FM.usToFrame(us, v));
      this._renderNotes(); this._drawTimeline();
      flash(`Frame rate corrected: ${FM.fpsLabel(v)} fps (was ${FM.fpsLabel(was)}) – measured from the video itself`, 5000);
    };
    this.engine.onFatal = msg => flash('Video decoder failed: ' + msg, 5000);
    this.audio = new AudioPlayer(m, s => this.log(s));
    const savedAudio = await Store.get('audiosel:' + this.fileKey);
    if (savedAudio != null && m.audioTracks.some(t => t.id === savedAudio) && (!this.audio.track || this.audio.track.id !== savedAudio)) this.audio.select(savedAudio);
    this.audio.warmUp();
    this.subs = new Subtitles(m, this.fileKey, s => this.log(s), () => { this.subMs = -1; this._updateSub(); });
    this.subs.restore();
    this.p.videoWidth = this.p.videoWidth || m.displayWidth;
    this.p.videoHeight = this.p.videoHeight || m.displayHeight;
    if (!this.p.durationMs) this.p.durationMs = Math.round(m.durationUs / 1000);
    this.log(`open ${this.file.name}: ${m.kind} ${m.decoderConfig.codec} ${m.width}x${m.height} ${FM.fpsLabel(m.fps)} fps${m.hdr ? `, HDR ${m.hdr.toUpperCase()} (says the ${m.colourFrom})` : ', not marked HDR'}, audio: ${m.audioTracks.map(a => a.label).join(', ') || 'none'}, subtitles: ${m.subtitleTracks.length}`);
    const saved = await Store.get('pos:' + this.fileKey);
    const start = Math.min(saved || 0, this.engine.totalFrames - 1);
    this.p.lastOpenedAt = Date.now();
    this._save();
    this._resize();
    await this.engine.show(start);
    this._loading(null);
    this._renderNotes();
    this._saveThumb();
  }

  // ------------------------------------------------------------------ frames

  _shown(f) {
    this.cur = f;
    this._tlFollow(f);
    if (this.wantFrame === f) this.wantFrame = -1;
    this.dirty = true;
    this._updateTime();
    this._updateSub();
    const now = performance.now();
    if (!this.playing || now - (this._lastListUpd || 0) > 250) { this._lastListUpd = now; this._markActive(); }
    if (now - (this._lastPosSave || 0) > 2000) { this._lastPosSave = now; Store.set('pos:' + this.fileKey, f); }
    this._draw();
  }

  async goTo(f) {
    if (!this.engine) return;
    f = this.engine.clamp(f);
    this.wantFrame = f;
    if (this.playing) { this.engine.show(f); this._restartAudio(f); return; }
    await this.engine.show(f);
  }

  step(d) {
    if (this.playing) this.pause();
    if (this.engine.scanning) this.engine.stopScan();
    const base = this.wantFrame >= 0 ? this.wantFrame : this.cur;
    this.goTo(base + d);
  }

  togglePlay() { this.playing ? this.pause() : this.play(); }

  play() {
    if (!this.engine || this.playing) return;
    if (this.engine.scanning) this.engine.stopScan();
    if (this.cur >= this.engine.totalFrames - 2) { this.engine.showNow(0) || this.engine.show(0); }
    const useAudio = this.audio.available && this.speed === 1;
    this.engine.rate = this.speed;
    this.engine.play(useAudio ? () => this.audio.clock() : null);
    if (useAudio) this._restartAudio(this.engine.shown);
    $('bPlay').textContent = '❚❚';
  }

  _restartAudio(f) {
    if (!(this.audio.available && this.speed === 1)) return;
    const startedAt = performance.now();
    this.audio.play(this.engine.usOf(Math.max(0, f)), 1, () => this.engine.usOf(f) + (performance.now() - startedAt) * 1000);
  }

  pause() {
    if (!this.engine) return;
    this.audio.stop();
    this.engine.pause();
    $('bPlay').textContent = '▶';
    this._markActive();
    Store.set('pos:' + this.fileKey, this.cur);
  }

  startHold(dir) {
    if (this.playing) this.pause();
    this.holding = true;
    this.engine.startScan(dir > 0, this.speed);
  }
  stopHold() {
    if (!this.holding) return;
    this.holding = false;
    const f = this.engine.stopScan();
    if (f >= 0) this.goTo(f);
  }

  // ------------------------------------------------------------------ view / zoom

  _resize() {
    const w = $('stagewrap');
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [$('video'), $('overlay'), $('hdrvideo')]) { c.width = Math.round(w.clientWidth * this.dpr); c.height = Math.round(w.clientHeight * this.dpr); }
    const t = $('timeline'); t.width = Math.round(t.clientWidth * this.dpr); t.height = Math.round(t.clientHeight * this.dpr);
    this.dirty = true; this._draw(); this._drawTimeline();
  }

  /** Where the whole picture is with no zoom (canvas pixels). */
  baseRect() {
    const c = $('video'), m = this.media;
    const vw = (m && m.displayWidth) || 16, vh = (m && m.displayHeight) || 9;
    const f = Math.min(c.width / vw, c.height / vh);
    const w = vw * f, h = vh * f;
    return { x: (c.width - w) / 2, y: (c.height - h) / 2, w, h };
  }
  picRect() {
    const b = this.baseRect(), c = $('video');
    const w = b.w * this.view.scale, h = b.h * this.view.scale;
    return { x: c.width / 2 - this.view.cx * w, y: c.height / 2 - this.view.cy * h, w, h };
  }
  toPic(cx, cy) { const r = this.picRect(); return [(cx * this.dpr - r.x) / r.w, (cy * this.dpr - r.y) / r.h]; }

  setView(v) {
    const s = Math.max(1, Math.min(64, v.scale));
    let { cx, cy } = v;
    // keep the picture covering the stage where it can
    const b = this.baseRect(), c = $('video');
    const w = b.w * s, h = b.h * s;
    const hx = Math.min(0.5, c.width / 2 / w), hy = Math.min(0.5, c.height / 2 / h);
    cx = s === 1 ? 0.5 : Math.max(hx, Math.min(1 - hx, cx));
    cy = s === 1 ? 0.5 : Math.max(hy, Math.min(1 - hy, cy));
    this.view = { scale: s, cx, cy };
    $('zoomChip').classList.toggle('hidden', s <= 1.001);
    $('zoomChip').textContent = s.toFixed(s < 10 ? 1 : 0) + '×';
    $('stagewrap').classList.toggle('zoomed', s > 1.001);
    this.dirty = true; this._draw();
  }

  zoomAt(factor, sx, sy) {
    const [u, v] = this.toPic(sx, sy);
    const s = Math.max(1, Math.min(64, this.view.scale * factor));
    const c = $('video'), b = this.baseRect();
    // keep the point under the cursor in place
    const w = b.w * s, h = b.h * s;
    const cx = u - (sx * this.dpr - c.width / 2) / w;
    const cy = v - (sy * this.dpr - c.height / 2) / h;
    this.setView({ scale: s, cx, cy });
  }

  // ------------------------------------------------------------------ drawing the stage

  _draw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      const c = $('video'), ctx = c.getContext('2d');
      const e = this.engine;
      // zoomed in while paused: the full-size copy of this frame, once it is there
      // (also when the cached frames are smaller than the picture on screen, after resting on a frame)
      const zoomed = this.view.scale > 1.2, soft = e && e.cacheW < Math.min(e.fullW, this.picRect().w) * 0.97;
      const sharp = e && e.sharp && e.sharp.frame === this.cur && (zoomed || soft) && !this.playing && !e.scanning ? e.sharp.bmp : null;
      clearTimeout(this.sharpT);
      if (e && !sharp && (zoomed || soft) && !this.playing && !e.scanning) {
        if (zoomed) e.requestSharp(this.cur, true);
        else { const f = this.cur; this.sharpT = setTimeout(() => { if (this.engine === e && !e.closed && f === this.cur && !this.playing && !e.scanning) e.requestSharp(f, false); }, 300); }
      }
      const bmp = sharp || (e && e.bitmap);
      let hdrShown = false;
      if (bmp && bmp.gpu) {
        // HDR frame for the HDR screen: drawn on the WebGPU canvas underneath
        try {
          if (!e.hdrOut) throw new Error('no HDR output');
          e.hdrOut.draw(bmp, this.picRect(), e.exposure || 1, this.view.scale < 4);
          hdrShown = true;
        } catch (err) { if (e.hdrOut) e.dropHdrOut(err.message); }
      }
      $('hdrvideo').classList.toggle('hidden', !hdrShown);
      if (hdrShown) ctx.clearRect(0, 0, c.width, c.height);
      else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, c.width, c.height); }
      if (bmp && !bmp.gpu) {
        const r = this.picRect();
        ctx.imageSmoothingEnabled = this.view.scale < 4;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bmp, r.x, r.y, r.w, r.h);
      }
      this._drawOverlay();
      this._drawTimeline();
    });
  }

  activeNotes() { return this.p.notes.filter(n => this.cur >= this.noteStart(n) && this.cur <= this.noteEnd(n)); }

  _drawOverlay() {
    const c = $('overlay'), ctx = c.getContext('2d'), d = this.dpr;
    ctx.clearRect(0, 0, c.width, c.height);
    const r = this.picRect();
    const active = this.activeNotes();
    if (this.p.showDrawings !== false) for (const n of active) for (const s of n.shapes) this._shape(ctx, s, r);
    if (this.drawing) this._shape(ctx, this.drawing, r);
    // captions of the notes on this frame
    if (this.p.showCaptions !== false && active.length && !this.drawMode) {
      ctx.font = `${13 * d}px system-ui, sans-serif`;
      let y = 10 * d;
      for (const n of active.slice(0, 6)) {
        const t = noteTitle(n) || (n.shapes.length ? '(drawing)' : '(note)');
        const text = t.length > 80 ? t.slice(0, 79) + '…' : t;
        const w = ctx.measureText(text).width + 18 * d;
        ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(10 * d, y, w, 22 * d);
        ctx.fillStyle = css(n.color); ctx.fillRect(10 * d, y, 4 * d, 22 * d);
        ctx.fillStyle = '#fff'; ctx.fillText(text, 20 * d, y + 15 * d);
        y += 26 * d;
      }
    }
    if (this.inMark != null || this.outMark != null) {
      ctx.font = `600 ${12 * d}px system-ui, sans-serif`;
      const t = [this.inMark != null ? 'IN ' + FM.timecode(this.inMark, this.fps) : '', this.outMark != null ? 'OUT ' + FM.timecode(this.outMark, this.fps) : ''].filter(Boolean).join('   ');
      const w = ctx.measureText(t).width + 16 * d;
      ctx.fillStyle = 'rgba(58,50,21,.9)'; ctx.fillRect(c.width - w - 10 * d, c.height - 30 * d, w, 22 * d);
      ctx.fillStyle = '#ffd740'; ctx.fillText(t, c.width - w - 2 * d, c.height - 15 * d);
    }
    drawSubtitles(ctx, this._subRect(), this.sub, d, c.height);
  }

  _subRect() { return this.baseRect(); }

  _shape(ctx, s, r) {
    const d = this.dpr, P = (i) => [r.x + s.points[i] * r.w, r.y + s.points[i + 1] * r.h];
    const lw = Math.max(2 * d, Math.min(6 * d, r.w * 0.0025));
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = css(s.color);
    ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 3 * d;
    const pts = s.points;
    if (s.type === 'ARROW' && pts.length >= 4) {
      const [x1, y1] = P(0), [x2, y2] = P(2);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      const a = Math.atan2(y2 - y1, x2 - x1), hl = lw * 5;
      ctx.beginPath(); ctx.moveTo(x2, y2); ctx.lineTo(x2 - hl * Math.cos(a - 0.45), y2 - hl * Math.sin(a - 0.45)); ctx.lineTo(x2 - hl * Math.cos(a + 0.45), y2 - hl * Math.sin(a + 0.45)); ctx.closePath(); ctx.fill();
    } else if (s.type === 'DOT' && pts.length >= 2) {
      const [x, y] = P(0); ctx.beginPath(); ctx.arc(x, y, lw * 2.6, 0, Math.PI * 2); ctx.fill();
    } else if ((s.type === 'RECT' || s.type === 'ELLIPSE') && pts.length >= 4) {
      const [x1, y1] = P(0), [x2, y2] = P(2);
      ctx.beginPath();
      if (s.type === 'RECT') ctx.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      else ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.type === 'FREEHAND' && pts.length >= 4) {
      ctx.beginPath(); const [x0, y0] = P(0); ctx.moveTo(x0, y0);
      for (let i = 2; i + 1 < pts.length; i += 2) { const [x, y] = P(i); ctx.lineTo(x, y); }
      ctx.stroke();
    } else if (s.type === 'TEXT' && pts.length >= 2) {
      const [x, y] = P(0);
      ctx.shadowBlur = 0;
      ctx.font = `600 ${Math.max(14 * d, r.w * 0.018)}px system-ui, sans-serif`;
      const w = ctx.measureText(s.text || '').width;
      ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(x - 4 * d, y - 18 * d, w + 8 * d, 24 * d);
      ctx.fillStyle = css(s.color); ctx.fillText(s.text || '', x, y);
    }
    ctx.restore();
  }

  async _updateSub() {
    if (!this.subs) return;
    const ms = Math.round(FM.frameToUs(this.cur, this.fps) / 1000);
    if (ms === this.subMs) return;
    this.subMs = ms;
    const s = await this.subs.at(ms);
    if (s.text !== this.sub.text || s.img !== this.sub.img) { this.sub = s; this.dirty = true; this._draw(); }
  }

  // ------------------------------------------------------------------ timeline

  // the timeline shows frames tl.start .. tl.start + tl.span (zoomable like an editor's)
  _tlFix() {
    const total = Math.max(1, this.engine ? this.engine.totalFrames : 1);
    if (!this.tl) this.tl = { start: 0, span: total };
    this.tl.span = Math.max(12, Math.min(total, this.tl.span));
    this.tl.start = Math.max(0, Math.min(total - this.tl.span, this.tl.start));
    return total;
  }
  get tlZoomed() { return this.tl && this.engine && this.tl.span < this.engine.totalFrames - 0.5; }

  /** Keeps the playhead in view while zoomed: pages along when playing, centres it after a jump. */
  _tlFollow(f) {
    if (!this.tlZoomed) return;
    const { start, span } = this.tl;
    if (f >= start && f <= start + span) return;
    this.tl.start = this.playing || this.engine.scanning ? (f >= start + span ? f - span * 0.05 : f - span * 0.95) : f - span / 2;
    this._tlFix();
  }

  _drawTimeline() {
    const c = $('timeline'), ctx = c.getContext('2d'), d = this.dpr;
    if (!c.width || !this.engine) return;
    const total = this._tlFix();
    const { start, span } = this.tl;
    const W = c.width, H = c.height, pad = 10 * d, w = W - 2 * pad;
    const X = f => pad + w * (f - start) / span;
    const ppf = w / span; // pixels per frame
    ctx.clearRect(0, 0, W, H);
    // ruler: frame ticks when close in, time ticks otherwise
    ctx.font = `${10 * d}px ui-monospace, monospace`;
    ctx.fillStyle = '#7d848d'; ctx.strokeStyle = '#3a3f47'; ctx.lineWidth = 1;
    const rulerY = H * 0.62;
    if (ppf >= 6) {
      let lab = 1; for (const s of [1, 2, 5, 10, 12, 24, 48, 120, 240]) { lab = s; if (s * ppf >= 46 * d) break; }
      for (let f = Math.max(0, Math.floor(start)); f <= Math.min(total - 1, start + span); f++) {
        const x = X(f), big = f % lab === 0;
        ctx.fillRect(x, rulerY, 1, big ? 9 * d : 4 * d);
        if (big) ctx.fillText(lab < this.fps ? String(f) : FM.timecode(f, this.fps), x + 2 * d, H - 3 * d);
      }
    } else {
      const pps = ppf * this.fps; // pixels per second
      let step = 1; for (const s of [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600]) { step = s; if (s * pps >= 80 * d) break; }
      const s0 = Math.ceil(start / this.fps / step) * step;
      for (let t = s0; t * this.fps <= start + span; t += step) {
        const x = X(t * this.fps);
        ctx.fillRect(x, rulerY, 1, 7 * d);
        ctx.fillText(FM.clock(t * 1000), x + 2 * d, H - 3 * d);
      }
    }
    // track + cached frames (where stepping is instant)
    const trackY = H * 0.42, trackH = 5 * d;
    ctx.fillStyle = '#23272d'; ctx.fillRect(pad, trackY, w, trackH);
    ctx.fillStyle = 'rgba(64,196,255,.4)';
    for (const f of this.engine.cache.keys()) if (f >= start - 1 && f <= start + span) ctx.fillRect(X(f), trackY, Math.max(1, ppf), trackH);
    // IN / OUT
    if (this.inMark != null || this.outMark != null) {
      const a = this.inMark ?? this.cur, b = this.outMark ?? this.cur;
      ctx.fillStyle = 'rgba(255,215,64,.22)'; ctx.fillRect(X(Math.min(a, b)), 0, Math.max(2, X(Math.max(a, b) + 1) - X(Math.min(a, b))), H);
    }
    // notes
    for (const n of this.p.notes) {
      if (isMarker(n)) continue;
      const a = this.noteStart(n), b = this.noteEnd(n);
      if (b < start - 1 || a > start + span + 1) continue;
      ctx.fillStyle = css(n.color);
      if (b > a || ppf >= 6) ctx.fillRect(X(a), H * 0.12, Math.max(2 * d, X(b + (ppf >= 6 ? 1 : 0)) - X(a)), 7 * d);
      else { ctx.beginPath(); ctx.arc(X(a), H * 0.2, (n.id === this.selId ? 5 : 3.5) * d, 0, Math.PI * 2); ctx.fill(); }
    }
    // quick markers (\\): a thin line through the track with a diamond on top
    for (const n of this.p.notes) {
      if (!isMarker(n)) continue;
      const a = this.noteStart(n);
      if (a < start - 1 || a > start + span + 1) continue;
      const mx = X(a) + (ppf >= 6 ? ppf / 2 : 0), r = (n.id === this.selId ? 6 : 4.5) * d, my = H * 0.2;
      ctx.fillStyle = css(n.color);
      ctx.globalAlpha = 0.75; ctx.fillRect(mx - 0.5 * d, my, 1 * d, H * 0.45); ctx.globalAlpha = 1;
      ctx.beginPath(); ctx.moveTo(mx, my - r); ctx.lineTo(mx + r, my); ctx.lineTo(mx, my + r); ctx.lineTo(mx - r, my); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.lineWidth = 1 * d; ctx.stroke();
    }
    // titles recorded here (T): an amber T badge with a line down through the track
    for (const t of this.titleMarks) {
      const a = this._titleFrame(t);
      if (a < start - 1 || a > start + span + 1) continue;
      const mx = X(a) + (ppf >= 6 ? ppf / 2 : 0), r = 6 * d, my = H * 0.2;
      ctx.fillStyle = TITLE_COLOR;
      ctx.globalAlpha = 0.75; ctx.fillRect(mx - 0.5 * d, my, 1 * d, H * 0.45); ctx.globalAlpha = 1;
      ctx.fillRect(mx - r, my - r, 2 * r, 2 * r);
      ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.lineWidth = 1 * d; ctx.strokeRect(mx - r, my - r, 2 * r, 2 * r);
      ctx.fillStyle = '#000'; ctx.font = `bold ${10 * d}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('T', mx, my + 0.5 * d); ctx.textAlign = 'start'; ctx.textBaseline = 'alphabetic';
    }
    // playhead: when close in it covers the whole frame cell
    const x = X(this.cur);
    ctx.fillStyle = '#fff';
    if (ppf >= 6) { ctx.globalAlpha = 0.25; ctx.fillRect(x, 0, ppf, H); ctx.globalAlpha = 1; ctx.fillRect(x, 0, 2 * d, H); }
    else ctx.fillRect(x - d, 0, 2 * d, H);
    // zoom level / overview of where the view is
    if (this.tlZoomed) {
      ctx.fillStyle = 'rgba(255,255,255,.15)'; ctx.fillRect(pad, 0, w, 2 * d);
      ctx.fillStyle = 'rgba(64,196,255,.9)'; ctx.fillRect(pad + w * start / total, 0, Math.max(3 * d, w * span / total), 2 * d);
    }
    if (this.hoverX != null) {
      const f = this._timelineFrame(this.hoverX);
      ctx.font = `${11 * d}px ui-monospace, monospace`;
      const near = this.titleMarks.find(t => Math.abs(X(this._titleFrame(t)) - this.hoverX * d) < 8 * d);
      const t = near ? 'T  ' + (near.text.length > 70 ? near.text.slice(0, 69) + '…' : near.text) : FM.timecode(f, this.fps) + '  F ' + f;
      const tw = ctx.measureText(t).width;
      const hx = Math.min(W - tw - 6 * d, Math.max(2 * d, this.hoverX * d - tw / 2));
      ctx.fillStyle = 'rgba(0,0,0,.85)'; ctx.fillRect(hx - 3 * d, 3 * d, tw + 6 * d, 14 * d);
      ctx.fillStyle = '#ddd'; ctx.fillText(t, hx, 14 * d);
    }
  }

  /** The picture above the timeline: the frame under the mouse (keyframe first, exact frame a moment later). */
  _hoverPreview() {
    const box = $('hoverPrev');
    if (this.hoverX == null || !this.engine || this.closed) { box.classList.add('hidden'); if (this.hover) this.hover.idle(); return; }
    if (!this.hover || this.hover.engine !== this.engine) {
      if (this.hover) this.hover.close();
      this.hover = new HoverFrames(this.media, this.engine, { width: 192, log: s => this.log(s), onReady: () => this._hoverPreview() });
    }
    const f = this._timelineFrame(this.hoverX), hv = this.hover, r = hv.get(f);
    const c = $('hoverCanvas');
    if (c.width !== hv.w || c.height !== hv.h) { c.width = hv.w; c.height = hv.h; c.style.width = hv.w + 'px'; c.style.height = hv.h + 'px'; }
    const ctx = c.getContext('2d');
    if (r) ctx.drawImage(r.bmp, 0, 0, hv.w, hv.h); else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, hv.w, hv.h); }
    $('hoverTime').textContent = FM.timecode(f, this.fps) + (r && r.exact ? '' : '  …');
    box.classList.toggle('loading', !(r && r.exact));
    const wrapW = $('timeline').clientWidth;
    box.style.left = Math.max(4, Math.min(wrapW - hv.w - 6, this.hoverX - hv.w / 2)) + 'px';
    box.classList.remove('hidden');
  }

  _timelineFrame(cssX) {
    const c = $('timeline'), pad = 10 * this.dpr;
    this._tlFix();
    const f = this.tl.start + (cssX * this.dpr - pad) / (c.width - 2 * pad) * this.tl.span;
    return this.engine.clamp(this.tl.span < 200 ? Math.floor(f) : Math.round(f));
  }

  /** Zoom the timeline around a point (factor < 1 = closer in). */
  tlZoom(factor, cssX) {
    const c = $('timeline'), pad = 10 * this.dpr;
    this._tlFix();
    const rel = Math.max(0, Math.min(1, (cssX * this.dpr - pad) / (c.width - 2 * pad)));
    const at = this.tl.start + rel * this.tl.span;
    this.tl.span *= factor;
    this._tlFix();
    this.tl.start = at - rel * this.tl.span;
    this._tlFix();
    this._drawTimeline();
  }

  // ------------------------------------------------------------------ notes

  _save() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => this.flush(), 300);
  }
  async flush() {
    clearTimeout(this._saveT);
    await Store.saveProject(this.p);
    sync.soon();
  }
  touch(n) { n.updatedAt = Date.now(); this.p.updatedAt = Date.now(); this._save(); this._renderNotes(); this.dirty = true; this._draw(); }

  quickNote(color) {
    if (this.playing) this.pause();
    const a = this.inMark ?? this.cur, b = this.outMark ?? (this.inMark != null ? this.cur : a);
    this.quickRange = [Math.min(a, b), Math.max(a, b)];
    $('quickTitle').textContent = this.quickRange[1] > this.quickRange[0]
      ? `Range ${FM.timecode(this.quickRange[0], this.fps)} → ${FM.timecode(this.quickRange[1], this.fps)}  (${this.quickRange[1] - this.quickRange[0] + 1} frames)`
      : `Frame ${FM.timecode(this.quickRange[0], this.fps)}  ·  F ${this.quickRange[0]}`;
    $('quickText').value = '';
    this.quickColor = color ?? Settings.noteColor ?? PALETTE[0];
    this._colors($('quickColors'), () => this.quickColor, c => { this.quickColor = c; });
    $('quick').classList.remove('hidden');
    $('quickText').focus(); // at once, so the first letter typed is not lost
    setTimeout(() => $('quickText').focus(), 0);
  }
  saveQuick() {
    if (!this.quickRange) return;
    const [a, b] = this.quickRange;
    const n = newNote(this.frameUs(a), this.frameUs(b), $('quickText').value.trim(), this.quickColor);
    Settings.noteColor = this.quickColor; // remembered for the next N / Enter
    if (this.view.scale > 1.05) n.zoom = { ...this.view };
    this.p.notes.push(n); sortNotes(this.p);
    this.inMark = this.outMark = null;
    this.closeQuick();
    this.selId = n.id;
    this.touch(n);
    flash('Note saved');
    return n;
  }
  /** T: pause, and note a YouTube title idea (with the film and frame it came from). */
  async titleRecorder() {
    if (this.playing) this.pause();
    await recordTitle({ film: this.p.displayName, projectId: this.p.id, atUs: this.frameUs(this.cur), timecode: FM.timecode(this.cur, this.fps) });
    $('overlay').focus();
    sync.soon();
  }

  _titleFrame(t) { return FM.usToFrame(t.atUs + this.off, this.fps); }
  /** Titles recorded in this film, shown as T marks on the timeline. */
  async _loadTitleMarks() {
    this.titleMarks = (await Titles.all()).filter(t => t.projectId === this.p.id && t.atUs != null);
    this._drawTimeline();
  }

  /** \\ (backslash): a marker at the frame on screen – no text, playing carries on. */
  quickMark() {
    if (!this.engine) return;
    const f = this.cur, us = this.frameUs(f);
    if (this.p.notes.some(n => isMarker(n) && this.noteStart(n) === f)) { flash('Marker already here'); return; }
    const n = newNote(us, us, '', MARKER_COLOR);
    n.tags = [MARKER_TAG];
    this.p.notes.push(n); sortNotes(this.p);
    n.updatedAt = Date.now(); this.p.updatedAt = Date.now(); this._save();
    this._renderNotes(); this._drawTimeline();
    const count = this.p.notes.filter(isMarker).length;
    flash(`◆ Marker ${count} · ${FM.timecode(f, this.fps)}`);
    return n;
  }
  closeQuick() { $('quick').classList.add('hidden'); this.quickRange = null; $('overlay').focus(); }

  _colors(el, get, set) {
    el.innerHTML = '';
    PALETTE.forEach((c, i) => {
      const s = document.createElement('div');
      s.className = 'swatch' + (get() === c ? ' sel' : '');
      s.title = 'Key ' + (i + 1);
      s.style.background = css(c);
      s.onclick = () => { set(c); this._colors(el, get, set); };
      el.appendChild(s);
    });
  }

  _renderNotes() {
    const list = $('notes');
    const q = $('search').value.trim().toLowerCase();
    const here = $('hereOnly').checked, marks = $('markersOnly').checked;
    const notes = this.p.notes.filter(n => (!marks || isMarker(n)) && (!q || (q === 'marker' && isMarker(n)) || (n.text || '').toLowerCase().includes(q)) && (!here || (this.cur >= this.noteStart(n) && this.cur <= this.noteEnd(n))));
    list.innerHTML = '';
    const markNo = new Map(); this.p.notes.filter(isMarker).forEach((n, i) => markNo.set(n.id, i + 1));
    for (const n of notes) {
      const row = document.createElement('div');
      const mk = isMarker(n);
      row.className = 'note' + (mk ? ' marker' : '') + (n.id === this.selId ? ' sel' : '');
      row.dataset.id = n.id;
      const a = this.noteStart(n), b = this.noteEnd(n);
      const title = (n.text || '').trim();
      row.innerHTML = `<div class="dot" style="background:${css(n.color)}"></div><div><div class="nt">${FM.timecode(a, this.fps)}${b > a ? ' → ' + FM.timecode(b, this.fps) : ''}${n.shapes.length ? ' · ✏' + n.shapes.length : ''}</div><div class="nx${title ? '' : ' empty'}">${title ? esc(title.length > 300 ? title.slice(0, 300) + '…' : title) : (mk ? 'Marker ' + markNo.get(n.id) : 'no text')}</div></div>`;
      row.onclick = () => this.openNote(n);
      list.appendChild(row);
    }
    if (!notes.length) list.innerHTML = `<div class="muted" style="padding:14px">${marks ? 'No markers yet. Press \\ (backslash) while watching to drop one.' : this.p.notes.length ? 'No matching notes' : 'No notes yet. Press N or double-click the picture to add one.'}</div>`;
    this._markActive();
    this._renderEditor();
  }

  _markActive() {
    const ids = new Set(this.activeNotes().map(n => n.id));
    for (const row of $('notes').children) row.classList && row.classList.toggle('active', ids.has(row.dataset.id));
    if ($('hereOnly').checked && !this.playing) { const key = [...ids].join(); if (key !== this._hereKey) { this._hereKey = key; this._renderNotes(); } }
  }

  openNote(n) {
    this.selId = n.id;
    this.goTo(this.noteStart(n));
    if (n.zoom && n.zoom.scale > 1) this.setView(n.zoom);
    this._renderNotes();
  }

  _renderEditor() {
    const n = this.p.notes.find(x => x.id === this.selId);
    $('editor').classList.toggle('hidden', !n);
    if (!n) return;
    const a = this.noteStart(n), b = this.noteEnd(n);
    $('edTime').textContent = FM.timecode(a, this.fps) + (b > a ? ' → ' + FM.timecode(b, this.fps) + `  (${b - a + 1} frames)` : '');
    if (document.activeElement !== $('edText')) $('edText').value = n.text || '';
    this._colors($('edColors'), () => n.color, c => { n.color = c; Settings.noteColor = c; this.touch(n); });
    $('edZoom').textContent = n.zoom ? 'Zoom saved ✓' : 'Save zoom';
  }

  deleteNote(n) {
    this.p.notes = this.p.notes.filter(x => x !== n);
    this.p.deletedNotes[n.id] = Date.now();
    if (this.selId === n.id) this.selId = null;
    this.p.updatedAt = Date.now();
    this._save(); this._renderNotes(); this.dirty = true; this._draw();
  }

  // drawings: on the selected note if it is on this frame, otherwise on a new note here
  _drawTarget() {
    let n = this.p.notes.find(x => x.id === this.drawNoteId);
    if (n && this.cur >= this.noteStart(n) && this.cur <= this.noteEnd(n)) return n;
    n = this.p.notes.find(x => x.id === this.selId);
    if (n && this.cur >= this.noteStart(n) && this.cur <= this.noteEnd(n)) { this.drawNoteId = n.id; return n; }
    n = newNote(this.frameUs(this.cur), this.frameUs(this.cur), '', this.toolColor);
    if (this.view.scale > 1.05) n.zoom = { ...this.view };
    this.p.notes.push(n); sortNotes(this.p);
    this.drawNoteId = this.selId = n.id;
    return n;
  }

  setDrawMode(on) {
    this.drawMode = on;
    if (on && this.playing) this.pause();
    $('tools').classList.toggle('hidden', !on);
    $('bDraw').classList.toggle('on', on);
    $('stagewrap').classList.toggle('drawing', on);
    for (const b of $('tools').querySelectorAll('[data-tool]')) b.classList.toggle('on', b.dataset.tool === this.tool);
    if (!on) this.drawNoteId = null;
    this.dirty = true; this._draw();
  }

  // ------------------------------------------------------------------ UI wiring

  _on(el, ev, fn, opt) { el.addEventListener(ev, fn, opt); this.handlers.push([el, ev, fn, opt]); }

  _bindUi() {
    $('title').textContent = this.p.displayName + (this.file.name !== this.p.displayName ? '  ·  ' + this.file.name : '');
    $('player').classList.remove('hidden');
    $('library').classList.add('hidden');
    this._updateLinkBtn();
    this._loadTitleMarks();
    this._on(window, 'fn-titles', () => this._loadTitleMarks());
    this._on(sync, 'titles', () => this._loadTitleMarks());
    this._on(window, 'resize', () => this._resize());
    this._on($('back'), 'click', () => this.close());
    this._on($('bPlay'), 'click', () => this.togglePlay());
    this._on($('bSkipBack'), 'click', () => this.step(-Math.round(this.fps)));
    this._on($('bSkipFwd'), 'click', () => this.step(Math.round(this.fps)));
    for (const [id, dir] of [['bStepBack', -1], ['bStepFwd', 1]]) {
      const el = $(id);
      let t = null, held = false;
      this._on(el, 'pointerdown', e => { e.preventDefault(); held = false; t = setTimeout(() => { held = true; this.startHold(dir); }, 300); });
      const up = () => { clearTimeout(t); if (held) this.stopHold(); else if (t) this.step(dir); t = null; };
      this._on(el, 'pointerup', up);
      this._on(el, 'pointerleave', () => { if (held) { clearTimeout(t); t = null; this.stopHold(); } });
    }
    this._on($('bSpeed'), 'click', e => this.cycleSpeed(e.shiftKey ? -1 : 1));
    this._on($('bSpeed'), 'contextmenu', e => { e.preventDefault(); this.cycleSpeed(-1); });
    this._on($('bIn'), 'click', () => this.markIn());
    this._on($('bOut'), 'click', () => this.markOut());
    this._on($('bNote'), 'click', () => this.quickNote());
    this._on($('quickSave'), 'click', () => this.saveQuick());
    this._on($('quickCancel'), 'click', () => this.closeQuick());
    this._on($('quickText'), 'keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.saveQuick(); }
      if (e.key === 'Escape') this.closeQuick();
    });
    this._colors($('toolColors'), () => this.toolColor, c => { this.toolColor = c; });
    this._on($('bDraw'), 'click', () => this.setDrawMode(!this.drawMode));
    for (const b of $('tools').querySelectorAll('[data-tool]')) this._on(b, 'click', () => { this.tool = b.dataset.tool; this.setDrawMode(true); });
    this._on($('bUndo'), 'click', () => this.undoShape());
    this._on($('panelBtn'), 'click', () => { $('panel').classList.toggle('hidden'); setTimeout(() => this._resize(), 0); });
    this._on($('search'), 'input', () => this._renderNotes());
    this._on($('hereOnly'), 'change', () => this._renderNotes());
    this._on($('markersOnly'), 'change', () => this._renderNotes());
    this._on($('edText'), 'input', () => { const n = this.p.notes.find(x => x.id === this.selId); if (n) { n.text = $('edText').value; n.updatedAt = Date.now(); this.p.updatedAt = Date.now(); this._save(); clearTimeout(this._listT); this._listT = setTimeout(() => this._renderNotes(), 400); this.dirty = true; this._draw(); } });
    this._on($('edText'), 'keydown', e => e.stopPropagation());
    this._on($('search'), 'keydown', e => e.stopPropagation());
    this._on($('edClose'), 'click', () => { this.selId = null; this._renderNotes(); });
    this._on($('edSetStart'), 'click', () => { const n = this._sel(); if (n) { n.startUs = this.frameUs(this.cur); if (n.endUs < n.startUs) n.endUs = n.startUs; this.touch(n); } });
    this._on($('edSetEnd'), 'click', () => { const n = this._sel(); if (n) { const u = this.frameUs(this.cur); if (u < n.startUs) { n.endUs = n.startUs; n.startUs = u; } else n.endUs = u; this.touch(n); } });
    this._on($('edZoom'), 'click', () => { const n = this._sel(); if (n) { n.zoom = this.view.scale > 1.05 ? { ...this.view } : null; this.touch(n); } });
    this._on($('edDraw'), 'click', () => { const n = this._sel(); if (n) { this.goTo(this.noteStart(n)); this.drawNoteId = n.id; this.setDrawMode(true); } });
    this._on($('edDelete'), 'click', async () => { const n = this._sel(); if (n && await dialog({ title: 'Delete this note?', body: esc(noteTitle(n) || '(no text)'), buttons: [{ label: 'Cancel', value: 'no' }, { label: 'Delete', value: 'yes', cls: 'danger' }] }) === 'yes') this.deleteNote(n); });
    this._on($('timecode'), 'click', () => this.goToDialog());
    this._on($('frameInfo'), 'click', () => this.fpsDialog());
    this._on($('zoomChip'), 'click', () => this.setView({ scale: 1, cx: 0.5, cy: 0.5 }));
    this._on($('bSubs'), 'click', () => this.subsDialog());
    this._on($('bAudio'), 'click', () => this.audioDialog());
    this._on($('volume'), 'input', () => this.audio && this.audio.setVolume(+$('volume').value));
    this._applyBrightness(Settings.brightness, true);
    this._on($('brightness'), 'input', () => this._applyBrightness(Math.pow(2, +$('brightness').value), false));
    this._on($('brightness'), 'change', () => this._applyBrightness(Math.pow(2, +$('brightness').value), true));
    this._on($('brightness'), 'dblclick', () => this._applyBrightness(1, true));
    this._on($('bResetLook'), 'click', () => { this._applyBrightness(1, true); flash('Picture reset to default'); });
    this._on($('bHelp'), 'click', () => this.help());
    this._on($('linkBtn'), 'click', () => (this.onPhoneFile && this.switchToPc && $('linkBtn').textContent.startsWith('🎞')) ? this.switchToPc() : openLinkDialog(this));
    this._on($('sync'), 'click', () => document.getElementById('libSync').click());
    this._bindStage();
    this._bindTimeline();
    this._bindKeys();
  }

  /**
   * Brightness slider. HDR films: exposure inside the HDR conversion (highlights roll off properly);
   * while dragging a quick preview, on release the frames are rebuilt. Other videos: a display filter.
   */
  _applyBrightness(v, final) {
    Settings.brightness = v;
    $('brightness').value = String(Math.log2(v));
    $('brightness').title = `Brightness ${Math.round(v * 100)}% (double-click: 100%)`;
    const l = $('brightLabel'); if (l) l.textContent = Math.round(v * 100) + '%';
    const e = this.engine;
    if (e && e.hdrScreen) {
      // HDR screen: the brightness is applied while drawing – instant, nothing to rebuild
      $('video').style.filter = '';
      e.setExposure(v);
      this.dirty = true; this._draw();
    } else if (e && e.isHdr) {
      const applied = e.exposure || 1;
      $('video').style.filter = !final && Math.abs(v / applied - 1) > 0.01 ? `brightness(${(v / applied).toFixed(3)})` : '';
      if (final) e.setExposure(v);
    } else {
      if (e) e.exposure = v; // used if the film turns out to be HDR
      $('video').style.filter = Math.abs(v - 1) < 0.01 ? '' : `brightness(${v.toFixed(3)})`;
    }
  }

  /** Shows which way an HDR film is shown; hover for the reason. */
  /** On-screen playback meter: frames per second, frames ready ahead, conversion time, what holds playing up. */
  toggleMeter() {
    const m = $('meter');
    this.meterOn = !this.meterOn;
    m.classList.toggle('hidden', !this.meterOn);
    clearInterval(this._meterT);
    if (!this.meterOn) return;
    const upd = () => {
      const e = this.engine; if (!e) return;
      const s = e.liveStats();
      if (!s) { m.classList.remove('bad'); m.textContent = e.lastPlayStats ? 'Last play: ' + e.lastPlayStats.replace(/; /g, '\n').replace(/, (late|frames ready)/g, ',\n$1') : 'Play the film to measure it'; return; }
      const want = this.fps * s.rate / s.stride; // pictures per second that should be shown
      const bad = s.fps < want * 0.9 || s.ahead < 4;
      m.classList.toggle('bad', bad);
      const thin = s.stride > 1 ? `   (${s.rate}×: every ${s.stride === 2 ? '2nd' : s.stride === 3 ? '3rd' : s.stride + 'th'} frame)` : s.rate !== 1 ? `   (${s.rate}×: every frame)` : '';
      m.textContent = `${s.fps.toFixed(1)} / ${want.toFixed(1)} fps${thin}   ready ahead ${s.ahead}\n` +
        `conversion ${s.conv.toFixed(1)} ms/frame   skipped ${s.skipped}   late ${s.late}×\n` +
        `waiting: decoder ${(s.waitDecoder / 1000).toFixed(1)} s · conversion ${(s.waitConvert / 1000).toFixed(1)} s · file ${(s.readMs / 1000).toFixed(1)} s`;
    };
    upd(); this._meterT = setInterval(upd, 250);
  }

  _hdrBadge() {
    const e = this.engine, b = $('hdrBadge');
    if (!e || !e.isHdr) { b.classList.add('hidden'); return; }
    const real = !!e.hdrScreen;
    b.classList.remove('hidden'); b.classList.toggle('real', real);
    b.textContent = real ? 'HDR ✓ real HDR' : 'HDR → SDR';
    b.title = (real ? 'This HDR film goes to your HDR screen as real HDR (like PotPlayer).'
      : 'This HDR film is tone-mapped to an ordinary picture (like mpv/VLC on an SDR screen).') + '\nScreen: ' + (this.screenNote || 'not checked');
  }

  _sel() { return this.p.notes.find(x => x.id === this.selId); }

  /** Watching the movie's phone file (the one its notes are timed to), not a PC copy. */
  get onPhoneFile() {
    // any file already part of this movie (its own file or a linked copy): offer switching to another copy
    return this.fileKey === this.p.key || (this.p.files || []).some(f => f.key === this.fileKey);
  }

  _updateLinkBtn() {
    const linked = (this.p.files || []).some(f => f.key === this.fileKey) && this.p.key !== this.fileKey;
    const own = this.p.notes.length > 0 || linked || this.p.fpsSource !== 'assumed';
    $('linkBtn').textContent = this.onPhoneFile && own ? '🎞 Switch to another file' : '📱 Link phone file';
    $('linkBtn').title = this.onPhoneFile && own ? 'Watch this movie in another copy (e.g. the 4K file), with these notes' : 'Link the phone version of this movie';
    $('linkBtn').classList.toggle('on', linked);
  }

  markIn() { this.inMark = this.cur; if (this.outMark != null && this.outMark < this.inMark) this.outMark = null; flash('IN ' + FM.timecode(this.cur, this.fps)); this.dirty = true; this._draw(); }
  markOut() { this.outMark = this.cur; if (this.inMark != null && this.inMark > this.outMark) { const t = this.inMark; this.inMark = this.outMark; this.outMark = t; } this.dirty = true; this._draw();
    if (this.inMark != null) this.quickNote(); // IN then OUT: straight to the note box, in the last colour used
    else flash('OUT ' + FM.timecode(this.cur, this.fps));
  }

  /** The speed button: each click one step faster, after 4× back to 1×. Right-click / Shift+click goes slower, after 0.25× back to 1×. */
  cycleSpeed(d) {
    const s = this.speed;
    const next = d > 0 ? (s >= SPEEDS[SPEEDS.length - 1] ? 1 : SPEEDS.find(x => x > s))
      : (s <= SPEEDS[0] ? 1 : [...SPEEDS].reverse().find(x => x < s));
    this.setSpeed(next);
  }
  /** [ and ]: one step slower / faster (stops at 0.25× and 4×). */
  stepSpeed(d) {
    const i = SPEEDS.indexOf(this.speed);
    this.setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (i < 0 ? SPEEDS.indexOf(1) : i) + d))]);
  }
  setSpeed(v) {
    this.speed = v;
    $('bSpeed').textContent = v + '×';
    $('bSpeed').classList.toggle('on', v !== 1);
    if (this.playing) { this.pause(); this.play(); }
    flash(v === 1 ? '1× normal speed' : `${v}× (sound plays at 1× only)`);
  }

  undoShape() {
    const n = this.p.notes.find(x => x.id === this.drawNoteId) || this._sel();
    if (n && n.shapes.length) { n.shapes.pop(); this.touch(n); }
  }

  _bindStage() {
    const ov = $('overlay');
    ov.tabIndex = 0;
    this._on(ov, 'wheel', e => { e.preventDefault(); this.zoomAt(Math.pow(1.0018, -e.deltaY), e.offsetX, e.offsetY); }, { passive: false });
    let down = null, clickT = null;
    this._on(ov, 'pointerdown', e => {
      ov.focus();
      ov.setPointerCapture(e.pointerId);
      down = { x: e.offsetX, y: e.offsetY, cx: this.view.cx, cy: this.view.cy, moved: false, button: e.button };
      if (this.drawMode && e.button === 0) {
        const [u, v] = this.toPic(e.offsetX, e.offsetY);
        if (this.tool === 'TEXT') { down.text = true; return; }
        this.drawing = { id: crypto.randomUUID().slice(0, 16), type: this.tool, points: this.tool === 'DOT' ? [u, v] : [u, v, u, v], color: this.toolColor, text: '' };
        this.dirty = true; this._draw();
      }
    });
    this._on(ov, 'pointermove', e => {
      if (!down) return;
      const dx = e.offsetX - down.x, dy = e.offsetY - down.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) down.moved = true;
      if (this.drawing) {
        const [u, v] = this.toPic(e.offsetX, e.offsetY);
        if (this.drawing.type === 'FREEHAND') this.drawing.points.push(u, v);
        else if (this.drawing.type !== 'DOT') { this.drawing.points[2] = u; this.drawing.points[3] = v; }
        this.dirty = true; this._draw();
      } else if (!this.drawMode && this.view.scale > 1 && down.moved) {
        const r = this.picRect();
        this.setView({ scale: this.view.scale, cx: down.cx - dx * this.dpr / r.w, cy: down.cy - dy * this.dpr / r.h });
      }
    });
    this._on(ov, 'pointerup', async e => {
      const d = down; down = null;
      if (!d) return;
      if (this.drawing) {
        const s = this.drawing; this.drawing = null;
        const big = s.type === 'DOT' || s.type === 'FREEHAND' || Math.hypot(s.points[2] - s.points[0], s.points[3] - s.points[1]) > 0.004;
        if (big) { const n = this._drawTarget(); n.shapes.push(s); this.touch(n); }
        this.dirty = true; this._draw();
        return;
      }
      if (d.text) {
        const [u, v] = this.toPic(e.offsetX, e.offsetY);
        const t = await prompt('Text label', '');
        if (t) { const n = this._drawTarget(); n.shapes.push({ id: crypto.randomUUID().slice(0, 16), type: 'TEXT', points: [u, v], color: this.toolColor, text: t }); this.touch(n); }
        return;
      }
      if (d.moved || d.button !== 0 || this.drawMode) return;
      clearTimeout(clickT);
      clickT = setTimeout(() => this.togglePlay(), 220); // single click: play / pause (unless it becomes a double click)
    });
    this._on(ov, 'dblclick', e => { clearTimeout(clickT); if (!this.drawMode) this.quickNote(); });
  }

  _bindTimeline() {
    const t = $('timeline');
    let scrubbing = false, panning = null, pending = false, last = -1;
    const seek = async f => {
      last = f;
      if (pending) return;
      pending = true;
      while (true) { const target = last; await this.engine.showApprox(target); if (last === target) break; }
      pending = false;
    };
    // wheel: zoom around the cursor; Shift+wheel (or a sideways wheel): move along
    this._on(t, 'wheel', e => {
      if (!this.engine) return;
      e.preventDefault();
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const dx = e.shiftKey ? e.deltaY : e.deltaX;
        this._tlFix(); this.tl.start += dx / t.clientWidth * this.tl.span; this._tlFix(); this._drawTimeline();
      } else this.tlZoom(Math.pow(1.0025, e.deltaY), e.offsetX);
    }, { passive: false });
    this._on(t, 'dblclick', () => { this.tl = null; this._drawTimeline(); });
    this._on(t, 'pointerdown', e => {
      if (!this.engine) return;
      t.setPointerCapture(e.pointerId);
      // the ruler (lower part) pans when zoomed in; the rest scrubs
      if (this.tlZoomed && e.offsetY > t.clientHeight * 0.6) { panning = { x: e.offsetX, start: this.tl.start }; return; }
      scrubbing = true; this._wasPlaying = this.playing; if (this.playing) this.pause();
      seek(this._timelineFrame(e.offsetX));
    });
    this._on(t, 'pointermove', e => {
      this.hoverX = e.offsetX;
      if (panning) { this.tl.start = panning.start - (e.offsetX - panning.x) / t.clientWidth * this.tl.span; this._tlFix(); }
      this._drawTimeline();
      this._hoverPreview();
      if (scrubbing) seek(this._timelineFrame(e.offsetX));
    });
    this._on(t, 'pointerleave', () => { this.hoverX = null; this._drawTimeline(); this._hoverPreview(); });
    this._on(t, 'pointerup', async e => {
      if (panning) { panning = null; return; }
      if (!scrubbing) return;
      scrubbing = false;
      const f = this._timelineFrame(e.offsetX);
      last = f;
      while (pending) await new Promise(r => setTimeout(r, 10));
      await this.goTo(f);
      if (this._wasPlaying) this.play();
    });
  }

  _bindKeys() {
    let holdT = null, holdDir = 0, holding = false;
    this._on(window, 'keydown', e => {
      // ↑ ↓ do nothing in the player (not even on a focused volume / brightness slider); text boxes keep them
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !$('dlg').open && !(e.target.tagName === 'TEXTAREA' || e.target.isContentEditable || (e.target.tagName === 'INPUT' && e.target.type !== 'range'))) { e.preventDefault(); return; }
      if (keyForControl(e) || $('dlg').open) return;
      const k = e.key;
      if ((k === 'ArrowLeft' || k === 'ArrowRight') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const dir = k === 'ArrowRight' ? 1 : -1;
        if (e.repeat) { if (!holding && !holdT) holdT = setTimeout(() => { holding = true; this.startHold(dir); }, 150); return; }
        holdDir = dir; holding = false; clearTimeout(holdT); holdT = null;
        this.step(dir);
        return;
      }
      const ctrl = e.ctrlKey || e.metaKey;
      switch (true) {
        case k === ' ' || k === 'k' || k === 'K': e.preventDefault(); this.togglePlay(); break;
        case k === 'ArrowLeft' && e.shiftKey: e.preventDefault(); this.step(-Math.round(this.fps)); break;
        case k === 'ArrowRight' && e.shiftKey: e.preventDefault(); this.step(Math.round(this.fps)); break;
        case k === 'ArrowLeft' && ctrl: e.preventDefault(); this.step(-Math.round(this.fps * 10)); break;
        case k === 'ArrowRight' && ctrl: e.preventDefault(); this.step(Math.round(this.fps * 10)); break;
        case k === ',' : this.step(-1); break;
        case k === '.' : this.step(1); break;
        case k === 'i' || k === 'I': this.markIn(); break;
        case k === 'o' || k === 'O': e.preventDefault(); this.markOut(); break;
        case k === 'n' || k === 'N' || k === 'Enter': e.preventDefault(); this.quickNote(); break;
        case /^[1-9]$/.test(k) && !ctrl && !e.altKey: {
          // 1–9: a new note in that colour (or recolour the note box if it is already open)
          e.preventDefault();
          const c = PALETTE[+k - 1];
          if (c === undefined) break;
          if (this.quickRange) { this.quickColor = c; this._colors($('quickColors'), () => this.quickColor, x => { this.quickColor = x; }); $('quickText').focus(); }
          else this.quickNote(c);
          break;
        }
        case k === 'd' || k === 'D': this.setDrawMode(!this.drawMode); break;
        case k === 'z' && ctrl: e.preventDefault(); this.undoShape(); break;
        case k === '0' || k === 'z' || k === 'Z': this.setView({ scale: 1, cx: 0.5, cy: 0.5 }); break;
        case k === '+' || k === '=': { const c = $('overlay'); this.zoomAt(1.25, c.clientWidth / 2, c.clientHeight / 2); break; }
        case k === '-': { const c = $('overlay'); this.zoomAt(0.8, c.clientWidth / 2, c.clientHeight / 2); break; }
        case k === 'g' || k === 'G': e.preventDefault(); this.goToDialog(); break;
        case k === '[': this.stepSpeed(-1); break;
        case k === ']': this.stepSpeed(1); break;
        case k === 'm' || k === 'M': { const v = +$('volume').value ? 0 : 1; $('volume').value = v; this.audio.setVolume(v); flash(v ? 'Sound on' : 'Muted'); break; }
        case k === 'p' || k === 'P': $('panelBtn').click(); break;
        case k === 'Home': this.goTo(0); break;
        case k === 'End': this.goTo(this.engine.totalFrames - 1); break;
        case k === 'Escape':
          if (this.drawMode) this.setDrawMode(false);
          else if (this.inMark != null || this.outMark != null) { this.inMark = this.outMark = null; this.dirty = true; this._draw(); }
          else if (this.view.scale > 1) this.setView({ scale: 1, cx: 0.5, cy: 0.5 });
          break;
        case k === '?': this.help(); break;
        case (k === 'h' || k === 'H') && !ctrl && !e.altKey: this.subShift(e.shiftKey ? -1000 : -100); break;
        case (k === 'j' || k === 'J') && !ctrl && !e.altKey: this.subShift(e.shiftKey ? 1000 : 100); break;
        case (k === 'l' || k === 'L') && !ctrl && !e.altKey: e.preventDefault(); this.subSyncHere(); break;
        case (k === 't' || k === 'T') && !ctrl && !e.altKey: e.preventDefault(); this.titleRecorder(); break;
        case k === '\\' && !ctrl && !e.altKey: e.preventDefault(); this.quickMark(); break;
        case k === 's' || k === 'S': this.toggleMeter(); break;
      }
    });
    this._on(window, 'keyup', e => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { clearTimeout(holdT); holdT = null; if (holding) { holding = false; this.stopHold(); } }
    });
    this._on(window, 'blur', () => { if (holding) { holding = false; this.stopHold(); } });
  }

  jumpNote(d) {
    const notes = this.p.notes;
    if (!notes.length) return;
    let n;
    if (d > 0) n = notes.find(x => this.noteStart(x) > this.cur) || notes[0];
    else n = [...notes].reverse().find(x => this.noteStart(x) < this.cur) || notes[notes.length - 1];
    this.openNote(n);
  }

  async goToDialog() {
    const t = await prompt('Go to frame or time', FM.timecode(this.cur, this.fps), 'Frame (1234), relative (+10, -5), time (1:02:03), timecode (01:02:03:12) or seconds (75.5s)');
    if (t == null) return;
    const f = FM.parseGoTo(t, this.fps, this.cur);
    if (f == null) flash('Didn\'t understand that'); else this.goTo(f);
  }

  async fpsDialog() {
    const t = await prompt('Frame rate of this file', FM.fpsLabel(this.fps), `Detected from the file: ${FM.fpsLabel(this.media.fps)} fps. Notes are stored by time, so they stay put.`);
    if (t == null) return;
    const v = parseFloat(t.replace(',', '.'));
    if (!(v > 1 && v < 500)) { flash('Not a frame rate'); return; }
    const us = FM.frameToUs(this.cur, this.fps);
    await Store.set('fps:' + this.fileKey, v);
    this.engine.setFps(v);
    this.goTo(FM.usToFrame(us, v));
    this._renderNotes();
  }

  async audioDialog() {
    const tracks = this.media.audioTracks;
    if (!tracks.length) { flash('No audio in this file'); return; }
    const v = await choose('Audio track', tracks.map(t => ({ label: t.label, value: t.id, sel: this.audio.track && this.audio.track.id === t.id })));
    if (v == null) return;
    const was = this.playing;
    if (was) this.pause();
    this.audio.select(v);
    Store.set('audiosel:' + this.fileKey, v);
    this.audio.warmUp();
    if (was) this.play();
  }

  async subsDialog() {
    const s = this.subs;
    const items = [{ label: 'Off', value: 'off', sel: s.selected === 'off' }];
    for (const t of s.tracks) items.push({ label: subLabel(t), value: 'track:' + t.number, sel: s.selected === 'track:' + t.number });
    if (s.selected === 'file') items.push({ label: 'From file (loaded)', value: 'file', sel: true });
    items.push({ label: 'Load subtitle file (.srt, .ass, .vtt)…', value: 'load' });
    if (s.cues.length) items.push({ label: `⏱ Timing…  (${this._subSyncText()})`, value: 'sync' });
    const v = await choose(s.tracks.length ? 'Subtitles' : 'Subtitles (none in this file)', items);
    if (v == null || v === 'file') return;
    if (v === 'off') { s.off(); return; }
    if (v === 'sync') { this.subSyncDialog(); return; }
    if (v === 'load') {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.srt,.ass,.ssa,.vtt,.sub,text/*';
      inp.onchange = async () => { try { const n = await s.loadFile(inp.files[0]); flash(`Subtitles loaded (${n})`); } catch (e) { flash(e.message, 4000); } };
      inp.click();
      return;
    }
    const t = s.tracks.find(x => 'track:' + x.number === v);
    try {
      flash('Loading subtitles…', 60000);
      await s.select(t, false, p => flash(`Loading subtitles… ${Math.round(p * 100)}%`, 60000));
      flash(s.cues.length ? 'Subtitles: ' + subLabel(t) : 'No subtitles found in that track', 2500);
    } catch (e) { flash(e.message, 4000); }
  }

  _subSyncText() {
    const s = this.subs, d = s.delay / 1000;
    return (d === 0 ? 'on time' : `${d > 0 ? '+' : ''}${d.toFixed(Math.abs(d) < 10 ? 2 : 1)} s`) + (s.scale !== 1 ? ` · speed ×${s.scale.toFixed(4)}` : '');
  }

  /** H / J: subtitles earlier / later (0.1 s; with Shift 1 s). */
  subShift(ms) {
    const s = this.subs; if (!s || !s.cues.length) { flash('No subtitles on – choose some with CC'); return; }
    s.setSync(s.delay + ms);
    flash('Subtitles ' + this._subSyncText() + (ms < 0 ? '  (earlier)' : '  (later)'));
  }

  /**
   * L: "this line is being said right now" – pick the line from the ones around, and the subtitles
   * move to match. Done twice, far apart, it also fixes subtitles made for another frame rate.
   */
  async subSyncHere() {
    const s = this.subs; if (!s || !s.cues.length) { flash('No subtitles on – choose some with CC'); return; }
    if (this.playing) this.pause();
    const now = FM.frameToUs(this.cur, this.fps) / 1000;
    const c = s.cues;
    let near = 0, bd = Infinity;
    c.forEach((q, i) => { const d = Math.abs(s.shownAt(q.startMs) - now); if (d < bd) { bd = d; near = i; } });
    const from = Math.max(0, near - 8), to = Math.min(c.length - 1, near + 8);
    const items = [];
    for (let i = from; i <= to; i++) {
      const t = (c[i].text || '').replace(/\n/g, ' / ').replace(/<[^>]+>/g, '');
      const off = (s.shownAt(c[i].startMs) - now) / 1000;
      items.push({ label: `${off >= 0 ? '+' : ''}${off.toFixed(1)} s   ${t.length > 70 ? t.slice(0, 69) + '…' : t}`, value: String(i), sel: i === near });
    }
    const v = await choose('Which line is being said right now?', items);
    $('overlay').focus();
    if (v == null) return;
    const cue = c[+v].startMs;
    // two points far apart: speed and delay; otherwise just the delay
    const prev = (s.anchors || []).filter(a => Math.abs(a.cue - cue) > 20000).pop();
    if (prev) {
      const scale = (now - prev.at) / (cue - prev.cue);
      if (scale > 0.9 && scale < 1.1) {
        s.setSync(now - cue * scale, scale, [prev, { cue, at: now }]);
        flash(`Subtitles synced at two points (${this._subSyncText()})`, 3500);
        return;
      }
    }
    s.setSync(now - cue * s.scale, s.scale, [{ cue, at: now }]);
    flash(`Subtitles synced: ${this._subSyncText()}  – do it again far later in the film if they drift`, 4000);
  }

  async subSyncDialog() {
    const s = this.subs;
    const presets = [['1', 'Same speed'], ['0.95904', 'Made for 25 fps → this is 23.976'], ['1.04271', 'Made for 23.976 → this is 25 fps'], ['0.96', 'Made for 25 fps → this is 24'], ['1.04167', 'Made for 24 → this is 25 fps'], ['1.001', 'Made for 24 → this is 23.976'], ['0.999', 'Made for 23.976 → this is 24']];
    const known = presets.some(p => Math.abs(+p[0] - s.scale) < 1e-4);
    const res = await dialog({
      title: 'Subtitle timing',
      body: `<label class="field">Delay in seconds (+ = later, − = earlier)<input id="subDelay" type="number" step="0.1" value="${(s.delay / 1000).toFixed(2)}"></label>
        <label class="field">Frame rate fix<select id="subScale">${presets.map(p => `<option value="${p[0]}" ${Math.abs(+p[0] - s.scale) < 1e-4 ? 'selected' : ''}>${p[1]}</option>`).join('')}${known ? '' : `<option value="${s.scale}" selected>From syncing: ×${s.scale.toFixed(5)}</option>`}</select></label>
        <p class="muted small">Quick keys while watching: <b>H</b> earlier, <b>J</b> later (0.1 s, with Shift 1 s). <b>L</b>: pick the line being said right now – do it once near the start and once near the end and the subtitles fit the whole film.</p>`,
      buttons: [{ label: 'Reset', value: 'reset' }, { label: 'Cancel', value: null }, { label: 'Apply', value: 'ok', cls: 'primary' }],
    });
    $('overlay').focus();
    if (res === 'reset') { s.setSync(0, 1, []); flash('Subtitle timing reset'); return; }
    if (res !== 'ok') return;
    const d = parseFloat(document.getElementById('subDelay').value) || 0, sc = parseFloat(document.getElementById('subScale').value) || 1;
    s.setSync(d * 1000, sc, []);
    flash('Subtitles ' + this._subSyncText());
  }

  help() {
    const rows = [
      ['Space / K', 'Play / pause'], ['← →', 'Previous / next frame (hold to rewind / scan)'], [', .', 'Previous / next frame'],
      ['Shift+← →', '1 second'], ['Ctrl+← →', '10 seconds'], ['I / O', 'Mark IN / OUT – at OUT the note box opens, in the last colour used'],
      ['T', 'Title recorder (pauses) – all titles: T button on the main page'], ['\\', 'Quick marker here (playing carries on)'], ['1 – 9', 'New note in colour 1–9'], ['N / Enter / double-click', 'New note in the last colour used'], ['S', 'Playback meter (why playing is choppy)'], ['D', 'Draw on the frame'], ['Ctrl+Z', 'Undo drawing'], ['Wheel / + -', 'Zoom (drag to move)'],
      ['0 / Z', 'Reset zoom'], ['G', 'Go to frame / time'], ['[ ]', 'Speed 0.25× – 4× (speed button: click = faster, right-click = slower; both come back to 1×)'], ['M', 'Mute'], ['H / J', 'Subtitles 0.1 s earlier / later (Shift: 1 s) – more in CC → Timing'], ['L', 'Subtitles: pick the line being said now (twice, far apart, fixes drift too)'], ['P', 'Notes panel'], ['Home / End', 'Start / end'], ['Esc', 'Cancel / clear marks'],
    ];
    dialog({ title: 'Keyboard', body: `<table class="kbd">${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('')}</table>
      <p class="muted small">${this.logLines ? esc(this.logLines.slice(-12).join('\n')).replace(/\n/g, '<br>') : ''}</p>`,
      buttons: [{ label: '📤 Send picture report', value: 'report' }, { label: 'Close', value: 'ok', cls: 'primary' }] })
      .then(v => { if (v === 'report') this.sendReport(); });
  }

  /**
   * Picture report: the exact compressed frame (the keyframe at or before this point), the page's
   * picture of it and the log go to the notes repository (diagnostics/…), so the colours can be
   * checked against VLC/mpv on the very same frame.
   */
  async sendReport() {
    const m = this.media, e = this.engine;
    const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
    try {
      if (!Settings.token) throw new Error('No GitHub token – add it in ⚙ Settings');
      this._loading('Picture report: finding the keyframe…');
      const cur = await m.videoCursor(e.usOf(this.cur));
      const key = await cur.next();
      if (!key) throw new Error('no keyframe found');
      const keyFrame = e.frameOf(key.ptsUs);
      this._loading('Picture report: showing frame ' + keyFrame + '…');
      this.goTo(keyFrame);
      for (let i = 0; i < 100 && !(e.shown === keyFrame && e.cache.has(keyFrame)); i++) await new Promise(r => setTimeout(r, 100));
      await new Promise(r => setTimeout(r, 300));
      const b0 = e.cache.get(keyFrame) || e.bitmap;
      const pic = await drawable(b0, e.hdrOut, b0.width, b0.height, e.exposure);
      const c = document.createElement('canvas'); c.width = pic.width; c.height = pic.height;
      c.getContext('2d').drawImage(pic, 0, 0);
      if (pic !== b0) pic.close();
      const png = new Uint8Array(await (await new Promise(r => c.toBlob(r, 'image/png'))).arrayBuffer());
      let gpu = null;
      try { const a = navigator.gpu && await navigator.gpu.requestAdapter(); if (a && a.info) gpu = { vendor: a.info.vendor, architecture: a.info.architecture, description: a.info.description }; } catch (x) {}
      const vt = m.vt;
      const report = {
        when: new Date().toISOString(), site: window.FN_VERSION, file: this.file.name, size: this.file.size,
        frame: keyFrame, ptsUs: key.ptsUs, keyBytes: key.data.length, shownAs: e.cache.has(keyFrame) ? 'cached frame' : 'other frame',
        media: { kind: m.kind, codec: m.decoderConfig.codec, width: m.width, height: m.height, display: [m.displayWidth, m.displayHeight], fps: m.fps,
          hdr: m.hdr, colourFrom: m.colourFrom, hdrPeak: m.hdrPeak, track: { codec: vt.codec || vt.codec4, transfer: vt.transfer, primaries: vt.primaries, matrix: vt.matrix, fullRange: vt.fullRange, bitDepth: vt.bitDepth, maxCLL: vt.maxCLL, masteringMax: vt.masteringMax },
          decoderColorSpace: m.decoderConfig.colorSpace || null },
        decoderFrame: e.frameInfo || null,
        timing: e.timing ? e.timing() : null,
        picture: { width: c.width, height: c.height, hdrConverter: e.hdr ? (e.hdr === e.hdrOut ? 'HDR screen' : 'tone-mapped') : 'none (browser)', look: e.hdr && e.hdr.look, path: e.hdr && (e.hdr.path || e.hdr.route), useRaw: e.hdr && e.hdr.useRaw, exposure: e.exposure },
        settings: { hdrLook: Settings.hdrLook, hdrOutput: Settings.hdrOutput, brightness: Settings.brightness },
        screen: { hdr: matchMedia('(dynamic-range: high)').matches, wideGamut: matchMedia('(color-gamut: p3)').matches, dpr: window.devicePixelRatio, w: screen.width, h: screen.height, colorDepth: screen.colorDepth },
        browser: navigator.userAgent, gpu,
        codecPrivate: vt.priv ? b64(vt.priv) : null,
        log: this.logLines || [],
      };
      const dir = 'diagnostics/' + report.when.replace(/[:.]/g, '-');
      this._loading('Picture report: uploading (' + Math.round(key.data.length / 1024) + ' KB frame)…');
      await putRepoFile(dir + '/report.json', b64(new TextEncoder().encode(JSON.stringify(report, null, 1))), 'Picture report');
      await putRepoFile(dir + '/web.png', b64(png), 'Picture report: the page\'s picture');
      await putRepoFile(dir + '/key.bin', b64(key.data), 'Picture report: the compressed frame');
      this._loading(null);
      await dialog({ title: 'Picture report sent ✓', body: `<p>Frame ${keyFrame} (${esc(FM.timecode(keyFrame, this.fps))}) and the log are in your notes repository under <code>${esc(dir)}</code>.</p><p>Tell Claude "report sent". If you can, also send a PotPlayer screenshot of this same frame.</p>`, buttons: [{ label: 'OK', value: 'ok', cls: 'primary' }] });
    } catch (err) {
      this._loading(null);
      await dialog({ title: 'Picture report failed', body: esc(err.message), buttons: [{ label: 'OK', value: 'ok' }] });
    }
  }

  /**
   * Frame cache size. If the page died while a film was open last time (out of graphics memory is the
   * usual reason), the automatic size is halved for good (down to 512 MB). A film being open is noted
   * with a heartbeat, so a second tab playing a film is not taken for a crash.
   */
  _cacheBudgetMB() {
    let tab; try { tab = sessionStorage.getItem('fn_tab') || String(Math.random()).slice(2); sessionStorage.setItem('fn_tab', tab); } catch (e) { tab = 'x'; }
    let open = null; try { open = JSON.parse(localStorage.getItem('fn_film_open') || 'null'); } catch (e) {}
    const crashed = open && (open.tab === tab || Date.now() - open.beat > 20000);
    if (crashed && !Settings.cacheMB && Settings.autoCacheMB > 1024) {
      Settings.autoCacheMB = Math.max(1024, Math.round(Settings.autoCacheMB / 2 / 128) * 128);
      this.crashNote = `The page closed unexpectedly last time – frame cache lowered to ${Settings.autoCacheMB} MB to keep it stable`;
      this.log('frames: ' + this.crashNote);
      setTimeout(() => flash(this.crashNote, 6000), 1500);
    }
    const beat = () => { try { localStorage.setItem('fn_film_open', JSON.stringify({ tab, beat: Date.now() })); } catch (e) {} };
    beat(); this.beatT = setInterval(beat, 5000);
    this._on(window, 'pagehide', () => this._filmClosed());
    return Settings.cacheMB || Settings.autoCacheMB;
  }
  _filmClosed() { clearInterval(this.beatT); try { localStorage.removeItem('fn_film_open'); } catch (e) {} }

  _updateTime() {
    $('timecode').textContent = FM.timecode(this.cur, this.fps);
    $('frameInfo').textContent = `F ${this.cur} / ${Math.max(0, this.engine.totalFrames - 1)} · ${FM.fpsLabel(this.fps)} fps`;
    if (this.selId && !this.playing) this._renderEditor();
    this._updateProgress();
  }

  /** Top bar: how much of the movie is watched (where the playhead is) and how much is left. */
  _updateProgress() {
    const total = this.engine.totalFrames;
    if (!isFinite(total) || total < 2) { $('progress').classList.add('hidden'); return; }
    const done = Math.min(1, Math.max(0, this.cur / (total - 1)));
    const leftS = Math.round((total - 1 - this.cur) / this.fps);
    const key = Math.round(done * 1000) + ':' + leftS;
    if (key === this._progKey) return;
    this._progKey = key;
    const pct = (done * 100).toFixed(1).replace(/\.0$/, '');
    const left = leftS >= 3600 ? `${Math.floor(leftS / 3600)}h ${String(Math.floor(leftS / 60) % 60).padStart(2, '0')}m` : `${Math.floor(leftS / 60)}m ${String(leftS % 60).padStart(2, '0')}s`;
    $('progress').classList.remove('hidden');
    $('progressFill').style.width = (done * 100) + '%';
    $('progressText').textContent = `${pct}% watched · ${left} left`;
    $('progress').title = `${pct}% of the movie watched, ${(100 - done * 100).toFixed(1).replace(/\.0$/, '')}% (${left}) left`;
  }

  _loading(text) {
    $('loading').classList.toggle('hidden', !text);
    if (text) $('loadingText').textContent = text;
  }

  async _saveThumb() {
    try {
      const b0 = this.engine.bitmap; if (!b0) return;
      const c = document.createElement('canvas'); c.width = 480; c.height = Math.round(480 * b0.height / b0.width);
      const b = await drawable(b0, this.engine.hdrOut, c.width, c.height, this.engine.exposure);
      if (!b) return;
      c.getContext('2d').drawImage(b, 0, 0, c.width, c.height);
      if (b !== b0) b.close();
      await Store.set('thumb:' + this.p.id, c.toDataURL('image/jpeg', 0.7));
    } catch (e) {}
  }

  /** The project changed elsewhere (sync): take in the other copy. */
  async reload() {
    const fresh = await Store.project(this.p.id);
    if (!fresh) return;
    if (fresh.mergedInto) return;
    merge(this.p, fresh);
    this._renderNotes(); this._updateLinkBtn(); this.dirty = true; this._draw();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this._filmClosed();
    if (this.engine) { Store.set('pos:' + this.fileKey, this.cur); await this.flush(); }
    for (const [el, ev, fn, opt] of this.handlers) el.removeEventListener(ev, fn, opt);
    if (this.audio) this.audio.close();
    if (this.hover) { this.hover.close(); this.hover = null; }
    $('hoverPrev').classList.add('hidden');
    if (this.engine) this.engine.close();
    if (this.hdrScreen) { this.hdrScreen.destroy(); this.hdrScreen = null; }
    $('hdrvideo').classList.add('hidden');
    $('quick').classList.add('hidden');
    $('player').classList.add('hidden');
    $('library').classList.remove('hidden');
    this.onClose && this.onClose();
  }
}
