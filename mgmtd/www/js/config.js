(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const DRAFT_KEY = 'devices';

  const { esc, newUuid } = window.NMS.utils;

  const DEVICE_TYPES = [
    ['ngfw', 'NGFW', ['ip', 'fqdn']],
    ['sase', 'SASE', ['tenant']],
  ];
  const typeRow = (t) => DEVICE_TYPES.find(([k]) => k === t) || DEVICE_TYPES[0];
  const typeLabel = (t) => typeRow(t)[1];

  const PORT_HINT = 'Port 443 is used if omitted — enter 4443 when GlobalProtect shares the interface.';
  const ACCESS_TYPES = {
    ip:     { label: 'IP:Port',   hint: `Management IP address, e.g. 192.168.0.10:4443. ${PORT_HINT}` },
    fqdn:   { label: 'FQDN',      hint: `Management host name, e.g. fw.example.com:4443. ${PORT_HINT}` },
    tenant: { label: 'Tenant ID', hint: '' },
  };

  function splitTarget(target) {
    const parts = String(target || '').split(':');
    return parts.length === 2 ? { host: parts[0], port: parts[1] } : { host: target || '', port: null };
  }
  const isIp = (host) => host.split(':').length > 2 ||
    (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.split('.').every(n => Number(n) <= 255));
  const isHostName = (host) =>
    /^(?!-)[a-z0-9_-]+(?<!-)(\.(?!-)[a-z0-9_-]+(?<!-))*$/i.test(host) && !/(^|\.)\d+$/.test(host);

  function accessOf(d) {
    if (d.device_type === 'sase') return 'tenant';
    return isHostName(splitTarget(d.target).host) ? 'fqdn' : 'ip';
  }

  function targetError(d, access) {
    if (!d.target) return `${ACCESS_TYPES[access].label} is required.`;
    if (access === 'tenant') return '';
    if (/[\s/]/.test(d.target)) return 'Enter only the address — no https:// or path.';
    const { host, port } = splitTarget(d.target);
    if (access === 'ip' && !isIp(host))
      return 'That is not an IP address — correct it, or set Access Type to FQDN.';
    if (access === 'fqdn' && isIp(host))
      return 'That is an IP address — set Access Type to IP:Port.';
    if (access === 'fqdn' && !isHostName(host)) return 'That is not a valid host name.';
    if (port !== null && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))
      return 'The port must be a number from 1 to 65535.';
    return '';
  }

  const state = { devices: [] };
  let deployed = [];
  let editIdx = null;
  let draftOid = null;
  let draftFingerprint = '';
  let draftAccess = 'ip';
  let draftApiKey = '';
  let keyStored = {};

  const stage = () => { window.NMS.draft.set(DRAFT_KEY, state.devices); refreshPending(); };
  const refreshPending = () => window.NMS.staging.refresh();

  function normalize(d) {
    let deviceType = d.device_type;
    if (deviceType === 'prisma_access') deviceType = 'sase';
    if (!DEVICE_TYPES.some(([k]) => k === deviceType)) {
      const legacyTenant = (d.platform || d.access) === 'tenant' || d.type === 'sase' || d.type === 'saas';
      deviceType = legacyTenant ? 'sase' : 'ngfw';
    }
    const out = {
      oid: (typeof d.oid === 'string' && d.oid) ? d.oid : (d.uuid || d.id || newUuid()),
      name: d.name || '',
      description: d.description || '',
      site: d.site || '',
      device_type: deviceType,
      target: d.target || '',
      fingerprint: d.fingerprint || '',
    };
    const health = (d.health && typeof d.health === 'object')
      ? { url: d.health.url || '', body: d.health.body || '' } : { url: '', body: '' };
    if (deviceType === 'sase' || health.url) out.health = health;
    return out;
  }

  const blank = () => normalize({ device_type: 'ngfw' });

  async function loadKeyState() {
    try {
      const r = await fetch('/api/connector/keys-state',
        { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!r.ok) return;
      const d = await r.json();
      const next = {};
      Object.keys(d || {}).forEach((oid) => {
        if (d[oid] && d[oid].kind === 'sase_device' && d[oid].stored) next[oid] = true;
      });
      keyStored = next;
    } catch (_) {  }
  }

  async function load() {
    await loadKeyState();
    try {
      const d = await window.NMS.utils.loadSettings();
      if (!d) return;
      const site = ((d.scopes || {}).pretzel || {}).site || {};
      const ngfw = (Array.isArray(site.ngfw_devices) ? site.ngfw_devices : [])
        .map(x => normalize(Object.assign({}, x, { device_type: 'ngfw' })));
      const sase = (Array.isArray(site.sase_devices) ? site.sase_devices : [])
        .map(x => normalize(Object.assign({}, x, { device_type: 'sase' })));
      deployed = ngfw.concat(sase);
    } catch (_) { deployed = []; }
    const staged = window.NMS.draft.get(DRAFT_KEY, null);
    state.devices = Array.isArray(staged) ? staged.map(normalize)
                                          : JSON.parse(JSON.stringify(deployed));
    refreshPending();
  }

  function splitForConfig(list) {
    const ngfw_devices = [], sase_devices = [];
    list.forEach(function (d) {
      const base = { oid: d.oid, name: d.name, description: d.description, site: d.site, target: d.target };
      if (d.device_type === 'sase') sase_devices.push(Object.assign(base, { health: d.health || { url: '', body: '' } }));
      else ngfw_devices.push(Object.assign(base, { fingerprint: d.fingerprint || '' }));
    });
    return { ngfw_devices: ngfw_devices, sase_devices: sase_devices };
  }

  const commitPayload = () => [{ scope: 'pretzel', domain: 'site', values: splitForConfig(state.devices) }];

  function siteText(d) {
    if (!d.site) return '';
    return (window.NMS.sites && window.NMS.sites.label(d.site)) || 'Deleted site';
  }

  const table = window.NMS.table.create({
    id: 'cfg.devices',
    tableClass: 'cfg-table-device',
    searchPlaceholder: 'Search devices…',
    empty: `<div class="cfg-empty">No devices yet — click <b>Add Device</b> to define one.</div>`,
    onRows: wireRows,
    group: { text: siteText, none: 'No site' },
    tools: () => `${window.NMS.sites && window.NMS.sites.list().length ? ''
      : '<span class="tbl-note"><a href="settings?tab=sites">Create a site first</a> so devices can belong to one</span>'}
      <button class="btn-primary btn-sm" id="devAdd">+ Add Device</button>`,
    onTools: (el) => el.querySelector('#devAdd').addEventListener('click', () => openEditor(null)),
    columns: [
      { key: 'name', label: 'Name', cls: 'col-name', width: 20, filter: 'text',
        text: (d) => d.name,
        cell: (d) => `<div class="cell-name">${esc(d.name) || '<span class="muted">—</span>'}</div>` },
      { key: 'device_type', label: 'Device Type', cls: 'col-type', width: 11, min: 90, filter: 'enum',
        text: (d) => typeLabel(d.device_type) },
      { key: 'access_type', label: 'Access Type', cls: 'col-access', width: 14, min: 110, filter: 'enum',
        text: (d) => ACCESS_TYPES[accessOf(d)].label },
      { key: 'target', label: 'Access Identifier', cls: 'col-endpoint', width: 20, min: 120, filter: 'text',
        text: (d) => d.target },
      { key: 'description', label: 'Description', cls: 'col-desc', width: 22, filter: 'text',
        text: (d) => d.description },
      { key: 'act', label: '', cls: 'col-act', fixed: 250, sort: false,
        cell: (d, i) => `
          ${d.device_type === 'sase'
            ? `<button class="btn-sm" data-satest="${i}" title="Run the infrastructure check">Infrastructure Test</button>`
            : ''}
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
    if (!el || activeTab() !== 'devices') return;

    el.innerHTML = `
      <div class="cfg-page">
        <div id="devTable"></div>
      </div>

      <div class="slideover-overlay" id="devOverlay"></div>
      <aside class="slideover" id="devPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="devTitle">Add Device</span>
          <button class="slideover-close" id="devClose">&times;</button>
        </div>
        <div class="slideover-body" id="devBody"></div>
        <div class="slideover-foot" id="devFoot"></div>
      </aside>`;

    wire();
  }

  function fieldRow(label, key, val, req) {
    return `<div class="field-row"><label${req ? ' class="req"' : ''}>${esc(label)}</label>
      <input data-f="${esc(key)}" value="${esc(val)}"/></div>`;
  }

  function editorForm(d) {
    const typeOpts = DEVICE_TYPES.map(([k, label]) =>
      `<option value="${esc(k)}" ${d.device_type === k ? 'selected' : ''}>${esc(label)}</option>`).join('');

    const accessOpts = typeRow(d.device_type)[2].map((k) =>
      `<option value="${k}" ${draftAccess === k ? 'selected' : ''}>${esc(ACCESS_TYPES[k].label)}</option>`).join('');
    const access = ACCESS_TYPES[draftAccess];

    const sites = (window.NMS.sites && window.NMS.sites.list()) || [];
    const siteOpts = (d.site ? [] : ['<option value="">— none —</option>']).concat(
      sites.map(s => `<option value="${esc(s.oid)}" ${d.site === s.oid ? 'selected' : ''}>${esc(s.name)}</option>`)
    ).join('');

    return `
      ${fieldRow('Name', 'name', d.name, true)}
      ${fieldRow('Description', 'description', d.description)}
      <div class="field-row"><label class="req">Site</label>
        <select data-f="site">${siteOpts}</select></div>
      ${sites.length ? '' :
        `<p class="field-hint"><a href="settings?tab=sites">Create a site first</a> to place this device.</p>`}

      <div class="editor-sec">ACCESS</div>
      <div class="field-row"><label class="req">Device Type</label>
        <select data-f="device_type" data-typesel>${typeOpts}</select></div>
      <div class="field-row"><label class="req">Access Type</label>
        <select data-accesssel>${accessOpts}</select></div>
      ${fieldRow(access.label, 'target', d.target, true)}
      ${access.hint ? `<p class="field-hint">${esc(access.hint)}</p>` : ''}
      ${d.device_type === 'sase' ? healthSection(d, d.health || {}) : ngfwStatusSection(d)}`;
  }

  function ngfwStatusSection(d) {
    return `
      <div class="editor-sec">STATUS &amp; CERTIFICATE</div>
      <div class="field-row"><label class="req">TLS certificate</label>
        ${d.fingerprint
          ? `<div class="fp-box"><div class="fp-label">Pinned (SHA-256)</div>
               <code class="fp-val">${esc(d.fingerprint)}</code>
               <!-- Both acts on the pin, on one line and beside the thing they act on. Re-pin
                    first: it is the ordinary one, and Clear is the one that throws something
                    away. -->
               <div class="fp-acts">
                 <button class="btn-sm" id="devCertProbe" type="button">Re-pin certificate</button>
                 <button class="btn-sm btn-danger" id="devUnpin" type="button">Clear pin</button>
               </div></div>`
          : `<div class="fp-box is-unset"><span class="fp-unset">Not pinned</span></div>`}
      </div>
      ${d.fingerprint ? '' : `<div class="field-row"><label></label>
        <button class="btn-sm btn-primary" id="devCertProbe" type="button">Pin certificate</button></div>`}
      <div id="devCertResult" class="field-hint" style="min-height:18px"></div>`;
  }

  const KEY_MASK = '••••••••••••••••';

  function readonlyRow(label, key, val, mono) {
    return `<div class="field-row"><label>${esc(label)}</label>
      <input ${key ? `data-f="${esc(key)}"` : ''} class="${mono ? 'mono-val' : ''}" readonly
             value="${esc(val)}"/></div>`;
  }

  function healthSection(d, health) {
    const keyState = draftApiKey
      ? { val: KEY_MASK, hint: 'read from the command — saved when you press Save' }
      : keyStored[d.oid]
        ? { val: KEY_MASK, hint: 'stored on the appliance (sealed)' }
        : { val: '', hint: '' };

    return `
      <div class="editor-sec">SASE INFRASTRUCTURE CHECK</div>

      <div class="field-row"><label class="req">Copy API Command</label>
        <textarea data-f="paste_cmd" rows="3" spellcheck="false" autocomplete="off"></textarea></div>
      <div class="field-row"><label></label>
        <button class="btn-sm${health.url ? '' : ' btn-primary'}" id="devParseCmd" type="button">Read from command</button></div>
      <div id="devParseResult" class="field-hint" style="min-height:16px"></div>

      ${readonlyRow('Infrastructure URL', 'health_url', health.url || '', true)}
      <div class="field-row"><label>API key</label>
        <input class="mono-val" readonly value="${esc(keyState.val)}"/></div>
      ${keyState.hint ? `<p class="field-hint" style="margin-top:-6px">${esc(keyState.hint)}</p>` : ''}
      ${readonlyRow('Request body', 'health_body', health.body || '', true)}`;
  }

  const runSaseTest = (payload) =>
    window.NMS.utils.runConnectorTest('/api/connector/sase-test', payload,
                                      { everyMs: 1000, tries: 30,
                                        startError: 'could not start the test',
                                        timeoutError: 'the test timed out' });

  const DEFAULT_PROBE_BODY = '{"serviceType":"all","addrType":"all","location":"all"}';

  function prismaCommandError(cmd, p) {
    if (!cmd.trim()) return 'Paste the command first.';
    if (!p.url) return 'No https URL in that command.';
    if (!/^https:\/\//i.test(p.url)) return 'The URL must be https.';
    if (!/getPrismaAccessIP/i.test(p.url))
      return 'That URL is not a getPrismaAccessIP endpoint — copy the infrastructure command.';
    if (!p.apiKey) return 'No header-api-key in that command.';
    return '';
  }

  function parsePrismaCommand(cmd) {
    const url = (cmd.match(/https:\/\/[^\s"']+/) || [''])[0];
    const apiKey = (cmd.match(/header-api-key:\s*([^\s"']+)/i) || [, ''])[1];
    let body = '';
    const m = cmd.match(/-d\s+'([^']*)'/) || cmd.match(/-d\s+"([^"]*)"/) ||
              cmd.match(/--data(?:-raw)?\s+'([^']*)'/) || cmd.match(/--data(?:-raw)?\s+"([^"]*)"/);
    if (m) body = m[1];
    else if (/(?:-d|--data(?:-raw)?)\s+@/.test(cmd)) body = DEFAULT_PROBE_BODY;
    return { url, apiKey, body };
  }

  const saveApiKey = (oid, apiKey) =>
    window.NMS.utils.runConnectorTest('/api/connector/sase-key', { oid, api_key: apiKey },
                                      { everyMs: 500, tries: 20,
                                        startError: 'could not save the api-key',
                                        timeoutError: 'saving the api-key timed out' });

  const runTlsProbe = (payload) =>
    window.NMS.utils.runConnectorTest('/api/connector/tls-probe', payload,
                                      { everyMs: 1000, tries: 30,
                                        startError: 'could not start the probe',
                                        timeoutError: 'the probe timed out' });

  function collectForm(body) {
    const g = (k) => {
      const e = body.querySelector(`[data-f="${k}"]`);
      return e ? (e.type === 'checkbox' ? e.checked : e.value.trim()) : undefined;
    };
    const prev = editIdx == null ? null : state.devices[editIdx];
    return normalize({
      oid: draftOid,
      name: g('name'),
      description: g('description'),
      site: g('site'),
      device_type: g('device_type'),
      target: g('target'),
      fingerprint: draftFingerprint,
      health: (g('health_url') !== undefined || g('health_body') !== undefined)
        ? { url: g('health_url') || '', body: g('health_body') || '' } : (prev ? prev.health : undefined),
    });
  }

  function paintEditor(d) {
    const body = document.getElementById('devBody');
    if (!body) return;
    body.innerHTML = editorForm(d);
    window.NMS.utils.enhanceSelects(body);
  }

  function openEditor(idx) {
    editIdx = idx;
    const d = idx == null ? blank() : normalize(JSON.parse(JSON.stringify(state.devices[idx])));
    draftOid = d.oid;
    draftFingerprint = d.fingerprint || '';
    draftAccess = accessOf(d);
    draftApiKey = '';
    document.getElementById('devTitle').textContent = idx == null ? 'Add Device' : 'Edit Device';
    paintEditor(d);
    document.getElementById('devFoot').innerHTML = `
      ${idx == null ? '' : '<button class="btn-sm btn-danger" id="devDelete">Delete</button>'}
      <span style="flex:1"></span>
      <button class="btn-sm" id="devCancel">Cancel</button>
      <button class="btn-primary btn-sm" id="devSave">Save</button>`;
    wireEditor();
    document.getElementById('devOverlay').classList.add('open');
    document.getElementById('devPanel').classList.add('open');
  }

  const closeEditor = () => {
    document.getElementById('devOverlay').classList.remove('open');
    document.getElementById('devPanel').classList.remove('open');
  };

  function referenceCount(oid) {
    const keys = (window.NMS.apiKeys && window.NMS.apiKeys.list()) || [];
    return keys.filter(k => k.device === oid).length;
  }

  async function removeDevice(idx) {
    const d = state.devices[idx];
    const used = referenceCount(d.oid);
    if (used)
    {
      const ok = await window.NMS.confirm({
        title: 'Remove device',
        message: `${used} API credential${used > 1 ? 's' : ''} reference this device.`,
        detail: 'They will show as missing until you point them at another device.',
        confirmLabel: 'Remove anyway',
      });
      if (!ok)
        return false;
    }
    state.devices.splice(idx, 1);
    stage();
    return true;
  }

  function wireEditor() {
    const body = document.getElementById('devBody');

    body.querySelector('[data-typesel]')?.addEventListener('change', () => {
      const d = collectForm(body);
      draftAccess = accessOf(d);
      paintEditor(d);
      wireEditor();
    });
    body.querySelector('[data-accesssel]')?.addEventListener('change', (e) => {
      draftAccess = e.target.value;
      paintEditor(collectForm(body));
      wireEditor();
    });

    document.getElementById('devUnpin')?.addEventListener('click', () => {
      draftFingerprint = '';
      const d = collectForm(body);
      if (editIdx != null) { state.devices[editIdx].fingerprint = ''; stage(); }
      paintEditor(d);
      wireEditor();
    });

    document.getElementById('devParseCmd')?.addEventListener('click', () => {
      const out = document.getElementById('devParseResult');
      const cmd = body.querySelector('[data-f="paste_cmd"]')?.value || '';
      const p = parsePrismaCommand(cmd);
      const err = prismaCommandError(cmd, p);
      if (err) {
        out.innerHTML = `<span style="color:var(--text-danger,#c33)">${esc(err)}</span>`;
        return;
      }
      const d = collectForm(body);
      d.health = { url: p.url || (d.health && d.health.url) || '', body: p.body || (d.health && d.health.body) || '' };
      if (p.apiKey) draftApiKey = p.apiKey;
      paintEditor(d);
      wireEditor();
      const got = [p.url ? 'URL' : '', p.apiKey ? 'api-key' : '', p.body ? 'body' : ''].filter(Boolean).join(', ');
      document.getElementById('devParseResult').innerHTML =
        '<span style="color:var(--text-success,#2a6)">✓ Read ' + esc(got) + '.</span>';
    });

    document.getElementById('devCertProbe')?.addEventListener('click', async () => {
      const d = collectForm(body);
      const out = document.getElementById('devCertResult');
      const bad = targetError(d, draftAccess);
      if (bad) {
        out.innerHTML = `<span style="color:var(--text-danger,#c33)">${esc(bad)}</span>`; return;
      }
      out.textContent = 'Testing…';
      const btn = document.getElementById('devCertProbe');
      if (btn) btn.disabled = true;
      let res;
      try {
        res = await runTlsProbe({ target: d.target, fingerprint: d.fingerprint || '' });
      } catch (e) {
        out.innerHTML = '<span style="color:var(--text-danger,#c33)">✕ ' + esc(e.message || 'probe failed') + '</span>';
        return;
      } finally {
        if (btn) btn.disabled = false;
      }

      if (res.fingerprint_trusted) {
        out.innerHTML = '<span style="color:var(--text-success,#2a6)">✓ Certificate already trusted.</span>';
        return;
      }
      if (!res.fingerprint) {
        out.innerHTML = '<span style="color:var(--text-danger,#c33)">✕ ' + esc(res.message || 'could not reach the device') + '</span>';
        return;
      }
      const mismatch = !!d.fingerprint;
      out.innerHTML = `<div class="fp-prompt">
          <div class="fp-warn">${mismatch
            ? 'Certificate does NOT match the pinned one — possible interception'
            : 'Certificate not trusted yet'}</div>
          <code class="fp-val">${esc(res.fingerprint)}</code>
          <div class="fp-sub">${esc(res.cert_subject || '')}</div>
          <button class="btn-sm ${mismatch ? 'btn-danger' : 'btn-primary'}" id="devTrustFp" type="button">${
            mismatch ? 'Replace the pin anyway' : 'Trust certificate'}</button>
        </div>`;
      document.getElementById('devTrustFp').addEventListener('click', () => {
        draftFingerprint = res.fingerprint;
        if (editIdx != null) { state.devices[editIdx].fingerprint = res.fingerprint; stage(); }
        paintEditor(collectForm(body));
        wireEditor();
      });
    });

    document.getElementById('devCancel').onclick = closeEditor;
    document.getElementById('devClose').onclick = closeEditor;
    document.getElementById('devOverlay').onclick = closeEditor;

    const del = document.getElementById('devDelete');
    if (del) del.onclick = async () => { if (await removeDevice(editIdx)) { closeEditor(); render(); } };

    document.getElementById('devSave').onclick = async () => {
      window.NMS.utils.clearEditorError(body);
      const d = collectForm(body);
      if (!d.name) return window.NMS.utils.editorError(body, 'Device name is required.', 'name');
      const badTarget = targetError(d, draftAccess);
      if (badTarget) return window.NMS.utils.editorError(body, badTarget, 'target');

      if (d.device_type === 'sase' && draftApiKey) {
        const btn = document.getElementById('devSave');
        if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
        try {
          const res = await saveApiKey(d.oid, draftApiKey);
          if (!res.ok) { window.NMS.notice(res.message || 'The api-key could not be saved.'); return; }
          keyStored[d.oid] = true;
          draftApiKey = '';
        } catch (e) {
          window.NMS.notice(e.message || 'The api-key could not be saved.');
          return;
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
        }
      }

      if (editIdx == null) state.devices.push(d); else state.devices[editIdx] = d;
      closeEditor(); stage(); render();
    };
  }

  function wireRows(scope) {
    scope.querySelectorAll('[data-edit]').forEach(b =>
      b.addEventListener('click', () => openEditor(+b.dataset.edit)));
    scope.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
      if (await removeDevice(+b.dataset.del)) render();
    }));
    scope.querySelectorAll('[data-satest]').forEach(b =>
      b.addEventListener('click', () => runSaseRowTest(+b.dataset.satest)));
  }

  function wire() {
    table.mount(document.getElementById('devTable'), state.devices);
  }

  async function runSaseRowTest(idx) {
    const d = state.devices[idx];
    if (!d || d.device_type !== 'sase') return;
    if (!(d.health && d.health.url)) { window.NMS.notice('Paste the command first — edit the device.'); return; }
    if (!keyStored[d.oid] && !draftApiKey) {
      window.NMS.notice('No api-key is stored for this device yet — edit it, paste the command and save.');
      return;
    }

    const modal = window.NMS.modal;
    const tp = window.NMS.testPanel;
    const TITLE = 'SASE Infrastructure Check';

    const run = tp.start(TITLE, ['getPrismaAccessIP read'],
                         'Reading the tenant’s infrastructure API — this usually takes a few seconds.');

    let res;
    try {
      res = await runSaseTest({ oid: d.oid, url: d.health.url, body: d.health.body });
    } catch (e) {
      run.stop();
      modal.open(TITLE, `<div class="test-panel err">
        ${tp.step('getPrismaAccessIP read', { ok: false, detail: e.message || 'test failed' })}</div>`);
      return;
    }

    const secs = run.stop();
    modal.open(TITLE, `<div class="ep-detail">
        <div class="test-panel ${res.ok ? 'ok' : 'err'}">
          ${tp.step('getPrismaAccessIP read', { ok: !!res.ok, detail: res.message || (res.ok ? 'passed' : 'failed') })}
          <div class="ts-note">Completed in ${secs.toFixed(1)}s.</div>
        </div>
        ${egressBlock(res)}
      </div>`);
  }

  function egressBlock(res) {
    const doc = (res.egress != null) ? JSON.stringify(res.egress, null, 2) : (res.egress_raw || '');
    if (!doc) return '';
    return `<div class="ep-block">
        <div class="ep-block-h">Infrastructure response${res.http_status
          ? ` <span class="ep-status ${res.ok ? 'ok' : 'err'}">HTTP ${esc(res.http_status)}</span>` : ''}</div>
        <pre class="ep-rsp">${esc(doc)}</pre>
      </div>`;
  }

  window.NMS.staging.register({
    key: DRAFT_KEY,
    dirty: () => JSON.stringify(state.devices) !== JSON.stringify(deployed),
    payload: commitPayload,
    before: () => splitForConfig(deployed),
    after: () => splitForConfig(state.devices),
    onPublished() {
      deployed = JSON.parse(JSON.stringify(state.devices));
      window.NMS.draft.clear(DRAFT_KEY);
    },
    revert() {
      state.devices = JSON.parse(JSON.stringify(deployed));
      window.NMS.draft.clear(DRAFT_KEY);
    },
    problems() {
      const sites = (window.NMS.sites && window.NMS.sites.list()) || [];
      return state.devices
        .filter(d => d.site && !sites.some(s => s.oid === d.site))
        .map(d => `Device "${d.name || d.target}" belongs to a site that does not exist.`);
    },
  });

  window.NMS.devices = {
    list: () => state.devices.map(d => ({
      oid: d.oid, name: d.name, site: d.site, device_type: d.device_type,
      target: d.target, fingerprint: d.fingerprint,
    })),
    byOid: (oid) => state.devices.find(d => d.oid === oid) || null,
    label: (oid) => {
      const d = state.devices.find(x => x.oid === oid);
      return d ? (d.name || d.target) : null;
    },
    typeLabel,
    pinFingerprint(oid, fingerprint) {
      const d = state.devices.find(x => x.oid === oid);
      if (!d || !fingerprint) return;
      d.fingerprint = fingerprint;
      stage();
    },
  };

  const devicesRefresh = async () => { await load(); render(); };

  function activate() {
    render();
    window.NMS.onRefresh(devicesRefresh);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    if (activeTab() === 'devices') render();
    await load();
    if (activeTab() === 'devices') activate();
    document.dispatchEvent(new Event('nms:devices-ready'));
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === 'devices') activate();
  });

  document.addEventListener('nms:sites-ready', () => { if (activeTab() === 'devices') render(); });
})();
