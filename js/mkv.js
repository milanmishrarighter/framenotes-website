// MKV / WebM reader for local files (no decoding). Reads only what is needed: the header elements,
// then clusters on demand, so even a 60 GB file opens instantly.

const ID = {
  EBML: 0x1A45DFA3, SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74, SEEK: 0x4DBB, SEEKID: 0x53AB, SEEKPOS: 0x53AC,
  INFO: 0x1549A966, TIMESCALE: 0x2AD7B1, DURATION: 0x4489, TITLE: 0x7BA9,
  TRACKS: 0x1654AE6B, TRACKENTRY: 0xAE, TRACKNUM: 0xD7, TRACKTYPE: 0x83, CODECID: 0x86, CODECPRIV: 0x63A2,
  DEFDUR: 0x23E383, LANG: 0x22B59C, LANGIETF: 0x22B59D, NAME: 0x536E, FLAGDEF: 0x88, FLAGFORCED: 0x55AA,
  CODECDELAY: 0x56AA,
  VIDEO: 0xE0, PIXW: 0xB0, PIXH: 0xBA, DISPW: 0x54B0, DISPH: 0x54BA, COLOUR: 0x55B0, BITS: 0x55B2,
  TRANSFER: 0x55BA, PRIMARIES: 0x55BB,
  AUDIO: 0xE1, SAMPLERATE: 0xB5, CHANNELS: 0x9F, BITDEPTH: 0x6264,
  ENCODINGS: 0x6D80, ENCODING: 0x6240, COMPRESSION: 0x5034, COMPALGO: 0x4254, COMPSETTINGS: 0x4255,
  CUES: 0x1C53BB6B, CUEPOINT: 0xBB, CUETIME: 0xB3, CUETRACKPOS: 0xB7, CUETRACK: 0xF7, CUECLUSTERPOS: 0xF1,
  CUERELPOS: 0xF0,
  CLUSTER: 0x1F43B675, TIMECODE: 0xE7, SIMPLEBLOCK: 0xA3, BLOCKGROUP: 0xA0, BLOCK: 0xA1, BLOCKDUR: 0x9B,
  REFBLOCK: 0xFB, VOID: 0xEC, TAGS: 0x1254C367,
};

const TOP_LEVEL = new Set([ID.CLUSTER, ID.CUES, ID.TAGS, ID.INFO, ID.TRACKS, ID.SEEKHEAD, 0x1941A469, 0x1043A770]);

export async function readBytes(file, pos, len) {
  if (len <= 0 || pos >= file.size) return new Uint8Array(0);
  return new Uint8Array(await file.slice(pos, Math.min(file.size, pos + len)).arrayBuffer());
}

/** EBML variable-length integer at b[i]: [value, length]; keepMarker for element ids; value -1 = unknown size. */
export function vint(b, i, keepMarker) {
  if (i >= b.length) return null;
  const b0 = b[i];
  if (b0 === 0) return null;
  let len = 1;
  while (len <= 8 && !(b0 & (0x80 >> (len - 1)))) len++;
  if (len > 8 || i + len > b.length) return null;
  let v = keepMarker ? b0 : (b0 & (0xFF >> len));
  let allOnes = !keepMarker && v === (0xFF >> len);
  for (let k = 1; k < len; k++) {
    const x = b[i + k];
    if (x !== 0xFF) allOnes = false;
    v = v * 256 + x;
  }
  return [allOnes ? -1 : v, len];
}

function uint(b, i, n) { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + b[i + k]; return v; }
function float(b, i, n) {
  const dv = new DataView(b.buffer, b.byteOffset + i, n);
  return n === 4 ? dv.getFloat32(0) : dv.getFloat64(0);
}
function str(b, i, n) { return new TextDecoder().decode(b.subarray(i, i + n)).replace(/\0+$/, ''); }

/** Children of an element whose data is b[start..end). */
function children(b, start, end) {
  const out = [];
  let p = start;
  while (p < end) {
    const id = vint(b, p, true); if (!id) break;
    const sz = vint(b, p + id[1], false); if (!sz) break;
    const data = p + id[1] + sz[1];
    const size = sz[0] < 0 ? end - data : sz[0];
    out.push({ id: id[0], start: p, data, size, end: data + size });
    if (data + size > end + 8) break;
    p = data + size;
  }
  return out;
}

