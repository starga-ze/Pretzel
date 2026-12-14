(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const TAB = 'ai-route';
  const DRAFT_KEY = 'ai-route';
  const SECRET_KEY = 'ai-route-key';
  const SCOPE = 'pretzel-ai';
  const DOMAIN = 'route';

  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const { esc } = window.NMS.utils;

  const SERVICES = [
    { id: 'chat',  label: 'Chat',  note: 'One model call per turn. No tools.',
      points: ['prompt', 'response'] },
    { id: 'agent', label: 'Agent', note: 'Loops through tool calls.',
      points: ['prompt', 'response', 'tool_call', 'tool_result'],
      unsupported: 'Not served yet — pretzel-ai has no agent engine. The row is stored and applied '
                 + 'when it does.' },
  ];

  const CREDENTIALS = {
    airs:    { id: 'airs',    label: 'AIRS API key',    short: 'AIRS' },
    portkey: { id: 'portkey', label: 'Gateway API key', short: 'Gateway' },
  };
  const credLabel = (id) => (CREDENTIALS[id] || {}).label || id;
  const credShort = (id) => (CREDENTIALS[id] || {}).short || id;

  const TRANSPORTS = [
    { id: 'direct', label: 'Direct', short: 'Direct', key: null, endpoint: null },
    { id: 'ai_gateway', label: 'AI Gateway', short: 'Gateway',
      key: 'portkey', endpoint: 'https://aigw.portkey.ai:443/v1/chat/completions' },
  ];

  const GUARDRAILS = [
    { id: 'none', label: 'None', short: 'None',
      note: 'Nothing inspects. Every checkpoint reports not inspected.',
      points: [], key: null, endpoint: null },
    { id: 'api_application', label: 'API Application', short: 'AIRS',
      note: 'This appliance calls the Prisma AIRS scan API and holds the enforcement point.',
      points: ['prompt', 'response', 'tool_call', 'tool_result'],
      key: 'airs',
      endpoint: 'https://service.api.aisecurity.paloaltonetworks.com' },
  ];

  const POINTS = [
    { id: 'prompt',      label: 'Prompt',      when: 'Before the model is called' },
    { id: 'response',    label: 'Response',    when: 'After it answers, before anyone sees it' },
    { id: 'tool_call',   label: 'Tool input',  when: 'After the model asks for a tool, before it runs',
      warn: 'A tool that ran cannot be un-run — this is the one skip nothing downstream can undo.' },
    { id: 'tool_result', label: 'Tool output', when: 'After the tool ran, before its output re-enters the turn',
      warn: 'Where an indirect injection arrives.' },
  ];

  const serviceOf  = (id) => SERVICES.find(s => s.id === id) || SERVICES[0];
  const transportOf = (id) => TRANSPORTS.find(t => t.id === id) || TRANSPORTS[0];
  const guardOf    = (id) => GUARDRAILS.find(g => g.id === id) || GUARDRAILS[0];

  const keysFor = (e) => [transportOf(e.transport).key, guardOf(e.guardrail).key].filter(Boolean);

  const availablePoints = (svcId, guardId) =>
    serviceOf(svcId).points.filter(p => guardOf(guardId).points.includes(p));

  let deployed = [];
  let state = { list: [] };
  let creds = null;
  let sealingAvailable = true;
  let editIdx = null;
  let draft = null;
  let keyDraft = {};
  let saveNote = '';
  let banner = null;

  const clone = (o) => JSON.parse(JSON.stringify(o));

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

  const keySealed = (id) => !!(id && creds && creds[id] && creds[id].stored);
  const keyEffective = (id) => (pending.has(id) ? pending.get(id) !== null : keySealed(id));

  function normalizeEntry(e) {
    const src = (e && typeof e === 'object') ? e : {};
    const service = SERVICES.some(s => s.id === src.service) ? src.service : SERVICES[0].id;

    const transport = TRANSPORTS.some(t => t.id === src.transport) ? src.transport : 'direct';
    const guardrail = GUARDRAILS.some(g => g.id === src.guardrail) ? src.guardrail : 'none';
    const cp = (src.checkpoints && typeof src.checkpoints === 'object') ? src.checkpoints : {};
    const airs = (src.airs && typeof src.airs === 'object') ? src.airs : {};
    const gw = (src.gateway && typeof src.gateway === 'object') ? src.gateway : {};
    const shape = (src.shape && typeof src.shape === 'object') ? src.shape : {};
    const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

    const out = { service, transport, guardrail, checkpoints: {} };
    availablePoints(service, guardrail).forEach(id => {
      out.checkpoints[id] = cp[id] === undefined ? true : !!cp[id];
    });
    out.airs = {
      profile_name: String(airs.profile_name || ''),
      timeout_sec: num(airs.timeout_sec, 30),
      fail_open: !!airs.fail_open,
    };
    out.gateway = { timeout_sec: num(gw.timeout_sec, 45) };
    out.shape = {
      system_prompt: String(shape.system_prompt || ''),
      max_tokens: num(shape.max_tokens, 4096),
    };
    return out;
  }

  const normalize = (scope) => {
    const src = (scope && typeof scope === 'object') ? scope : {};
    const raw = Array.isArray(src.list) ? src.list : [];
    return raw.filter(e => e && SERVICES.some(s => s.id === e.service)).map(normalizeEntry);
  };

  const takenIds = (exceptIdx) => state.list.filter((_, i) => i !== exceptIdx).map(e => e.service);
  const freeServices = (exceptIdx) => SERVICES.filter(s => !takenIds(exceptIdx).includes(s.id));

  const usedKeyIds = () =>
    [...new Set(state.list.flatMap(keysFor))];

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
      const r = await fetch('/api/ai/credentials', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      creds = d.providers || {};
      sealingAvailable = d.sealing_available !== false;
    } catch (_) { creds = null; }
  }

  const commitPayload = () => [{ scope: SCOPE, domain: DOMAIN, values: { list: state.list } }];

  const keyStateView = (staged) => {
    const out = {};
    Object.keys(CREDENTIALS).forEach(id => {
      const label = credLabel(id);
      const sealed = keySealed(id);
      if (!staged || !pending.has(id)) { out[label] = sealed ? 'sealed' : 'not set'; return; }
      const value = pending.get(id);
      out[label] = value === null ? 'not set' : (sealed ? 'sealed (replaced)' : 'sealed');
    });
    return out;
  };

  window.NMS.staging.register({
    key: DRAFT_KEY,
    dirty: () => JSON.stringify(state.list) !== JSON.stringify(deployed) || pending.any(),
    payload: commitPayload,
    before: () => ({ ai_route: deployed, api_keys: keyStateView(false) }),
    after: () => ({ ai_route: state.list, api_keys: keyStateView(true) }),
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
      state.list.forEach(e => {
        const g = guardOf(e.guardrail);
        const s = serviceOf(e.service);
        if (g.id === 'api_application' && !e.airs.profile_name.trim())
          out.push(`${s.label} has no AIRS profile name — pretzel-ai will refuse the deployment.`);
        if (creds) keysFor(e).forEach(id => {
          if (keyEffective(id)) return;
          const why = transportOf(e.transport).key === id
            ? transportOf(e.transport).label : g.label;
          out.push(`${s.label} uses ${why} but no ${credLabel(id)} is stored — pretzel-ai will `
                 + 'refuse the deployment.');
        });
      });
      return out;
    },
  });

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
      } catch (e) { failed.push(`${id}: ${e.message || e}`); }
    }

    pending.clear();
    keyDraft = {};
    await loadCreds();
    banner = failed.length
      ? { bad: true, text: `Could not store ${failed.length} key: ${failed.join('; ')}` }
      : null;
    window.NMS.staging.refresh();
    render();
  }

  function checkpointsCell(e) {
    const g = guardOf(e.guardrail);
    if (!g.points.length) return '<span class="muted">none</span>';
    const avail = availablePoints(e.service, e.guardrail);
    const on = avail.filter(p => e.checkpoints[p]);
    return `<div class="gr-pills">${POINTS.map(p => {
      const cls = !avail.includes(p.id) ? 'is-na' : (e.checkpoints[p.id] ? 'is-on' : 'is-off');
      const why = !avail.includes(p.id) ? 'Not available in this combination'
                : (e.checkpoints[p.id] ? 'Inspected' : 'Not inspected');
      return `<span class="gr-pill ${cls}" title="${esc(p.label)} — ${esc(why)}">${esc(p.label)}</span>`;
    }).join('')}<span class="gr-pill-n">${on.length}/${avail.length}</span></div>`;
  }

  function keyCell(e) {
    const ids = keysFor(e);
    const dot = (cls, label) => `<span class="ai-key ${cls}"><i></i>${esc(label)}</span>`;
    if (!ids.length) return '<span class="muted">not needed</span>';

    return ids.map(id => {
      const prefix = ids.length > 1 ? `<span class="gr-keyname">${esc(credShort(id))}</span>` : '';
      let state;
      if (pending.has(id)) {
        state = pending.get(id) === null
          ? dot('is-drop', 'Removing on publish')
          : dot('is-staged', 'Staged for publish');
      } else if (creds === null) {
        state = dot('is-unknown', 'Unknown');
      } else if (!keySealed(id)) {
        state = dot('is-none', 'Not set');
      } else {
        const at = (creds[id] || {}).updated_at;
        state = `<span title="${esc(at ? 'Sealed ' + window.NMS.utils.fmtTs(at) : 'Sealed')}">${
          dot('is-set', 'Sealed')}</span>`;
      }
      return `<div class="gr-keyline">${prefix}${state}</div>`;
    }).join('');
  }

  const table = window.NMS.table.create({
    id: 'cfg.aiRoute',
    tableClass: 'cfg-table-airoute',
    searchPlaceholder: 'Search routes…',
    empty: `<div class="cfg-empty">No service is configured — click <b>Add Route</b> to add one.
              A row says which engine it configures, how its turns reach a model, and who
              inspects them.
              Configure <b>AI Provider</b> first: a service with no models cannot serve a turn.</div>`,
    onRows: (tbody) => {
      tbody.querySelectorAll('[data-edit]').forEach(b =>
        b.addEventListener('click', () => openEditor(+b.dataset.edit)));
      tbody.querySelectorAll('[data-del]').forEach(b =>
        b.addEventListener('click', () => removeEntry(+b.dataset.del)));
    },
    tools: () => '<button class="btn-primary btn-sm" id="grAdd">+ Add Route</button>',
    onTools: (el) => el.querySelector('#grAdd').addEventListener('click', () => openEditor(null)),
    columns: [
      { key: 'service', label: 'Service', cls: 'col-name', width: 18, filter: 'enum',
        text: (e) => serviceOf(e.service).label,
        searchText: (e) => `${serviceOf(e.service).label} ${e.service}`,
        cell: (e) => {
          const s = serviceOf(e.service);
          return `<div class="cell-name">${esc(s.label)}${s.unsupported
            ? '<span class="gr-tag" title="' + esc(s.unsupported) + '">not served yet</span>' : ''}
            <span class="ai-fam">${esc(s.note)}</span></div>`;
        } },
      { key: 'transport', label: 'Transport', cls: 'col-transport', width: 13, filter: 'enum',
        text: (e) => transportOf(e.transport).label,
        searchText: (e) => `${transportOf(e.transport).label} ${e.transport}`,
        cell: (e) => `<div class="cell-name">${esc(transportOf(e.transport).label)}</div>` },
      { key: 'guardrail', label: 'Inspection', cls: 'col-guard', width: 16, filter: 'enum',
        text: (e) => guardOf(e.guardrail).label,
        searchText: (e) => `${guardOf(e.guardrail).label} ${e.guardrail}`,
        cell: (e) => `<div class="cell-name">${esc(guardOf(e.guardrail).label)}</div>` },
      { key: 'points', label: 'Checkpoints', cls: 'col-points', width: 33, min: 170, sort: false,
        searchText: (e) => POINTS.filter(p => e.checkpoints[p.id]).map(p => p.label).join(' '),
        cell: checkpointsCell },
      { key: 'key', label: 'API Key', cls: 'col-key', width: 18, filter: 'enum',
        text: (e) => {
          const ids = keysFor(e);
          if (!ids.length) return 'Not needed';
          const rank = (id) => {
            if (pending.has(id)) return pending.get(id) === null ? 'Removing' : 'Staged';
            if (creds === null) return 'Unknown';
            return keySealed(id) ? 'Sealed' : 'Not set';
          };
          const states = ids.map(rank);
          for (const worst of ['Not set', 'Removing', 'Unknown', 'Staged'])
            if (states.includes(worst)) return worst;
          return 'Sealed';
        },
        cell: keyCell },
      { key: 'act', label: '', cls: 'col-act', fixed: 96, sort: false,
        cell: (e, i) => `
          <button class="icon-btn" data-edit="${i}" title="Edit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>
          </button>
          <button class="icon-btn danger" data-del="${i}" title="Delete">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>` },
    ],
  });

  const paintTable = () => {
    const host = document.getElementById('grTable');
    if (host) table.mount(host, state.list);
  };

  async function removeEntry(idx) {
    const e = state.list[idx];
    if (!e) return;
    const ok = await window.NMS.confirm({
      title: 'Remove route',
      message: `Remove the ${serviceOf(e.service).label} route?`,
      detail: "Its turns fall back to pretzel-ai's defaults, which inspect everything.",
    });
    if (!ok) return;
    state.list.splice(idx, 1);
    stage();
    paintTable();
  }

  function duplicateScanNotice() {
    if (draft.transport !== 'ai_gateway' || draft.guardrail !== 'api_application') return '';
    return `<div class="gr-notice">
        <b>Turns may be scanned twice.</b>
        If the AI Gateway also runs a guardrail plugin, the prompt and the response are inspected
        once there and again here.
        Tool checkpoints are not scanned twice by the gateway — it never sees a tool call — but a
        tool result re-enters the next request as part of the prompt, so the gateway scans it then.
        Check the gateway\u2019s own configuration, or set Inspection to None to leave it to the
        gateway.
      </div>`;
  }

  function editorForm() {
    const t = transportOf(draft.transport);
    const g = guardOf(draft.guardrail);
    const s = serviceOf(draft.service);
    const taken = takenIds(editIdx);
    const free = freeServices(editIdx);

    const picker = editIdx == null
      ? `<select data-f="service">
           ${!free.length ? '<option value="" selected>Both services are already configured</option>' : ''}
           ${SERVICES.map(x => {
             const isTaken = taken.includes(x.id);
             return `<option value="${esc(x.id)}"${isTaken ? ' disabled' : ''}${
               x.id === draft.service ? ' selected' : ''}>${esc(x.label)}${
               isTaken ? ' — already configured' : ''}</option>`;
           }).join('')}
         </select>`
      : `<div class="ep-fixed">${esc(s.label)}<span class="lbl-sub">${esc(s.note)}</span></div>`;

    return `
      <div class="field-row"><label class="req">Service</label>${picker}</div>
      ${s.unsupported ? `<div class="gr-notice">${esc(s.unsupported)}</div>` : ''}

      <div class="ed-sec">
        <div class="ed-sec-h">Transport</div>
        <div class="gr-kinds is-row">
          ${TRANSPORTS.map(k => `
            <label class="gr-kind${draft.transport === k.id ? ' on' : ''}">
              <input type="radio" name="grTransport" value="${esc(k.id)}"${
                draft.transport === k.id ? ' checked' : ''}>
              <span class="gr-kind-t">${esc(k.label)}</span>
            </label>`).join('')}
        </div>
        ${t.endpoint ? `
        <div class="field-row"><label>Endpoint</label>
          <input type="text" value="${esc(t.endpoint)}" readonly></div>
        <div class="field-row has-unit"><label>Timeout</label>
          <input type="number" data-f="gateway.timeout_sec" min="1" step="1"
                 value="${esc(String(draft.gateway.timeout_sec))}"><span class="gr-unit">seconds</span></div>
        <div class="field-row"><label>${esc(credLabel(t.key))}</label>${keyBlock(t.key)}</div>` : ''}
      </div>

      <div class="ed-sec">
        <div class="ed-sec-h">Inspection</div>
        <div class="gr-kinds">
          ${GUARDRAILS.map(k => `
            <label class="gr-kind${draft.guardrail === k.id ? ' on' : ''}">
              <input type="radio" name="grGuard" value="${esc(k.id)}"${
                draft.guardrail === k.id ? ' checked' : ''}>
              <span class="gr-kind-t">${esc(k.label)}</span>
              <span class="gr-kind-n">${esc(k.note)}</span>
            </label>`).join('')}
        </div>
        ${duplicateScanNotice()}
      </div>

      ${g.id === 'api_application' ? `
      <div class="ed-sec">
        <div class="ed-sec-h">Prisma AIRS</div>
        <div class="field-row"><label>Endpoint</label>
          <input type="text" value="${esc(g.endpoint)}" readonly></div>
        <div class="field-row"><label class="req">Profile name</label>
          <input type="text" data-f="airs.profile_name" spellcheck="false"
                 value="${esc(draft.airs.profile_name)}"></div>
        <div class="field-row has-unit"><label>Timeout</label>
          <input type="number" data-f="airs.timeout_sec" min="1" step="1"
                 value="${esc(String(draft.airs.timeout_sec))}"><span class="gr-unit">seconds</span></div>
        <label class="gr-check">
          <input type="checkbox" data-f="airs.fail_open"${draft.airs.fail_open ? ' checked' : ''}>
          <span><b>Fail open</b>
            <em>A scan that cannot be reached lets the turn through. Off is the safe reading: a
            guardrail that cannot rule stops the turn.</em></span>
        </label>
        <div class="field-row"><label>${esc(credLabel(g.key))}</label>${keyBlock(g.key)}</div>
      </div>` : ''}

      ${g.points.length ? `
      <div class="ed-sec">
        <div class="ed-sec-h">Checkpoints</div>
        <div class="gr-points">${POINTS.map(pointRow).join('')}</div>
      </div>` : ''}

      <div class="ed-sec">
        <div class="ed-sec-h">Turn shape</div>
        <div class="field-row"><label>System prompt</label>
          <textarea data-f="shape.system_prompt" rows="3">${esc(draft.shape.system_prompt)}</textarea></div>
        <div class="field-row"><label>Max tokens</label>
          <input type="number" data-f="shape.max_tokens" min="1" step="1"
                 value="${esc(String(draft.shape.max_tokens))}"></div>
      </div>`;
  }

  function pointRow(p) {
    const avail = availablePoints(draft.service, draft.guardrail).includes(p.id);
    const on = avail && !!draft.checkpoints[p.id];
    const why = !avail
      ? `${serviceOf(draft.service).label} has no tools, so this point does not exist in a turn.`
      : '';
    return `<label class="gr-point${avail ? (on ? '' : ' is-off') : ' is-na'}">
        <input type="checkbox" data-point="${p.id}"${on ? ' checked' : ''}${avail ? '' : ' disabled'}>
        <span class="gr-point-b">
          <span class="gr-point-t">${esc(p.label)}</span>
          <span class="gr-point-w">${esc(avail ? p.when : why)}</span>
          ${p.warn && avail && !on ? `<span class="gr-point-warn">${esc(p.warn)}</span>` : ''}
        </span>
        <span class="gr-point-s">${avail ? (on ? 'Inspected' : 'Not inspected') : 'n/a'}</span>
      </label>`;
  }

  function keyBlock(id) {
    if (!sealingAvailable) {
      return `<div class="gr-key-off">This appliance has no <code>credentials.key</code> — a key
        cannot be sealed here.</div>`;
    }
    if (pending.has(id)) {
      const removing = pending.get(id) === null;
      return `<div class="gr-key-staged">
          <span class="ai-key ${removing ? 'is-drop' : 'is-staged'}"><i></i>${
            removing ? 'Removing on publish' : 'Staged for publish'}</span>
          <button class="btn-sm" data-key-undo="${esc(id)}" type="button">Undo</button>
        </div>`;
    }
    const sealed = keySealed(id);
    const at = sealed ? (creds[id] || {}).updated_at : '';
    return `<div class="gr-key">
        <input type="password" data-key="${esc(id)}" autocomplete="off" spellcheck="false"
               placeholder="${sealed ? 'Sealed — type to replace' : ''}"
               value="${esc(keyDraft[id] || '')}">
        ${sealed ? `<button class="btn-sm danger" data-key-clear="${esc(id)}" type="button">Remove</button>` : ''}
      </div>
      ${sealed && at ? `<div class="gr-hint">Sealed ${esc(window.NMS.utils.fmtTs(at))}</div>` : ''}`;
  }

  function paintEditor() {
    const body = document.getElementById('grBody');
    if (!body || !draft) return;
    body.innerHTML = editorForm();
    window.NMS.utils.enhanceSelects(body);
    window.NMS.utils.clearInvalid(body);
    const note = document.getElementById('grSaveNote');
    if (note) note.textContent = saveNote;
    wireEditor();
  }

  function openEditor(idx) {
    editIdx = idx;
    if (idx == null) {
      const free = freeServices(null);
      draft = normalizeEntry({ service: free.length ? free[0].id : '' });
      if (!free.length) draft.service = '';
    } else {
      draft = clone(state.list[idx]);
    }
    keyDraft = {}; saveNote = '';

    document.getElementById('grTitle').textContent = idx == null ? 'Add Route' : 'Edit Route';
    document.getElementById('grFoot').innerHTML = `
      <span class="ed-foot-note" id="grSaveNote"></span>
      <button class="btn-sm" id="grCancel" type="button">Cancel</button>
      <button class="btn-primary btn-sm" id="grSave" type="button">Save</button>`;
    paintEditor();

    document.getElementById('grCancel').onclick = closeEditor;
    document.getElementById('grSave').onclick = saveEditor;

    document.getElementById('grOverlay').classList.add('open');
    document.getElementById('grPanel').classList.add('open');
  }

  const closeEditor = () => {
    editIdx = null; draft = null; keyDraft = {}; saveNote = '';
    document.getElementById('grOverlay').classList.remove('open');
    document.getElementById('grPanel').classList.remove('open');
  };

  function saveEditor() {
    const mark = (note, field) => {
      saveNote = note;
      paintEditor();
      window.NMS.utils.markInvalid(document.getElementById('grBody'), field);
    };

    if (!draft.service)
      return mark('Both services are already configured — edit one of them instead.', '[data-f="service"]');

    const g = guardOf(draft.guardrail);

    if (g.id === 'api_application' && !draft.airs.profile_name.trim())
      return mark('Enter the AIRS profile name.', '[data-f="airs.profile_name"]');

    const needed = keysFor(draft);
    for (const id of needed) {
      if (!(keyDraft[id] || '').trim() && !keyEffective(id))
        return mark(`Enter the ${credLabel(id)}.`, `[data-key="${id}"]`);
    }

    needed.forEach(id => {
      const typed = (keyDraft[id] || '').trim();
      if (typed) pending.set(id, typed);
    });

    const out = normalizeEntry(draft);
    if (editIdx == null) state.list.push(out);
    else state.list[editIdx] = out;

    stage();
    closeEditor();
    paintTable();
  }

  function wireEditor() {
    const body = document.getElementById('grBody');

    body.querySelector('select[data-f="service"]')?.addEventListener('change', (e) => {
      draft.service = e.target.value;
      saveNote = '';
      paintEditor();
    });

    body.querySelectorAll('input[name="grTransport"]').forEach(r => r.addEventListener('change', (e) => {
      draft.transport = e.target.value;
      saveNote = '';
      paintEditor();
    }));

    body.querySelectorAll('input[name="grGuard"]').forEach(r => r.addEventListener('change', (e) => {
      draft.guardrail = e.target.value;
      saveNote = '';
      paintEditor();
    }));

    const put = (path, value) => {
      const [head, tail] = path.split('.');
      if (tail) draft[head][tail] = value; else draft[head] = value;
    };
    body.querySelectorAll('[data-f]').forEach(inp => {
      if (inp.tagName === 'SELECT') return;
      if (inp.type === 'checkbox') {
        inp.addEventListener('change', () => { put(inp.dataset.f, inp.checked); paintEditor(); });
        return;
      }
      if (inp.readOnly) return;
      inp.addEventListener('input', () => {
        put(inp.dataset.f, inp.type === 'number' ? Number(inp.value) : inp.value);
      });
    });

    body.querySelectorAll('input[data-point]').forEach(inp => inp.addEventListener('change', () => {
      draft.checkpoints[inp.dataset.point] = inp.checked;
      paintEditor();
    }));

    body.querySelectorAll('input[data-key]').forEach(inp =>
      inp.addEventListener('input', () => { keyDraft[inp.dataset.key] = inp.value; }));

    body.querySelectorAll('[data-key-clear]').forEach(btn =>
      btn.addEventListener('click', () => {
        pending.set(btn.dataset.keyClear, null);
        delete keyDraft[btn.dataset.keyClear];
        paintEditor();
        paintTable();
      }));
    body.querySelectorAll('[data-key-undo]').forEach(btn =>
      btn.addEventListener('click', () => {
        pending.drop(btn.dataset.keyUndo);
        delete keyDraft[btn.dataset.keyUndo];
        paintEditor();
        paintTable();
      }));
  }

  function render() {
    const el = document.getElementById('contentBody');
    if (!el || activeTab() !== TAB) return;

    el.innerHTML = `
      <div class="cfg-page">
        ${banner ? `<div class="ai-banner${banner.bad ? ' bad' : ''}">${esc(banner.text)}</div>` : ''}

        <div id="grTable"></div>

      </div>

      <div class="slideover-overlay" id="grOverlay"></div>
      <aside class="slideover" id="grPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="grTitle">Route</span>
          <button class="slideover-close" id="grClose" type="button">&times;</button>
        </div>
        <div class="slideover-body" id="grBody"></div>
        <div class="slideover-foot" id="grFoot"></div>
      </aside>`;

    paintTable();

    document.getElementById('grClose').onclick = closeEditor;
    document.getElementById('grOverlay').onclick = closeEditor;
  }

  const refresh = async () => { await Promise.all([load(), loadCreds()]); render(); };

  function activate() {
    render();
    if (creds === null) loadCreds().then(paintTable);
    window.NMS.onRefresh(refresh);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await load();
    if (activeTab() === TAB) activate();
    document.dispatchEvent(new Event('nms:ai-route-ready'));
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === TAB) activate();
  });
})();
