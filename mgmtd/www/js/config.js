/* config.js — Configuration ▸ Devices.
 *
 * A Device is one managed box (or one cloud tenant) belonging to a Site. `device_type` decides how it
 * can be reached, and Access Type picks one of those ways:
 *
 *   ngfw   on-prem/VM firewall → its own address            → IP:Port or FQDN
 *   sase   cloud platform      → a tenant-scoped API        → Tenant ID
 *
 * Access Type is chosen in the editor but never stored: the saved identifier already says which one
 * it is, so a second copy could only ever disagree with it.
 *
 * The device also carries `fingerprint`, the pinned certificate of its host. It is not an
 * operator-entered field: the first API Key test records it once the operator confirms it, and
 * every later call to this box is checked against it. Credentials do not live here — an API Key
 * (Configuration ▸ API Credentials) references a device and holds the account used against it.
 */
(function () {
  'use strict';

  window.NMS = window.NMS || {};

  // Read live (not once): settings tabs switch client-side without a page load (see core/topbar.js).
  const activeTab = () => new URLSearchParams(location.search).get('tab') || window.NMS.settingsDefaultTab;
  const DRAFT_KEY = 'devices';

  const { esc, newUuid } = window.NMS.utils;

  // [key, label, the access types it can be reached by]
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

  // "host" or "host:port". Two colons or more is an IPv6 literal, which is left whole.
  function splitTarget(target) {
    const parts = String(target || '').split(':');
    return parts.length === 2 ? { host: parts[0], port: parts[1] } : { host: target || '', port: null };
  }
  const isIp = (host) => host.split(':').length > 2 ||
    (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.split('.').every(n => Number(n) <= 255));
  // Dotted labels; an all-numeric last label is a mistyped address, not a name.
  const isHostName = (host) =>
    /^(?!-)[a-z0-9_-]+(?<!-)(\.(?!-)[a-z0-9_-]+(?<!-))*$/i.test(host) && !/(^|\.)\d+$/.test(host);

  // Which access type a saved device uses, read from its identifier.
  function accessOf(d) {
    if (d.device_type === 'sase') return 'tenant';
    return isHostName(splitTarget(d.target).host) ? 'fqdn' : 'ip';
  }

  // collectord drops a port it cannot read and dials 443 instead, so a bad one is refused here.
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
  let draftOid = null;           // survives the rebuild a device-type change performs
  let draftFingerprint = '';     // NGFW pinned cert, held across rebuilds like draftOid
  let draftAccess = 'ip';        // the Access Type picked in the open editor; not part of the device
  // The SASE api-key in plaintext, held ONLY between a paste and the Save that ships it to the
  // appliance. It is deliberately not part of state.devices: the staged draft goes to localStorage,
  // and a secret has no business being there. Once saved it lives sealed in the database and the
  // editor shows bullets, so this is empty on every later visit.
  let draftApiKey = '';
  // device oid -> true when the appliance holds a sealed api-key for it (/api/connector/keys-state).
  let keyStored = {};

  // Staged edits are held in NMS.draft so they survive a full page reload.
  // Dirty state and publish are owned by the cross-tab staging registry (js/commit.js).
  const stage = () => { window.NMS.draft.set(DRAFT_KEY, state.devices); refreshPending(); };
  const refreshPending = () => window.NMS.staging.refresh();

  function normalize(d) {
    // `type`/`platform` are the pre-consolidation keys: everything that was not a tenant
    // platform was an on-prem firewall, so it maps to ngfw.
    let deviceType = d.device_type;
    if (deviceType === 'prisma_access') deviceType = 'sase';   // pre-rename canonical value
    if (!DEVICE_TYPES.some(([k]) => k === deviceType)) {
      const legacyTenant = (d.platform || d.access) === 'tenant' || d.type === 'sase' || d.type === 'saas';
      deviceType = legacyTenant ? 'sase' : 'ngfw';
    }
    const out = {
      oid: (typeof d.oid === 'string' && d.oid) ? d.oid : (d.uuid || d.id || newUuid()),
      name: d.name || '',
      description: d.description || '',
      site: d.site || '',              // Site oid, '' = unassigned
      device_type: deviceType,
      target: d.target || '',          // access identifier: host[:port] or tenant id
      // Pinned certificate of this host — written by the API Key test, never typed.
      fingerprint: d.fingerprint || '',
    };
    // SASE infrastructure check (getPrismaAccessIP): url + body live in config. The api-key does NOT
    // — it is sealed on the appliance (sase_device.api_key_enc), so it is never carried on the device
    // object, never staged, and never written to running_config.
    const health = (d.health && typeof d.health === 'object')
      ? { url: d.health.url || '', body: d.health.body || '' } : { url: '', body: '' };
    if (deviceType === 'sase' || health.url) out.health = health;
    return out;
  }

  const blank = () => normalize({ device_type: 'ngfw' });

  // ── Data load ────────────────────────────────────────────────────────────────
  // Which devices the appliance already holds a sealed api-key for. Only the fact is returned, never
  // the key, which is what lets the editor render a saved key as bullets after a refresh.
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
    } catch (_) { /* leave the previous snapshot in place */ }
  }

  async function load() {
    await loadKeyState();
    try {
      const d = await window.NMS.utils.loadSettings();
      if (!d) return;
      const site = ((d.scopes || {}).pretzel || {}).site || {};
      // Config stores two type-specific arrays; the editor works on one merged list tagged with
      // device_type, and splitForConfig() puts them back on commit.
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

  // Split the merged editor list back into the two config arrays. device_type is the tag (dropped),
  // and the SASE api-key never goes in config — it is persisted to the DB via its own endpoint.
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

  // Heading the device is listed under. A reference to a deleted site gets a heading of its own, so
  // it is visible rather than filed with the devices that never had one.
  function siteText(d) {
    if (!d.site) return '';
    return (window.NMS.sites && window.NMS.sites.label(d.site)) || 'Deleted site';
  }

  // ── Table (sort / filter / search) ─────────────────────────────────────────────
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

  // ── Render ─────────────────────────────────────────────────────────────────────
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

  // ── Editor (slide-over) ─────────────────────────────────────────────────────
  // `req` marks the label; the examples and "optional" hints that used to sit inside every input
  // are gone. See .field-row > label.req in main.css.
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

  // NGFW status + certificate. Reachability is plain ICMP (no config to enter) — the note here keeps
  // parity with the SASE infrastructure check. The certificate is pinned right at device creation via
  // a credential-less TLS handshake, so the later API Key test finds the pin already in place.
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

  // SASE has no IP to ping, so its reachability is a live infrastructure-API read (getPrismaAccessIP).
  // Prisma Access hands the operator a whole curl command, so that is what this takes: paste it and
  // the URL, api-key and request body are read out of it. The three are shown read-only because they
  // are derived from the command — editing one by hand would just drift from what was pasted.
  //
  // The api-key never appears here in plaintext once saved: it is sealed on the appliance
  // (sase_device.api_key_enc) and this shows bullets. Run the check itself from the device list.
  const KEY_MASK = '••••••••••••••••';

  function readonlyRow(label, key, val, mono) {
    return `<div class="field-row"><label>${esc(label)}</label>
      <input ${key ? `data-f="${esc(key)}"` : ''} class="${mono ? 'mono-val' : ''}" readonly
             value="${esc(val)}"/></div>`;
  }

  function healthSection(d, health) {
    // Three states, in the order they happen: just pasted (not yet saved) → saved on the appliance →
    // nothing yet. Only the middle one survives a refresh, which is the whole point of storing it.
    const keyState = draftApiKey
      ? { val: KEY_MASK, hint: 'read from the command — saved when you press Save' }
      : keyStored[d.oid]
        ? { val: KEY_MASK, hint: 'stored on the appliance (sealed)' }
        // Nothing yet, and nothing to say about it: an empty readonly field is empty, the same as
        // the two beside it. The instruction that used to sit here told an operator to do the thing
        // the button below is for.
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

  // Validate the getPrismaAccessIP api-key against the tenant; on success probed seals + stores it in
  // sase_device.api_key_enc. Same ticket/poll shape as the API Key tests.
  // A SASE health check reaches a Palo Alto cloud API rather than a box on the customer's network,
  // so it gets the slower cadence: a cold control plane answers in seconds.
  const runSaseTest = (payload) =>
    window.NMS.utils.runConnectorTest('/api/connector/sase-test', payload,
                                      { everyMs: 1000, tries: 30,
                                        startError: 'could not start the test',
                                        timeoutError: 'the test timed out' });

  // Pull the URL, header-api-key and request body out of the command Prisma Access hands out, e.g.
  //   curl -X POST -d @option.txt -H "header-api-key: <key>" "https://api.prod8…/getPrismaAccessIP/v2"
  // The body is commonly `-d @file`, which the browser cannot read; that is not a failure — the file
  // is the documented all/all/all request, so that is what gets used.
  const DEFAULT_PROBE_BODY = '{"serviceType":"all","addrType":"all","location":"all"}';

  // What a usable command has to contain, said as the one thing that is wrong.
  //
  // The old check only refused a command with NEITHER a URL nor a key, so one carrying a URL and no
  // key filled two fields, left the third empty, and reported success — and the health check then
  // failed later with an authentication error nobody connected back to this paste. The endpoint is
  // checked too: these three fields configure a getPrismaAccessIP read specifically, and a different
  // command parsed into them produces a check that runs and tests the wrong thing.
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

  // Seal + store a SASE device's api-key on the appliance. Called on Save, so the key survives a
  // browser refresh (and a publish) without ever being staged to localStorage or running_config.
  // The api-key never goes in running_config — collectord seals it and engined stores it on the
  // device row — so saving it is a daemon round trip like the tests above, not a config change.
  const saveApiKey = (oid, apiKey) =>
    window.NMS.utils.runConnectorTest('/api/connector/sase-key', { oid, api_key: apiKey },
                                      { everyMs: 500, tries: 20,
                                        startError: 'could not save the api-key',
                                        timeoutError: 'saving the api-key timed out' });

  // Credential-less TLS handshake to an NGFW: returns { ok, fingerprint, cert_subject,
  // fingerprint_trusted, message }. Same ticket/poll shape as the API Key tests — mgmtd hands the
  // handshake to collectord, which is the daemon that will actually talk to this device.
  // A slower cadence than the credential tests: this one opens a TLS connection to a device that
  // may simply not answer, and 30s is the wait before calling that unreachable.
  const runTlsProbe = (payload) =>
    window.NMS.utils.runConnectorTest('/api/connector/tls-probe', payload,
                                      { everyMs: 1000, tries: 30,
                                        startError: 'could not start the probe',
                                        timeoutError: 'the probe timed out' });

  // `oid` is carried out-of-band (draftOid) so it survives the device-type rebuild and stays
  // immutable for the device's lifetime.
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
      // Carried out-of-band (like the oid) so a probe/trust survives the device-type rebuild.
      fingerprint: draftFingerprint,
      // Present only on the SASE form; undefined on NGFW so normalize drops them. The api-key is not
      // collected here — it is never in the DOM in plaintext (see draftApiKey).
      health: (g('health_url') !== undefined || g('health_body') !== undefined)
        ? { url: g('health_url') || '', body: g('health_body') || '' } : (prev ? prev.health : undefined),
    });
  }

  // innerHTML alone leaves a raw <select>; enhanceSelects is what gives it the console's own
  // dropdown. Both always, from one place — the editor re-renders on five different events and a
  // plain assignment on any of them put an OS menu back in the form. This module was the only
  // Configuration tab that never called it, which is why its two menus were drawn by the operating
  // system while every other tab's were drawn by the console.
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
    draftApiKey = '';   // a stored key stays on the appliance; the editor opens showing bullets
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

  // Anything referencing this device becomes dangling, so say so rather than silently orphaning.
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

    // Device type decides which access types are offered and access type decides what the identifier
    // is called, so switching either rebuilds the form — entered values and the oid survive through
    // collectForm.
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

    // SASE: read the URL, api-key and body out of the pasted command. The two config values land in
    // the read-only fields; the key is held in draftApiKey until Save ships it to the appliance.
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

    // NGFW: TLS-only handshake to fetch and pin the device certificate at creation time (no
    // credentials). On first contact the cert comes back untrusted; the operator confirms it here and
    // the pin is carried in draftFingerprint through save.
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
      // A device that already had a pin, answering with a different certificate, is not a routine
      // first contact — it may be interception. Say so, and make re-pinning the deliberate choice.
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
        paintEditor(collectForm(body));   // re-render so the pinned box shows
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

      // A freshly pasted api-key goes to the appliance now, not into the staged draft: it is sealed
      // there and must outlive both this page and the publish that clears the draft. Everything else
      // about the device stages as usual and reaches the config on publish.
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

  // ── Wiring (table) ────────────────────────────────────────────────────────────
  // Re-run after every body paint: sorting or filtering replaces the rows these buttons live in.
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

  // SASE infrastructure check, run from the device row (like the API Credential / Endpoint tests) so
  // it is not buried in the editor. Validates the getPrismaAccessIP api-key against the tenant and,
  // on success, probed seals + stores it. The URL/api-key come from the saved device draft.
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

    // A getPrismaAccessIP read routinely takes several seconds, so the elapsed counter is what tells
    // the operator it is working rather than wedged.
    const run = tp.start(TITLE, ['getPrismaAccessIP read'],
                         'Reading the tenant’s infrastructure API — this usually takes a few seconds.');

    let res;
    try {
      // No api_key sent: the appliance holds the sealed one and uses it.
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

  // What the tenant actually answered — the same document the periodic probe caches in
  // sase_device.egress_result. The egress IP list is the reason for the call, so it is shown in full
  // rather than reduced to a pass/fail tick. Rendered on a failure too: an error body is usually
  // what says why.
  function egressBlock(res) {
    const doc = (res.egress != null) ? JSON.stringify(res.egress, null, 2) : (res.egress_raw || '');
    if (!doc) return '';
    return `<div class="ep-block">
        <div class="ep-block-h">Infrastructure response${res.http_status
          ? ` <span class="ep-status ${res.ok ? 'ok' : 'err'}">HTTP ${esc(res.http_status)}</span>` : ''}</div>
        <pre class="ep-rsp">${esc(doc)}</pre>
      </div>`;
  }

  // ── Staging provider ────────────────────────────────────────────────────────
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

  // ── Cross-module surface ────────────────────────────────────────────────────
  // API keys, endpoints and connectors all resolve a device from here.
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
    // Trust-on-first-use: the certificate belongs to the host, so the pin is stored here and
    // shared by every API key and endpoint that talks to this device.
    pinFingerprint(oid, fingerprint) {
      const d = state.devices.find(x => x.oid === oid);
      if (!d || !fingerprint) return;
      d.fingerprint = fingerprint;
      stage();
    },
  };

  // ── Init ────────────────────────────────────────────────────────────────────
  const devicesRefresh = async () => { await load(); render(); };

  function activate() {
    render();
    window.NMS.onRefresh(devicesRefresh);
  }

  // Data loads on every Configuration tab — the registry needs this domain's dirty state even
  // when another tab is showing — but rendering stays devices-only.
  document.addEventListener('DOMContentLoaded', async () => {
    if (activeTab() === 'devices') render();   // skeleton before the data lands
    await load();
    if (activeTab() === 'devices') activate();
    document.dispatchEvent(new Event('nms:devices-ready'));
  });

  document.addEventListener('nms:tab-change', (e) => {
    if (e.detail.tab === 'devices') activate();
  });

  // Site names come from the Sites tab, which loads independently.
  document.addEventListener('nms:sites-ready', () => { if (activeTab() === 'devices') render(); });
})();
