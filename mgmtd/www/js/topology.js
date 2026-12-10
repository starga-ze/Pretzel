/* topology.js — Insight › Site Infrastructure
 *
 * What this page is for
 * ---------------------
 * Prisma Access is not a box you can point at: it is a fabric that scales out and in per region,
 * and the only way an operator or an admin can judge it is to SEE it. So this page draws the
 * estate the way Palo Alto draws it in its own architecture picture — who connects (Mobile Users,
 * Remote Networks), what they connect into (per-region load balancers and gateway nodes), and
 * where the traffic leaves for (Internet/SaaS, private apps behind a Service Connection).
 *
 * Where the drawing comes from
 * ----------------------------
 * Today, one source: GET /api/topology/sase — the last getPrismaAccessIP document each SASE tenant
 * answered with (sase_device.egress_result). That document is an inventory of addresses, and the
 * topology is inferred from two of its fields:
 *
 *   serviceType  gp_gateway  → GlobalProtect gateway on an MU-SPN
 *                swg_proxy   → Explicit Proxy (SWG) on an MU-SPN
 *                gp_portal   → portal: agent config and the gateway list (control plane, not traffic)
 *   addressType  active                → a service node
 *                network_load_balancer → the NLB in front of those nodes
 *                auth_cache_service    → a shared global service, not a per-region node
 *
 * Palo Alto's own vocabulary, used verbatim in the drawing so it matches their diagrams and docs:
 *
 *   MU-SPN   Mobile User Security Processing Node — where mobile-user traffic terminates. The SAME
 *            node type serves GlobalProtect AND Explicit Proxy; the API reports them as two
 *            serviceTypes with their own addresses, not as two kinds of node.
 *   RN-SPN   Remote Network SPN — where branch IPsec tunnels terminate. A remote network is a
 *            SITE, not a class of user: one tunnel from a branch device onboards the whole subnet
 *            behind it. Its addresses come in two roles that face opposite ways — a service IP is
 *            what the branch dials IN to, an active address is where its traffic egresses FROM —
 *            and a tenant is regularly issued one address for both, so the lane draws them as two
 *            slots and marks the shared address rather than listing it twice as two nodes.
 *   SC-CAN   Service Connection Corporate Access Node — the path to the customer's data centre.
 *            An SC-CAN performs NO inspection, which is why the on-premise NGFW at the far end is
 *            drawn as part of this picture: that is where private-app policy is actually enforced.
 *
 * Three kinds of endpoint reach the fabric, and they do NOT map one-to-one onto one node each:
 *
 *   GlobalProtect app        L4 tunnel to the GP Gateway on an MU-SPN
 *   Prisma Browser          L7 proxy session to the Explicit Proxy (SWG). Renamed from "Prisma
 *                            Access Browser" — the SASE status page lists it as Prisma Browser.
 *   Browser + PAC            same SWG, reached by PAC rules instead of the managed browser
 *
 * The two are chained, not exclusive: with GlobalProtect up in full tunnel, a Prisma Browser
 * (or PAC'd browser) session still goes into the L4 tunnel first and is proxied by the SWG behind
 * it — GP Gateway → Explicit Proxy → internet, both hops inside Prisma Access. Only under split
 * tunnel / proxy mode does the proxy session leave the endpoint directly. The drawing carries both:
 * a direct lane from the browser rows, and a chained hop from the gateway group to the proxy group.
 *
 * Prisma Access is Mobile Users + Remote Networks + Service Connections. This API answers for the
 * first two — it reports remote_network addresses for every region a branch is onboarded to — and
 * the SCM deployment read adds the Service Connections. What it does NOT answer for RN is the branch
 * itself: no site names, no tunnel state, no advertised subnets, no BGP. So the RN lane is drawn
 * from addresses only, and says so; when the remote-network read lands it fills a lane that already
 * exists rather than forcing the page to be redrawn.
 *
 * Honesty about "live"
 * --------------------
 * The moving dots say a path EXISTS and the fabric answered — they are not measured throughput.
 * There is no flow telemetry yet; when there is, dot density is where it goes. Scale in/out, by
 * contrast, is real: node sets are diffed against the previous poll, so a gateway that appeared
 * announces itself and one that vanished leaves a marked slot behind for a cycle.
 */
