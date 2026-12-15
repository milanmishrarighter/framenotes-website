// Reads the colour description an HEVC (H.265) stream carries in its sequence parameter set (VUI).
// Many HDR files (remuxes) don't repeat it in the MKV header, and some graphics-card decoders don't
// pass it on with the decoded frames – without it the browser shows the HDR picture as if it were
// ordinary video: grey, flat and washed out.

class Bits {
  constructor(b) { this.b = b; this.p = 0; }
  u(n) { let v = 0; for (let i = 0; i < n; i++) { const byte = this.b[this.p >> 3]; if (byte === undefined) throw new Error('SPS too short'); v = v * 2 + ((byte >> (7 - (this.p & 7))) & 1); this.p++; } return v; }
  ue() { let z = 0; while (this.u(1) === 0) { if (++z > 31) throw new Error('bad SPS'); } return z ? (2 ** z - 1) + this.u(z) : 0; }
  se() { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -k / 2; }
}

/** NAL unit payload without emulation-prevention bytes. */
function rbsp(nal) {
  const out = [];
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0 && out.length >= 2 && out[out.length - 1] === 0 && out[out.length - 2] === 0) continue;
    out.push(nal[i]);
  }
  return Uint8Array.from(out);
}

function profileTierLevel(r, maxSub) {
  r.u(88); r.u(8); // general profile + level
  const prof = [], lev = [];
  for (let i = 0; i < maxSub; i++) { prof.push(r.u(1)); lev.push(r.u(1)); }
  if (maxSub > 0) for (let i = maxSub; i < 8; i++) r.u(2);
  for (let i = 0; i < maxSub; i++) { if (prof[i]) r.u(88); if (lev[i]) r.u(8); }
}

function scalingListData(r) {
  for (let sizeId = 0; sizeId < 4; sizeId++) {
    for (let m = 0; m < 6; m += sizeId === 3 ? 3 : 1) {
      if (!r.u(1)) r.ue();
      else {
        const n = Math.min(64, 1 << (4 + (sizeId << 1)));
        if (sizeId > 1) r.se();
        for (let i = 0; i < n; i++) r.se();
      }
    }
  }
}

/** HEVC SPS -> { primaries, transfer, matrix, fullRange } (ITU-T H.273 numbers), or null. */
export function hevcSpsColour(nal) {
  const r = new Bits(rbsp(nal));
  r.u(16); // NAL header
  r.u(4); const maxSub = r.u(3); r.u(1);
  profileTierLevel(r, maxSub);
  r.ue();
  const chroma = r.ue(); if (chroma === 3) r.u(1);
  r.ue(); r.ue();
  if (r.u(1)) { r.ue(); r.ue(); r.ue(); r.ue(); }
  r.ue(); r.ue();
  const log2PocLsb = r.ue() + 4;
  const allSub = r.u(1);
  for (let i = allSub ? 0 : maxSub; i <= maxSub; i++) { r.ue(); r.ue(); r.ue(); }
  r.ue(); r.ue(); r.ue(); r.ue(); r.ue(); r.ue();
  if (r.u(1) && r.u(1)) scalingListData(r);
  r.u(1); r.u(1);
  if (r.u(1)) { r.u(4); r.u(4); r.ue(); r.ue(); r.u(1); }
  const nSets = r.ue(), numDelta = [];
  for (let i = 0; i < nSets; i++) {
    let inter = i ? r.u(1) : 0;
    if (inter) {
      r.u(1); r.ue();
      let n = 0;
      for (let j = 0; j <= numDelta[i - 1]; j++) { const used = r.u(1); const use = used ? 1 : r.u(1); if (used || use) n++; }
      numDelta.push(n);
    } else {
      const neg = r.ue(), pos = r.ue();
      for (let j = 0; j < neg + pos; j++) { r.ue(); r.u(1); }
      numDelta.push(neg + pos);
    }
  }
  if (r.u(1)) { const n = r.ue(); for (let i = 0; i < n; i++) { r.u(log2PocLsb); r.u(1); } }
  r.u(1); r.u(1);
  if (!r.u(1)) return null; // no VUI
  if (r.u(1)) { if (r.u(8) === 255) { r.u(16); r.u(16); } }
  if (r.u(1)) r.u(1);
  if (!r.u(1)) return null; // no video signal type
  r.u(3); const fullRange = r.u(1);
  if (!r.u(1)) return { fullRange: !!fullRange };
  return { primaries: r.u(8), transfer: r.u(8), matrix: r.u(8), fullRange: !!fullRange };
}

/** hvcC (MKV CodecPrivate / MP4 box) -> colour of its first SPS, or null. */
export function hvcCColour(h) {
  if (!h || h.length < 23) return null;
  let p = 23;
  const n = h[22];
  for (let a = 0; a < n && p + 3 <= h.length; a++) {
    const type = h[p] & 63, cnt = (h[p + 1] << 8) | h[p + 2]; p += 3;
    for (let i = 0; i < cnt && p + 2 <= h.length; i++) {
      const len = (h[p] << 8) | h[p + 1]; p += 2;
      if (type === 33) { try { return hevcSpsColour(h.subarray(p, p + len)); } catch (e) { return null; } }
      p += len;
    }
  }
  return null;
}
