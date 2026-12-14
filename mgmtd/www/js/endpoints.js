(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const DRAFT_KEY = 'api_endpoints';

  const { esc, newUuid } = window.NMS.utils;

  const DEVICE_TYPES = [
    { id: 'ngfw', label: 'NGFW', sub: 'PAN-OS firewall' },
    { id: 'sase', label: 'SASE', sub: 'Prisma Access tenant' },
  ];
  const normDeviceType = (t) => (t === 'sase' ? 'sase' : 'ngfw');

  const SUBTYPES = {
    rest: { device: 'ngfw', label: 'REST API', enabled: true },
    xml:  { device: 'ngfw', label: 'XML API',  enabled: true },

    ztna: {
      device: 'sase', label: 'ZTNA Connector', enabled: true,
      url: 'https://api.sase.paloaltonetworks.com/sse/connector/v2.0/api/connector-groups',
      headers: [{ name: 'x-panw-region', value: '' }],
      params: [],
    },
    scm: {
      device: 'sase', label: 'Strata Cloud Manager API', enabled: true,
      url: 'https://api.strata.paloaltonetworks.com/config/deployment/v1/service-connections',
      headers: [],
      params: [],
    },
    pab: {
      device: 'sase', label: 'Prisma Browser API', enabled: true,
      url: 'https://api.sase.paloaltonetworks.com/seb-api/v1/user-requests?limit=1000&sort=request.created_at&order=desc',
      headers: [],
      params: [],
    },
  };

  const subtypesFor = (deviceType) =>
    Object.entries(SUBTYPES).filter(([, s]) => s.device === deviceType);
  const subtypeSpec = (st) => SUBTYPES[st] || SUBTYPES.rest;
  const defaultSubtype = (deviceType) => (deviceType === 'sase' ? 'ztna' : 'rest');

  function normSubtype(e, deviceType) {
    const raw = e.subtype || (deviceType === 'sase' ? e.product : e.api_type);
    const spec = SUBTYPES[raw];
    if (spec && spec.device === deviceType && spec.enabled) return raw;
    if (deviceType === 'ngfw') return String(e.path || '').indexOf('/restapi/') === 0 ? 'rest' : 'xml';
    return defaultSubtype(deviceType);
  }

  const TYPE_DEFAULTS = {
    rest: { path: '/restapi/v10.2/Objects/Addresses', params: [] },
    xml:  { path: '/api',
            params: [{ name: 'type', value: 'op' },
                     { name: 'cmd', value: '<show><system><info></info></system></show>' }] },
  };

  const STATE_KEY = 'api_endpoint_state';
  const testState = {
    for: (oid) => (window.NMS.draft.get(STATE_KEY, {})[oid] || null),
    put(oid, result) {
      const s = window.NMS.draft.get(STATE_KEY, {});
      s[oid] = result;
      window.NMS.draft.set(STATE_KEY, s);
    },
  };

  let collected = {};

  const state = { endpoints: [] };
  let deployed = [];
  let editIdx = null;
  let draftOid = null;
  let draftDeviceType = 'ngfw';

  const normPairs = (list) => (Array.isArray(list) ? list : [])
    .map(p => ({ name: String((p && p.name) || ''), value: String((p && p.value) || '') }))
    .filter(p => p.name);

  function normalize(e) {
    const deviceType = normDeviceType(e.device_type);
    const base = {
      oid: (typeof e.oid === 'string' && e.oid) ? e.oid : newUuid(),
      name: e.name || '',
      description: e.description || '',
      device_type: deviceType,
      subtype: normSubtype(e, deviceType),
      path: e.path || '',
      params: normPairs(e.params),
    };

    return deviceType === 'sase'
      ? Object.assign(base, { host: e.host || '', headers: normPairs(e.headers) })
      : base;
  }

  const isSase = (e) => e && e.device_type === 'sase';

  function splitSaseUrl(raw) {
    let s = String(raw || '').trim().replace(/^https?:\/\//i, '');
    const q = s.indexOf('?');
    const query = q === -1 ? '' : s.slice(q + 1);
    if (q !== -1) s = s.slice(0, q);

    const slash = s.indexOf('/');
    const host = (slash === -1 ? s : s.slice(0, slash)).trim();
    const path = slash === -1 ? '' : s.slice(slash);

    const params = query.split('&').filter(Boolean).map(tok => {
      const eq = tok.indexOf('=');
      return eq === -1 ? { name: decodeURIComponent(tok), value: '' }
                       : { name: decodeURIComponent(tok.slice(0, eq)),
                           value: decodeURIComponent(tok.slice(eq + 1)) };
    }).filter(p => p.name);

    return { host, path, params };
  }

  const blankNgfw = (subtype) => normalize({ device_type: 'ngfw', subtype });

  const blankSase = (subtype) => normalize({
    device_type: 'sase', subtype,
    headers: ((subtypeSpec(subtype).headers) || []).map(h => ({ ...h })),
  });

  const blank = (deviceType, subtype) => {
    const st = subtype || defaultSubtype(deviceType);
    return deviceType === 'sase' ? blankSase(st) : blankNgfw(st);
  };

  function effectivePath(e) {
    let path = e.path || '';
    (e.params || []).forEach(p => {
      if (!p.name) return;
      path += (path.indexOf('?') === -1) ? '?' : '&';
      path += `${p.name}=${p.value}`;
    });
    return path;
  }

  const effectiveUrl = (e) => (isSase(e) ? 'https://' + (e.host || '') + effectivePath(e) : effectivePath(e));

  function rawXmlUrl(e) {
    const params = (e.params || []).filter(p => p.name);
    if (!params.length) return e.path || '';
    return (e.path || '') + '?' + params.map(p => `${p.name}=${p.value}`).join('&');
  }

  function parseXmlUrl(raw) {
    const s = String(raw || '').trim();
    const q = s.indexOf('?');
    const path = q === -1 ? s : s.slice(0, q);
    const query = q === -1 ? '' : s.slice(q + 1);
    const params = query.split('&').filter(Boolean).map(tok => {
      const eq = tok.indexOf('=');
      return eq === -1 ? { name: tok.trim(), value: '' }
                       : { name: tok.slice(0, eq).trim(), value: tok.slice(eq + 1) };
    }).filter(p => p.name);
    return { path, params };
  }

  const stage = () => { window.NMS.draft.set(DRAFT_KEY, state.endpoints); refreshPending(); };
  const refreshPending = () => window.NMS.staging.refresh();

  async function load() {
    let next = [];
    try {
      const d = await window.NMS.utils.loadSettings();
      if (!d) return;
      const api = ((d.scopes || {}).pretzel || {}).connector || {};
      next = (Array.isArray(api.endpoints) ? api.endpoints : []).map(normalize);
    } catch (_) { next = []; }

    try {
      const st = await window.NMS.utils.fetchJSON('/api/collection/endpoint-status');
      collected = {};
      (st && Array.isArray(st.rows) ? st.rows : []).forEach((r) => { collected[r.endpoint_oid] = r; });
    } catch (_) { collected = {}; }

    const staged = window.NMS.draft.get(DRAFT_KEY, null);
    deployed = next;
    state.endpoints = Array.isArray(staged) ? staged.map(normalize) : JSON.parse(JSON.stringify(deployed));
    refreshPending();
  }

  const commitPayload = () => [{ scope: 'pretzel', domain: 'connector', values: { endpoints: state.endpoints } }];

  window.NMS.staging.register({
    key: DRAFT_KEY,
    dirty: () => JSON.stringify(state.endpoints) !== JSON.stringify(deployed),
    payload: commitPayload,
    before: () => ({ endpoints: deployed }),
    after: () => ({ endpoints: state.endpoints }),
    onPublished() {
      deployed = JSON.parse(JSON.stringify(state.endpoints));
      window.NMS.draft.clear(DRAFT_KEY);
    },
    revert() {
      state.endpoints = JSON.parse(JSON.stringify(deployed));
      window.NMS.draft.clear(DRAFT_KEY);
    },
  });

  window.NMS.apiEndpoints = {
    list: () => state.endpoints.map(e => ({
      oid: e.oid, name: e.name, description: e.description || '', device_type: e.device_type,
      subtype: e.subtype, type_label: (SUBTYPES[e.subtype] || {}).label || '',
      path: effectivePath(e), url: effectiveUrl(e),
    })),
    byOid: (oid) => state.endpoints.find(e => e.oid === oid) || null,
    label: (oid) => {
      const e = state.endpoints.find(x => x.oid === oid);
      return e ? e.name : null;
    },
  };

  function statusCell(e) {
    const c = collected[e.oid];
    if (c) {
      const when = window.NMS.utils.fmtTs(c.at);
      const age = window.NMS.utils.relAge(c.at);
      return c.ok
        ? `<span class="st-ok" title="HTTP ${esc(String(c.http_status || 200))} — collected ${esc(when)}">OK</span>`
        : `<span class="st-fail" title="HTTP ${esc(String(c.http_status || '—'))} — collected ${esc(when)}">failed</span>`
        ;
    }

    const t = testState.for(e.oid);
    if (!t) return `<span class="st-never">never collected</span>`;
    const when = window.NMS.utils.fmtTs(t.at);
    const via = t.via ? ` via ${t.via}` : '';
    return t.ok
      ? `<span class="st-ok" title="HTTP ${esc(t.status || 200)}${esc(via)} — ${esc(when)}">OK</span>`
      : `<span class="st-fail" title="${esc(t.detail || '')}${esc(via)} — ${esc(when)}">failed</span>`;
  }

  const statusOf = (e) => collected[e.oid] || testState.for(e.oid);
  const statusText = (e) => {
    const t = statusOf(e);
    return !t ? 'never collected' : (t.ok ? 'OK' : 'failed');
  };
  const statusRank = (e) => {
    const t = statusOf(e);
    return !t ? 0 : (t.ok ? 2 : 1);
  };

  const table = window.NMS.table.create({
    id: 'cfg.endpoints',
    tableClass: 'cfg-table-endpoint',
    searchPlaceholder: 'Search endpoints…',
    empty: `<div class="cfg-empty">No API endpoints yet — click <b>Add Endpoint</b> to define one.</div>`,
    onRows: wireRows,
    group: { text: (e) => DEVICE_TYPES.find(d => d.id === e.device_type).label },
    tools: () => '<button class="btn-primary btn-sm" id="epAdd">+ Add Endpoint</button>',
    onTools: (el) => el.querySelector('#epAdd').addEventListener('click', () => openAddPicker()),
    columns: [
      { key: 'name', label: 'Name', cls: 'col-name', width: 18, filter: 'text',
        text: (e) => e.name,
        cell: (e) => `<div class="cell-name">${esc(e.name) || '<span class="muted">unnamed</span>'}</div>` },
      { key: 'subtype', label: 'SubType', cls: 'col-type', width: 11, min: 90, filter: 'enum',
        text: (e) => subtypeSpec(e.subtype).label },
      { key: 'endpoint', label: 'Endpoint', cls: 'col-ep', width: 34, min: 160, filter: 'text',
        text: effectiveUrl,
        cell: (e) => `<span class="ep-path" title="${esc(effectiveUrl(e))}">${esc(effectiveUrl(e))}</span>` },
      { key: 'description', label: 'Description', cls: 'col-desc', width: 18, filter: 'text',
        text: (e) => e.description },
      { key: 'status', label: 'Status', cls: 'col-status', width: 6, min: 108, filter: 'enum',
        text: statusText, sortValue: statusRank, cell: statusCell },
      { key: 'act', label: '', cls: 'col-act', fixed: 214, sort: false,
        cell: (e, i) => `
          <button class="btn-sm" data-test="${i}">Endpoint Test</button>
          <button class="icon-btn" data-edit="${i}" title="Edit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>
          </button>
          <button class="icon-btn danger" data-del="${i}" title="Delete">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>` },
    ],
  });

  function render() {
    const el = document.getElementById('contentBody');
    if (!el || activeTab() !== 'api-endpoint') return;

    el.innerHTML = `
      <div class="cfg-page">
        <div id="epTable"></div>

      </div>

      <div class="slideover-overlay" id="epOverlay"></div>
      <aside class="slideover" id="epPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="epTitle">Add Endpoint</span>
          <button class="slideover-close" id="epClose">&times;</button>
        </div>
        <div class="slideover-body" id="epBody"></div>
        <div class="slideover-foot" id="epFoot"></div>
      </aside>`;

    wire();
  }

  function paramRow(p) {
    return `<div class="param-row">
        <input data-p="name" value="${esc(p.name)}" placeholder="name"/>
        <input data-p="value" value="${esc(p.value)}" placeholder="value"/>
        <button class="icon-btn danger" data-prm-del type="button" title="Remove">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>`;
  }

  function editorForm(e) {
    const head = `
      <div class="field-row"><label>Device type</label>
        <div class="ep-fixed">${esc(DEVICE_TYPES.find(d => d.id === e.device_type).label)}
          <span class="lbl-sub">${esc(DEVICE_TYPES.find(d => d.id === e.device_type).sub)}</span></div></div>
      <div class="field-row"><label class="req">Name</label>
        <input data-f="name" value="${esc(e.name)}"/></div>
      <div class="field-row"><label>Description</label>
        <input data-f="description" value="${esc(e.description)}"/></div>`;

    return head + (isSase(e) ? saseForm(e) : ngfwForm(e)) +
      `<div class="ep-preview"><span class="ep-preview-h">Calls</span>
        <code id="epPreview">${esc(effectiveUrl(e)) || '—'}</code></div>`;
  }

  function ngfwForm(e) {
    const restData = e.subtype === 'rest' ? e : { path: '', params: [] };
    const xmlData = e.subtype === 'xml' ? e : { path: '', params: [] };

    return `
      <div class="editor-sec">CALL</div>
      <div class="field-row"><label>SubType</label>
        <div class="seg" id="epTypeSeg">
          <button type="button" class="seg-btn${e.subtype === 'rest' ? ' active' : ''}" data-seg="rest">REST API</button>
          <button type="button" class="seg-btn${e.subtype === 'xml' ? ' active' : ''}" data-seg="xml">XML API</button>
        </div></div>

      <div id="epCall" class="call-${e.subtype === 'xml' ? 'xml' : 'rest'}">
        <div class="call-block call-rest-block">
          <div class="field-row"><label class="req">Endpoint</label>
            <input data-f="rest-path" value="${esc(restData.path)}"/></div>
          <div class="param-head">
            <label>Query parameters</label>
            <button class="btn-sm" id="epParamAdd" type="button">+ Param</button>
          </div>
          <div class="param-list" id="epParamList">${(restData.params.length ? restData.params : [{ name: '', value: '' }])
            .map(paramRow).join('')}</div>
        </div>

        <div class="call-block call-xml-block">
          <div class="field-row"><label class="req">Endpoint <span class="lbl-sub">— full XML API URL</span></label>
            <input data-f="xml-url" value="${esc(rawXmlUrl(xmlData))}"/></div>
        </div>
      </div>`;
  }

  function saseForm(e) {
    const spec = subtypeSpec(e.subtype);
    const headers = e.headers.length ? e.headers : [{ name: '', value: '' }];
    const params = e.params.length ? e.params : [{ name: '', value: '' }];

    return `
      <div class="editor-sec">CALL</div>
      ${subtypeRow(e)}

      <div class="field-row"><label class="req">Endpoint <span class="lbl-sub">— full URL</span></label>
        <input data-f="sase-url" value="${esc(saseUrlOf(e))}"/></div>
      <div class="ep-derived">
        <div><span class="ep-derived-k">Host</span><code id="epHostOut">${esc(e.host) || '—'}</code></div>
        <div><span class="ep-derived-k">Path</span><code id="epPathOut">${esc(e.path) || '—'}</code></div>
      </div>

      <div class="param-head">
        <label>Headers</label>
        <button class="btn-sm" id="epHeaderAdd" type="button">+ Header</button>
      </div>
      <div class="param-list" id="epHeaderList">${headers.map(paramRow).join('')}</div>

      <div class="param-head">
        <label>Query parameters</label>
        <button class="btn-sm" id="epParamAdd" type="button">+ Param</button>
      </div>
      <div class="param-list" id="epParamList">${params.map(paramRow).join('')}</div>`;
  }

  const saseUrlOf = (e) => (e.host ? 'https://' + e.host + (e.path || '') : (e.path || ''));

  function subtypeRow(e) {
    const opts = subtypesFor(e.device_type).map(([id, s]) =>
      `<option value="${esc(id)}" ${id === e.subtype ? 'selected' : ''} ${s.enabled ? '' : 'disabled'}>${
        esc(s.label)}${s.enabled ? '' : ' — not supported yet'}</option>`).join('');
    return `<div class="field-row"><label>SubType</label>
        <select data-f="subtype">${opts}</select></div>`;
  }

  const rowsOf = (body, sel) => Array.from(body.querySelectorAll(sel + ' .param-row')).map(row => ({
    name: (row.querySelector('[data-p="name"]').value || '').trim(),
    value: (row.querySelector('[data-p="value"]').value || '').trim(),
  }));

  function collect(body) {
    const g = (k) => {
      const el = body.querySelector(`[data-f="${k}"]`);
      return el ? el.value.trim() : '';
    };

    if (draftDeviceType === 'sase') {
      const { host, path, params } = splitSaseUrl(g('sase-url'));
      const rows = rowsOf(body, '#epParamList').filter(p => p.name);
      const merged = rows.concat(params.filter(p => !rows.some(r => r.name === p.name)));

      return normalize({
        oid: draftOid,
        device_type: 'sase',
        name: g('name'),
        description: g('description'),
        subtype: g('subtype'),
        host,
        path,
        headers: rowsOf(body, '#epHeaderList'),
        params: merged,
      });
    }

    const type = body.querySelector('#epTypeSeg .seg-btn.active')?.dataset.seg || 'rest';

    let path, params;
    if (type === 'xml') {
      ({ path, params } = parseXmlUrl(g('xml-url')));
    } else {
      path = g('rest-path');
      params = rowsOf(body, '.call-rest-block');
    }

    return normalize({
      oid: draftOid,
      device_type: 'ngfw',
      name: g('name'),
      description: g('description'),
      subtype: type,
      path,
      params,
    });
  }

  function refreshPreview() {
    const body = document.getElementById('epBody');
    const prev = document.getElementById('epPreview');
    if (prev) prev.textContent = effectiveUrl(collect(body)) || '—';
  }

  function wireParamRow(row) {
    row.querySelectorAll('input').forEach(i => i.addEventListener('input', refreshPreview));
    row.querySelector('[data-prm-del]').addEventListener('click', () => { row.remove(); refreshPreview(); });
  }

  function openAddPicker() {
    const opts = DEVICE_TYPES.map(d =>
      `<label class="ep-pick"><input type="radio" name="epDev" value="${esc(d.id)}" ${
        d.id === 'ngfw' ? 'checked' : ''}/>
        <span class="ep-pick-t">${esc(d.label)}</span>
        <span class="ep-pick-s">${esc(d.sub)}</span></label>`).join('');

    window.NMS.modal.open('Add Endpoint', `
      <div class="ep-picks">${opts}</div>`,
      `<button class="btn-sm" id="cmDone">Cancel</button>
       <span style="flex:1"></span>
       <button class="btn-primary btn-sm" id="epPickGo">Continue</button>`);

    document.getElementById('epPickGo').onclick = () => {
      const chosen = document.querySelector('input[name="epDev"]:checked');
      window.NMS.modal.close();
      openEditor(null, chosen ? chosen.value : 'ngfw');
    };
  }

  function openEditor(idx, deviceType, subtype) {
    editIdx = idx;
    const e = idx == null ? blank(deviceType, subtype) : normalize(JSON.parse(JSON.stringify(state.endpoints[idx])));
    draftOid = e.oid;
    draftDeviceType = e.device_type;
    document.getElementById('epTitle').textContent = idx == null ? 'Add Endpoint' : 'Edit Endpoint';
    const epBody = document.getElementById('epBody');
    epBody.innerHTML = editorForm(e);
    window.NMS.utils.enhanceSelects(epBody);
    document.getElementById('epFoot').innerHTML = `
      ${idx == null ? '' : '<button class="btn-sm btn-danger" id="epDelete">Delete</button>'}
      <span style="flex:1"></span>
      <button class="btn-sm" id="epCancel">Cancel</button>
      <button class="btn-primary btn-sm" id="epSave">Save</button>`;
    wireEditor();
    document.getElementById('epOverlay').classList.add('open');
    document.getElementById('epPanel').classList.add('open');
  }

  const closeEditor = () => {
    document.getElementById('epOverlay').classList.remove('open');
    document.getElementById('epPanel').classList.remove('open');
  };

  const usedBy = (oid) =>
    (window.NMS.apiConnectors ? window.NMS.apiConnectors.usingEndpoint(oid) : []);

  async function removeEndpoint(idx) {
    const e = state.endpoints[idx];
    const used = usedBy(e.oid);
    if (used.length)
    {
      const ok = await window.NMS.confirm({
        title: 'Remove endpoint',
        message: `${used.length} connector${used.length > 1 ? 's' : ''} still reference this endpoint.`,
        detail: `${used.join(', ')} — they will show as missing until you point them somewhere else.`,
        confirmLabel: 'Remove anyway',
      });
      if (!ok)
        return false;
    }
    state.endpoints.splice(idx, 1);
    stage();
    return true;
  }

  function wireEditor() {
    const body = document.getElementById('epBody');

    body.querySelectorAll('[data-f]').forEach(el =>
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', refreshPreview));
    body.querySelectorAll('.param-row').forEach(wireParamRow);

    body.querySelectorAll('#epTypeSeg .seg-btn').forEach(btn => btn.addEventListener('click', () => {
      body.querySelectorAll('#epTypeSeg .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
      const call = document.getElementById('epCall');
      call.classList.remove('call-rest', 'call-xml');
      call.classList.add('call-' + btn.dataset.seg);
      refreshPreview();
    }));

    const addRowTo = (listId) => {
      const list = document.getElementById(listId);
      list.insertAdjacentHTML('beforeend', paramRow({ name: '', value: '' }));
      wireParamRow(list.lastElementChild);
      list.lastElementChild.querySelector('[data-p="name"]').focus();
    };
    document.getElementById('epParamAdd').onclick = () => addRowTo('epParamList');
    document.getElementById('epHeaderAdd')?.addEventListener('click', () => addRowTo('epHeaderList'));

    body.querySelector('[data-f="subtype"]')?.addEventListener('change', (ev) => {
      const spec = subtypeSpec(ev.target.value);
      const url = body.querySelector('[data-f="sase-url"]');
      url.value = '';
      url.placeholder = spec.url || '';
      const list = document.getElementById('epHeaderList');
      list.innerHTML = ((spec.headers && spec.headers.length) ? spec.headers : [{ name: '', value: '' }])
        .map(paramRow).join('');
      list.querySelectorAll('.param-row').forEach(wireParamRow);
      refreshPreview();
    });

    body.querySelector('[data-f="sase-url"]')?.addEventListener('input', (ev) => {
      const { host, path } = splitSaseUrl(ev.target.value);
      const h = document.getElementById('epHostOut');
      const p = document.getElementById('epPathOut');
      if (h) h.textContent = host || '—';
      if (p) p.textContent = path || '—';
    });

    document.getElementById('epCancel').onclick = closeEditor;
    document.getElementById('epClose').onclick = closeEditor;
    document.getElementById('epOverlay').onclick = closeEditor;

    const del = document.getElementById('epDelete');
    if (del) del.onclick = async () => { if (await removeEndpoint(editIdx)) { closeEditor(); render(); } };

    document.getElementById('epSave').onclick = () => {
      window.NMS.utils.clearEditorError(body);
      const e = collect(body);
      if (!e.name) return window.NMS.utils.editorError(body, 'Name is required.', 'name');
      if (!e.path || e.path[0] !== '/')
        return window.NMS.utils.editorError(body, 'Path must start with /', 'path');

      if (isSase(e)) {
        if (!e.host) return window.NMS.utils.editorError(body, 'Host is required.', 'host');
        if (e.host.indexOf('/') !== -1)
          return window.NMS.utils.editorError(body, 'Host is a hostname only — put the rest in Path.', 'host');
        if (e.headers.some(h => h.name.toLowerCase() === 'authorization'))
          return window.NMS.utils.editorError(
            body, 'Authorization is added for you from the API Credential — remove it here.');
        if (e.subtype === 'ztna' && !e.headers.some(h => h.name.toLowerCase() === 'x-panw-region' && h.value))
          return window.NMS.utils.editorError(
            body, 'The ZTNA API needs an x-panw-region header with a value — americas, au, ca, de, '
                + 'europe, in, jp, sg or uk.');
      } else if (e.subtype === 'xml' && !e.params.some(p => p.name === 'type')) {
        return window.NMS.utils.editorError(
          body, 'An XML API URL needs a type= parameter, e.g. /api?type=op&cmd=…', 'path');
      }
      if (editIdx == null) state.endpoints.push(e); else state.endpoints[editIdx] = e;
      stage();
      closeEditor(); render();
    };

    refreshPreview();
  }

  const POLL_MS = 700;
  const POLL_LIMIT = 40;

  const runDeviceTest = (path, payload) =>
    window.NMS.utils.runConnectorTest(path, payload, { everyMs: POLL_MS, tries: POLL_LIMIT });

  const stepRow = (label, st) => window.NMS.testPanel.step(label, st);

  function formatBody(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text || (text[0] !== '{' && text[0] !== '[')) return text;
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch (_) { return text; }
  }

  function detailView(res, steps, secs) {
    const req = res.request || {};
    const rsp = res.response || {};
    return `
      <div class="ep-detail">
        <div class="test-panel ${res.ok ? 'ok' : 'err'}">
          ${stepRow('TLS connection', steps.tls)}
          ${stepRow('API key generation', steps.auth)}
          ${stepRow('Endpoint response', steps.endpoint)}
          ${secs == null ? '' : `<div class="ts-note">Completed in ${secs.toFixed(1)}s.</div>`}
        </div>
        ${req.url ? `<div class="ep-block">
          <div class="ep-block-h">Request</div>
          <pre class="ep-req">${esc(req.method || 'GET')} ${esc(req.url)}</pre>
          <div class="ep-note">API key sent via ${esc(req.key_delivery || '')} — redacted above.</div>
        </div>` : ''}
        ${rsp.status != null ? `<div class="ep-block">
          <div class="ep-block-h">Response
            <span class="ep-status ${res.ok ? 'ok' : 'err'}">HTTP ${esc(rsp.status)}</span>
            ${rsp.bytes != null ? `<span class="ep-bytes">${esc(rsp.bytes)} bytes${rsp.truncated ? ', truncated' : ''}</span>` : ''}
          </div>
          <pre class="ep-rsp">${esc(formatBody(rsp.body))}</pre>
        </div>` : ''}
      </div>`;
  }

  function openTestPicker(idx) {
    const e = state.endpoints[idx];

    const keys = ((window.NMS.apiKeys && window.NMS.apiKeys.list()) || []).filter(k => {
      const d = window.NMS.devices ? window.NMS.devices.byOid(k.device) : null;
      return d && normDeviceType(d.device_type) === e.device_type;
    });

    if (!keys.length) {
      window.NMS.notice(`No API Credential is bound to a ${e.device_type.toUpperCase()} device yet — add one under ` +
            'Configuration ▸ API Credentials first.');
      return;
    }

    const opts = keys.map(k => {
      const d = window.NMS.devices ? window.NMS.devices.byOid(k.device) : null;
      const where = d ? (d.name || d.target) : 'device missing';
      return `<option value="${esc(k.oid)}">${esc(k.name)} — ${esc(where)}</option>`;
    }).join('');

    const ov = window.NMS.modal.open('API Endpoint Test', `
      <p class="cm-lead">Runs <code>${esc(effectiveUrl(e))}</code> ${isSase(e)
        ? 'for the tenant the chosen credential belongs to.'
        : 'against the device the chosen key belongs to.'}</p>
      <div class="field-row"><label class="req" for="epTestKey">API Credential</label>
        <select id="epTestKey">${opts}</select></div>`,
      `<button class="btn-sm" id="cmDone">Cancel</button>
       <span style="flex:1"></span>
       <button class="btn-primary btn-sm" id="epRunTest">Run test</button>`);

    window.NMS.utils.enhanceSelects(ov.querySelector('#cmBody'));

    document.getElementById('epRunTest').onclick = () =>
      runEndpointTest(idx, document.getElementById('epTestKey').value);
  }

  async function runEndpointTest(idx, keyOid) {
    const e = state.endpoints[idx];
    const keyRecord = window.NMS.apiKeys ? window.NMS.apiKeys.byOid(keyOid) : null;
    if (!keyRecord) { window.NMS.notice('That API Credential no longer exists.'); return; }

    const dev = window.NMS.devices ? window.NMS.devices.byOid(keyRecord.device) : null;
    if (!dev) { window.NMS.notice('The key references a device that no longer exists.'); return; }

    const hasStored = window.NMS.apiKeys ? window.NMS.apiKeys.hasKey(keyOid) : false;
    const held = window.NMS.apiKeySecrets ? window.NMS.apiKeySecrets.for(keyOid) : {};
    if (!hasStored && !held.password) {
      window.NMS.notice('That API Credential has no key issued yet — enter its password on the API Credential page and run the key generation once.');
      return;
    }

    const modal = window.NMS.modal;
    const run = window.NMS.testPanel.start('API Endpoint Test',
      isSase(e) ? ['TLS connection', 'Token', 'Endpoint response']
                : ['TLS connection', 'API key generation', 'Endpoint response'],
      isSase(e) ? `Calling ${effectiveUrl(e)} for ${dev.name || dev.target}.`
                : `Calling ${effectivePath(e)} on ${dev.name || dev.target}.`);

    let res;
    try {
      const payload = {
        api_key_oid: keyOid,
        target: dev.target,
        device_type: e.device_type,
        keygen_endpoint: keyRecord.endpoint,
        endpoint: e.path,
        params: e.params,
      };
      if (isSase(e)) {
        payload.host = e.host;
        payload.headers = e.headers;
      } else {
        payload.fingerprint = dev.fingerprint;
        payload.subtype = e.subtype;
      }
      if (held.password) payload.secrets = { username: keyRecord.username, password: held.password };
      res = await runDeviceTest('/api/connector/endpoint-test', payload);
    } catch (err) {
      run.stop();
      testState.put(e.oid, { at: Date.now(), ok: false, detail: err.message, via: keyRecord.name });
      render();
      modal.open('API Endpoint Test', `<div class="test-panel err"><div class="ts-note">${esc(err.message)}</div></div>`);
      return;
    }

    const secs = run.stop();
    const steps = res.steps || {};
    testState.put(e.oid, {
      at: Date.now(), ok: !!res.ok,
      status: res.response ? res.response.status : 0,
      detail: res.message || '',
      via: keyRecord.name,
    });

    const trust = (res.fingerprint && !res.fingerprint_trusted)
      ? `<div class="fp-prompt">
           <div class="fp-warn">Certificate is not trusted yet (self-signed)</div>
           <code class="fp-val">${esc(res.fingerprint)}</code>
           <div class="fp-sub">${esc(res.cert_subject || '')}</div>
           <button class="btn-sm btn-primary" id="epTrustFp">Trust this certificate</button>
         </div>`
      : '';

    modal.open('API Endpoint Test', detailView(res, steps, secs) + trust);

    document.getElementById('epTrustFp')?.addEventListener('click', (ev) => {
      window.NMS.devices.pinFingerprint(dev.oid, res.fingerprint);
      ev.currentTarget.outerHTML = '<span class="fp-trusted">Pinned to the device — run the test again.</span>';
    });

    render();
  }

  function wireRows(scope) {
    scope.querySelectorAll('[data-edit]').forEach(b =>
      b.addEventListener('click', () => openEditor(+b.dataset.edit)));
    scope.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
      if (await removeEndpoint(+b.dataset.del)) render();
    }));
    scope.querySelectorAll('[data-test]').forEach(b =>
      b.addEventListener('click', () => openTestPicker(+b.dataset.test)));
  }

  function wire() {
    table.mount(document.getElementById('epTable'), state.endpoints);
  }

  const endpointRefresh = async () => { await load(); render(); };

  function activate() {
    render();
    window.NMS.onRefresh(endpointRefresh);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await load();
    if (activeTab() === 'api-endpoint') activate();
    document.dispatchEvent(new Event('nms:endpoints-ready'));
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === 'api-endpoint') activate();
  });

  document.addEventListener('nms:api-keys-ready', () => { if (activeTab() === 'api-endpoint') render(); });
  document.addEventListener('nms:connectors-ready', () => { if (activeTab() === 'api-endpoint') render(); });
})();
