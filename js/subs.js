// Subtitles drawn by the page over the picture (same as the app): MKV text and Blu-ray (PGS) tracks,
// or a .srt / .ass / .vtt file. Shown for the frame on screen in every mode.
import { readBytes, vint, ID, clusterTimecode } from './mkv.js';
import { Store } from './store.js';

// ---------------------------------------------------------------- text helpers & file parsers

export function cleanText(s) {
  const kept = [];
  let t = s.replace(/\r/g, '').replace(/<\/?(i|b|u)>/gi, m => { kept.push(m.toLowerCase()); return `\u0001${kept.length - 1}\u0002`; });
  t = t.replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '');
  t = t.replace(/\u0001(\d+)\u0002/g, (_, i) => kept[+i]);
  return t.trim();
}
export function assText(text) {
  const italic = /\{[^}]*\\i1[^}]*\}/.test(text);
  let t = text.replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n').replace(/\\n/g, '\n').replace(/\\h/g, ' ').trim();
  return italic && t ? `<i>${t}</i>` : t;
}
const fromAssEvent = raw => { const p = raw.split(','); return assText(p.length >= 9 ? p.slice(8).join(',') : raw); };

function parseTime(t) {
  const p = t.replace(',', '.').split(':');
  let ms = Math.round(parseFloat(p[p.length - 1]) * 1000);
  if (p.length >= 2) ms += +p[p.length - 2] * 60000;
  if (p.length >= 3) ms += +p[p.length - 3] * 3600000;
  return ms;
}

export function parseSubtitleFile(text) {
  const s = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const out = [];
  if (/\[Events\]/i.test(s) && s.includes('Dialogue:')) {
    let fields = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'], inEv = false;
    for (const line of s.split('\n')) {
      const l = line.trim();
      if (l.startsWith('[')) { inEv = /^\[Events\]$/i.test(l); continue; }
      if (!inEv) continue;
      if (/^Format:/i.test(l)) fields = l.slice(l.indexOf(':') + 1).split(',').map(x => x.trim().toLowerCase());
      else if (/^Dialogue:/i.test(l)) {
        const parts = l.slice(l.indexOf(':') + 1).split(',');
        if (parts.length < fields.length) continue;
        const ti = fields.indexOf('text');
        const text = assText(parts.slice(ti).join(','));
        if (text) out.push({ startMs: parseTime(parts[fields.indexOf('start')].trim()), endMs: parseTime(parts[fields.indexOf('end')].trim()), text });
      }
    }
  } else {
    const re = /((?:\d+:)?\d{1,2}:\d{2}[,.]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[,.]\d{1,3})/;
    const lines = s.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]); if (!m) continue;
      const body = [];
      i++;
      while (i < lines.length && lines[i].trim()) body.push(lines[i++]);
      const text = cleanText(body.join('\n'));
      if (text) out.push({ startMs: parseTime(m[1]), endMs: parseTime(m[2]), text });
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

// ---------------------------------------------------------------- MKV subtitle tracks

export const subKind = t => t.codec === 'S_HDMV/PGS' ? 'image' : (t.codec.startsWith('S_TEXT') || t.codec === 'S_ASS' || t.codec === 'S_SSA') ? 'text' : 'unsupported';
export function subLabel(t) {
  const parts = [t.name, t.lang && t.lang !== 'und' ? t.lang : '', t.forced ? 'forced' : ''].filter(Boolean);
  return (parts.length ? parts.join(' · ') : 'Track ' + t.number) + `  (${subKind(t) === 'unsupported' ? 'not supported' : subKind(t)})`;
}

async function inflate(data) {
  const ds = new DecompressionStream('deflate');
  const out = await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(out);
}

async function payloadToCue(t, data, startMs, endMs, out) {
  let d = data;
  if (t.compression === 0) { try { d = await inflate(d); } catch (e) { return; } }
  else if (t.compression === 3 && t.compSettings) { const m = new Uint8Array(t.compSettings.length + d.length); m.set(t.compSettings); m.set(d, t.compSettings.length); d = m; }
  if (subKind(t) === 'image') { out.push({ startMs, endMs, pgs: d }); return; }
  const raw = new TextDecoder().decode(d);
  const text = (t.codec.includes('ASS') || t.codec.includes('SSA')) ? fromAssEvent(raw) : cleanText(raw);
  if (text) out.push({ startMs, endMs, text });
}