async function elementAt(file, pos) {
  const h = await readBytes(file, pos, 16);
  const id = vint(h, 0, true); if (!id) return null;
  const sz = vint(h, id[1], false); if (!sz) return null;
  return { id: id[0], start: pos, data: pos + id[1] + sz[1], size: sz[0], headerLen: id[1] + sz[1] };
}

/** Timecode of a cluster whose data starts at h[i] (skipping CRC-32, Void, Position, PrevSize). */
export function clusterTimecode(h, i) {
  for (let n = 0; n < 6 && i < h.length; n++) {
    const id = vint(h, i, true); if (!id) return null;
    const sz = vint(h, i + id[1], false); if (!sz || sz[0] < 0) return null;
    const d = i + id[1] + sz[1];
    if (id[0] === ID.TIMECODE) { if (d + sz[0] > h.length) return null; return uint(h, d, sz[0]); }
    if (![0xBF, ID.VOID, 0xA7, 0xAB].includes(id[0])) return null;
    i = d + sz[0];
  }
  return null;
}

export class MkvFile {
  constructor(file) {
    this.file = file;
    this.timescale = 1000000; // ns per tick
    this.durationUs = 0;
    this.tracks = [];
    this.cues = []; // {timeUs, pos, track}
    this.clusters = []; // {pos, timeUs} sorted
    this.clustersComplete = false;
    this.cache = new Map(); // pos -> parsed cluster (LRU)
    this.cacheBytes = 0;
    this.cacheLimit = 700 * 1024 * 1024;
  }

  static async open(file) {
    const m = new MkvFile(file);
    await m._open();
    return m;
  }

  async _open() {
    const f = this.file;
    const head = await elementAt(f, 0);
    if (!head || head.id !== ID.EBML) throw new Error('Not an MKV/WebM file');
    const seg = await elementAt(f, head.data + head.size);
    if (!seg || seg.id !== ID.SEGMENT) throw new Error('No MKV segment');
    this.segStart = seg.data;
    this.segEnd = seg.size < 0 ? f.size : Math.min(f.size, seg.data + seg.size);
    const found = new Map();
    const seekHeads = [];
    let p = seg.data, n = 0;
    while (p < this.segEnd && n++ < 100) {
      const e = await elementAt(f, p); if (!e) break;
      if (e.id === ID.SEEKHEAD) seekHeads.push(p);
      else if (e.id !== ID.VOID && !found.has(e.id)) found.set(e.id, p);
      if (e.id === ID.CLUSTER || e.size < 0) break;
      p = e.data + e.size;
    }
    for (let i = 0; i < seekHeads.length && i < 6; i++) {
      const e = await elementAt(f, seekHeads[i]);
      if (!e || e.id !== ID.SEEKHEAD || e.size > 1 << 20) continue;
      const b = await readBytes(f, e.data, e.size);
      for (const s of children(b, 0, b.length)) {
        if (s.id !== ID.SEEK) continue;
        let target = 0, pos = -1;
        for (const c of children(b, s.data, s.end)) {
          if (c.id === ID.SEEKID) target = uint(b, c.data, c.size);
          if (c.id === ID.SEEKPOS) pos = uint(b, c.data, c.size);
        }
        if (pos < 0) continue;
        const abs = this.segStart + pos;
        if (target === ID.SEEKHEAD) { if (!seekHeads.includes(abs)) seekHeads.push(abs); }
        else if (!found.has(target)) found.set(target, abs);
      }
    }
    this.firstCluster = found.get(ID.CLUSTER) ?? -1;
    if (found.has(ID.INFO)) await this._info(found.get(ID.INFO));
    if (!found.has(ID.TRACKS)) throw new Error('No track list in this MKV');
    await this._tracks(found.get(ID.TRACKS));
    if (found.has(ID.CUES)) { try { await this._cues(found.get(ID.CUES)); } catch (e) { console.warn('cues', e); } }
    // until the full cluster list is known, the cue points tell where clusters are
    const seen = new Set();
    for (const c of this.cues) if (!seen.has(c.pos)) { seen.add(c.pos); this.clusters.push({ pos: c.pos, timeUs: c.timeUs }); }
    this.clusters.sort((a, b) => a.timeUs - b.timeUs);
    if (this.firstCluster < 0 && this.clusters.length) this.firstCluster = this.clusters[0].pos;
    if (!this.clusters.length && this.firstCluster >= 0) this.clusters.push({ pos: this.firstCluster, timeUs: 0 });
    this.scanPromise = this._scanClusters();
  }

