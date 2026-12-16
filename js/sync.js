// Sync with the private GitHub notes repo: one JSON file per movie at projects/<id>.json.
// No server of our own: the browser talks to GitHub's API with your token. Every change is a commit.
import { Store, Settings } from './store.js';
import { merge, syncable, normalize } from './model.js';
import { Titles, mergeTitles } from './titles.js';

const API = 'https://api.github.com';

function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64decode(b64) {
  const s = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function gh(path, opts = {}) {
  const token = Settings.token;
  if (!token) throw new Error('No GitHub token – add it in ⚙ Settings');
  // only headers GitHub allows from web pages; a query parameter (not a cache header) keeps answers fresh
  const url = API + path + (opts.method ? '' : (path.includes('?') ? '&' : '?') + '_=' + Date.now());
  let r;
  try {
    r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', ...(opts.headers || {}) } });
  } catch (e) {
    throw new Error('Can\'t reach GitHub (' + e.message + '). Check the internet connection.');
  }
  if (r.status === 404) return null;
  if (!r.ok) {
    const t = await r.text();
    let msg = t.slice(0, 200);
    try { msg = JSON.parse(t).message || msg; } catch (x) {}
    const hint = r.status === 401 ? ' – the token is wrong or expired' : r.status === 403 ? ' – the token has no write access to ' + Settings.repo + ' (Contents: Read and write)' : '';
    const e = new Error(`GitHub ${r.status}: ${msg}${hint}`); e.status = r.status; throw e;
  }
  return r.status === 204 ? {} : r.json();
}

const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); };

export class Sync extends EventTarget {
  constructor() { super(); this.state = 'idle'; this.running = null; this.again = false; }

  get enabled() { return !!Settings.token; }

  _set(state, detail) { this.state = state; this.detail = detail || ''; this.dispatchEvent(new Event('change')); }