/** Reads a block element (SimpleBlock or BlockGroup) from bytes b at i: { data, relTicks, durTicks } */
function parseBlockEl(b, i) {
  const id = vint(b, i, true), sz = vint(b, i + id[1], false);
  const start = i + id[1] + sz[1], end = start + sz[0];
  let blk = null, dur = -1;
  if (id[0] === ID.SIMPLEBLOCK) blk = [start, end];
  else if (id[0] === ID.BLOCKGROUP) {
    let p = start;
    while (p < end) {
      const cid = vint(b, p, true); if (!cid) break;
      const cs = vint(b, p + cid[1], false); if (!cs) break;
      const d = p + cid[1] + cs[1];
      if (cid[0] === ID.BLOCK) blk = [d, d + cs[0]];
      if (cid[0] === ID.BLOCKDUR) { dur = 0; for (let k = 0; k < cs[0]; k++) dur = dur * 256 + b[d + k]; }
      p = d + cs[0];
    }
  }
  if (!blk) return null;
  const tn = vint(b, blk[0], false);
  const h = blk[0] + tn[1];
  const rel = (b[h] << 24 >> 16) | b[h + 1];
  if (b[h + 2] & 0x06) return null; // laced
  return { track: tn[0], rel, dur, data: b.subarray(h + 3, blk[1]) };
}

/**
 * All cues of an MKV subtitle track. Uses the file's index (cue points for the track) when it has one,
 * otherwise walks every block header of the file (only headers are read). onProgress(0..1).
 */
export async function loadMkvSubtitles(mkv, t, onProgress, cancelled) {
  const scale = mkv.timescale / 1e6; // ticks -> ms
  const out = [];
  const cues = mkv.cues.filter(c => c.track === t.number && c.rel >= 0);
  if (cues.length) {
    const tcCache = new Map();
    for (let i = 0; i < cues.length; i++) {
      if (cancelled()) return null;
      const c = cues[i];
      let tc = tcCache.get(c.pos);
      const ch = await readBytes(mkv.file, c.pos, 96);
      const cid = vint(ch, 0, true), csz = vint(ch, cid[1], false);
      const dataStart = c.pos + cid[1] + csz[1];
      if (tc === undefined) { tc = clusterTimecode(ch, cid[1] + csz[1]) || 0; tcCache.set(c.pos, tc); }
      const head = await readBytes(mkv.file, dataStart + c.rel, 16);
      const hid = vint(head, 0, true), hsz = vint(head, hid[1], false);
      if (!hid || !hsz) continue;
      const b = await readBytes(mkv.file, dataStart + c.rel, hid[1] + hsz[1] + hsz[0]);
      const blk = parseBlockEl(b, 0);
      if (!blk || blk.track !== t.number) continue;
      const startMs = Math.round((tc + blk.rel) * scale);
      await payloadToCue(t, blk.data, startMs, blk.dur > 0 ? startMs + Math.round(blk.dur * scale) : -1, out);
      if (i % 50 === 0) onProgress && onProgress(i / cues.length);
    }
  } else {
    // windowed walk over the clusters: only element headers (and this track's blocks) are read
    // big windows where blocks are small and packed (audio), small reads after big jumps (video blocks)
    let wStart = -1, win = null;
    const get = async (pos, n) => {
      if (!(win && pos >= wStart && pos + n <= wStart + win.length)) {
        const jump = win ? pos - (wStart + win.length) : 0;
        const size = jump > 256 * 1024 ? 4096 : 256 * 1024;
        wStart = pos; win = await readBytes(mkv.file, pos, Math.max(size, n));
      }
      return win.subarray(pos - wStart, pos - wStart + n);
    };
    let p = mkv.firstCluster, tc = 0, clusterEnd = 0, inCluster = false, steps = 0;
    const end = mkv.segEnd;
    while (p >= 0 && p < end) {
      if ((++steps & 1023) === 0) { if (cancelled()) return null; onProgress && onProgress(p / end); }
      const h = await get(p, Math.min(32, end - p));
      const id = vint(h, 0, true); if (!id) break;
      const sz = vint(h, id[1], false); if (!sz) break;
      const data = p + id[1] + sz[1];
      if (inCluster && p >= clusterEnd) inCluster = false;
      if (id[0] === ID.CLUSTER) { inCluster = true; clusterEnd = sz[0] < 0 ? Infinity : data + sz[0]; p = data; continue; }
      if (sz[0] < 0) break;
      if (inCluster) {
        if (id[0] === ID.TIMECODE) { tc = 0; for (let k = 0; k < sz[0]; k++) tc = tc * 256 + h[id[1] + sz[1] + k]; }
        else if (id[0] === ID.SIMPLEBLOCK || id[0] === ID.BLOCKGROUP) {
          // the track number sits right after the header (for a BlockGroup, after the Block's header)
          let off = id[1] + sz[1];
          if (id[0] === ID.BLOCKGROUP) { const bid = vint(h, off, true); const bs = bid && vint(h, off + bid[1], false); if (bid && bs && bid[0] === ID.BLOCK) off += bid[1] + bs[1]; else off = -1; }
          const tn = off >= 0 ? vint(h, off, false) : null;
          if (tn && tn[0] === t.number && sz[0] < 8e6) {
            const b = await readBytes(mkv.file, p, id[1] + sz[1] + sz[0]);
            const blk = parseBlockEl(b, 0);
            if (blk) { const startMs = Math.round((tc + blk.rel) * scale); await payloadToCue(t, blk.data, startMs, blk.dur > 0 ? startMs + Math.round(blk.dur * scale) : -1, out); }
          }
        }
      }
      p = data + sz[0];
    }
  }
  out.sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i < out.length; i++) {
    const c = out[i], next = i + 1 < out.length ? out[i + 1].startMs : Infinity;
    if (c.pgs) c.endMs = Math.max(c.startMs + 1, Math.min(c.endMs > c.startMs ? c.endMs : Infinity, next, c.startMs + 30000));
    else if (!(c.endMs > c.startMs)) c.endMs = Math.max(c.startMs + 500, Math.min(next, c.startMs + 8000));
  }
  onProgress && onProgress(1);
  return out;
}