  async _info(pos) {
    const e = await elementAt(this.file, pos);
    const b = await readBytes(this.file, e.data, e.size);
    let dur = 0;
    for (const c of children(b, 0, b.length)) {
      if (c.id === ID.TIMESCALE) this.timescale = uint(b, c.data, c.size);
      if (c.id === ID.DURATION) dur = float(b, c.data, c.size);
      if (c.id === ID.TITLE) this.title = str(b, c.data, c.size);
    }
    this.durationUs = Math.round(dur * this.timescale / 1000);
  }

  async _tracks(pos) {
    const e = await elementAt(this.file, pos);
    const b = await readBytes(this.file, e.data, e.size);
    for (const te of children(b, 0, b.length)) {
      if (te.id !== ID.TRACKENTRY) continue;
      const t = { number: 0, type: 0, codec: '', lang: 'eng', name: '', flagDefault: true, defaultExplicit: false, forced: false, compression: -1 };
      for (const c of children(b, te.data, te.end)) {
        switch (c.id) {
          case ID.TRACKNUM: t.number = uint(b, c.data, c.size); break;
          case ID.TRACKTYPE: t.type = uint(b, c.data, c.size); break;
          case ID.CODECID: t.codec = str(b, c.data, c.size); break;
          case ID.CODECPRIV: t.priv = b.slice(c.data, c.end); break;
          case ID.DEFDUR: t.defaultDurationNs = uint(b, c.data, c.size); break;
          case ID.LANG: t.lang = str(b, c.data, c.size); break;
          case ID.LANGIETF: t.langIetf = str(b, c.data, c.size); break;
          case ID.NAME: t.name = str(b, c.data, c.size); break;
          case ID.FLAGDEF: t.flagDefault = uint(b, c.data, c.size) !== 0; t.defaultExplicit = t.flagDefault; break;
          case ID.FLAGFORCED: t.forced = uint(b, c.data, c.size) === 1; break;
          case ID.CODECDELAY: t.codecDelayNs = uint(b, c.data, c.size); break;
          case ID.VIDEO:
            for (const v of children(b, c.data, c.end)) {
              if (v.id === ID.PIXW) t.width = uint(b, v.data, v.size);
              if (v.id === ID.PIXH) t.height = uint(b, v.data, v.size);
              if (v.id === ID.DISPW) t.displayWidth = uint(b, v.data, v.size);
              if (v.id === ID.DISPH) t.displayHeight = uint(b, v.data, v.size);
              if (v.id === ID.COLOUR) for (const k of children(b, v.data, v.end)) {
                if (k.id === ID.TRANSFER) t.transfer = uint(b, k.data, k.size);
                if (k.id === ID.PRIMARIES) t.primaries = uint(b, k.data, k.size);
                if (k.id === ID.BITS) t.bitDepth = uint(b, k.data, k.size);
                if (k.id === 0x55BC) t.maxCLL = uint(b, k.data, k.size); // brightest pixel in the film (nits)
                if (k.id === 0x55D0) for (const mm of children(b, k.data, k.end)) if (mm.id === 0x55D9) t.masteringMax = float(b, mm.data, mm.size);
              }
            }
            break;
          case ID.AUDIO:
            for (const a of children(b, c.data, c.end)) {
              if (a.id === ID.SAMPLERATE) t.sampleRate = float(b, a.data, a.size);
              if (a.id === ID.CHANNELS) t.channels = uint(b, a.data, a.size);
              if (a.id === ID.BITDEPTH) t.bitDepth = uint(b, a.data, a.size);
            }
            break;
          case ID.ENCODINGS:
            for (const enc of children(b, c.data, c.end)) if (enc.id === ID.ENCODING)
              for (const cc of children(b, enc.data, enc.end)) if (cc.id === ID.COMPRESSION) {
                t.compression = 0;
                for (const k of children(b, cc.data, cc.end)) {
                  if (k.id === ID.COMPALGO) t.compression = uint(b, k.data, k.size);
                  if (k.id === ID.COMPSETTINGS) t.compSettings = b.slice(k.data, k.end);
                }
              }
            break;
        }
      }
      t.kind = t.type === 1 ? 'video' : t.type === 2 ? 'audio' : t.type === 17 ? 'subtitle' : 'other';
      this.tracks.push(t);
    }
  }

