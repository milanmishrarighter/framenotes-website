// Linking the PC file (e.g. 4K) with the phone version of the same movie (e.g. 1080p).
// Notes live on the phone file's timeline; the PC file gets an offset: pcTime = phoneTime + offsetUs.
import { Media } from './source.js';
import { FrameEngine } from './engine.js';
import { Store } from './store.js';
import { sync } from './sync.js';
import { FM, keyFor, idForKey, newProject, projectKeys, fileEntry, sortNotes } from './model.js';
import { dialog, esc, flash } from './ui.js';
import { drawable } from './hdrout.js';

async function pickFile() {
  if (window.showOpenFilePicker) {
    try { const [h] = await window.showOpenFilePicker({ types: [{ description: 'Video', accept: { 'video/*': ['.mkv', '.mp4', '.mov', '.m4v', '.webm'] } }] }); return h.getFile(); }
    catch (e) { return null; }
  }
  return new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.accept = 'video/*,.mkv'; i.onchange = () => res(i.files[0] || null); i.click(); });
}

function upsertFile(p, entry) {
  p.files = (p.files || []).filter(f => f.key !== entry.key);
  p.files.push({ ...entry, updatedAt: Date.now() });
}

/**
 * Puts the PC file (key kc, currently in project C at offset oc) into project P, where
 * phoneTime = pcTime + dUs. C's notes move over (shifted onto P's timeline). Returns P.
 */
export async function linkProjects(C, P, pc, dUs, refOff = 0) {
  // refOff: offset of the file pc was lined up against (0 for the movie's own file); refTime = pcTime + dUs
  dUs -= refOff;
  const now = Date.now();
  if (C && C.id === P.id) {
    upsertFile(P, { key: pc.key, name: pc.name, size: pc.size, device: 'pc', offsetUs: -dUs });
    P.updatedAt = now;
    await Store.saveProject(P);
    sync.soon();
    return P;
  }
  if (C) {
    const oc = (fileEntry(C, pc.key) || {}).offsetUs || 0;
    const shift = oc + dUs; // C time -> P time
    const mine = new Map(P.notes.map(n => [n.id, n]));
    for (const n of C.notes) {
      const moved = { ...n, startUs: n.startUs + shift, endUs: n.endUs + shift, updatedAt: Math.max(n.updatedAt || 0, now) };
      const m = mine.get(n.id);
      if (!m || (moved.updatedAt > (m.updatedAt || 0))) mine.set(n.id, moved);
    }
    P.notes = [...mine.values()];
    for (const [id, t] of Object.entries(C.deletedNotes || {})) P.deletedNotes[id] = Math.max(P.deletedNotes[id] || 0, t);
    for (const f of C.files || []) if (f.key !== pc.key && f.key !== P.key) upsertFile(P, { ...f, offsetUs: (f.offsetUs || 0) - shift });
    sortNotes(P);
  }
  upsertFile(P, { key: pc.key, name: pc.name, size: pc.size, device: 'pc', offsetUs: -dUs });
  P.updatedAt = now;
  await Store.saveProject(P);
  if (C) {
    await Store.deleteProject(C.id);
    try { await sync.markMerged(C.id, P.id); } catch (e) { console.warn(e); }
  }
  sync.soon();
  return P;
}

