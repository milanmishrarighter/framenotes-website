// MP4 / MOV reader: sample tables only (no decoding). Packets are read straight from the file on demand.
import { readBytes } from './mkv.js';

function u32(b, i) { return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]; }
function u16(b, i) { return (b[i] << 8) | b[i + 1]; }
function u64(b, i) { return u32(b, i) * 4294967296 + u32(b, i + 4); }
function s32(b, i) { return (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]; }
function fourcc(b, i) { return String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]); }

function boxes(b, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = u32(b, p);
    const type = fourcc(b, p + 4);
    let hdr = 8;
    if (size === 1) { size = u64(b, p + 8); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    out.push({ type, start: p, data: p + hdr, end: p + size });
    p += size;
  }
  return out;
}
const find = (b, s, e, t) => boxes(b, s, e).find(x => x.type === t);

export class Mp4File {
  constructor(file) { this.file = file; this.tracks = []; this.durationUs = 0; this.chunkCache = new Map(); this.cacheBytes = 0; }

  static async open(file) { const m = new Mp4File(file); await m._open(); return m; }

  async _open() {
    // find moov among the top-level boxes (it may be at the end)
    let p = 0, moov = null;
    while (p < this.file.size) {
      const h = await readBytes(this.file, p, 16);
      if (h.length < 8) break;
      let size = u32(h, 0);
      const type = fourcc(h, 4);
      if (size === 1) size = u64(h, 8); else if (size === 0) size = this.file.size - p;
      if (type === 'moov') { moov = await readBytes(this.file, p, size); break; }
      if (size < 8) break;
      p += size;
    }
    if (!moov) throw new Error('No movie header (moov) in this MP4');
    const mv = boxes(moov, 8, moov.length);
    for (const tb of mv.filter(x => x.type === 'trak')) {
      try { const t = this._trak(moov, tb); if (t) this.tracks.push(t); } catch (e) { console.warn('trak', e); }
    }
    const mvhd = mv.find(x => x.type === 'mvhd');
    if (mvhd) {
      const v = moov[mvhd.data];
      const ts = v === 1 ? u32(moov, mvhd.data + 20) : u32(moov, mvhd.data + 12);
      const dur = v === 1 ? u64(moov, mvhd.data + 24) : u32(moov, mvhd.data + 16);
      if (ts) this.durationUs = Math.round(dur * 1e6 / ts);
    }
  }