  async _cues(pos) {
    const e = await elementAt(this.file, pos);
    if (!e || e.id !== ID.CUES || e.size > 64 * 1024 * 1024) return;
    const b = await readBytes(this.file, e.data, e.size);
    const scale = this.timescale / 1000;
    for (const cp of children(b, 0, b.length)) {
      if (cp.id !== ID.CUEPOINT) continue;
      let time = -1;
      const tps = [];
      for (const c of children(b, cp.data, cp.end)) {
        if (c.id === ID.CUETIME) time = uint(b, c.data, c.size);
        if (c.id === ID.CUETRACKPOS) {
          const tp = { track: 0, pos: -1, rel: -1 };
          for (const k of children(b, c.data, c.end)) {
            if (k.id === ID.CUETRACK) tp.track = uint(b, k.data, k.size);
            if (k.id === ID.CUECLUSTERPOS) tp.pos = uint(b, k.data, k.size);
            if (k.id === ID.CUERELPOS) tp.rel = uint(b, k.data, k.size);
          }
          tps.push(tp);
        }
      }
      if (time < 0) continue;
      for (const tp of tps) if (tp.pos >= 0) this.cues.push({ timeUs: Math.round(time * scale), pos: this.segStart + tp.pos, rel: tp.rel, track: tp.track });
    }
  }

  /** Walks the cluster headers once (small reads only) to know where every cluster starts. */
  async _scanClusters() {
    if (this.firstCluster < 0) { this.clustersComplete = true; return; }
    const list = [];
    let p = this.firstCluster;
    const scale = this.timescale / 1000;
    try {
      while (p < this.segEnd) {
        const h = await readBytes(this.file, p, 96);
        const id = vint(h, 0, true); if (!id) break;
        const sz = vint(h, id[1], false); if (!sz) break;
        const data = p + id[1] + sz[1];
        if (id[0] === ID.CLUSTER) {
          const tc = clusterTimecode(h, id[1] + sz[1]);
          list.push({ pos: p, timeUs: tc == null ? null : Math.round(tc * scale) });
          if (sz[0] < 0) { list.length = 0; break; } // unknown sizes: keep the cue-based list
        } else if (!TOP_LEVEL.has(id[0]) && id[0] !== ID.VOID && id[0] !== 0xBF) {
          break; // lost
        }
        if (sz[0] < 0) break;
        p = data + sz[0];
      }
    } catch (e) { console.warn('cluster scan', e); }
    if (list.length && list.every(c => c.timeUs != null)) {
      list.sort((a, b) => a.timeUs - b.timeUs);
      this.clusters = list;
    }
    this.clustersComplete = true;
  }

  track(n) { return this.tracks.find(t => t.number === n); }

