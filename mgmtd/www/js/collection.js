/* collection.js — Insight › API Collection
 *
 * What this page is for
 * ---------------------
 * Configuration ▸ API Connector is where an operator DECLARES that an endpoint should be polled.
 * Nothing there can say whether it worked. This page is the other half of that sentence: for every
 * declared stream, is the cycle turning, is it turning on time, and what is coming back.
 *
 * Why the payload is not in the table
 * -----------------------------------
 * A hundred endpoints are a hundred different JSON schemas. There is no set of columns that means
 * anything across "list every address object" and "show system info" — put them in one table and the
 * table is empty in every cell but the two both happen to have. So the payload is never tabulated
 * across streams. What IS shared by every stream is the SHAPE OF THE CALL — when, how long, how big,
 * did it answer — and that is what the table shows, one row per stream, uniform and comparable. The
 * payload is opened one sample at a time, in the drawer, where the page can adapt to whatever that
 * single API returns.
 *
 * The unit: a stream
 * ------------------
 * One connector's one endpoint, on its own interval. Its identity is (connector, endpoint), it
 * belongs to a device, and the device belongs to a site — which is what the Site and Device choices at
 * the top of the page narrow by. One site is the site the sidebar names, shared with Infrastructure;
 * "All sites" is this page's own, because only here can the whole estate be read as one list.
 *
 * Declared vs observed
 * --------------------
 * GET /api/collection/overview joins the operator's declaration with what the collector actually
 * produced, and the difference between the two is the whole point. A stream is judged:
 *
 *   error     config says it cannot run (no credential bound, endpoint deleted, legacy shape).
 *             collectord refuses these at load, so they would otherwise sit at "never" forever.
 *   disabled  declared, deliberately switched off.
 *   never     declared and runnable, but nothing has come back yet — normal for the first minute
 *             after a commit, a problem after that.
 *   failing   the last poll came back not-ok. The error is on the row.
 *   stale     the last poll was fine, but it was too long ago for the interval — the cycle STOPPED.
 *             This is the state that a naive "last result: ok" display hides completely, and the one
 *             an operator most needs, because nothing about it looks wrong until you check the clock.
 *   live      turning, on time.
 *
 * "Stale" is deliberately generous — three intervals, floor 90 seconds — so that one skipped tick on
 * a busy appliance is not reported as an outage.
 *
 * Honesty about the payload
 * -------------------------
 * The Data tab derives its table from the response itself: it finds the record array, unions the
 * keys, and renders them. That is a GUESS about an unknown schema, and it is always one click from
 * Raw, which is the bytes the device sent, unmodified. Where the guess and the payload disagree, Raw
 * is the truth — which is why the raw response is stored and served verbatim rather than normalised
 * on the way in.
 *
 * Bodies are retained for the most recent samples per stream only (engined's CollectionService
 * prunes them); an older sample keeps its row and its timings but reports its payload as released
 * rather than pretending the poll returned nothing.
 */
