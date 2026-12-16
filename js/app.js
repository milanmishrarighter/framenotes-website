// FrameNotes for the web: the library (movies and their files) and start-up.
import { Store, Settings, takeTokenFromUrl } from './store.js';
import { sync } from './sync.js';
import { keyFor, idForKey, newProject, projectKeys, FM } from './model.js';
import { Player } from './player.js';
import { linkProjects, openLinkDialog } from './link.js';
import { dialog, choose, esc, keyForControl } from './ui.js';
import { Titles, recordTitle, showTitles, onTitlesChanged } from './titles.js';

const $ = id => document.getElementById(id);
let player = null;

// ------------------------------------------------------------------ files

async function pickHandle() {
  if (window.showOpenFilePicker) {
    try {
      const [h] = await window.showOpenFilePicker({ id: 'video', types: [{ description: 'Video', accept: { 'video/*': ['.mkv', '.mp4', '.mov', '.m4v', '.webm'] } }] });
      return h;
    } catch (e) { return null; }
  }
  return new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.accept = 'video/*,.mkv'; i.onchange = () => res(i.files[0] ? { file: i.files[0] } : null); i.click(); });
}

async function fileOf(h) {
  if (h.file) return h.file;
  if ((await h.queryPermission({ mode: 'read' })) !== 'granted' && (await h.requestPermission({ mode: 'read' })) !== 'granted') return null;
  return h.getFile();
}

/** Opens a video: finds (or starts) its movie, remembers the file, shows the player. */
async function openHandle(h, intoProject = null) {
  const file = await fileOf(h);
  if (!file) return;
  const key = keyFor(file.name, file.size);
  if (!h.file) await Store.saveHandle(key, h);
  const all = await Store.allProjects();
  let p = all.find(x => projectKeys(x).includes(key));
  if (intoProject && (!p || p.id !== intoProject.id)) {
    // a movie from the phone, opened with this PC file: attach the file (timing can be lined up later)
    const ok = await dialog({
      title: `Use this file for "${intoProject.displayName}"?`,
      body: `<p><b>${esc(file.name)}</b> will open with this movie's ${intoProject.notes.length} notes${p ? ` (the ${p.notes.length} notes made on this file so far move over too)` : ''}.</p><p class="muted">If the two copies are not in step, use “Link phone file” in the player to line them up.</p>`,
      buttons: [{ label: 'Cancel', value: null }, { label: 'Use it', value: 'ok', cls: 'primary' }],
    });
    if (ok !== 'ok') return;
    p = await linkProjects(p, intoProject, { key, name: file.name, size: file.size }, 0);
  }
  if (!p) {
    p = newProject(await idForKey(key), key, file.name, file.size);
    p.files.push({ key, name: file.name, size: file.size, device: 'pc', offsetUs: 0, updatedAt: Date.now() });
    await Store.saveProject(p);
    sync.soon();
  }
  startPlayer(p, file, key);
}

function startPlayer(p, file, key) {
  const me = new Player(p, file, key, () => { if (player === me) player = null; renderLibrary(); });
  player = me;
  me.switchToPc = () => switchToPc(me);
  window.__player = player;
  player.reopen = np => { player.p = np; player._bindTitle && player._bindTitle(); player._renderNotes(); player._updateLinkBtn(); player.dirty = true; player._draw(); };
  return player.open();
}

/** From the phone file to the PC (high-res) copy: choose it, open it, line the two up. */
async function switchToPc(cur) {
  const ok = await dialog({
    title: 'Watch this movie in another file',
    body: `<p>Choose the other copy of <b>${esc(cur.p.displayName)}</b> on this PC (e.g. the 4K file). Next you line it up with the file you're watching now (usually nothing to change), and from then on this movie opens in that file, with all ${cur.p.notes.length} notes.</p>`,
    buttons: [{ label: 'Cancel', value: null }, { label: 'Choose the file…', value: 'ok', cls: 'primary' }],
  });
  if (ok !== 'ok') return;
  const h = await pickHandle();
  if (!h) return;
  const file = await fileOf(h);
  if (!file) return;
  const key = keyFor(file.name, file.size);
  if (key === cur.fileKey) return;
  if (!h.file) await Store.saveHandle(key, h);
  const phoneFile = cur.file;
  const phoneProject = cur.p;
  await cur.close();
  const all = await Store.allProjects();
  let p = all.find(x => projectKeys(x).includes(key));
  if (p && p.id === phoneProject.id) { await startPlayer(p, file, key); return; } // already linked
  if (!p) {
    p = newProject(await idForKey(key), key, file.name, file.size);
    p.files.push({ key, name: file.name, size: file.size, device: 'pc', offsetUs: 0, updatedAt: Date.now() });
    await Store.saveProject(p);
  }
  await startPlayer(p, file, key);
  if (player) await player.goTo(Math.min(player.engine.totalFrames - 1, Math.round(player.fps * 60))); // a frame with picture for lining up
  if (player) openLinkDialog(player, phoneFile);
}

