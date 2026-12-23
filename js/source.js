// One interface over MKV and MP4: video decoder setup, frame rate, packets from a keyframe, audio packets.
import { hvcCColour } from './vui.js';
import { MkvFile, readBytes, vint, ID } from './mkv.js';
import { Mp4File } from './mp4.js';

const hex2 = v => v.toString(16).padStart(2, '0');

/** Common frame rates: a measured or stored rate this close to one of them is that rate exactly. */
export function snapFps(f) {
  const known = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 120, 15, 12];
  for (const k of known) if (Math.abs(f - k) < 0.02) return k;
  return f;
}

function reverseBits32(v) { let r = 0; for (let i = 0; i < 32; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r >>> 0; }

function videoCodec(codecId, priv, t) {
  const p = priv;
  if (/AVC|avc1|avc3/.test(codecId) && p && p.length > 4) return { codec: 'avc1.' + hex2(p[1]) + hex2(p[2]) + hex2(p[3]), description: p };
  if (/HEVC|hvc1|hev1/.test(codecId) && p && p.length > 13) {
    const space = p[1] >> 6, tier = (p[1] >> 5) & 1, prof = p[1] & 31;
    const compat = reverseBits32(((p[2] << 24) | (p[3] << 16) | (p[4] << 8) | p[5]) >>> 0);
    const cons = Array.from(p.subarray(6, 12));
    while (cons.length && cons[cons.length - 1] === 0) cons.pop();
    const s = 'hvc1.' + ['', 'A', 'B', 'C'][space] + prof + '.' + compat.toString(16) + '.' + (tier ? 'H' : 'L') + p[12] + (cons.length ? '.' + cons.map(c => c.toString(16)).join('.') : '');
    return { codec: s, description: p };
  }
  if (/AV1|av01/.test(codecId)) {
    if (p && p.length >= 4) {
      const prof = p[1] >> 5, level = p[1] & 31, tier = p[2] >> 7, high = (p[2] >> 6) & 1, twelve = (p[2] >> 5) & 1;
      const depth = high ? (twelve ? 12 : 10) : 8;
      return { codec: `av01.${prof}.${String(level).padStart(2, '0')}${tier ? 'H' : 'M'}.${String(depth).padStart(2, '0')}`, description: p };
    }
    return { codec: `av01.0.08M.${(t.bitDepth || 8) > 8 ? '10' : '08'}` };
  }
  if (/VP9|vp09/.test(codecId)) {
    if (p && codecId === 'vp09' && p.length >= 6) return { codec: `vp09.${hex2(p[4])}.${String(p[5]).padStart(2, '0')}.${String(p[6] >> 4).padStart(2, '0')}` };
    return { codec: (t.bitDepth || 8) > 8 ? 'vp09.02.10.10' : 'vp09.00.10.08' };
  }
  if (/VP8/.test(codecId)) return { codec: 'vp8' };
  return null;
}

function aacConfigFromEsds(e) {
  // find DecoderSpecificInfo (tag 5)
  for (let i = 4; i < e.length - 2; i++) {
    if (e[i] === 0x05) {
      let len = 0, j = i + 1;
      for (let k = 0; k < 4; k++) { const x = e[j++]; len = (len << 7) | (x & 0x7F); if (!(x & 0x80)) break; }
      if (len > 0 && len < 64 && j + len <= e.length) return e.slice(j, j + len);
    }
  }
  return null;
}

function opusHeadFromDops(d) {
  const h = new Uint8Array(19 + (d[1] > 2 || d[10] ? 2 + d[1] : 0));
  h.set([79, 112, 117, 115, 72, 101, 97, 100], 0); // "OpusHead"
  h[8] = 1; h[9] = d[1];
  h[10] = d[3]; h[11] = d[2]; // pre-skip (dOps is big-endian, OpusHead little-endian)
  h[12] = d[7]; h[13] = d[6]; h[14] = d[5]; h[15] = d[4];
  h[16] = d[9]; h[17] = d[8];
  h[18] = d[10];
  if (h.length > 19) h.set(d.subarray(11, 13 + d[1]), 19);
  return h;
}

/** How to decode an audio track: WebCodecs config, ffmpeg raw format, or PCM. */
function audioCodec(t, container) {
  const c = t.codec || t.codec4 || '';
  const ch = t.channels || 2, sr = Math.round(t.sampleRate || 48000);
  if (c === 'A_AAC' || c.startsWith('A_AAC') || c === 'mp4a') {
    const asc = container === 'mp4' ? (t.esds && aacConfigFromEsds(t.esds)) : t.priv;
    if (asc) return { webcodecs: { codec: 'mp4a.40.' + (asc[0] >> 3 || 2), sampleRate: sr, numberOfChannels: ch, description: asc }, ffmpeg: 'aac-raw', label: 'AAC' };
    return { ffmpeg: 'aac', label: 'AAC' };
  }
  if (c === 'A_OPUS' || c === 'Opus') return { webcodecs: { codec: 'opus', sampleRate: 48000, numberOfChannels: ch, description: container === 'mp4' ? (t.dOps && opusHeadFromDops(t.dOps)) : t.priv }, label: 'Opus' };
  if (c === 'A_FLAC' || c === 'fLaC') return { webcodecs: { codec: 'flac', sampleRate: sr, numberOfChannels: ch, description: t.priv || t.dfLa }, label: 'FLAC' };
  if (c === 'A_MPEG/L3' || c === '.mp3') return { webcodecs: { codec: 'mp3', sampleRate: sr, numberOfChannels: ch }, ffmpeg: 'mp3', label: 'MP3' };
  if (c === 'A_AC3' || c === 'ac-3') return { ffmpeg: 'ac3', label: 'AC3' };
  if (c === 'A_EAC3' || c === 'ec-3') return { ffmpeg: 'eac3', label: 'E-AC3' };
  if (c.startsWith('A_DTS')) return { ffmpeg: 'dts', label: 'DTS' };
  if (c === 'A_TRUEHD' || c === 'A_MLP') return { ffmpeg: 'truehd', label: 'TrueHD' };
  if (c === 'A_VORBIS') return { ffmpeg: null, label: 'Vorbis (not supported)' };
  if (c.startsWith('A_PCM')) return { pcm: { bits: t.bitDepth || 16, float: c.includes('FLOAT'), big: c.includes('/BIG') }, label: 'PCM' };
  return { label: c + ' (not supported)' };
}

export class Media {
  static async open(file) {
    const m = new Media();
    m.file = file;
    const head = await readBytes(file, 0, 12);
    const isMkv = head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3;
    m.kind = isMkv ? 'mkv' : 'mp4';
    m.c = isMkv ? await MkvFile.open(file) : await Mp4File.open(file);
    const vt = m.c.tracks.find(t => t.kind === 'video' && !/MJPEG|mjpg/.test(t.codec || t.codec4 || ''));
    if (!vt) throw new Error('No video track in this file');
    m.vt = vt;
    const cfg = videoCodec(vt.codec || vt.codec4, vt.priv, vt);
    if (!cfg) throw new Error(`This video's codec (${vt.codec || vt.codec4}) can't be decoded in the browser`);
    m.width = vt.width; m.height = vt.height;
    m.displayWidth = vt.displayWidth || (vt.parH ? Math.round(vt.width * vt.parH / vt.parV) : vt.width);
    m.displayHeight = vt.displayHeight || vt.height;
    // HDR? The MKV/MP4 header often doesn't say: then the colour description inside the HEVC stream
    m.colourFrom = vt.transfer ? 'file header' : '';
    if (!vt.transfer && /^(V_MPEGH\/ISO\/HEVC|hvc1|hev1)/.test(vt.codec || vt.codec4 || '')) {
      const c = hvcCColour(vt.priv);
      if (c && c.transfer) { vt.transfer = c.transfer; vt.primaries = vt.primaries || c.primaries; vt.matrix = c.matrix; m.colourFrom = 'HEVC stream'; }
      if (c) vt.fullRange = c.fullRange;
    }
    m.hdr = vt.transfer === 16 ? 'pq' : vt.transfer === 18 ? 'hlg' : '';
    // the film's peak brightness for tone mapping: MaxCLL, else the mastering display's maximum
    m.hdrPeak = (vt.maxCLL > 100 && vt.maxCLL <= 10000) ? vt.maxCLL : (vt.masteringMax > 100 && vt.masteringMax <= 10000) ? Math.round(vt.masteringMax) : 1000;
    m.decoderConfig = { codec: cfg.codec, codedWidth: vt.width, codedHeight: vt.height, optimizeForLatency: true };
    if (cfg.description) m.decoderConfig.description = cfg.description;
    // tell the decoder the colours too: some graphics-card decoders drop them from the frames
    if (m.hdr) m.decoderConfig.colorSpace = { primaries: 'bt2020', transfer: m.hdr, matrix: 'bt2020-ncl', fullRange: !!vt.fullRange };
    let ok = false;
    try { ok = (await VideoDecoder.isConfigSupported(m.decoderConfig)).supported; } catch (e) { ok = false; }
    if (!ok && m.decoderConfig.colorSpace) {
      // a browser that won't take the colour hint: decode without it (the page still treats the film as HDR)
      delete m.decoderConfig.colorSpace;
      try { ok = (await VideoDecoder.isConfigSupported(m.decoderConfig)).supported; } catch (e) { ok = false; }
    }
    if (!ok) {
      const name = cfg.codec.startsWith('hvc1') ? 'HEVC (H.265)' : cfg.codec.startsWith('av01') ? 'AV1' : cfg.codec.startsWith('avc1') ? 'H.264' : cfg.codec;
      throw new Error(`This browser can't decode ${name} video${cfg.codec.startsWith('hvc1') ? ' – HEVC needs Chrome or Edge on a PC whose graphics card decodes HEVC (most from 2016 on), with hardware acceleration turned on' : ''}.`);
    }
    m.durationUs = m.c.durationUs || 0;
    // frame rate and first timestamp
    m.firstPtsUs = 0;
    if (m.kind === 'mkv') {
      const first = m.c.clusters.length ? await m.c.cluster(m.c.clusters[0].pos) : { packets: [] };
      const vp = first.packets.filter(p => p.track === vt.number).map(p => p.ptsUs).sort((a, b) => a - b);
      m.firstPtsUs = vp.length ? vp[0] : 0;
      if (vt.defaultDurationNs) m.fps = snapFps(1e9 / vt.defaultDurationNs);
      else if (vp.length > 8) m.fps = snapFps((vp.length - 1) * 1e6 / (vp[vp.length - 1] - vp[0]));
    } else {
      const s = vt.samples;
      let min = Infinity; for (let i = 0; i < Math.min(s.n, 64); i++) min = Math.min(min, s.pts[i]);
      m.firstPtsUs = isFinite(min) ? min : 0;
      if (vt.defaultDurationNs) m.fps = snapFps(1e9 / vt.defaultDurationNs);
      if (!m.durationUs && s.n) m.durationUs = s.pts[s.n - 1];
    }
    m.fps = m.fps || 24000 / 1001;
    m.startPtsUs = m.firstPtsUs;
    m.ptsSamples = await m._samplePts().catch(() => []);
    m.firstPtsUs = m.firstPtsFor(m.fps);
    m.audioTracks = m.c.tracks.filter(t => t.kind === 'audio').map(t => {
      const a = audioCodec(t, m.kind);
      const parts = [t.name, t.lang && t.lang !== 'und' ? t.lang : '', a.label, t.channels ? t.channels + 'ch' : ''].filter(Boolean);
      return { id: t.number, label: parts.join(' · '), how: a, track: t, flagDefault: t.flagDefault };
    });
    m.subtitleTracks = m.c.tracks.filter(t => t.kind === 'subtitle');
    return m;
  }

  /** Video timestamps from places all over the film. */
  async _samplePts() {
    const out = [], places = 10;
    if (this.kind === 'mkv') {
      const cl = this.c.clusters, pick = new Set();
      for (let i = 0; i < places; i++) pick.add(Math.floor(i * (cl.length - 1) / (places - 1)));
      for (const i of pick) {
        if (!cl[i]) continue;
        const { packets } = await this.c.cluster(cl[i].pos);
        out.push(...packets.filter(p => p.track === this.vt.number).slice(0, 60).map(p => p.ptsUs));
      }
    } else {
      const s = this.vt.samples;
      for (let i = 0; i < places; i++) { const a = Math.floor(i * Math.max(0, s.n - 60) / (places - 1)); for (let j = a; j < Math.min(s.n, a + 60); j++) out.push(s.pts[j]); }
    }
    return out;
  }

  /**
   * The time of frame 0, so that the film's frames land on whole frame numbers. The first timestamp alone
   * isn't enough: in some files the film sits half a frame away from it, and then rounding gives two
   * frames the same number (one is lost) and leaves other numbers without a frame.
   */
  firstPtsFor(fps) {
    const start = this.startPtsUs, v = this.ptsSamples || [];
    if (v.length < 24) return start;
    const d = 1e6 / fps;
    const cost = off => { let c = 0; for (const t of v) { const x = (t - start) / d - off, r = x - Math.round(x); c += r * r * r * r; } return c / v.length; };
    let best = 0, bestCost = cost(0);
    if (bestCost < 0.0005) return start; // lands well already (within about 0.15 of a frame)
    for (let i = -49; i <= 50; i++) { const c = cost(i / 100); if (c < bestCost) { bestCost = c; best = i / 100; } }
    return Math.round(start + best * d);
  }

  /** Decode-order video packets starting at the keyframe at or before tUs. Has next() -> packet or null. */
  async videoCursor(tUs) {
    return this.kind === 'mkv' ? this._mkvCursor(tUs, this.vt.number) : this._mp4Cursor(tUs);
  }

  async _nextClusterPos(end) {
    const c = this.c;
    let p = end, guard = 0;
    while (p < c.segEnd && guard++ < 16) {
      const h = await readBytes(c.file, p, 16);
      const id = vint(h, 0, true); if (!id) return -1;
      const sz = vint(h, id[1], false); if (!sz || sz[0] < 0) return id && id[0] === ID.CLUSTER ? p : -1;
      if (id[0] === ID.CLUSTER) return p;
      p += id[1] + sz[1] + sz[0];
    }
    return -1;
  }

  async _mkvCursor(tUs, track) {
    const c = this.c;
    let ci = c.clusterIndexAt(tUs);
    let startPos = -1, startIdx = -1, keyPts = 0;
    for (let guard = 0; ci >= 0 && guard < 40; guard++, ci--) {
      const cl = await c.cluster(c.clusters[ci].pos);
      let best = -1;
      cl.packets.forEach((p, i) => { if (p.track === track && p.key && p.ptsUs <= tUs) best = i; });
      if (best < 0 && ci === 0) best = cl.packets.findIndex(p => p.track === track && p.key);
      if (best >= 0) { startPos = c.clusters[ci].pos; startIdx = best; keyPts = cl.packets[best].ptsUs; break; }
    }
    if (startPos < 0) { startPos = c.clusters[0]?.pos ?? -1; startIdx = 0; }
    const self = this;
    let pos = startPos, idx = startIdx, cl = pos >= 0 ? await c.cluster(pos) : null;
    return {
      keyPts,
      async next() {
        while (cl) {
          while (idx < cl.packets.length) {
            const p = cl.packets[idx++];
            if (p.track === track) return p;
          }
          const np = await self._nextClusterPos(cl.end);
          if (np < 0) { cl = null; return null; }
          pos = np; idx = 0; cl = await c.cluster(np);
        }
        return null;
      },
    };
  }

  async _mp4Cursor(tUs) {
    const t = this.vt, s = t.samples;
    // last sync sample presented at or before tUs
    let start = 0;
    for (let i = 0; i < s.n; i++) { if (s.key[i] && s.pts[i] <= tUs) start = i; if (s.pts[i] > tUs + 10e6 && s.key[i]) break; }
    let i = start;
    const self = this;
    return {
      keyPts: s.pts[start],
      async next() {
        if (i >= s.n) return null;
        const k = i++;
        return { ptsUs: s.pts[k], key: !!s.key[k], data: await self.c.sampleData(t, k), durUs: 0 };
      },
    };
  }

  /** Audio packets of a track presented between fromUs and toUs (file order). */
  async audioPackets(trackId, fromUs, toUs) {
    const out = [];
    if (this.kind === 'mkv') {
      const c = this.c;
      let ci = c.clusterIndexAt(fromUs);
      if (ci > 0 && c.clusters[ci].timeUs > fromUs - 300000) ci--;
      let cl = await c.cluster(c.clusters[ci]?.pos ?? -1);
      for (let guard = 0; cl && guard < 200; guard++) {
        let past = false;
        for (const p of cl.packets) {
          if (p.track !== trackId) continue;
          if (p.ptsUs > toUs) { past = true; break; }
          if (p.ptsUs + (p.durUs || 100000) >= fromUs) out.push(p);
        }
        if (past) break;
        const np = await this._nextClusterPos(cl.end);
        if (np < 0) break;
        cl = await c.cluster(np);
      }
    } else {
      const t = this.c.track(trackId), s = t.samples;
      let lo = 0, hi = s.n - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (s.pts[m] < fromUs - 200000) lo = m + 1; else hi = m; }
      for (let i = lo; i < s.n && s.pts[i] <= toUs; i++) out.push({ ptsUs: s.pts[i], key: true, data: await this.c.sampleData(t, i), durUs: 0 });
    }
    return out;
  }
}
