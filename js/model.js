// Notes and projects – the same JSON format as the Android app ("framenotes-project", version 1),
// plus the shared rules for merging two copies of a project (used by sync on both sides).

// note colours; keys 1–9 make a note in colour 1–9 (the 9th, lime, is website-only in the picker)
export const PALETTE = [0xFFFF5252, 0xFFFFD740, 0xFF69F0AE, 0xFF40C4FF, 0xFFB388FF, 0xFFFF4081, 0xFFFF9100, 0xFFFFFFFF, 0xFFC6FF00].map(c => c | 0);

export const css = argb => { const c = argb >>> 0; return `rgba(${(c >> 16) & 255},${(c >> 8) & 255},${c & 255},${((c >>> 24) / 255).toFixed(3)})`; };

export function newId() { return crypto.randomUUID().replace(/-/g, '').slice(0, 16); }

export async function idForKey(key) {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}

export const keyFor = (name, size) => `${name}|${size}`;

// ---------------------------------------------------------------- frame math (as FrameMath.kt)

export const FM = {
  frameToUs: (f, fps) => Math.round(f * 1e6 / fps),
  usToFrame: (us, fps) => Math.round(us * fps / 1e6),
  timecode(frame, fps) {
    const f = Math.max(0, frame), nominal = Math.max(1, Math.round(fps));
    const total = Math.floor(f / fps + 1e-9);
    const ff = Math.min(nominal - 1, Math.max(0, f - Math.ceil(total * fps - 1e-6)));
    const p = n => String(n).padStart(2, '0');
    return `${p(Math.floor(total / 3600))}:${p(Math.floor(total / 60) % 60)}:${p(total % 60)}:${p(ff)}`;
  },
  clock(ms) {
    const t = Math.floor(Math.max(0, ms) / 1000), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
    const p = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
  },
  fpsLabel(fps) { const r = Math.round(fps * 1000) / 1000; return Math.abs(r - Math.round(r)) < 1e-6 ? String(Math.round(r)) : r.toFixed(3).replace(/0+$/, '').replace(/\.$/, ''); },
  parseGoTo(input, fps, cur) {
    const t = input.trim();
    if (!t) return null;
    if (/^[+-]\d+$/.test(t)) return Math.max(0, cur + parseInt(t, 10));
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    if (/s$/i.test(t)) { const s = parseFloat(t); return isNaN(s) ? null : Math.max(0, Math.floor(s * fps + 1e-6)); }
    const parts = t.split(/[:;.]/);
    if (parts.some(x => !/^\d+$/.test(x))) return null;
    const n = parts.map(Number);
    let h = 0, m = 0, s = 0, f = 0;
    if (n.length === 2) [m, s] = n; else if (n.length === 3) [h, m, s] = n; else if (n.length === 4) [h, m, s, f] = n; else return null;
    return Math.max(0, Math.ceil((h * 3600 + m * 60 + s) * fps - 1e-6) + f);
  },
};

// ---------------------------------------------------------------- projects

export function newProject(id, key, name, size) {
  const now = Date.now();
  return {
    format: 'framenotes-project', version: 1, id, key, aliasKeys: [], uri: '', displayName: name, sizeBytes: size,
    durationMs: 0, fps: 30, fpsSource: 'assumed', videoWidth: 0, videoHeight: 0, lastPositionUs: 0, speed: 1,
    showDrawings: true, showCaptions: true, createdAt: now, updatedAt: now, lastOpenedAt: now, notes: [],
    files: [], deletedNotes: {},
  };
}

export function normalize(p) {
  p.notes = p.notes || [];
  p.aliasKeys = p.aliasKeys || [];
  p.files = p.files || [];
  p.deletedNotes = p.deletedNotes || {};
  for (const n of p.notes) { n.tags = n.tags || []; n.shapes = n.shapes || []; n.endUs = Math.max(n.startUs, n.endUs ?? n.startUs); }
  sortNotes(p);
  return p;
}