async function openProject(p) {
  // the PC (high-res) copies first, newest link first, then the phone file
  const pcKeys = (p.files || []).filter(f => f.device === 'pc').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(f => f.key);
  const keys = [...new Set([...pcKeys, ...projectKeys(p)])];
  for (const k of keys) {
    const h = await Store.handle(k);
    if (h) {
      try { const f = await fileOf(h); if (f && keyFor(f.name, f.size) === k) { startPlayer(p, f, k); return; } } catch (e) { console.warn(e); }
    }
  }
  const h = await pickHandle();
  if (h) openHandle(h, p);
}

// ------------------------------------------------------------------ library

async function renderLibrary() {
  const box = $('projects');
  const all = (await Store.allProjects()).filter(p => !p.mergedInto).sort((a, b) => (b.lastOpenedAt || b.updatedAt) - (a.lastOpenedAt || a.updatedAt));
  $('libCount').textContent = all.length ? `(${all.length})` : '';
  box.innerHTML = '';
  if (!all.length) box.innerHTML = '<div class="muted">No movies yet. Open a video, or connect GitHub sync (⚙) to see the ones from your phone.</div>';
  for (const p of all) {
    let here = false;
    for (const k of projectKeys(p)) if (await Store.handle(k)) { here = true; break; }
    const thumb = await Store.get('thumb:' + p.id);
    const el = document.createElement('div');
    el.className = 'card';
    const pcFiles = (p.files || []).filter(f => f.device === 'pc').length;
    const fromPhone = !!p.uri || (p.fpsSource && p.fpsSource !== 'assumed' && !(p.files || []).some(f => f.key === p.key));
    el.innerHTML = `<div class="thumb" style="${thumb ? `background-image:url(${thumb})` : ''}"></div>
      <div class="cbody"><div class="cname" title="${esc(p.displayName)}">${esc(p.displayName)}</div>
      <div class="cmeta">${p.notes.length} note${p.notes.length === 1 ? '' : 's'}${p.durationMs ? ' · ' + FM.clock(p.durationMs) : ''}</div>
      <div class="badges">${here ? '<span class="badge here">💻 file on this PC</span>' : ''}${fromPhone ? '<span class="badge">📱 phone</span>' : ''}${pcFiles ? `<span class="badge">${pcFiles} PC file${pcFiles > 1 ? 's' : ''}</span>` : ''}</div></div>`;
    el.onclick = () => openProject(p);
    box.appendChild(el);
  }
}

function syncPill(el) {
  const s = sync.state;
  el.className = 'syncpill' + (s === 'ok' ? ' ok' : s === 'error' ? ' err' : s === 'syncing' ? ' busy' : '');
  el.textContent = !Settings.token ? 'Sync off' : s === 'syncing' ? 'Syncing…' : s === 'error' ? 'Sync error' : s === 'ok' ? 'Synced ✓' : 'Sync';
  el.title = s === 'error' ? sync.detail : sync.lastOk ? 'Last synced ' + new Date(sync.lastOk).toLocaleTimeString() : 'Sync with GitHub';
}

/** The sync button: sync now, or explain what went wrong. */
async function syncClicked() {
  if (!Settings.token) { settings(); return; }
  if (sync.state === 'error') {
    const r = await dialog({ title: 'Sync problem', body: `<p>${esc(sync.detail)}</p><p class="muted small">Notes repository: ${esc(Settings.repo)}</p>`,
      buttons: [{ label: 'Settings', value: 'settings' }, { label: 'Try again', value: 'retry', cls: 'primary' }] });
    if (r === 'settings') { settings(); return; }
    if (r !== 'retry') return;
  }
  if (player) await player.flush();
  sync.run();
}