  /** Index of the last cluster starting at or before tUs. */
  clusterIndexAt(tUs) {
    const c = this.clusters;
    let lo = 0, hi = c.length - 1, r = 0;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (c[m].timeUs <= tUs) { r = m; lo = m + 1; } else hi = m - 1; }
    return r;
  }

  /** Reads and parses one cluster: its blocks as packets {track, ptsUs, key, data, durUs}. */
  async cluster(pos) {
    const hit = this.cache.get(pos);
    if (hit) { this.cache.delete(pos); this.cache.set(pos, hit); return hit; }
    const e = await elementAt(this.file, pos);
    if (!e || e.id !== ID.CLUSTER) return { packets: [], end: pos, bytes: 0 };
    let size = e.size;
    if (size < 0) { // unknown size: read up to the next cluster
      size = Math.min(64 << 20, this.segEnd - e.data);
    }
    const b = await readBytes(this.file, e.data, size);
    const scale = this.timescale / 1000;
    const packets = [];
    let tc = 0, end = e.data + size;
    for (const c of children(b, 0, b.length)) {
      if (e.size < 0 && TOP_LEVEL.has(c.id)) { end = e.data + c.start; break; }
      if (c.id === ID.TIMECODE) tc = uint(b, c.data, c.size);
      else if (c.id === ID.SIMPLEBLOCK) this._block(b, c.data, c.end, tc, scale, packets, null, null);
      else if (c.id === ID.BLOCKGROUP) {
        let blk = null, dur = null, ref = false;
        for (const g of children(b, c.data, c.end)) {
          if (g.id === ID.BLOCK) blk = g;
          if (g.id === ID.BLOCKDUR) dur = uint(b, g.data, g.size);
          if (g.id === ID.REFBLOCK) ref = true;
        }
        if (blk) this._block(b, blk.data, blk.end, tc, scale, packets, dur, !ref);
      }
    }
    const res = { packets, end, bytes: b.length };
    this.cache.set(pos, res);
    this.cacheBytes += b.length;
    while (this.cacheBytes > this.cacheLimit && this.cache.size > 2) {
      const [k, v] = this.cache.entries().next().value;
      this.cache.delete(k); this.cacheBytes -= v.bytes;
    }
    return res;
  }

  _block(b, start, end, tc, scale, out, durTicks, groupKey) {
    const tn = vint(b, start, false); if (!tn) return;
    const t = this.track(tn[0]); if (!t) return;
    let i = start + tn[1];
    const rel = (b[i] << 24 >> 16) | b[i + 1];
    const flags = b[i + 2];
    i += 3;
    const ptsUs = Math.round((tc + rel) * scale);
    const durUs = durTicks != null ? Math.round(durTicks * scale) : (t.defaultDurationNs ? Math.round(t.defaultDurationNs / 1000) : 0);
    const lacing = (flags >> 1) & 3;
    const frames = [];
    if (lacing === 0) frames.push(b.subarray(i, end));
    else {
      const count = b[i] + 1; i++;
      const sizes = [];
      if (lacing === 1) { // Xiph
        for (let k = 0; k < count - 1; k++) { let s = 0, x; do { x = b[i++]; s += x; } while (x === 255); sizes.push(s); }
      } else if (lacing === 3) { // EBML
        const first = vint(b, i, false); i += first[1]; sizes.push(first[0]);
        for (let k = 1; k < count - 1; k++) {
          const d = vint(b, i, false); i += d[1];
          const bias = Math.pow(2, 7 * d[1] - 1) - 1;
          sizes.push(sizes[k - 1] + (d[0] - bias));
        }
      }
      if (lacing === 2) { const each = Math.floor((end - i) / count); for (let k = 0; k < count; k++) sizes.push(each); }
      else sizes.push(end - i - sizes.reduce((a, c) => a + c, 0));
      for (const s of sizes) { frames.push(b.subarray(i, i + s)); i += s; }
    }
    const per = frames.length > 1 && t.defaultDurationNs ? Math.round(t.defaultDurationNs / 1000) : 0;
    frames.forEach((data, k) => {
      let d = data;
      if (t.compression === 3 && t.compSettings) { const m = new Uint8Array(t.compSettings.length + d.length); m.set(t.compSettings); m.set(d, t.compSettings.length); d = m; }
      // SimpleBlocks carry a keyframe flag; BlockGroups are keyframes when they reference nothing
      const kf = t.kind !== 'video' || (groupKey == null ? (flags & 0x80) !== 0 : groupKey);
      out.push({ track: t.number, ptsUs: ptsUs + k * per, key: kf, data: d, durUs: durUs, zlib: t.compression === 0 });
    });
  }
}

export { ID };
