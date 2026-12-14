(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const TAB = 'user';
  const DRAFT_KEY = 'user';
  const SECRET_KEY = 'user-password';
  const SCOPE = 'pretzel';
  const DOMAIN = 'user';

  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const { esc } = window.NMS.utils;

  const MIN_PASSWORD = 8;

  const ROLES = [{ id: 'admin', label: 'Admin' }, { id: 'user', label: 'User' }];
  const roleOf = (id) => ROLES.find(r => r.id === id) || ROLES[1];

  let deployed = [];
  let state = { list: [] };
  let creds = null;
  let self = '';
  let myRole = '';
  let editIdx = null;
  let draft = null;
  let pwDraft = '';
  let pwConfirm = '';
  let saveNote = '';
  let banner = null;

  const clone = (o) => JSON.parse(JSON.stringify(o));

  const pending = {
    all: () => window.NMS.draft.get(SECRET_KEY, {}),
    has: (oid) => Object.prototype.hasOwnProperty.call(pending.all(), oid),
    get: (oid) => pending.all()[oid],
    set(oid, value) {
      const s = pending.all(); s[oid] = value;
      window.NMS.draft.set(SECRET_KEY, s); window.NMS.staging.refresh();
    },
    drop(oid) {
      const s = pending.all(); delete s[oid];
      window.NMS.draft.set(SECRET_KEY, s); window.NMS.staging.refresh();
    },
    clear() { window.NMS.draft.set(SECRET_KEY, {}); },
    any: () => Object.keys(pending.all()).length > 0,
  };

  const credOf     = (oid) => (creds && creds[oid]) || null;
  const pwStored   = (oid) => !!(credOf(oid) && credOf(oid).stored);
  const pwEffective = (oid) => (pending.has(oid) ? pending.get(oid) !== null : pwStored(oid));
  const isSelf = (e) => !!e && !!self && e.username === self;
  const iAmAdmin = () => myRole === 'admin';

  function normalizeEntry(u) {
    const src = (u && typeof u === 'object') ? u : {};
    return {
      oid: String(src.oid || ''),
      username: String(src.username || ''),
      role: ROLES.some(r => r.id === src.role) ? src.role : 'user',
      description: String(src.description || ''),
    };
  }

  const normalize = (scope) => {
    const src = (scope && typeof scope === 'object') ? scope : {};
    const raw = Array.isArray(src.list) ? src.list : [];
    return raw.filter(u => u && u.oid && u.username).map(normalizeEntry);
  };

  const stage = () => { window.NMS.draft.set(DRAFT_KEY, state.list); window.NMS.staging.refresh(); };

  async function load() {
    try {
      const d = await window.NMS.utils.loadSettings();
      if (!d) return;
      deployed = normalize(((d.scopes || {})[SCOPE] || {})[DOMAIN]);
    } catch (_) { deployed = []; }
    const staged = window.NMS.draft.get(DRAFT_KEY, null);
    state.list = staged ? staged.map(normalizeEntry) : clone(deployed);
    window.NMS.staging.refresh();
  }

  async function loadCreds() {
    try {
      const r = await fetch('/api/user/credentials', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      creds = d.users || {};
      self = d.self || '';
      myRole = d.role || '';
    } catch (_) { creds = null; }
  }

  const commitPayload = () => [{ scope: SCOPE, domain: DOMAIN, values: { list: state.list } }];

  const pwStateView = (staged) => {
    const out = {};
    state.list.forEach(u => {
      const had = pwStored(u.oid);
      if (!staged || !pending.has(u.oid)) { out[u.username] = had ? 'set' : 'not set'; return; }
      const v = pending.get(u.oid);
      out[u.username] = v === null ? 'account removed' : (had ? 'set (replaced)' : 'set');
    });
    return out;
  };

  window.NMS.staging.register({
    key: DRAFT_KEY,
    dirty: () => JSON.stringify(state.list) !== JSON.stringify(deployed) || pending.any(),
    payload: commitPayload,
    before: () => ({ users: deployed, passwords: pwStateView(false) }),
    after: () => ({ users: state.list, passwords: pwStateView(true) }),
    onPublished() {
      deployed = clone(state.list);
      window.NMS.draft.clear(DRAFT_KEY);
      applyPending();
    },
    revert() {
      state.list = clone(deployed);
      window.NMS.draft.clear(DRAFT_KEY);
      pending.clear();
    },
    problems() {
      const out = [];
      state.list.forEach(u => {
        if (creds && !pwEffective(u.oid))
          out.push(`Account "${u.username}" has no password — nobody can sign in as it.`);
      });
      return out;
    },
  });

  async function applyPending() {
    const staged = pending.all();
    const oids = Object.keys(staged);
    if (!oids.length) return;

    const failed = [];
    for (const oid of oids) {
      const value = staged[oid];
      const known = deployed.find(u => u.oid === oid) || state.list.find(u => u.oid === oid);
      const username = (known && known.username) || (credOf(oid) || {}).username || '';
      const body = value === null
        ? { oid, username, remove: true }
        : { oid, username, password: value };
      try {
        const r = await fetch('/api/user/credential', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || ('HTTP ' + r.status));
        }
      } catch (e) { failed.push(`${username || oid}: ${e.message || e}`); }
    }

    pending.clear();
    pwDraft = ''; pwConfirm = '';
    await loadCreds();
    banner = failed.length
      ? { bad: true, text: `Could not apply ${failed.length} account change: ${failed.join('; ')}` }
      : null;
    window.NMS.staging.refresh();
    render();
  }

  function nameCell(u) {
    const staged = pending.has(u.oid);
    const marks = [];
    if (isSelf(u)) marks.push('<span class="usr-tag">you</span>');
    if (staged && pending.get(u.oid) !== null) marks.push('<span class="usr-tag is-staged">password staged</span>');
    return `<div class="cell-name">${esc(u.username)}${marks.join('')}</div>`;
  }

  const table = window.NMS.table.create({
    id: 'cfg.users',
    tableClass: 'cfg-table-user',
    searchPlaceholder: 'Search accounts…',
    empty: '<div class="cfg-empty">No account is declared.</div>',
    onRows: (tbody) => {
      tbody.querySelectorAll('[data-edit]').forEach(b =>
        b.addEventListener('click', () => openEditor(+b.dataset.edit)));
      tbody.querySelectorAll('[data-del]').forEach(b =>
        b.addEventListener('click', () => removeEntry(+b.dataset.del)));
    },
    tools: () => (iAmAdmin() ? '<button class="btn-primary btn-sm" id="usrAdd">+ Add Account</button>' : ''),
    onTools: (el) => el.querySelector('#usrAdd')?.addEventListener('click', () => openEditor(null)),
    columns: [
      { key: 'username', label: 'Username', cls: 'col-name', width: 28, filter: 'enum',
        text: (u) => u.username,
        cell: nameCell },
      { key: 'password', label: 'Password', cls: 'col-pw', width: 18, sort: false,
        text: (u) => (pwEffective(u.oid) ? 'set' : 'not set'),
        cell: (u) => {
          if (creds === null) return '<span class="muted">—</span>';
          if (pending.get(u.oid) === null) return '<span class="usr-tag is-drop">removing</span>';
          if (!pwEffective(u.oid)) return '<span class="usr-tag is-drop">not set</span>';
          return `<span class="usr-pw mono-val">${'•'.repeat(12)}</span>`;
        } },
      { key: 'role', label: 'Role', cls: 'col-role', width: 16, filter: 'enum',
        text: (u) => roleOf(u.role).label },
      { key: 'description', label: 'Description', cls: 'col-desc', width: 38, filter: 'text',
        text: (u) => u.description },
      { key: 'act', label: '', cls: 'col-act', fixed: 96, sort: false,
        cell: (u, i) => {
          if (!iAmAdmin()) return '';
          const lastAdmin = u.role === 'admin'
            && state.list.filter(x => x.role === 'admin').length < 2;
          const why = isSelf(u) ? 'You cannot remove the account you are signed in as'
                    : state.list.length < 2 ? 'The last account cannot be removed'
                    : lastAdmin ? 'The last admin cannot be removed'
                    : 'Remove';
          const blocked = isSelf(u) || state.list.length < 2 || lastAdmin;
          return `
          <button class="icon-btn" data-edit="${i}" title="Edit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>
          </button>
          <button class="icon-btn danger" data-del="${i}" title="${esc(why)}"${blocked ? ' disabled' : ''}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>`;
        } },
    ],
  });

  const paintTable = () => {
    const host = document.getElementById('usrTable');
    if (host) table.mount(host, state.list);
  };

  async function removeEntry(idx) {
    const u = state.list[idx];
    if (!u || !iAmAdmin() || isSelf(u) || state.list.length < 2) return;
    if (u.role === 'admin' && state.list.filter(x => x.role === 'admin').length < 2) return;

    const ok = await window.NMS.confirm({
      title: 'Remove account',
      message: `Remove the account "${u.username}"?`,
      detail: 'Its password is deleted on Publish. Nothing happens until then.',
      confirmLabel: 'Remove',
    });
    if (!ok) return;
    pending.set(u.oid, null);
    state.list.splice(idx, 1);
    stage();
    paintTable();
  }

  function editorForm() {
    const isNew = editIdx == null;
    const staged = pending.has(draft.oid) && pending.get(draft.oid) !== null;

    return `
      <div class="field-row"><label${isNew ? ' class="req"' : ''}>Username</label>
        ${isNew
          ? `<input type="text" data-f="username" spellcheck="false" autocomplete="off"
                    value="${esc(draft.username)}">`
          : `<div class="ep-fixed">${esc(draft.username)}</div>`}
      </div>

      <div class="field-row"><label class="req">Role</label>
        <select data-f="role">
          ${ROLES.map(r => `<option value="${esc(r.id)}"${
            r.id === draft.role ? ' selected' : ''}>${esc(r.label)}</option>`).join('')}
        </select>
      </div>

      <div class="field-row"><label>Description</label>
        <input type="text" data-f="description" value="${esc(draft.description)}"></div>

      ${staged ? `
        <div class="field-row"><label>Password</label>
          <div class="gr-key-staged">
            <span class="ai-key is-staged"><i></i>Staged for publish</span>
            <button class="btn-sm" id="usrPwUndo" type="button">Undo</button>
          </div>
        </div>` : `
        <div class="field-row"><label${isNew ? ' class="req"' : ''}>Password</label>
          <input type="password" data-pw="password" autocomplete="new-password" spellcheck="false"
                 value="${esc(pwDraft)}"></div>
        <div class="field-row"><label${isNew ? ' class="req"' : ''}>Password Confirm</label>
          <input type="password" data-pw="confirm" autocomplete="new-password" spellcheck="false"
                 value="${esc(pwConfirm)}"></div>`}`;
  }

  function paintEditor() {
    const body = document.getElementById('usrBody');
    if (!body || !draft) return;
    body.innerHTML = editorForm();
    window.NMS.utils.enhanceSelects(body);
    const note = document.getElementById('usrSaveNote');
    if (note) note.textContent = saveNote;
    wireEditor();
  }

  function openEditor(idx) {
    editIdx = idx;
    draft = idx == null
      ? normalizeEntry({ oid: window.NMS.utils.newUuid(), role: 'user' })
      : clone(state.list[idx]);
    pwDraft = ''; pwConfirm = ''; saveNote = '';

    document.getElementById('usrTitle').textContent = idx == null ? 'Add Account' : 'Edit Account';
    document.getElementById('usrFoot').innerHTML = `
      <span class="ed-foot-note" id="usrSaveNote"></span>
      <button class="btn-sm" id="usrCancel" type="button">Cancel</button>
      <button class="btn-primary btn-sm" id="usrSave" type="button">Save</button>`;
    paintEditor();

    document.getElementById('usrCancel').onclick = closeEditor;
    document.getElementById('usrSave').onclick = saveEditor;
    document.getElementById('usrOverlay').classList.add('open');
    document.getElementById('usrPanel').classList.add('open');
  }

  const closeEditor = () => {
    editIdx = null; draft = null; pwDraft = ''; pwConfirm = ''; saveNote = '';
    document.getElementById('usrOverlay').classList.remove('open');
    document.getElementById('usrPanel').classList.remove('open');
  };

  function saveEditor() {
    const body = document.getElementById('usrBody');
    const bad = (note, field) => {
      saveNote = note;
      paintEditor();
      window.NMS.utils.markInvalid(document.getElementById('usrBody'), field);
    };
    window.NMS.utils.clearInvalid(body);

    const name = draft.username.trim();
    if (editIdx == null) {
      if (!name) return bad('Enter a username.', 'username');
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(name))
        return bad('Letters, digits, dot, dash and underscore only.', 'username');
      if (state.list.some((u, i) => i !== editIdx && u.username.toLowerCase() === name.toLowerCase()))
        return bad('That username is already taken.', 'username');
      draft.username = name;
    }

    if (editIdx != null && draft.role !== 'admin'
        && state.list[editIdx].role === 'admin'
        && state.list.filter(x => x.role === 'admin').length < 2)
      return bad('This is the last admin — another account must be an admin first.', 'role');

    const typed = pwDraft.trim();
    if (typed) {
      if (typed.length < MIN_PASSWORD)
        return bad(`The password must be at least ${MIN_PASSWORD} characters.`, '[data-pw="password"]');
      if (typed !== pwConfirm.trim())
        return bad('The two passwords do not match.', '[data-pw="confirm"]');
    } else if (editIdx == null && !pending.has(draft.oid)) {
      return bad('Enter a password.', '[data-pw="password"]');
    }

    if (typed) pending.set(draft.oid, typed);

    const out = normalizeEntry(draft);
    if (editIdx == null) state.list.push(out);
    else state.list[editIdx] = out;

    stage();
    closeEditor();
    paintTable();
  }

  function wireEditor() {
    const body = document.getElementById('usrBody');
    body.querySelectorAll('[data-f]').forEach(inp => {
      if (inp.tagName === 'SELECT') {
        inp.addEventListener('change', () => { draft[inp.dataset.f] = inp.value; saveNote = ''; });
        return;
      }
      inp.addEventListener('input', () => { draft[inp.dataset.f] = inp.value; saveNote = ''; });
    });
    body.querySelector('[data-pw="password"]')?.addEventListener('input', (e) => { pwDraft = e.target.value; });
    body.querySelector('[data-pw="confirm"]')?.addEventListener('input', (e) => { pwConfirm = e.target.value; });
    document.getElementById('usrPwUndo')?.addEventListener('click', () => {
      pending.drop(draft.oid);
      pwDraft = ''; pwConfirm = '';
      paintEditor();
      paintTable();
    });
  }

  function render() {
    const el = document.getElementById('contentBody');
    if (!el || activeTab() !== TAB) return;

    el.innerHTML = `
      <div class="cfg-page">
        ${banner ? `<div class="ai-banner${banner.bad ? ' bad' : ''}">${esc(banner.text)}</div>` : ''}

        <div id="usrTable"></div>
      </div>

      <div class="slideover-overlay" id="usrOverlay"></div>
      <aside class="slideover" id="usrPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="usrTitle">Account</span>
          <button class="slideover-close" id="usrClose" type="button">&times;</button>
        </div>
        <div class="slideover-body" id="usrBody"></div>
        <div class="slideover-foot" id="usrFoot"></div>
      </aside>`;

    paintTable();

    document.getElementById('usrClose').onclick = closeEditor;
    document.getElementById('usrOverlay').onclick = closeEditor;
  }

  const refresh = async () => { await Promise.all([load(), loadCreds()]); render(); };

  function activate() {
    render();
    if (creds === null) loadCreds().then(render);
    window.NMS.onRefresh(refresh);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await load();
    if (activeTab() === TAB) activate();
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === TAB) activate();
  });
})();