async function settings() {
  const res = await dialog({
    title: 'Settings',
    body: `<label class="field">GitHub token (fine-grained, Contents: read and write on the notes repo)
        <input id="sToken" type="password" value="${esc(Settings.token)}" placeholder="github_pat_…" autocomplete="off"></label>
      <label class="field">Notes repository<input id="sRepo" value="${esc(Settings.repo)}"></label>
      <label class="field">Frame cache (MB, 0 = automatic – now ${Settings.autoCacheMB} MB)<input id="sCache" type="number" min="0" step="256" value="${Settings.cacheMB}"></label>
      <label class="field">HDR look on an ordinary screen<select id="sHdrLook">
        <option value="vlc" ${Settings.hdrLook !== 'mpv' ? 'selected' : ''}>VLC / PotPlayer</option>
        <option value="mpv" ${Settings.hdrLook === 'mpv' ? 'selected' : ''}>mpv (libplacebo)</option></select></label>
      <label class="field"><span><input id="sHdrOut" type="checkbox" ${Settings.hdrOutput !== 'off' ? 'checked' : ''}> HDR films in real HDR when the screen is in HDR mode (like PotPlayer). Off: tone-mapped like mpv/VLC on an ordinary screen.</span></label>
      <p class="muted small">The token stays in this browser only. ${sync.state === 'error' ? 'Last sync error: ' + esc(sync.detail) : ''}</p>`,
    buttons: [{ label: 'Cancel', value: null }, { label: 'Save', value: 'ok', cls: 'primary' }],
  });
  if (res !== 'ok') return;
  Settings.token = document.getElementById('sToken').value.trim();
  Settings.repo = document.getElementById('sRepo').value.trim() || Settings.repo;
  Settings.cacheMB = +document.getElementById('sCache').value || 0;
  Settings.hdrOutput = document.getElementById('sHdrOut').checked ? 'auto' : 'off';
  Settings.hdrLook = document.getElementById('sHdrLook').value;
  sync.run();
}

// ------------------------------------------------------------------ start

function browserCheck() {
  const msgs = [];
  if (!('VideoDecoder' in window)) msgs.push('This browser can\'t decode video frame by frame. Please use Chrome or Edge (version 107 or newer).');
  else if (!window.showOpenFilePicker) msgs.push('This browser can\'t remember your video files – you\'ll pick the file each time. Chrome or Edge remembers them.');
  if (msgs.length) { $('browserWarn').innerHTML = msgs.map(esc).join('<br>'); $('browserWarn').classList.remove('hidden'); }
}

/** Shows what this build changed, and loads the newest build if this copy is an older one. */
async function releaseCheck() {
  $('releaseText').textContent = window.FN_RELEASE || '';
  if (!window.FN_VERSION || window.FN_VERSION === 'dev') return;
  try {
    const r = await fetch('version.json?_=' + Date.now(), { cache: 'no-store' });
    const v = await r.json();
    if (v.version && v.version !== window.FN_VERSION) {
      const tried = sessionStorage.getItem('fn_upd');
      if (tried !== v.version) { sessionStorage.setItem('fn_upd', v.version); location.replace(location.pathname + '?v=' + v.version + location.hash); }
    }
  } catch (e) {}
}

function init() {
  releaseCheck();
  takeTokenFromUrl();
  browserCheck();
  const drop = $('drop');
  drop.onclick = async () => { const h = await pickHandle(); if (h) openHandle(h); };
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = async e => {
    e.preventDefault(); drop.classList.remove('over');
    const item = [...e.dataTransfer.items].find(i => i.kind === 'file');
    if (!item) return;
    const h = item.getAsFileSystemHandle ? await item.getAsFileSystemHandle() : null;
    openHandle(h || { file: item.getAsFile() });
  };
  $('libSettings').onclick = settings;
  // title recorder: the T button lists every title; the T key records one (in the player too, where it pauses)
  const titlesCount = async () => { const n = (await Titles.all()).length; $('titlesCount').textContent = n ? String(n) : ''; };
  onTitlesChanged(() => { titlesCount(); sync.soon(); });
  sync.addEventListener('titles', titlesCount);
  titlesCount();
  $('libTitles').onclick = () => showTitles();
  document.addEventListener('keydown', e => {
    if (player || $('dlg').open || e.ctrlKey || e.metaKey || e.altKey) return;
    if (keyForControl(e)) return;
    if (e.key === 't' || e.key === 'T') { e.preventDefault(); recordTitle(); }
  });
  $('libSync').onclick = syncClicked;
  sync.addEventListener('change', () => { syncPill($('libSync')); syncPill($('sync')); });
  sync.addEventListener('updated', () => { if (player) player.reload(); else renderLibrary(); });
  syncPill($('libSync'));
  renderLibrary();
  sync.run();
  setInterval(() => { if (document.visibilityState === 'visible') (player ? player.flush() : Promise.resolve()).then(() => sync.run()); }, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync.run(); else if (player) player.flush(); });
  window.addEventListener('beforeunload', () => { if (player) player.flush(); });
}

init();
// for automated tests: open a File object directly
window.__openFile = file => openHandle({ file });
