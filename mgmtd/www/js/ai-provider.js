(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const TAB = 'ai-provider';
  const DRAFT_KEY = 'ai-provider';
  const SCOPE = 'pretzel-ai';

  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const { esc } = window.NMS.utils;

  const VENDORS = [
    { id: 'openai',    label: 'OpenAI',    family: 'GPT' },
    { id: 'google',    label: 'Google',    family: 'Gemini' },
    { id: 'anthropic', label: 'Anthropic', family: 'Claude' },
  ];

  let catalog = null;

  const vendorOf = (id) => VENDORS.find(v => v.id === id) || VENDORS[0];
  const catalogOf = (id) => {
    const e = catalog && catalog[id];
    return (e && Array.isArray(e.models)) ? e.models : [];
  };
  const knownModel = (pid, mid) => catalogOf(pid).find(m => m.id === mid) || null;

  const state = { list: [] };
  let deployed = [];
  let creds = null;
  let sealingAvailable = true;

  let editIdx = null;
  let draft = null;
  let keyDraft = '';
  let saveNote = '';
  let keyBanner = null;

  const clone = (o) => JSON.parse(JSON.stringify(o));

  const SECRET_KEY = 'ai-provider-keys';
  const pending = {
    all: () => window.NMS.draft.get(SECRET_KEY, {}),
    has: (id) => Object.prototype.hasOwnProperty.call(pending.all(), id),
    get: (id) => pending.all()[id],
    set(id, value) {
      const s = pending.all(); s[id] = value;
      window.NMS.draft.set(SECRET_KEY, s); window.NMS.staging.refresh();
    },
    drop(id) {
      const s = pending.all(); delete s[id];
      window.NMS.draft.set(SECRET_KEY, s); window.NMS.staging.refresh();
    },
    clear() { window.NMS.draft.set(SECRET_KEY, {}); },
    any: () => Object.keys(pending.all()).length > 0,
  };

  const keySealed = (id) => !!(creds && creds[id] && creds[id].stored);
  const keyEffective = (id) => (pending.has(id) ? pending.get(id) !== null : keySealed(id));

  const DEFAULT_TOKEN_PARAM = 'max_tokens';

  const effectiveTokenParam = (id, m) => {
    const known = knownModel(id, String(m.id));
    return String((m && m.token_param) || (known && known.token_param) || DEFAULT_TOKEN_PARAM);
  };

  function dominantTokenParam(id, models) {
    const seen = new Map();
    for (const m of models) {
      const tp = effectiveTokenParam(id, m);
      seen.set(tp, (seen.get(tp) || 0) + 1);
    }
    let best = '', bestN = 0;
    for (const [tp, n] of seen) {
      if (n > bestN) { best = tp; bestN = n; }
    }
    return best;
  }

  function normalizeEntry(p) {
    const id = (p && p.id) || '';
    const raw = (Array.isArray(p && p.models) ? p.models : [])
      .filter(m => m && typeof m === 'object' && m.id);
    const shared = dominantTokenParam(id, raw);

    const out = { id };
    if (shared && shared !== DEFAULT_TOKEN_PARAM) out.token_param = shared;

    out.models = raw.map(m => {
      const known = knownModel(id, String(m.id));
      const entry = { id: String(m.id), label: String(m.label || (known && known.label) || m.id) };
      const tp = effectiveTokenParam(id, m);
      if (tp !== (out.token_param || DEFAULT_TOKEN_PARAM)) entry.token_param = tp;
      return entry;
    });

    return out;
  }

  const normalize = (c) => {
    const src = (c && typeof c === 'object') ? c : {};
    const raw = Array.isArray(src.providers) ? src.providers
      : (src.providers && Array.isArray(src.providers.list) ? src.providers.list : []);
    return raw.filter(p => p && VENDORS.some(v => v.id === p.id)).map(normalizeEntry);
  };

  const takenIds = (exceptIdx) => state.list.filter((_, i) => i !== exceptIdx).map(p => p.id);
  const freeVendors = (exceptIdx) => VENDORS.filter(v => !takenIds(exceptIdx).includes(v.id));

  const stage = () => { window.NMS.draft.set(DRAFT_KEY, state.list); window.NMS.staging.refresh(); };

  async function load() {
    try {
      const d = await window.NMS.utils.loadSettings();
      if (!d) return;
      deployed = normalize((d.scopes || {})[SCOPE] || {});
    } catch (_) { deployed = []; }
    const staged = window.NMS.draft.get(DRAFT_KEY, null);
    state.list = staged ? staged.map(normalizeEntry) : clone(deployed);
    window.NMS.staging.refresh();
  }

  async function loadCreds() {
    try {
      const r = await fetch('/api/ai/credentials', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      creds = d.providers || {};
      sealingAvailable = d.sealing_available !== false;
    } catch (_) { creds = null; }
  }

  async function loadCatalog() {
    try {
      const r = await fetch('/api/ai/models', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      catalog = (d && typeof d === 'object' && !d.error) ? d : {};
    } catch (_) { catalog = {}; }
  }

  const commitPayload = () => [{ scope: SCOPE, domain: 'providers', values: { list: state.list } }];

  window.NMS.staging.register({
    key: DRAFT_KEY,
    dirty: () => JSON.stringify(state.list) !== JSON.stringify(deployed) || pending.any(),
    payload: commitPayload,
    before: () => ({ ai_providers: deployed, api_keys: keyStateView(false) }),
    after: () => ({ ai_providers: state.list, api_keys: keyStateView(true) }),
    onPublished() {
      deployed = clone(state.list);
      window.NMS.draft.clear(DRAFT_KEY);
      applyPendingKeys();
    },
    revert() {
      state.list = clone(deployed);
      window.NMS.draft.clear(DRAFT_KEY);
      pending.clear();
    },
    problems() {
      const out = [];
      state.list.forEach(p => {
        const v = vendorOf(p.id);
        if (!p.models.length)
          out.push(`AI Provider "${v.label}" has no models — it cannot serve a turn.`);
        if (creds && !keyEffective(p.id))
          out.push(`AI Provider "${v.label}" has no API key — its turns will fail.`);
      });
      return out;
    },
  });

  const keyStateView = (staged) => {
    const out = {};
    VENDORS.forEach(v => {
      const sealed = keySealed(v.id);
      if (!staged || !pending.has(v.id)) { out[v.label] = sealed ? 'sealed' : 'not set'; return; }
      const value = pending.get(v.id);
      out[v.label] = value === null ? 'not set' : (sealed ? 'sealed (replaced)' : 'sealed');
    });
    return out;
  };

  async function applyPendingKeys() {
    const staged = pending.all();
    const ids = Object.keys(staged);
    if (!ids.length) return;

    const failed = [];
    for (const id of ids) {
      const value = staged[id];
      const body = value === null ? { id, clear: true } : { id, api_key: value };
      try {
        const r = await fetch('/api/ai/credential', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || ('HTTP ' + r.status));
        }
      } catch (e) {
        failed.push(`${vendorOf(id).label}: ${e.message || e}`);
      }
    }

    pending.clear();
    await loadCreds();
    keyBanner = failed.length
      ? { bad: true, text: `Could not store ${failed.length} key: ${failed.join('; ')}` }
      : null;
    window.NMS.staging.refresh();
    render();
  }

  const keyCell = (p) => {
    const dot = (cls, label) => `<span class="ai-key ${cls}"><i></i>${esc(label)}</span>`;

    if (pending.has(p.id)) {
      return pending.get(p.id) === null
        ? dot('is-drop', 'Removing on publish')
        : dot('is-staged', 'Staged for publish');
    }
    if (creds === null) return dot('is-unknown', 'Unknown');
    if (!keySealed(p.id)) return dot('is-none', 'Not set');

    const at = (creds[p.id] || {}).updated_at;
    return `<span title="${esc(at ? 'Sealed ' + window.NMS.utils.fmtTs(at) : 'Sealed')}">${
      dot('is-set', 'Sealed')}</span>`;
  };

  const MODELS_INLINE_LIMIT = 2;

  const modelRowHtml = (m, withId) => `<div class="mdl-row">`
    + `<span class="mdl-name">${esc(m.label || m.id)}</span>`
    + (withId ? `<span class="mdl-id mono-val">${esc(m.id)}</span>` : '') + `</div>`;

  function modelsCell(p) {
    if (!p.models.length) return '<span class="muted">none</span>';
    const shown = p.models.slice(0, MODELS_INLINE_LIMIT);
    const extra = p.models.length - shown.length;
    return `<div class="mdl">
        <div class="mdl-count"><b>${p.models.length}</b> model${p.models.length === 1 ? '' : 's'}</div>
        ${shown.map(m => modelRowHtml(m, false)).join('')}
        ${extra > 0 ? `<div class="mdl-more">+${extra} more</div>` : ''}
      </div>`;
  }

  let popHideTimer = null;
  const cancelPopHide = () => { clearTimeout(popHideTimer); popHideTimer = null; };
  const schedulePopHide = () => { cancelPopHide(); popHideTimer = setTimeout(hideModelPop, 140); };

  function modelPopEl() {
    let el = document.getElementById('aiModelPop');
    if (!el) {
      el = document.createElement('div');
      el.id = 'aiModelPop';
      el.className = 'ep-pop';
      el.addEventListener('mouseenter', cancelPopHide);
      el.addEventListener('mouseleave', schedulePopHide);
      document.body.appendChild(el);
    }
    return el;
  }

  function showModelPop(cell) {
    const p = state.list[+cell.dataset.models];
    if (!p || p.models.length <= MODELS_INLINE_LIMIT) return;

    const pop = modelPopEl();
    pop.innerHTML = `<div class="mdl-count"><b>${p.models.length}</b> models</div>`
      + p.models.map(m => modelRowHtml(m, true)).join('');
    pop.classList.add('open');

    pop.style.maxHeight = 'none';

    const GAP = 6, EDGE = 8;
    const r = cell.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;

    let left = r.left;
    if (left + pw > window.innerWidth - EDGE) left = window.innerWidth - EDGE - pw;

    const below = window.innerHeight - r.bottom - GAP - EDGE;
    const above = r.top - GAP - EDGE;
    let top;
    if (ph <= below) {
      top = r.bottom + GAP;
    } else if (ph <= above) {
      top = r.top - GAP - ph;
    } else if (below >= above) {
      pop.style.maxHeight = `${below}px`;
      top = r.bottom + GAP;
    } else {
      pop.style.maxHeight = `${above}px`;
      top = EDGE;
    }

    pop.style.left = `${Math.max(EDGE, left) + window.scrollX}px`;
    pop.style.top = `${top + window.scrollY}px`;
  }

  const hideModelPop = () => document.getElementById('aiModelPop')?.classList.remove('open');

  const table = window.NMS.table.create({
    id: 'cfg.aiProviders',
    tableClass: 'cfg-table-aiprov',
    searchPlaceholder: 'Search providers…',
    empty: `<div class="cfg-empty">No AI providers yet — click <b>Add Provider</b> to add one.
              A provider is a vendor you hold an account with, its API key, and the models that
              account may be asked for.</div>`,
    onRows: (tbody) => {
      tbody.querySelectorAll('[data-edit]').forEach(b =>
        b.addEventListener('click', () => openEditor(+b.dataset.edit)));
      tbody.querySelectorAll('[data-del]').forEach(b =>
        b.addEventListener('click', () => removeEntry(+b.dataset.del)));
      tbody.querySelectorAll('[data-models]').forEach(cell => {
        cell.addEventListener('mouseenter', () => { cancelPopHide(); showModelPop(cell); });
        cell.addEventListener('mouseleave', schedulePopHide);
      });
    },
    tools: () => '<button class="btn-primary btn-sm" id="aiAdd">+ Add Provider</button>',
    onTools: (el) => el.querySelector('#aiAdd').addEventListener('click', () => openEditor(null)),
    columns: [
      { key: 'provider', label: 'Provider', cls: 'col-name', width: 24, filter: 'enum',
        text: (p) => vendorOf(p.id).label,
        searchText: (p) => `${vendorOf(p.id).label} ${p.id} ${vendorOf(p.id).family}`,
        cell: (p) => `<div class="cell-name">${esc(vendorOf(p.id).label)}<span
            class="ai-fam">${esc(vendorOf(p.id).family)}</span></div>` },
      { key: 'key', label: 'API Key', cls: 'col-key', width: 22, filter: 'enum',
        text: (p) => {
          if (pending.has(p.id)) return pending.get(p.id) === null ? 'Removing' : 'Staged';
          if (creds === null) return 'Unknown';
          return keySealed(p.id) ? 'Sealed' : 'Not set';
        },
        cell: keyCell },
      { key: 'models', label: 'Models', cls: 'col-models', width: 46, filter: 'number',
        text: (p) => String(p.models.length),
        sortValue: (p) => p.models.length,
        searchText: (p) => p.models.map(m => `${m.id} ${m.label}`).join(' '),
        cell: (p, i) => `<div data-models="${i}">${modelsCell(p)}</div>` },
      { key: 'act', label: '', cls: 'col-act', fixed: 96, sort: false,
        cell: (p, i) => `
          <button class="icon-btn" data-edit="${i}" title="Edit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>
          </button>
          <button class="icon-btn danger" data-del="${i}" title="Delete">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>` },
    ],
  });

  const paintTable = () => {
    hideModelPop();
    const host = document.getElementById('aiTable');
    if (host) table.mount(host, state.list);
  };

  async function removeEntry(idx) {
    const p = state.list[idx];
    if (!p) return;
    const v = vendorOf(p.id);
    const sealed = keySealed(p.id);
    const ok = await window.NMS.confirm({
      title: 'Remove provider',
      message: `Remove ${v.label}?`,
      detail: sealed ? 'Its stored API key is deleted on Publish as well.'
                     : 'Nothing happens until you publish.',
    });
    if (!ok) return;

    state.list.splice(idx, 1);
    if (sealed) pending.set(p.id, null); else pending.drop(p.id);
    stage();
    paintTable();
  }

  const isPicked = (mid) => draft.models.some(m => m.id === mid);

  let modelQuery = '';

  const CHIP_LIMIT = 5;

  const matchesQuery = (m, q) =>
    !q || m.id.toLowerCase().indexOf(q) !== -1 || String(m.label || '').toLowerCase().indexOf(q) !== -1;

  function pickChips() {
    if (!draft.models.length) return '';

    const all = catalogOf(draft.id);
    if (all.length && draft.models.length === all.length) {
      return `<div class="ai-chips" id="aiPickChips">
          <span class="ai-chip-more">All ${all.length} selected.</span>
        </div>`;
    }

    const shown = draft.models.slice(0, CHIP_LIMIT);
    const rest = draft.models.length - shown.length;
    return `<div class="ai-chips" id="aiPickChips">
        ${shown.map(m => `<button type="button" class="ai-chip" data-unpick="${esc(m.id)}"
              title="Remove ${esc(m.id)}">${esc(m.label || m.id)}<span aria-hidden="true">&times;</span></button>`).join('')}
        ${rest > 0 ? `<span class="ai-chip-more">+${rest} more</span>` : ''}
      </div>`;
  }

  function modelPicker() {
    const all = catalogOf(draft.id);
    if (!all.length) {
      return `<p class="field-hint">No models have been fetched for
                ${esc(vendorOf(draft.id).label)} yet. Store its API key here, publish, then run
                Update on the <b>AI Model</b> card in System Management ▸ Operation.</p>`;
    }

    const q = modelQuery.trim().toLowerCase();

    return `<div class="ai-pick-tools">
        <span class="ai-pick-search-wrap">
          ${window.NMS.utils.icons.search}
          <input type="search" class="ai-pick-search" id="aiPickSearch" autocomplete="off"
                 placeholder="Search ${esc(String(all.length))} models…" value="${esc(modelQuery)}">
        </span>
        <button type="button" class="ai-pick-act" data-pickall>Select all</button>
        <button type="button" class="ai-pick-act ai-pick-act-clear" data-pickclear>Clear</button>
      </div>
      ${pickChips()}
      <div class="ai-pick" id="aiPickList">
        ${all.map(m => `
          <label class="ai-pick-row${isPicked(m.id) ? ' on' : ''}" data-row="${esc(m.id)}"
                 ${matchesQuery(m, q) ? '' : 'hidden'}>
            <span class="tgl"><input type="checkbox" data-pick="${esc(m.id)}" ${isPicked(m.id) ? 'checked' : ''}/>
              <span class="tgl-track"></span></span>
            <span class="ai-pick-name">${esc(m.label)}</span>
            <span class="ai-pick-id mono-val">${esc(m.id)}</span>
          </label>`).join('')}
      </div>
      <p class="ai-pick-empty" id="aiPickEmpty" ${all.some(m => matchesQuery(m, q)) ? 'hidden' : ''}>Nothing matches.</p>`;
  }

  function syncPick() {
    const body = document.getElementById('aiBody');
    if (!body || !draft) return;

    const all = catalogOf(draft.id);
    const q = modelQuery.trim().toLowerCase();
    let visible = 0;

    body.querySelectorAll('[data-row]').forEach((row) => {
      const m = all.find(x => x.id === row.dataset.row);
      if (!m) return;
      const on = isPicked(m.id);
      row.classList.toggle('on', on);
      const box = row.querySelector('[data-pick]');
      if (box) box.checked = on;

      const show = matchesQuery(m, q);
      row.hidden = !show;
      if (show) visible++;
    });

    const empty = document.getElementById('aiPickEmpty');
    if (empty) empty.hidden = visible > 0;

    const count = document.getElementById('aiPickCount');
    if (count) count.textContent = `${draft.models.length} of ${all.length} selected`;

    const chips = body.querySelector('#aiPickChips');
    const tools = body.querySelector('.ai-pick-tools');
    const html = pickChips();
    if (chips) chips.outerHTML = html || '<div class="ai-chips" id="aiPickChips" hidden></div>';
    else if (html && tools) tools.insertAdjacentHTML('afterend', html);
    wireChips();
  }

  function wireChips() {
    document.getElementById('aiPickChips')?.querySelectorAll('[data-unpick]').forEach(
      chip => chip.addEventListener('click', () => {
        draft.models = draft.models.filter(m => m.id !== chip.dataset.unpick);
        saveNote = '';
        syncPick();
      }));
  }

  function pickEntry(mid) {
    const known = knownModel(draft.id, mid);
    const entry = { id: mid, label: (known && known.label) || mid };
    if (known && known.token_param) entry.token_param = known.token_param;
    return entry;
  }

  function keyBlock(v) {
    if (!sealingAvailable) {
      return '<p class="field-hint bad">This appliance has no <code>/etc/pretzel/credentials.key</code>,'
           + ' so a key cannot be sealed.</p>';
    }

    const sealed = keySealed(v.id);
    const staged = pending.has(v.id) ? pending.get(v.id) : undefined;
    const mask = '••••••••••••••••';

    const placeholder = staged === null ? 'removed on publish'
      : staged !== undefined ? `${mask}  staged`
      : sealed ? mask
      : '';

    return `<div class="ai-key-row">
        <input type="password" data-k autocomplete="off" spellcheck="false" class="mono-val"
               placeholder="${esc(placeholder)}" value="${esc(keyDraft)}" aria-label="API key"/>
        ${(sealed || staged !== undefined) ? `<button class="btn-sm danger" id="aiKeyClear" type="button">${
          staged === null ? 'Keep' : 'Remove'}</button>` : ''}
      </div>`;
  }

  function editorForm() {
    const v = vendorOf(draft.id);
    const free = freeVendors(editIdx);
    const taken = takenIds(editIdx);
    const picker = editIdx == null
      ? `<select data-f="id">
           ${!free.length ? '<option value="" selected>Every vendor is already configured</option>' : ''}
           ${VENDORS.map(x => {
             const isTaken = taken.includes(x.id);
             return `<option value="${esc(x.id)}"${isTaken ? ' disabled' : ''}${x.id === draft.id ? ' selected' : ''}>`
                  + `${esc(x.label)} · ${esc(x.family)}${isTaken ? ' — already configured' : ''}</option>`;
           }).join('')}
         </select>`
      : `<div class="ep-fixed">${esc(v.label)}<span class="lbl-sub">${esc(v.family)}</span></div>`;

    return `
      <div class="field-row"><label class="req">Provider</label>${picker}</div>
      <div class="field-row"><label class="req">API key</label>${keyBlock(v)}</div>

      <div class="ed-sec">
        <div class="ed-sec-h">Models
          <span class="info-hint" id="aiPickCount">${draft.models.length} of ${catalogOf(draft.id).length} selected</span></div>
        ${modelPicker()}
      </div>`;
  }

  function paintEditor() {
    const body = document.getElementById('aiBody');
    if (!body || !draft) return;
    body.innerHTML = editorForm();
    window.NMS.utils.clearInvalid(body);
    const note = document.getElementById('aiSaveNote');
    if (note) note.textContent = saveNote;
    window.NMS.utils.enhanceSelects(body);
    wireEditor();
  }

  function openEditor(idx) {
    editIdx = idx;
    if (idx == null) {
      const free = freeVendors(null);
      draft = { id: free.length ? free[0].id : '', models: [] };
    } else {
      draft = clone(state.list[idx]);
    }
    keyDraft = ''; saveNote = '';
    modelQuery = '';

    document.getElementById('aiTitle').textContent = idx == null ? 'Add Provider' : 'Edit Provider';
    document.getElementById('aiFoot').innerHTML = `
      <span class="ed-foot-note" id="aiSaveNote"></span>
      <button class="btn-sm" id="aiCancel" type="button">Cancel</button>
      <button class="btn-primary btn-sm" id="aiSave" type="button">Save</button>`;
    paintEditor();

    document.getElementById('aiCancel').onclick = closeEditor;
    document.getElementById('aiSave').onclick = saveEditor;

    document.getElementById('aiOverlay').classList.add('open');
    document.getElementById('aiPanel').classList.add('open');
  }

  const closeEditor = () => {
    editIdx = null; draft = null; keyDraft = ''; saveNote = '';
    document.getElementById('aiOverlay').classList.remove('open');
    document.getElementById('aiPanel').classList.remove('open');
  };

  function saveEditor() {
    const mark = (note, field) => {
      saveNote = note;
      paintEditor();
      window.NMS.utils.markInvalid(document.getElementById('aiBody'), field);
    };

    if (!draft.id)
      return mark('Every vendor is already configured — edit one of them instead.', '[data-f="id"]');

    if (!draft.models.length)
      return mark('Select at least one model.', '.mdl-pick, [data-model]');
    if (editIdx == null && !keyDraft && !keySealed(draft.id))
      return mark('Enter the API key.', '[data-k]');

    if (keyDraft) pending.set(draft.id, keyDraft);

    const entry = normalizeEntry(draft);
    if (editIdx == null) state.list.push(entry);
    else state.list[editIdx] = entry;

    stage();
    closeEditor();
    paintTable();
  }

  function wireEditor() {
    const body = document.getElementById('aiBody');

    body.querySelector('select[data-f="id"]')?.addEventListener('change', (e) => {
      draft.id = e.target.value;
      draft.models = [];
      keyDraft = '';
      saveNote = '';
      modelQuery = '';
      paintEditor();
    });

    body.querySelectorAll('[data-pick]').forEach(box => box.addEventListener('change', () => {
      const mid = box.dataset.pick;
      if (box.checked) {
        if (!draft.models.some(m => m.id === mid)) draft.models.push(pickEntry(mid));
      } else {
        draft.models = draft.models.filter(m => m.id !== mid);
      }
      saveNote = '';
      syncPick();
    }));

    body.querySelector('#aiPickSearch')?.addEventListener('input', (e) => {
      modelQuery = e.target.value;
      syncPick();
    });

    body.querySelector('[data-pickall]')?.addEventListener('click', () => {
      const q = modelQuery.trim().toLowerCase();
      catalogOf(draft.id).forEach((m) => {
        if (!matchesQuery(m, q)) return;
        if (!draft.models.some(x => x.id === m.id)) draft.models.push(pickEntry(m.id));
      });
      saveNote = '';
      syncPick();
    });

    body.querySelector('[data-pickclear]')?.addEventListener('click', () => {
      draft.models = [];
      saveNote = '';
      syncPick();
    });

    wireChips();

    const keyInput = body.querySelector('[data-k]');
    keyInput?.addEventListener('input', () => { keyDraft = keyInput.value; });

    document.getElementById('aiKeyClear')?.addEventListener('click', () => {
      if (pending.get(draft.id) === null) pending.drop(draft.id);
      else { pending.set(draft.id, null); keyDraft = ''; }
      paintEditor();
      paintTable();
    });
  }

  function render() {
    const el = document.getElementById('contentBody');
    if (!el || activeTab() !== TAB) return;

    el.innerHTML = `
      <div class="cfg-page">
        ${keyBanner ? `<div class="ai-banner${keyBanner.bad ? ' bad' : ''}">${esc(keyBanner.text)}</div>` : ''}

        <div id="aiTable"></div>

      </div>

      <div class="slideover-overlay" id="aiOverlay"></div>
      <aside class="slideover" id="aiPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="aiTitle">Provider</span>
          <button class="slideover-close" id="aiClose" type="button">&times;</button>
        </div>
        <div class="slideover-body" id="aiBody"></div>
        <div class="slideover-foot" id="aiFoot"></div>
      </aside>`;

    paintTable();

    document.getElementById('aiClose').onclick = closeEditor;
    document.getElementById('aiOverlay').onclick = closeEditor;
  }

  const refresh = async () => { await Promise.all([load(), loadCreds(), loadCatalog()]); render(); };

  function activate() {
    render();
    if (creds === null) loadCreds().then(paintTable);
    loadCatalog().then(() => { paintTable(); if (draft) paintEditor(); });
    window.NMS.onRefresh(refresh);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await Promise.all([loadCatalog(), load()]);
    if (activeTab() === TAB) activate();
    document.dispatchEvent(new Event('nms:ai-provider-ready'));
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === TAB) activate();
  });
})();
