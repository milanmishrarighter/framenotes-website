// Small UI helpers: dialogs, choices, prompts, flash messages.
const $ = id => document.getElementById(id);

/** True when a key belongs to the focused control rather than to the shortcuts: typing in a text box,
 * arrows / Home / End on a slider, Space on a checkbox. Any other key (\\, T, Space…) on a slider is a shortcut. */
export function keyForControl(e) {
  const t = e.target, tag = t && t.tagName;
  if (tag === 'TEXTAREA' || (t && t.isContentEditable) || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  if (!['range', 'checkbox', 'radio', 'button', 'color'].includes(t.type)) return true;
  return /^(Arrow|Home$|End$|Page)/.test(e.key) || (e.key === ' ' && t.type !== 'range');
}

export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Shows a dialog; resolves with the clicked button's value (or null when dismissed). */
export function dialog({ title, body, buttons, onOpen }) {
  const d = $('dlg');
  $('dlgBody').innerHTML = (title ? `<h3>${esc(title)}</h3>` : '') + (body || '');
  const btns = $('dlgBtns');
  btns.innerHTML = '';
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; d.close(); resolve(v); };
    for (const b of buttons || []) {
      const el = document.createElement('button');
      el.type = 'button';
      el.textContent = b.label;
      if (b.cls) el.className = b.cls;
      el.onclick = async () => {
        if (b.action) { const keep = await b.action(); if (keep === false) return; }
        finish(b.value);
      };
      btns.appendChild(el);
    }
    d.onclose = () => finish(null);
    d.oncancel = () => finish(null);
    d.showModal();
    if (onOpen) onOpen(d, finish);
  });
}

/** A list of choices; resolves with the chosen value or null. */
export function choose(title, items) {
  return dialog({
    title,
    body: `<div class="list">${items.map((it, i) => `<button type="button" data-i="${i}" class="${it.sel ? 'sel' : ''}">${it.sel ? '● ' : ''}${esc(it.label)}</button>`).join('')}</div>`,
    buttons: [{ label: 'Cancel', value: null }],
    onOpen: (d, finish) => { for (const b of d.querySelectorAll('.list button')) b.onclick = () => finish(items[+b.dataset.i].value); },
  });
}

export function prompt(title, value, hint) {
  return dialog({
    title,
    body: `<label class="field"><input id="dlgInput" value="${esc(value || '')}" style="width:100%">${hint ? `<span class="muted small">${esc(hint)}</span>` : ''}</label>`,
    buttons: [{ label: 'Cancel', value: null }, { label: 'OK', value: 'ok', cls: 'primary' }],
    onOpen: (d, finish) => {
      const i = $('dlgInput');
      i.focus(); i.select();
      i.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); finish('ok'); } };
    },
  }).then(v => v === 'ok' ? $('dlgInput').value : null);
}

let flashT = null;
export function flash(text, ms = 1300) {
  // over the picture in the player; otherwise (main page, or a dialog is open) a toast at the bottom
  const d = $('dlg');
  let f = $('flash');
  if ((d && d.open) || !f || f.offsetParent === null) {
    const host = d && d.open ? d : document.body;
    f = host.querySelector(':scope > .toast');
    if (!f) { f = document.createElement('div'); f.className = 'toast hidden'; host.appendChild(f); }
  }
  f.textContent = text;
  f.classList.remove('hidden');
  clearTimeout(flashT);
  flashT = setTimeout(() => f.classList.add('hidden'), ms);
}
