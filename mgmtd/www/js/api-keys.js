(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const DRAFT_KEY = 'api_credentials';
  const SECRET_KEY = 'api_key_secrets';

  const { esc, newUuid } = window.NMS.utils;

  const CREDENTIALS = {
    ngfw: {
      supported: true,
      keygenHint: '/api/?type=keygen',
      fields: [
        ['username', 'Username', 'text', 'svc-pretzel'],
        ['password', 'Password', 'password', ''],
      ],
    },
    sase: {
      supported: true,
      hostEndpoint: true,
      keygenHint: 'auth.apps.paloaltonetworks.com/oauth2/access_token',
      fields: [
        ['username', 'Client ID', 'text', 'service account client id'],
        ['password', 'Client Secret', 'password', ''],
      ],
    },
  };
  const credSpec = (deviceType) => CREDENTIALS[deviceType] || CREDENTIALS.ngfw;

  const SASE_INTERVAL_MIN = 1;
  const SASE_INTERVAL_MAX = 10;
  const SASE_INTERVAL_DEFAULT = 5;

  const refreshPolicy = (spec) => spec.hostEndpoint
    ? { mode: 'auto', fixed: true, min: SASE_INTERVAL_MIN, max: SASE_INTERVAL_MAX,
        deflt: SASE_INTERVAL_DEFAULT }
    : { mode: 'manual', fixed: true };

  const clampInterval = (v, pol) => {
    if (!pol.max) return 0;
    const n = Number(v);
    if (!(n > 0)) return pol.deflt;
    return Math.min(pol.max, Math.max(pol.min, Math.round(n)));
  };

  const KEY_MASK = '••••••••••••••••';

  const state = { keys: [] };
  let deployed = [];
  let editIdx = null;
  let draftOid = null;
  let draftSite = '';

  let serverState = {};

  async function loadKeyState() {
    try {
      const r = await fetch('/api/connector/keys-state', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (r.ok) serverState = (await r.json()) || {};
    } catch (_) {  }
  }

  const secrets = {
    for: (oid) => {
      const srv = serverState[oid] || {};
      const local = window.NMS.draft.get(SECRET_KEY, {})[oid] || {};
      return {
        stored: !!srv.stored,
        has_credential: !!srv.has_credential,
        expires_at: srv.expires_at || null,
        last_test: srv.last_test || null,
        password: local.password,
      };
    },
    put(oid, vals) {
      const s = window.NMS.draft.get(SECRET_KEY, {});
      s[oid] = Object.assign(s[oid] || {}, vals);
      window.NMS.draft.set(SECRET_KEY, s);
    },
    drop(oid) {
      const s = window.NMS.draft.get(SECRET_KEY, {});
      delete s[oid];
      window.NMS.draft.set(SECRET_KEY, s);
    },
  };
  window.NMS.apiKeySecrets = secrets;

  function normalize(k) {
    return {
      oid: (typeof k.oid === 'string' && k.oid) ? k.oid : (k.uuid || k.id || newUuid()),
      name: k.name || '',
      description: k.description || '',
      device: k.device || '',
      endpoint: k.endpoint || '',
      username: k.username || '',
      refresh_mode: k.refresh_mode === 'auto' ? 'auto' : 'manual',
      refresh_interval_min: Number(k.refresh_interval_min) > 0 ? Number(k.refresh_interval_min) : 60,
    };
  }

  const blank = () => normalize({ endpoint: CREDENTIALS.ngfw.keygenHint });

  const stage = () => { window.NMS.draft.set(DRAFT_KEY, state.keys); refreshPending(); };
  const refreshPending = () => window.NMS.staging.refresh();

  async function load() {
    let next = [];
    try {
      const d = await window.NMS.utils.loadSettings();
      if (!d) return;
      const api = ((d.scopes || {}).pretzel || {}).connector || {};
      next = (Array.isArray(api.api_credentials) ? api.api_credentials : []).map(normalize);
    } catch (_) { next = []; }
    await loadKeyState();
    const staged = window.NMS.draft.get(DRAFT_KEY, null);
    deployed = next;
    state.keys = Array.isArray(staged) ? staged.map(normalize) : JSON.parse(JSON.stringify(deployed));
    refreshPending();
  }

  const commitPayload = () => [{ scope: 'pretzel', domain: 'connector', values: { api_credentials: state.keys } }];

  window.NMS.staging.register({
    key: DRAFT_KEY,
    dirty: () => JSON.stringify(state.keys) !== JSON.stringify(deployed),
    payload: commitPayload,
    before: () => ({ api_credentials: deployed }),
    after: () => ({ api_credentials: state.keys }),
    onPublished() {
      deployed = JSON.parse(JSON.stringify(state.keys));
      window.NMS.draft.clear(DRAFT_KEY);
    },
    revert() {
      state.keys = JSON.parse(JSON.stringify(deployed));
      window.NMS.draft.clear(DRAFT_KEY);
      window.NMS.draft.clear(SECRET_KEY);
    },
    problems() {
      const devices = (window.NMS.devices && window.NMS.devices.list()) || [];
      return state.keys
        .filter(k => !k.device || !devices.some(d => d.oid === k.device))
        .map(k => `API Credential "${k.name}" is bound to a device that does not exist.`);
    },
  });

  window.NMS.apiKeys = {
    list: () => state.keys.map(k => ({ oid: k.oid, name: k.name, device: k.device })),
    byOid: (oid) => state.keys.find(k => k.oid === oid) || null,
    label: (oid) => {
      const k = state.keys.find(x => x.oid === oid);
      return k ? k.name : null;
    },
    hasKey: (oid) => !!secrets.for(oid).stored,
  };

  const deviceOf = (k) => (window.NMS.devices && window.NMS.devices.byOid(k.device)) || null;
  const devices = () => (window.NMS.devices && window.NMS.devices.list()) || [];

  function endpointCell(k) {
    const dev = deviceOf(k);
    const spec = credSpec(dev ? dev.device_type : 'ngfw');
    const ep = k.endpoint || spec.keygenHint || '';
    return ep ? `<span class="ep-path" title="${esc(ep)}">${esc(ep)}</span>` : '<span class="muted">—</span>';
  }

  function credCell(k) {
    const st = secrets.for(k.oid);
    const user = k.username
      ? `<div class="cell-clip" title="${esc(k.username)}">${esc(k.username)}</div>`
      : '<span class="muted">—</span>';
    return user + ((st.has_credential || st.password) ? '<div class="cred-pw">*****</div>' : '');
  }
  const sites = () => (window.NMS.sites && window.NMS.sites.list()) || [];
  const siteName = (oid) => (window.NMS.sites && window.NMS.sites.label(oid)) || '';

  function deviceOptsForSite(siteOid, selectedOid) {
    if (!siteOid) return '<option value="">— select a site first —</option>';
    const inSite = devices().filter(d => d.site === siteOid);
    if (!inSite.length) return '<option value="">— no devices in this site —</option>';
    return (selectedOid ? [] : ['<option value="">— select a device —</option>']).concat(
      inSite.map(d => `<option value="${esc(d.oid)}" ${d.oid === selectedOid ? 'selected' : ''}>${
        esc(d.name || d.target)} (${esc(window.NMS.devices.typeLabel(d.device_type))})</option>`)
    ).join('');
  }

  function deviceCell(k) {
    const d = deviceOf(k);
    if (!d) return `<span class="ref-missing" title="Device ${esc(k.device)} no longer exists">missing</span>`;
    return `<div class="cell-name">${esc(d.name) || esc(d.target)}</div>
            <div class="cell-sub">${esc(window.NMS.devices.typeLabel(d.device_type))} · ${esc(d.target)}</div>`;
  }

  function keyCell(k) {
    const st = secrets.for(k.oid);
    if (!st.stored) return `<span class="muted">not generated</span>`;
    return `<span title="Encrypted on the appliance; never sent to the browser">stored</span>`;
  }

  const parseTs = (s) => window.NMS.utils.parseTs(s);

  const EXPIRY_TIERS = [
    { ms:  1 * 60000, label: '1m',  cls: 'st-fail' },
    { ms:  5 * 60000, label: '5m',  cls: 'st-warn' },
    { ms: 10 * 60000, label: '10m', cls: 'st-warn' },
    { ms: 15 * 60000, label: '15m', cls: 'st-ok'   },
  ];

  function expiryCell(k) {
    const st = secrets.for(k.oid);
    if (!st.stored) return `<span class="muted">—</span>`;
    if (!st.expires_at) {
      return `<span class="st-never" title="No API key lifetime set on the device">no</span>`;
    }
    const when = parseTs(st.expires_at);
    if (!when) return `<span class="st-never" title="${esc(st.expires_at)}">unknown</span>`;
    const left = when.getTime() - Date.now();
    const at = esc(window.NMS.utils.fmtTs(when));
    if (left <= 0) return `<span class="st-fail" title="${at}">expired</span>`;

    const tier = EXPIRY_TIERS.find(t => left <= t.ms);
    if (tier) return `<span class="${tier.cls}" title="Expires ${at}">${tier.label}</span>`;

    const days = Math.floor(left / 86400000);
    return `<span class="${days <= 7 ? 'st-warn' : 'st-ok'}" title="Expires ${at}">${
      days > 0 ? days + 'd left' : Math.floor(left / 3600000) + 'h left'}</span>`;
  }

  function refreshCell(k) {
    return k.refresh_mode === 'auto'
      ? `<span class="st-ok" title="Re-issued automatically">auto · ${esc(k.refresh_interval_min || 60)}m</span>`
      : `<span class="muted" title="Re-issued on Test">manual</span>`;
  }

  function statusCell(k) {
    const st = secrets.for(k.oid);
    if (!st.stored) return `<span class="st-never">no token</span>`;
    const when = parseTs(st.expires_at);
    if (when && when.getTime() <= Date.now())
      return `<span class="st-fail" title="${esc(window.NMS.utils.fmtTs(when))}">invalid (expired)</span>`;
    return `<span class="st-ok">valid</span>`;
  }

  const EXPIRY_TICK_MS = 60000;
  let expiryTimer = null;

  function paintExpiry() {
    document.querySelectorAll('#contentBody [data-expiry-oid]').forEach(td => {
      const k = state.keys.find(x => x.oid === td.dataset.expiryOid);
      if (k) td.innerHTML = expiryCell(k);
    });
  }

  function stopExpiryTicker() {
    if (expiryTimer) clearInterval(expiryTimer);
    expiryTimer = null;
  }

  function startExpiryTicker() {
    stopExpiryTicker();
    expiryTimer = setInterval(async () => {
      const cells = document.querySelectorAll('#contentBody [data-expiry-oid]');
      if (activeTab() !== 'api-key' || !cells.length) { stopExpiryTicker(); return; }
      const anyExpired = Array.from(cells).some(td => {
        const when = parseTs(secrets.for(td.dataset.expiryOid).expires_at);
        return when && when.getTime() <= Date.now();
      });
      if (anyExpired) await loadKeyState();
      paintExpiry();
    }, EXPIRY_TICK_MS);
  }

  const siteText = (k) => { const d = deviceOf(k); return d ? (siteName(d.site) || '') : ''; };
  const deviceText = (k) => {
    const d = deviceOf(k);
    if (!d) return k.device ? 'missing' : '';
    return [d.name || d.target, window.NMS.devices.typeLabel(d.device_type), d.target]
      .filter(Boolean).join(' ');
  };
  const endpointText = (k) => {
    const dev = deviceOf(k);
    return k.endpoint || credSpec(dev ? dev.device_type : 'ngfw').keygenHint || '';
  };
  const keyText = (k) => (secrets.for(k.oid).stored ? 'stored' : 'not generated');
  const refreshText = (k) => (k.refresh_mode === 'auto' ? 'auto' : 'manual');
  const refreshRank = (k) =>
    (k.refresh_mode === 'auto' ? (Number(k.refresh_interval_min) || 60) : Number.MAX_SAFE_INTEGER);

  const statusText = (k) => {
    const st = secrets.for(k.oid);
    if (!st.stored) return 'no token';
    const when = parseTs(st.expires_at);
    return (when && when.getTime() <= Date.now()) ? 'invalid (expired)' : 'valid';
  };

  function expiryText(k) {
    const st = secrets.for(k.oid);
    if (!st.stored) return '';
    if (!st.expires_at) return 'no';
    const when = parseTs(st.expires_at);
    if (!when) return 'unknown';
    const left = when.getTime() - Date.now();
    if (left <= 0) return 'expired';
    const tier = EXPIRY_TIERS.find(t => left <= t.ms);
    if (tier) return tier.label;
    const days = Math.floor(left / 86400000);
    return days > 0 ? days + 'd left' : Math.floor(left / 3600000) + 'h left';
  }

  function expiryRank(k) {
    const st = secrets.for(k.oid);
    if (!st.stored) return '';
    if (!st.expires_at) return Number.MAX_SAFE_INTEGER;
    const when = parseTs(st.expires_at);
    return when ? when.getTime() : Number.MAX_SAFE_INTEGER - 1;
  }

  const table = window.NMS.table.create({
    id: 'cfg.api-keys',
    tableClass: 'cfg-table-apikey',
    searchPlaceholder: 'Search credentials…',
    empty: `<div class="cfg-empty">No API credentials yet — click <b>Add API Credential</b> to define one.</div>`,
    onRows: wireRows,
    group: { text: siteText, none: 'No site' },
    tools: () => {
      const ready = window.NMS.devices && window.NMS.devices.list().length;
      return `${ready ? ''
        : '<span class="tbl-note"><a href="settings?tab=devices">Add a device first</a>; a key belongs to one</span>'}
        <button class="btn-primary btn-sm" id="akAdd" ${ready ? '' : 'disabled'}>+ Add API Credential</button>`;
    },
    onTools: (el) => el.querySelector('#akAdd').addEventListener('click', () => openEditor(null)),
    columns: [
      { key: 'name', label: 'Name', cls: 'col-name', width: 15, filter: 'text',
        text: (k) => k.name,
        cell: (k) => `<div class="cell-name">${esc(k.name) || '<span class="muted">unnamed</span>'}</div>` },
      { key: 'device', label: 'Device', cls: 'col-device', width: 18, min: 120, filter: 'text',
        text: deviceText, cell: deviceCell },
      { key: 'endpoint', label: 'Endpoint', cls: 'col-ep', width: 15, min: 100, filter: 'text',
        text: endpointText, cell: endpointCell },
      { key: 'credential', label: 'Credential', cls: 'col-cred', width: 11, min: 90, filter: 'text',
        text: (k) => k.username, cell: credCell },
      { key: 'key', label: 'Key', cls: 'col-key', width: 9, min: 76, filter: 'enum',
        text: keyText, cell: keyCell },
      { key: 'expiry', label: 'Expiry', cls: 'col-expiry', width: 8, min: 76, filter: false,
        text: expiryText, sortValue: expiryRank,
        cell: (k) => `<span data-expiry-oid="${esc(k.oid)}">${expiryCell(k)}</span>` },
      { key: 'refresh', label: 'Refresh', cls: 'col-refresh', width: 9, min: 84, filter: 'enum',
        text: refreshText, sortValue: refreshRank, cell: refreshCell },
      { key: 'description', label: 'Description', cls: 'col-desc', width: 14, min: 84, filter: 'text',
        text: (k) => k.description },
      { key: 'status', label: 'Status', cls: 'col-status', width: 6, min: 108, filter: 'enum',
        text: statusText, cell: statusCell },
      { key: 'act', label: '', cls: 'col-act', fixed: 226, sort: false,
        cell: (k, i) => `
          <button class="btn-sm" data-test="${i}">Credential Test</button>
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
    if (!el || activeTab() !== 'api-key') { stopExpiryTicker(); return; }

    const devices = (window.NMS.devices && window.NMS.devices.list()) || [];

    el.innerHTML = `
      <div class="cfg-page">
        <div id="akTable"></div>

      </div>

      <div class="slideover-overlay" id="akOverlay"></div>
      <aside class="slideover" id="akPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="akTitle">Add API Credential</span>
          <button class="slideover-close" id="akClose">&times;</button>
        </div>
        <div class="slideover-body" id="akBody"></div>
        <div class="slideover-foot" id="akFoot"></div>
      </aside>

      <div class="test-result" id="akTestResult"></div>`;

    wire();
    startExpiryTicker();
  }

  function fieldRow(label, key, val, type, req) {
    return `<div class="field-row"><label${req ? ' class="req"' : ''}>${esc(label)}</label>
        <input type="${type === 'password' ? 'password' : 'text'}"${
          type === 'password' ? ' autocomplete="new-password"' : ''} data-f="${esc(key)}"
          value="${esc(val)}"/></div>`;
  }

  function editorForm(k) {
    const dev = devices().find(d => d.oid === k.device);
    const spec = credSpec(dev ? dev.device_type : 'ngfw');
    const pol = refreshPolicy(spec);
    const held = secrets.for(k.oid);

    const siteOpts = (draftSite ? [] : ['<option value="">— select a site —</option>']).concat(
      sites().map(s => `<option value="${esc(s.oid)}" ${draftSite === s.oid ? 'selected' : ''}>${esc(s.name)}</option>`)
    ).join('');

    const pwVal = (held.password || held.has_credential) ? KEY_MASK : '';

    const creds = spec.supported
      ? spec.fields.map(([f, label, type]) =>
          type === 'password' ? fieldRow(label, f, pwVal, type, true)
                              : fieldRow(label, f, k[f] || '', type, true)).join('')
      : `<p class="field-hint">${esc(spec.note || 'Not supported yet.')}</p>`;

    return `
      ${fieldRow('Name', 'name', k.name, 'text', true)}
      ${fieldRow('Description', 'description', k.description)}
      <div class="field-row"><label class="req">Site</label>
        <select data-sitesel>${siteOpts}</select></div>
      <div class="field-row"><label class="req">Device</label>
        <select data-f="device" data-devsel>${deviceOptsForSite(draftSite, k.device)}</select></div>

      <div class="editor-sec">KEY GENERATION</div>
      ${fieldRow(spec.hostEndpoint ? 'Token endpoint' : 'Endpoint', 'endpoint', k.endpoint, 'text', true)}

      <div class="editor-sec">CREDENTIAL</div>
      ${creds}

      <div class="editor-sec">REFRESH</div>
      <div class="field-row"><label>Mode</label>
        <input value="${pol.mode === 'auto' ? 'Auto' : 'Manual'}" disabled/></div>
      ${pol.max ? `
        <div class="field-row"><label class="req">Interval (min)</label>
          <input type="number" min="${pol.min}" max="${pol.max}" step="1"
                 data-f="refresh_interval_min"
                 value="${esc(String(clampInterval(k.refresh_interval_min, pol)))}"/></div>` : ''}
      <p class="field-hint">${spec.hostEndpoint
        ? `SASE keys expire after 15 minutes. ${pol.min}–${pol.max} minutes can be set.`
        : 'NGFW keys do not expire.'}</p>`;
  }

  function collect(body) {
    const g = (f) => {
      const el = body.querySelector(`[data-f="${f}"]`);
      return el ? el.value.trim() : '';
    };
    const device = g('device');
    const dev = devices().find(d => d.oid === device);
    const pol = refreshPolicy(credSpec(dev ? dev.device_type : 'ngfw'));

    const out = normalize({
      oid: draftOid,
      name: g('name'),
      description: g('description'),
      device,
      endpoint: g('endpoint'),
      username: g('username'),
      refresh_mode: pol.mode,
      refresh_interval_min: clampInterval(g('refresh_interval_min'), pol),
    });

    const pw = g('password');
    if (pw && pw !== KEY_MASK) secrets.put(draftOid, { password: pw });
    return out;
  }

  function openEditor(idx) {
    editIdx = idx;
    const k = idx == null ? blank() : normalize(JSON.parse(JSON.stringify(state.keys[idx])));
    draftOid = k.oid;
    draftSite = (deviceOf(k) || {}).site || '';
    document.getElementById('akTitle').textContent = idx == null ? 'Add API Credential' : 'Edit API Credential';
    document.getElementById('akBody').innerHTML = editorForm(k);
    document.getElementById('akFoot').innerHTML = `
      ${idx == null ? '' : '<button class="btn-sm btn-danger" id="akDelete">Delete</button>'}
      <span style="flex:1"></span>
      <button class="btn-sm" id="akCancel">Cancel</button>
      <button class="btn-primary btn-sm" id="akSave">Save</button>`;
    wireEditor();
    document.getElementById('akOverlay').classList.add('open');
    document.getElementById('akPanel').classList.add('open');
  }

  const closeEditor = () => {
    document.getElementById('akOverlay').classList.remove('open');
    document.getElementById('akPanel').classList.remove('open');
  };

  function wireEditor() {
    const body = document.getElementById('akBody');

    body.querySelector('[data-sitesel]')?.addEventListener('change', (e) => {
      draftSite = e.target.value;
      const k = collect(body);
      k.device = '';
      body.innerHTML = editorForm(k);
      wireEditor();
    });

    body.querySelector('[data-devsel]')?.addEventListener('change', () => {
      const k = collect(body);
      const dev = (window.NMS.devices && window.NMS.devices.byOid(k.device)) || null;
      const spec = credSpec(dev ? dev.device_type : 'ngfw');
      const fitsType = k.endpoint && (spec.hostEndpoint ? k.endpoint.indexOf('/') > 0 : k.endpoint[0] === '/');
      if (!fitsType) k.endpoint = spec.keygenHint || '';
      body.innerHTML = editorForm(k);
      wireEditor();
    });

    const pwEl = body.querySelector('[data-f="password"]');
    if (pwEl && pwEl.value === KEY_MASK) {
      const clear = () => { if (pwEl.value === KEY_MASK) pwEl.value = ''; };
      pwEl.addEventListener('focus', clear);
      pwEl.addEventListener('beforeinput', clear);
    }

    window.NMS.utils.enhanceSelects(body);

    document.getElementById('akCancel').onclick = closeEditor;
    document.getElementById('akClose').onclick = closeEditor;
    document.getElementById('akOverlay').onclick = closeEditor;

    const del = document.getElementById('akDelete');
    if (del) del.onclick = async () => { if (await removeKey(editIdx)) { closeEditor(); render(); } };

    document.getElementById('akSave').onclick = async () => {
      window.NMS.utils.clearEditorError(body);
      const k = collect(body);
      const dv = (window.NMS.devices && window.NMS.devices.byOid(k.device)) || null;
      const sp = credSpec(dv ? dv.device_type : 'ngfw');
      if (!k.name) return window.NMS.utils.editorError(body, 'Name is required.', 'name');
      if (!k.device)
        return window.NMS.utils.editorError(body, 'Select the device this key belongs to.', 'device');
      if (sp.hostEndpoint) {
        if (!k.endpoint || k.endpoint.indexOf('/') < 1)
          return window.NMS.utils.editorError(
            body, 'Token endpoint must be a host and a path.', 'endpoint');
      } else if (!k.endpoint || k.endpoint[0] !== '/') {
        return window.NMS.utils.editorError(body, 'Endpoint must be a path starting with /', 'endpoint');
      }

      const typed = secrets.for(k.oid).password;
      if (typed) {
        const btn = document.getElementById('akSave');
        if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
        try {
          const res = await storeCredential(k.oid, k.username, typed);
          if (!res.ok) { window.NMS.notice(res.message || 'The password could not be saved.'); return; }
          secrets.drop(k.oid);
          await loadKeyState();
        } catch (e) {
          window.NMS.notice(e.message || 'The password could not be saved.');
          return;
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
        }
      }

      if (editIdx == null) state.keys.push(k); else state.keys[editIdx] = k;
      stage();
      closeEditor(); render();
    };
  }

  const usedBy = (oid) =>
    (window.NMS.apiConnectors ? window.NMS.apiConnectors.usingCredential(oid) : []);

  async function removeKey(idx) {
    const k = state.keys[idx];
    const used = usedBy(k.oid);
    if (used.length)
    {
      const ok = await window.NMS.confirm({
        title: 'Remove API credential',
        message: `${used.length} connector${used.length > 1 ? 's' : ''} still reference this credential.`,
        detail: `${used.join(', ')} — they will show as missing until you point them somewhere else.`,
        confirmLabel: 'Remove anyway',
      });
      if (!ok)
        return false;
    }
    secrets.drop(k.oid);
    state.keys.splice(idx, 1);
    stage();
    return true;
  }

  const POLL_MS = 700;
  const POLL_LIMIT = 40;

  const storeCredential = (oid, username, password) =>
    window.NMS.utils.runConnectorTest('/api/connector/credential',
                                      { oid, secrets: { username, password } },
                                      { everyMs: 500, tries: 20,
                                        startError: 'could not save the password',
                                        timeoutError: 'saving the password timed out' });

  const runDeviceTest = (path, payload) =>
    window.NMS.utils.runConnectorTest(path, payload, { everyMs: POLL_MS, tries: POLL_LIMIT });

  const stepRow = (label, st) => window.NMS.testPanel.step(label, st);

  function keyBlock(res, isSase) {
    if (!res.key) return '';
    const label = isSase ? 'Access token' : 'API key';
    return `<div class="secret-box">
        <div class="secret-label">${esc(label)}
          <button class="btn-sm" id="akCopyKey" type="button">Copy</button></div>
        <code class="secret-val" id="akKeyVal">${esc(res.key)}</code>
        <div class="secret-note">Shown only here — the appliance keeps it sealed.${
          res.expires_at ? ` Expires ${esc(res.expires_at)}.` : ''}${
          res.used_stored_key ? ' This is the key already issued for this credential.' : ''}</div>
      </div>`;
  }

  async function runKeygenTest(idx) {
    const k = state.keys[idx];
    const dev = deviceOf(k);
    if (!dev) { window.NMS.notice('This key references a device that no longer exists.'); return; }

    const held = secrets.for(k.oid);
    const isSase = dev.device_type === 'sase';
    if (!held.password && !held.has_credential) {
      window.NMS.notice(isSase ? 'Enter the Client Secret first — edit the key and save it.'
                   : 'Enter the password first — edit the key and save it.');
      return;
    }

    const modal = window.NMS.modal;
    const body = (inner) => `<div class="test-panel-wrap">${inner}</div>`;
    const step1 = isSase ? 'Connect to auth server' : 'TLS connection';
    const step2 = isSase ? 'Token issuance' : 'API key generation';
    const run = window.NMS.testPanel.start('API Key Generation Test', [step1, step2],
      isSase ? 'Exchanging the client credentials for a token.'
             : 'Contacting the device and requesting an API key.');

    let res;
    try {
      res = await runDeviceTest('/api/connector/keygen-test', {
        oid: k.oid,
        target: dev.target,
        device_type: dev.device_type,
        fingerprint: dev.fingerprint,
        endpoint: k.endpoint,
        secrets: { username: k.username, password: held.password || '' },
        stored_credential: !!held.has_credential,
      });
    } catch (e) {
      run.stop();
      render();
      modal.open('API Key Generation Test', body(`<div class="test-panel err"><div class="ts-note">${esc(e.message)}</div></div>`));
      return;
    }

    const secs = run.stop();
    const steps = res.steps || {};

    const trust = (!isSase && res.fingerprint && !res.fingerprint_trusted)
      ? `<div class="fp-prompt">
           <div class="fp-warn">Certificate is not trusted yet (self-signed)</div>
           <code class="fp-val">${esc(res.fingerprint)}</code>
           <div class="fp-sub">${esc(res.cert_subject || '')}</div>
           <button class="btn-sm btn-primary" id="akTrustFp">Trust this certificate</button>
         </div>`
      : '';

    await loadKeyState();

    modal.open('API Key Generation Test', body(`
      <div class="test-panel ${res.ok ? 'ok' : 'err'}">
        ${stepRow(step1, steps.tls)}
        ${stepRow(step2, steps.auth)}
        ${trust}
        <div class="ts-note">Completed in ${secs.toFixed(1)}s.</div>
        ${keyBlock(res, isSase)}
      </div>`));

    document.getElementById('akTrustFp')?.addEventListener('click', (e) => {
      window.NMS.devices.pinFingerprint(dev.oid, res.fingerprint);
      e.currentTarget.outerHTML = '<span class="fp-trusted">Pinned to the device — run the test again.</span>';
    });

    document.getElementById('akCopyKey')?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      navigator.clipboard?.writeText(res.key)
        .then(() => { btn.textContent = 'Copied'; })
        .catch(() => { btn.textContent = 'Copy failed'; });
    });

    render();
  }

  function wireRows(scope) {
    scope.querySelectorAll('[data-edit]').forEach(b =>
      b.addEventListener('click', () => openEditor(+b.dataset.edit)));
    scope.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
      if (await removeKey(+b.dataset.del)) render();
    }));
    scope.querySelectorAll('[data-test]').forEach(b =>
      b.addEventListener('click', () => runKeygenTest(+b.dataset.test)));
  }

  function wire() {
    table.mount(document.getElementById('akTable'), state.keys);
  }

  const keysRefresh = async () => { await load(); render(); };

  function activate() {
    render();
    window.NMS.onRefresh(keysRefresh);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await load();
    if (activeTab() === 'api-key') activate();
    document.dispatchEvent(new Event('nms:api-keys-ready'));
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === 'api-key') activate();
  });

  document.addEventListener('nms:devices-ready', () => { if (activeTab() === 'api-key') render(); });
  document.addEventListener('nms:sites-ready', () => { if (activeTab() === 'api-key') render(); });
  document.addEventListener('nms:connectors-ready', () => { if (activeTab() === 'api-key') render(); });
})();