// ---------------------------------------------------------------- Blu-ray (PGS) pictures

export class PgsDecoder {
  constructor() { this.cacheIndex = -1; this.cacheImg = null; }

  async render(cues, index) {
    if (index === this.cacheIndex) return this.cacheImg;
    let start = index;
    while (start > 0 && index - start < 64 && this._state(cues[start].pgs) === 0) start--;
    this.palettes = new Map(); this.objects = new Map(); this.placements = []; this.vw = 1920; this.vh = 1080; this.pal = 0;
    for (let i = start; i <= index; i++) if (cues[i].pgs) this._apply(cues[i].pgs);
    const img = await this._compose().catch(() => null);
    this.cacheIndex = index; this.cacheImg = img;
    return img;
  }

  _state(b) {
    if (!b) return 0;
    for (let i = 0; i + 3 <= b.length;) { const type = b[i], len = (b[i + 1] << 8) | b[i + 2]; if (type === 0x16 && len >= 11) return b[i + 3 + 7]; i += 3 + len; }
    return 0;
  }

  _apply(b) {
    for (let i = 0; i + 3 <= b.length;) {
      const type = b[i], len = (b[i + 1] << 8) | b[i + 2], d = i + 3;
      if (d + len > b.length) break;
      if (type === 0x16) this._pcs(b, d, len); else if (type === 0x14) this._pds(b, d, len); else if (type === 0x15) this._ods(b, d, len);
      i = d + len;
    }
  }

  _pcs(b, d, len) {
    if (len < 11) return;
    this.vw = (b[d] << 8) | b[d + 1]; this.vh = (b[d + 2] << 8) | b[d + 3];
    if (b[d + 7] === 0x80) { this.palettes.clear(); this.objects.clear(); }
    this.pal = b[d + 9];
    const n = b[d + 10];
    const list = [];
    let p = d + 11;
    for (let k = 0; k < n && p + 8 <= d + len; k++) {
      const oid = (b[p] << 8) | b[p + 1], flags = b[p + 3], x = (b[p + 4] << 8) | b[p + 5], y = (b[p + 6] << 8) | b[p + 7];
      p += 8;
      let crop = null;
      if (flags & 0x80 && p + 8 <= d + len) { crop = [(b[p] << 8) | b[p + 1], (b[p + 2] << 8) | b[p + 3], (b[p + 4] << 8) | b[p + 5], (b[p + 6] << 8) | b[p + 7]]; p += 8; }
      list.push({ oid, x, y, crop });
    }
    this.placements = list;
  }

  _pds(b, d, len) {
    const id = b[d];
    const pal = this.palettes.get(id) || new Uint32Array(256);
    this.palettes.set(id, pal);
    const hd = this.vh >= 600;
    for (let p = d + 2; p + 5 <= d + len; p += 5) {
      const y = (b[p + 1] - 16) * 255 / 219, cr = (b[p + 2] - 128) * 255 / 224, cb = (b[p + 3] - 128) * 255 / 224, a = b[p + 4];
      const r = hd ? y + 1.5748 * cr : y + 1.402 * cr, g = hd ? y - 0.1873 * cb - 0.4681 * cr : y - 0.344136 * cb - 0.714136 * cr, bl = hd ? y + 1.8556 * cb : y + 1.772 * cb;
      const c = v => Math.max(0, Math.min(255, Math.round(v)));
      pal[b[p]] = (a << 24 | c(bl) << 16 | c(g) << 8 | c(r)) >>> 0; // ABGR for little-endian RGBA bytes
    }
  }