/** The dialog behind the "Link phone file" button of the player. */
export async function openLinkDialog(player, presetPhoneFile = null) {
  const C = player.p;
  const linkedTo = C.key !== player.fileKey ? C : null;
  const go = presetPhoneFile ? 'pick' : await dialog({
    title: 'Link the phone version',
    body: `<p>Choose the phone's copy of this movie (the file you watch in the app – copy it to this PC). The site finds its notes, you line up the two files frame by frame, and from then on both files share one set of notes.</p>
      ${linkedTo ? `<p class="muted">This file is already linked to <b>${esc(linkedTo.displayName)}</b> (offset ${((-(fileEntry(C, player.fileKey) || {}).offsetUs || 0) / 1e6).toFixed(3)} s). Choose the phone file again to re-align.</p>` : ''}`,
    buttons: [{ label: 'Cancel', value: null }, { label: 'Choose the phone file…', value: 'pick', cls: 'primary' }],
  });
  if (go !== 'pick') return;
  const file = presetPhoneFile || await pickFile();
  if (!file) return;
  const phoneKey = keyFor(file.name, file.size);
  if (phoneKey === player.fileKey) { flash('That is this same file', 2500); return; }
  const all = await Store.allProjects();
  let P = all.find(p => projectKeys(p).includes(phoneKey));
  const isNew = !P;
  if (!P) P = newProject(await idForKey(phoneKey), phoneKey, file.name, file.size);

  let media;
  try { media = await Media.open(file); } catch (e) { flash(e.message, 4000); return; }
  const eng = new FrameEngine(media, { budgetBytes: 400 * 1048576, onShown: () => drawRight() });
  const pe = player.engine;
  const existing = fileEntry(P, player.fileKey);
  const refOff = phoneKey === P.key ? 0 : ((fileEntry(P, phoneKey) || {}).offsetUs || 0);
  let dUs = existing ? refOff - existing.offsetUs : 0; // refTime = pcTime + dUs
  let flick = false, flickT = null;
  const pcUs = () => FM.frameToUs(player.cur, player.fps);
  const phoneFrame = () => Math.max(0, FM.usToFrame(pcUs() + dUs, eng.fps));
  let L, R;
  // HDR frames kept for an HDR screen are turned into ordinary pictures for these small views
  const paint = async (cv, b, shape) => {
    if (!cv || !b) return;
    const w = 640, h = Math.round(640 * shape.height / shape.width);
    const d = await drawable(b, pe.hdrOut, w, h, pe.exposure);
    if (!d) return;
    cv.width = w; cv.height = h; cv.getContext('2d').drawImage(d, 0, 0, w, h);
    if (d !== b) d.close();
  };
  const drawLeft = () => { const b = pe.bitmap; if (b) paint(L, b, b); };
  function drawRight() {
    const b = flick ? pe.bitmap : eng.bitmap;
    if (b) paint(R, b, eng.bitmap || b);
    const info = document.getElementById('lkInfo');
    if (info) info.textContent = `Phone frame ${phoneFrame()} (${FM.timecode(phoneFrame(), eng.fps)}) · offset ${(dUs / 1e6).toFixed(3)} s`;
  }
  const refresh = async () => { drawLeft(); await eng.show(phoneFrame()); drawRight(); };

  const res = await dialog({
    title: isNew ? `Line up "${file.name}"` : `Line up with "${P.displayName}" (${P.notes.length} notes)`,
    body: `<p class="muted small">Step the right side until both pictures show the same frame (try a cut or a flash). Most copies of the same release need no change.</p>
      <div class="align">
        <div><div class="cap">This file · ${esc(player.file.name)}</div><canvas id="lkL"></canvas>
          <div class="row"><button type="button" data-l="-24">−1 s</button><button type="button" data-l="-1">−1 frame</button><button type="button" data-l="1">+1 frame</button><button type="button" data-l="24">+1 s</button></div></div>
        <div><div class="cap">Lined up with · ${esc(file.name)}</div><canvas id="lkR"></canvas>
          <div class="row"><button type="button" data-r="-24">−1 s</button><button type="button" data-r="-1">−1 frame</button><button type="button" data-r="1">+1 frame</button><button type="button" data-r="24">+1 s</button>
          <button type="button" id="lkFlick">Flicker compare</button></div></div>
      </div>
      <div class="row" style="margin-top:10px;align-items:center;gap:8px;display:flex">
        <button type="button" id="lkRandom" class="primary">🎲 Random frame</button>
        <span class="muted small">Jumps both files to the same random moment – try a few to check they match everywhere.</span>
      </div>
      <p id="lkInfo" class="muted small"></p>`,
    buttons: [{ label: 'Cancel', value: null }, { label: isNew ? 'Link' : 'Link and merge notes', value: 'ok', cls: 'primary' }],
    onOpen: d => {
      L = d.querySelector('#lkL'); R = d.querySelector('#lkR');
      for (const b of d.querySelectorAll('[data-l]')) b.onclick = async () => { const n = +b.dataset.l; await player.goTo(player.cur + (Math.abs(n) > 1 ? Math.round(player.fps) * Math.sign(n) : n)); refresh(); };
      for (const b of d.querySelectorAll('[data-r]')) b.onclick = () => { const n = +b.dataset.r; dUs += (Math.abs(n) > 1 ? 1e6 * Math.sign(n) : 1e6 / eng.fps * n); refresh(); };
      d.querySelector('#lkRandom').onclick = async e => {
        const btn = e.target;
        btn.disabled = true;
        const total = player.engine.totalFrames;
        const f = Math.floor(total * (0.03 + Math.random() * 0.94));
        await player.goTo(f);
        await refresh();
        btn.disabled = false;
      };
      d.querySelector('#lkFlick').onclick = e => {
        if (flickT) { clearInterval(flickT); flickT = null; flick = false; e.target.classList.remove('on'); drawRight(); return; }
        e.target.classList.add('on');
        flickT = setInterval(() => { flick = !flick; drawRight(); }, 450);
      };
      refresh();
    },
  });
  clearInterval(flickT);
  eng.close();
  if (res !== 'ok') return;
  // round the offset to whole phone frames
  dUs = Math.round(dUs * eng.fps / 1e6) * 1e6 / eng.fps;
  const pc = { key: player.fileKey, name: player.file.name, size: player.file.size };
  const merged = await linkProjects(C, P, pc, Math.round(dUs), refOff);
  flash(`Linked with ${merged.displayName}`, 2500);
  player.reopen(merged);
}