  _trak(b, tb) {
    const tkhd = find(b, tb.data, tb.end, 'tkhd');
    const id = tkhd ? (b[tkhd.data] === 1 ? u32(b, tkhd.data + 20) : u32(b, tkhd.data + 12)) : 0;
    const mdia = find(b, tb.data, tb.end, 'mdia'); if (!mdia) return null;
    const mdhd = find(b, mdia.data, mdia.end, 'mdhd');
    const v = b[mdhd.data];
    const timescale = v === 1 ? u32(b, mdhd.data + 20) : u32(b, mdhd.data + 12);
    const lang = (() => { const o = mdhd.data + (v === 1 ? 32 : 20); const x = u16(b, o); return String.fromCharCode(((x >> 10) & 31) + 96, ((x >> 5) & 31) + 96, (x & 31) + 96); })();
    const hdlr = find(b, mdia.data, mdia.end, 'hdlr');
    const handler = fourcc(b, hdlr.data + 8);
    const minf = find(b, mdia.data, mdia.end, 'minf');
    const stbl = find(b, minf.data, minf.end, 'stbl');
    const st = {};
    for (const x of boxes(b, stbl.data, stbl.end)) st[x.type] = x;
    const t = { number: id, timescale, lang, kind: handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : (handler === 'subt' || handler === 'sbtl' || handler === 'text') ? 'subtitle' : 'other', name: '' };
    // sample description
    const stsd = st.stsd;
    const entry = boxes(b, stsd.data + 8, stsd.end)[0];
    t.codec4 = entry.type;
    if (t.kind === 'video') {
      t.width = u16(b, entry.data + 24); t.height = u16(b, entry.data + 26);
      for (const c of boxes(b, entry.data + 78, entry.end)) {
        if (['avcC', 'hvcC', 'av1C', 'vpcC'].includes(c.type)) { t.configType = c.type; t.priv = b.slice(c.data, c.end); }
        if (c.type === 'colr' && fourcc(b, c.data) === 'nclx') { t.primaries = u16(b, c.data + 4); t.transfer = u16(b, c.data + 6); }
        if (c.type === 'pasp') { t.parH = u32(b, c.data); t.parV = u32(b, c.data + 4); }
      }
    } else if (t.kind === 'audio') {
      t.channels = u16(b, entry.data + 16); t.sampleRate = u32(b, entry.data + 24) / 65536;
      for (const c of boxes(b, entry.data + 28, entry.end)) {
        if (c.type === 'esds') t.esds = b.slice(c.data, c.end);
        if (c.type === 'dOps') t.dOps = b.slice(c.data, c.end);
        if (c.type === 'dfLa') t.dfLa = b.slice(c.data, c.end);
        if (c.type === 'dac3' || c.type === 'dec3') t.dolby = c.type;
      }
    }
    // sample tables
    const n = st.stsz ? u32(b, st.stsz.data + 8) : 0;
    const sizes = new Uint32Array(n);
    if (st.stsz) {
      const fixed = u32(b, st.stsz.data + 4);
      for (let i = 0; i < n; i++) sizes[i] = fixed || u32(b, st.stsz.data + 12 + i * 4);
    }
    const dts = new Float64Array(n);
    { let i = 0, tcur = 0; const c = u32(b, st.stts.data + 4);
      for (let e = 0; e < c; e++) { const cnt = u32(b, st.stts.data + 8 + e * 8), d = u32(b, st.stts.data + 12 + e * 8); for (let k = 0; k < cnt && i < n; k++) { dts[i++] = tcur; tcur += d; } } }
    const cts = new Int32Array(n);
    if (st.ctts) { let i = 0; const v1 = b[st.ctts.data] === 1; const c = u32(b, st.ctts.data + 4);
      for (let e = 0; e < c; e++) { const cnt = u32(b, st.ctts.data + 8 + e * 8); const off = v1 ? s32(b, st.ctts.data + 12 + e * 8) : u32(b, st.ctts.data + 12 + e * 8); for (let k = 0; k < cnt && i < n; k++) cts[i++] = off; } }
    const key = new Uint8Array(n);
    if (st.stss) { const c = u32(b, st.stss.data + 4); for (let e = 0; e < c; e++) { const s = u32(b, st.stss.data + 8 + e * 4) - 1; if (s < n) key[s] = 1; } } else key.fill(1);
    const chunkOff = [];
    if (st.stco) { const c = u32(b, st.stco.data + 4); for (let e = 0; e < c; e++) chunkOff.push(u32(b, st.stco.data + 8 + e * 4)); }
    if (st.co64) { const c = u32(b, st.co64.data + 4); for (let e = 0; e < c; e++) chunkOff.push(u64(b, st.co64.data + 8 + e * 8)); }
    const offsets = new Float64Array(n);
    { const c = u32(b, st.stsc.data + 4); const ent = [];
      for (let e = 0; e < c; e++) ent.push([u32(b, st.stsc.data + 8 + e * 12) - 1, u32(b, st.stsc.data + 12 + e * 12)]);
      let s = 0;
      for (let e = 0; e < ent.length; e++) {
        const first = ent[e][0], last = e + 1 < ent.length ? ent[e + 1][0] : chunkOff.length, per = ent[e][1];
        for (let ch = first; ch < last && s < n; ch++) { let o = chunkOff[ch]; for (let k = 0; k < per && s < n; k++) { offsets[s] = o; o += sizes[s]; s++; } }
      } }
    // edit list: the first presented time
    let shift = 0;
    const edts = find(b, tb.data, tb.end, 'edts');
    if (edts) { const elst = find(b, edts.data, edts.end, 'elst'); if (elst) { const v1 = b[elst.data] === 1; const c = u32(b, elst.data + 4); let p = elst.data + 8;
      for (let e = 0; e < c; e++) { const mt = v1 ? u64(b, p + 8) : s32(b, p + 4); if (mt >= 0) { shift = mt; break; } p += v1 ? 20 : 12; } } }
    const pts = new Float64Array(n);
    for (let i = 0; i < n; i++) pts[i] = Math.round((dts[i] + cts[i] - shift) * 1e6 / timescale);
    t.samples = { n, sizes, offsets, pts, key };
    if (t.kind === 'video' && n > 1) {
      const sorted = Array.from(pts).sort((a, c) => a - c);
      t.defaultDurationNs = ((sorted[Math.min(n - 1, 50)] - sorted[0]) / Math.min(n - 1, 50)) * 1000;
    }
    return t;
  }

  track(n) { return this.tracks.find(t => t.number === n); }

  async sampleData(t, i) {
    return readBytes(this.file, t.samples.offsets[i], t.samples.sizes[i]);
  }
}