  _ods(b, d, len) {
    const id = (b[d] << 8) | b[d + 1], seq = b[d + 3];
    let p = d + 4, o;
    if (seq & 0x80) { if (len < 11) return; o = { w: (b[d + 7] << 8) | b[d + 8], h: (b[d + 9] << 8) | b[d + 10], parts: [] }; this.objects.set(id, o); p = d + 11; }
    else { o = this.objects.get(id); if (!o) return; }
    o.parts.push(b.slice(p, d + len));
  }

  async _compose() {
    if (!this.placements.length) return null;
    const pal = this.palettes.get(this.pal) || this.palettes.values().next().value;
    if (!pal) return null;
    const parts = [];
    for (const pl of this.placements) {
      const o = this.objects.get(pl.oid);
      if (!o || !o.w || !o.h || o.w > 8192 || o.h > 8192) continue;
      const rle = new Uint8Array(o.parts.reduce((a, c) => a + c.length, 0));
      let q = 0; for (const c of o.parts) { rle.set(c, q); q += c.length; }
      const px = new Uint32Array(o.w * o.h);
      let i = 0, x = 0, y = 0;
      const put = (col, run) => { const v = pal[col]; for (let n = 0; n < run; n++) { if (x < o.w && y < o.h) px[y * o.w + x] = v; x++; } };
      while (i < rle.length && y < o.h) {
        const b0 = rle[i++];
        if (b0) { put(b0, 1); continue; }
        if (i >= rle.length) break;
        const f = rle[i++];
        if (f === 0) { x = 0; y++; }
        else if ((f & 0xC0) === 0) put(0, f & 0x3F);
        else if ((f & 0xC0) === 0x40) put(0, ((f & 0x3F) << 8) | rle[i++]);
        else if ((f & 0xC0) === 0x80) put(rle[i++], f & 0x3F);
        else { const run = ((f & 0x3F) << 8) | rle[i++]; put(rle[i++], run); }
      }
      let bmp = await createImageBitmap(new ImageData(new Uint8ClampedArray(px.buffer), o.w, o.h));
      let { x: px0, y: py0 } = pl;
      if (pl.crop) { const [cx, cy, cw, ch] = pl.crop; const c = await createImageBitmap(bmp, cx, cy, Math.max(1, cw), Math.max(1, ch)); bmp.close(); bmp = c; }
      parts.push({ bmp, x: px0, y: py0 });
    }
    return parts.length ? { vw: this.vw, vh: this.vh, parts } : null;
  }
}

// ---------------------------------------------------------------- controller

export class Subtitles {
  constructor(media, fileKey, log, onChange) {
    this.m = media; this.key = fileKey; this.log = log; this.onChange = onChange;
    this.tracks = media.kind === 'mkv' ? media.subtitleTracks : [];
    this.cues = []; this.image = false; this.selected = 'off'; this.label = 'Off';
    this.pgs = new PgsDecoder();
    this.gen = 0;
    this.current = { text: null, img: null };
    // timing fix: a line written for time c shows at c × scale + delay (ms); kept per subtitle choice
    this.delay = 0; this.scale = 1; this.anchors = [];
  }

  async _loadSync() {
    const v = await Store.get(`subsync:${this.key}:${this.selected}`);
    this.delay = (v && v.delay) || 0; this.scale = (v && v.scale) || 1; this.anchors = (v && v.anchors) || [];
    this.lastIdx = -2; this.lastMs = -1;
    this.onChange && this.onChange();
  }
  setSync(delay, scale = this.scale, anchors = this.anchors) {
    this.delay = Math.round(delay); this.scale = scale; this.anchors = anchors;
    this.lastIdx = -2; this.lastMs = -1;
    Store.set(`subsync:${this.key}:${this.selected}`, { delay: this.delay, scale: this.scale, anchors });
    this.onChange && this.onChange();
  }
  /** Where a line shows on the film (ms). */
  shownAt(cueMs) { return cueMs * this.scale + this.delay; }

  async restore() {
    const saved = await Store.get('subsel:' + this.key);
    if (saved === 'file') { const c = await Store.get(`subs:${this.key}:file`); if (c) { this._set(c, false, 'file', 'From file'); } return; }
    if (saved && saved.startsWith('track:')) { const t = this.tracks.find(x => x.number === +saved.slice(6)); if (t) this.select(t, true); return; }
    if (saved === 'off') return;
    const auto = this.tracks.find(t => t.forced && subKind(t) !== 'unsupported') || this.tracks.find(t => t.defaultExplicit && subKind(t) !== 'unsupported');
    if (auto) this.select(auto, true);
  }