(function () {
  'use strict';

  // Live re-runs exactly what the topbar's refresh button runs (NMS.onRefresh → load), on a timer.
  // One minute: collection intervals are declared in minutes and hours, so a faster poll would
  // redraw the same numbers, and the interval is stated on the button rather than left to be
  // guessed at.
  const REFRESH_MS = 60000;
  const REFRESH_LABEL = '1m';
  const SAMPLE_PAGE = 50;
  const MAX_TABLE_COLS = 14;
  const MAX_TABLE_ROWS = 300;    // beyond this the drawer is a scroll test, not a reading
  const MAX_TREE_NODES = 4000;

  // The site is a scope, not a filter: it travels to mgmtd, which enumerates only that site's
  // streams. So switching sites is a re-fetch and the page has a real waiting state.
  //
  // This is the scale the ring's arc fills on, NOT a minimum hold — the page paints the moment the
  // answer arrives. See finishFetching.
  const FETCH_PACE_MS = 2000;
  // What is actually happening, in order. mgmtd reads the database directly here — there is no
  // second daemon in the path and nothing is composed, so these say "fetch", not "render".
  const FETCH_STAGES = [
    'Requesting collection state',
    'Reading collection samples',
    'Measuring stream health',
    'Fetching records\u2026',
  ];
  const RING_R = 52;
  const RING_C = 2 * Math.PI * RING_R;

  const esc = (s) => window.NMS.utils.esc(s);
  const parseTs = (s) => window.NMS.utils.parseTs(s);
  const relAge = (s) => window.NMS.utils.relAge(s);

  const state = {
    site: '',            // '' = none chosen; otherwise the sidebar's site
    all: false,          // every site at once, whatever the sidebar names
    device: '',          // one device's streams; '' = every device in scope
    booting: true,       // first load after a restored scope
    fetching: false,     // the ring owns the page until it finishes
    answered: false,     // the response is in; the ring may complete
    live: true,
    streams: [],
    sites: [],
    orphans: 0,
    windowHours: 24,
    error: '',
    // Drawer
    sel: null,           // selected stream key
    tab: 'overview',
    sample: null,        // { meta, body } of the sample whose payload is on screen
    sampleOid: '',
    sampleErr: '',
    sampleLoading: false,
    rawPretty: true,     // Raw tab: reflowed for reading, or the exact stored bytes
    list: { rows: [], cursor: null, status: '', loading: false },
  };

  // Come back where you left off. Restoring is NOT a scope change: no ring, because the operator did
  // not ask for anything — they returned to a page they were already on.
  state.site = window.NMS.utils.siteScope.get();

  // Per browser tab, like a table's search and filters: part of what is being looked at right now.
  const VIEW_KEY = 'pz.collection.view';
  try {
    const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) || '{}');
    state.all = saved.all === true;
    state.device = typeof saved.device === 'string' ? saved.device : '';
  } catch (_) { /* private mode — the page opens on the sidebar's site */ }
  function saveView() {
    try { sessionStorage.setItem(VIEW_KEY, JSON.stringify({ all: state.all, device: state.device })); }
    catch (_) { /* private mode — the choice just does not survive a reload */ }
  }

  // What the request asks for: one site's oid, every site, or '' for the site list alone.
  const ALL = 'all';
  const scopeParam = () => (state.all ? ALL : state.site);
  const shownStreams = () =>
    (state.device ? state.streams.filter(s => s.device_oid === state.device) : state.streams);

  let timer = null;
  let ringTimer = null;
  let fetchStart = 0;
  // ── Stream judgement ────────────────────────────────────────────────────────
  // One stream's interval decides how late is late. Three ticks, never less than 90 seconds: a
  // single skipped poll is noise, two in a row is a stopped cycle.
  const staleAfterSec = (intervalSec) => Math.max(3 * (Number(intervalSec) || 60), 90);

  function ageSec(ts) {
    const t = parseTs(ts);
    return t ? Math.max(0, (Date.now() - t.getTime()) / 1000) : null;
  }

  function healthOf(s) {
    if (s.config_error) return 'error';
    if (s.enabled === false) return 'disabled';
    if (!s.last) return 'never';
    if (!s.last.ok) return 'failing';
    const age = ageSec(s.last.at);
    return (age !== null && age > staleAfterSec(s.interval_sec)) ? 'stale' : 'live';
  }

  const HEALTH_LABEL = {
    live: 'live', failing: 'failing', stale: 'stale',
    never: 'no data', disabled: 'disabled', error: 'config error',
  };

  // Observed cadence: the median gap between consecutive samples in the spark series. Compared
  // against the declared interval, this is what turns "it ran" into "it ran on schedule".
  function observedIntervalSec(s) {
    const pts = (s.spark || []).map(p => parseTs(p.at)).filter(Boolean);
    if (pts.length < 3) return null;
    const gaps = [];
    for (let i = 1; i < pts.length; i++) gaps.push((pts[i].getTime() - pts[i - 1].getTime()) / 1000);
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)];
  }

  const byKey = (key) => state.streams.find(s => s.key === key) || null;

  // ── Waiting ─────────────────────────────────────────────────────────────────
  // The same indicator Insight ▸ Infrastructure uses. The two pages fetch differently — that one
  // asks a daemon to compose, this one reads the database — but from the operator's side both are
  // "the scope changed, the page is getting it", and one waiting state for both is one thing to
  // learn rather than two.
  function ringHtml() {
    return `<div class="col-panel col-fetching">
        <div class="col-ring-wrap">
          <svg class="col-ring" viewBox="0 0 120 120" aria-hidden="true">
            <circle class="cr-track" cx="60" cy="60" r="${RING_R}"/>
            <circle class="cr-fill" cx="60" cy="60" r="${RING_R}"
                    stroke-dasharray="${RING_C.toFixed(1)}" stroke-dashoffset="${RING_C.toFixed(1)}"/>
          </svg>
          <div class="col-ring-pct">0<small>%</small></div>
        </div>
        <div class="col-fetch-t">Fetching collection state</div>
        <div class="col-fetch-stage">${esc(FETCH_STAGES[0])}</div>
      </div>`;
  }

  function tickRing() {
    const fill = document.querySelector('.col-ring .cr-fill');
    if (!fill) return;

    // 100% only once the answer is in hand: a full ring over an unfinished fetch turns "working"
    // into "done, and nothing happened".
    const elapsed = Date.now() - fetchStart;
    const pct = Math.min(state.answered ? 1 : 0.9, elapsed / FETCH_PACE_MS);
    fill.setAttribute('stroke-dashoffset', (RING_C * (1 - pct)).toFixed(1));

    const p = document.querySelector('.col-ring-pct');
    if (p) p.innerHTML = Math.round(pct * 100) + '<small>%</small>';

    const s = document.querySelector('.col-fetch-stage');
    if (s) {
      const label = (!state.answered && elapsed > FETCH_PACE_MS)
        ? 'Still waiting\u2026'
        : FETCH_STAGES[Math.min(FETCH_STAGES.length - 1, Math.floor(pct * FETCH_STAGES.length))];
      if (s.textContent !== label) s.textContent = label;
    }
  }

  function startFetching() {
    if (state.fetching) return;
    state.fetching = true;
    state.answered = false;
    fetchStart = Date.now();
    clearInterval(ringTimer);
    ringTimer = setInterval(tickRing, 40);
  }

  // Paints as soon as the answer is in hand. The ring used to be held for a fixed two seconds so it
  // would be legible, which put that two seconds on every site switch for a read that settles in
  // tens of milliseconds. It now covers only the time actually spent waiting.
  function finishFetching(then) {
    if (!state.fetching) return then();
    clearInterval(ringTimer);
    ringTimer = null;
    state.fetching = false;
    then();
  }

  // The streams on screen belong to the scope being left. Clearing them first is what makes the ring
  // appear — otherwise they count as data already in hand.
  function enterScope(all) {
    state.all = all;
    state.site = window.NMS.utils.siteScope.get();
    state.device = '';
    state.streams = [];
    state.sel = null;
    saveView();
    if (scopeParam()) startFetching();
    paint();
    load();
  }

  // The site itself is shared with the sidebar, so a change made in either place arrives here. Bound
  // once, or subscriptions would accumulate.
  let scopeBound = false;
  function bindScope() {
    if (scopeBound) return;
    scopeBound = true;

    window.NMS.utils.siteScope.subscribe((oid) => {
      // The sidebar dropping a deleted site is not a request to leave "All sites".
      if (state.all && !oid) state.site = '';
      else enterScope(false);
    });
  }

  function chooseSite(value) {
    // Writing the shared scope comes back through the subscription above; "All sites", and returning
    // from it to the site the sidebar already names, change nothing there.
    if (value === ALL || value === window.NMS.utils.siteScope.get()) enterScope(value === ALL);
    else window.NMS.utils.siteScope.set(value);
  }

  // ── Load ────────────────────────────────────────────────────────────────────
  async function load() {
    const asked = scopeParam();
    try {
      // The scope travels with the request; with none chosen mgmtd answers with the site list alone,
      // which is exactly what the page needs to ask the question.
      const d = await window.NMS.utils.fetchJSON(
        '/api/collection/overview?window=' + state.windowHours + '&site=' + encodeURIComponent(asked));
      if (!d) return;
      // An answer for the scope just left can still arrive after the switch; that switch has its own
      // request on the way.
      if (asked !== scopeParam()) return;
      state.streams = (Array.isArray(d.streams) ? d.streams : [])
        .sort((a, b) => (a.endpoint_name || '').localeCompare(b.endpoint_name || ''));
      state.sites = Array.isArray(d.sites) ? d.sites : [];
      // Feeds the sidebar switcher; this page already holds the list, so it costs nothing.
      window.NMS.utils.siteScope.publish(state.sites);
      state.orphans = d.orphan_streams || 0;
      state.windowHours = d.window_hours || state.windowHours;
      state.error = '';
      // The chosen device can lose its connector between two polls, or belong to another site.
      if (state.device && !state.streams.some(s => s.device_oid === state.device)) {
        state.device = '';
        saveView();
      }

      // A remembered site can have been deleted between visits, and a first visit to a one-site
      // estate has exactly one sensible answer. Both settled here, on the first answer only.
      if (state.booting) {
        state.booting = false;
        const known = (state.sites || []).map(x => x.oid);
        if (!state.all && state.site && known.indexOf(state.site) === -1) {
          state.site = '';
          window.NMS.utils.siteScope.set('');
          return load();
        }
        if (!state.all && !state.site && known.length === 1 && !window.NMS.utils.siteScope.get()) {
          state.site = known[0];
          window.NMS.utils.siteScope.set(state.site);
          return load();
        }
      }
    } catch (e) {
      if (asked !== scopeParam()) return;
      state.error = 'refresh failed';
      state.booting = false;
    }

    state.answered = true;
    // A ring that is up is torn down here; either way the page paints now.
    if (state.fetching) finishFetching(paint);
    else paint();
  }

  // ── Shell ───────────────────────────────────────────────────────────────────
  // Built once. Refreshes repaint the tiles and the table's rows — never the whole page, so the
  // search box keeps focus and the drawer keeps its scroll position through a poll.
  function mount() {
    bindScope();
    const root = document.getElementById('contentBody');
    if (!root) return;
    root.className = 'content-body col-page';
    root.innerHTML =
      `<div class="col-scope" id="colScope"></div>
       <div class="col-tiles" id="colTiles"></div>
       <div class="col-main" id="colMain"></div>
       <div class="col-note" id="colNote"></div>
       <div class="col-drawer-overlay" id="colOverlay"></div>
       <aside class="col-drawer" id="colDrawer">
         <div class="col-drawer-h">
           <div style="min-width:0">
             <div class="col-drawer-t" id="colDrawerT">Stream</div>
             <div class="col-drawer-sub" id="colDrawerS"></div>
           </div>
           <button class="col-drawer-x" id="colDrawerX" type="button" aria-label="Close">&times;</button>
         </div>
         <div class="col-tabs" id="colTabs">
           <button class="col-tab" data-t="overview" type="button">Overview</button>
           <button class="col-tab" data-t="samples" type="button">Samples</button>
           <button class="col-tab" data-t="data" type="button">Data</button>
           <button class="col-tab" data-t="raw" type="button">Raw</button>
         </div>
         <div class="col-drawer-b" id="colDrawerB"></div>
       </aside>`;

    wireShell();
    paint();
  }

  function wireShell() {
    document.getElementById('colScope').addEventListener('change', (e) => {
      if (e.target.id === 'colSite') chooseSite(e.target.value);
      if (e.target.id === 'colDevice') {
        state.device = e.target.value === ALL ? '' : e.target.value;
        saveView();
        paint();
      }
    });

    document.getElementById('colDrawerX').addEventListener('click', closeDrawer);
    document.getElementById('colOverlay').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

    document.getElementById('colTabs').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-t]');
      if (!b) return;
      state.tab = b.dataset.t;
      paintDrawer();
      if (state.tab === 'samples' && !state.list.rows.length) loadSamples(true);
    });

    document.getElementById('colDrawerB').addEventListener('click', onDrawerClick);
  }

  // ── Paint ───────────────────────────────────────────────────────────────────
  // The whole page from current state. Called on load and on each poll, so the drawer is repainted
  // in `live` mode — see paintDrawer.
  function paint() {
    paintScope();
    paintTiles();
    paintTable();
    paintDrawer(true);
  }

  // The scope decides which streams mgmtd enumerates at all, so with none chosen there is nothing to
  // draw and the page says so rather than showing an empty grid that looks like an empty estate.
  const scopeChosen = () => !!scopeParam();

  // Which site, then which of its devices. Above the tiles because it governs them as well as the
  // table. Rebuilt only when it would read differently, so a refresh does not close an open list.
  let scopeDrawn = '';
  function paintScope() {
    const el = document.getElementById('colScope');
    if (!el) return;

    const sites = (state.sites || []).map(x => [x.oid, x.name || x.oid])
      .sort((a, b) => a[1].localeCompare(b[1]));
    const devices = [...new Map(state.streams.filter(s => s.device_oid)
      .map(s => [s.device_oid, (state.all ? siteText(s) + ' / ' : '') + (s.device_name || s.device_target || 'Unknown device')]))]
      .sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true }));

    const pick = (id, label, value, opts) => `<div class="col-pick"><span>${label}</span>
      <select id="${id}" aria-label="${label}">${opts.map(([v, t]) =>
        `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></div>`;

    const html = !sites.length ? ''
      : pick('colSite', 'Site', scopeParam(),
             (scopeChosen() ? [] : [['', 'Select a site']]).concat([[ALL, 'All sites']], sites))
        + (scopeChosen() ? pick('colDevice', 'Device', state.device || ALL, [[ALL, 'All devices']].concat(devices)) : '');
    if (html === scopeDrawn) return;
    scopeDrawn = html;
    el.innerHTML = html;
    window.NMS.utils.enhanceSelects(el);
  }

  function paintTiles() {
    const el = document.getElementById('colTiles');
    if (!el) return;

    // Nothing to summarise before a scope is chosen, and nothing worth summarising while it is being
    // fetched — a row of dashes under a spinning ring is noise.
    if (!scopeChosen() || state.fetching) { el.innerHTML = ''; return; }

    const rows = shownStreams();

    let live = 0, attention = 0, total = 0, ok = 0, latencies = [];
    rows.forEach(s => {
      const h = healthOf(s);
      if (h === 'live') live++;
      if (h === 'failing' || h === 'stale' || h === 'error') attention++;
      const w = s.window || {};
      total += Number(w.total) || 0;
      ok += Number(w.ok) || 0;
      if (w.p50_latency_ms != null) latencies.push(Number(w.p50_latency_ms));
    });

    latencies.sort((a, b) => a - b);
    const p50 = latencies.length ? latencies[Math.floor(latencies.length / 2)] : null;
    const rate = total ? (ok / total) * 100 : null;

    const tile = (k, v, sub, cls) =>
      `<div class="col-tile ${cls || ''}"><span class="col-tile-k">${k}</span>
         <span class="col-tile-v">${v}</span><span class="col-tile-sub">${sub}</span></div>`;

    el.innerHTML =
      tile('Collecting', `${live}<small>/ ${rows.length}</small>`,
           rows.length ? 'streams turning on schedule' : 'no streams in scope') +
      tile('Needs attention', String(attention),
           'failing, stalled or misconfigured', attention ? 'is-alert' : '') +
      tile(`Success · ${state.windowHours}h`,
           rate === null ? '—' : `${rate.toFixed(1)}<small>%</small>`,
           `${total.toLocaleString()} sample${total === 1 ? '' : 's'} collected`,
           rate !== null && rate < 95 ? 'is-warn' : '') +
      tile('Median latency', p50 === null ? '—' : `${p50}<small>ms</small>`,
           'across streams in scope');
  }

  // ── The table ───────────────────────────────────────────────────────────────
  // Streams are grouped by the device they are collected from: a connector belongs to exactly one
  // device, so this is the estate's own hierarchy (site → device → its APIs), and "is this box
  // answering" is the question the table is scanned for. With every site listed the heading names the
  // site too.
  const siteText = (s) => s.site_name || 'No site';
  const deviceText = (s) =>
    (state.all ? siteText(s) + ' / ' : '')
    + ([s.device_name, s.device_target].filter(Boolean).join(' · ') || 'Unknown device');

  // Worst first. The same order sorts the Status column and floats the devices that need attention.
  const HEALTH_ORDER = ['error', 'failing', 'stale', 'never', 'live', 'disabled'];
  const healthRank = (s) => HEALTH_ORDER.indexOf(healthOf(s));
  const HEALTH_CLASS = {
    live: 'st-ok', failing: 'st-fail', error: 'st-fail', stale: 'st-warn', never: 'st-never', disabled: 'st-never',
  };

  // Where each device's heading stands: its site's devices together, and within a site the ones that
  // need looking at first.
  let deviceRanks = new Map();
  function rankDevices() {
    const urgency = (s) => ({ error: 0, failing: 0, stale: 1, never: 2 }[healthOf(s)] ?? 3);
    const groups = new Map();
    shownStreams().forEach(s => {
      const k = deviceText(s);
      const g = groups.get(k) || { k, site: s.site_name || '', oid: s.site_oid || '', urgency: 3 };
      g.urgency = Math.min(g.urgency, urgency(s));
      groups.set(k, g);
    });
    const order = [...groups.values()].sort((a, b) =>
      (!a.site - !b.site) || a.site.localeCompare(b.site) || a.oid.localeCompare(b.oid)
      || (a.urgency - b.urgency) || a.k.localeCompare(b.k, undefined, { numeric: true }));
    deviceRanks = new Map(order.map((g, i) => [g.k, i]));
  }

  // Out of the same polls the bars draw, the newest SPARK_POINTS, so the figure and the bars agree.
  function endpointCell(s) {
    const pts = s.spark || [];
    const sub = [(s.api_type || '').toUpperCase(), pts.length ? `${pts.filter(p => p.ok).length}/${pts.length} ok` : '']
      .filter(Boolean).join(' · ');
    return (s.endpoint_path
      ? `<div class="cell-clip" title="${esc(s.endpoint_path)}">${esc(s.endpoint_path)}</div>`
      : '<span class="muted">—</span>')
      + (sub ? `<div class="cell-sub">${esc(sub)}</div>` : '');
  }

  function lastCell(s) {
    const last = s.last;
    if (!last) return '<span class="muted">never</span>';
    const sub = last.ok ? (last.latency_ms != null ? last.latency_ms + ' ms' : 'ok')
                        : 'HTTP ' + (last.http_status != null ? last.http_status : '—');
    return `<div title="${esc(fmtTs(last.at))}">${esc(relAge(last.at))}</div>
      <div class="cell-sub">${esc(sub)}</div>`;
  }

  function statusCell(s) {
    const h = healthOf(s);
    const why = s.config_error || (h === 'failing' && s.last.error) || '';
    return `<span class="${HEALTH_CLASS[h]}"${why ? ` title="${esc(why)}"` : ''}>${esc(HEALTH_LABEL[h])}</span>`;
  }

  const table = window.NMS.table.create({
    id: 'insight.collection',
    searchPlaceholder: 'Search stream, device, path…',
    empty: () => `<div class="cfg-empty"><b>Nothing is being collected yet</b>
      <div>An API Connector binds a device, a credential and the endpoints to poll. Define one in
        <a href="settings?tab=api-connector">Configuration ▸ API Connector</a> and its streams appear
        here on the first cycle.</div></div>`,
    rowClass: (s) => [state.sel === s.key ? 'is-selected' : '', s.enabled === false ? 'row-off' : '']
      .filter(Boolean).join(' '),
    onRows: (tbody) => tbody.querySelectorAll('[data-stream]').forEach(b =>
      b.addEventListener('click', () => openStream(b.dataset.stream))),
    tools: () => `<span class="tbl-note" id="colStamp"></span>
      <button class="btn-sm col-live" id="colLive" type="button"
              title="Refreshes this page every ${REFRESH_LABEL} — the same refresh as the button in the title bar">
        <span class="col-live-dot"></span>Live · ${REFRESH_LABEL}</button>`,
    onTools: (el) => el.querySelector('#colLive').addEventListener('click', () => {
      state.live = !state.live;
      schedule();
      paintTools();
    }),
    group: { text: deviceText, rank: (s) => deviceRanks.get(deviceText(s)) },
    columns: [
      { key: 'name', label: 'Name', cls: 'col-name', width: 16, filter: 'text',
        text: (s) => s.endpoint_name || 'Unnamed endpoint' },
      { key: 'connector', label: 'Connector', cls: 'col-connector', width: 13, filter: 'enum',
        text: (s) => s.connector_name },
      { key: 'endpoint', label: 'Endpoint', cls: 'col-ep', width: 28, min: 160, filter: 'text',
        text: (s) => s.endpoint_path, cell: endpointCell },
      { key: 'spark', label: 'Recent Polls', cls: 'col-polls', width: 9, min: 140, cell: sparkHtml },
      // Like Expiry: a filter on an age would stop being true while it is being read.
      { key: 'last', label: 'Last Collected', cls: 'col-last', width: 9, min: 116, filter: false, search: false,
        text: (s) => (s.last ? relAge(s.last.at) : ''),
        sortValue: (s) => (s.last ? parseTs(s.last.at)?.getTime() : null), cell: lastCell },
      { key: 'schedule', label: 'Schedule', cls: 'col-sched', width: 7, min: 92, filter: 'enum', search: false,
        text: intervalLabel, sortValue: (s) => Number(s.interval_sec) || 0 },
      { key: 'status', label: 'Status', cls: 'col-status', width: 6, min: 96, filter: 'enum',
        text: (s) => HEALTH_LABEL[healthOf(s)], sortValue: healthRank, cell: statusCell },
      { key: 'act', label: '', cls: 'col-act', fixed: 128, sort: false,
        cell: (s) => `<button class="btn-sm" type="button" data-stream="${esc(s.key)}">View Details</button>` },
    ],
  });

  // No "last polled" summary for the page: streams run on their own intervals, so the newest sample
  // says nothing about the slowest one, and each row carries its own age. This says only that a
  // refresh failed and the screen is not current.
  function paintTools() {
    const stamp = document.getElementById('colStamp');
    if (stamp) stamp.textContent = state.error ? 'Refresh failed — showing last known' : '';
    document.getElementById('colLive')?.classList.toggle('on', state.live);
  }

  function paintTable() {
    const el = document.getElementById('colMain');
    const note = document.getElementById('colNote');
    if (!el) return;

    note.textContent = '';

    if (state.fetching) { el.innerHTML = ringHtml(); return; }
    if (state.booting && scopeChosen()) { el.innerHTML = ''; return; }

    // The sidebar gates the link until a site is named. This is the answer for anyone who arrived by
    // URL anyway.
    if (!scopeChosen()) {
      const sites = state.sites || [];
      el.innerHTML = `<div class="col-panel">
          <div class="col-panel-t">${state.error ? 'Could not read the site list'
            : sites.length ? 'Choose a site' : 'No site configured'}</div>
          <div class="col-panel-s">${state.error ? 'The appliance did not answer. Refresh to try again.'
            : sites.length
              ? 'Pick one above, or All sites to see every device at once.'
              : 'Add one in <a href="settings?tab=sites">Configuration ▸ Sites</a>.'}</div>
        </div>`;
      return;
    }

    rankDevices();
    // Mounted once and then only given new rows, so a refresh does not take the search box away from
    // somebody typing in it.
    if (document.getElementById('colTable')) table.setRows(shownStreams());
    else {
      el.innerHTML = '<div id="colTable"></div>';
      table.mount(document.getElementById('colTable'), shownStreams());
    }
    paintTools();

    if (state.orphans) {
      note.textContent = `${state.orphans} sample stream${state.orphans === 1 ? '' : 's'} in the database no longer `
        + 'match a connector in the configuration — retained until the retention window drops them.';
    }
  }

  function intervalLabel(s) {
    const iv = Number(s.interval_sec) || 0;
    const txt = iv >= 3600 ? Math.round(iv / 3600) + 'h' : iv >= 60 ? Math.round(iv / 60) + 'm' : iv + 's';
    return 'every ' + txt;
  }

  // One bar per poll: height is latency, colour is outcome. A failed poll has no latency worth
  // plotting, so it is drawn full height in red — a break in the rhythm should be the loudest thing
  // in the row, not the shortest bar.
  //
  // Bars keep a fixed narrow width instead of dividing the track between them, and the series is
  // anchored to the RIGHT edge. Dividing would make three samples read as three fat blocks and
  // thirty as hairlines — the same rhythm drawn two unrelated ways — and floating the last bar
  // wherever the count happened to end would put "now" in a different place on every row. Anchored
  // right, the newest poll is always against the Last-collected column, and a short history simply
  // leaves the track empty behind it, which is the honest picture. A column dragged narrower crops the
  // oldest bars ("slice", anchored right) instead of squeezing them all.
  const BAR_W = 4, BAR_GAP = 2;
  const SPARK_POINTS = 20;   // the newest polls the overview sends per stream (kSparkPoints)

  function sparkHtml(s) {
    const pts = s.spark || [];
    if (!pts.length) return '<span class="muted">no polls yet</span>';

    const W = SPARK_POINTS * (BAR_W + BAR_GAP) - BAR_GAP, H = 26;
    const step = BAR_W + BAR_GAP;
    const fit = Math.max(1, Math.floor((W + BAR_GAP) / step));
    const shown = pts.slice(-fit);                       // newest survive a long history
    const x0 = W - (shown.length * step - BAR_GAP);      // right-anchored
    const max = Math.max(1, ...shown.map(p => Number(p.latency_ms) || 0));

    const bars = shown.map((p, i) => {
      const bad = !p.ok;
      const v = Number(p.latency_ms) || 0;
      const hgt = bad ? H : Math.max(2, (v / max) * H);
      const title = `${p.at ? relAge(p.at) : ''} — ${bad ? 'failed' : v + ' ms'}`;
      return `<rect class="${bad ? 'bad' : ''}" x="${(x0 + i * step).toFixed(1)}"
               y="${(H - hgt).toFixed(1)}" width="${BAR_W}" height="${hgt.toFixed(1)}" rx="1.2"
               ><title>${esc(title)}</title></rect>`;
    }).join('');

    const title = `Last ${pts.length} poll${pts.length === 1 ? '' : 's'}`
      + ` · tallest bar = ${max} ms`;
    return `<svg class="col-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMaxYMid slice"><title>${esc(title)}</title>${bars}</svg>`;
  }

  // ── Drawer ──────────────────────────────────────────────────────────────────
  function openStream(key) {
    const s = byKey(key);
    if (!s) return;
    state.sel = key;
    state.tab = 'overview';
    state.list = { rows: [], cursor: null, status: '', loading: false };
    state.sample = null;
    state.sampleErr = '';
    state.sampleOid = s.last ? String(s.last.oid) : '';
    table.paint();
    paintDrawer();
    if (state.sampleOid) loadSample(state.sampleOid);
  }

  function closeDrawer() {
    if (!state.sel) return;
    state.sel = null;
    table.paint();
    paintDrawer();
  }

  // `live` marks the call as coming from the background poll rather than from something the operator
  // did. A poll may refresh Overview — that tab IS live data — but must not touch Samples, Data or
  // Raw: those are a reading of one fixed sample, and rebuilding them every 15 seconds would collapse
  // an opened JSON tree and throw away the scroll position mid-sentence.
  function paintDrawer(live) {
    const drawer = document.getElementById('colDrawer');
    const overlay = document.getElementById('colOverlay');
    const s = state.sel ? byKey(state.sel) : null;

    drawer?.classList.toggle('open', !!s);
    overlay?.classList.toggle('open', !!s);
    if (!s) return;

    document.getElementById('colDrawerT').textContent = s.endpoint_name || 'Unnamed endpoint';
    document.getElementById('colDrawerS').textContent =
      [s.device_name || s.device_target, s.site_name, s.connector_name].filter(Boolean).join(' · ');

    document.querySelectorAll('#colTabs .col-tab').forEach(b =>
      b.classList.toggle('on', b.dataset.t === state.tab));

    if (live && state.tab !== 'overview') return;

    const body = document.getElementById('colDrawerB');
    if (state.tab === 'overview') body.innerHTML = overviewHtml(s);
    else if (state.tab === 'samples') body.innerHTML = samplesHtml(s);
    else if (state.tab === 'data') body.innerHTML = dataHtml(s);
    else body.innerHTML = rawHtml(s);
  }

  function overviewHtml(s) {
    const h = healthOf(s);
    const w = s.window || {};
    const total = Number(w.total) || 0;
    const ok = Number(w.ok) || 0;
    const rate = total ? (ok / total) * 100 : null;
    const obs = observedIntervalSec(s);
    const declared = Number(s.interval_sec) || 0;
    // A quarter off the declared interval is drift worth naming; anything less is scheduler jitter.
    const drift = (obs && declared) ? Math.abs(obs - declared) / declared : 0;

    let banner = '';
    if (s.config_error) {
      banner = `<div class="col-banner bad"><b>This stream cannot run</b>${esc(s.config_error)}.
        Fix it in <a href="settings?tab=api-connector">Configuration ▸ API Connector</a>.</div>`;
    } else if (s.enabled === false) {
      banner = `<div class="col-banner"><b>Collection is switched off</b>
        The item is declared but disabled, so no polls are scheduled for it.</div>`;
    } else if (h === 'failing') {
      banner = `<div class="col-banner bad"><b>Last poll failed</b>${
        esc(s.last.error || ('HTTP ' + (s.last.http_status != null ? s.last.http_status : '—')))}</div>`;
    } else if (h === 'stale') {
      banner = `<div class="col-banner warn"><b>The cycle has stopped</b>
        The last poll succeeded ${esc(relAge(s.last.at))}, but this stream is declared to run
        ${esc(intervalLabel(s))}. The collector is not producing samples for it — check that
        collectord is running and that the connector survived the last commit.</div>`;
    } else if (h === 'never') {
      banner = `<div class="col-banner warn"><b>No sample yet</b>
        The stream is declared and runnable but nothing has come back. The first poll follows shortly
        after a commit; if this persists past a few intervals, check collectord's log.</div>`;
    }

    const mini = (k, v, sub) =>
      `<div class="col-mini-c"><div class="col-mini-k">${k}</div>
        <div class="col-mini-v">${v}</div>${sub ? `<div class="col-tile-sub">${sub}</div>` : ''}</div>`;

    const last = s.last;
    return banner +
      `<div class="col-sec">Cadence</div>
       <dl class="col-kv">
         <dt>Declared</dt><dd>${esc(intervalLabel(s))}${s.enabled === false ? ' · disabled' : ''}</dd>
         <dt>Observed</dt><dd>${obs === null
           ? '<span class="col-null">not enough samples to measure</span>'
           : `every ${Math.round(obs)}s${drift > 0.25
               ? ` <span class="col-state stale">— drifting from the declared ${declared}s</span>`
               : ' <span class="col-state live">— on schedule</span>'}`}</dd>
         <dt>Last collected</dt><dd>${last
           ? `${esc(relAge(last.at))} <span class="col-tile-sub">${esc(fmtTs(last.at))}</span>`
           : '<span class="col-null">never</span>'}</dd>
       </dl>

       <div class="col-sec">Last ${state.windowHours} hours</div>
       ${total ? `<div class="col-ratio" title="${ok} of ${total} succeeded">
           <span style="width:${rate.toFixed(1)}%"></span></div>` : ''}
       <div class="col-mini" style="margin-top:9px">
         ${mini('Samples', total.toLocaleString(), total ? `${ok} ok · ${total - ok} failed` : 'none collected')}
         ${mini('Success', rate === null ? '—' : rate.toFixed(1) + '<small>%</small>', '')}
         ${mini('Latency p50', w.p50_latency_ms != null ? w.p50_latency_ms + '<small>ms</small>' : '—',
                w.max_latency_ms != null ? `max ${w.max_latency_ms} ms` : '')}
         ${mini('Payload', w.avg_bytes != null ? fmtBytes(w.avg_bytes) : '—', 'average response')}
       </div>

       <div class="col-sec">Definition</div>
       <dl class="col-kv">
         <dt>Endpoint</dt><dd><code>${esc(s.endpoint_path || '—')}</code>
           ${s.api_type ? `<span class="col-kind">${esc(s.api_type)}</span>` : ''}</dd>
         <dt>Device</dt><dd>${esc(s.device_name || '—')}
           ${s.device_target ? `<span class="col-tile-sub">${esc(s.device_target)}</span>` : ''}</dd>
         <dt>Site</dt><dd>${esc(s.site_name || '—')}</dd>
         <dt>Connector</dt><dd>${esc(s.connector_name || '—')}</dd>
         <dt>Credential</dt><dd>${esc(s.credential_name || '—')}</dd>
       </dl>

       ${last ? `<div class="col-sec">Last response</div>
       <dl class="col-kv">
         <dt>Outcome</dt><dd>${last.ok
           ? '<span class="col-state live">ok</span>'
           : `<span class="col-state failing">failed</span> ${esc(last.error || '')}`}</dd>
         <dt>HTTP status</dt><dd>${last.http_status != null ? last.http_status : '<span class="col-null">no reply</span>'}</dd>
         <dt>Latency</dt><dd>${last.latency_ms != null ? last.latency_ms + ' ms' : '—'}</dd>
         <dt>Size</dt><dd>${last.bytes != null ? fmtBytes(last.bytes) : '—'}${
           last.truncated ? ' <span class="col-state stale">— stored copy was cut at the 512 KB cap</span>' : ''}</dd>
       </dl>` : ''}`;
  }

  function samplesHtml(s) {
    const l = state.list;
    const filters = [['', 'All'], ['ok', 'Succeeded'], ['fail', 'Failed']].map(([v, label]) =>
      `<button class="col-chip ${l.status === v ? 'active' : ''}" data-sf="${v}" type="button">${label}</button>`).join('');

    if (l.loading && !l.rows.length) return `<div class="col-toolrow">${filters}</div>
      <div class="col-loading">Loading samples…</div>`;

    if (!l.rows.length) return `<div class="col-toolrow">${filters}</div>
      <div class="col-loading">No samples${l.status ? ' matching this filter' : ' recorded for this stream yet'}.</div>`;

    const rows = l.rows.map(r => `
      <button class="col-sample ${String(r.oid) === state.sampleOid ? 'on' : ''}" type="button"
              data-sample="${esc(r.oid)}">
        <span class="col-dot ${r.ok ? 'live' : 'failing'}"></span>
        <span style="min-width:0">
          <span class="col-sample-t">${esc(fmtTs(r.at))}</span>
          ${r.error ? `<span class="col-sample-e">${esc(r.error)}</span>` : ''}
        </span>
        <span class="col-num">${r.http_status != null ? r.http_status : '—'}</span>
        <span class="col-num">${r.latency_ms != null ? r.latency_ms + '<small>ms</small>' : '—'}</span>
        <span class="col-num">${r.bytes != null ? fmtBytes(r.bytes) : (r.body_aged ? '<small>aged</small>' : '—')}</span>
      </button>`).join('');

    return `<div class="col-toolrow">${filters}</div>
      <div class="col-samples">${rows}</div>
      <button class="col-more" id="colMore" type="button" ${l.cursor ? '' : 'disabled'}>${
        l.loading ? 'Loading…' : l.cursor ? 'Load older samples' : 'No older samples in retention'}</button>`;
  }

  // ── Payload views ───────────────────────────────────────────────────────────
  // Which sample is on screen only needs saying when it is not the latest one — otherwise the Data
  // and Raw tabs are simply "what this endpoint is returning", which is what the operator assumed.
  function payloadHeader(s) {
    const m = state.sample && state.sample.meta;
    if (!m || !s.last || String(s.last.oid) === String(m.oid)) return '';
    return `<div class="col-banner"><b>Showing an earlier sample</b>
      Collected ${esc(fmtTs(m.at))}, not the latest — picked on the Samples tab.</div>`;
  }

  function payloadGate(s) {
    if (state.sampleLoading) return `<div class="col-loading">Loading the response…</div>`;
    if (state.sampleErr) return `<div class="col-banner bad"><b>Could not load the sample</b>${esc(state.sampleErr)}</div>`;
    if (!state.sampleOid) return `<div class="col-loading">This stream has no sample to show yet.</div>`;
    const m = state.sample && state.sample.meta;
    if (!m) return `<div class="col-loading">No sample loaded.</div>`;
    if (m.body_aged) {
      return `<div class="col-banner warn"><b>The payload for this sample has been released</b>
        Its timings are kept for the full retention window, but only the most recent samples per
        stream keep their raw response. Open a newer sample to read a payload.</div>`;
    }
    if (state.sample.body == null || state.sample.body === '') {
      return `<div class="col-banner"><b>No response body</b>${
        m.ok ? 'The call succeeded but returned nothing.'
             : esc(m.error || 'The call failed before a response was received.')}</div>`;
    }
    return null;
  }

  function dataHtml(s) {
    const gate = payloadGate(s);
    if (gate !== null) return gate;

    const parsed = parsePayload(state.sample.body);
    if (parsed.kind === 'text') {
      return payloadHeader(s) + `<div class="col-banner warn"><b>Not a structured payload</b>${
        esc(parsed.error || 'The response is neither JSON nor XML, so there is nothing to derive a table from.')}
        Read it on the Raw tab.</div>`;
    }

    const found = findRecords(parsed.value);
    const head = payloadHeader(s) +
      `<dl class="col-kv"><dt>Format</dt><dd>${parsed.kind === 'xml' ? 'XML' : 'JSON'}${
        parsed.root ? ` · <code>&lt;${esc(parsed.root)}&gt;</code>` : ''}</dd>
        <dt>Records</dt><dd>${found.records
          ? `${found.records.length} at <code>${esc(found.path || 'root')}</code>`
          : '<span class="col-null">no repeating record set found</span>'}</dd></dl>`;

    if (!found.records || !found.records.length) {
      return head + `<div class="col-sec">Structure</div><div class="col-tree">${treeHtml(parsed.value)}</div>`;
    }

    return head +
      `<div class="col-sec">Records</div>${recordTableHtml(found.records)}
       <div class="col-sec">Full structure</div><div class="col-tree">${treeHtml(parsed.value)}</div>`;
  }

  // Raw is the stored response. Devices send it minified — one 64 KB line is unreadable — so it is
  // reflowed by default and the exact bytes are one click away. Reflowing only ever changes
  // whitespace, and where that is not good enough (a truncated body, a checksum, anything where the
  // literal bytes are the point) Exact is the same text untouched. Copy and Download always take
  // what is on screen, so what you paste is what you were reading.
  function rawHtml(s) {
    const gate = payloadGate(s);
    if (gate !== null) return gate;

    const m = state.sample.meta;
    const pretty = state.rawPretty ? formatBody(state.sample.body) : null;
    const shown = pretty ? pretty.text : state.sample.body;

    // The toggle is pointless on a payload that has no other form — offering it would imply the
    // page is withholding a nicer one.
    const canPretty = !!(pretty || formatBody(state.sample.body));
    const toggle = canPretty
      ? `<button class="col-btn" id="colFmt" type="button">${state.rawPretty ? 'Exact bytes' : 'Reflow'}</button>`
      : '';
    const failed = state.rawPretty && !pretty && m.truncated
      ? ' · cut mid-structure, so it cannot be reflowed'
      : '';

    return payloadHeader(s) +
      `<div class="col-toolrow">
         ${toggle}
         <button class="col-btn" id="colCopy" type="button">Copy</button>
         <button class="col-btn" id="colDownload" type="button">Download</button>
         <span class="col-stamp">${esc(fmtTs(m.at))} · ${m.bytes != null ? esc(fmtBytes(m.bytes)) : '—'}${
           m.truncated ? ' · cut at the 512 KB cap' : ''}${failed}${
           pretty ? ` · ${pretty.kind}, reflowed` : ''}</span>
       </div>
       <pre class="col-raw" id="colRaw">${esc(shown)}</pre>`;
  }

  // The on-screen text, whichever form is showing — what Copy and Download hand over.
  function shownBody() {
    const body = state.sample ? state.sample.body : '';
    if (!state.rawPretty) return body || '';
    const p = formatBody(body);
    return p ? p.text : (body || '');
  }

  // Reflow a payload for reading, or null when there is nothing to reflow (plain text, or a body cut
  // mid-structure by the collector's cap, which cannot parse and must not be guessed at).
  function formatBody(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return null;

    if (t[0] === '{' || t[0] === '[') {
      try { return { text: JSON.stringify(JSON.parse(t), null, 2), kind: 'JSON' }; }
      catch (_) { return null; }
    }
    if (t[0] === '<') {
      const x = prettyXml(t);
      return x ? { text: x, kind: 'XML' } : null;
    }
    return null;
  }

  // Indent XML by nesting depth. An element whose entire content is text stays on one line —
  // <member>10.0.0.1</member> broken across three lines is more indentation than information.
  function prettyXml(src) {
    const doc = new DOMParser().parseFromString(src, 'application/xml');
    if (doc.querySelector('parsererror') || !doc.documentElement) return null;

    const tokens = src.replace(/\r?\n/g, '').replace(/>\s+</g, '><').split(/(<[^>]*>)/).filter(t => t.trim());
    const out = [];
    let depth = 0;

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i].trim();
      const pad = '  '.repeat(depth);

      if (t.indexOf('</') === 0) {
        depth = Math.max(0, depth - 1);
        out.push('  '.repeat(depth) + t);
        continue;
      }
      if (t[0] !== '<') { out.push(pad + t); continue; }

      const selfClosing = t.slice(-2) === '/>' || t.indexOf('<?') === 0 || t.indexOf('<!') === 0;
      // <tag>text</tag> — collapse the three tokens onto one line.
      if (!selfClosing && tokens[i + 1] && tokens[i + 1][0] !== '<' &&
          tokens[i + 2] && tokens[i + 2].trim().indexOf('</') === 0) {
        out.push(pad + t + tokens[i + 1].trim() + tokens[i + 2].trim());
        i += 2;
        continue;
      }
      out.push(pad + t);
      if (!selfClosing) depth++;
    }

    return out.join('\n');
  }

  function onDrawerClick(e) {
    const sf = e.target.closest('button[data-sf]');
    if (sf) {
      state.list.status = sf.dataset.sf;
      loadSamples(true);
      return;
    }
    if (e.target.closest('#colMore')) { loadSamples(false); return; }

    const sample = e.target.closest('button[data-sample]');
    if (sample) {
      state.sampleOid = sample.dataset.sample;
      state.tab = 'data';
      loadSample(state.sampleOid);
      paintDrawer();
      return;
    }

    if (e.target.closest('#colFmt')) {
      state.rawPretty = !state.rawPretty;
      paintDrawer();
      return;
    }

    const copy = e.target.closest('#colCopy');
    if (copy) {
      navigator.clipboard?.writeText(shownBody());
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1400);
      return;
    }
    if (e.target.closest('#colDownload')) {
      const s = byKey(state.sel);
      const blob = new Blob([shownBody()], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${(s?.endpoint_name || 'sample').replace(/\W+/g, '-')}-${state.sampleOid}.txt`;
      a.click();
      URL.revokeObjectURL(a.href);
    }
  }

  // ── Sample fetches ──────────────────────────────────────────────────────────
  async function loadSample(oid) {
    state.sampleLoading = true;
    state.sampleErr = '';
    if (state.tab === 'data' || state.tab === 'raw') paintDrawer();
    try {
      const d = await window.NMS.utils.fetchJSON('/api/collection/sample?oid=' + encodeURIComponent(oid));
      if (!d) return;
      state.sample = { meta: d, body: d.body };
    } catch (e) {
      state.sample = null;
      state.sampleErr = 'the appliance did not return it (' + e.message + ')';
    }
    state.sampleLoading = false;
    paintDrawer();
  }

  async function loadSamples(reset) {
    const s = byKey(state.sel);
    if (!s || state.list.loading) return;
    if (reset) state.list = { rows: [], cursor: null, status: state.list.status, loading: true };
    else state.list.loading = true;
    paintDrawer();

    const qs = new URLSearchParams({
      connector: s.connector_oid, endpoint: s.endpoint_oid, limit: String(SAMPLE_PAGE),
    });
    if (state.list.status) qs.set('status', state.list.status);
    if (!reset && state.list.cursor) qs.set('before', state.list.cursor);

    try {
      const d = await window.NMS.utils.fetchJSON('/api/collection/samples?' + qs.toString());
      if (d) {
        state.list.rows = state.list.rows.concat(d.rows || []);
        state.list.cursor = d.next_cursor || null;
      }
    } catch (_) {
      state.list.cursor = null;
    }
    state.list.loading = false;
    paintDrawer();
  }

  // ── Payload shaping ─────────────────────────────────────────────────────────
  // Everything below is a best-effort reading of an unknown schema. It never mutates and never hides
  // the original — Raw is one tab away, and any disagreement between the two is resolved in Raw's
  // favour.

  function parsePayload(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return { kind: 'text', value: '' };

    if (t[0] === '{' || t[0] === '[') {
      try { return { kind: 'json', value: JSON.parse(t) }; }
      catch (e) {
        return { kind: 'text', value: text,
                 error: 'the response starts like JSON but does not parse — ' + e.message };
      }
    }

    if (t[0] === '<') {
      try {
        const doc = new DOMParser().parseFromString(t, 'application/xml');
        if (doc.querySelector('parsererror') || !doc.documentElement)
          return { kind: 'text', value: text, error: 'the response is XML but not well-formed' };
        return { kind: 'xml', value: xmlToObj(doc.documentElement), root: doc.documentElement.nodeName };
      } catch (_) {
        return { kind: 'text', value: text, error: 'the XML response could not be parsed' };
      }
    }

    return { kind: 'text', value: text };
  }

  // XML → plain object, in the convention PAN-OS responses are usually read with: attributes carry an
  // `@` prefix, repeated siblings collapse into an array, an element that is only text becomes that
  // text. Lossless enough for a reading, and the Raw tab holds the original either way.
  function xmlToObj(el) {
    const out = {};
    for (let i = 0; i < el.attributes.length; i++) out['@' + el.attributes[i].name] = el.attributes[i].value;

    let text = '';
    const kids = [];
    el.childNodes.forEach(n => {
      if (n.nodeType === 3 || n.nodeType === 4) text += n.nodeValue;
      else if (n.nodeType === 1) kids.push(n);
    });

    if (!kids.length) {
      const t = text.trim();
      if (!Object.keys(out).length) return t;
      if (t) out['#text'] = t;
      return out;
    }

    kids.forEach(k => {
      const v = xmlToObj(k);
      if (out[k.nodeName] === undefined) out[k.nodeName] = v;
      else if (Array.isArray(out[k.nodeName])) out[k.nodeName].push(v);
      else out[k.nodeName] = [out[k.nodeName], v];
    });
    const t = text.trim();
    if (t) out['#text'] = t;
    return out;
  }

  const isRecord = (v) => v && typeof v === 'object' && !Array.isArray(v);

  // Where the repeating rows live. The named paths are tried first because PAN-OS puts them in the
  // same two places every time and guessing would only ever agree with them; the sweep afterwards is
  // for every other API, and simply takes the biggest array of objects it can find.
  const KNOWN_PATHS = [
    ['result', 'entry'], ['response', 'result', 'entry'], ['result', 'members', 'entry'],
    ['result', 'rules', 'entry'], ['entry'], ['result'], ['data'], ['items'], ['records'], ['rows'],
  ];

  function findRecords(root) {
    const at = (obj, path) => path.reduce((o, k) => (o && typeof o === 'object') ? o[k] : undefined, obj);

    for (const p of KNOWN_PATHS) {
      const v = at(root, p);
      if (Array.isArray(v) && v.some(isRecord)) return { records: v.filter(isRecord), path: p.join('.') };
      if (isRecord(v) && Object.keys(v).length && !Object.values(v).some(x => Array.isArray(x) && x.some(isRecord)))
        return { records: [v], path: p.join('.') };
    }

    let best = null;
    const walk = (node, path, depth) => {
      if (depth > 6 || !node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        const recs = node.filter(isRecord);
        if (recs.length && (!best || recs.length > best.records.length))
          best = { records: recs, path: path || 'root' };
        node.slice(0, 5).forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1));
        return;
      }
      Object.keys(node).forEach(k => walk(node[k], path ? path + '.' + k : k, depth + 1));
    };
    walk(root, '', 0);

    return best || { records: null, path: '' };
  }

  // Columns are the union of the records' keys. Identity-ish fields lead — a table whose first column
  // is an internal flag reads as noise however correct it is — and the rest follow by how many
  // records actually carry them, so sparse extras sink to the right instead of pushing rows wide.
  const LEAD_KEYS = ['@name', 'name', '@uuid', 'uuid', 'id', '@id', '@loc', '@location', 'location',
                     '@vsys', 'vsys', 'type', '@type', 'description'];

  function columnsOf(records) {
    const freq = new Map();
    records.slice(0, 200).forEach(r => Object.keys(r).forEach(k => freq.set(k, (freq.get(k) || 0) + 1)));

    const keys = [...freq.keys()];
    const lead = LEAD_KEYS.filter(k => freq.has(k));
    const rest = keys.filter(k => !lead.includes(k))
      .sort((a, b) => (freq.get(b) - freq.get(a)) || a.localeCompare(b));

    return { cols: lead.concat(rest).slice(0, MAX_TABLE_COLS), total: keys.length };
  }

  function cellHtml(v) {
    if (v === null || v === undefined || v === '') return `<span class="col-null">—</span>`;
    if (typeof v !== 'object') return esc(String(v));

    // PAN-OS wraps every list of scalars as { member: [...] }; unwrapping it is the difference
    // between a readable cell and a chip that has to be opened to learn it holds two names.
    if (!Array.isArray(v) && v.member !== undefined) {
      const m = Array.isArray(v.member) ? v.member : [v.member];
      if (m.every(x => typeof x !== 'object')) return esc(m.join(', '));
    }
    if (!Array.isArray(v) && Object.keys(v).length === 1) {
      const [k] = Object.keys(v);
      // XML text node — the wrapper carries nothing.
      if (k === '#text') return esc(String(v[k]));
      // A lone scalar under a lone key ({"enable":"no"}) says more spelled out than a chip reading
      // "{1}" that has to be hovered to learn the same thing.
      if (v[k] === null || typeof v[k] !== 'object') return esc(`${k}=${v[k]}`);
    }

    const json = JSON.stringify(v);
    const label = Array.isArray(v) ? `[${v.length}]` : `{${Object.keys(v).length}}`;
    return `<span class="col-cellchip" title="${esc(json.slice(0, 600))}">${label}</span>`;
  }

  function recordTableHtml(records) {
    const { cols, total } = columnsOf(records);
    if (!cols.length) return `<div class="col-loading">The records carry no fields to tabulate.</div>`;

    const shown = records.slice(0, MAX_TABLE_ROWS);
    const head = cols.map(c => `<th title="${esc(c)}">${esc(c)}</th>`).join('');
    const body = shown.map(r =>
      `<tr>${cols.map(c => `<td title="${esc(typeof r[c] === 'object' ? '' : String(r[c] ?? ''))}">${
        cellHtml(r[c])}</td>`).join('')}</tr>`).join('');

    const more = records.length > shown.length
      ? `<div class="col-note">Showing ${shown.length} of ${records.length} records — the rest are in Raw.</div>`
      : '';
    const cut = total > cols.length
      ? `<div class="col-note">${total - cols.length} further field${total - cols.length === 1 ? '' : 's'}
         are not columns here; every one of them is in the structure below.</div>`
      : '';

    return `<div class="col-table-wrap"><table class="col-table">
        <thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>${more}${cut}`;
  }

  // Collapsible structure view. Depth-first with a node budget: an address-object dump can carry
  // thousands of nodes, and a page that locks up rendering them is worse than one that says so.
  function treeHtml(value) {
    let budget = MAX_TREE_NODES;

    const scalar = (v) => {
      if (v === null) return `<span class="z">null</span>`;
      if (typeof v === 'string') return `<span class="s">"${esc(v.length > 200 ? v.slice(0, 200) + '…' : v)}"</span>`;
      if (typeof v === 'number') return `<span class="n">${esc(v)}</span>`;
      if (typeof v === 'boolean') return `<span class="b">${v}</span>`;
      return esc(String(v));
    };

    const walk = (v, key, depth) => {
      if (budget-- <= 0) return '';
      const label = key === null ? '' : `<span class="k">${esc(key)}</span>: `;

      if (v === null || typeof v !== 'object') return `<div class="leaf">${label}${scalar(v)}</div>`;

      const entries = Array.isArray(v)
        ? v.map((x, i) => [String(i), x])
        : Object.keys(v).map(k => [k, v[k]]);

      if (!entries.length) return `<div class="leaf">${label}<span class="z">${Array.isArray(v) ? '[]' : '{}'}</span></div>`;

      const summary = `${label}<span class="z">${Array.isArray(v) ? `[${v.length}]` : `{${entries.length}}`}</span>`;
      // Only the first two levels start open: deeper than that and the point of a tree is lost.
      return `<details ${depth < 2 ? 'open' : ''}><summary>${summary}</summary>${
        entries.map(([k, x]) => walk(x, k, depth + 1)).join('')}</details>`;
    };

    const html = walk(value, null, 0);
    return budget <= 0
      ? html + `<div class="col-note">Structure truncated — the full response is on the Raw tab.</div>`
      : html;
  }

  // ── Formatting ──────────────────────────────────────────────────────────────
  const fmtTs = (s) => window.NMS.utils.fmtTs(s) === '—' ? (s || '—') : window.NMS.utils.fmtTs(s);

  function fmtBytes(n) {
    const v = Number(n);
    if (!isFinite(v)) return '—';
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(v < 10240 ? 1 : 0) + ' KB';
    return (v / 1048576).toFixed(1) + ' MB';
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────
  function schedule() {
    clearInterval(timer);
    timer = null;
    if (state.live) timer = setInterval(load, REFRESH_MS);
  }

  document.addEventListener('DOMContentLoaded', () => {
    mount();
    load();
    schedule();
    if (window.NMS && window.NMS.onRefresh) window.NMS.onRefresh(load);
  });
}());