export function sortNotes(p) { p.notes.sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs || a.createdAt - b.createdAt); }

export function newNote(startUs, endUs, text, color) {
  const now = Date.now();
  return { id: newId(), startUs, endUs: Math.max(startUs, endUs), text: text || '', color: color ?? PALETTE[0], tags: [], shapes: [], createdAt: now, updatedAt: now };
}

// quick markers (\ key): notes with no text, tagged "marker" (the Android app keeps tags), in their own colour
export const MARKER_TAG = 'marker', MARKER_COLOR = 0xFF00E5FF | 0;
export const isMarker = n => (n.tags || []).includes(MARKER_TAG);

export const noteTitle = n => (n.text || '').split('\n').find(l => l.trim())?.trim() || '';

/** All keys a project answers to: its own, aliases, and linked files. */
export const projectKeys = p => [p.key, ...(p.aliasKeys || []), ...(p.files || []).map(f => f.key)];

/** The linked-file entry for key (offsetUs: file time = project time + offsetUs). */
export function fileEntry(p, key) { return (p.files || []).find(f => f.key === key) || null; }

/**
 * Merge remote into local (both project objects; local is changed). Rules shared with the app:
 * notes by id, newer updatedAt wins; deletions (deletedNotes: id -> time) win over older edits;
 * aliases and linked files are united; a user-set frame rate beats a detected one.
 * Returns true if local changed.
 */
export function merge(local, remote) {
  normalize(local); normalize(remote);
  const before = JSON.stringify(syncable(local));
  for (const [id, t] of Object.entries(remote.deletedNotes)) local.deletedNotes[id] = Math.max(local.deletedNotes[id] || 0, t);
  const byId = new Map(local.notes.map(n => [n.id, n]));
  for (const n of remote.notes) {
    const mine = byId.get(n.id);
    if (!mine) byId.set(n.id, n);
    else if ((n.updatedAt || 0) > (mine.updatedAt || 0)) byId.set(n.id, n);
  }
  local.notes = [...byId.values()].filter(n => !(local.deletedNotes[n.id] >= (n.updatedAt || 0)));
  local.aliasKeys = [...new Set([...local.aliasKeys, ...remote.aliasKeys])];
  const files = new Map(local.files.map(f => [f.key, f]));
  for (const f of remote.files) { const m = files.get(f.key); if (!m || (f.updatedAt || 0) > (m.updatedAt || 0)) files.set(f.key, f); }
  local.files = [...files.values()];
  if (remote.fpsSource === 'user' && (local.fpsSource !== 'user' || (remote.fpsUpdatedAt || 0) > (local.fpsUpdatedAt || 0))) {
    local.fps = remote.fps; local.fpsSource = 'user'; local.fpsUpdatedAt = remote.fpsUpdatedAt;
  }
  if (!local.durationMs && remote.durationMs) local.durationMs = remote.durationMs;
  if (remote.mergedInto) local.mergedInto = remote.mergedInto;
  local.updatedAt = Math.max(local.updatedAt || 0, remote.updatedAt || 0);
  sortNotes(local);
  return JSON.stringify(syncable(local)) !== before;
}

/** The part of a project that is shared between devices (no device-local settings). */
export function syncable(p) {
  return {
    format: 'framenotes-project', version: 1, id: p.id, key: p.key, aliasKeys: p.aliasKeys, displayName: p.displayName,
    sizeBytes: p.sizeBytes, durationMs: p.durationMs, fps: p.fps, fpsSource: p.fpsSource, fpsUpdatedAt: p.fpsUpdatedAt || 0,
    videoWidth: p.videoWidth, videoHeight: p.videoHeight, createdAt: p.createdAt, updatedAt: p.updatedAt,
    notes: p.notes, deletedNotes: p.deletedNotes, files: p.files, ...(p.mergedInto ? { mergedInto: p.mergedInto } : {}),
  };
}
