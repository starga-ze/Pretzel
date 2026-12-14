(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const DRAFT_KEY = 'api_connectors';
  const DEFAULT_INTERVAL_SEC = 60;
  const MIN_INTERVAL_SEC = 5;

  const { esc, newUuid } = window.NMS.utils;

  const state = { connectors: [] };
  let deployed = [];
  let editIdx = null;
  let draftOid = null;
  let draftItems = [];

  function normalizeItem(i) {
    const interval = parseInt(i && i.poll_interval_sec, 10);
    return {
      endpoint: (i && typeof i.endpoint === 'string') ? i.endpoint : '',
      poll_interval_sec: (Number.isInteger(interval) && interval >= MIN_INTERVAL_SEC)
        ? interval : DEFAULT_INTERVAL_SEC,
      enabled: !i || i.enabled !== false,
    };
  }

  function normalize(c) {
    return {
      oid: (typeof c.oid === 'string' && c.oid) ? c.oid : (c.uuid || newUuid()),
      name: c.name || '',
      description: c.description || '',
      object: c.object || '',
      auth_profile: c.auth_profile || '',
      items: (Array.isArray(c.items) ? c.items : []).map(normalizeItem).filter(i => i.endpoint),
    };
  }

  const blank = () => normalize({});

  window.NMS.apiConnectors = {
    list: () => state.connectors.map(c => ({ oid: c.oid, name: c.name })),
    usingCredential: (oid) => state.connectors.filter(c => c.auth_profile === oid).map(c => c.name),
    usingEndpoint: (oid) =>
      state.connectors.filter(c => c.items.some(i => i.endpoint === oid)).map(c => c.name),
  };

  const stage = () => { window.NMS.draft.set(DRAFT_KEY, state.connectors); refreshPending(); };
  const refreshPending = () => window.NMS.staging.refresh();

  async function load() {
    try {
      const d = await window.NMS.utils.loadSettings();
      if (!d) return;
      const api = ((d.scopes || {}).pretzel || {}).connector || {};
      deployed = (Array.isArray(api.connectors) ? api.connectors : []).map(normalize);
    } catch (_) { deployed = []; }
    const staged = window.NMS.draft.get(DRAFT_KEY, null);
    state.connectors = Array.isArray(staged) ? staged.map(normalize) : JSON.parse(JSON.stringify(deployed));
    refreshPending();
  }

  const commitPayload = () => [{ scope: 'pretzel', domain: 'connector', values: { connectors: state.connectors } }];

  window.NMS.staging.register({
    key: DRAFT_KEY,
    dirty: () => JSON.stringify(state.connectors) !== JSON.stringify(deployed),
    payload: commitPayload,
    before: () => ({ connectors: deployed }),
    after: () => ({ connectors: state.connectors }),
    onPublished() {
      deployed = JSON.parse(JSON.stringify(state.connectors));
      window.NMS.draft.clear(DRAFT_KEY);
    },
    revert() {
      state.connectors = JSON.parse(JSON.stringify(deployed));
      window.NMS.draft.clear(DRAFT_KEY);
    },
  });

  function shortInterval(sec) {
    for (const [size, unit] of [[86400, 'd'], [3600, 'h'], [60, 'm']]) {
      if (sec >= size && sec % size === 0) return sec / size + unit;
    }
    return sec + 's';
  }

  const objects = () => (window.NMS.devices && window.NMS.devices.list()) || [];
  const profiles = () => (window.NMS.apiKeys && window.NMS.apiKeys.list()) || [];
  const sites = () => (window.NMS.sites && window.NMS.sites.list()) || [];
  const objectByOid = (oid) => objects().find(o => o.oid === oid) || null;
  const siteName = (oid) => (window.NMS.sites && window.NMS.sites.label(oid)) || '';

  function deviceOptsForSite(siteOid, selectedOid, selfOid) {
    if (!siteOid) return '<option value="">— select a site first —</option>';
    const inSite = objects().filter(o => o.site === siteOid);
    if (!inSite.length) return '<option value="">— no devices in this site —</option>';
    return (selectedOid ? [] : ['<option value="">— select a device —</option>']).concat(
      inSite.map(o => {
        const taken = boundElsewhere(o.oid, selfOid);
        const label = `${o.name || o.target} (${o.target})${taken ? ' — already bound' : ''}`;
        return `<option value="${esc(o.oid)}" ${o.oid === selectedOid ? 'selected' : ''} ${taken ? 'disabled' : ''}>${esc(label)}</option>`;
      })
    ).join('');
  }

  const endpointList = () => (window.NMS.apiEndpoints && window.NMS.apiEndpoints.list()) || [];
  const endpointByOid = (oid) => (window.NMS.apiEndpoints && window.NMS.apiEndpoints.byOid(oid)) || null;
  const endpointName = (oid) => { const e = endpointByOid(oid); return e ? e.name : ''; };

  function endpointPath(oid, enc = (s) => s) {
    const e = endpointByOid(oid);
    if (!e) return '';
    let path = e.path || '';
    (e.params || []).forEach(p => {
      if (!p || !p.name) return;
      path += (path.indexOf('?') === -1) ? '?' : '&';
      path += enc(p.name) + '=' + enc(p.value || '');
    });
    return path;
  }

  const endpointApiType = (oid) => {
    const e = endpointByOid(oid);
    if (!e) return 'rest';
    return (e.api_type === 'xml' || e.api_type === 'rest')
      ? e.api_type
      : (String(e.path || '').indexOf('/restapi/') === 0 ? 'rest' : 'xml');
  };

  const boundElsewhere = (oid, selfOid) =>
    state.connectors.some(c => c.object === oid && c.oid !== selfOid);

  function objectCell(c) {
    const o = objectByOid(c.object);
    if (!o) return `<span class="authp-missing" title="Object ${esc(c.object)} no longer exists">missing</span>`;
    return `<div class="cell-name">${esc(o.name) || esc(o.target)}</div>
            <div class="cell-sub">${esc(o.target)}</div>`;
  }

  function profileCell(c) {
    if (!c.auth_profile) return `<span class="authp-missing">none</span>`;
    const name = window.NMS.apiKeys && window.NMS.apiKeys.label(c.auth_profile);
    return name
      ? esc(name)
      : `<span class="authp-missing" title="Profile ${esc(c.auth_profile)} no longer exists">missing</span>`;
  }

  const anyEnabled = (c) => (c.items || []).some(i => i.enabled);

  const EPC_INLINE_LIMIT = 2;

  function epRowHtml(i) {
    const name = endpointName(i.endpoint);
    const label = name ? esc(name) : `${esc(i.endpoint)} (missing)`;
    return `<div class="epc-row">`
         + `<span class="epc-name">${label}</span>`
         + `<span class="epc-int">${shortInterval(i.poll_interval_sec)}</span>`
         + `<span class="epc-en${i.enabled ? '' : ' off'}">${i.enabled ? 'Enabled' : 'Disabled'}</span>`
         + `</div>`;
  }

  function epCountHtml(items) {
    return `<div class="epc-count"><b>${items.length}</b> endpoint${items.length === 1 ? '' : 's'}</div>`;
  }

  function collectionCell(c) {
    const items = c.items || [];
    if (!items.length) return '<span class="authp-missing">collects nothing</span>';

    const shown = items.slice(0, EPC_INLINE_LIMIT);
    const extra = items.length - shown.length;

    return `<div class="epc">
        ${epCountHtml(items)}
        ${shown.map(epRowHtml).join('')}
        ${extra > 0 ? `<div class="epc-more">+${extra} items</div>` : ''}
      </div>`;
  }

  const siteText = (c) => {
    const o = objectByOid(c.object);
    return o ? (siteName(o.site) || '') : '';
  };
  const objectText = (c) => {
    const o = objectByOid(c.object);
    if (!o) return c.object ? 'missing' : '';
    return [o.name || o.target, o.target].filter(Boolean).join(' ');
  };
  const profileText = (c) => {
    if (!c.auth_profile) return 'none';
    return (window.NMS.apiKeys && window.NMS.apiKeys.label(c.auth_profile)) || 'missing';
  };
  const collectionText = (c) => (c.items || [])
    .map(i => endpointName(i.endpoint) || i.endpoint).filter(Boolean).join(' ');

  function epPopEl() {
    let el = document.getElementById('acEpPop');
    if (!el) {
      el = document.createElement('div');
      el.id = 'acEpPop';
      el.className = 'ep-pop';
      document.body.appendChild(el);
    }
    return el;
  }

  function epPopHtml(c) {
    const items = c.items || [];
    return epCountHtml(items) + items.map(epRowHtml).join('');
  }

  function showEpPop(cell) {
    const c = state.connectors[+cell.dataset.ep];
    if (!c || (c.items || []).length <= EPC_INLINE_LIMIT) return;

    const pop = epPopEl();
    pop.innerHTML = epPopHtml(c);
    pop.classList.add('open');

    const r = cell.getBoundingClientRect();
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    let left = r.left;
    if (left + pw > window.innerWidth - 8) left = window.innerWidth - 8 - pw;
    let top = r.bottom + 6;
    if (top + ph > window.innerHeight - 8 && r.top - 6 - ph > 8) top = r.top - 6 - ph;
    pop.style.left = `${Math.max(8, left) + window.scrollX}px`;
    pop.style.top = `${top + window.scrollY}px`;
  }

  function hideEpPop() {
    const el = document.getElementById('acEpPop');
    if (el) el.classList.remove('open');
  }

  let tableEmpty = '';
  let addBlocker = '';

  const table = window.NMS.table.create({
    id: 'cfg.connectors',
    tableClass: 'cfg-table-conn',
    searchPlaceholder: 'Search connectors…',
    empty: () => tableEmpty,
    onRows: wireRows,
    rowClass: (c) => (anyEnabled(c) ? '' : 'row-off'),
    group: { text: siteText, none: 'No site' },
    tools: () => `${addBlocker ? `<span class="tbl-note">${esc(addBlocker)}</span>` : ''}
      <button class="btn-primary btn-sm" id="acAdd" ${addBlocker ? 'disabled' : ''}>+ Add Connector</button>`,
    onTools: (el) => el.querySelector('#acAdd').addEventListener('click', () => openEditor(null)),
    columns: [
      { key: 'name', label: 'Name', cls: 'col-name', width: 18, filter: 'text',
        text: (c) => c.name,
        cell: (c) => `<div class="cell-name">${esc(c.name) || '<span class="muted">unnamed</span>'}</div>` },
      { key: 'device', label: 'Device', cls: 'col-obj', width: 19, filter: 'text',
        text: objectText, cell: objectCell },
      { key: 'api_key', label: 'API Credential', cls: 'col-authp', width: 18, min: 110, filter: 'enum',
        text: profileText, cell: profileCell },
      { key: 'collection', label: 'Endpoint Control', cls: 'col-ep', width: 33, min: 200, filter: 'text',
        text: collectionText,
        sortValue: (c) => (c.items || []).length,
        cell: (c, i) => `<div data-ep="${i}">${collectionCell(c)}</div>` },
      { key: 'description', label: 'Description', cls: 'col-desc', width: 20, filter: 'text',
        text: (c) => c.description },
      { key: 'act', label: '', cls: 'col-act', fixed: 96, sort: false,
        cell: (c, i) => `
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
    if (!el || activeTab() !== 'api-connector') return;

    const missingParts = [
      objects().length ? '' : 'a device',
      profiles().length ? '' : 'an API key',
      endpointList().length ? '' : 'an API endpoint',
    ].filter(Boolean);
    const ready = !missingParts.length;
    addBlocker = ready ? '' : `Define ${missingParts.join(', ')} first — a connector binds them together.`;

    const emptyHint = ready
      ? 'click <b>Add Connector</b> to decide what a device is polled for.'
      : `define a <a href="settings?tab=devices">device</a>, an
         <a href="settings?tab=api-key">API key</a> and an
         <a href="settings?tab=api-endpoint">API endpoint</a> first, then bind them here.`;

    tableEmpty = `<div class="cfg-empty">No API connectors yet — ${emptyHint}</div>`;

    el.innerHTML = `
      <div class="cfg-page">
        <div id="acTable"></div>
      </div>

      <div class="slideover-overlay" id="acOverlay"></div>
      <aside class="slideover" id="acPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="acTitle">Add Connector</span>
          <button class="slideover-close" id="acClose">&times;</button>
        </div>
        <div class="slideover-body" id="acBody"></div>
        <div class="slideover-foot" id="acFoot"></div>
      </aside>
      <div class="cm-overlay ep-overlay" id="acEpOverlay"></div>`;

    wire();
  }

  const usableEndpoints = (deviceType) => endpointList()
    .filter(e => (e.device_type || 'ngfw') === deviceType)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const selectedDevice = (body) => objectByOid(body.querySelector('[data-devsel]')?.value);

  function itemsFor(device) {
    if (!device) return draftItems;
    const usable = new Set(usableEndpoints(device.device_type || 'ngfw').map(e => e.oid));
    return draftItems.filter(i => usable.has(i.endpoint));
  }

  function paintItems(body) {
    const device = selectedDevice(body);
    const items = itemsFor(device);
    const btn = body.querySelector('#acItemPick');

    btn.disabled = !device;
    btn.title = device ? '' : 'Pick a device first';
    body.querySelector('#acItemCount').textContent = items.length || '';
    body.querySelector('#acItemList').innerHTML = items.length
      ? items.map(i => `<div class="ep-sum-r${i.enabled ? '' : ' off'}">
            <span class="ep-sum-n">${esc(endpointName(i.endpoint) || i.endpoint)}</span>
            ${i.enabled ? '' : '<span>Disabled</span>'}
            <span class="ep-sum-i">${shortInterval(i.poll_interval_sec)}</span>
          </div>`).join('')
      : `<div class="ep-sum-none">${device ? 'No endpoint selected' : 'Pick a device first'}</div>`;
  }

  function editorForm(c) {
    const curSite = (objectByOid(c.object) || {}).site || '';
    const siteOpts = (curSite ? [] : ['<option value="">— select a site —</option>']).concat(
      sites().map(s => `<option value="${esc(s.oid)}" ${curSite === s.oid ? 'selected' : ''}>${esc(s.name)}</option>`)
    ).join('');

    const profOpts = (c.auth_profile ? [] : ['<option value="">— select a profile —</option>']).concat(
      profiles().map(p =>
        `<option value="${esc(p.oid)}" ${c.auth_profile === p.oid ? 'selected' : ''}>${esc(p.name)}</option>`)
    ).join('');

    return `
      <div class="field-row"><label class="req">Name</label>
        <input data-f="name" value="${esc(c.name)}"/></div>
      <div class="field-row"><label>Description</label>
        <input data-f="description" value="${esc(c.description)}"/></div>

      <div class="editor-sec">TARGET &amp; CREDENTIAL</div>
      <div class="field-row"><label class="req">Site</label>
        <select data-sitesel>${siteOpts}</select></div>
      <div class="field-row"><label class="req">Device</label>
        <select data-f="object" data-devsel>${deviceOptsForSite(curSite, c.object, c.oid)}</select></div>
      <div class="field-row"><label class="req">API Credential</label>
        <select data-f="auth_profile">${profOpts}</select></div>

      <div class="item-head">
        <label class="field-label req">Endpoints</label><span class="ep-sum-c" id="acItemCount"></span>
        <button class="btn-sm" id="acItemPick" type="button">Select Endpoints</button>
      </div>
      <div class="ep-sum" id="acItemList"></div>`;
  }

  function collect(body) {
    const g = (k) => {
      const el = body.querySelector(`[data-f="${k}"]`);
      if (!el) return '';
      return el.type === 'checkbox' ? el.checked : el.value.trim();
    };

    return normalize({
      oid: draftOid,
      name: g('name'),
      description: g('description'),
      object: g('object'),
      auth_profile: g('auth_profile'),
      items: itemsFor(selectedDevice(body)),
    });
  }

  function saveBlocker(c) {
    if (!c.name) return 'Give this connector a name.';
    if (!c.object) return 'Pick the device this connector collects from.';
    if (!c.auth_profile) return 'Pick the API key used against it.';
    if (!c.items.length) return 'Add at least one endpoint to collect.';
    return '';
  }

  function refreshSave() {
    const body = document.getElementById('acBody');
    const saveBtn = document.getElementById('acSave');
    if (!body || !saveBtn) return;

    const reason = saveBlocker(collect(body));
    saveBtn.disabled = !!reason;
    saveBtn.title = reason;
  }

  function openEditor(idx) {
    editIdx = idx;
    const c = idx == null ? blank() : normalize(JSON.parse(JSON.stringify(state.connectors[idx])));
    draftOid = c.oid;
    draftItems = c.items.filter((i, at) => c.items.findIndex(x => x.endpoint === i.endpoint) === at);

    document.getElementById('acTitle').textContent = idx == null ? 'Add Connector' : 'Edit Connector';
    document.getElementById('acBody').innerHTML = editorForm(c);
    document.getElementById('acFoot').innerHTML = `
      ${idx == null ? '' : '<button class="btn-sm btn-danger" id="acDelete">Delete</button>'}
      <span style="flex:1"></span>
      <button class="btn-sm" id="acCancel">Cancel</button>
      <button class="btn-primary btn-sm" id="acSave">Save</button>`;
    wireEditor();
    document.getElementById('acOverlay').classList.add('open');
    document.getElementById('acPanel').classList.add('open');
  }

  const closeEditor = () => {
    document.getElementById('acOverlay').classList.remove('open');
    document.getElementById('acPanel').classList.remove('open');
  };

  const INTERVALS = [[60, '1 min'], [300, '5 min'], [900, '15 min'], [1800, '30 min'],
                     [3600, '1 hour'], [21600, '6 hours'], [43200, '12 hours'], [86400, '1 day']];
  const NEW_ITEM_SEC = 300;

  function usualInterval(endpointOid) {
    const votes = new Map();
    state.connectors.forEach(c => c.items.forEach((i) => {
      if (c.oid !== draftOid && i.endpoint === endpointOid)
        votes.set(i.poll_interval_sec, (votes.get(i.poll_interval_sec) || 0) + 1);
    }));
    return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || NEW_ITEM_SEC;
  }

  function intervalPicker(host, sec, onSet) {
    const command = sec === null;
    let current = sec;

    host.innerHTML = `<select aria-label="Interval"></select>
      <span class="ep-custom"><input type="number" min="${MIN_INTERVAL_SEC}" step="1" aria-label="Interval in seconds"/> sec</span>`;
    const sel = host.querySelector('select');
    const input = host.querySelector('input');

    const show = (v) => {
      current = v;
      host.classList.remove('is-custom');
      const opts = INTERVALS.slice();
      if (v !== null && !opts.some(([s]) => s === v)) opts.push([v, shortInterval(v)]);
      opts.sort((a, b) => a[0] - b[0]);
      sel.innerHTML = (command ? '<option value="">Set interval</option>' : '')
        + opts.map(([s, label]) => `<option value="${s}">${label}</option>`).join('')
        + '<option value="custom">Custom…</option>';
      sel.value = v === null ? '' : String(v);
      sel.dispatchEvent(new Event('change'));
    };
    const set = (v) => { show(command ? null : v); onSet(v); };

    sel.addEventListener('change', () => {
      if (sel.value === 'custom') {
        host.classList.add('is-custom');
        input.value = current || '';
        setTimeout(() => { input.focus(); input.select(); }, 0);
      } else if (sel.value && Number(sel.value) !== current) {
        set(Number(sel.value));
      }
    });
    input.addEventListener('blur', () => {
      const v = parseInt(input.value, 10);
      if (Number.isInteger(v) && v > 0) set(Math.max(MIN_INTERVAL_SEC, v)); else show(current);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      e.preventDefault();
      if (e.key === 'Escape') input.value = '';
      input.blur();
    });

    show(sec);
    window.NMS.utils.enhanceSelect(sel);
    return { show };
  }

  const endpointsOpen = () => !!document.querySelector('#acEpOverlay.open');

  function closeEndpoints() {
    const ov = document.getElementById('acEpOverlay');
    if (!ov) return;
    ov.classList.remove('open');
    ov.innerHTML = '';
  }

  function openEndpoints(body) {
    const device = selectedDevice(body);
    if (!device) return;

    const ov = document.getElementById('acEpOverlay');
    const usable = usableEndpoints(device.device_type || 'ngfw');
    const had = new Map(draftItems.map(i => [i.endpoint, i]));

    ov.innerHTML = `
      <div class="cm-dialog" role="dialog" aria-modal="true" aria-labelledby="acEpTitle">
        <div class="cm-head"><span class="cm-title" id="acEpTitle">Endpoints — ${esc(device.name || device.target)}</span>
          <button class="cm-close" data-ep-cancel aria-label="Close">&times;</button></div>
        ${usable.length ? `
        <div class="ep-bar">
          <label class="tbl-search">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input type="search" data-ep-q placeholder="Search endpoints…" aria-label="Search endpoints"/></label>
          <div class="seg">
            <button class="seg-btn active" type="button" data-ep-view="all">All <span>${usable.length}</span></button>
            <button class="seg-btn" type="button" data-ep-view="on">Selected <span data-ep-total></span></button>
          </div>
          <span class="tbl-spacer"></span>
          <div class="ep-bulk" data-ep-bulk>
            <span data-ep-bulk-n></span>
            <div class="ep-int" data-ep-bulk-int></div>
            <button class="btn-sm" type="button" data-ep-bulk-en="1">Enable</button>
            <button class="btn-sm" type="button" data-ep-bulk-en="">Disable</button>
          </div>
        </div>
        <div class="cm-body ep-body">
          <table class="ep-table">
            <thead><tr>
              <th class="ep-c-ck"><input type="checkbox" data-ep-all aria-label="Select all shown"/></th>
              <th>Endpoint</th><th class="ep-c-type">Type</th><th class="ep-c-int">Interval</th>
              <th class="ep-c-en">Enabled</th><th class="ep-c-test"></th>
            </tr></thead>
            ${usable.map((e, n) => `<tbody data-ep-row="${esc(e.oid)}">
              <tr>
                <td class="ep-c-ck"><input type="checkbox" id="acEp${n}" data-ep-on/></td>
                <td><label for="acEp${n}" title="${esc(endpointPath(e.oid))}">
                  <span class="ep-n">${esc(e.name)}</span>
                  <span class="ep-s">${esc(e.description || endpointPath(e.oid))}</span></label></td>
                <td class="ep-c-type">${esc(e.type_label)}</td>
                <td class="ep-c-int"><div class="ep-int"></div></td>
                <td class="ep-c-en"><label class="tgl"><input type="checkbox" data-ep-en aria-label="Enabled"/><span class="tgl-track"></span></label></td>
                <td class="ep-c-test"><button class="btn-sm" type="button" data-ep-test
                      title="Call this endpoint on the device now">Test</button></td>
              </tr>
              <tr class="ep-result"><td></td><td colspan="5" data-ep-result></td></tr>
            </tbody>`).join('')}
          </table>
          <div class="ep-none" data-ep-none hidden>No endpoint matches.</div>
        </div>` : `
        <div class="cm-body"><div class="ep-none">No ${esc((device.device_type || 'ngfw').toUpperCase())} endpoint is defined yet.
          Add one in <a href="settings?tab=api-endpoint">API Endpoint</a>.</div></div>`}
        <div class="cm-foot">
          <button class="btn-sm" type="button" data-ep-cancel>Cancel</button>
          ${usable.length ? '<button class="btn-primary btn-sm" type="button" data-ep-ok>OK</button>' : ''}
        </div>
      </div>`;

    ov.querySelectorAll('[data-ep-cancel]').forEach(b => { b.onclick = closeEndpoints; });
    ov.classList.add('open');
    if (!usable.length) return;

    const q = ov.querySelector('[data-ep-q]');
    const all = ov.querySelector('[data-ep-all]');
    let view = 'all';

    const rows = usable.map((e) => {
      const el = [...ov.querySelectorAll('[data-ep-row]')].find(x => x.dataset.epRow === e.oid);
      const item = had.get(e.oid);
      const row = {
        oid: e.oid, el,
        text: [e.name, e.description, e.type_label, endpointPath(e.oid)].join(' ').toLowerCase(),
        sec: item ? item.poll_interval_sec : usualInterval(e.oid),
        on: el.querySelector('[data-ep-on]'),
        enabled: el.querySelector('[data-ep-en]'),
      };
      row.on.checked = !!item;
      row.enabled.checked = !item || item.enabled;
      row.picker = intervalPicker(el.querySelector('.ep-int'), row.sec, (v) => { row.sec = v; });
      row.on.addEventListener('change', refresh);
      row.enabled.addEventListener('change', refresh);
      const test = el.querySelector('[data-ep-test]');
      test.addEventListener('click', () => runApiTest(e.oid, test, el.querySelector('[data-ep-result]')));
      return row;
    });

    const shown = () => rows.filter(x => !x.el.hidden);
    const target = () => shown().filter(x => x.on.checked);

    function refresh() {
      rows.forEach((x) => {
        x.el.classList.toggle('is-on', x.on.checked);
        x.el.classList.toggle('is-off', x.on.checked && !x.enabled.checked);
      });
      const vis = shown(), hit = target();
      all.checked = !!vis.length && hit.length === vis.length;
      all.indeterminate = !!hit.length && hit.length < vis.length;
      all.disabled = !vis.length;
      ov.querySelector('[data-ep-total]').textContent = rows.filter(x => x.on.checked).length;
      ov.querySelector('[data-ep-bulk-n]').textContent = `${hit.length} selected`;
      ov.querySelector('[data-ep-bulk]').classList.toggle('is-idle', !hit.length);
      ov.querySelector('[data-ep-none]').hidden = !!vis.length;
    }

    function filter() {
      const needle = q.value.trim().toLowerCase();
      rows.forEach((x) => {
        x.el.hidden = !!((needle && x.text.indexOf(needle) < 0) || (view === 'on' && !x.on.checked));
      });
      ov.querySelectorAll('[data-ep-view]').forEach(b => b.classList.toggle('active', b.dataset.epView === view));
      refresh();
    }

    q.addEventListener('input', filter);
    ov.querySelectorAll('[data-ep-view]').forEach((b) => {
      b.onclick = () => { view = b.dataset.epView; filter(); };
    });
    all.addEventListener('change', () => {
      const on = all.checked;
      shown().forEach((x) => { x.on.checked = on; });
      refresh();
    });
    intervalPicker(ov.querySelector('[data-ep-bulk-int]'), null, (v) => {
      target().forEach((x) => { x.sec = v; x.picker.show(v); });
    });
    ov.querySelectorAll('[data-ep-bulk-en]').forEach((b) => {
      b.onclick = () => { target().forEach((x) => { x.enabled.checked = !!b.dataset.epBulkEn; }); refresh(); };
    });

    ov.querySelector('[data-ep-ok]').onclick = () => {
      const chosen = new Map(rows.filter(x => x.on.checked).map(x => [x.oid, normalizeItem({
        endpoint: x.oid, poll_interval_sec: x.sec, enabled: x.enabled.checked })]));
      const listed = new Set(rows.map(x => x.oid));
      const kept = draftItems.filter(i => !listed.has(i.endpoint) || chosen.has(i.endpoint));
      draftItems = kept.map(i => chosen.get(i.endpoint) || i)
        .concat([...chosen.values()].filter(i => !had.has(i.endpoint)));
      closeEndpoints();
      paintItems(body);
      refreshSave();
    };

    refresh();
    q.focus();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !endpointsOpen()) return;
    if (document.querySelector('#cmOverlay.open')) { window.NMS.modal.close(); return; }
    closeEndpoints();
  });

  function wireEditor() {
    const body = document.getElementById('acBody');

    body.querySelectorAll('[data-f]').forEach(el => {
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', refreshSave);
    });

    body.querySelector('[data-devsel]')?.addEventListener('change', () => paintItems(body));

    body.querySelector('[data-sitesel]')?.addEventListener('change', (e) => {
      const dev = body.querySelector('[data-devsel]');
      dev.innerHTML = deviceOptsForSite(e.target.value, '', draftOid);
      dev.value = '';
      dev.dispatchEvent(new Event('change', { bubbles: true }));
    });

    window.NMS.utils.enhanceSelects(body);

    body.querySelector('#acItemPick').onclick = () => openEndpoints(body);
    paintItems(body);

    document.getElementById('acCancel').onclick = closeEditor;
    document.getElementById('acClose').onclick = closeEditor;
    document.getElementById('acOverlay').onclick = closeEditor;

    const del = document.getElementById('acDelete');
    if (del) del.onclick = () => {
      state.connectors.splice(editIdx, 1);
      closeEditor(); stage(); render();
    };

    document.getElementById('acSave').onclick = () => {
      const c = collect(body);
      const reason = saveBlocker(c);
      if (reason) { window.NMS.notice(reason); return; }
      if (editIdx == null) state.connectors.push(c); else state.connectors[editIdx] = c;
      stage();
      closeEditor(); render();
    };

    refreshSave();
  }

  const POLL_MS = 700;
  const POLL_LIMIT = 40;

  const runDeviceTest = (path, payload) =>
    window.NMS.utils.runConnectorTest(path, payload, { everyMs: POLL_MS, tries: POLL_LIMIT });

  function testPayload(c) {
    const o = objectByOid(c.object);
    const p = window.NMS.apiKeys ? window.NMS.apiKeys.byOid(c.auth_profile) : null;
    return {
      target: o ? o.target : '',
      fingerprint: o ? o.fingerprint : '',
      username: p ? p.username : '',
      keygen_endpoint: p ? (p.endpoint || '') : '',
      api_key_oid: c.auth_profile,
      secrets: window.NMS.apiKeySecrets ? window.NMS.apiKeySecrets.for(c.auth_profile) : {},
    };
  }

  function credentialProblem(c) {
    const key = window.NMS.apiKeys ? window.NMS.apiKeys.byOid(c.auth_profile) : null;
    if (!key) return 'That API Credential no longer exists — pick another.';

    const name = key.name || 'this API Credential';
    if (!key.username) {
      return `API Credential "${name}" has no username. Set it on the API Credential page.`;
    }

    return '';
  }

  const stepRow = (label, st) => window.NMS.testPanel.step(label, st);

  function trustPrompt(res, c) {
    if (!res.fingerprint || res.fingerprint_trusted) return '';
    return `<div class="fp-prompt">
        <div class="fp-warn">Certificate is not trusted yet (self-signed)</div>
        <code class="fp-val">${esc(res.fingerprint)}</code>
        <div class="fp-sub">${esc(res.cert_subject || '')}</div>
        <button class="btn-sm btn-primary" data-trust-fp data-device="${esc(c.object)}"
                data-fp="${esc(res.fingerprint)}">Trust this certificate</button>
      </div>`;
  }

  function formatBody(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text || (text[0] !== '{' && text[0] !== '[')) return text;
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch (_) { return text; }
  }

  function showDetail(res) {
    if (!res || !window.NMS.modal) return;

    const req = res.request || {};
    const rsp = res.response || {};
    const statusClass = res.ok ? 'ok' : 'err';

    window.NMS.modal.open('API test', `
      <div class="ep-detail">
        <div class="ep-block">
          <div class="ep-block-h">Request</div>
          <pre class="ep-req">${esc(req.method || 'GET')} ${esc(req.url || '')}</pre>
          <div class="ep-note">API key sent via ${esc(req.key_delivery || '')} — redacted above.</div>
        </div>

        <div class="ep-block">
          <div class="ep-block-h">Response
            <span class="ep-status ${statusClass}">HTTP ${esc(rsp.status != null ? rsp.status : '—')}</span>
            ${rsp.bytes != null ? `<span class="ep-bytes">${esc(rsp.bytes)} bytes${rsp.truncated ? ', truncated' : ''}</span>` : ''}
          </div>
          <pre class="ep-rsp">${esc(formatBody(rsp.body))}</pre>
        </div>
      </div>`);
  }

  async function runApiTest(endpointOid, btn, out) {
    const c = collect(document.getElementById('acBody'));

    const missing = !c.object ? 'Pick a device first.'
                  : (!c.auth_profile ? 'Pick an API Credential first.' : credentialProblem(c));
    if (missing) {
      out.innerHTML = `<div class="test-panel err"><div class="ts-note">${esc(missing)}</div></div>`;
      return;
    }

    btn.disabled = true;
    const tp = window.NMS.testPanel;
    out.innerHTML = tp.runningBody(['TLS connection', 'API key generation', 'Endpoint response']);
    const run = tp.attachElapsed(out);

    let res;
    try {
      const payload = testPayload(c);
      payload.api_type = endpointApiType(endpointOid);
      payload.endpoint = endpointPath(endpointOid, encodeURIComponent);
      payload.params = [];
      res = await runDeviceTest('/api/connector/endpoint-test', payload);
    } catch (e) {
      run.stop();
      btn.disabled = false;
      out.innerHTML = `<div class="test-panel err"><div class="ts-note">${esc(e.message)}</div></div>`;
      return;
    }

    const secs = run.stop();
    btn.disabled = false;
    const steps = res.steps || {};
    out.innerHTML = `<div class="test-panel ${res.ok ? 'ok' : 'err'}">
        ${stepRow('TLS connection', steps.tls)}
        ${stepRow('API key generation', steps.auth)}
        ${stepRow('Endpoint response', steps.endpoint)}
        <div class="ts-note">Completed in ${secs.toFixed(1)}s.</div>
        ${trustPrompt(res, c)}
        ${res.request ? `<div class="ts-more"><button class="btn-sm" data-detail type="button">View request / response</button></div>` : ''}
      </div>`;

    out.querySelector('[data-trust-fp]')?.addEventListener('click', (e) => {
      const b = e.currentTarget;
      window.NMS.devices.pinFingerprint(b.dataset.device, b.dataset.fp);
      b.outerHTML = '<span class="fp-trusted">Pinned — run the test again.</span>';
    });
    out.querySelector('[data-detail]')?.addEventListener('click', () => showDetail(res));

    if (res.request && out.isConnected) showDetail(res);
  }

  function wireRows(scope) {
    scope.querySelectorAll('[data-edit]').forEach(b =>
      b.addEventListener('click', () => openEditor(+b.dataset.edit)));
    scope.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => {
      state.connectors.splice(+b.dataset.del, 1); stage(); render();
    }));
    scope.querySelectorAll('[data-ep]').forEach(cell => {
      cell.addEventListener('mouseenter', () => showEpPop(cell));
      cell.addEventListener('mouseleave', hideEpPop);
    });
    hideEpPop();
  }

  function wire() {
    table.mount(document.getElementById('acTable'), state.connectors);
  }

  const connectorRefresh = async () => { await load(); render(); };

  function activate() {
    render();
    window.NMS.onRefresh(connectorRefresh);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await load();
    if (activeTab() === 'api-connector') activate();
    document.dispatchEvent(new Event('nms:connectors-ready'));
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === 'api-connector') activate();
  });

  document.addEventListener('nms:devices-ready', () => { if (activeTab() === 'api-connector') render(); });
  document.addEventListener('nms:sites-ready', () => { if (activeTab() === 'api-connector') render(); });
  document.addEventListener('nms:api-keys-ready', () => { if (activeTab() === 'api-connector') render(); });
  document.addEventListener('nms:endpoints-ready', () => { if (activeTab() === 'api-connector') render(); });
})();
