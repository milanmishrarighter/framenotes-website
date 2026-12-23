// Local storage in the browser (IndexedDB): projects, remembered video files, cached subtitles, settings.
import { normalize } from './model.js';

let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('framenotes', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('projects', { keyPath: 'id' });
      d.createObjectStore('handles'); // file key -> FileSystemFileHandle
      d.createObjectStore('kv');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then(v => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const Store = {
  async allProjects() { return (await tx('projects', 'readonly', s => req(s.getAll()))).map(normalize); },
  async project(id) { const p = await tx('projects', 'readonly', s => req(s.get(id))); return p ? normalize(p) : null; },
  async saveProject(p) { await tx('projects', 'readwrite', s => req(s.put(JSON.parse(JSON.stringify(p))))); },
  async deleteProject(id) { await tx('projects', 'readwrite', s => req(s.delete(id))); },
  async handle(key) { return tx('handles', 'readonly', s => req(s.get(key))); },
  async saveHandle(key, h) { await tx('handles', 'readwrite', s => req(s.put(h, key))); },
  async get(k) { return tx('kv', 'readonly', s => req(s.get(k))); },
  async set(k, v) { await tx('kv', 'readwrite', s => req(s.put(v, k))); },
};

export const Settings = {
  get token() { try { return localStorage.getItem('fn_token') || ''; } catch (e) { return ''; } },
  set token(v) { try { v ? localStorage.setItem('fn_token', v) : localStorage.removeItem('fn_token'); } catch (e) {} },
  get repo() { try { return localStorage.getItem('fn_repo') || 'milanmishrarighter/framenotes-notes'; } catch (e) { return 'milanmishrarighter/framenotes-notes'; } },
  set repo(v) { try { localStorage.setItem('fn_repo', v); } catch (e) {} },
  /** HDR: light level (nits) shown as full white – the standard 203; the brightness slider adjusts the view. */
  get hdrWhite() { return 203; },
  /** Picture brightness of the player (display only). */
  get brightness() { try { return +(localStorage.getItem('fn_bright') || 1) || 1; } catch (e) { return 1; } },
  set brightness(v) { try { localStorage.setItem('fn_bright', String(v)); } catch (e) {} },
  set hdrWhite(v) { try { localStorage.setItem('fn_hdr_white', String(v)); } catch (e) {} },
  /** 'auto': HDR films in real HDR when the screen is HDR; 'off': always tone-mapped to ordinary range. */
  get hdrOutput() { try { return localStorage.getItem('fn_hdr_out') || 'auto'; } catch (e) { return 'auto'; } },
  set hdrOutput(v) { try { localStorage.setItem('fn_hdr_out', v); } catch (e) {} },
  /** HDR on an ordinary screen: 'vlc' (VLC 3's curve, close to PotPlayer) or 'mpv' (libplacebo). */
  get hdrLook() { try { return localStorage.getItem('fn_hdr_look') || 'vlc'; } catch (e) { return 'vlc'; } },
  set hdrLook(v) { try { localStorage.setItem('fn_hdr_look', v); } catch (e) {} },
  /** The colour of the last note made or recoloured: N / Enter makes the next note in it. */
  get noteColor() { try { const v = localStorage.getItem('fn_note_color'); return v == null ? null : (+v | 0); } catch (e) { return null; } },
  set noteColor(v) { try { localStorage.setItem('fn_note_color', String(v | 0)); } catch (e) {} },
  get cacheMB() { try { return +(localStorage.getItem('fn_cache_mb') || 0) || 0; } catch (e) { return 0; } },
  set cacheMB(v) { try { localStorage.setItem('fn_cache_mb', String(v)); } catch (e) {} },
  /** The automatic frame cache (MB): 1.5 GB, smaller after the page died while a film was open. */
  get autoCacheMB() { try { return +(localStorage.getItem('fn_cache_auto') || 0) ? Math.max(1024, +localStorage.getItem('fn_cache_auto')) : 1536; } catch (e) { return 1536; } },
  set autoCacheMB(v) { try { localStorage.setItem('fn_cache_auto', String(v)); } catch (e) {} },
};

/** A token passed in the page link (#token=...) is stored once and removed from the address bar. */
export function takeTokenFromUrl() {
  const m = location.hash.match(/token=([A-Za-z0-9_]+)/);
  if (m) {
    Settings.token = m[1];
    history.replaceState(null, '', location.pathname + location.search);
    return true;
  }
  return false;
}
