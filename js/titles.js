// Title recorder (T): YouTube title ideas noted while watching. Kept in this browser and, with sync on,
// in the notes repository as titles.json (merged by id, so nothing is ever lost between devices).
import { Store } from './store.js';
import { newId } from './model.js';
import { dialog, esc, flash } from './ui.js';

const KEY = 'titles';

export const Titles = {
  /** Every title, deleted ones included (they are kept as markers so a delete syncs). */
  async raw() { return (await Store.get(KEY)) || []; },
  async all() { return (await this.raw()).filter(t => !t.deleted).sort((a, b) => b.createdAt - a.createdAt); },
  async save(list) { await Store.set(KEY, list); },
  async add(text, ctx = {}) {
    const now = Date.now();
    const t = { id: newId(), text, film: ctx.film || '', projectId: ctx.projectId || '', atUs: ctx.atUs ?? null, timecode: ctx.timecode || '', createdAt: now, updatedAt: now };
    const list = await this.raw(); list.push(t); await this.save(list);
    return t;
  },
  async change(id, fields) {
    const list = await this.raw(), t = list.find(x => x.id === id);
    if (!t) return;
    Object.assign(t, fields, { updatedAt: Date.now() });
    if (fields.deleted) t.text = '';
    await this.save(list);
  },
};

/** Merges another copy of the titles into `mine` (newest change of each title wins). Returns true if mine changed. */
export function mergeTitles(mine, theirs) {
  const byId = new Map(mine.map(t => [t.id, t]));
  let changed = false;
  for (const t of theirs || []) {
    const m = byId.get(t.id);
    if (!m) { mine.push(t); byId.set(t.id, t); changed = true; }
    else if ((t.updatedAt || 0) > (m.updatedAt || 0)) { Object.assign(m, t); changed = true; }
  }
  return changed;
}

let onChange = () => {};
export function onTitlesChanged(fn) { onChange = fn; }
/** Tells the library badge and an open player (its T marks on the timeline) that the titles changed. */
const changed = () => { onChange(); window.dispatchEvent(new Event('fn-titles')); };

/** The "Title recorder" box. ctx: { film, projectId, atUs, timecode } when a film is open. Resolves with the saved title or null. */
export async function recordTitle(ctx = {}) {
  if (document.getElementById('dlg').open) return null;
  const count = (await Titles.all()).length;
  const where = ctx.film ? `${esc(ctx.film)}${ctx.timecode ? ' · ' + esc(ctx.timecode) : ''}` : 'No film open';
  const res = await dialog({
    title: 'Title recorder',
    body: `<p class="muted small" style="margin-top:-4px">${where}</p>
      <textarea id="titleText" rows="3" style="width:100%;font-size:16px" placeholder="A YouTube title… (Enter saves, Shift+Enter new line, Esc cancels)"></textarea>
      <p class="muted small">${count} title${count === 1 ? '' : 's'} saved so far – see them all with the T button on the main page.</p>`,
    buttons: [{ label: 'Cancel', value: null }, { label: 'Save title', value: 'ok', cls: 'primary' }],
    onOpen: (d, finish) => {
      const i = document.getElementById('titleText');
      setTimeout(() => i.focus(), 0);
      i.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish('ok'); } };
    },
  });
  const text = res === 'ok' ? document.getElementById('titleText').value.trim() : '';
  if (!text) return null;
  const t = await Titles.add(text, ctx);
  flash(`Title saved (${count + 1} in all)`);
  changed();
  return t;
}

/** All titles ever saved: search, copy, delete. */
export async function showTitles() {
  const list = await Titles.all();
  const when = ms => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const rows = list.map(t => `<div class="titlerow" data-id="${t.id}" data-q="${esc((t.text + ' ' + t.film).toLowerCase())}">
      <div class="ttext">${esc(t.text)}</div>
      <div class="tmeta">${t.film ? esc(t.film) : 'no film'}${t.timecode ? ' · ' + esc(t.timecode) : ''} · ${when(t.createdAt)}</div>
      <div class="tbtns"><button type="button" class="chip" data-act="copy" title="Copy">📋</button><button type="button" class="chip" data-act="del" title="Delete">🗑</button></div>
    </div>`).join('');
  await dialog({
    title: `Titles (${list.length})`,
    body: list.length ? `<input id="titleSearch" placeholder="Search titles or films" style="width:100%;margin-bottom:8px">
      <div class="titlelist" id="titleList">${rows}</div>`
      : '<p class="muted">No titles yet. Press T while watching a film (or here) to record one.</p>',
    buttons: [
      ...(list.length ? [{ label: 'Copy all', action: async () => { await copy(list.map(t => t.text).join('\n')); flash('All titles copied'); return false; } }] : []),
      { label: 'New title (T)', action: async () => { setTimeout(async () => { if (await recordTitle()) showTitles(); }, 0); } },
      { label: 'Close', value: null, cls: 'primary' },
    ],
    onOpen: () => {
      const s = document.getElementById('titleSearch');
      if (s) s.oninput = () => { const q = s.value.trim().toLowerCase(); for (const r of document.querySelectorAll('.titlerow')) r.classList.toggle('hidden', !!q && !r.dataset.q.includes(q)); };
      for (const b of document.querySelectorAll('.titlerow button')) b.onclick = async () => {
        const row = b.closest('.titlerow'), t = list.find(x => x.id === row.dataset.id);
        if (b.dataset.act === 'copy') { await copy(t.text); flash('Title copied'); }
        else if (row.classList.contains('confirm')) { await Titles.change(t.id, { deleted: true }); row.remove(); changed(); flash('Title deleted'); const h = document.querySelector('#dlgBody h3'); if (h) h.textContent = `Titles (${document.querySelectorAll('.titlerow').length})`; }
        else { row.classList.add('confirm'); b.textContent = 'Delete?'; setTimeout(() => { row.classList.remove('confirm'); b.textContent = '🗑'; }, 3000); }
      };
    },
  });
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); }
  catch (e) { const a = document.createElement('textarea'); a.value = text; document.body.appendChild(a); a.select(); document.execCommand('copy'); a.remove(); }
}