  /** Sync everything now (coalesces overlapping calls). */
  async run() {
    if (!this.enabled) { this._set('off'); return; }
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do {
        this.again = false;
        try { this._set('syncing'); const n = await this._syncAll(); this.lastOk = Date.now(); this._set('ok', n); }
        catch (e) { console.warn(e); this._set('error', e.message); }
      } while (this.again);
      this.running = null;
    })();
    return this.running;
  }

  /** Sync soon after an edit. */
  soon() { clearTimeout(this._t); this._t = setTimeout(() => this.run(), 4000); }

  async _remoteList() {
    const list = await gh(`/repos/${Settings.repo}/contents/projects`);
    const m = new Map();
    if (Array.isArray(list)) for (const f of list) if (f.name.endsWith('.json')) m.set(f.name.slice(0, -5), f.sha);
    return m;
  }

  async _fetch(id) {
    const r = await gh(`/repos/${Settings.repo}/contents/projects/${id}.json`);
    if (!r) return null;
    let text;
    if (r.encoding === 'base64' && r.content) text = b64decode(r.content);
    else { const blob = await gh(`/repos/${Settings.repo}/git/blobs/${r.sha}`); text = b64decode(blob.content); }
    return { project: normalize(JSON.parse(text)), sha: r.sha };
  }

  async _put(p, sha) {
    const body = { message: `${p.displayName || p.id}: ${p.notes.length} notes (website)`, content: b64encode(JSON.stringify(syncable(p), null, 1)) };
    if (sha) body.sha = sha;
    const r = await gh(`/repos/${Settings.repo}/contents/projects/${p.id}.json`, { method: 'PUT', body: JSON.stringify(body) });
    return r.content.sha;
  }

  async _syncAll() {
    const remote = await this._remoteList();
    const local = new Map((await Store.allProjects()).map(p => [p.id, p]));
    const ids = new Set([...remote.keys(), ...local.keys()]);
    const meta = (await Store.get('syncmeta')) || {}; // id -> { sha, hash }
    let changed = 0;
    for (const id of ids) {
      let L = local.get(id);
      let sha = remote.get(id) || null;
      const m = meta[id] || {};
      if (sha && sha !== m.sha) {
        const got = await this._fetch(id);
        if (got) {
          sha = got.sha;
          if (got.project.mergedInto) {
            // this movie was linked into another one: its notes live there now
            if (L) { await Store.deleteProject(id); local.delete(id); changed++; }
            meta[id] = { sha, hash: '' };
            continue;
          }
          if (L) { if (merge(L, got.project)) changed++; }
          else { L = got.project; local.set(id, L); changed++; }
          await Store.saveProject(L);
        }
      }
      if (!L) continue;
      const h = hash(JSON.stringify(syncable(L)));
      if (h !== m.hash || !sha) {
        try { sha = await this._put(L, sha); }
        catch (e) {
          if (e.status === 409 || e.status === 422) { // changed meanwhile: merge their copy and try once more
            const got = await this._fetch(id);
            if (got) { merge(L, got.project); await Store.saveProject(L); sha = await this._put(L, got.sha); }
          } else throw e;
        }
        meta[id] = { sha, hash: hash(JSON.stringify(syncable(L))) };
      } else meta[id] = { sha, hash: h };
    }
    await Store.set('syncmeta', meta);
    if (await this._syncTitles()) { changed++; this.dispatchEvent(new Event('titles')); }
    if (changed) this.dispatchEvent(new Event('updated'));
    return changed;
  }

  /** titles.json: every YouTube title idea from the title recorder (T), merged both ways. Returns true if ours changed. */
  async _syncTitles() {
    const path = `/repos/${Settings.repo}/contents/titles.json`;
    const meta = (await Store.get('titlesmeta')) || {};
    const local = await Titles.raw();
    let sha = null, changed = false;
    const pull = async () => {
      const r = await gh(path);
      if (!r) return null;
      const text = r.encoding === 'base64' && r.content ? b64decode(r.content) : b64decode((await gh(`/repos/${Settings.repo}/git/blobs/${r.sha}`)).content);
      return { list: (JSON.parse(text).titles) || [], sha: r.sha };
    };
    const got = await pull();
    const sig = l => l.map(t => t.id + ':' + (t.updatedAt || 0)).sort().join();
    let same = false;
    if (got) { sha = got.sha; if (got.sha !== meta.sha && mergeTitles(local, got.list)) { changed = true; await Titles.save(local); } same = sig(local) === sig(got.list); }
    const body = () => b64encode(JSON.stringify({ format: 'framenotes-titles', version: 1, titles: local }, null, 1));
    const h = hash(body());
    if (local.length && !same && (h !== meta.hash || !sha)) {
      const put = s => gh(path, { method: 'PUT', body: JSON.stringify({ message: `titles: ${local.filter(t => !t.deleted).length} (website)`, content: body(), ...(s ? { sha: s } : {}) }) });
      let r;
      try { r = await put(sha); }
      catch (e) {
        if (e.status !== 409 && e.status !== 422) throw e;
        const again = await pull();
        if (again && mergeTitles(local, again.list)) { changed = true; await Titles.save(local); }
        r = await put(again && again.sha);
      }
      sha = r.content.sha;
    }
    await Store.set('titlesmeta', { sha, hash: hash(body()) });
    return changed;
  }

  /** Replaces a project on GitHub with a pointer to the one it was merged into. */
  async markMerged(id, into) {
    if (!this.enabled) return;
    const list = await this._remoteList();
    const sha = list.get(id);
    if (!sha) return;
    const body = { message: `merged into ${into}`, sha, content: b64encode(JSON.stringify({ format: 'framenotes-project', version: 1, id, mergedInto: into, notes: [] })) };
    await gh(`/repos/${Settings.repo}/contents/projects/${id}.json`, { method: 'PUT', body: JSON.stringify(body) });
  }
}

export const sync = new Sync();

/** Puts one file (base64 content) into the notes repository – used for picture reports. */
export async function putRepoFile(path, b64, message) {
  return gh(`/repos/${Settings.repo}/contents/${path}`, { method: 'PUT', body: JSON.stringify({ message, content: b64 }) });
}
