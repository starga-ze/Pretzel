(function () {
  'use strict';

  const { esc, fmtTs, relAge } = window.NMS.utils;
  const body = document.getElementById('contentBody');
  if (!body) return;

  const SUBTYPE = 'pab';

  const state = { site: '', loading: false, error: '', stream: null, rows: null, refreshing: false,
                  detail: { open: false, row: null, busy: false, result: null, comment: '', bypass: '' } };

  const BYPASS = ['Once', '10m', '1h', '4h', '9h', '12h', '24h', '3d', '7d', '14d', '30d', '60d', '90d'];

  const when = (iso) => (iso ? fmtTs.call(window.NMS.utils, iso) : '');
  const ago = (iso) => (iso ? relAge.call(window.NMS.utils, iso) : '');
  const slug = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const shortId = (v) => (String(v || '').length > 12 ? String(v).slice(0, 8) + '…' : String(v || ''));
  const field = (r, k) => (r && r.list ? r.list[k] : undefined);

  const nowClock = () => new Date().toTimeString().slice(0, 8);

  function bypassLabel(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return '';
    if (n === 0) return 'Once';
    const min = n / 60000;
    if (min < 60) return `${+min.toFixed(0)}m`;
    if (min <= 1440) return `${+(min / 60).toFixed(0)}h`;
    return `${+(min / 1440).toFixed(0)}d`;
  }

  async function api(url) {
    const r = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    const d = await r.json().catch(() => null);
    if (!r.ok || (d && d.error)) throw Error((d && d.error) || `Request failed (${r.status}).`);
    return d;
  }

  async function load() {
    state.site = window.NMS.utils.siteScope.get() || '';
    if (!state.site) { state.stream = null; state.rows = null; render(); return; }

    state.loading = true; state.error = ''; render();
    try {
      const site = encodeURIComponent(state.site);
      const [ov, q] = await Promise.all([
        api('/api/collection/overview?window=24&site=' + site),
        api('/api/user-requests?site=' + site),
      ]);

      const streams = (ov && Array.isArray(ov.streams) ? ov.streams : [])
        .filter(s => s.api_type === SUBTYPE)
        .sort((a, b) => String(b.last && b.last.at || '').localeCompare(String(a.last && a.last.at || '')));
      state.stream = streams[0] || null;
      state.rows = (q && Array.isArray(q.rows)) ? q.rows : [];

      if (state.detail.open && state.detail.row) {
        const again = state.rows.find(r => r.id === state.detail.row.id);
        if (again) state.detail.row = again;
      }
    } catch (e) {
      state.error = e.message;
    } finally {
      state.loading = false;
      publishBadge();
      render();
    }
  }

  function publishBadge() {
    const pending = (state.rows || []).filter(r => r.status === 'Pending').length;
    window.NMS.navBadge.set('navUserRequests', state.rows ? pending : 0);
  }

  const statusCell = (r) => `<span class="ur-s-${esc(slug(r.status))}">${esc(r.status || '—')}</span>`;

  const table = window.NMS.table.create({
    id: 'site.user-requests',
    tableClass: 'cfg-table-ur',
    searchPlaceholder: 'Search requests…',
    empty: () => `<div class="cfg-empty">No requests have been collected for this site yet.</div>`,
    onRows: (tbody) => {
      tbody.querySelectorAll('[data-ur-detail]').forEach((el) => {
        el.addEventListener('click', () => {
          const row = (state.rows || []).find(r => r.id === el.dataset.urDetail);
          if (row) openDetail(row);
        });
      });
    },
    defaultSort: { key: 'created', dir: 'desc' },
    tools: toolsHtml,
    onTools: (el) => el.querySelector('#urCollectNow').addEventListener('click', refreshNow),
    columns: [
      { key: 'created', label: 'Requested', cls: 'col-ur-time', width: 11, min: 124, filter: false,
        text: (r) => r.created_at || '', sortValue: (r) => r.created_at || '',
        cell: (r) => r.created_at
          ? `<div class="cell-name">${esc(when(r.created_at))}</div>
             <div class="cell-sub">${esc(ago(r.created_at))}</div>`
          : '<span class="muted">—</span>' },
      { key: 'type', label: 'Type', cls: 'col-ur-type', width: 9, filter: 'enum',
        text: (r) => r.type || '' },
      { key: 'user', label: 'User', cls: 'col-ur-user', width: 9, filter: 'text',
        text: (r) => field(r, 'userId') || '',
        cell: (r) => `<span class="ur-mono" title="${esc(field(r, 'userId') || '')}">${
          esc(shortId(field(r, 'userId')))}</span>` },
      { key: 'url', label: 'URL', cls: 'col-ur-url', width: 24, min: 140, filter: 'text',
        text: (r) => field(r, 'url') || '',
        cell: (r) => field(r, 'url')
          ? `<span class="ur-url" title="${esc(field(r, 'url'))}">${esc(field(r, 'url'))}</span>`
          : '<span class="muted">—</span>' },
      { key: 'reason', label: 'Reason', cls: 'col-ur-reason', width: 22, min: 120, filter: 'text',
        text: (r) => field(r, 'reason') || '',
        cell: (r) => field(r, 'reason')
          ? `<span class="ur-reason" title="${esc(field(r, 'reason'))}">${esc(field(r, 'reason'))}</span>`
          : '<span class="muted">—</span>' },
      { key: 'status', label: 'Status', cls: 'col-ur-status', width: 8, filter: 'enum',
        text: (r) => r.status || '', cell: statusCell },
      { key: 'responded', label: 'Responded', cls: 'col-ur-time', width: 11, min: 124, filter: false,
        text: (r) => r.response_time || (r.status === 'Pending' ? 'Awaiting review' : ''),
        sortValue: (r) => r.response_time || '',
        cell: (r) => {
          if (r.response_time) {
            const bypass = field(r, 'adminBypassTimeframe');
            return `<div class="cell-name">${esc(when(r.response_time))}</div>
              <div class="cell-sub">${esc(bypass != null
                ? 'bypass ' + bypassLabel(bypass) : ago(r.response_time))}</div>`;
          }
          return r.status === 'Pending'
            ? '<span class="ur-await">Awaiting review</span>'
            : '<span class="muted">—</span>';
        } },
      { key: 'act', label: '', cls: 'col-act', fixed: 128, sort: false, filter: false, search: false,
        cell: (r) => `<button class="btn-sm" data-ur-detail="${esc(r.id || '')}"
          title="Every field this request was collected with">View Details</button>` },
    ],
  });

  function openDetail(row) {
    state.detail = { open: true, row, busy: false, result: null, comment: '', bypass: '' };
    renderDetail();
  }
  function closeDetail() { state.detail.open = false; renderDetail(); }

  function fieldsHtml(row) {
    const doc = (row && row.list) || {};
    const keys = Object.keys(doc);
    if (!keys.length) return `<div class="cfg-empty">This request arrived with no fields.</div>`;

    return `<table class="cfg-table tbl cfg-table-ur ur-detail">
        <thead><tr><th>Field</th><th>Value</th></tr></thead>
        <tbody>${keys.map(k => {
          const v = doc[k];
          const text = (v === null || v === undefined) ? ''
            : (typeof v === 'object' ? JSON.stringify(v) : String(v));
          return `<tr><td>${esc(k)}</td><td>${
            text === '' ? '<span class="muted">—</span>' : `<span class="ur-mono">${esc(text)}</span>`
          }</td></tr>`;
        }).join('')}</tbody>
      </table>`;
  }

  function actionsHtml(row) {
    const d = state.detail;
    const pending = row.status === 'Pending';

    const sel = d.bypass || BYPASS[0];
    const decide = pending ? `
          <div class="ur-act-sel"><select id="urBypass">
            ${BYPASS.map(v => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(v)}</option>`).join('')}
          </select></div>
          <button class="btn-primary btn-sm" id="urApprove" ${d.busy ? 'disabled' : ''}>Approve</button>
          <button class="btn-sm" id="urDecline" ${d.busy ? 'disabled' : ''}>Decline</button>` : '';

    return `<div class="ur-act">
        <div class="field-row"><label for="urComment">Comment</label>
          <input id="urComment" value="${esc(d.comment)}"/></div>
        <div class="ur-act-row">${decide}
          <button class="btn-sm danger" id="urRevoke" ${d.busy ? 'disabled' : ''}>Revoke</button>
        </div>
      </div>`;
  }

  function readForm() {
    const d = state.detail;
    const c = document.getElementById('urComment');
    const b = document.getElementById('urBypass');
    if (c) d.comment = c.value;
    if (b) d.bypass = b.value;
  }

  async function act(action) {
    const d = state.detail;
    if (!d.row || d.busy) return;

    readForm();
    const comment = d.comment;
    const bypass = d.bypass;

    d.busy = true; d.result = null; renderDetail();

    try {
      const res = await window.NMS.utils.runConnectorTest('/api/user-requests/action',
        { id: d.row.id, action, comment, bypass: action === 'approve' ? bypass : '' },
        { everyMs: 700, tries: 40,
          startError: 'the appliance would not start that action',
          timeoutError: 'the tenant did not answer in time' });

      const http = res && res.response && res.response.status;
      d.result = {
        ok: !!(res && res.ok),
        message: `${action} · ${http ? 'HTTP ' + http : 'no status'} · ${nowClock()}`
               + ` — ${(res && res.message) || 'no answer'}`,
      };
    } catch (e) {
      d.result = { ok: false, message: `${action} · ${nowClock()} — ${e.message}` };
    } finally {
      await refreshNow();
      d.busy = false;
      renderDetail();
    }
  }

  async function refreshNow() {
    if (!state.stream || state.refreshing) return;
    state.refreshing = true; render();
    try {
      await fetch('/api/collection/run-now', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connector: state.stream.connector_oid, endpoint: state.stream.endpoint_oid }),
      });
      await new Promise(r => setTimeout(r, 1800));
    } catch (_) {  }
    state.refreshing = false;
    await load();
  }

  function renderDetail() {
    const panel = document.getElementById('urPanel');
    const overlay = document.getElementById('urOverlay');
    if (!panel || !overlay) return;
    panel.classList.toggle('open', state.detail.open);
    overlay.classList.toggle('open', state.detail.open);
    if (!state.detail.open) return;

    const r = state.detail.row;
    document.getElementById('urDetailTitle').textContent =
      r ? `${r.type || 'Request'} · ${r.status || ''}` : 'Request';
    const d = state.detail;
    const result = d.result
      ? `<div class="${d.result.ok ? 'ur-ok' : 'ur-warn'}">${esc(d.result.message)}</div>`
      : '';
    document.getElementById('urDetailBody').innerHTML = r ? result + fieldsHtml(r) : '';

    const foot = document.getElementById('urDetailFoot');
    foot.innerHTML = r ? actionsHtml(r) : '';
    window.NMS.utils.enhanceSelects(foot);

    document.getElementById('urApprove')?.addEventListener('click', () => act('approve'));
    document.getElementById('urDecline')?.addEventListener('click', () => act('decline'));
    document.getElementById('urRevoke')?.addEventListener('click', () => act('revoke'));
  }

  function toolsHtml() {
    const s = state.stream;
    const last = s && s.last;

    const detail = [
      last ? `Last collected ${when(last.at)}` : '',
      s.interval_sec ? `Polled every ${s.interval_sec}s` : '',
      s.connector_name ? `Connector: ${s.connector_name}` : '',
      s.endpoint_name ? `Endpoint: ${s.endpoint_name}` : '',
    ].filter(Boolean).join('\n');

    return `<span class="tbl-note" title="${esc(detail)}">${last ? `updated ${esc(ago(last.at))}` : 'never collected'}</span>
        <button class="btn-sm" id="urCollectNow" ${state.refreshing ? 'disabled' : ''}
                title="Poll the tenant now instead of waiting for the connector's next interval">
          ${state.refreshing ? 'Updating…' : 'Update Now'}</button>`;
  }

  function warningsHtml() {
    const s = state.stream;
    const last = s && s.last;
    const warn = [];
    if (s.enabled === false) warn.push('This endpoint is disabled on its connector, so the queue stops here.');
    if (s.config_error) warn.push(esc(s.config_error));
    if (last && last.ok === false) warn.push(`The last collection failed${
      last.http_status ? ` (HTTP ${esc(String(last.http_status))})` : ''}. The rows below are from before it.`);
    return warn.map(w => `<div class="ur-warn">${w}</div>`).join('');
  }

  function render() {
    if (!state.site) {
      body.innerHTML = `<div class="cfg-empty">Choose a site in the sidebar to read its request queue.</div>`;
      return;
    }
    if (state.loading && !state.rows) {
      body.innerHTML = `<div class="cfg-empty">Reading this site's requests…</div>`;
      return;
    }
    if (state.error) {
      body.innerHTML = `<div class="cfg-empty">${esc(state.error)}</div>`;
      return;
    }
    if (!state.stream) {
      body.innerHTML = `<div class="cfg-empty">
        <b>No Prisma Browser collection on this site.</b>
        <div>Define a <b>Prisma Browser API</b> endpoint under
          <a href="settings?tab=api-endpoint">Configuration ▸ API Endpoint</a>, then add it to the
          site's SASE device in <a href="settings?tab=api-connector">Configuration ▸ API Connector</a>
          with the interval you want. Its requests appear here once the first collection lands.</div>
      </div>`;
      return;
    }

    body.innerHTML = `<div class="cfg-page">${warningsHtml()}
        <div id="urTable"></div>
      </div>

      <div class="slideover-overlay" id="urOverlay"></div>
      <aside class="slideover" id="urPanel">
        <div class="slideover-head">
          <span class="slideover-title" id="urDetailTitle">Request</span>
          <button class="slideover-close" id="urDetailClose">&times;</button>
        </div>
        <div class="slideover-body" id="urDetailBody"></div>
        <div class="slideover-foot" id="urDetailFoot"></div>
      </aside>`;

    table.mount(document.getElementById('urTable'), state.rows || []);
    document.getElementById('urDetailClose').addEventListener('click', closeDetail);
    document.getElementById('urOverlay').addEventListener('click', closeDetail);
    renderDetail();
  }

  window.NMS.onRefresh(load);
  window.NMS.utils.siteScope.subscribe(load);
  document.addEventListener('DOMContentLoaded', load);
  if (document.readyState !== 'loading') load();
})();