(function () {
  'use strict';

  // Live re-runs exactly what the topbar's refresh button runs (NMS.onRefresh → load), on a timer.
  // One minute matches the tenant probe's own cycle, so a faster poll could only ever redraw the
  // same answer; the interval is stated on the button rather than left to be guessed at.
  // How many branches the endpoint card names before it stops. Past this the rows stop being a card
  // and become a table, and the drawer is where a list belongs.
  const RN_SITE_ROWS = 6;

  const REFRESH_MS = 60000;
  const REFRESH_LABEL = '1m';

  // Composition is a daemon round trip, not a device call — it settles in tens of milliseconds. The
  // retry is therefore fast and the ceiling low: if topologyd has not answered in a couple of
  // seconds it is not busy, it is not answering, and the page should say that instead of spinning.
  const PENDING_RETRY_MS = 400;

  // What the ring paces itself against while the answer is outstanding. NOT a hold: the picture
  // goes up the moment the composition is in hand, however early that is. This is only the scale
  // the arc fills on, so a wait that is genuinely slow still reads as progress rather than a
  // stalled circle — and it stops short of full until the answer actually lands.
  const COMPOSE_PACE_MS = 2000;

  // How long to keep asking before calling it a failure.
  const COMPOSE_TIMEOUT_MS = 15000;
  const PX_PER_SEC = 92;         // packet speed, so a long path is not also a slow one
  const NS = 'http://www.w3.org/2000/svg';

  const esc = (s) => window.NMS.utils.esc(s);

  // ── Vocabulary ──────────────────────────────────────────────────────────────
  // serviceType → how it is drawn. `flow` decides which lane an inbound link belongs to.
  const SVC = {
    gp_gateway: { label: 'MU-SPN · GlobalProtect', sub: 'GlobalProtect Gateway', tone: 'gw', flow: 'mu',
                  note: '', egress: true },
    swg_proxy:  { label: 'MU-SPN · Explicit Proxy', sub: 'Secure Web Gateway', tone: 'swg', flow: 'swg',
                  note: '', egress: true },
    gp_portal:  { label: 'GP Portal', sub: 'agent config + gateway list', tone: 'portal', flow: 'ctl',
                  note: 'control plane', egress: false },
    // Remote networks are onboarded to a Prisma Access location like any other service, and this same
    // API reports them — service_ip is where the branch's IPsec tunnel lands, plus the egress IPs.
    remote_network: { label: 'RN-SPN · Remote Network', sub: 'branch IPsec termination', tone: 'rn',
                      flow: 'rn', note: '', egress: true },
  };
  const svcOf = (k) => SVC[k] || { label: k || 'unknown service', sub: '', tone: 'other', flow: 'mu',
                                   note: 'unrecognised serviceType', egress: false };

  // The three ways user traffic can land in a traffic region. Which of them a tenant has bought is
  // one of the questions this picture gets asked, and a region that answers with only one of the
  // three used to be drawn as though the other two were not part of the vocabulary. They are always
  // drawn now — an absent one as the empty slot it is, in the same hatched "not configured"
  // treatment the endpoint cards already use, so "no proxy in Hong Kong" reads as a fact about the
  // tenant rather than as a region that happens to look shorter than its neighbour.
  const BASELINE_SVC = ['gp_gateway', 'swg_proxy', 'remote_network'];

  // `active` in this API means "an in-service egress address for this location" — it does not say
  // which node is currently carrying a session, and nothing in the payload does. Per-node liveness
  // would have to come from another source, so the label must not imply we know it.
  const ADDR_LABEL = {
    active: 'egress address',
    network_load_balancer: 'load balancer',
    auth_cache_service: 'auth cache',
    // Palo Alto's own word for it: the Service Endpoint Address on an IPSec termination node, which
    // is what a branch CPE is configured to dial. "Service IP" is the field name, not the concept.
    service_ip: 'service endpoint',
    pre_allocated: 'pre-allocated',
  };

  const ICONS = {
    mobile: '<path d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><line x1="9" y1="17" x2="15" y2="17"/>',
    branch: '<path d="M3 21h18"/><path d="M5 21V7l7-4 7 4v14"/><path d="M10 21v-5h4v5"/>',
    cloud:  '<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
    globe:  '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18z"/>',
    shield: '<path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.3-7.5 9.5-4.4-1.2-7.5-4.9-7.5-9.5V6z"/>',
    server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><line x1="7" y1="7.5" x2="7.01" y2="7.5"/><line x1="7" y1="16.5" x2="7.01" y2="16.5"/>',
    // The four Prisma Access cards. Each says what the card IS rather than decorating it: the control
    // plane is the knobs and not the traffic; the data plane is the layers traffic moves through; a
    // Service Connection is a link built into your network; a ZTNA connector is a thing that plugs in
    // from the inside and dials out.
    sliders: '<line x1="3.5" y1="8" x2="20.5" y2="8"/><circle cx="9" cy="8" r="2.3"/>' +
             '<line x1="3.5" y1="16" x2="20.5" y2="16"/><circle cx="15" cy="16" r="2.3"/>',
    layers:  '<path d="M12 3 3 7.5l9 4.5 9-4.5L12 3z"/><path d="M3 13 12 17.5 21 13"/>',
    link:    '<path d="M10.5 13.2a5 5 0 0 0 7.4.4l2.4-2.4a5 5 0 0 0-7-7l-1.4 1.3"/>' +
             '<path d="M13.5 10.8a5 5 0 0 0-7.4-.4l-2.4 2.4a5 5 0 0 0 7 7l1.4-1.3"/>',
    plug:    '<path d="M9 2.5v5M15 2.5v5"/><path d="M6 7.5h12v3.2a6 6 0 0 1-12 0V7.5z"/><path d="M12 17v4.5"/>',
    // A page being read: what the drawer holds is the list behind whatever the card summarises.
    detail: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5"/><path d="M8 8h6M8 12h4"/>' +
            '<circle cx="16.5" cy="15.5" r="3.2"/><path d="m19 18 2.2 2.2"/>',
  };

  // Every card opens its detail the same way: this button, in the same corner, and nothing else.
  // A card that is itself clickable teaches nothing about which parts of a drawing are clickable —
  // the reader has to try. One mark, repeated, is a rule the eye learns once.
  const detailBtn = (kind, key, label) =>
    `<button class="topo-det" type="button" data-det="${esc(kind)}" data-detk="${esc(key == null ? '' : key)}"
             title="${esc(label || 'Detail')}" aria-label="${esc(label || 'Detail')}">
       <svg viewBox="0 0 24 24">${ICONS.detail}</svg>
     </button>`;

  const state = {
    site: '',           // '' = Overview; otherwise the scope being drawn
    booting: true,      // first load after a restored scope — draws nothing rather than a wrong empty
    tenants: [],
    ngfw: [],           // on-premise firewalls — the far end of a Service Connection
    region: 'all',      // kept for the per-region dimming; no longer exposed as a control
    live: true,
    flow: true,
    pending: false,     // topologyd has been asked for this site but has not answered yet
    composing: false,   // the ring is on screen and owns the deck until it finishes
    answered: false,    // the composition arrived; the ring may complete
    siteList: [],       // sites as topologyd knows them — the selector no longer infers them
    sources: {},        // per-source counts, so the decks can say WHICH input is missing
    planeOpen: true,    // the data-plane frame — collapsed, the regions fold into one summary row
    view: 'fabric',     // which deck is on screen: 'fabric' | 'ngfw'
    links: [],          // NGFW → fabric/peer edges, composed by topologyd
    shape: {},          // which end is the hub — {kind, tenants, ...}, also from topologyd
    fwOpen: {},         // firewall oid → its interfaces are shown, where it differs from the rest
    ngfwOpenAll: null,  // null = decide from the device count; true/false = the operator decided
    fwQuery: '',        // the NGFW deck's search, and its All / Attention filter
    fwFilter: 'all',
    detail: null,       // { kind, key } of the panel on screen, so a refresh can put it back
    layers: {},         // device oid → { reachable, credential, api } from /api/status/devices
    selected: null,     // node key currently open in the drawer
    generatedAt: '',
    error: '',
  };

  try { state.planeOpen = localStorage.getItem('topo.plane') !== 'closed'; } catch (_) { /* private mode */ }

  // Come back where you left off. Restoring is NOT a scope change: no ring, because the operator did
  // not ask for anything — they returned to a page they were already on, and a two-second ceremony
  // for that reads as the app being slow rather than as it working.
  state.site = window.NMS.utils.siteScope.get();

  // Everything on the page is scoped by site: the SASE tenant that serves it, and the firewalls that
  // sit in it. A site with no SASE tenant is a legitimate answer — the fabric deck says so.
  function siteList() {
    // topologyd sends the declared sites; devices contribute any the config did not list. A site
    // with nothing in it stays selectable — an empty deck under it is an answer.
    const seenSite = new Map();
    state.siteList.forEach(x => {
      if (x && x.oid) seenSite.set(x.oid, { oid: x.oid, name: x.name || x.oid, tenants: 0, fw: 0 });
    });
    const add = (oid, name) => {
      if (!seenSite.has(oid)) seenSite.set(oid, { oid, name: name || 'Unassigned', tenants: 0, fw: 0 });
      return seenSite.get(oid);
    };
    state.tenants.forEach(t => { add(t.site || '', t.site_name).tenants++; });
    state.ngfw.forEach(d => { add(d.site || '', d.site_name).fw++; });
    return [...seenSite.values()].sort((a, b) => (a.oid ? 0 : 1) - (b.oid ? 0 : 1) || a.name.localeCompare(b.name));
  }

  const tenantsForSite = () =>
    state.site ? state.tenants.filter(t => (t.site || '') === state.site) : state.tenants;
  const ngfwForSite = () =>
    state.site ? state.ngfw.filter(d => (d.site || '') === state.site) : state.ngfw;

  // address sets from the previous poll, per tenant oid — the basis for scale in/out marking.
  const seen = {};
  let timer = null;
  let pendingTimer = null;
  let ringTimer = null;      // drives the progress ring
  let composeStart = 0;
  let pendingSince = 0;      // when the current run of pending answers began
  let model = null;

  // ── Model ───────────────────────────────────────────────────────────────────
  // One tenant's getPrismaAccessIP document → zones, each with its service groups. Nothing is
  // invented here: every node in the drawing is one address the tenant actually answered with.
  function buildModel(tenant) {
    const doc = tenant && tenant.egress;
    const zonesRaw = (doc && Array.isArray(doc.result)) ? doc.result : [];
    const prev = seen[tenant.oid] || null;
    const now = Date.now() / 1000;
    const live = new Set();

    const zones = zonesRaw.map((z, zi) => {
      const groups = {};
      (Array.isArray(z.address_details) ? z.address_details : []).forEach((a) => {
        const key = a.serviceType || 'unknown';
        const g = groups[key] || (groups[key] = { svc: key, spec: svcOf(key), nodes: [], lbs: [], aux: [] });
        const node = {
          address: a.address || '',
          addressType: a.addressType || '',
          serviceType: key,
          created: Number(a.create_time) || 0,
          allowListed: a.allow_listed,
          regionalFqdn: a.ep_regional_fqdn || '',
          lbActive: a.network_load_balancer_active,
          zone: z.zone || '',
          raw: a,
        };
        node.key = nodeKey(z.zone, node.address, node.addressType);
        node.age = node.created ? Math.max(0, now - node.created) : 0;
        node.isNew = !!prev && !prev.has(node.key);
        live.add(node.key);

        if (a.addressType === 'network_load_balancer') g.lbs.push(node);
        else if (a.addressType === 'active' || a.addressType === 'service_ip' ||
                 a.addressType === 'pre_allocated') g.nodes.push(node);
        else g.aux.push(node);
      });

      const list = Object.values(groups).sort((a, b) => order(a.svc) - order(b.svc));
      const dataplane = list.some(g => g.spec.egress && (g.nodes.length || g.lbs.length));
      // Read before the placeholders go in: both are statements about what the tenant ANSWERED
      // with, and a slot standing in for something absent must not change either of them.
      const auxOnly = list.every(g => !g.nodes.length && !g.lbs.length && g.aux.length);

      // Only in the regions that carry traffic. A portal region has no MU-SPN to be missing.
      if (dataplane) {
        BASELINE_SVC.forEach((svc) => {
          if (!groups[svc]) list.push({ svc, spec: SVC[svc], nodes: [], lbs: [], aux: [], absent: true });
        });
        list.sort((a, b) => order(a.svc) - order(b.svc));
      }
      return {
        zi,
        name: z.zone || 'unnamed zone',
        geoFqdn: z.ep_geo_lb_fqdn || '',
        geoCname: z.ep_geo_lb_cname || '',
        subnets: (z.zone_subnet || []).slice(),
        subnets6: (z.zone_subnet_v6 || []).slice(),
        v6: (z.address_details_v6 || []).slice(),
        groups: list,
        dataplane,
        auxOnly,
        // How much of a region there is to see. Collapsed, the frame shows exactly one region, and
        // which one it picks is the whole impression a viewer gets of the fabric — alphabetical put
        // a one-lane region in front of a three-lane one and made the tenant look emptier than it is.
        lanes: list.filter(g => !g.absent && (g.nodes.length || g.lbs.length)).length,
        addrs: list.reduce((a, g) => a + g.nodes.length + g.lbs.length + g.aux.length, 0),
        raw: z,
      };
    });

    // Departed addresses: shown once, in the group they used to sit in, so a scale-in is visible
    // rather than silent. They are not carried into the next snapshot.
    const gone = [];
    if (prev) prev.forEach((k) => { if (!live.has(k)) gone.push(k); });
    zones.forEach((z) => {
      z.groups.forEach((g) => {
        g.goneNodes = gone.filter(k => k.indexOf(z.name + '|') === 0 && (prevSvc[k] === g.svc))
                          .map(k => ({ key: k, address: k.split('|')[1], addressType: k.split('|')[2] || '' }));
      });
    });

    seen[tenant.oid] = live;
    zonesRaw.forEach((z) => (z.address_details || []).forEach((a) => {
      prevSvc[nodeKey(z.zone, a.address, a.addressType)] = a.serviceType || 'unknown';
    }));

    // Data-plane regions first — that is where user traffic actually lands — and among those, the
    // most populated first. Name order is the last tie-break, not the first: it is stable, which is
    // all it was ever doing here.
    zones.sort((a, b) => (b.dataplane - a.dataplane) || (a.auxOnly - b.auxOnly) ||
                         (b.lanes - a.lanes) || (b.addrs - a.addrs) || a.name.localeCompare(b.name));
    zones.forEach((z, i) => { z.zi = i; });

    // A remote network is counted in three figures rather than one. Its addresses play OPPOSITE
    // roles — a service IP is where a branch dials IN, an active address is where its traffic leaves
    // FROM — and a small tenant is issued the same address for both. One figure over the two said
    // "2 addresses" about one address, and put an inbound tunnel endpoint in the allow-list card,
    // which is the one place on this page where a wrong address is acted on rather than read.
    const counts = { gw: 0, swg: 0, portal: 0, lb: 0,
                     rnEgress: 0, rnService: 0, rnPre: 0, rnZones: 0, rnSites: [], egressIps: [] };
    const egressSeen = new Set();
    // The branch sites themselves. `node_name` is the one field in this payload that names a thing
    // the customer owns rather than a thing Prisma Access allocated, and it only ever appears on
    // remote_network entries. It is a LIST because several sites share one address: they are
    // onboarded to the same IPsec termination node, which is what the aggregate-bandwidth model does.
    const rnSite = new Map();
    zones.forEach((z) => z.groups.forEach((g) => {
      counts.lb += g.lbs.length;
      if (g.svc === 'gp_gateway') counts.gw += g.nodes.length;
      if (g.svc === 'swg_proxy') counts.swg += g.nodes.length;
      if (g.svc === 'gp_portal') counts.portal += g.nodes.length;
      if (g.svc === 'remote_network' && !g.absent && g.nodes.length) {
        counts.rnZones++;
        counts.rnEgress  += g.nodes.filter(n => n.addressType === 'active').length;
        counts.rnService += g.nodes.filter(n => n.addressType === 'service_ip').length;
        counts.rnPre     += g.nodes.filter(n => n.addressType === 'pre_allocated').length;
        g.nodes.forEach(n => (Array.isArray(n.raw && n.raw.node_name) ? n.raw.node_name : [])
          .forEach((nm) => {
            const name = String(nm || '').trim();
            if (!name) return;
            const e = rnSite.get(name) || { name, zones: [] };
            if (e.zones.indexOf(z.name) < 0) e.zones.push(z.name);
            rnSite.set(name, e);
          }));
      }
      // Only `active` is an egress address. A service IP is the far end of a branch's tunnel and a
      // pre-allocated one carries nothing yet; an allow-list built from either is wrong in a way
      // nobody notices until the traffic it was meant to admit is the traffic it blocks. Deduplicated
      // on zone and address, so a region that answers twice for one address still lists it once.
      if (g.spec.egress) g.nodes.forEach((n) => {
        if (n.addressType !== 'active') return;
        const k = z.name + '|' + n.address;
        if (egressSeen.has(k)) return;
        egressSeen.add(k);
        counts.egressIps.push({ address: n.address, zone: z.name });
      });
    }));

    counts.rnSites = [...rnSite.values()].sort((a, b) => a.name.localeCompare(b.name));

    // The regions that carry user traffic are the picture; portals and the global auth cache are
    // supporting cast and get a compact strip rather than a lane of their own.
    const dataZones = zones.filter(z => z.dataplane);
    const ctlZones = zones.filter(z => !z.dataplane);

    return { tenant, zones, dataZones, ctlZones, counts };
  }
  // An address is identified by its ROLE as well as by itself. A remote network is regularly issued
  // one address that answers twice — once as the service IP a branch dials in to, once as the egress
  // source its traffic leaves from — and keyed on the address alone the two entries collided: one
  // drawer for two roles, one anchor for two cards. The role is part of what the tenant answered, so
  // it is part of the identity. `|` stays the separator and the address stays the second field, which
  // is what the withdrawal list reads back out.
  const nodeKey = (zone, addr, type) => (zone || '') + '|' + (addr || '') + '|' + (type || '');

  const prevSvc = {};   // node key → serviceType, so a departed address keeps its lane
  const order = (svc) => (svc === 'gp_gateway' ? 0 : svc === 'swg_proxy' ? 1 : svc === 'gp_portal' ? 2 : 3);

  const visibleZone = (z) => state.region === 'all' || z.name === state.region;

  // ── Render: control strip ───────────────────────────────────────────────────
  function barHtml() {
    const t = tenantsForSite();
    const fw = ngfwForSite();
    const scope = `${t.length} SASE · ${fw.length} NGFW`;

    // No site control here any more: the scope lives in the sidebar, inside the section it governs
    // (see NMS.utils.siteScope). What stays is the figure for the scope in force — the bar's job is
    // to say what is on screen, not to choose it.
    return `<div class="topo-bar">
        <div class="topo-bar-group">
          <span class="topo-stamp">${esc(scope)}</span>
        </div>
        <span class="topo-bar-spacer"></span>
        <button class="topo-toggle ${state.flow ? 'on' : ''}" id="topoFlow" type="button">
          <span class="topo-live-dot"></span>Flow</button>
        <button class="topo-toggle ${state.live ? 'on' : ''}" id="topoLive" type="button"
                title="Refreshes this page every ${REFRESH_LABEL} — the same refresh as the button in the title bar">
          <span class="topo-live-dot"></span>Live · ${REFRESH_LABEL}</button>
        <span class="topo-stamp">${freshness()}</span>
      </div>`;
  }

  // There is no scope-wide "last polled" summary. One number over a whole site could only ever be
  // the newest contributing timestamp, and that is three unsynchronised cycles deep — the collectord
  // probe, mgmtd's topology cache, and this page's own refresh — so it reads as a couple of minutes
  // behind even when nothing is wrong. Each lane and each node states its own age instead, which is
  // the number an operator can actually act on. Only a failed refresh still speaks here.
  function freshness() {
    if (state.error) return `<b style="color:var(--red)">${esc(state.error)}</b> — showing last known`;
    return '';
  }

  function ageSeconds(iso) {
    const t = Date.parse(String(iso).replace(/([+-]\d{2})$/, '$1:00'));
    return isFinite(t) ? Math.max(0, (Date.now() - t) / 1000) : 0;
  }

  function relStamp(iso) {
    // postgres `OF` renders a whole-hour offset as "+09"; Date.parse wants "+09:00".
    const t = Date.parse(String(iso).replace(/([+-]\d{2})$/, '$1:00'));
    if (!isFinite(t)) return iso;
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return Math.round(s) + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return window.NMS.utils.fmtTs(new Date(t));
  }

  // ── Render: the two outer columns ───────────────────────────────────────────
  // How many, not which. These four cards all describe things a tenant will have several of, and a
  // card that lists them becomes a table that grows with the estate — at four Service Connections it
  // is already taller than the picture can afford, and it still cannot show a connection's subnets,
  // its tunnel or its region without becoming taller again. So the card answers the one question it
  // can answer at a glance — is there any, and how many — and the detail mark opens everything else.
  // Counts also age well: they are the same height on the day the tenant has forty.
  // A line of figures, not a row of boxes. Each count is already sitting inside a card with a border
  // and a title, so putting every number in a pill of its own was a third frame around a single
  // digit — chrome competing with the one thing worth reading. The number takes the card's own
  // colour and the word after it stays quiet, which is the whole hierarchy this needs.
  const cnt = (n, one, many) =>
    `<span class="topo-stat"><b>${n}</b>${esc(n === 1 ? one : (many || one + 's'))}</span>`;
  const cntHealth = (up, total, word) => total
    ? `<span class="topo-stat is-health"><span class="topo-dot ${up === total ? 'ok' : 'bad'}"></span>
         <b>${up}/${total}</b>${esc(word)}</span>`
    : '';
  const cnts = (...items) => `<div class="topo-stats">${items.filter(Boolean).join('')}</div>`;

  // Icon, title, subtitle — the same block on every card, so a heading is a heading wherever it
  // appears. The icon takes the card's own tone; the words never do.
  const cardHead = (icon, title, sub) => `<div class="topo-hd">
      <span class="topo-hd-ic"><svg viewBox="0 0 24 24">${icon}</svg></span>
      <span class="topo-hd-x">
        <span class="topo-hd-t">${esc(title)}</span>
        ${sub ? `<span class="topo-hd-s">${esc(sub)}</span>` : ''}
      </span>
    </div>`;

  function endCard(id, tone, icon, name, sub, body, pending, det) {
    return `<div class="topo-end ${pending ? 'is-pending' : ''}" id="${id}"
                 style="--topo-tone:var(--tc-${tone})">
        ${det ? detailBtn(det, '', name) : ''}
        ${cardHead(icon, name, sub)}
        <div class="topo-end-body">${body}</div>
      </div>`;
  }

  function edgeColumn(m) {
    const c = m.counts;
    // Endpoint kinds, not lanes: one host can be several of these at once, which is exactly how a
    // GlobalProtect tunnel and a browser proxy session end up stacked on each other.
    const mu = endCard('end-mu', 'gw', ICONS.mobile, 'Mobile Users', 'MU · three ways in', `
        <div class="topo-lane" id="ep-gp"><span class="topo-mini-dot" style="--topo-tone:var(--tc-gw)"></span>
          <span class="topo-lane-nm">GlobalProtect app</span><span class="topo-lane-l">L4</span></div>
        <div class="topo-lane" id="ep-pab"><span class="topo-mini-dot" style="--topo-tone:var(--tc-swg)"></span>
          <span class="topo-lane-nm">Prisma Browser</span><span class="topo-lane-l">L7</span></div>
        <div class="topo-lane" id="ep-pac"><span class="topo-mini-dot" style="--topo-tone:var(--tc-swg)"></span>
          <span class="topo-lane-nm">Browser + PAC</span><span class="topo-lane-l">L7</span></div>`,
        false, 'mu');

    // "Remote Users" was the wrong noun and it cost the picture the one thing that makes an RN
    // different from an MU: nothing here is a user. A branch device builds ONE IPsec tunnel and the
    // whole subnet behind it is onboarded — people, printers, servers alike, none of them running an
    // agent, none of them authenticating. It is a site, so it is named as one.
    //
    // Built as the Mobile Users card is built: a row per fact about how this endpoint attaches, each
    // row the place a link physically leaves. The variety on the MU card is the three modes; on this
    // one it is the two addresses, which point in opposite directions — `IN` is what a branch
    // firewall is configured to dial, `OUT` is what the internet sees its traffic come from. Naming
    // the direction on each row is the whole reason to draw them as rows rather than as one figure.
    const rnLane = (id, tone, name, tag, n) =>
      `<div class="topo-lane"${id ? ` id="${id}"` : ''}><span class="topo-mini-dot" style="--topo-tone:var(--tc-${tone})"></span>
         <span class="topo-lane-nm">${esc(name)}</span>${n === undefined ? '' : `<b>${n}</b>`}
         <span class="topo-lane-l">${esc(tag)}</span></div>`;

    // The rows ARE the branches. This card is the endpoint — the thing at the customer's end of the
    // tunnel — so naming it "Branch IPsec tunnel" and counting addresses under it described the
    // fabric's side of the link from the customer's side of the picture. The API has been answering
    // with the site names all along (`node_name`); they were being thrown away.
    const sites = c.rnSites || [];
    const shownSites = sites.slice(0, RN_SITE_ROWS);
    const siteRows = shownSites.map((x, i) =>
      `<div class="topo-lane" id="ep-rn-${i}" title="${esc(x.name + ' — onboarded in ' + x.zones.join(', '))}">
         <span class="topo-mini-dot" style="--topo-tone:var(--tc-rn)"></span>
         <span class="topo-lane-nm">${esc(x.name)}</span><span class="topo-lane-l">L3</span></div>`).join('') +
      (sites.length > shownSites.length
        ? `<div class="topo-lane is-more">+${sites.length - shownSites.length} more</div>` : '');

    const rn = (c.rnEgress || c.rnService)
      // No names is a real answer from an older tenant, not a reason to draw nothing: the generic
      // row still stands and still carries the link, with the two address roles counted beside it.
      ? endCard('end-rn', 'rn', ICONS.branch, 'Remote Networks',
                sites.length ? 'RN · branch sites over IPsec' : 'RN · a branch subnet, not a user',
        sites.length ? siteRows : `
          ${rnLane('ep-rn', 'rn', 'Branch IPsec tunnel', 'L3')}
          ${rnLane('', 'rn', 'Tunnel endpoint', 'IN', c.rnService)}
          ${rnLane('', 'rn', 'Egress address', 'OUT', c.rnEgress)}
          ${c.rnPre ? rnLane('', 'pending', 'Pre-allocated', 'RSVD', c.rnPre) : ''}`, false, 'rn')
      // Nothing onboarded is the tenant's own answer, not a read still to come: this same API reports
      // serviceType remote_network for every region a branch is onboarded to. The row still stands —
      // it is the way in this endpoint would use — and carries no link, because there is no RN-SPN
      // for one to land on.
      : endCard('end-rn', 'pending', ICONS.branch, 'Remote Networks', 'RN · a branch subnet, not a user', `
          ${rnLane('', 'pending', 'Branch IPsec tunnel', 'L3')}
          <div class="topo-end-line"><span class="topo-tag pending">not configured</span></div>`, true, 'rn');

    return `<div class="topo-col topo-col-edge">${mu}${rn}</div>`;
  }

  function destColumn(m) {
    // An allow-list is written per region as often as it is written whole, so each address says where
    // it egresses from. Not folded: this column is one card in a full-height lane, so the fold was
    // hiding most of the answer in a card that had the room for all of it — and the answer to "which
    // source IPs must my allow-list carry" is the list, not its first four. The list takes the
    // column's slack and scrolls inside itself only for a tenant with more addresses than the column
    // is tall, which keeps the card's height a property of the layout rather than of the estate.
    const ips = m.counts.egressIps;
    const rows = ips.map(x => `<span class="topo-ip">${esc(x.address)}
        <em>(${esc(x.zone)})</em></span>`).join('');
    const net = endCard('dst-net', 'ok', ICONS.globe, 'Internet & SaaS', 'egress from the fabric', `
        <div class="topo-end-line">Egress addresses <b>${ips.length}</b></div>
        <div class="topo-ips">${rows}</div>`, false, 'net');

    // Only the destination that is NOT the customer's own estate. Everything private — the two
    // hand-offs, the firewall, and what sits behind it — stacks in the middle column, so the private
    // half of the picture reads top to bottom in one place instead of jumping a column mid-thought.
    return `<div class="topo-col topo-col-dest">${net}</div>`;
  }

  // ── Render: a zone lane ─────────────────────────────────────────────────────
  // An NLB has three states, and they are not "on / off". The tenant says `false` explicitly for a
  // GlobalProtect gateway whose IP-Optimization NLB is allocated but not carrying traffic; for an
  // explicit-proxy NLB it says nothing at all — that one is the published regional entry point
  // (ep_regional_fqdn), not an optional layer, so there is no flag to report. Rendering an absent
  // flag as "active" would be inventing an answer the API never gave.
  function lbState(n) {
    if (n.lbActive === true) return 'active';
    if (n.lbActive === false) return 'allocated · idle';
    return n.regionalFqdn ? 'regional entry point' : 'state not reported';
  }

  function nodeCard(n, cls) {
    const sub = n.addressType === 'network_load_balancer'
      ? lbState(n)
      : (ADDR_LABEL[n.addressType] || n.addressType || 'node');
    return `<button class="topo-node ${cls}" data-node="${esc(n.key)}" type="button"
              title="${esc(n.address + ' · ' + sub + ' · ' + n.serviceType)}">
        <span class="topo-node-ip">${esc(n.address)}</span>
        <span class="topo-node-sub">${esc(sub)}</span>
      </button>`;
  }

  // An address the tenant stopped answering with, shown once in the lane it used to sit in.
  const goneCards = (list) => (list || []).map(x =>
    `<span class="topo-node is-gone"><span class="topo-node-ip">${esc(x.address)}</span>
       <span class="topo-node-sub">withdrawn</span></span>`).join('');
  const goneCardsOf = (g) => goneCards(g.goneNodes);

  // A remote network is not built like an MU-SPN and must not borrow its grid. Nothing load-balances
  // in front of it — a branch's IPsec tunnel terminates on the SPN itself — and its addresses are not
  // a pool of equivalent nodes. They are ROLES: a service endpoint is the peer address a branch CPE
  // dials, an active address is the source the internet sees that branch's traffic leave from. Drawn
  // per role, a tenant issued a single address for both got it printed twice and read as two nodes,
  // so the cards are per ADDRESS and the slot names the role.
  function rnGroup(z, g, gi) {
    const byAddr = new Map();
    g.nodes.forEach((n) => {
      const e = byAddr.get(n.address) || { node: n, roles: [] };
      // The drawer opens on the card, so the card is keyed on the egress entry where there is one:
      // that is the address an operator is looking up when they click it.
      if (n.addressType === 'active') e.node = n;
      if (e.roles.indexOf(n.addressType) < 0) e.roles.push(n.addressType);
      byAddr.set(n.address, e);
    });

    const allEndpoints = byAddr.size > 0 &&
      [...byAddr.values()].every(e => e.roles.indexOf('service_ip') >= 0);

    // Named by the tenant on the service-endpoint entry: the node the branch tunnels terminate on.
    // It belongs to the address, not to a column of its own, so it rides the card's title.
    const fqdn = (g.nodes.find(n => n.raw && n.raw.node_fqdn) || { raw: {} }).raw.node_fqdn || '';

    const cards = [...byAddr.values()].map((e) => {
      const roles = e.roles.slice().sort((a, b) => (a === 'service_ip' ? -1 : 1));
      const sub = allEndpoints ? z.name + ' · address' : (ADDR_LABEL[roles[0]] || roles[0] || 'node');
      const n = e.node;
      return `<button class="topo-node ${n.isNew ? 'is-new' : ''}" data-node="${esc(n.key)}" type="button"
                title="${esc(n.address + ' · ' + roles.map(r => ADDR_LABEL[r] || r).join(' · ') +
                             (fqdn ? ' · ' + fqdn : ''))}">
          <span class="topo-node-ip">${esc(n.address)}</span>
          <span class="topo-node-sub">${esc(sub)}</span>
        </button>`;
    }).join('');

    // An NLB in front of an RN-SPN would be news. It is not expected and it is not hidden.
    const lbCards = g.lbs.map(n => nodeCard(n, 'is-lb' + (n.isNew ? ' is-new' : ''))).join('');
    const gone = goneCardsOf(g);

    return `<div class="topo-svc tone-rn is-rn" id="svc-${z.zi}-${gi}">
        <div class="topo-svc-h">
          <div class="topo-svc-nm" title="${esc(g.spec.label)}">${esc(g.spec.label)}</div>
          <div class="topo-svc-sub">${esc(g.spec.sub)}</div>
          ${g.spec.note ? `<div class="topo-svc-note">${esc(g.spec.note)}</div>` : ''}
        </div>
        <div class="topo-slot"><span class="topo-slot-l">${
          allEndpoints ? 'Service endpoints' : 'Addresses'} · ${byAddr.size}</span>
          <div class="topo-nodes">${lbCards}${cards}${gone
            || (byAddr.size || lbCards ? '' : '<span class="topo-empty-slot">no address</span>')}</div></div>
        <span></span>
      </div>`;
  }

  function svcGroup(z, g, gi) {
    // A slot the tenant has not bought. It keeps its lane's tone and its id, so it still occupies
    // the row a configured service would — but it carries no NLB/Nodes columns to imply an empty
    // inventory, and edgeSpecs draws nothing into it. The one thing it does carry is a withdrawal:
    // a lane becomes an empty slot exactly when its last address went away, which is the moment
    // worth seeing rather than the moment to go quiet.
    if (g.absent) {
      const gone = goneCardsOf(g);
      return `<div class="topo-svc tone-${g.spec.tone} is-absent" id="svc-${z.zi}-${gi}">
          <div class="topo-svc-h">
            <div class="topo-svc-nm" title="${esc(g.spec.label)}">${esc(g.spec.label)}</div>
            <div class="topo-svc-sub">${esc(g.spec.sub)}</div>
            ${g.spec.note ? `<div class="topo-svc-note">${esc(g.spec.note)}</div>` : ''}
          </div>
          <div class="topo-slot"><span class="topo-tag pending">not configured</span></div>
          ${gone ? `<div class="topo-nodes">${gone}</div>` : '<span></span>'}
        </div>`;
    }

    if (g.svc === 'remote_network') return rnGroup(z, g, gi);

    const lbCards = g.lbs.map(n => nodeCard(n, 'is-lb' + (n.lbActive === false ? ' is-standby' : '') +
                                               (n.isNew ? ' is-new' : ''))).join('')
      || '<span class="topo-empty-slot">direct</span>';

    const nodeCards = g.nodes.map(n => nodeCard(n, n.isNew ? 'is-new' : '')).join('');
    const auxCards = g.aux.map(n => nodeCard(n, 'is-aux' + (n.isNew ? ' is-new' : ''))).join('');
    const goneCards = goneCardsOf(g);

    const body = (nodeCards || auxCards || goneCards)
      ? nodeCards + auxCards + goneCards
      : '<span class="topo-empty-slot">no nodes</span>';

    // A group with nothing but auxiliary addresses is not a regional service — the tenant's global
    // auth cache arrives under swg_proxy, and calling it "proxy nodes" would be wrong.
    const auxOnly = !g.nodes.length && !g.lbs.length && g.aux.length;
    const note = auxOnly ? 'shared global service, not a regional node' : g.spec.note;

    return `<div class="topo-svc tone-${auxOnly ? 'other' : g.spec.tone}" id="svc-${z.zi}-${gi}">
        <div class="topo-svc-h">
          <div class="topo-svc-nm" title="${esc(auxOnly ? (ADDR_LABEL[g.aux[0].addressType] || g.spec.label) : g.spec.label)}">${
            esc(auxOnly ? (ADDR_LABEL[g.aux[0].addressType] || g.spec.label) : g.spec.label)}</div>
          ${g.spec.sub && !auxOnly ? `<div class="topo-svc-sub">${esc(g.spec.sub)}</div>` : ''}
          ${note ? `<div class="topo-svc-note">${esc(note)}</div>` : ''}
        </div>
        <div class="topo-slot"><span class="topo-slot-l">NLB</span>${lbCards}</div>
        <div class="topo-slot"><span class="topo-slot-l">Nodes · ${g.nodes.length + g.aux.length}</span>
          <div class="topo-nodes">${body}</div></div>
      </div>`;
  }

  function zoneLane(z) {
    // Not the absent slots: a region whose GlobalProtect lane is a placeholder is a proxy region,
    // and its header must not count nodes that are not there.
    const gw = z.groups.find(g => g.svc === 'gp_gateway' && !g.absent);
    const swg = z.groups.find(g => g.svc === 'swg_proxy' && !g.absent);
    // RN is one of the three baseline lanes and was the one the header never mentioned — a region
    // could carry branch traffic and read, at a glance, as though it carried none. It is counted on
    // its EGRESS addresses: those track the SPNs the location has spun up for remote networks, where
    // a service endpoint is one published entry point however much capacity sits behind it.
    const rn = z.groups.find(g => g.svc === 'remote_network' && !g.absent);
    const counts = [
      gw ? `<span class="topo-count"><span class="topo-mini-dot" style="--topo-tone:var(--tc-gw)"></span>GW <b>${gw.nodes.length}</b></span>` : '',
      swg ? `<span class="topo-count"><span class="topo-mini-dot" style="--topo-tone:var(--tc-swg)"></span>SWG <b>${swg.nodes.length}</b></span>` : '',
      rn ? `<span class="topo-count" title="RN-SPN egress addresses — one per SPN carrying this region's branch traffic"><span class="topo-mini-dot" style="--topo-tone:var(--tc-rn)"></span>RN <b>${rn.nodes.filter(n => n.addressType === 'active').length}</b></span>` : '',
      `<span class="topo-count"><span class="topo-mini-dot" style="--topo-tone:var(--tc-lb)"></span>NLB <b>${z.groups.reduce((a, g) => a + g.lbs.length, 0)}</b></span>`,
    ].filter(Boolean).join('');

    const added = z.groups.reduce((a, g) => a + g.nodes.filter(n => n.isNew).length + g.lbs.filter(n => n.isNew).length, 0);
    const removed = z.groups.reduce((a, g) => a + (g.goneNodes || []).length, 0);
    const delta = (added ? `<span class="topo-delta up">+${added}</span>` : '') +
                  (removed ? `<span class="topo-delta down">−${removed}</span>` : '');

    return `<div class="topo-zone ${z.auxOnly ? 'is-global' : ''} ${visibleZone(z) ? '' : 'is-dimmed'}"
                 id="zone-${z.zi}" data-zone="${esc(z.name)}">
        <div class="topo-zone-h">
          <span class="topo-zone-nm">${esc(z.name)}</span>
          ${delta}
          <span class="topo-zone-counts">${counts}</span>
        </div>
        <div class="topo-zone-body">${z.groups.map((g, gi) => svcGroup(z, g, gi)).join('')}</div>
      </div>`;
  }

  // The private-application hand-off. Both halves are real: the Service Connections the tenant has
  // declared, and the ZTNA connectors it runs with whether each one's tunnel and control plane are up.
  //
  // The two are read from different APIs and mean different things. The ZTNA read reports HEALTH —
  // it is why that half carries dots. The Service Connection read is SCM's deployment config: it says
  // which connections exist and how each is built, and nothing about whether one is carrying traffic.
  // That half therefore carries no dots; inventing a green one would be the worst kind of wrong,
  // since a Service Connection is exactly the thing an operator checks when the data centre has gone
  // unreachable.
  //
  // A connector is drawn as its own endpoint, not as something hanging off a firewall. They run on
  // hosts behind the customer's network and dial OUT to the fabric themselves; the firewall they sit
  // behind is not a peer and there is no link to draw between them.
  function ztnaLane(tenant) {
    const z = (tenant && tenant.ztna) || {};
    const groups = Array.isArray(z.groups) ? z.groups : [];
    const conns = Array.isArray(z.connectors) ? z.connectors : [];

    const healthy = conns.filter(c => (c.flags || {}).tunnel_up && (c.flags || {}).control_plane_up).length;
    const have = groups.length || conns.length;

    const ztnaBody = have
      ? cnts(cnt(conns.length, 'connector'), cnt(groups.length, 'group'),
             cntHealth(healthy, conns.length, 'up'))
      : `<span class="topo-tag pending">not configured</span>`;

    return `<div class="topo-half topo-pa ${have ? '' : 'is-pending'}" id="dst-ztna">
        ${detailBtn('ztna', '', 'ZTNA Connector')}
        ${cardHead(ICONS.plug, 'ZTNA Connector', 'ZTT · dials out from your network')}
        ${ztnaBody}
      </div>`;
  }

  function handoffSplit(tenant) {
    const s = (tenant && tenant.sc) || {};
    const scConns = Array.isArray(s.connections) ? s.connections : [];

    // Names, not counts, for this one. A Service Connection is the thing an operator asks for by
    // name when the data centre has gone quiet, and its region is the other half of that name — two
    // values that identify it, where "1 connection" identifies nothing. Two chips is the budget:
    // enough to name a small tenant outright, and past that the count in the overflow chip says how
    // much more the drawer holds.
    //
    // A connection is BUILT when the peer address on its IKE gateway is an address configured on a
    // firewall we manage — the two ends naming each other, each from the side that owns the fact.
    // topologyd resolves that (service-connection → ipsec_tunnel → ike gateway → peer_address) and
    // matches it; the page is handed the answer.
    //
    // "built" and not "up". Nothing collected here reports tunnel state, IKE phase or a byte
    // counter, so this says traffic CAN flow, not that it IS flowing. On the one card an operator
    // opens when the data centre has gone quiet, that distinction is the whole value of the card.
    const scBody = scConns.length
      ? `<div class="topo-chips">${scConns.slice(0, 2).map((c) => {
            const nm = c.name || c.id || 'connection';
            const where = c.region || c.region_tag || '';
            const why = c.linked
              ? 'built — peer ' + c.peer_ip + ' is ' + (c.linked_device_name || 'a managed firewall')
              : 'declared in SCM — its peer is not an address on a firewall we manage';
            return `<span class="topo-chip" title="${esc(nm + (where ? ' · ' + where : '') + ' · ' + why)}">
                <span class="topo-chip-nm">${esc(nm)}</span>
                ${where ? `<span class="topo-chip-z">${esc(where)}</span>` : ''}</span>`;
          }).join('')}${
          scConns.length > 2 ? `<span class="topo-chip is-more">+${scConns.length - 2}</span>` : ''}</div>`
      : `<span class="topo-tag pending">not configured</span>`;

    // No wrapper beyond the split. The two of these are cards in the middle column exactly as the
    // bands above them are, and one gap governs the whole column.
    return `<div class="topo-priv-split">
        <div class="topo-half topo-pa ${scConns.length ? '' : 'is-pending'}" id="dst-sc">
          ${detailBtn('sc', '', 'Service Connection')}
          ${cardHead(ICONS.link, 'Service Connection', 'SC-CAN · IPsec into your network')}
          ${scBody}
        </div>
        ${ztnaLane(tenant)}
      </div>`;
  }

  // The customer's own estate: the firewall a Service Connection lands on, and what sits behind it.
  // Outside the Prisma Access band above, because that boundary is the one fact this deck is most
  // often asked for — whose kit is this, and where does someone else's service end.
  function onPremCards() {
    // Named, like the Service Connection above it — and for the same reason. A firewall is the one
    // thing on this deck the operator configured themselves, under a name they chose in the console,
    // and "1 firewall" tells them nothing they did not already know. The name, the address it is
    // reached at, and whether the last probe answered: that is the card. Everything else — ports,
    // tunnels, IKE gateways, peers — is a list, and lists are in the drawer.
    //
    // The dot is the ICMP probe's verdict and nothing more. Green means the box answered; amber
    // means it did not; grey means it has not been probed yet, which is not the same as down and
    // must not be drawn as if it were.
    const devs = ngfwForSite();
    const fwTone = (d) => d.status === 'active' ? 'var(--tc-ok)'
                        : d.status === 'down' ? 'var(--tc-warn)' : 'var(--tc-faint)';
    const fwWord = (d) => d.status === 'active' ? 'reachable'
                        : d.status === 'down' ? 'unreachable' : 'not probed yet';
    const fwBody = devs.length
      ? `<div class="topo-chips">${devs.slice(0, 2).map(d => {
            const nm = d.name || d.target || 'unnamed';
            return `<span class="topo-chip" title="${esc(nm + ' · ' + (d.target || '') + ' · ' + fwWord(d))}">
                <span class="topo-mini-dot" style="--topo-tone:${fwTone(d)}"></span>
                <span class="topo-chip-nm">${esc(nm)}</span>
                ${d.target ? `<span class="topo-chip-z">${esc(d.target)}</span>` : ''}
              </span>`;
          }).join('')}${
          devs.length > 2 ? `<span class="topo-chip is-more">+${devs.length - 2}</span>` : ''}</div>`
      : `<span class="topo-tag pending">none in scope</span>`;

    return `${endCard('dst-fw', 'ok', ICONS.shield, 'On-premise NGFW', '', fwBody, false, 'fwcard')}
      ${endCard('dst-apps', 'pending', ICONS.server, 'Private apps & Data Center', '', `
        <div class="topo-end-line"><span class="topo-tag pending">not configured</span></div>`, true, 'apps')}`;
  }

  // Collapsed does not mean empty: one region stays on screen so the shape of a region is still
  // legible, and the rest are counted below it.
  const shownZones = (m) => state.planeOpen ? m.dataZones : m.dataZones.slice(0, 1);

  // The regions are the tallest thing on the page, and an operator watching the private hand-off or
  // comparing regions at the summary level does not always want all of it. Collapsed, the frame keeps
  // its counts and its links — it simply stops listing every node.
  function planeFrame(m, tenant) {
    const open = state.planeOpen;
    const shown = shownZones(m);
    const hidden = m.dataZones.length - shown.length;

    // What the frame is hiding is said once, in the header, beside the control that reveals it — a
    // second row at the foot repeating it was the same sentence twice and cost the drawing a line.
    // The census that used to sit at the right is in the detail panel; on the canvas it was four
    // numbers nobody was reading against anything.
    const rest = m.dataZones.slice(shown.length).map(z => z.name).join(', ');

    return `<div class="topo-plane topo-pa ${open ? '' : 'is-closed'}" id="data-plane">
        ${detailBtn('plane', '', 'Data plane · traffic regions')}
        <button class="topo-plane-h" id="planeToggle" type="button" aria-expanded="${open}"
                title="${esc(open ? 'Show one region' : rest ? 'Show ' + rest : '')}">
          ${cardHead(ICONS.layers, 'Data Plane', 'traffic regions · where user sessions land')}
          ${m.dataZones.length > 1 ? `<span class="topo-plane-more">
              <span class="topo-more-x" aria-hidden="true">${open ? '−' : '+'}</span>${
              open ? 'show one region' : 'view all regions'}</span>` : ''}
        </button>
        <div class="topo-plane-b" id="plane-regions">${shown.map(zoneLane).join('')}</div>
        <div class="topo-plane-f">
          ${handoffSplit(tenant)}
        </div>
      </div>`;
  }

  // Portals and the global auth cache carry no user traffic, so they are chips at the head of the
  // column rather than lanes competing with the regions that do.
  function ctlStrip(m) {
    if (!m.ctlZones.length) return '';
    const chips = m.ctlZones.map((z, i) => z.groups.map((g, gi) => {
      const n = g.nodes.length + g.aux.length;
      const aux = !g.nodes.length && g.aux.length;
      return `<span class="topo-chip" id="ctl-${i}-${gi}" title="${esc(z.name + ' · ' + g.svc)}">
          <span class="topo-mini-dot" style="--topo-tone:var(--tc-${aux ? 'other' : 'portal'})"></span>
          <span class="topo-chip-nm">${esc(aux ? 'Auth cache' : 'GP Portal')}</span>
          <span class="topo-chip-z">${esc(z.name)}</span>
          <b>${n}</b>
        </span>`;
    }).join('')).join('');

    // Headed like the data-plane frame below it, down to where the label starts: the two are the
    // same kind of thing — a band of the fabric with a name on it — and reading them as a pair
    // depends on them being titled identically rather than merely similarly.
    return `<div class="topo-ctl topo-pa" id="ctl-strip">
        ${detailBtn('ctl', '', 'Control plane & shared services')}
        ${cardHead(ICONS.sliders, 'Control Plane', 'portals and auth · carries no user traffic')}
        <div class="topo-chips">${chips}</div>
      </div>`;
  }

  // ── Render: page ────────────────────────────────────────────────────────────
  function canvasHtml(m) {
    // This deck draws ONE tenant: a Prisma fabric is per-tenant, and two of them share no regions,
    // no addresses and no lanes, so there is nothing coherent to overlay. That is why the page is
    // unavailable until a site is named rather than offering a cross-site view of it — the sidebar
    // gates the link, and this is the answer for anyone who arrived by URL anyway.
    //
    // Exactly one <b>: in .topo-msg it is the title style (display:block), so a second one becomes a
    // stray heading mid-sentence rather than emphasis.
    if (!state.site) {
      const sites = siteList();
      return `<div class="topo-msg is-full"><div><b>${
        sites.length ? 'Choose a site' : 'No site configured'}</b>
        ${sites.length
          ? 'Pick one under Infra Service in the sidebar — this page draws a single site\u2019s fabric and its firewalls.'
          : 'Add one in <a href="settings?tab=sites">Configuration \u203a Sites</a>.'}</div></div>`;
    }

    if (state.booting && state.site) return `<div class="topo-msg is-full"></div>`;

    if (!m || !m.zones.length) {
      const t = m && m.tenant;
      return `<div class="topo-stage"><div class="topo-msg">
          <div><b>${t ? 'No infrastructure answer yet' : 'No SASE tenant in this scope'}</b>
          ${t
            ? `${esc(t.name || t.target)} has not returned a getPrismaAccessIP document yet. Run the
               Infrastructure Test from <a href="settings?tab=devices">Configuration › Devices</a>, or
               wait for the next probe cycle.`
            : `This site has no SASE device. Add one in
               <a href="settings?tab=devices">Configuration › Devices</a> and run its Infrastructure
               Test — the fabric is drawn from what the tenant answers.`}</div>
        </div></div>`;
    }

    const regions = m.dataZones.length;
    const ips = m.counts.egressIps.length;

    return `<div class="topo-stage" id="topoStage">
        <svg class="topo-links" id="topoLinks" xmlns="http://www.w3.org/2000/svg"></svg>
        <div class="topo-deck-h">
          <span class="topo-deck-t">SASE Infrastructure</span>
          <span class="topo-deck-sum">${esc(m.tenant.name || m.tenant.target || 'tenant')}
            · <b>${regions}</b> data plane region${regions === 1 ? '' : 's'}
            · <b>${ips}</b> egress IP address${ips === 1 ? '' : 'es'}</span>
        </div>
        <div class="topo-cols">
          ${edgeColumn(m)}
          <div class="topo-col">
            <!-- The band is the answer to the question this deck is asked most: whose kit is this?
                 Everything inside it is a service Palo Alto runs and an operator cannot log into;
                 everything below it is in the customer's own racks. The four cards already carried
                 that in their colours, but a colour has to be learned — a named ground states it. -->
            <div class="topo-pa-zone">
              <span class="topo-pa-zone-t">Prisma Access</span>
              ${ctlStrip(m)}
              ${planeFrame(m, m.tenant)}
            </div>
            ${onPremCards()}
          </div>
          ${destColumn(m)}
        </div>
      </div>`;
  }

  // ── Deck 2: on-premise infrastructure ───────────────────────────────────────
  // The fabric deck draws the service someone else runs; this one draws the boxes in the customer's
  // own racks and where each of them reaches. It reads left to right the same way:
  //
  //   remote users         firewalls              destinations
  //   GlobalProtect        one row per box        Prisma tenants, other firewalls, external peers
  //
  // Built for a site with ten or more firewalls: a box is one row whose figures line up with the
  // rows above and below it, the outer cards are summaries that stop growing at a few lines, and
  // whatever is wrong is written on the row itself. The lists are in the drawer.

  // Up to this many, every box starts opened; past it they start as rows.
  const OPEN_UP_TO = 3;
  // How many lines an outer card shows, and how many ports one side of an open box shows.
  const CARD_ROWS = 8;
  const SIDE_PORTS = 10;
  // Past this many links, one packet each: the movement says "connected", not "how much".
  const BUSY_LINKS = 16;

  const linksOf = (oid) => (state.links || []).filter(l => l.device === oid);
  const isFabric = (l) => l.kind === 'service_connection' || l.kind === 'remote_network';
  const fwName = (d) => d.name || d.target || 'unnamed';
  const fwByOid = (oid) => state.ngfw.find(x => x.oid === oid);

  // The standby half of an HA pair carries the same tunnels and addresses as the active one, with
  // its links down by design. It is drawn, and left out of every count, line and alarm about traffic.
  const isStandby = (d) => !!(d.ha && d.ha.enabled && d.ha.state === 'passive');
  const carrying = () => ngfwForSite().filter(d => !isStandby(d));
  const liveLinks = () => {
    const on = new Set(carrying().map(d => d.oid));
    return (state.links || []).filter(l => on.has(l.device));
  };

  const known = (v) => v !== undefined && v !== null && v !== '';
  const num = (n) => !known(n) ? '—'
    : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M'
    : n >= 1e4 ? Math.round(n / 1e3) + 'k'
    : Number(n).toLocaleString('en-US');
  const rate = (kbps) => kbps >= 1e6 ? (kbps / 1e6).toFixed(1) + ' Gbps'
    : kbps >= 1e3 ? Math.round(kbps / 1e3) + ' Mbps' : kbps + ' kbps';
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  const unreachable = (d) => (state.layers[d.oid] || {}).reachable === 'fail' || d.status === 'down';

  // What is wrong with one firewall, worst first, in words. Everything on the deck that says a box
  // needs a look (its dot, its line, the count in the header, the filter) comes from this list.
  function fwIssues(d) {
    const out = [];
    const bad = (text) => out.push({ sev: 'bad', text });
    const warn = (text) => out.push({ sev: 'warn', text });
    const l = state.layers[d.oid] || {};
    const h = d.health || {};
    const ha = d.ha || {};
    const tun = d.tunnels || {};
    const col = d.collection || {};
    const failing = col.failing || [];

    if (unreachable(d)) {
      bad('Unreachable');   // everything after this one follows from it
      return out;
    }
    if (l.credential === 'fail') bad('API key rejected');

    if (ha.enabled) {
      if (ha.state && !/^(active|passive)/.test(ha.state)) bad('HA state ' + ha.state);
      if (ha.peer_link && ha.peer_link !== 'up') bad('HA peer disconnected');
      if (ha.sync && ha.sync !== 'synchronized') warn('HA configuration not synchronized');
    }

    if (!isStandby(d)) {
      const down = (tun.list || []).filter(t => t.state === 'down').map(t => t.name);
      if (down.length) warn(down.length === 1 ? `Tunnel ${down[0]} down` : `${down.length} tunnels down`);
      // A subinterface repeats its port, so the port speaks for both.
      const dark = ((d.interfaces || {}).list || []).filter(i =>
        i.link === 'down' && i.admin_state !== 'down' && i.ip && i.name.indexOf('.') < 0).map(i => i.name);
      if (dark.length) warn(dark.length === 1 ? `${dark[0]} link down` : `${dark.length} interface links down`);
    }

    if (h.dp_cpu >= 80) warn(`Data plane CPU ${h.dp_cpu}%`);
    if (h.sessions_max && h.sessions / h.sessions_max >= .8)
      warn(`Sessions at ${Math.round(h.sessions / h.sessions_max * 100)}% of capacity`);

    if (failing.length) warn(`${failing.length} of ${col.streams} collections failing`);
    else if (l.api === 'fail') warn('API collection failing');
    if ((col.stale || []).length) warn(`Data from ${relStamp(col.stale[0].collected_at)}`);
    return out;
  }

  const fwTone = (d, issues) => issues.some(i => i.sev === 'bad') ? 'bad'
    : issues.length ? 'warn'
    : (d.status === 'active' || (d.collection || {}).streams) ? 'ok' : '';

  // ── Destinations ────────────────────────────────────────────────────────────
  // Prisma by tenant, because two Service Connections into one tenant are two paths into one fabric.
  function destGroups() {
    const tenants = new Map();
    const managed = new Map();
    const external = new Map();

    liveLinks().forEach((l) => {
      if (isFabric(l)) {
        const key = l.tenant || 'unknown';
        if (!tenants.has(key)) tenants.set(key, { key, sc: [], rn: [], devices: new Set() });
        const g = tenants.get(key);
        (l.kind === 'service_connection' ? g.sc : g.rn).push(l);
        g.devices.add(l.device);
        return;
      }
      // A tunnel between two firewalls here is reported by both of them, and is one tunnel.
      const into = l.kind === 'managed' ? managed : external;
      const key = l.kind === 'managed' ? [l.device, l.peer_device].sort().join('|') : l.peer;
      if (!into.has(key)) into.set(key, []);
      into.get(key).push(l);
    });

    return { tenants: [...tenants.values()].sort((a, b) => b.devices.size - a.devices.size),
             managed: [...managed.values()], external: [...external.values()] };
  }

  // Tunnel state over several links: up if any is, down only when every one says so.
  const stateOf = (links) => links.some(l => l.state === 'up' || l.state === 'partial') ? 'ok'
    : links.length && links.every(l => l.state === 'down') ? 'bad' : '';
  const stateDot = (s) => s
    ? `<span class="topo-dot ${s}" title="${s === 'ok' ? 'tunnel up' : 'tunnel down'}"></span>` : '';

  const capped = (rows, limit) => rows.slice(0, limit).join('') +
    (rows.length > limit ? `<span class="topo-more-n">+${rows.length - limit} more</span>` : '');

  function destShell(id, cls, icon, title, sub, rows, foot, det, key, tag) {
    return `<div class="topo-dest ${cls}" id="${esc(id)}">
        ${detailBtn(det, key, title)}
        <div class="topo-dest-h">
          <span class="topo-dest-ic"><svg viewBox="0 0 24 24">${icon}</svg></span>
          <span class="topo-dest-x">
            <span class="topo-dest-t">${esc(title)}</span>
            ${sub ? `<span class="topo-dest-sub">${esc(sub)}</span>` : ''}
          </span>
          ${tag || ''}
        </div>
        <div class="topo-dest-b">${capped(rows, CARD_ROWS)}</div>
        <div class="topo-dest-f">${esc(foot)}</div>
      </div>`;
  }

  const destRow = (kind, tag, name, title, right, st) => `<span class="topo-dest-r kind-${kind}" title="${esc(title)}">
      <span class="topo-dest-k">${tag}</span>
      <span class="topo-dest-nm">${esc(name)}</span>
      ${right ? `<span class="topo-dest-rg">${esc(right)}</span>` : ''}
      ${stateDot(st)}
    </span>`;

  function destCard(g, hub) {
    // Several firewalls reaching one endpoint is one destination reached several times.
    const rows = (arr, kind) => {
      const byName = new Map();
      arr.forEach((l) => {
        const k = l.label || l.peer;
        if (!byName.has(k)) byName.set(k, []);
        byName.get(k).push(l);
      });
      return [...byName.entries()].map(([name, ls]) =>
        destRow(kind, kind.toUpperCase(), name, ls[0].peer, ls[0].region, stateOf(ls)));
    };
    return destShell('ndest-' + g.key, hub ? 'is-hub' : '', ICONS.cloud, 'Prisma Access',
                     g.key === 'unknown' ? '' : g.key, rows(g.sc, 'sc').concat(rows(g.rn, 'rn')),
                     plural(g.devices.size, 'firewall') + ' attached', 'dest', g.key,
                     hub ? '<span class="topo-hub-tag">hub</span>' : '');
  }

  const pairName = (l) => `${l.device_name} ⇄ ${l.label}`;

  function managedCard(pairs) {
    if (!pairs.length) return '';
    const rows = pairs.map(ls => destRow('fw', 'VPN', pairName(ls[0]), ls.map(l => l.tunnel || l.gateway).join(', '), '',
                                         stateOf(ls)));
    return destShell('ndest-managed', '', ICONS.shield, 'Between firewalls', '', rows,
                     plural(pairs.length, 'site-to-site VPN'), 'managed', '');
  }

  function externalCard(peers) {
    if (!peers.length) return '';
    const rows = peers.map(ls => destRow('ext', 'VPN', ls[0].label || ls[0].peer,
                                         ls.map(l => l.device_name + ' · ' + (l.tunnel || l.gateway)).join('\n'),
                                         ls.length > 1 ? plural(ls.length, 'tunnel') : ls[0].tunnel || '', stateOf(ls)));
    return destShell('ndest-external', 'is-ext', ICONS.globe, 'External peers', '', rows,
                     plural(peers.length, 'peer'), 'ext', '');
  }

  // ── The firewall row ────────────────────────────────────────────────────────
  function portChip(i) {
    const badges =
      (i.vpn_count ? '<span class="topo-port-b b-vpn" title="IPSec VPN terminates here">VPN</span>' : '') +
      (i.gp_count ? '<span class="topo-port-b b-gp" title="GlobalProtect listens here">GP</span>' : '');
    const down = i.admin_state === 'down' || i.link === 'down';
    const tip = [i.name, i.zone && 'zone ' + i.zone, i.router && 'router ' + i.router, i.mode,
                 i.admin_state === 'down' ? 'disabled' : i.link && 'link ' + i.link, i.comment]
                .filter(Boolean).join(' · ');

    return `<span class="topo-port role-${esc(i.role || 'unknown')}${down ? ' is-down' : ''}" title="${esc(tip)}">
        <span class="topo-port-n">${esc(i.name)}</span>
        ${i.zone ? `<span class="topo-port-z">${esc(i.zone)}</span>` : ''}
        ${badges}
        <span class="topo-port-ip mono">${esc(i.ip || 'no address')}</span>
      </span>`;
  }

  const fwOpened = (d) => {
    const set = state.fwOpen[d.oid];
    if (set !== undefined) return set;
    return state.ngfwOpenAll === null ? ngfwForSite().length <= OPEN_UP_TO : state.ngfwOpenAll;
  };

  function portsHtml(d) {
    const ifc = d.interfaces || {};
    const list = ifc.list || [];
    if (!ifc.collected)
      return `<div class="topo-ncol-none">Interfaces are not collected for this firewall yet.
        Add its endpoints in <a href="settings?tab=api-connector">API Connector</a>.</div>`;

    // `edge` sits on the WAN side: whatever its address says, that is where the outside arrives.
    const wan = list.filter(i => i.role === 'wan' || i.role === 'edge');
    const inside = list.filter(i => ['wan', 'edge', 'tunnel'].indexOf(i.role) < 0);
    const side = (title, arr, cls) => `<div class="topo-fwb-side ${cls}">
        <div class="topo-fwb-side-t">${title} <b>${arr.length}</b></div>
        ${arr.length ? capped(arr.map(portChip), SIDE_PORTS) : '<span class="topo-port is-empty">none</span>'}
      </div>`;
    return `<div class="topo-fwb-ports">${side('Inside', inside, 'is-lan')}${side('Outside', wan, 'is-wan')}</div>`;
  }

  function fwBox(d) {
    const sys = d.system || {};
    const h = d.health || {};
    const tun = d.tunnels || {};
    const gp = d.gp || {};
    const ha = d.ha || {};
    const issues = fwIssues(d);
    const tone = fwTone(d, issues);
    const open = fwOpened(d);
    const hub = state.shape && state.shape.kind === 'ngfw_hub' && linksOf(d.oid).filter(isFabric).length >= 2;
    const hasGp = (gp.portals || []).length || (gp.gateways || []).length;
    const none = !(d.collection || {}).streams;

    const sub = [sys.model, sys.version && 'PAN-OS ' + sys.version, d.target].filter(Boolean).join(' · ');
    const cell = (label, value, extra, cls) => `<span class="topo-fwr-m ${cls || ''}" title="${esc(label + (extra ? ': ' + extra : ''))}">
        ${esc(value)}</span>`;

    // Unknown is a dash and zero is a zero. A box without GlobalProtect has no users to count.
    const figures =
      cell('Data plane CPU', known(h.dp_cpu) ? h.dp_cpu + '%' : '—',
           known(h.dp_cpu_peak) ? `busiest core ${h.dp_cpu_peak}%` : '', h.dp_cpu >= 80 ? 'is-warn' : '') +
      cell('Sessions', num(h.sessions), h.sessions_max ? `of ${num(h.sessions_max)}` +
           (known(h.kbps) ? `, ${rate(h.kbps)}` : '') : '') +
      cell('GlobalProtect users', hasGp || h.gp_users ? num(h.gp_users) : '—', '') +
      cell('IPSec tunnels', !tun.collected ? '—' : tun.live ? `${tun.up}/${tun.total}` : String(tun.total),
           tun.live ? 'up / configured' : 'configured',
           tun.live && !isStandby(d) && tun.up < tun.enabled ? 'is-warn' : '');

    const shown = issues.slice(0, 3);
    const note = none
      ? `<div class="topo-fwr-i">Nothing collected yet — add an
           <a href="settings?tab=api-connector">API Connector</a> for this firewall</div>`
      : '';
    const problems = shown.length
      ? `<div class="topo-fwr-i">${shown.map(i => `<span class="is-${i.sev}">${esc(i.text)}</span>`).join('')}${
          issues.length > shown.length ? `<span>+${issues.length - shown.length} more</span>` : ''}</div>`
      : '';

    return `<div class="topo-fwb ${tone} ${isStandby(d) || unreachable(d) ? 'is-quiet' : ''}" id="nfw-${esc(d.oid)}">
        <button class="topo-fwr" type="button" data-fwrow="${esc(d.oid)}" aria-expanded="${open}"
                title="${open ? 'Hide interfaces' : 'Show interfaces'}">
          <span class="topo-fwr-id">
            <span class="topo-fw-dot ${tone}"></span>
            <span class="topo-fwr-x">
              <span class="topo-fwr-n"><span class="topo-fwb-nm">${esc(fwName(d))}</span>
                ${ha.enabled && ha.state ? `<span class="topo-ha-tag">${esc(ha.state)}</span>` : ''}
                ${hub ? '<span class="topo-hub-tag">hub</span>' : ''}</span>
              <span class="topo-fwr-s">${esc(sub)}</span>
            </span>
          </span>
          ${figures}
        </button>
        ${detailBtn('fw', d.oid, fwName(d))}
        ${problems}${note}
        ${open ? portsHtml(d) : ''}
      </div>`;
  }

  // By name, with numbers read as numbers, so a box keeps its place while its state changes. The
  // members of an HA pair stay together, the active one first.
  function fwListHtml(devs) {
    const here = new Map(devs.map(d => [d.oid, d]));
    const done = new Set();
    const out = [];
    devs.forEach((d) => {
      if (done.has(d.oid)) return;
      done.add(d.oid);
      const mate = here.get((d.ha || {}).peer_device);
      if (!mate || done.has(mate.oid)) { out.push(fwBox(d)); return; }
      done.add(mate.oid);
      const pair = isStandby(d) ? [mate, d] : [d, mate];
      out.push(`<div class="topo-hap"><div class="topo-hap-t">HA pair${
        d.ha.mode ? ' · ' + esc(d.ha.mode) : ''}</div>${pair.map(fwBox).join('')}</div>`);
    });
    return out.join('');
  }

  // What a search looks through: the box, and everything on it an operator might be holding — an
  // address from a log, a zone, a tunnel name.
  function fwText(d) {
    const sys = d.system || {};
    return [d.name, d.target, sys.hostname, sys.model, sys.serial, sys.version]
      .concat(((d.interfaces || {}).list || []).map(i => [i.name, i.ip, i.zone, i.comment].join(' ')),
              ((d.tunnels || {}).list || []).map(t => [t.name, (t.peer || {}).addr].join(' ')),
              ((d.gp || {}).portals || []).map(p => p.name), ((d.gp || {}).gateways || []).map(g => g.name))
      .filter(Boolean).join('\n').toLowerCase();
  }

  function shownFirewalls() {
    const q = state.fwQuery.trim().toLowerCase();
    return ngfwForSite()
      .filter(d => !q || fwText(d).indexOf(q) >= 0)
      .filter(d => state.fwFilter !== 'attention' || fwIssues(d).length)
      .sort((a, b) => fwName(a).localeCompare(fwName(b), undefined, { numeric: true }));
  }

  function fwColumnHtml() {
    const list = shownFirewalls();
    if (!list.length) return '<div class="topo-ncol-none">No firewall matches.</div>';
    return `<div class="topo-fwr topo-fwr-head" aria-hidden="true">
        <span>Firewall</span><span>DP CPU</span><span>Sessions</span><span>GP users</span><span>Tunnels</span>
      </div>${fwListHtml(list)}`;
  }

  // The list alone, so typing in the search box does not rebuild the box being typed in.
  function paintFirewalls() {
    const col = document.getElementById('ngfwList');
    if (!col) return;
    col.innerHTML = fwColumnHtml();
    document.querySelectorAll('[data-fwfilter]').forEach(b =>
      b.classList.toggle('on', b.dataset.fwfilter === state.fwFilter));
    requestAnimationFrame(drawNgfwLinks);
  }

  // ── The drawer's firewall view ──────────────────────────────────────────────
  function peerCell(p) {
    if (!p || !p.kind || p.kind === 'unknown') return '<span class="topo-none">—</span>';
    const tag = p.kind === 'service_connection' ? 'SC' : p.kind === 'remote_network' ? 'RN' : '';
    return `<span class="topo-peer k-${esc(p.kind)}">${tag ? `<span class="topo-peer-k">${tag}</span>` : ''}${
      esc(p.label || p.addr)}</span>`;
  }

  function fwDetail(d) {
    const ifc = d.interfaces || {};
    const tun = d.tunnels || {};
    const ike = d.ike || {};
    const gp = d.gp || {};
    const lic = (d.license || {}).list || [];
    const col = d.collection || {};
    const dash = '<span class="topo-none">—</span>';
    // Who a tunnel runs to is settled after the firewall is read, against the rest of the estate.
    const linkOfTunnel = new Map(linksOf(d.oid).filter(l => l.tunnel).map(l => [l.tunnel, l]));

    const ifRows = (ifc.list || []).map((i) => {
      const down = i.admin_state === 'down' || i.link === 'down';
      const word = i.admin_state === 'down' ? 'disabled' : i.link || '';
      return `<tr>
        <td><span class="topo-dot ${down ? 'bad' : i.link === 'up' ? 'ok' : 'off'}" title="${esc(word || 'link state not reported')}"></span>${esc(i.name)}</td>
        <td>${esc(i.zone) || dash}</td>
        <td class="mono">${esc(i.ip) || dash}</td>
        <td><span class="topo-rl role-${esc(i.role || 'unknown')}">${esc(i.role || 'unknown')}</span></td>
      </tr>`;
    }).join('');

    const tunRows = (tun.list || []).map((t) => {
      const st = !t.enabled ? 'disabled' : t.state || '';
      const tone = !t.enabled ? 'off' : t.state === 'up' ? 'ok' : t.state === 'down' ? (isStandby(d) ? 'off' : 'bad')
                 : t.state === 'partial' ? 'warn' : 'off';
      return `<tr>
        <td><span class="topo-dot ${tone}" title="${esc(st || 'state not collected')}"></span>${esc(t.name)}</td>
        <td>${esc(st) || dash}</td>
        <td class="mono">${esc(t.interface) || dash}</td>
        <td>${peerCell(linkOfTunnel.get(t.name) || t.peer)}</td>
      </tr>`;
    }).join('');

    const ikeRows = (ike.list || []).map(g => `<tr>
        <td>${esc(g.name)}</td>
        <td class="mono">${esc(g.interface) || dash}</td>
        <td class="mono">${esc(g.local_ip) || dash}</td>
        <td>${peerCell(g.peer)}</td>
      </tr>`).join('');

    const gpRows = (gp.portals || []).map(p => `<tr>
        <td>${esc(p.name)}</td><td>Portal</td>
        <td class="mono">${esc(p.interface) || dash}</td>
        <td>${esc((p.gateways || []).join(', ')) || dash}</td>
      </tr>`).concat((gp.gateways || []).map(g => `<tr>
        <td>${esc(g.name)}</td><td>Gateway</td>
        <td class="mono">${esc(g.interface) || dash}</td>
        <td class="mono">${esc((g.pools || []).join(', ')) || dash}</td>
      </tr>`)).join('');

    const licRows = lic.map(x => `<tr>
        <td><span class="topo-dot ${x.expired ? 'warn' : 'ok'}"></span>${esc(x.feature)}</td>
        <td>${esc(x.expires || '')}</td></tr>`).join('');

    const colRows = (col.failing || []).map(x => `<tr>
        <td><span class="topo-dot bad"></span>${esc(x.name)}</td><td>${esc(x.error || 'failed')}</td></tr>`)
      .concat((col.stale || []).map(x => `<tr>
        <td><span class="topo-dot warn"></span>${esc(x.name)}</td><td>last read ${esc(relStamp(x.collected_at))}</td></tr>`)).join('');

    // A section nobody configured is left out; one that is not collected says how to get it, unless
    // nothing is, which the top of the panel already says.
    const block = (title, part, cols, rows, count) => {
      if (!part.collected && !col.streams) return '';
      if (part.collected && !rows) return '';
      return `<div class="topo-dsec">${title}${known(count) ? ` <b>${count}</b>` : ''}
          ${part.collected && part.collected_at ? `<span class="topo-dsec-age">read ${esc(relStamp(part.collected_at))}</span>` : ''}</div>
        ${!part.collected
          ? `<div class="topo-none-block">Not collected. Add this endpoint in
               <a href="settings?tab=api-connector">API Connector</a>.</div>`
          : `<table class="topo-dtable"><thead><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead>
               <tbody>${rows}</tbody></table>${part.cut ? '<p class="field-hint">Long list, shortened here.</p>' : ''}`}`;
    };
    const expired = lic.filter(x => x.expired).length;

    return block('Collection problems', { collected: true }, ['Endpoint', 'Problem'], colRows) +
           block('Interfaces', ifc, ['Interface', 'Zone', 'Address', 'Role'], ifRows, ifc.total) +
           block('IPSec tunnels', tun, ['Tunnel', 'State', 'Interface', 'Peer'], tunRows, tun.total) +
           (ike.collected ? block('IKE gateways', ike, ['Gateway', 'Interface', 'Local address', 'Peer'], ikeRows, ike.total) : '') +
           block('GlobalProtect', gp, ['Name', 'Type', 'Interface', 'Gateways / client pools'], gpRows) +
           block(`Licenses${expired ? ` — ${expired} expired` : ''}`,
                 { collected: true, collected_at: (d.license || {}).collected_at }, ['Feature', 'Expires'], licRows);
  }

  // ── Remote users ────────────────────────────────────────────────────────────
  // One line per firewall rather than per portal and gateway: which box the users are on is the
  // question at this distance.
  const gpFirewalls = () => carrying().filter(d =>
    ((d.gp || {}).portals || []).length || ((d.gp || {}).gateways || []).length);

  function gpCard() {
    const devs = gpFirewalls();
    if (!devs.length) return '';
    const counted = devs.filter(d => known((d.health || {}).gp_users));
    const users = counted.reduce((n, d) => n + d.health.gp_users, 0);
    const rows = devs.slice()
      .sort((a, b) => ((b.health || {}).gp_users || 0) - ((a.health || {}).gp_users || 0))
      .map((d) => {
        const kinds = [(d.gp.portals || []).length && 'Portal', (d.gp.gateways || []).length && 'Gateway'].filter(Boolean);
        return `<span class="topo-acc-r" title="${esc(kinds.join(' + '))}">
            <span class="topo-acc-nm">${esc(fwName(d))}</span>
            <span class="topo-acc-x">${known((d.health || {}).gp_users) ? num(d.health.gp_users) : esc(kinds.join(' + '))}</span>
          </span>`;
      });

    return `<div class="topo-acc" id="ngp">
        ${detailBtn('gp', '', 'GlobalProtect — on-premise')}
        <div class="topo-acc-h">
          <span class="topo-acc-ic"><svg viewBox="0 0 24 24">${ICONS.mobile}</svg></span>
          <span class="topo-acc-t">GlobalProtect</span>
        </div>
        <div class="topo-acc-b">${capped(rows, CARD_ROWS)}</div>
        <div class="topo-acc-f">${counted.length ? plural(users, 'user') + ' connected' : plural(devs.length, 'firewall')}</div>
      </div>`;
  }

  // ── The deck ────────────────────────────────────────────────────────────────
  function ngfwDeck() {
    const all = ngfwForSite();
    if (!all.length) {
      return `<div class="topo-stage topo-stage-ngfw"><div class="topo-msg">
          <div><b>No firewall is managed here yet</b>
          Add one in <a href="settings?tab=devices">Configuration › Devices</a>.</div>
        </div></div>`;
    }

    const attention = all.filter(d => fwIssues(d).length).length;
    const on = carrying();
    const total = (pick) => {
      const have = on.map(pick).filter(known);
      return have.length ? have.reduce((a, b) => a + b, 0) : null;
    };
    const sessions = total(d => (d.health || {}).sessions);
    const kbps = total(d => (d.health || {}).kbps);
    const live = on.filter(d => (d.tunnels || {}).live);
    const tunUp = live.reduce((n, d) => n + d.tunnels.up, 0);
    const tunAll = live.reduce((n, d) => n + d.tunnels.enabled, 0);

    const dg = destGroups();
    const hubKind = state.shape && state.shape.kind;
    const dests = dg.tenants.map(g => destCard(g, hubKind === 'sase_hub' && g.devices.size > 1)).join('') +
                  managedCard(dg.managed) + externalCard(dg.external);
    const tunnels = on.reduce((n, d) => n + ((d.tunnels || {}).total || 0), 0);
    const allOpen = all.every(fwOpened);

    const filterBtn = (key, label, n) => `<button class="topo-toggle ${state.fwFilter === key ? 'on' : ''}"
        type="button" data-fwfilter="${key}">${label} ${n}</button>`;

    return `<div class="topo-stage topo-stage-ngfw" id="ngfwStage">
        <svg class="topo-links" id="ngfwLinks" aria-hidden="true"></svg>
        <div class="topo-deck-h">
          <span class="topo-deck-t">NGFW Infrastructure</span>
          <span class="topo-deck-sum">${[
            `<b>${all.length}</b> firewall${all.length === 1 ? '' : 's'}`,
            sessions === null ? '' : `<b>${num(sessions)}</b> sessions`,
            kbps === null ? '' : `<b>${rate(kbps)}</b>`,
            live.length ? `<b>${tunUp}/${tunAll}</b> tunnels up` : '',
          ].filter(Boolean).join(' · ')}</span>
          <span class="topo-bar-spacer"></span>
          ${all.length > 1 ? `
            <input class="topo-search" id="ngfwSearch" type="search" autocomplete="off" spellcheck="false"
                   placeholder="Name, IP, zone, tunnel" aria-label="Search firewalls" value="${esc(state.fwQuery)}">
            ${filterBtn('all', 'All', all.length)}${filterBtn('attention', 'Attention', attention)}` : ''}
          <button class="topo-toggle" id="ngfwOpenAll" type="button">${allOpen ? 'Hide interfaces' : 'Show interfaces'}</button>
        </div>

        <div class="topo-ncols">
          <div class="topo-ncol is-access">
            ${gpCard() || '<div class="topo-ncol-none">No GlobalProtect portal or gateway on these firewalls.</div>'}
          </div>
          <div class="topo-ncol is-fw" id="ngfwList">${fwColumnHtml()}</div>
          <div class="topo-ncol is-dest">
            ${dests || `<div class="topo-ncol-none">${tunnels
              ? `${plural(tunnels, 'IPSec tunnel')} configured. Collect the VPN status endpoint to see where they go and whether they are up.`
              : 'No VPN is configured on these firewalls.'}</div>`}
          </div>
        </div>
      </div>`;
  }

  // The control that moves between the two decks. It names the destination, and its arrow points the
  // way the screen will travel. It sits on the side of the drawing it points at: below when it leads down to the NGFW
  // deck, above when it leads back up to the fabric. The arrow then says the same thing twice — its
  // direction and its position — and the two decks stop feeling like one page with a button on the
  // bottom, which is the thing they are deliberately not.
  const deckBarHtml = () =>
    `<div class="topo-deck-bar" id="deckBar">${deckBtn(state.view === 'fabric' ? 'ngfw' : 'fabric')}</div>`;

  // Moved rather than re-rendered when the deck changes: a full render would restage both decks to
  // relocate one control, and the slide between them is the whole effect.
  function placeDeckBar() {
    const bar = document.getElementById('deckBar');
    const canvas = document.getElementById('topoCanvas');
    if (!bar || !canvas || !canvas.parentNode)
        return;
    if (state.view === 'ngfw')
      canvas.parentNode.insertBefore(bar, canvas);
    else
      canvas.parentNode.insertBefore(bar, canvas.nextSibling);
  }

  function deckBtn(to) {
    const down = to === 'ngfw';
    return `<button class="topo-deck-btn" id="deckSwitch" type="button">
        <span>${down ? 'NGFW Infrastructure' : 'SASE Infrastructure'}</span>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
          ${down ? '<path d="M12 5v14"/><polyline points="6 13 12 19 18 13"/>'
                 : '<path d="M12 19V5"/><polyline points="6 11 12 5 18 11"/>'}
        </svg>
      </button>`;
  }

  // Shown while topologyd is composing. The stages are the real pipeline — mgmtd asks, topologyd
  // reads the collected samples, correlates them, and answers — and they light in order as the
  // retries go by. The bar is honest about what it measures: it tracks attempts made, not work
  // completed, because this side cannot see inside the composer. It never reaches 100% on its own;
  // arriving data is what ends it.
  // The phase named beside the ring. The composition really does run in this order, and the ring
  // reaches each quarter as the corresponding stage is the one that would be running.
  const COMPOSE_STAGES = [
    'Requesting composition',
    'Reading collected samples',
    'Correlating tenants and firewalls',
    'Rendering\u2026',
  ];

  const RING_R = 52;
  const RING_C = 2 * Math.PI * RING_R;

  function composingHtml() {
    return `<div class="topo-composing">
        <div class="topo-ring-wrap">
          <svg class="topo-ring" viewBox="0 0 120 120" aria-hidden="true">
            <circle class="tr-track" cx="60" cy="60" r="${RING_R}"/>
            <circle class="tr-fill" cx="60" cy="60" r="${RING_R}"
                    stroke-dasharray="${RING_C.toFixed(1)}" stroke-dashoffset="${RING_C.toFixed(1)}"/>
          </svg>
          <div class="topo-ring-pct">0<small>%</small></div>
        </div>
        <div class="topo-compose-t">Composing this site&rsquo;s infrastructure</div>
        <div class="topo-compose-stage">${esc(COMPOSE_STAGES[0])}</div>
      </div>`;
  }

  // Drives the ring. The percentage is elapsed time against the hold below, so it is a real
  // countdown to the moment the picture appears — not a guess at the daemon's internal progress,
  // which this side cannot see. It reaches 100% exactly when the drawing does.
  function tickRing() {
    // Every ring on the page, not the first: both decks are laid out at all times, so a composing
    // page has two of them and an id would only ever drive one.
    const fills = document.querySelectorAll('.topo-ring .tr-fill');
    if (!fills.length) return;

    // The ring only reaches 100% once the composition is actually in hand. While still waiting it
    // stops short — a full ring over an unfinished job is the one thing a progress indicator must
    // never show, because it turns "working" into "done, but nothing happened".
    const elapsed = Date.now() - composeStart;
    const ceiling = state.answered ? 1 : 0.9;
    const pct = Math.min(ceiling, elapsed / COMPOSE_PACE_MS);
    const offset = (RING_C * (1 - pct)).toFixed(1);
    fills.forEach(f => f.setAttribute('stroke-dashoffset', offset));

    const pctHtml = Math.round(pct * 100) + '<small>%</small>';
    document.querySelectorAll('.topo-ring-pct').forEach(p => { p.innerHTML = pctHtml; });

    document.querySelectorAll('.topo-compose-stage').forEach((s) => {
      // Past the expected time with no answer, say so rather than naming a stage that finished long
      // ago — the operator is now waiting on something slow, and that is the useful fact.
      const label = (!state.answered && elapsed > COMPOSE_PACE_MS)
        ? 'Still waiting for topologyd\u2026'
        : COMPOSE_STAGES[Math.min(COMPOSE_STAGES.length - 1, Math.floor(pct * COMPOSE_STAGES.length))];
      if (s.textContent !== label) s.textContent = label;
    });
  }

  function startComposing() {
    if (state.composing) return;
    state.composing = true;
    state.answered = false;
    composeStart = Date.now();
    clearInterval(ringTimer);
    ringTimer = setInterval(tickRing, 40);
  }

  // The picture goes up as soon as there is one. The ring used to be held for a fixed two seconds
  // so it would be legible, which meant every site switch cost that two seconds even though the
  // composition itself settles in tens of milliseconds — a waiting state invented to explain a wait
  // that was not happening. It now covers exactly the time actually spent waiting: invisible when
  // topologyd is quick, and the whole explanation when it is not.
  function finishComposing(then) {
    if (!state.composing) return then();
    clearInterval(ringTimer);
    ringTimer = null;
    state.composing = false;
    then();
  }

  function render() {
    const root = document.getElementById('contentBody');
    if (!root) return;
    const scoped = tenantsForSite();

    // Both decks are per-site: a fabric belongs to one tenant, and a firewall sits in one site. So
    // An unscoped estate is not a wider view of this page, it is a view this page cannot draw — and rather
    // than half-answering it with an arbitrary tenant and an undifferentiated pile of firewalls, the
    // whole apparatus stands down. One screen, one instruction, no deck switch and no legend for
    // edges that are not on screen.
    const scopeChosen = !!state.site;

    // The ring is only for a deck that has nothing to show. Once a picture is up, a refresh happens
    // underneath it — replacing a drawn estate with an animation for the 20ms a round trip takes
    // would read as the page breaking, not as it working.
    const composing = state.composing && scopeChosen;
    // Not built when no site is chosen. buildModel is not a pure function — it records each tenant's
    // address set to diff the NEXT poll against, which is how a node that appeared gets its pulse.
    // Running it for a tenant nobody is looking at would consume that diff silently.
    model = (scopeChosen && scoped.length) ? buildModel(scoped[0]) : null;

    // Live redraws this page every minute. Whoever is reading it keeps their place: how far each deck
    // and the panel are scrolled, the panel itself, and the cursor in the search box.
    const top = (id) => (document.getElementById(id) || {}).scrollTop || 0;
    const was = { fabric: top('deck-fabric'), ngfw: top('deck-ngfw'), panel: top('topoDrawerB'),
                  detail: state.detail };
    const typing = document.activeElement && document.activeElement.id === 'ngfwSearch'
      ? document.activeElement.selectionStart : null;

    root.className = 'content-body topo-page';
    root.innerHTML = barHtml() +
      (scopeChosen && !composing && state.view === 'ngfw' ? deckBarHtml() : '') +
      `<div class="topo-canvas ${state.flow ? '' : 'no-flow'}" id="topoCanvas">
        <div class="topo-viewport" id="topoViewport">
          <div class="topo-decks" id="topoDecks">
            <section class="topo-deck ${state.view === 'fabric' ? 'is-active' : ''}"
                     id="deck-fabric">${composing ? composingHtml() : canvasHtml(model)}</section>
            <section class="topo-deck ${state.view === 'ngfw' ? 'is-active' : ''}"
                     id="deck-ngfw">${scopeChosen ? (composing ? composingHtml() : ngfwDeck()) : ''}</section>
          </div>
        </div>
      </div>` +
      (scopeChosen && !composing && state.view === 'fabric' ? deckBarHtml() : '') +
      `<aside class="topo-drawer" id="topoDrawer"><div class="topo-drawer-h">
          <span class="topo-drawer-t" id="topoDrawerT">Node</span>
          <button class="topo-drawer-x" id="topoDrawerX" type="button">&times;</button>
        </div><div class="topo-drawer-b" id="topoDrawerB"></div></aside>`;

    wire();
    document.getElementById('deck-fabric').scrollTop = was.fabric;
    document.getElementById('deck-ngfw').scrollTop = was.ngfw;
    if (was.detail) {
      openDetail(was.detail.kind, was.detail.key);
      document.getElementById('topoDrawerB').scrollTop = was.panel;
    }
    if (typing !== null) {
      const box = document.getElementById('ngfwSearch');
      if (box) { box.focus(); box.setSelectionRange(typing, typing); }
    }
    requestAnimationFrame(() => { syncDeck(false); drawLinks(); drawNgfwLinks(); });
  }

  // Both decks are laid out at all times, stacked; the viewport shows one and slides to the other.
  // Sliding a transform (rather than swapping the DOM) is what makes the two feel like one screen
  // with an upstairs and a downstairs.
  function syncDeck(animate) {
    const decks = document.getElementById('topoDecks');
    if (!decks) return;

    const order = ['fabric', 'ngfw'];
    const i = Math.max(0, order.indexOf(state.view));

    decks.querySelectorAll('.topo-deck').forEach((el, k) => {
      const on = k === i;
      el.classList.toggle('is-active', on);
      el.setAttribute('aria-hidden', on ? 'false' : 'true');
    });

    // Each deck is exactly one viewport tall and scrolls its own content, so the step is a flat
    // -100% per deck — no measuring, and a deck growing or shrinking can never break the geometry.
    decks.style.transition = animate ? '' : 'none';
    decks.style.transform = `translateY(${-i * 100}%)`;
    if (!animate) {
      void decks.offsetHeight;   // settle the layout so the suppressed transition cannot leak
      decks.style.transition = '';
    }
  }

  function goDeck(view) {
    if (state.view === view) return;
    state.view = view;
    syncDeck(true);

    const btn = document.getElementById('deckSwitch');
    if (btn) btn.outerHTML = deckBtn(view === 'fabric' ? 'ngfw' : 'fabric');
    document.getElementById('deckSwitch')?.addEventListener('click', () =>
      goDeck(state.view === 'fabric' ? 'ngfw' : 'fabric'));
    placeDeckBar();

    // The cards assemble on arrival, not on every poll — a stagger that replayed every 30 seconds
    // would read as the page glitching rather than as the estate resolving into view.
    const deck = document.getElementById('deck-' + view);
    if (deck) {
      deck.classList.add('is-entering');
      setTimeout(() => deck.classList.remove('is-entering'), 900);
    }

    // Links are measured from laid-out cards, and an inactive deck is scaled — so they are only
    // worth redrawing once the fabric deck is the one on screen and settled.
    setTimeout(view === 'fabric' ? drawLinks : drawNgfwLinks, 560);
  }

  // ── Links + packets ─────────────────────────────────────────────────────────
  // Anchors are read from the laid-out DOM rather than computed from a virtual layout: the cards are
  // ordinary flow content, so the browser is the only thing that knows where they ended up.
  function edgeSpecs(m) {
    const out = [];

    shownZones(m).forEach((z) => {
      const gwGroup = z.groups.findIndex(g => g.svc === 'gp_gateway' && !g.absent);
      const swgGroup = z.groups.findIndex(g => g.svc === 'swg_proxy' && !g.absent);

      z.groups.forEach((g, gi) => {
        const gid = 'svc-' + z.zi + '-' + gi;
        if (!g.nodes.length && !g.lbs.length) return;

        if (g.spec.flow === 'rn') {
          // A line per branch, not one line for the lane: each site builds its own tunnel, and they
          // converge on the shared termination node because that is what the fabric does with them.
          const rows = (m.counts.rnSites || []).slice(0, RN_SITE_ROWS)
            .map((x, i) => ({ x, i })).filter(r => r.x.zones.indexOf(z.name) >= 0);
          if (rows.length) rows.forEach(r => out.push({ from: 'ep-rn-' + r.i, to: gid, kind: 'rn', zone: z.name }));
          else out.push({ from: 'ep-rn', to: gid, kind: 'rn', zone: z.name });
        } else if (g.spec.flow === 'swg') {
          // Direct proxy sessions (split tunnel / proxy mode) come straight from the two browser rows.
          out.push({ from: 'ep-pab', to: gid, kind: 'swg', zone: z.name });
          out.push({ from: 'ep-pac', to: gid, kind: 'swg', zone: z.name });
        } else if (g.spec.flow === 'mu') {
          out.push({ from: 'ep-gp', to: gid, kind: 'mu', zone: z.name });
        }

        g.lbs.forEach((lb) => g.nodes.forEach((n) => {
          out.push({ from: 'node:' + lb.key, to: 'node:' + n.key, kind: 'internal', zone: z.name, short: true });
        }));

        if (g.spec.egress && g.nodes.length) out.push({ from: gid, to: 'dst-net', kind: 'egress', zone: z.name });
      });

      // The full-tunnel hop: L4 gateway → L7 proxy, both inside Prisma Access. Drawn only where the
      // region actually has both, because that is the only place it can happen.
      if (gwGroup >= 0 && swgGroup >= 0) {
        out.push({ from: 'svc-' + z.zi + '-' + gwGroup, to: 'svc-' + z.zi + '-' + swgGroup,
                   kind: 'chain', zone: z.name, short: true,
                   label: z.zi === 0 ? 'full tunnel → SWG' : '' });
      }

    });

    return out.concat(coarseEdges(m));
  }

  // The links that belong to the fabric as a whole rather than to one region. One line per region
  // would have to travel down across every card below it to reach the private hand-off — and the
  // relationship really is "the fabric reaches these", not "this particular region does".
  function coarseEdges(m) {
    const out = [];
    // A Service Connection whose peer address is an address on a firewall we manage is a tunnel
    // configured end to end — see linkServiceConnections() in topologyd. That is the first thing on
    // the private side of this drawing the page has ever been able to state rather than reserve, so
    // it is the first line there allowed to carry packets: `sc` is drawn solid and animated, where
    // `pending` is the dashed lane that means "we cannot see whether anything is here".
    //
    // Deliberately not extended past the firewall. What sits behind it is not collected, and a
    // packet crossing into the applications card would be inventing the one hop nothing reports.
    const scBuilt = (((m.tenant || {}).sc || {}).connections || []).some(c => c.linked);

    if (m.dataZones.length) {
      // The source is the regions section rather than the frame: the hand-offs are inside that frame
      // now, and a card cannot point at something it contains.
      out.push({ from: 'plane-regions', to: 'dst-sc', kind: scBuilt ? 'sc' : 'pending', zone: 'all' });
      out.push({ from: 'plane-regions', to: 'dst-ztna', kind: 'pending', zone: 'all' });
    }

    // The portal is what the GlobalProtect app talks to before it has a gateway at all.
    if (m.ctlZones.length) out.push({ from: 'ep-gp', to: 'ctl-strip', kind: 'ctl', zone: 'all' });

    // Not `short`. That flag caps a line at one packet, which is right for a hop between two cards
    // sitting on top of each other — an NLB to its node — but this one spans the width of the stack
    // and a single dot on it read as a stray mark rather than as traffic.
    out.push({ from: 'dst-sc', to: 'dst-fw', kind: scBuilt ? 'sc' : 'pending', zone: 'all' });
    out.push({ from: 'dst-fw', to: 'dst-apps', kind: 'pending', zone: 'all', short: true });

    // No connector-to-firewall link, deliberately. A connector dials OUT to the fabric from a host
    // inside the estate; the firewall it happens to sit behind is not a peer and no tunnel is built
    // to it. So the connector has exactly one link and it goes straight to the applications — down
    // the outside of the stack and in from the far side. The detour IS the statement.
    out.push({ from: 'dst-ztna', to: 'dst-apps', kind: 'pending', zone: 'all', enter: 'right' });
    return out;
  }

  function elFor(ref) {
    if (ref.indexOf('node:') === 0) {
      return document.querySelector('.topo-node[data-node="' + cssEscape(ref.slice(5)) + '"]');
    }
    return document.getElementById(ref);
  }

  const cssEscape = (s) => String(s).replace(/["\\]/g, '\\$&');

  function roundedPath(pts, radius) {
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i], a = pts[i - 1], b = pts[i + 1];
      const la = Math.hypot(p.x - a.x, p.y - a.y) || 1;
      const lb = Math.hypot(b.x - p.x, b.y - p.y) || 1;
      const r = Math.min(radius, la / 2, lb / 2);
      const s1 = { x: p.x + (a.x - p.x) / la * r, y: p.y + (a.y - p.y) / la * r };
      const s2 = { x: p.x + (b.x - p.x) / lb * r, y: p.y + (b.y - p.y) / lb * r };
      d += ` L ${s1.x.toFixed(1)} ${s1.y.toFixed(1)}` +
           ` Q ${p.x.toFixed(1)} ${p.y.toFixed(1)} ${s2.x.toFixed(1)} ${s2.y.toFixed(1)}`;
    }
    const last = pts[pts.length - 1];
    return d + ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  }

  function drawLinks() {
    if (state.view !== 'fabric') return;   // the deck is scaled away; its rects would lie
    const stage = document.getElementById('topoStage');
    const svg = document.getElementById('topoLinks');
    if (!stage || !svg || !model) return;

    const rectOf = rectReader(stage);
    const drawn = [];
    edgeSpecs(model).forEach((sp) => {
      const a = elFor(sp.from), b = elFor(sp.to);
      if (!a || !b) return;
      drawn.push({ spec: sp, d: geometry(sp, rectOf(a), rectOf(b)),
                   dim: !(state.region === 'all' || sp.zone === 'all' || sp.zone === state.region) });
    });
    paintInto(svg, drawn);
  }

  // Rects relative to a stage, which is what every path here is expressed in. Anchors are read from
  // the laid-out DOM rather than computed from a virtual layout: the cards are ordinary flow content,
  // so the browser is the only thing that knows where they ended up.
  function rectReader(stage) {
    const origin = stage.getBoundingClientRect();
    return (el) => {
      const r = el.getBoundingClientRect();
      return { l: r.left - origin.left, r: r.right - origin.left, t: r.top - origin.top,
               b: r.bottom - origin.top, cx: r.left + r.width / 2 - origin.left,
               cy: r.top + r.height / 2 - origin.top };
    };
  }

  // Draw a computed link set into an SVG layer, packets and all. Shared by both decks: what a link
  // looks like and how a packet rides it is the page's visual language, not one deck's, and having
  // the NGFW deck grow its own copy would be how the two drift apart.
  function paintInto(svg, drawn) {
    // A second full rebuild only if the set of links actually changed. A sidebar sliding open fires a
    // resize on every frame; tearing the SVG down each time would restart every packet mid-flight
    // and leave the dots stuttering at the start of their paths. Instead the existing lines are
    // re-pointed, and each packet's motion path with them.
    const existing = svg.querySelectorAll('path.topo-link');
    const signature = drawn.map(x => [x.spec.from, x.spec.to, x.spec.kind, !!x.spec.short].join('>')).join('|');
    if (existing.length === drawn.length && svg.dataset.links === signature) {
      drawn.forEach((x, i) => {
        existing[i].setAttribute('d', x.d);
        existing[i].setAttribute('class', 'topo-link kind-' + x.spec.kind + (x.dim ? ' is-dimmed' : ''));
        svg.querySelectorAll(`circle.topo-dot[data-fp="${i}"]`).forEach((dot) => {
          dot.style.offsetPath = `path('${x.d}')`;
          dot.setAttribute('class', 'topo-dot kind-' + x.spec.kind + (x.dim ? ' is-dimmed' : ''));
        });
      });
      svg.querySelectorAll('text.topo-link-label').forEach(t => t.remove());
      drawn.forEach((x, i) => {
        if (x.spec.kind === 'pending' && x.spec.label) label(svg, existing[i], x.spec.label, x.dim);
      });
      return;
    }

    svg.innerHTML = '';
    svg.dataset.links = signature;
    const paths = [];
    drawn.forEach((x, i) => {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('id', svg.id + '-fp-' + i);
      path.setAttribute('d', x.d);
      path.setAttribute('class', 'topo-link kind-' + x.spec.kind + (x.dim ? ' is-dimmed' : ''));
      svg.appendChild(path);
      paths.push({ path, spec: x.spec, dim: x.dim });
    });

    // The packets need each path's length, which only exists once it is in the document.
    paths.forEach(({ path, spec, dim }, i) => {
      if (spec.kind === 'pending' && spec.label) label(svg, path, spec.label, dim);
      if (spec.kind === 'pending' || spec.kind === 'down') return;   // nothing is moving on these

      const len = path.getTotalLength();
      if (!len) return;
      const dur = Math.max(0.9, len / PX_PER_SEC);
      const count = spec.short ? 1 : Math.max(2, Math.round(len / 150));
      const d = path.getAttribute('d');
      for (let k = 0; k < count; k++) {
        // The packet rides a CSS motion path rather than SMIL. animateMotion samples the path it
        // references when the animation starts and never re-reads it, so a link that moved left its
        // packets flying along the old geometry. offset-path is re-read whenever it is set, and the
        // animation drives offset-distance — so re-pointing it moves the packets without restarting
        // them mid-flight.
        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('class', 'topo-dot kind-' + spec.kind + (dim ? ' is-dimmed' : ''));
        dot.setAttribute('r', '2.5');   // the class refines it; this keeps the dot visible regardless
        dot.setAttribute('cx', '0');
        dot.setAttribute('cy', '0');    // the motion path places it; the circle sits at the origin
        dot.dataset.fp = String(i);
        dot.style.offsetPath = `path('${d}')`;
        dot.style.animationDuration = dur.toFixed(2) + 's';
        dot.style.animationDelay = (-(dur / count) * k).toFixed(2) + 's';
        svg.appendChild(dot);
      }
    });
  }

  // ── NGFW deck edges ─────────────────────────────────────────────────────────
  // One line from a firewall to each card it has something to do with, however many tunnels that is:
  // a line per tunnel on a ten-firewall site would be a ball of string, and the cards list them.
  function ngfwEdgeSpecs() {
    const out = [];
    const gp = new Set(gpFirewalls().map(d => d.oid));
    const links = liveLinks();

    shownFirewalls().filter(d => !isStandby(d)).forEach((d) => {
      const fw = 'nfw-' + d.oid;
      if (gp.has(d.oid)) out.push({ from: 'ngp', to: fw, kind: 'mu', zone: 'all' });

      const cards = new Map();   // destination card → the links that go there
      links.filter(l => l.device === d.oid).forEach((l) => {
        const to = isFabric(l) ? 'ndest-' + (l.tenant || 'unknown')
                 : l.kind === 'managed' ? 'ndest-managed' : 'ndest-external';
        if (!cards.has(to)) cards.set(to, []);
        cards.get(to).push(l);
      });
      cards.forEach((ls, to) => {
        // A tenant reached both ways takes the Service Connection's colour, the site's trunk.
        // What a firewall that stopped answering last said about its tunnels is not their state now.
        const kind = unreachable(d) ? 'pending'
                   : stateOf(ls) === 'bad' ? 'down'
                   : ls.some(l => l.kind === 'service_connection') ? 'sc'
                   : ls.some(l => l.kind === 'remote_network') ? 'rn'
                   : to === 'ndest-managed' ? 'peer' : 'egress';
        out.push({ from: fw, to, kind, zone: 'all' });
      });
    });

    if (out.length > BUSY_LINKS) out.forEach((s) => { s.short = true; });
    return out;
  }

  // Pointing at a firewall or a card leaves only its own lines at full strength.
  let ngfwFocus = '';

  function drawNgfwLinks() {
    if (state.view !== 'ngfw') return;
    const stage = document.getElementById('ngfwStage');
    const svg = document.getElementById('ngfwLinks');
    if (!stage || !svg) return;

    const rectOf = rectReader(stage);
    const drawn = [];
    ngfwEdgeSpecs().forEach((sp) => {
      const a = document.getElementById(sp.from), b = document.getElementById(sp.to);
      if (!a || !b) return;
      // A line meets a firewall at its row, not at the middle of the interfaces opened under it.
      const ra = rectOf(sp.from.indexOf('nfw-') === 0 ? a.querySelector('.topo-fwr') || a : a);
      const rb = rectOf(sp.to.indexOf('nfw-') === 0 ? b.querySelector('.topo-fwr') || b : b);
      drawn.push({ spec: sp, d: geometry(sp, ra, rb),
                   dim: !!ngfwFocus && sp.from !== ngfwFocus && sp.to !== ngfwFocus });
    });
    paintInto(svg, drawn);
  }

  // Where one link runs, given the two boxes it joins. Pure geometry: no DOM, so it can be re-run on
  // every frame of a resize without touching the drawing.
  function geometry(s, ra, rb) {
    // Round the outside and in from the target's right edge. For a source that stands beside the
    // stack rather than above it, this is the only path that does not cross what it is bypassing:
    // the vertical run stays clear of the column, so the line never touches the cards it skips.
    if (s.enter === 'right') {
      // Out the SIDE, down the outside, and back in the target's far edge — three straight runs and
      // two corners, none of them over a card. Leaving downwards instead put the first corner
      // directly under the source and dropped the line past the edge of every card in the stack,
      // which read as a line squeezing between them rather than as one going around. Out the right
      // edge it never enters the column at all, and the detour — the whole statement this link
      // makes, that a connector reaches the applications without passing the firewall — is what the
      // eye follows.
      const chanX = Math.max(ra.r, rb.r) + 18;
      return roundedPath([{ x: ra.r, y: ra.cy }, { x: chanX, y: ra.cy },
                          { x: chanX, y: rb.cy }, { x: rb.r, y: rb.cy }], 12);
    }

    if (s.route !== undefined) {
      // Straight across would cut through the card standing between the two columns, so the link
      // leaves downwards into the margin under the row, runs along it, climbs the empty channel
      // between the columns and comes in from the side. One lane and one channel per link.
      const i = s.route;
      const laneY = ra.b + 16 + i * 9;
      const chanX = rb.l - 9 - i * 4;   // hugs the target column: open space to the left of it
      return roundedPath([{ x: ra.cx, y: ra.b }, { x: ra.cx, y: laneY }, { x: chanX, y: laneY },
                          { x: chanX, y: rb.cy }, { x: rb.l, y: rb.cy }], 14);
    }

    // Side by side → leave the right edge and arrive at the left. Stacked (same column, or one
    // service group above another inside a region) → leave the bottom and arrive at the top.
    if (rb.l < ra.r - 4) {
      const p1 = { x: ra.cx, y: ra.b }, p2 = { x: rb.cx, y: rb.t };
      const dy = Math.max(10, Math.min(60, Math.abs(p2.y - p1.y) * 0.55));
      return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${p1.x.toFixed(1)} ${(p1.y + dy).toFixed(1)}, ` +
             `${p2.x.toFixed(1)} ${(p2.y - dy).toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }

    const p1 = { x: ra.r, y: ra.cy }, p2 = { x: rb.l, y: rb.cy };
    const dx = Math.max(26, Math.min(150, Math.abs(p2.x - p1.x) * 0.45));
    return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${(p1.x + dx).toFixed(1)} ${p1.y.toFixed(1)}, ` +
           `${(p2.x - dx).toFixed(1)} ${p2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }

  function label(svg, path, text, dim, at) {
    const len = path.getTotalLength();
    if (!len) return;
    const p = path.getPointAtLength(len * (at || 0.42));
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('class', 'topo-link-label' + (dim ? ' is-dimmed' : ''));
    t.setAttribute('x', p.x.toFixed(1));
    t.setAttribute('y', (p.y - 6).toFixed(1));
    t.setAttribute('text-anchor', 'middle');
    t.textContent = text;
    svg.appendChild(t);
  }

  // ── Detail drawer ───────────────────────────────────────────────────────────
  // Every opener ends here: set the title, set the body, slide it in. Kept in one place so the
  // selection bookkeeping cannot drift between the dozen cards that now open it.
  function drawer(title, html) {
    state.selected = null;
    document.getElementById('topoDrawerT').textContent = title;
    document.getElementById('topoDrawerB').innerHTML = html;
    document.getElementById('topoDrawer').classList.add('open');
    document.querySelectorAll('.topo-node.selected').forEach(el => el.classList.remove('selected'));
  }

  // The two shapes every detail body is built from.
  const kvRow = (k, v, mono) => (v === '' || v === undefined || v === null)
    ? '' : `<dt>${esc(k)}</dt><dd class="${mono ? 'mono' : ''}">${esc(v)}</dd>`;
  const kv = (rows) => rows.filter(Boolean).length ? `<dl class="topo-kv">${rows.join('')}</dl>` : '';
  const sec = (t) => `<div class="topo-drawer-sec">${esc(t)}</div>`;
  const hint = (t) => `<p class="field-hint">${t}</p>`;

  function findNode(key) {
    if (!model) return null;
    for (const z of model.zones)
      for (const g of z.groups)
        for (const n of g.nodes.concat(g.lbs, g.aux))
          if (n.key === key) return { node: n, zone: z, group: g };
    return null;
  }

  function openDrawer(key) {
    const hit = findNode(key);
    if (!hit) return;
    const { node: n, zone: z, group: g } = hit;
    state.selected = key;

    const row = kvRow;

    // The lane merges an address that answered in more than one role into one card, so the panel it
    // opens has to account for all of them — otherwise clicking the shared address would show only
    // half of what the tenant said about it.
    const same = g.nodes.concat(g.lbs, g.aux).filter(x => x.address === n.address);
    const roles = same.map(x => ADDR_LABEL[x.addressType] || x.addressType)
                      .filter((v, i, a) => a.indexOf(v) === i).join(' · ');
    // Only remote networks carry these, and they are the two most useful fields in the payload: the
    // customer's own names for the branches, and the node their tunnels land on.
    const rnNames = same.reduce((a, x) => a.concat(Array.isArray(x.raw && x.raw.node_name)
      ? x.raw.node_name : []), []).filter((v, i, a) => a.indexOf(v) === i);
    const rnFqdn = (same.find(x => x.raw && x.raw.node_fqdn) || { raw: {} }).raw.node_fqdn || '';

    drawer(n.address, `
      <dl class="topo-kv">
        ${row('Region', z.name)}
        ${row('Service', g.spec.label)}
        ${row('Role', roles)}
        ${row('Remote networks', rnNames.join(' · '))}
        ${row('IPSec termination node', rnFqdn, true)}
        ${row('Address', n.address, true)}
        ${row('Created', n.created ? window.NMS.utils.fmtTs(n.created * 1000) : '')}
        ${n.allowListed === undefined ? '' : row('Allow-listed', n.allowListed ? 'yes' : 'no')}
        ${n.addressType !== 'network_load_balancer' ? '' : row('NLB active', n.lbActive === undefined
            ? 'not reported by the tenant' + (n.regionalFqdn ? ' — published as a regional entry point' : '')
            : (n.lbActive ? 'yes' : 'no — address allocated, IP Optimization not carrying traffic here'))}
        ${row('Regional FQDN', n.regionalFqdn, true)}
        ${row('Geo LB FQDN', z.geoFqdn, true)}
        ${row('Geo LB CNAME', z.geoCname, true)}
      </dl>
      ${z.subnets.length ? `<div class="topo-drawer-sec">Region subnets (v4)</div>
        <div class="topo-sub-list">${z.subnets.map(s => `<span class="topo-sub">${esc(s)}</span>`).join('')}</div>` : ''}
      ${z.subnets6.length ? `<div class="topo-drawer-sec">Region subnets (v6)</div>
        <div class="topo-sub-list">${z.subnets6.map(s => `<span class="topo-sub">${esc(s)}</span>`).join('')}</div>` : ''}`);

    state.selected = key;
    const el = document.querySelector('.topo-node[data-node="' + cssEscape(key) + '"]');
    if (el) el.classList.add('selected');
  }

  function openFwDrawer(oid) {
    const d = fwByOid(oid);
    if (!d) return;
    const sys = d.system || {};
    const h = d.health || {};
    const ha = d.ha || {};
    const issues = fwIssues(d);
    const mate = ha.peer_device ? fwByOid(ha.peer_device) : null;
    const percent = (v) => known(v) ? v + '%' : '';

    drawer(fwName(d), `
      ${issues.length ? `<div class="topo-dissues">${issues.map(i =>
          `<span class="is-${i.sev}">${esc(i.text)}</span>`).join('')}</div>` : ''}
      ${!(d.collection || {}).streams ? `<div class="topo-none-block">Nothing is collected from this firewall yet. Add an
          <a href="settings?tab=api-connector">API Connector</a> for it.</div>` : ''}
      ${kv([
        kvRow('Model', sys.model), kvRow('Serial', sys.serial, true), kvRow('PAN-OS', sys.version),
        kvRow('Content', [sys.app_version, sys.threat_version].filter(v => v && v !== '0').join(' / ')),
        kvRow('Uptime', sys.uptime),
        kvRow('Management', d.target, true), kvRow('Site', d.site_name),
        kvRow('HA', ha.enabled ? [ha.mode, ha.state].filter(Boolean).join(' · ') : ha.enabled === false ? 'Standalone' : ''),
        kvRow('HA peer', ha.enabled ? (mate ? fwName(mate) : (ha.peer_ip || '').split('/')[0]) : ''),
      ])}
      ${h.collected_at ? `<div class="topo-dsec">Load<span class="topo-dsec-age">read ${esc(relStamp(h.collected_at))}</span></div>` + kv([
        kvRow('Data plane CPU', percent(h.dp_cpu) + (known(h.dp_cpu_peak) && h.dp_cpu_peak !== h.dp_cpu ? ` (busiest core ${h.dp_cpu_peak}%)` : '')),
        kvRow('Management CPU', percent(h.mgmt_cpu)),
        kvRow('Sessions', known(h.sessions) ? Number(h.sessions).toLocaleString('en-US') +
              (h.sessions_max ? ' / ' + Number(h.sessions_max).toLocaleString('en-US') : '') : ''),
        kvRow('Throughput', known(h.kbps) ? rate(h.kbps) : ''),
        kvRow('New sessions', known(h.cps) ? num(h.cps) + ' / s' : ''),
        kvRow('GP users', known(h.gp_users) ? num(h.gp_users) : ''),
      ]) : ''}
      ${fwDetail(d)}`);
  }

  // ── One panel per card kind ─────────────────────────────────────────────────
  // The drawer is where a card stops summarising. Each of these answers the question its card
  // raises and says plainly where the answer came from — or that no API reports it, which on this
  // page is a real answer and not a gap to paper over.
  function openDetail(kind, key) {
    state.detail = { kind, key };
    const m = model;
    const t = m && m.tenant;

    if (kind === 'node') return openDrawer(key);
    if (kind === 'fw')   return openFwDrawer(key);

    if (kind === 'mu') {
      const c = m ? m.counts : { gw: 0, swg: 0, portal: 0 };
      return drawer('Mobile Users', `
        ${kv([kvRow('Endpoint kinds', 'GlobalProtect app · Prisma Browser · Browser + PAC'),
              kvRow('GP gateway addresses', c.gw), kvRow('Explicit Proxy addresses', c.swg),
              kvRow('GP portal addresses', c.portal)])}
        ${sec('How a session gets in')}
        ${hint(`The GlobalProtect app talks to the <b>portal</b> first, takes the gateway list it
                answers with, and picks one itself — which is why a region's gateway NLB can be
                allocated and still carry nothing. A browser instead resolves one name,
                <code>…proxy.prismaaccess.com</code>; DNS steers it to a region and that region's NLB
                spreads it over the proxy nodes. Client-side choice on one lane, server-side on the
                other.`)}
        ${sec('The two chained')}
        ${hint(`In full tunnel a browser session rides the L4 tunnel first and is proxied by the SWG
                behind it — GP gateway → Explicit Proxy → internet, both hops inside Prisma Access.
                Under split tunnel it reaches the SWG directly. DNS resolves from wherever the tunnel
                puts it, so full tunnel also decides which proxy region the browser lands in.`)}`);
    }

    if (kind === 'rn') {
      const zones = m ? m.dataZones.filter(z => z.groups.some(g => g.svc === 'remote_network' && !g.absent)) : [];
      const c = m ? m.counts : { rnEgress: 0, rnService: 0, rnPre: 0 };
      return drawer('Remote Networks', `
        ${kv([kvRow('Regions onboarded', zones.length),
              kvRow('Branches onboarded', (c.rnSites || []).length || ''),
              kvRow('Service endpoints', c.rnService),
              kvRow('Egress addresses', c.rnEgress),
              c.rnPre ? kvRow('Pre-allocated', c.rnPre) : ''])}
        ${(m && (m.counts.rnSites || []).length)
          ? sec('Branches onboarded') + `<div class="topo-dl">${m.counts.rnSites.map(x =>
              `<div class="topo-dl-r"><span class="topo-dl-n">${esc(x.name)}</span>
                 <span class="topo-dl-t">${esc(x.zones.join(', '))}</span></div>`).join('')}</div>`
          : ''}
        ${sec('What a remote network is')}
        ${hint(`A <b>site</b>, not a class of user. A branch device — firewall, SD-WAN edge, router —
                builds one IPsec tunnel to a Prisma Access location, and the whole subnet behind it is
                onboarded: people, printers and servers alike, none of them running an agent. That is
                the difference from Mobile Users, where what attaches is one endpoint at a time.`)}
        ${zones.length
          ? sec('Where branch tunnels land') + zones.map(z => {
              const g = z.groups.find(x => x.svc === 'remote_network' && !x.absent);
              return `<div class="topo-dl"><div class="topo-dl-r">
                  <span class="topo-dl-n">${esc(z.name)}</span></div>${
                g.nodes.map(n => `<div class="topo-dl-r"><span class="topo-dl-k">${
                  esc(ADDR_LABEL[n.addressType] || n.addressType)}</span>
                  <span class="topo-dl-v mono">${esc(n.address)}</span></div>`).join('')}</div>`;
            }).join('')
          : sec('Not configured') + hint(`No remote network is onboarded in this tenant. This same API
              reports <code>serviceType: remote_network</code> for every region a branch is onboarded
              to, so an empty answer here is the tenant's answer, not a missing read.`)}
        ${sec('The two roles an address plays')}
        ${hint(`They point in opposite directions and are read by different people. A <b>service
                endpoint</b> is the peer address a branch CPE is configured to dial — inbound only, and
                never a source. An <b>egress address</b> is the source the internet sees that branch's
                traffic leave FROM, and it is the one a SaaS allow-list carries. Traffic from a branch
                to a private app is neither: it crosses the fabric to a Service Connection keeping the
                branch's own subnet as its source, which is why those subnets are advertised at all.
                A tenant is often issued one address for both roles, and the lane draws it as one card
                carrying both badges rather than as two addresses.`)}
        ${sec('Why a new egress address appears')}
        ${hint(`Remote-network bandwidth is bought per compute location and shared, and when it grows
                past what one SPN carries the location spins up another — which arrives here as a new
                egress address. A scale-out on this lane is capacity, not a new branch.`)}
        ${sec('Not readable from this API')}
        ${hint(`Tunnel state, advertised subnets, ECMP and BGP need the remote-network read, which is
                not collected. The branch NAMES are not among them — <code>node_name</code> is in this
                payload, and it is what the endpoint card lists.`)}`);
    }

    if (kind === 'ctl') {
      const zones = m ? m.ctlZones : [];
      return drawer('Control plane & shared services', `
        ${kv([kvRow('Locations', zones.length),
              kvRow('Addresses', zones.reduce((a, z) => a + z.groups.reduce((b, g) =>
                b + g.nodes.length + g.aux.length, 0), 0))])}
        ${zones.map(z => sec(z.name) + `<div class="topo-dl">${z.groups.map(g =>
            g.nodes.concat(g.aux).map(n => `<div class="topo-dl-r">
              <span class="topo-dl-k">${esc(ADDR_LABEL[n.addressType] || n.addressType)}</span>
              <span class="topo-dl-v mono">${esc(n.address)}</span></div>`).join('')).join('')}</div>`).join('')}
        ${sec('Why they are not in the data plane')}
        ${hint(`A portal hands the app its configuration and its gateway list; the auth cache is
                tenant-global. Neither carries a user's traffic, so neither is drawn as a lane.`)}`);
    }

    // The frame owns every region and every lane inside it, so its panel is the whole data plane:
    // each region, each of its three slots, and every address under them. The lanes and the regions
    // carry no mark of their own — a mark on a card inside a card teaches the reader to hunt for
    // which level of the drawing is the clickable one.
    if (kind === 'plane') {
      const zones = m ? m.dataZones : [];
      const c = m ? m.counts : { gw: 0, swg: 0, rnEgress: 0, rnService: 0, lb: 0 };
      const addrs = (g) => g.lbs.concat(g.nodes, g.aux).map(n => `<div class="topo-dl-r">
          <span class="topo-dl-k">${esc(ADDR_LABEL[n.addressType] || n.addressType)}</span>
          <span class="topo-dl-v mono">${esc(n.address)}</span></div>`).join('');

      return drawer('Data plane · traffic regions', `
        ${kv([kvRow('Traffic regions', zones.length),
              kvRow('GlobalProtect gateway addresses', c.gw),
              kvRow('Explicit Proxy addresses', c.swg),
              kvRow('RN-SPN egress addresses', c.rnEgress),
              kvRow('RN-SPN tunnel endpoints', c.rnService),
              kvRow('Load balancers', c.lb)])}
        ${zones.map(z => sec(z.name) + kv([
            kvRow('Kind', z.dataplane ? 'traffic region' : 'portal region'),
            kvRow('Proxy geo-LB', z.geoFqdn, true),
            kvRow('Geo-LB CNAME', z.geoCname, true),
            kvRow('Regional FQDN', (z.groups.reduce((a, g) => a.concat(g.lbs), [])
                                     .find(n => n.regionalFqdn) || {}).regionalFqdn, true),
          ]) + z.groups.map(g => `<div class="topo-dl">
              <div class="topo-dl-r"><span class="topo-dl-n">${esc(g.spec.label)}</span>
                ${g.absent ? '<span class="topo-dl-t">not configured</span>'
                           : `<span class="topo-dl-t">${g.nodes.length + g.aux.length} node${
                               g.nodes.length + g.aux.length === 1 ? '' : 's'}</span>`}</div>
              ${g.absent ? '' : addrs(g)}
            </div>`).join('') + (z.subnets.length
              ? `<div class="topo-sub-list">${z.subnets.map(x =>
                  `<span class="topo-sub mono">${esc(x)}</span>`).join('')}</div>` : '')).join('')}
        ${sec('What the addresses are')}
        ${hint(`Sessions arrive on a region's <b>load balancer</b>. The addresses listed under it are
                <b>egress</b> — the source IPs the internet sees, and what a SaaS allow-list carries.
                A lane marked not configured is the tenant's answer, not a missing read.`)}
        ${sec('What the fabric connects')}
        ${hint(`Remote networks are meshed with each other by the fabric, with nothing to configure.
                Mobile users are <b>not</b> — the mobile-user infrastructure is not meshed — so
                reaching a branch goes through a <b>Service Connection</b> acting as the hub. The same
                applies from the Explicit Proxy lane, where private-app access is supported but has to
                be enabled, and this page cannot see whether it was. None of this is drawn: nothing
                here is observed, and routable is not the same as permitted.`)}`);
    }

    if (kind === 'net') {
      const ips = m ? m.counts.egressIps : [];
      const byZone = new Map();
      ips.forEach(x => { if (!byZone.has(x.zone)) byZone.set(x.zone, []); byZone.get(x.zone).push(x.address); });
      return drawer('Internet & SaaS', `
        ${kv([kvRow('Egress addresses', ips.length), kvRow('Regions', byZone.size)])}
        ${[...byZone.entries()].map(([zn, list]) => sec(zn) +
          `<div class="topo-sub-list">${list.map(a => `<span class="topo-sub mono">${esc(a)}</span>`).join('')}</div>`).join('')}
        ${sec('What to do with them')}
        ${hint(`These are the source IPs a SaaS allow-list must carry. An allow-list is written per
                region as often as it is written whole, which is why each address says where it
                egresses from. They are outbound only — nothing connects to them.`)}`);
    }

    if (kind === 'sc') {
      const sc = (t && t.sc) || {};
      const list = Array.isArray(sc.connections) ? sc.connections : [];
      return drawer('Service Connection', `
        ${kv([kvRow('Connections', list.length),
              kvRow('Subnets published', list.reduce((n, c) => n + ((c.subnets || []).length), 0)),
              kvRow('Read', sc.collected_at ? relStamp(sc.collected_at) : '')])}
        ${list.map(c => sec(c.name || c.id || 'connection') + kv([
            kvRow('Region', c.region || c.region_tag), kvRow('IPsec tunnel', c.ipsec_tunnel, true),
            kvRow('IKE gateway', c.ike_gateway, true),
            kvRow('Peer address', c.peer_ip || c.peer_fqdn || (c.peer_dynamic ? 'dynamic' : ''), true),
            kvRow('State', c.linked
                    ? 'built end to end — peer is ' + (c.linked_device_name || 'a managed firewall') +
                      (c.linked_interface ? ' ' + c.linked_interface : '')
                    : c.peer_ip ? 'peer is not an address on any firewall in this scope'
                    : c.peer_fqdn ? 'peer is an FQDN — cannot be matched to an interface'
                    : c.peer_dynamic ? 'peer address is dynamic — nothing to match'
                    : 'no peer address resolved'),
            kvRow('Backup tunnel', c.backup_SC || c.secondary_ipsec_tunnel, true),
            kvRow('Source NAT', c.source_nat === undefined ? '' : (c.source_nat ? 'on' : 'off')),
            kvRow('BGP', ((c.protocol || {}).bgp || {}).enable || c.bgp_peer ? 'enabled' : 'not enabled'),
            kvRow('Onboarding', c.onboarding_type),
          ]) + ((c.subnets || []).length
            ? `<div class="topo-sub-list">${c.subnets.map(x => `<span class="topo-sub mono">${esc(x)}</span>`).join('')}</div>`
            : '')).join('')}
        ${list.length ? '' : sec('Not collected') + hint('No Service Connection has been read for this tenant.')}
        ${sec('How the peer is known')}
        ${hint(`The deployment read answers eight fields and a peer address is not among them. It
                names an <code>ipsec_tunnel</code>; that tunnel names an IKE gateway; that gateway
                records the address Prisma Access dials — which is your own firewall. topologyd walks
                those three documents and matches the result against every address configured on the
                firewalls in this scope.`)}
        ${sec('Built is not up')}
        ${hint(`A match means both ends name each other, so the tunnel is configured end to end and
                traffic <b>can</b> flow. It does not mean traffic <b>is</b> flowing: neither the
                deployment API nor the config APIs report tunnel state, IKE phase or a byte counter.
                Nothing collected here does, so nothing here draws an "up" light.`)}`);
    }

    if (kind === 'ztna') {
      const z = (t && t.ztna) || {};
      const conns = Array.isArray(z.connectors) ? z.connectors : [];
      const groups = Array.isArray(z.groups) ? z.groups : [];
      const names = z.group_names || {};
      const up = conns.filter(c => (c.flags || {}).tunnel_up && (c.flags || {}).control_plane_up).length;
      return drawer('ZTNA Connector', `
        ${kv([kvRow('Connectors', conns.length), kvRow('Groups', groups.length),
              kvRow('Healthy', conns.length ? up + ' / ' + conns.length : ''),
              kvRow('Read', z.collected_at ? relStamp(z.collected_at) : '')])}
        ${conns.length ? sec('Connectors') + `<div class="topo-dl">${conns.map(c => {
            const f = c.flags || {};
            const ok = f.tunnel_up && f.control_plane_up;
            return `<div class="topo-dl-r"><span class="topo-dot ${ok ? 'ok' : 'bad'}"></span>
                <span class="topo-dl-n">${esc(c.name || c.oid || 'connector')}</span>
                <span class="topo-dl-k">${esc(names[c.group] || '')}</span>
                <span class="topo-dl-v mono">${esc(c.cgnx_vion_ip || '')}</span>
                <span class="topo-dl-t">${esc(!f.tunnel_up ? 'tunnel down'
                  : !f.control_plane_up ? 'control plane down' : 'up')}</span></div>`;
          }).join('')}</div>`
          : sec('Not configured') + hint('No ZTNA connector is reported for this tenant.')}
        ${sec('Why it has no link to the firewall')}
        ${hint(`A connector VM dials OUT to a Zero Trust Tunnel termination point in the region. No
                routing from your network is involved, so overlapping app subnets are fine and the
                application is reached without crossing the firewall — which is why its line goes
                around the stack rather than through it.`)}`);
    }

    if (kind === 'fwcard') {
      const devs = ngfwForSite().slice().sort((a, b) => fwName(a).localeCompare(fwName(b), undefined, { numeric: true }));
      return drawer('On-premise NGFW', devs.length ? `
        ${kv([kvRow('Firewalls', devs.length), kvRow('Need attention', devs.filter(d => fwIssues(d).length).length)])}
        <div class="topo-dsec">Firewalls</div>
        <div class="topo-dl">${devs.map((d) => {
          const issues = fwIssues(d);
          return `<div class="topo-dl-r"><span class="topo-dot ${fwTone(d, issues) || 'off'}"></span>
            <span class="topo-dl-n">${esc(fwName(d))}</span>
            <span class="topo-dl-v">${esc(issues.length ? issues[0].text : d.target || '')}</span></div>`;
        }).join('')}</div>` : hint('No NGFW is managed in this scope.'));
    }

    if (kind === 'apps') {
      return drawer('Private apps & Data Center', `
        ${kv([kvRow('State', 'not configured')])}
        ${sec('Not readable from these APIs')}
        ${hint(`Applications, servers and segments the firewall fronts. What each Service Connection
                or ZTNA connector actually publishes is not reported by any endpoint collected here —
                the Service Connection read answers subnets, which is the nearest thing, and those
                are listed on that card instead.`)}`);
    }

    if (kind === 'gp') {
      const rows = [];
      gpFirewalls().forEach((d) => {
        (d.gp.portals || []).forEach(x => rows.push([x.name, 'Portal', fwName(d), x.local_ip || x.interface]));
        (d.gp.gateways || []).forEach(x => rows.push([x.name, 'Gateway', fwName(d), (x.pools || []).join(', ') || x.interface]));
      });
      return drawer('GlobalProtect — on-premise', `
        <table class="topo-dtable"><thead><tr><th>Name</th><th>Type</th><th>Firewall</th><th>Address / pool</th></tr></thead>
        <tbody>${rows.map(([name, type, fw, at]) => `<tr><td>${esc(name)}</td><td>${type}</td><td>${esc(fw)}</td>
          <td class="mono">${esc(at || '—')}</td></tr>`).join('')}</tbody></table>`);
    }

    // The three destination cards open the same table: which firewall, over what, to where.
    const linkTable = (links) => `
        <table class="topo-dtable"><thead><tr><th>Firewall</th><th>Tunnel</th><th>Peer</th><th>State</th></tr></thead>
        <tbody>${links.map(l => `<tr><td>${esc(l.device_name)}</td><td>${esc(l.tunnel || l.gateway || '—')}</td>
          <td>${peerCell({ kind: l.kind, label: l.label, addr: l.peer })}</td>
          <td>${esc(l.state || '—')}</td></tr>`).join('')}</tbody></table>`;

    if (kind === 'dest') {
      const g = destGroups().tenants.find(x => x.key === key);
      if (!g) return;
      return drawer(g.key === 'unknown' ? 'Prisma Access' : 'Prisma Access — ' + g.key, linkTable(g.sc.concat(g.rn)));
    }
    if (kind === 'managed') return drawer('Between firewalls', linkTable(destGroups().managed.flat()));
    if (kind === 'ext') return drawer('External peers', linkTable(destGroups().external.flat()));
  }

  function closeDrawer() {
    state.selected = null;
    state.detail = null;
    const d = document.getElementById('topoDrawer');
    if (d) d.classList.remove('open');
    document.querySelectorAll('.topo-node.selected').forEach(el => el.classList.remove('selected'));
  }

  // The sidebar owns the scope control, so a change arrives here rather than from a select this
  // page drew. Bound once for the page: wire() runs on every render, and subscribing there would
  // add a listener a minute and re-enter this for each accumulated copy.
  let scopeBound = false;
  function bindScope() {
    if (scopeBound) return;
    scopeBound = true;

    window.NMS.utils.siteScope.subscribe((oid) => {
      state.site = oid;
      state.detail = null;
      state.fwQuery = '';
      state.fwFilter = 'all';
      state.fwOpen = {};
      // Both decks stand down with no site and the deck switch goes with them, so a viewer
      // left on the NGFW deck would be stranded on an empty one with no way back.
      if (!state.site) state.view = 'fabric';
      state.tenants = [];
      state.ngfw = [];
      state.sources = {};
      state.generatedAt = '';
      // The retry budget and any error belong to the site being left — a previous site that ran
      // out of tries must not make the next one give up on its first answer.
      pendingSince = 0;
      state.error = '';
      clearTimeout(pendingTimer);
      // Nothing on the choose-a-site screen waits for data, so nothing should appear to.
      if (state.site) startComposing();
      render();
      load();
    });
  }

  // ── Wiring ──────────────────────────────────────────────────────────────────
  function wire() {
    // The OS draws native option lists and CSS cannot reach them, so the app substitutes its own —
    // the same themed dropdown every Configuration select uses. The <select> stays as the value
    // store, so this listener is unaffected by the swap.

    document.getElementById('planeToggle')?.addEventListener('click', () => {
      state.planeOpen = !state.planeOpen;
      try { localStorage.setItem('topo.plane', state.planeOpen ? 'open' : 'closed'); } catch (_) { /* private mode */ }
      render();
    });

    const flow = document.getElementById('topoFlow');
    if (flow) flow.addEventListener('click', () => {
      state.flow = !state.flow;
      flow.classList.toggle('on', state.flow);
      document.getElementById('topoCanvas').classList.toggle('no-flow', !state.flow);
    });

    const live = document.getElementById('topoLive');
    if (live) live.addEventListener('click', () => { state.live = !state.live; live.classList.toggle('on', state.live); schedule(); });

    document.getElementById('deckSwitch')?.addEventListener('click', () =>
      goDeck(state.view === 'fabric' ? 'ngfw' : 'fabric'));

    const canvas = document.getElementById('topoCanvas');
    if (canvas) canvas.addEventListener('click', (e) => {
      // The one way into the drawer. It comes first: a detail icon sits inside cards that are
      // themselves clickable for other reasons, and the icon must win over what it stands on.
      const det = e.target.closest('[data-det]');
      if (det) { openDetail(det.dataset.det, det.dataset.detk); return; }

      // Node chips keep their whole-chip click. They are chips inside a lane, not cards, and an icon
      // on each would cost more room than the address it sits beside — the lane's own icon opens the
      // same addresses in a list.
      const n = e.target.closest('.topo-node[data-node]');
      if (n) { openDetail('node', n.dataset.node); return; }

      // The NGFW deck's own controls. They repaint the list and nothing else.
      if (e.target.closest('#ngfwOpenAll')) {
        state.ngfwOpenAll = !ngfwForSite().every(fwOpened);
        state.fwOpen = {};
        e.target.closest('#ngfwOpenAll').textContent = state.ngfwOpenAll ? 'Hide interfaces' : 'Show interfaces';
        paintFirewalls();
        return;
      }

      const filter = e.target.closest('[data-fwfilter]');
      if (filter) { state.fwFilter = filter.dataset.fwfilter; paintFirewalls(); return; }

      const row = e.target.closest('[data-fwrow]');
      if (row) {
        const d = fwByOid(row.dataset.fwrow);
        const box = row.closest('.topo-fwb');
        if (d && box) {
          state.fwOpen[d.oid] = !fwOpened(d);
          box.outerHTML = fwBox(d);
          document.querySelector(`[data-fwrow="${cssEscape(d.oid)}"]`)?.focus();
          // The box just changed height, so every link below it moved.
          requestAnimationFrame(drawNgfwLinks);
        }
        return;
      }

      if (e.target.closest('input, a')) return;

      // Nothing above claimed the click, so it was aimed at the drawing rather than at anything in
      // it — which is how someone puts a panel away. Every opener returns before reaching here, so
      // moving between two details still swaps the panel rather than closing and reopening it. The
      // drawer is a sibling of the canvas, so a click inside the panel never arrives here at all.
      closeDrawer();
    });

    document.getElementById('ngfwSearch')?.addEventListener('input', (e) => {
      state.fwQuery = e.target.value;
      paintFirewalls();
    });

    const stage = document.getElementById('ngfwStage');
    const focusOn = (id) => {
      if (id === ngfwFocus) return;
      ngfwFocus = id;
      drawNgfwLinks();
    };
    ngfwFocus = '';
    if (stage) {
      stage.addEventListener('pointerover', (e) => {
        const card = e.target.closest('.topo-fwb, .topo-dest, .topo-acc');
        focusOn(card ? card.id : '');
      });
      stage.addEventListener('pointerleave', () => focusOn(''));
    }

    const x = document.getElementById('topoDrawerX');
    if (x) x.addEventListener('click', closeDrawer);
  }

  // ── Data ────────────────────────────────────────────────────────────────────
  async function load() {
    let settled = false;   // an answer arrived and the ring, if any, may run out

    try {
      // The site is asked for on the wire now, not filtered here: topologyd composes one site, so
      // sending the scope is what makes the answer small on a large estate. `site=` (empty) means
      // every site, which is the same contract the page had before.
      const r = await fetch('/api/topology?site=' + encodeURIComponent(state.site),
                            { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (r.status === 401) { location.href = '/'; return; }
      const d = await r.json();

      // Whatever came back is drawn — it is the newest thing that exists. `pending` says a fresher
      // composition is on its way, which is a reason to come back in a moment, NOT a reason to throw
      // away the picture: a round trip is ~20ms and blanking the page for it would be a flicker.
      if (d.sase || d.ngfw) {
        state.tenants = (d.sase && Array.isArray(d.sase.tenants)) ? d.sase.tenants : [];
        state.ngfw = (d.ngfw && Array.isArray(d.ngfw.devices)) ? d.ngfw.devices : [];
        // The off-box relationships, and which end of them is the hub. Both are composed by
        // topologyd from the IKE gateway document — the page draws them, it does not derive them.
        state.links = (d.ngfw && Array.isArray(d.ngfw.links)) ? d.ngfw.links : [];
        state.shape = (d.ngfw && d.ngfw.shape) || {};
        state.siteList = Array.isArray(d.sites) ? d.sites : [];
        // The sidebar switcher is fed from here rather than fetching a list of its own — this page
        // already has it, and a cached list is what lets the control be populated on first paint.
        window.NMS.utils.siteScope.publish(state.siteList);
        state.sources = d.sources || {};
      }
      state.generatedAt = d.generated_at || '';
      state.pending = !!d.pending;
      state.error = '';

      // A remembered site can have been deleted between visits, and a first visit to a one-site
      // estate has exactly one sensible answer. Both settled here, on the first real answer only —
      // `pending` is not an answer, it is mgmtd saying it is still asking.
      if (state.booting && !d.pending) {
        state.booting = false;
        const known = (state.siteList || []).map(x => x.oid);
        if (state.site && known.indexOf(state.site) === -1) {
          state.site = '';
          window.NMS.utils.siteScope.set('');
          return load();
        }
        if (!state.site && known.length === 1 && !window.NMS.utils.siteScope.get()) {
          state.site = known[0];
          window.NMS.utils.siteScope.set(state.site);
          return load();
        }
      }

      const haveData = !!(state.tenants.length || state.ngfw.length);

      if (state.pending) {
        // Nothing to draw yet, so the ring takes the deck until an answer lands. mgmtd answers
        // `pending` while topologyd composes; the retry is at conversation speed rather than the
        // next Live tick, because waiting a minute for 20ms of work looks like a broken page.
        if (!haveData && state.site && !state.booting) startComposing();

        if (!pendingSince) pendingSince = Date.now();

        if (Date.now() - pendingSince < COMPOSE_TIMEOUT_MS) {
          clearTimeout(pendingTimer);
          pendingTimer = setTimeout(load, PENDING_RETRY_MS);
        } else {
          // topologyd is not answering. Say so rather than spinning forever — and keep drawing what
          // we last knew, because a last-known picture still beats an empty one. `answered` stays
          // false, so the ring never completed and did not claim otherwise.
          state.pending = false;
          state.error = 'topologyd did not answer';
          pendingSince = 0;
          settled = true;
        }
      } else {
        pendingSince = 0;
        state.answered = true;   // lets the ring run to 100% on its way out
        settled = true;
      }

      // The on-premise deck judges a firewall the way the Home page does — three dependency layers,
      // not just "did it answer a ping".
      try {
        const lr = await fetch('/api/status/devices', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (lr.ok) state.layers = (await lr.json()) || {};
      } catch (_) { /* keep the last snapshot */ }
    } catch (e) {
      state.error = e.message || 'load failed';
      state.booting = false;
      settled = true;
    }

    // A ring that is up owns the deck until it runs out, so the draw waits for it.
    const draw = render;

    if (settled && state.composing) {
      finishComposing(draw);
    } else if (state.composing) {
      // Still waiting. Draw once to put the ring on screen, then leave it alone — the retries fire
      // every 400ms and re-rendering would rebuild the ring's markup underneath it, snapping the
      // arc back to zero several times a second.
      if (!document.querySelector('.topo-ring .tr-fill')) draw();
    } else {
      draw();
    }
  }

  function schedule() {
    clearInterval(timer);
    timer = null;
    if (state.live) timer = setInterval(load, REFRESH_MS);
  }

  // The lines are geometry over live DOM, so anything that moves a card has to move them too. A
  // window resize is only one such thing — the sidebar sliding open resizes the content area without
  // any window event at all, which is why the wires used to detach from their cards until the next
  // render. A ResizeObserver on the content area catches every case, including each frame of that
  // animation, and one redraw per frame is affordable because a redraw is now just new path data.
  function watchLayout() {
    const root = document.getElementById('contentBody');
    let pending = false;
    const redraw = () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => { pending = false; drawLinks(); drawNgfwLinks(); });
    };

    if (root && window.ResizeObserver) new ResizeObserver(redraw).observe(root);
    else window.addEventListener('resize', debounce(() => { drawLinks(); drawNgfwLinks(); }, 120));

    // The regions list scrolls inside its own frame now, and scrolling moves cards without resizing
    // anything — no resize event, no observer callback, and the wires would stay pinned where the
    // cards used to be. Scroll does not bubble, so this listens in the capture phase and catches
    // every scroller under the page, whichever one the pointer is over.
    (root || document).addEventListener('scroll', redraw, true);
  }

  function mount() {
    bindScope();
    load();
    schedule();
    watchLayout();
    if (window.NMS && window.NMS.onRefresh) window.NMS.onRefresh(load);
  }

  function debounce(fn, ms) {
    let t = null;
    return function () { clearTimeout(t); t = setTimeout(fn, ms); };
  }

  document.addEventListener('DOMContentLoaded', mount);
}());