  _set(cues, image, sel, label) {
    this.cues = cues; this.image = image; this.selected = sel; this.label = label;
    this.pgs = new PgsDecoder(); this.lastIdx = -2; this.lastMs = -1;
    this.delay = 0; this.scale = 1; this.anchors = [];
    this.onChange && this.onChange();
    if (sel !== 'off') this._loadSync();
  }

  off() { this.gen++; Store.set('subsel:' + this.key, 'off'); this._set([], false, 'off', 'Off'); }

  async select(t, quiet, onProgress) {
    if (subKind(t) === 'unsupported') throw new Error(`This kind of subtitles (${t.codec}) isn't supported`);
    const gen = ++this.gen;
    Store.set('subsel:' + this.key, 'track:' + t.number);
    const ck = `subs:${this.key}:${t.number}`;
    let cues = await Store.get(ck);
    if (!cues) {
      const t0 = performance.now();
      cues = await loadMkvSubtitles(this.m.c, t, onProgress, () => gen !== this.gen);
      if (!cues) return;
      this.log(`subtitles: ${cues.length} cues from track ${t.number} in ${Math.round(performance.now() - t0)} ms`);
      Store.set(ck, cues);
    }
    if (gen !== this.gen) return;
    this._set(cues, subKind(t) === 'image', 'track:' + t.number, subLabel(t));
  }

  async loadFile(file) {
    const buf = new Uint8Array(await file.arrayBuffer());
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { text = new TextDecoder('windows-1252').decode(buf); }
    const cues = parseSubtitleFile(text);
    if (!cues.length) throw new Error('No subtitles found in that file');
    this.gen++;
    Store.set(`subs:${this.key}:file`, cues);
    Store.set('subsel:' + this.key, 'file');
    this._set(cues, false, 'file', 'From file');
    return cues.length;
  }

  /** What to show at media time ms: { text } or { img } (async for pictures). */
  async at(ms) {
    const c = this.cues;
    ms = Math.round((ms - this.delay) / this.scale);
    if (!c.length) return { text: null, img: null };
    let lo = 0, hi = c.length - 1, found = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (c[m].startMs <= ms) { found = m; lo = m + 1; } else hi = m - 1; }
    if (this.image) {
      const idx = found >= 0 && ms < c[found].endMs ? found : -1;
      return { text: null, img: idx >= 0 ? await this.pgs.render(c, idx) : null };
    }
    const lines = [];
    for (let i = found, n = 0; i >= 0 && n < 30; i--, n++) if (ms < c[i].endMs && c[i].text) lines.unshift(c[i].text);
    return { text: lines.length ? lines.join('\n') : null, img: null };
  }
}

/** Draws subtitles at the bottom of the picture rectangle r (screen pixels, not zoomed). */
export function drawSubtitles(ctx, r, sub, dpr, viewH) {
  if (sub.img) {
    const s = r.w / sub.img.vw, frameTop = r.y + r.h / 2 - sub.img.vh * s / 2;
    for (const p of sub.img.parts) {
      let top = frameTop + p.y * s;
      const h = p.bmp.height * s;
      if (top + h > viewH - 4) top = viewH - 4 - h;
      ctx.drawImage(p.bmp, r.x + p.x * s, Math.max(0, top), p.bmp.width * s, h);
    }
  }
  if (sub.text) {
    const size = Math.max(14 * dpr, Math.min(42 * dpr, r.h * 0.055));
    const lines = sub.text.split('\n');
    const bottom = Math.min(r.y + r.h, viewH) - r.h * 0.06;
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    lines.forEach((line, i) => {
      const italic = /<i>/.test(line) || (i > 0 && /<i>/.test(sub.text.split('\n')[0]) && !/<\/i>/.test(sub.text.split('\n')[0]));
      const plain = line.replace(/<\/?(i|b|u)>/g, '');
      ctx.font = `${italic ? 'italic ' : ''}600 ${size}px system-ui, sans-serif`;
      const y = bottom - (lines.length - 1 - i) * size * 1.2;
      ctx.lineWidth = size * 0.16; ctx.strokeStyle = 'rgba(0,0,0,.9)'; ctx.strokeText(plain, r.x + r.w / 2, y);
      ctx.fillStyle = '#fff'; ctx.fillText(plain, r.x + r.w / 2, y);
    });
    ctx.restore();
  }
}
