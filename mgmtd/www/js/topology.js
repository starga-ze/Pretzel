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
    lan:    '<rect x="9" y="3" width="6" height="5" rx="1.2"/><rect x="3" y="16" width="6" height="5" rx="1.2"/><rect x="15" y="16" width="6" height="5" rx="1.2"/><path d="M12 8v4M6 16v-4h12v4"/>',
    users:  '<circle cx="9" cy="8" r="3.2"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M16 5a3.2 3.2 0 0 1 0 6"/><path d="M18 14.4a6 6 0 0 1 3 5.6"/>',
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
    pairs: [],          // tunnels between two of these firewalls, each with both ends
    focus: '',          // the firewall the NGFW deck is opened on; '' = the whole estate
    fwQuery: '',        // the NGFW deck's search, and its All / Attention filter
    fwFilter: 'all',
    nfSrc: '',         // the data plane's filters: whose sessions ('', 'src-gp', 'src-site', 'src-lan')
    nfDir: '',         // and which way ('', 'dir-out', 'dir-in', 'dir-ew')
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
  // Collapsed does not mean empty: two regions stay on screen, enough to compare one with another,
  // and the rest are named in the header beside the control that opens them.
  const shownZones = (m) => state.planeOpen ? m.dataZones : m.dataZones.slice(0, 2);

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
          </div>
          ${destColumn(m)}
        </div>
      </div>`;
  }

  // ── Deck 2: on-premise infrastructure ───────────────────────────────────────
  // The fabric deck draws the service someone else runs; this one draws the boxes in the customer's
  // own racks. It has two levels.
  //
  //   the estate      a card per firewall with the facts it is known by. Nothing is drawn between them.
  //   one firewall    reached by pressing its card: the people who come in on the left, the box in the
  //                   middle, the Internet and every tunnel on the right, and the lines between
  //
  // Every site gets the same two, whether it has one firewall or dozens.

  // Past this many firewalls there is something to search.
  const SEARCH_FROM = 6;
  // How many tunnels a card lists, and how many inside networks; the panels have them all.
  const PEER_ROWS = 8;   // the rest are "+N more", which opens the full list in the panel
  const LAN_ROWS = 8;
  // Inside zones drawn as a lane each, and the ports or ways out one lane names.
  const ZONE_LANES = 8;
  const LANE_NODES = 4;
  const HOST_TRACKS = 2;     // inside ports a gateway's lane shows on their own before they become a count
  // Up to this many, each tunnel has a line of its own.
  const ROW_LINES = 6;
  // Past this many links, one packet each: the movement says "connected", not "how much".
  const BUSY_LINKS = 12;

  const linksOf = (oid) => (state.links || []).filter(l => l.device === oid);
  // A tunnel in no zone that is not up either is configuration nobody uses: it can carry nothing (no
  // zone, no policy) and it is not trying to. It is left off the drawing and said once, as a notice.
  const unusedTunnels = (d) => linksOf(d.oid).filter(l => l.tunnel_interface && !alive(l)
    && !(((d.interfaces || {}).list || []).find(i => i.name === l.tunnel_interface) || {}).zone);
  const unusedSet = (d) => new Set(unusedTunnels(d).map(l => l.tunnel_interface));
  const isFabric = (l) => l.kind === 'service_connection' || l.kind === 'remote_network';
  const fwName = (d) => d.name || d.target || 'unnamed';
  const fwByOid = (oid) => state.ngfw.find(x => x.oid === oid);
  const byText = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  const byFwName = (a, b) => byText(fwName(a), fwName(b));

  // The standby half of an HA pair carries the same tunnels and addresses as the active one, with
  // its links down by design. It is drawn, and left out of every count, line and alarm about traffic.
  const isStandby = (d) => !!(d.ha && d.ha.enabled && d.ha.state === 'passive');

  const known = (v) => v !== undefined && v !== null && v !== '';
  const num = (n) => !known(n) ? '—'
    : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M'
    : n >= 1e4 ? Math.round(n / 1e3) + 'k'
    : Number(n).toLocaleString('en-US');
  const rate = (kbps) => kbps >= 1e6 ? (kbps / 1e6).toFixed(1) + ' Gbps'
    : kbps >= 1e3 ? Math.round(kbps / 1e3) + ' Mbps' : kbps + ' kbps';
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  const unreachable = (d) => (state.layers[d.oid] || {}).reachable === 'fail' || d.status === 'down';

  // ── Tunnel state ────────────────────────────────────────────────────────────
  // `idle` is PAN-OS's "init": no security association was ever negotiated. A standby path looks like
  // that, and so does a tunnel nobody has sent traffic into, so it is not an alarm. `down` was up once.
  const TUNNEL_TONE = { up: 'ok', partial: 'warn', split: 'warn', down: 'bad', idle: 'off' };
  const tunnelTone = (t) => TUNNEL_TONE[t.state] || 'off';
  const tunnelWord = (t) => t.state === 'down' ? 'Down'
    : t.state === 'idle' ? 'Not established'
    : t.state === 'split' ? `Up on ${t.on} only`
    : t.state !== 'up' && t.state !== 'partial' ? 'State unknown'
    : t.total > 1 ? `Proxy ID ${t.up}/${t.total} up` : 'Up';
  const dot = (tone, tip) => `<span class="topo-dot ${tone}"${tip ? ` title="${esc(tip)}"` : ''}></span>`;
  const alive = (t) => t.state === 'up' || t.state === 'partial';

  // Two firewalls each report their own end. They can disagree, and that is the finding.
  function pairState(p) {
    const { a, b } = p;
    if (!b.state) return a;
    if (!a.state) return b;
    if (alive(a) !== alive(b)) return { state: 'split', on: (alive(a) ? a : b).device_name };
    if (alive(a)) return a.state === 'partial' ? a : b;
    return a.state === 'down' ? a : b;
  }
  const pairsHere = () => (state.pairs || []).filter(p => fwByOid(p.a.device) && fwByOid(p.b.device));

  // ── What is wrong ───────────────────────────────────────────────────────────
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
      const unused = unusedTunnels(d);
      const idle = new Set(unused.map(l => l.tunnel));
      const down = (tun.list || []).filter(t => t.state === 'down' && !idle.has(t.name)).map(t => t.name);
      if (down.length) warn(down.length === 1 ? `Tunnel ${down[0]} down` : `${down.length} tunnels down`);
      const zoneless = linksOf(d.oid).filter(l => l.tunnel_interface && alive(l)
        && !(((d.interfaces || {}).list || []).find(i => i.name === l.tunnel_interface) || {}).zone).map(l => l.tunnel || l.tunnel_interface);
      if (zoneless.length) warn(`${zoneless.length === 1 ? 'Tunnel ' + zoneless[0] : plural(zoneless.length, 'tunnel')} up but in no zone`
        + (zoneless.length > 1 ? ` (${zoneless.join(', ')})` : ''));
      if (unused.length) warn(`${unused.length === 1 ? 'Tunnel ' + (unused[0].tunnel || unused[0].tunnel_interface) : plural(unused.length, 'tunnel')} not used: no zone, not established`
        + (unused.length > 1 ? ` (${unused.map(l => l.tunnel || l.tunnel_interface).join(', ')})` : ''));
      // A subinterface repeats its port, so the port speaks for both.
      const dark = ((d.interfaces || {}).list || []).filter(i =>
        i.link === 'down' && i.admin_state !== 'down' && i.ip && i.name.indexOf('.') < 0).map(i => i.name);
      if (dark.length) warn(dark.length === 1 ? `${dark[0]} link down` : `${dark.length} interface links down`);
    }

    if (h.dp_cpu >= 80) warn(`Data plane CPU ${h.dp_cpu}%`);
    if (h.sessions_max && h.sessions / h.sessions_max >= .8)
      warn(`Sessions at ${Math.round(h.sessions / h.sessions_max * 100)}% of capacity`);

    if (failing.length) warn(failing.length === 1 ? `${failing[0].name} not collected in full`
                                                  : `${failing.length} of ${col.streams} collections failing`);
    else if (l.api === 'fail') warn('API collection failing');
    if ((col.stale || []).length) warn(`Data from ${relStamp(col.stale[0].collected_at)}`);
    return out;
  }

  const fwTone = (d, issues) => issues.some(i => i.sev === 'bad') ? 'bad'
    : issues.length ? 'warn'
    : (d.status === 'active' || (d.collection || {}).streams) ? 'ok' : '';

  // ── What is on a firewall ───────────────────────────────────────────────────
  const tunnelsAt = (d, port) => linksOf(d.oid).filter(l => (l.interface || '') === port);

  // `edge` is on the outside, whatever its address says. A port a tunnel names counts as outside even
  // when the interface list is not collected. A loopback is neither side: it is drawn only where a
  // tunnel starts from it.
  function portsOf(d) {
    const list = ((d.interfaces || {}).list || []).filter(i => i.role !== 'tunnel');
    const looped = (i) => /^loopback/.test(i.name);
    const outside = list.filter(i => i.role === 'wan' || i.role === 'edge');
    const named = new Set(list.map(i => i.name));
    linksOf(d.oid).forEach((x) => {
      if (!x.interface || named.has(x.interface)) return;
      named.add(x.interface);
      outside.push({ name: x.interface, ip: x.local_ip, role: 'wan' });
    });
    if (tunnelsAt(d, '').length) outside.push({ name: '', role: 'unknown' });
    const byName = (a, b) => byText(a.name || '~', b.name || '~');
    return {
      outside: outside.filter(i => !looped(i) || tunnelsAt(d, i.name).length).sort(byName),
      inside: list.filter(i => i.role === 'lan' && !looped(i)).sort(byName),
      loops: list.filter(i => looped(i) && i.ip && !tunnelsAt(d, i.name).length).sort(byName),
      unused: list.filter(i => ['wan', 'edge', 'lan', 'loopback'].indexOf(i.role) < 0),
    };
  }
  // The ports on the outside that could reach the Internet.
  const wanOf = (ports) => ports.outside.filter(i => i.name && i.ip && !/^loopback/.test(i.name));

  // ── The way out ─────────────────────────────────────────────────────────────
  // topologyd works it out from the routing table, the forwarding rules and the NAT rules (d.paths).
  const pathsOf = (d) => d.paths || [];
  const routed = (d) => !!(d.routing || {}).collected;
  const behind = (d, port) => ((d.routing || {}).networks || {})[port] || { total: 0, list: [] };
  const ifaceOf = (d, name) => ((d.interfaces || {}).list || []).find(i => i.name === name) || {};
  const PATH_RANK = { active: 0, some: 1, standby: 2 };
  const pathWord = (p) => p.by === 'pbf' ? (p.state === 'some' ? 'Forwarding rule, some traffic' : 'Forwarding rule')
    : p.by === 'nat' ? 'From the NAT rule' : p.state === 'standby' ? 'Standby route' : 'Default route';
  const natWord = (n) => !n ? '' : n.kind === 'none' ? 'No NAT' : 'NAT ' + (n.addresses || []).join(', ');

  // The router a GlobalProtect gateway hands its users to is the one their tunnel interface is in. An
  // internal gateway without a tunnel carries nothing further.
  const gwRouter = (d, g) => g.tunnel_interface ? ifaceOf(d, g.tunnel_interface).router || '' : g.tunnel_mode ? ifaceOf(d, g.interface).router || '' : null;
  const bare = (ip) => (ip || '').split('/')[0];
  const addressesOf = (i) => (i.addresses || []).length ? i.addresses : i.ip ? [i.ip] : [];

  // Where a gateway's users go besides the Internet, one track each: what is behind an inside port, and
  // the sites behind the tunnels. Somebody on GlobalProtect is mostly here for these.
  function tracksOf(g) {
    const inside = (g.reach || {}).inside || [];
    const ports = inside.filter(i => !i.tunnel), vpn = inside.filter(i => i.tunnel);
    return (ports.length > HOST_TRACKS ? [ports] : ports.map(p => [p])).map((list, n) => ({ key: 'lan' + n, to: 'nf-hosts', list }))
      .concat(vpn.length ? { key: 'vpn', to: 'nf-sites', list: vpn } : []);
  }
  const networksIn = (track) => track.list.reduce((n, i) => n + i.total, 0);

  // One lane per flow through the box: everyone who comes in by one gateway, or from one zone and is
  // sent the same way. Ports of a zone that are in different routers, or leave by different ones, are
  // different flows and get a lane each.
  function lanesOf(d, ports) {
    const ways = (name) => pathsOf(d).filter(p => p.from === name)
      .sort((a, b) => !!a.tunnel - !!b.tunnel || PATH_RANK[a.state] - PATH_RANK[b.state]);
    const gateways = ((d.gp || {}).gateways || []).map((g, i) => {
      const port = ifaceOf(d, g.interface);
      const router = gwRouter(d, g);
      return { id: 'nf-gpg-' + i, tone: 'gw', kind: 'mu', name: g.name,
               sub: ['GP Gateway', known(g.users) && plural(g.users, 'user')].filter(Boolean).join(' · '),
               pools: g.pools || [], published: g.published, router, tunnel: g.tunnel_interface || '', ends: router === null, paths: g.tunnel_interface ? ways(g.tunnel_interface) : [],
               split: !!g.split, access: g.access || [], online: (g.reach || {}).online || [], tracks: tracksOf(g),
               down: portDown(port), ports: [{ name: g.interface, addresses: [g.local_ip || addressesOf(port)[0]].filter(Boolean), port }] };
    });
    const zones = new Map();
    ports.inside.filter(i => i.ip).forEach((i) => {
      const paths = ways(i.name);
      const key = JSON.stringify([i.zone, i.router, paths.map(p => [p.to, p.tunnel, p.state, p.rule, p.nat])]);
      if (!zones.has(key)) zones.set(key, { tone: 'ok', kind: 'egress', name: i.zone || i.name, sub: 'Inside zone', router: i.router || '', paths, ports: [] });
      zones.get(key).ports.push({ name: i.name, addresses: addressesOf(i), port: i });
    });
    const lans = [...zones.values()];
    lans.forEach((l, n) => { l.id = 'nf-zone-' + n; l.down = l.ports.every(p => portDown(p.port)); });
    return { gateways, lans: lans.slice(0, ZONE_LANES), more: lans.length - ZONE_LANES, nat: gateways.some(g => g.published) };
  }
  // 192.168.20.2/24 → 192.168.20.0/24: what is behind a port, rather than the port's own address.
  function networkOf(ip) {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(ip || '');
    if (!m) return ip || '';
    const bits = +m[5];
    return [0, 1, 2, 3].map((n) => {
      const keep = Math.max(0, Math.min(8, bits - n * 8));
      return +m[n + 1] & (256 - (1 << (8 - keep)));
    }).join('.') + '/' + bits;
  }
  const portDown = (i) => i.admin_state === 'down' || i.link === 'down';

  const hasGp = (d) => !!(((d.gp || {}).portals || []).length || ((d.gp || {}).gateways || []).length);
  // Null where GlobalProtect is not set up or not collected: zero users is a figure, not that.
  const gpUsers = (d) => {
    const n = (d.health || {}).gp_users;
    return (d.gp || {}).collected && known(n) && (n || hasGp(d)) ? n : null;
  };

  // Where its tunnels go: another firewall here, somebody else's, or Prisma Access. All of them are a
  // site at the far end of a tunnel, so they are one list.
  const STATE_RANK = { down: 0, split: 1, partial: 1, up: 2, idle: 3 };

  // One row per tunnel, what needs a look first.
  function peersOf(d) {
    const far = new Map();
    pairsHere().forEach((p) => {
      if (p.a.device === d.oid) far.set(p.a.tunnel, [p, p.b]);
      else if (p.b.device === d.oid && p.b.tunnel) far.set(p.b.tunnel, [p, p.a]);
    });
    const rank = (r) => r.st.state in STATE_RANK ? STATE_RANK[r.st.state] : 4;
    return linksOf(d.oid).map((l) => {
      const [p, peer] = far.get(l.tunnel) || [];
      return { link: l, peer, st: p ? pairState(p) : l,
               name: peer ? peer.device_name : isFabric(l) ? l.label || l.peer : l.tunnel || l.label || l.peer };
    }).sort((a, b) => rank(a) - rank(b) || byText(a.name, b.name));
  }

  // Several tunnels on one line: a standby path that never came up takes nothing away from the one
  // that is up, a tunnel that went down does.
  function sumState(list) {
    const bad = list.some(t => t.state === 'down');
    if (list.some(alive)) return bad || list.some(t => t.state === 'partial' || t.state === 'split') ? 'partial' : 'up';
    return list.some(t => t.state === 'split') ? 'partial' : bad ? 'down'
         : list.some(t => t.state === 'idle') ? 'idle' : '';
  }

  // ── The estate: one card per firewall ───────────────────────────────────────
  // The members of an HA pair stand next to each other, the active one first.
  function inOrder(devs) {
    const here = new Map(devs.map(d => [d.oid, d]));
    const out = new Set();
    devs.slice().sort(byFwName).forEach((d) => {
      const mate = here.get((d.ha || {}).peer_device);
      (mate && isStandby(d) ? [mate, d] : [d, mate]).forEach(x => x && out.add(x));
    });
    return [...out];
  }

  const haWord = (d) => (d.ha || {}).enabled && d.ha.state ? 'HA ' + d.ha.state : '';

  function nfCard(d) {
    const sys = d.system || {};
    const h = d.health || {};
    const tun = d.tunnels || {};
    const issues = fwIssues(d);
    const tone = fwTone(d, issues);
    const fact = (k, v, mono) => `<span class="nf-k">${k}</span><span class="nf-v ${mono ? 'mono' : ''}">${esc(v || '—')}</span>`;
    // A standby member carries nothing, and a box that stopped answering says nothing about now.
    const busy = !isStandby(d) && !unreachable(d);
    const users = busy ? gpUsers(d) : null;
    const stats = [
      busy && tun.live && `<span class="topo-stat"><b>${tun.up}/${tun.enabled}</b>tunnels up</span>`,
      users !== null && `<span class="topo-stat"><b>${num(users)}</b>GP user${users === 1 ? '' : 's'}</span>`,
      !unreachable(d) && known(h.dp_cpu) && `<span class="topo-stat"><b>${h.dp_cpu}%</b>CPU</span>`,
    ].filter(Boolean);
    const note = issues.length ? issues[0].text + (issues.length > 1 ? `  +${issues.length - 1}` : '')
      : (d.collection || {}).streams ? '' : 'Nothing collected yet';

    return `<button class="topo-end nf-card ${isStandby(d) ? 'is-standby' : ''}" type="button" id="nf-of-${esc(d.oid)}"
                    data-fwopen="${esc(d.oid)}" title="${esc(issues.map(i => i.text).join('\n'))}"
                    style="--topo-tone:var(--tc-${tone || 'other'})">
        ${cardHead(ICONS.shield, fwName(d), [sys.model, haWord(d)].filter(Boolean).join(' · '))}
        <span class="nf-facts">
          ${fact('Hostname', sys.hostname)}
          ${fact('PAN-OS', sys.version)}
          ${fact('GP app', sys.gp_version)}
          ${fact('MGT IP', sys.mgmt_ip, true)}
          ${fact('Access IP', d.target, true)}
          ${fact('Uptime', String(sys.uptime || '').split(',')[0])}
        </span>
        ${stats.length ? `<span class="topo-stats">${stats.join('')}</span>` : ''}
        ${note ? `<span class="nf-note ${issues.length ? 'is-' + issues[0].sev : ''}">${esc(note)}</span>` : ''}
      </button>`;
  }

  // What a search looks through: the box, and everything on it an operator might be holding, such as
  // an address from a log, a zone, a tunnel name.
  function fwText(d) {
    const sys = d.system || {};
    return [d.name, d.target, sys.hostname, sys.mgmt_ip, sys.model, sys.serial, sys.version, sys.gp_version]
      .concat(((d.interfaces || {}).list || []).map(i => [i.name, i.ip, i.zone, i.comment].join(' ')),
              ((d.tunnels || {}).list || []).map(t => [t.name, (t.peer || {}).addr].join(' ')),
              ((d.gp || {}).portals || []).map(p => p.name), ((d.gp || {}).gateways || []).map(g => g.name))
      .filter(Boolean).join('\n').toLowerCase();
  }

  function gridHtml() {
    const q = state.fwQuery.trim().toLowerCase();
    const list = inOrder(ngfwForSite())
      .filter(d => (!q || fwText(d).indexOf(q) >= 0) && (state.fwFilter !== 'attention' || fwIssues(d).length));
    return list.map(nfCard).join('') || '<div class="nf-none">No firewall matches.</div>';
  }

  // ── One firewall: who comes in, the box, where it goes ──────────────────────
  // Built from the fabric deck's own parts, to the same measure: users on the left; in the middle the
  // firewall, its management plane above its data plane; the Internet and the sites behind a tunnel
  // on the right. The data plane is a lane per flow, as a region is a lane per service, and a lane
  // reads left to right the way the packet goes: the address it comes in by, the router that decides,
  // the policy applied to it, the address it leaves by.
  const focused = () => state.focus ? ngfwForSite().find(d => d.oid === state.focus) || null : null;

  const pendingTag = (text) => `<div class="topo-end-line"><span class="topo-tag pending">${text}</span></div>`;
  const moreRow = (n, det, key) => n > 0
    ? `<button class="topo-lane is-more" type="button" data-det="${det}" data-detk="${esc(key || '')}">+${n} more</button>` : '';

  function mobileCard(d) {
    const none = !hasGp(d);
    const users = gpUsers(d);
    const app = (d.system || {}).gp_version;
    return endCard('nf-mu', none ? 'pending' : 'gw', ICONS.mobile, 'Mobile Users', 'MU · over GlobalProtect', none
      ? pendingTag((d.gp || {}).collected ? 'not configured' : 'not collected') : `
      <div class="topo-lane" id="nf-app" data-hl="src-gp"><span class="topo-mini-dot"></span>
        <span class="topo-lane-nm">GlobalProtect app</span><span class="topo-lane-l">L4</span></div>
      ${app ? `<div class="topo-end-line">App version <b>${esc(app)}</b></div>` : ''}
      ${users === null ? '' : `<div class="topo-end-line">Connected <b>${num(users)}</b></div>`}`, none);
  }

  // The fabric deck's node: an address, and what it is. Every one of them opens the panel ([kind, key])
  // that says where it comes from.
  const stepNode = ([det, key], tone, cls, name, sub, tip, icon) => `<button class="topo-node ${cls}" type="button" data-det="${det}" data-detk="${esc(key)}"
        style="--topo-tone:var(--tc-${tone})" title="${esc(tip)}">${icon ? `<svg class="nf-ic" viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>` : ''}
      <span class="topo-node-ip">${esc(name)}</span><span class="topo-node-sub">${esc(sub)}</span></button>`;

  // People outside know a portal or gateway on an inside address by the one a NAT rule gives it.
  const publishedTip = (p, to) => [`${p.address} → ${to}`].concat((p.rules || []).map(r => `${r.rule}: ${[r.service || 'any', r.port].filter(Boolean).join(' → ')}`)).join('\n');

  // ── The data plane as the packet goes through it ────────────────────────────
  // One pipeline for every session through the box, in the order PAN-OS handles the first packet of
  // one (the slowpath):
  //   ① Ingress           the interface it arrives on, and so its source zone. For GlobalProtect that
  //                       is the tunnel it is decrypted into, which is the zone the policy sees.
  //   ② Forwarding lookup the route (or a PBF rule ahead of it) for the ORIGINAL destination: the
  //                       egress interface and with it the destination zone.
  //   ③ NAT policy        matched on the original addresses and those zones. A destination NAT is
  //                       routed again on the translated address, which is where it really goes.
  //   ④ Security policy   looked up with the original IPs and the post-NAT zone: hence after NAT.
  //   ⑤ Egress            the translation is written into the packet, or the packet into a tunnel.
  // A session is drawn once, the way it is opened: from whoever starts it to whoever answers. Replies
  // ride the same session back through the fastpath, so a line both ways would only say it twice.
  // Who starts them: Mobile Users and Internal Users going out, sites over a VPN tunnel coming in,
  // and people on the Internet reaching a published server through destination NAT.
  const STAGES = [
    { key: 'in',  name: 'Ingress',           sub: 'source zone · interface' },
    { key: 'rt',  name: 'Forwarding lookup', sub: 'route · PBF' },
    { key: 'nt',  name: 'NAT policy',        sub: 'SNAT · DNAT re-route' },
    { key: 'pl',  name: 'Security policy',   sub: 'zone → zone' },
    { key: 'out', name: 'Egress',            sub: 'destination zone · interface' },
  ];
  const PIPE_COLS = STAGES.map(s => s.key);
  const PIPE_NODES = 12;  // a column past this is a count
  const NF_ICONS = {
    policy: '<path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.3-7.5 9.5-4.4-1.2-7.5-4.9-7.5-9.5V6z"/><path d="m8.8 12 2.2 2.2 4.2-4.4"/>',
    nat:    '<path d="M4 8h13"/><path d="m14 4.5 3.5 3.5-3.5 3.5"/><path d="M20 16H7"/><path d="m10 12.5-3.5 3.5 3.5 3.5"/>',
    dnat:   '<path d="M4 12h12"/><path d="m12 7 5 5-5 5"/><path d="M20 5v14"/>',
    none:   '<path d="M5 12h14"/>',
    route:  '<circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="6" r="2.2"/><path d="M8 18h4a4 4 0 0 0 4-4v-6"/>',
    lock:   '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  };
  // Who opens the session, and the colour it keeps all the way through.
  const SOURCES = {
    gp:   { kind: 'mu',     tone: 'gw', label: 'Mobile users',  start: () => 'nf-app' },
    lan:  { kind: 'egress', tone: 'ok', label: 'Internal users' },
    site: { kind: 'rn',     tone: 'rn', label: 'Remote sites',  start: () => 'nf-rs-0' },
    net:  { kind: 'sc',     tone: 'sc', label: 'Inbound',       start: () => 'nf-wan-0' },
  };

  // 192.168.1.138 inside 192.168.1.0/24?
  const ipNum = (ip) => {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(bare(ip) || '');
    return m ? ((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + +m[4] : null;
  };
  const inCidr = (ip, cidr) => {
    const [net, bits] = String(cidr || '').split('/');
    const a = ipNum(ip), b = ipNum(net), n = bits === undefined ? 32 : +bits;
    if (a === null || b === null || !(n >= 0 && n <= 32)) return false;
    const mask = n ? (~0 << (32 - n)) >>> 0 : 0;
    return ((a & mask) >>> 0) === ((b & mask) >>> 0);
  };
  // The port an address is behind: the subnet of a port, or else the longest route that covers it.
  function portFor(d, ip) {
    let best = null, bits = -1;
    const take = (name, cidr) => {
      const n = +(String(cidr).split('/')[1] || 32);
      if (inCidr(ip, cidr) && n > bits) { best = name; bits = n; }
    };
    ((d.interfaces || {}).list || []).forEach(i => addressesOf(i).forEach(a => take(i.name, a)));
    Object.entries((d.routing || {}).networks || {}).forEach(([name, n]) => (n.list || []).forEach(c => take(name, c)));
    return best;
  }

  // Every way through the box, one per where it comes in and where it leads, and the nodes they pass.
  // A node is shared by every flow that passes it: `tags` is all of theirs, so pointing at one lights
  // every flow it is on.
  function pipeOf(d, lanes) {
    const cols = Object.fromEntries(PIPE_COLS.map(k => [k, new Map()]));
    const flows = [];
    const seen = new Map();
    const natOn = !!(d.nat || {}).collected;
    const dead = unreachable(d) || isStandby(d);
    const zoneOf = (name) => (name && ifaceOf(d, name).zone) || '';
    const node = (col, key, make) => {
      if (!cols[col].has(key)) cols[col].set(key, Object.assign({ id: `nf-${col}-${cols[col].size}`, tags: new Set(), flows: [] }, make()));
      return cols[col].get(key);
    };
    // The two rails: a port, or a tunnel, in the zone it puts traffic in.
    // A tunnel interface is a tunnel whether or not an IKE gateway names it (a route-based link to a
    // cloud or a BGP peer often has none): the far end is a remote network, never the LAN.
    const isTunnel = (name) => /^tunnel(\.|$)/.test(name || '');
    const portNode = (col, name, extra) => isTunnel(name)
      ? oneTunnel(col, name, (linksOf(d.oid).find(l => l.tunnel_interface === name) || {}).interface || '')
      : node(col, 'p|' + name, () => Object.assign({ kind: 'port', name, zone: zoneOf(name) }, extra));
    const tunnelNode = (col, list) => list.length > 2
      ? node(col, 'ts|' + list.map(i => i.tunnel).sort().join(','), () => {
          const zones = [...new Set(list.map(i => zoneOf(i.tunnel)).filter(Boolean))];
          return { kind: 'tunnels', list, zone: zones.length === 1 ? zones[0] : '' };
        })
      : null;
    const oneTunnel = (col, t, port) => node(col, 't|' + t, () => ({ kind: 'tunnel', tunnel: t, port, zone: zoneOf(t) }));
    const natNode = (n) => {
      if (!natOn) return node('nt', 'na', () => ({ kind: 'na' }));
      const x = !n || n.kind === 'none' ? node('nt', 'none', () => ({ kind: 'none', rules: new Set() }))
        : node('nt', 'snat|' + (n.addresses || []).join(','), () => ({ kind: 'snat', addresses: n.addresses || [], rules: new Set(), some: false }));
      if (n && n.rule) x.rules.add(n.rule);
      if (x.kind === 'snat' && n.some) x.some = true;
      return x;
    };
    const flow = (src, lane, ins, leg) => {
      // An interface in no zone passes nothing in PAN-OS: there is no policy for it to match. Such a
      // way is not drawn; fwIssues says which interfaces they are.
      if (!ins.zone || !leg.out.zone) return;
      const pl = node('pl', (ins.zone || '?') + '>' + (leg.out.zone || '?'), () => ({ from: ins.zone, to: leg.out.zone }));
      const steps = [ins, leg.rt, leg.nt, pl, leg.out];
      const key = src + '|' + steps.map(s => s.id).join('>') + '>' + leg.dest;
      const down = (lane && lane.down) || ins.down || leg.out.down;
      const kind = dead ? 'pending' : down ? 'down' : leg.state === 'standby' ? 'pending' : SOURCES[src].kind;
      if (seen.has(key)) {   // the same way twice, as forty inbound rules to one server port are
        const f = seen.get(key);
        if (f.kind !== SOURCES[src].kind && kind === SOURCES[src].kind) f.kind = kind;
        return;
      }
      const f = { id: 'nf-f' + flows.length, src, lane, kind, state: leg.state, dest: leg.dest, steps };
      f.tags = ['src-' + src, lane ? lane.id : 'src-' + src, f.dest].concat(steps.map(s => s.id));
      steps.forEach((s) => { s.flows.push(f); f.tags.forEach(t => s.tags.add(t)); });
      seen.set(key, f);
      flows.push(f);
    };
    const markDown = (n) => {
      if (n.kind === 'port' || n.kind === 'tunnel') n.down = portDown(ifaceOf(d, n.kind === 'port' ? n.name : n.tunnel));
      return n;
    };

    // What a lane sends out: the Internet by its routes and rules, and for GlobalProtect what it reaches
    // inside (its tracks).
    const gone = unusedSet(d);
    const lanePaths = (lane) => lane.paths.filter(p => !gone.has(p.tunnel)).map((p) => {
      const rt = p.by === 'pbf' ? node('rt', 'pbf|' + p.rule, () => ({ kind: 'pbf', rule: p.rule, some: p.state === 'some', to: p.tunnel || p.to }))
        : node('rt', 'rt|' + lane.router, () => ({ kind: 'route', router: lane.router, hops: new Set(), by: new Set(), online: [] }));
      if (rt.kind === 'route') {
        if (p.nexthop || p.tunnel) rt.hops.add(p.nexthop || p.tunnel);
        rt.by.add(p.by);
        (lane.online || []).forEach(x => rt.online.indexOf(x) < 0 && rt.online.push(x));
      }
      const out = markDown(p.tunnel ? oneTunnel('out', p.tunnel, p.to) : portNode('out', p.to));
      return { rt, out, nt: natNode(p.nat), dest: p.tunnel ? 'nf-sites' : 'nf-net', state: p.state };
    });
    const trackLegs = (lane) => (lane.tracks || []).map(t => Object.assign({}, t, { list: t.list.filter(i => !gone.has(i.tunnel)) }))
      .filter(t => t.list.length).reduce((all, t) => {
      const rt = node('rt', 'trk|' + lane.id + '|' + t.key, () => ({ kind: 'track', router: lane.router, track: t }));
      const many = t.to === 'nf-sites' && tunnelNode('out', t.list);
      if (many) return all.concat({ rt, out: many, nt: natNode(t.list[0].nat), dest: t.to, state: 'active' });
      return all.concat(t.list.map(i => ({ rt, out: markDown(i.tunnel ? oneTunnel('out', i.tunnel, i.to) : portNode('out', i.to)),
                                           nt: natNode(i.nat), dest: t.to, state: 'active' })));
    }, []);

    // The site-to-site tunnels, and what is routed behind them.
    const vpn = linksOf(d.oid).filter(l => l.tunnel_interface && !gone.has(l.tunnel_interface)).map(l => ({ tunnel: l.tunnel_interface, to: l.interface, link: l }));
    const routedVpn = vpn.filter(v => behind(d, v.tunnel).total > 0);

    // ── Mobile users: in by the gateway's port, decrypted into its tunnel.
    lanes.gateways.forEach((lane) => {
      const p = lane.ports[0];
      const ins = node('in', 'gp|' + lane.name, () => ({ kind: 'gp', lane, port: p, zone: zoneOf(lane.tunnel) || zoneOf(p.name), down: lane.down }));
      ins.tags.add('src-gp').add(lane.id).add(ins.id);
      lanePaths(lane).concat(trackLegs(lane)).forEach(leg => flow('gp', lane, ins, leg));
    });

    // ── Internal users: in by an inside port; out to the Internet, and to the sites behind a tunnel.
    lanes.lans.forEach((lane) => {
      const toSites = routedVpn.length ? (() => {
        const rt = node('rt', 'vpn|' + lane.router, () => ({ kind: 'sites', router: lane.router, list: routedVpn }));
        const many = tunnelNode('out', routedVpn);
        return many ? [{ rt, out: many, nt: natNode(null), dest: 'nf-sites', state: 'active' }]
          : routedVpn.map(v => ({ rt, out: markDown(oneTunnel('out', v.tunnel, v.to)), nt: natNode(null), dest: 'nf-sites', state: 'active' }));
      })() : [];
      lane.ports.forEach((p) => {
        const ins = markDown(portNode('in', p.name, { lane }));
        const src = isTunnel(p.name) ? 'site' : 'lan';
        ins.tags.add('src-' + src).add(lane.id).add(ins.id);
        // One site to another through this box is the sites' routing, which is not collected.
        lanePaths(lane).concat(src === 'lan' ? toSites : []).forEach(leg => flow(src, lane, ins, leg));
      });
    });

    // ── Remote sites: in through a tunnel, to the networks inside; and out to the Internet where the
    // firewall is their way out. Whether a site sends its Internet traffic here is decided at the site,
    // which is not collected; what IS here is a source NAT rule written from the tunnels' zone to an
    // Internet one, and nobody writes that for traffic that never comes. So that rule is the evidence,
    // and only a rule that names the zone: one from "any" says nothing about the sites.
    if (vpn.length) {
      const ins = tunnelNode('in', vpn) || null;
      const insList = ins ? [ins] : vpn.map(v => markDown(oneTunnel('in', v.tunnel, v.to)));
      const insides = [...new Set(lanes.lans.reduce((a, l) => a.concat(l.ports.map(p => p.name)), []))].filter(n => !isTunnel(n));
      const wans = ((d.interfaces || {}).list || []).filter(i => OUTSIDE_ROLES.indexOf(i.role) >= 0 && i.zone && i.ip && !/^(tunnel|loopback)/.test(i.name));
      const snats = ((d.nat || {}).list || []).filter(r => !r.disabled && r.snat && !r.dnat);
      // The same test the LAN and GlobalProtect ways out are put to (natFor in topologyd): a rule
      // from the tunnels' zone or from any, to this port's zone or any, for any destination, and for
      // a source the sites can be: any, or an address the routes through these tunnels cover.
      const anyOr = (list, v) => !(list || []).length || list.indexOf('any') >= 0 || list.indexOf(v) >= 0;
      const siteNets = vpn.reduce((a, v) => a.concat((((d.routing || {}).networks || {})[v.tunnel] || {}).list || []), []);
      const overlaps = (x, y) => inCidr(String(x).split('/')[0], y) || inCidr(String(y).split('/')[0], x);
      const fromSites = (src) => anyOr(src, 'any') || src.some(a => siteNets.some(n => overlaps(a, n)));
      insList.forEach((i) => {
        i.tags.add('src-site').add(i.id);
        insides.forEach((port) => {
          const router = ifaceOf(d, port).router || '';
          const rt = node('rt', 'conn|' + router, () => ({ kind: 'connected', router, ports: new Set() }));
          rt.ports.add(port);
          flow('site', null, i, { rt, out: markDown(portNode('out', port)), nt: natNode(null), dest: 'nf-hosts', state: 'active' });
        });
        const router = ifaceOf(d, i.kind === 'tunnels' ? i.list[0].tunnel : i.tunnel).router || '';
        wans.forEach((w) => {
          const r = snats.find(x => anyOr(x.from, i.zone) && anyOr(x.to, w.zone) && anyOr(x.destination, 'any')
            && (!x.interface || x.interface === 'any' || x.interface === w.name) && fromSites(x.source));
          if (!r) return;
          const rt = node('rt', 'rt|' + router, () => ({ kind: 'route', router, hops: new Set(), by: new Set(), online: [] }));
          rt.by.add('nat');
          const addresses = (r.snat.addresses || []).length ? r.snat.addresses : [bare(w.ip)];
          flow('site', null, i, { rt, out: markDown(portNode('out', w.name)), nt: natNode({ rule: r.name, kind: r.snat.kind || 'interface', addresses }),
                                  dest: 'nf-net', state: 'active' });
        });
      });
    }

    // ── Destination NAT: someone opens a session to a published address. Routed first by the address
    // they asked for, then by the one destination NAT turns it into. Usually from the Internet, but a
    // rule can be written from any zone (the LAN reaching a server at a site by a local address, say),
    // so the zone the rule is FROM says where it comes in and who opened it.
    serverRules(d).forEach((r) => {
      const asked = bare((r.destination || [])[0]);
      const fromZones = (r.from || []).filter(z => z !== 'any');
      const all = ((d.interfaces || {}).list || []).filter(i => i.zone && (i.ip || isTunnel(i.name)) && !/^loopback/.test(i.name));
      const candidates = fromZones.length ? all.filter(i => fromZones.indexOf(i.zone) >= 0) : [];
      const owner = portFor(d, asked);
      const inPort = (candidates.find(i => i.name === owner) || candidates[0] || (!fromZones.length && owner && { name: owner }) || {}).name;
      if (!inPort) return;
      const src = isTunnel(inPort) ? 'site' : OUTSIDE_ROLES.indexOf(ifaceOf(d, inPort).role) >= 0 ? 'net' : 'lan';
      const ins = markDown(portNode('in', inPort));
      ins.tags.add('src-' + src).add(ins.id);
      const outPort = portFor(d, r.dnat.address);
      // Where it leads not known (an address object not collected, or no route covers it): not drawn.
      // The note under the data plane counts them, and the rules view lists them.
      if (!outPort) return;
      const out = markDown(portNode('out', outPort));
      const router = ifaceOf(d, inPort).router || '';
      const rt = node('rt', 'own|' + router, () => ({ kind: 'own', router, zones: new Set() }));
      (r.to || []).forEach(z => rt.zones.add(z));
      const nt = node('nt', 'dnat|' + (outPort || '?'), () => ({ kind: 'dnat', port: outPort, rules: new Set(), targets: new Set() }));
      nt.rules.add(r.name);
      nt.targets.add([r.dnat.address, r.dnat.port].filter(Boolean).join(':'));
      flow(src, null, ins, { rt, out, nt, dest: 'nf-hosts', state: 'active' });
    });

    // Each column in the order of where its flows come from, so the lines run across rather than over
    // one another; a way that only stands by goes after the ones in use. The two rails are then put
    // together by zone, the zones in the order their ports came.
    const pos = new Map();
    PIPE_COLS.forEach((k, ci) => {
      const score = (n) => {
        if (!ci) return 0;
        const at = n.flows.map(f => pos.get(f.steps[ci - 1])).filter(x => x !== undefined);
        return (allStandby(n) ? 1e6 : 0) + (at.length ? at.reduce((x, y) => x + y, 0) / at.length : 1e5);
      };
      let list = [...cols[k]].map((e, i) => [e, score(e[1]), i]).sort((x, y) => x[1] - y[1] || x[2] - y[2]).map(x => x[0]);
      if (k === 'in' || k === 'out') {
        const zones = [...new Set(list.map(([, n]) => n.zone || ''))];
        list = zones.reduce((a, z) => a.concat(list.filter(([, n]) => (n.zone || '') === z)), []);
      }
      cols[k] = new Map(list);
      list.forEach(([, n], i) => pos.set(n, i));
    });
    return { cols, flows };
  }

  const pipeTags = (n) => [...n.tags].join(' ');
  const allStandby = (n) => n.flows.length > 0 && n.flows.every(f => f.state === 'standby');

  function pipeNode(d, col, n) {
    const det = ['fwpath', d.oid];
    const cls = (extra) => `nf-pn ${extra || ''} ${allStandby(n) ? 'is-standby' : ''}`;
    const wrap = (html) => html.replace('<button ', `<button id="${n.id}" data-hl="${n.id}" data-tags="${esc(pipeTags(n))}" `);
    const rail = (side) => 'nf-port is-' + side + (n.down ? ' is-down' : '');
    const tone = (t) => n.down ? 'bad' : t;
    if (n.kind === 'gp') {
      const p = n.port, port = p.port || {}, lane = n.lane;
      const tip = [`GlobalProtect gateway ${lane.name}`, `${p.name} ${p.addresses.join(', ')}`,
                   lane.tunnel && `Decrypted into ${lane.tunnel}${n.zone ? ', zone ' + n.zone : ''}`,
                   lane.published && 'Published as ' + publishedTip(lane.published, bare(p.addresses[0]) || p.name),
                   lane.split && 'Split tunnel', (lane.pools || []).length && 'Client pool ' + lane.pools.join(', '),
                   n.down && 'Link down'].filter(Boolean).join('\n');
      return wrap(stepNode(det, tone('gw'), rail('in'), bare(p.addresses[0]) || p.name,
        [p.name, n.down ? 'down' : lane.tunnel && '→ ' + lane.tunnel].filter(Boolean).join(' · '), tip));
    }
    if (n.kind === 'port') {
      const port = ifaceOf(d, n.name);
      const side = col === 'in' ? 'in' : 'out';
      const fallback = n.side ? (n.side === 'left' ? 'ok' : 'sc') : col === 'in' ? (n.lane ? n.lane.tone : 'sc') : 'ok';
      return wrap(stepNode(det, tone(fallback), rail(side), bare(port.ip) || n.name,
        [bare(port.ip) && n.name, n.down ? 'down' : allStandby(n) ? 'standby' : ''].filter(Boolean).join(' · ') || n.name,
        [n.name, port.ip, n.zone && 'Zone ' + n.zone, known(port.speed) && port.speed + ' Mbps', port.comment, n.down && 'Link down'].filter(Boolean).join('\n')));
    }
    if (n.kind === 'tunnel') {
      const vpn = linksOf(d.oid).find(l => l.tunnel_interface === n.tunnel);
      return wrap(stepNode(['sites', ''], tone('rn'), rail(col === 'in' ? 'in' : 'out'), n.tunnel,
        vpn ? vpn.tunnel || vpn.label : 'IPSec',
        [vpn && `${vpn.tunnel || vpn.label} · ${tunnelWord(vpn)}`, n.port && 'Over ' + n.port,
         col === 'in' ? 'Decrypted out of the tunnel on ingress' : 'Encrypted into the tunnel on egress'].filter(Boolean).join('\n'), NF_ICONS.lock));
    }
    if (n.kind === 'tunnels') {
      return wrap(stepNode(['sites', ''], 'rn', rail(col === 'in' ? 'in' : 'out'), plural(n.list.length, 'tunnel'),
        col === 'in' ? 'IPSec decrypt' : 'IPSec encrypt', n.list.map(i => i.tunnel).join('\n'), NF_ICONS.lock));
    }
    if (n.kind === 'unrouted') {
      return wrap(stepNode(det, 'other', rail('out'), 'Not routed', 'translated address', 'No route or interface covers the translated address'));
    }
    if (col === 'rt') {
      const kind = (d.routing || {}).advanced ? 'logical router' : 'virtual router';
      if (n.kind === 'pbf') return wrap(stepNode(det, 'swg', cls('nf-gate'), n.rule, 'PBF' + (n.some ? ' · some traffic' : ''),
        `Policy-based forwarding rule ${n.rule}\n→ ${n.to}\nMatched before the routing table`, NF_ICONS.route));
      if (n.kind === 'track') {
        const t = n.track, total = networksIn(t), one = t.list.length === 1 ? t.list[0] : null;
        const way = one ? one.tunnel || one.to : plural(t.list.length, t.to === 'nf-sites' ? 'tunnel' : 'port');
        const tip = [`${n.router || 'Router'} · what GlobalProtect users reach inside`].concat(t.list.slice(0, 4).map(i =>
          [i.tunnel || i.to].concat(i.networks.slice(0, 10), i.total > 10 ? `+${i.total - 10} more` : []).join('\n'))).join('\n\n');
        return wrap(stepNode(det, 'lb', cls('nf-gate'), total === 1 && one ? one.networks[0] : plural(total, 'network'), [n.router, way].filter(Boolean).join(' → '), tip, NF_ICONS.route));
      }
      if (n.kind === 'sites') {
        const total = n.list.reduce((a, v) => a + behind(d, v.tunnel).total, 0);
        return wrap(stepNode(det, 'lb', cls('nf-gate'), plural(total, 'remote network'), `${n.router || 'Router'} → ${plural(n.list.length, 'tunnel')}`,
          [`${n.router || 'Router'} · routes to the sites`].concat(n.list.slice(0, 6).map(v => `${v.tunnel}: ${behind(d, v.tunnel).list.slice(0, 6).join(', ')}`)).join('\n'), NF_ICONS.route));
      }
      if (n.kind === 'connected') {
        return wrap(stepNode(det, 'lb', cls('nf-gate'), n.router || 'Router', 'inside networks',
          `${n.router || 'Router'} · ${kind}\nTo the networks on ${[...n.ports].join(', ')}`, NF_ICONS.route));
      }
      if (n.kind === 'own') {
        const zones = [...n.zones];
        return wrap(stepNode(det, 'lb', cls('nf-gate'), n.router || 'Router', 'public address' + (zones.length ? ' · ' + zones.join(', ') : ''),
          `${n.router || 'Router'} · ${kind}\nThe address asked for is the firewall's own, so the first lookup keeps it in ${zones.join(', ') || 'the outside zone'}.\nDestination NAT then routes it again by the translated address.`, NF_ICONS.route));
      }
      const hops = [...n.hops];
      const sub = n.online.length ? plural(n.online.length, 'public network') : n.by.has('nat') && n.by.size === 1 ? 'from the NAT rule'
        : hops.length === 1 ? '0/0 → ' + hops[0] : hops.length ? `${hops.length} next hops` : routed(d) ? 'no default route' : kind;
      const tip = [`${n.router || 'Router'} · ${kind}`].concat(n.online.length ? 'Only to ' + n.online.join(', ') : [], hops.map(h => '0.0.0.0/0 → ' + h));
      return wrap(stepNode(det, 'lb', cls('nf-gate'), n.router || 'Router', sub, tip.join('\n'), NF_ICONS.route));
    }
    if (col === 'nt') {
      if (n.kind === 'na') return wrap(stepNode(det, 'other', cls('nf-gate is-nat is-none'), 'NAT', 'not collected', 'Add the NAT rules endpoint in API Connector', NF_ICONS.nat));
      const rules = [...n.rules];
      if (n.kind === 'none') return wrap(stepNode(det, 'other', cls('nf-gate is-nat is-none'), 'No NAT', rules.length === 1 ? rules[0] : 'addresses kept',
        rules.length ? 'No translation\n' + rules.map(r => 'Rule ' + r).join('\n') : 'No NAT rule matches: source and destination are kept', NF_ICONS.none));
      if (n.kind === 'dnat') {
        const to = [...n.targets];
        return wrap(stepNode(det, 'sc', cls('nf-gate is-nat'), to.length === 1 ? '→ ' + to[0] : `→ ${plural(to.length, 'server')}`,
          'DNAT · ' + (rules.length === 1 ? rules[0] : plural(rules.length, 'rule')),
          ['Destination NAT — matched on the public address, routed again by the translated one' + (n.port ? ', out ' + n.port : '')]
            .concat(to.slice(0, 20), to.length > 20 ? `+${to.length - 20} more` : []).join('\n'), NF_ICONS.dnat));
      }
      const a = n.addresses;
      return wrap(stepNode(det, 'sc', cls('nf-gate is-nat'), a.length === 1 ? a[0] : a.length ? `${a.length} addresses` : 'Source NAT',
        'SNAT · ' + (rules.length === 1 ? rules[0] : plural(rules.length, 'rule')),
        ['Source NAT — written into the packet on egress'].concat(a, rules.map(r => 'Rule ' + r + (n.some ? ' (part of the traffic)' : ''))).join('\n'), NF_ICONS.nat));
    }
    // Security policy: a zone pair.
    return wrap(stepNode(det, 'portal', cls('nf-gate is-policy'), `${n.from || '?'} → ${n.to || '?'}`, 'Security policy',
      ['Security policy lookup', `From zone ${n.from || 'not known'}`, `To zone ${n.to || 'not known'} (after NAT)`,
       'Matched on the original addresses. App-ID and content inspection run under the rule it allows.'].join('\n'), NF_ICONS.policy));
  }

  // ── The zone view ───────────────────────────────────────────────────────────
  // The pipeline above is what is worked out; what is drawn is the firewall the way its policy is
  // written: zones. Each zone is drawn once, with the interfaces in it: the zones of the people and
  // sites the firewall serves on the left (LAN, mobile users, remote networks), the Internet's on
  // the right. Between them, one gate per
  // zone pair that sessions cross: the security policy for that pair, the route that took them there
  // and what NAT does to them. A session is a line from the zone that opens it, through its gate, to
  // the zone that answers; the packets on it move the way it is opened, so an inbound session runs
  // right to left and nothing has to be drawn twice.
  // Only what faces the Internet is on the right. Everyone who opens sessions through the box stands
  // on the left, by kind: the LAN, mobile users in their tunnel zone, remote networks in theirs.
  const OUTSIDE_ROLES = ['wan', 'edge'];
  const DIR_KEYS = ['dir-out', 'dir-in', 'dir-ew', 'dir-ew'];
  const DIR_CHIPS = [['dir-out', 'Outbound'], ['dir-in', 'Inbound'], ['dir-ew', 'East-West']];
  // The one key the drawing is lit by: what is pointed at, else the two filters together.
  const nfKey = () => state.nfDir && state.nfSrc ? state.nfDir + '|' + state.nfSrc : state.nfDir || state.nfSrc || '';
  function zoneView(d, pipe) {
    const ifaces = new Map(), zones = new Map(), gates = new Map();
    // A zone with many tunnels is one interface on the drawing: the sites behind them are one entity.
    const tunnelsIn = new Map();
    [...pipe.cols.in.values(), ...pipe.cols.out.values()].forEach((n) => {
      (n.kind === 'tunnel' ? [n.tunnel] : n.kind === 'tunnels' ? n.list.map(i => i.tunnel) : []).forEach((t) => {
        const z = n.zone || '';
        tunnelsIn.set(z, (tunnelsIn.get(z) || new Set()).add(t));
      });
    });
    const keyOf = (n) => (n.kind === 'tunnel' || n.kind === 'tunnels') && (tunnelsIn.get(n.zone || '') || new Set()).size > 2
      ? 'vpn|' + (n.zone || '') : n.kind === 'port' ? 'p|' + n.name : n.kind === 'tunnel' ? 't|' + n.tunnel : n.kind === 'gp' ? 'gp|' + n.lane.name
      : n.kind === 'tunnels' ? 'ts|' + n.list.map(i => i.tunnel).join(',') : n.kind;
    const ifaceOfNode = (n) => {
      const key = keyOf(n);
      if (!ifaces.has(key)) {
        const base = key.startsWith('vpn|')
          ? { kind: 'tunnels', zone: n.zone, list: [...tunnelsIn.get(n.zone || '')].map(t => ({ tunnel: t })) }
          : Object.assign({}, n);
        const port = base.kind === 'port' ? ifaceOf(d, base.name) : {};
        const side = base.kind === 'port' && OUTSIDE_ROLES.indexOf(port.role) >= 0 ? 'right' : 'left';
        const entity = base.kind === 'gp' ? 'nf-app' : base.kind === 'tunnel' || base.kind === 'tunnels' ? 'nf-sites'
          : side === 'right' ? 'nf-net' : 'nf-zr-' + (base.zone || '');
        ifaces.set(key, Object.assign(base, { id: 'nf-if-' + ifaces.size, side, entity, tags: new Set([entity]), flows: [] }));
      }
      return ifaces.get(key);
    };
    pipe.flows.forEach((f) => {
      const a = ifaceOfNode(f.steps[0]), b = ifaceOfNode(f.steps[4]);
      const pl = f.steps[3];
      const gk = (a.zone || '?') + '>' + (b.zone || '?');
      if (!gates.has(gk)) gates.set(gk, { id: 'nf-g-' + gates.size, from: a.zone, to: b.zone, rts: new Set(), nts: new Set(), tags: new Set(), flows: [], sides: new Set() });
      const g = gates.get(gk);
      g.rts.add(f.steps[1]);
      g.nts.add(f.steps[2]);
      g.sides.add(a.side + '>' + b.side);
      const zf = { f, a, b, g, state: f.state };
      const tags = f.tags.concat(a.id, b.id, g.id, a.entity, b.entity, 'zone-' + (a.zone || ''), 'zone-' + (b.zone || ''));
      [a, b, g].forEach((x) => { x.flows.push(zf); tags.forEach(t => x.tags.add(t)); });
      zf.tags = tags;
    });
    // A gateway that hands its users nothing further is still where they come in.
    pipe.cols.in.forEach(n => n.kind === 'gp' && !n.flows.length && ifaceOfNode(n).tags.add('src-gp'));
    ifaces.forEach((i) => {
      const z = (i.side === 'left' ? 'L|' : 'R|') + (i.zone || '');
      if (!zones.has(z)) zones.set(z, { name: i.zone || '', side: i.side, list: [] });
      zones.get(z).list.push(i);
    });
    // The left in the order of its cards: mobile users, remote networks, the LAN.
    const rank = (z) => Math.min(...z.list.map(i => i.kind === 'gp' ? 0 : i.kind === 'tunnel' || i.kind === 'tunnels' ? 1 : 2));
    const left = [...zones.values()].filter(z => z.side === 'left').sort((x, y) => rank(x) - rank(y));
    const right = [...zones.values()].filter(z => z.side === 'right');
    // Gates by which way they are crossed, and within that by the height of the interfaces their lines
    // join (each rail measured 0 to 1, so a short rail weighs as much as a long one). The Internet
    // rail is then put in the order of the gates it serves and the gates sorted again: two passes of
    // the usual barycentre, which is what keeps the lines from crossing more than they must.
    const dirOf = (g) => g.sides.has('left>right') ? 0 : g.sides.has('right>left') ? 1 : g.sides.has('left>left') ? 2 : 3;
    const gl = [...gates.values()];
    gl.forEach((g) => { g.dir = dirOf(g); });
    const pos = new Map();
    const measure = () => [left, right].forEach((rail) => {
      const all = rail.reduce((a, z) => a.concat(z.list), []);
      all.forEach((i, k) => pos.set(i, (k + 0.5) / all.length));
    });
    const order = () => {
      gl.forEach((g) => {
        const at = g.flows.map(x => (pos.get(x.a) + pos.get(x.b)) / 2);
        g.score = g.dir * 10 + at.reduce((t, v) => t + v, 0) / Math.max(1, at.length);
      });
      gl.sort((x, y) => x.score - y.score);
    };
    measure();
    order();
    const gpos = new Map(gl.map((g, k) => [g, k]));
    const mean = (list) => list.reduce((t, v) => t + v, 0) / Math.max(1, list.length);
    const at = (i) => mean(i.flows.map(x => gpos.get(x.g)));
    right.forEach(z => z.list.sort((x, y) => at(x) - at(y)));
    right.sort((x, y) => mean(x.list.map(at)) - mean(y.list.map(at)));
    measure();
    order();
    // Which way each session goes, as a tag on everything it passes, alone and with who opens it, so
    // the two filters can be put together: "inbound" and "mobile users" is one tag, not two that
    // happen to meet on a node shared with other sessions.
    gl.forEach((g) => {
      const k = DIR_KEYS[g.dir];
      g.flows.forEach(zf => [k, k + '|src-' + zf.f.src].forEach((t) => {
        zf.tags.push(t);
        [zf.a, zf.b, g].forEach(x => x.tags.add(t));
      }));
    });
    return { left, right, gates: gl, ifaces };
  }

  // A gate is the zone pair a session is checked at, and nothing more on the drawing. Which rules
  // that means (security, NAT, forwarding) is a question for the rules view it opens.
  function gateHtml(d, g) {
    const standby = g.flows.every(x => x.f.state === 'standby');
    return `<button class="topo-node nf-gw ${standby ? 'is-standby' : ''}" type="button" id="${g.id}" data-hl="${g.id}" data-tags="${esc([...g.tags].join(' '))}"
        data-rules="${g.id}" style="--topo-tone:var(--tc-portal)">
        <svg class="nf-ic" viewBox="0 0 24 24" aria-hidden="true">${NF_ICONS.policy}</svg>
        <span class="nf-gw-z">${g.dir === 1   // from the Internet reads the way it is drawn: the inside zone on the left
          ? `<b>${esc(g.to || 'unknown')}</b><i>←</i><b>${esc(g.from || '?')}</b>` : `<b>${esc(g.from || '?')}</b><i>→</i><b>${esc(g.to || 'unknown')}</b>`}</span>
      </button>`;
  }

  // ── The rules view ───────────────────────────────────────────────────────────
  // What a gate stands for, from the firewall's own rulebases: every security, NAT and forwarding
  // rule in its order, the ones this zone pair meets lit and the rest faded, so the operator reads a
  // gate against the policy it is made of rather than against a summary of it.
  //
  //   security   from the zone the session comes in by, to the zone it leaves by AFTER destination
  //              NAT (pre-NAT addresses, post-NAT zone: how PAN-OS matches it)
  //   NAT        to the zone BEFORE translation, which for a destination rule is the zone the public
  //              address is on; the rules the drawn sessions actually took are marked as applied
  //   forwarding from the zone or one of its interfaces, out by an interface of the other zone
  const anyOf = (list, v) => !(list || []).length || list.indexOf('any') >= 0 || list.indexOf(v) >= 0;
  const RULE_TABS = [['security', 'Security'], ['nat', 'NAT'], ['pbf', 'Policy-based forwarding']];
  let rulesAt = null;   // {oid, gid, tab} while the view is open

  function gateRules(d, g) {
    const A = g.from || '', B = g.to || '';
    const zoneOfIf = (n) => ifaceOf(d, n).zone || '';
    const used = { nat: new Set(), pbf: new Set() };
    g.nts.forEach(n => (n.rules ? [...n.rules] : []).forEach(r => used.nat.add(r)));
    g.rts.forEach(n => n.kind === 'pbf' && n.rule && used.pbf.add(n.rule));
    const dnat = [...g.nts].some(n => n.kind === 'dnat');
    const live = (r) => !r.disabled;

    const sec = (d.security || {}).list || [];
    const security = sec.map(r => ({ r, hit: live(r) && anyOf(r.from, A) && (B ? anyOf(r.to, B) : true) }));
    // The two PAN-OS keeps outside the rulebase, last, as they are evaluated.
    if ((d.security || {}).collected) {
      security.push({ r: { name: 'intrazone-default', from: ['any'], to: ['any'], action: 'allow', builtin: true }, hit: A === B });
      security.push({ r: { name: 'interzone-default', from: ['any'], to: ['any'], action: 'deny', builtin: true }, hit: A !== B });
    }
    const nat = ((d.nat || {}).list || []).map((r) => {
      const applied = used.nat.has(r.name);
      const zone = dnat ? (r.dnat ? anyOf(r.from, A) && anyOf(r.to, A) : false) : !r.dnat && anyOf(r.from, A) && anyOf(r.to, B);
      return { r, applied, hit: applied || (live(r) && zone) };
    });
    const pbf = ((d.pbf || {}).list || []).map((r) => {
      const applied = used.pbf.has(r.name);
      const from = !(r.from || []).length || r.from.some(f => f === A || f === 'any' || zoneOfIf(f) === A);
      return { r, applied, hit: applied || (live(r) && from && zoneOfIf(r.interface) === B) };
    });
    return { security, nat, pbf };
  }

  function rulesTable(d, tab, rows) {
    const list = (v, mono) => {
      const xs = (Array.isArray(v) ? v : v ? [v] : []).filter(Boolean);
      if (!xs.length) return '<span class="nfr-any">any</span>';
      const shown = xs.slice(0, 3).map(x => x === 'any' ? '<span class="nfr-any">any</span>' : `<span class="${mono ? 'mono' : ''}">${esc(x)}</span>`).join('<br>');
      return shown + (xs.length > 3 ? `<br><span class="nfr-more">+${xs.length - 3} more</span>` : '');
    };
    const name = (x) => `<b>${esc(x.r.name || '—')}</b>${x.r.builtin ? '<span class="nfr-tag">default</span>' : ''}${
      x.applied ? '<span class="nfr-tag is-applied">applied</span>' : ''}${x.r.disabled ? '<span class="nfr-tag is-off">disabled</span>' : ''}`;
    const row = (x, i, cells) => `<tr class="${x.hit ? 'is-hit' : 'is-dim'} ${x.applied ? 'is-applied' : ''}">
        <td class="nfr-n">${x.r.builtin ? '' : i + 1}</td><td>${name(x)}</td>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
    const head = (cols) => `<thead><tr><th class="nfr-n">#</th><th>Name</th>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead>`;
    if (tab === 'security') {
      return `<table class="nfr-t">${head(['From', 'To', 'Source', 'Destination', 'Application', 'Service', 'Action'])}<tbody>${rows.map((x, i) => row(x, i, [
        list(x.r.from), list(x.r.to), list(x.r.source, true), list(x.r.destination, true), list(x.r.application), list(x.r.service),
        `<span class="nfr-act is-${/allow/.test(x.r.action || '') ? 'allow' : 'deny'}">${esc(x.r.action || '—')}</span>`])).join('')}</tbody></table>`;
    }
    if (tab === 'nat') {
      const tr = (r) => [r.snat && `<span class="nfr-x">SNAT</span> <span class="mono">${esc((r.snat.addresses || []).join(', ') || r.snat.kind)}</span>`,
        r.dnat && `<span class="nfr-x">DNAT</span> <span class="mono">${esc([r.dnat.address, r.dnat.port].filter(Boolean).join(':'))}</span>`]
        .filter(Boolean).join('<br>') || '<span class="nfr-any">none</span>';
      return `<table class="nfr-t">${head(['From', 'To', 'Source', 'Destination', 'Service', 'Translation'])}<tbody>${rows.map((x, i) => row(x, i, [
        list(x.r.from), list(x.r.to), list(x.r.source, true), list(x.r.destination, true), list(x.r.service), tr(x.r)])).join('')}</tbody></table>`;
    }
    return `<table class="nfr-t">${head(['From', 'Source', 'Destination', 'Egress', 'Next hop'])}<tbody>${rows.map((x, i) => row(x, i, [
      list(x.r.from), list(x.r.source, true), list(x.r.destination, true), `<span class="mono">${esc(x.r.interface || '—')}</span>`,
      `<span class="mono">${esc(x.r.nexthop || '—')}</span>`])).join('')}</tbody></table>`;
  }

  function rulesBody(d, g, tab, sets) {
    const block = d[tab === 'pbf' ? 'pbf' : tab] || {};
    const add = '<a href="settings?tab=api-connector">API Connector</a>';
    const path = { security: '/Policies/SecurityRules', nat: '/Policies/NatRules', pbf: '/Policies/PolicyBasedForwardingRules' }[tab];
    if (!block.collected) {
      return `<div class="nfr-empty">${RULE_TABS.find(t => t[0] === tab)[1]} rules are not collected for this firewall.
        Add <span class="mono">${path}</span> (or its xpath on the XML API) in ${add}.</div>`;
    }
    const rows = sets[tab];
    if (!rows.length) return '<div class="nfr-empty">No rules in this rulebase.</div>';
    const cut = (block.total || 0) > ((block.list || []).length) ? `<div class="nfr-cut">Showing the first ${num(block.list.length)} of ${num(block.total)} rules.</div>` : '';
    return rulesTable(d, tab, rows) + cut;
  }

  function openRules(gid, tab) {
    const d = focused();
    if (!d) return;
    const view = zoneView(d, pipeOf(d, lanesOf(d, portsOf(d))));
    const g = view.gates.find(x => x.id === gid);
    if (!g) return;
    const sets = gateRules(d, g);
    const first = tab || RULE_TABS.map(t => t[0]).find(k => (d[k] || {}).collected) || 'security';
    rulesAt = { oid: d.oid, gid, tab: first };
    const count = (k) => {
      const all = sets[k].filter(x => !x.r.builtin).length, hit = sets[k].filter(x => x.hit && !x.r.builtin).length;
      return (d[k] || {}).collected ? `<em>${hit}/${all}</em>` : '<em class="is-none">—</em>';
    };
    const label = g.dir === 1 ? `${esc(g.to || 'unknown')} <i>←</i> ${esc(g.from || '?')}` : `${esc(g.from || '?')} <i>→</i> ${esc(g.to || 'unknown')}`;
    let el = document.getElementById('nfRules');
    if (!el) {
      el = document.createElement('div');
      el.id = 'nfRules';
      el.className = 'modal-overlay nfr-overlay';
      document.body.appendChild(el);
      // Outside the canvas, so the canvas's own keys never see it: it closes itself.
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && rulesAt) { e.stopPropagation(); closeRules(); }
      }, true);
      el.addEventListener('click', (e) => {
        if (e.target === el || e.target.closest('.nfr-close')) { closeRules(); return; }
        const t = e.target.closest('[data-nfr-tab]');
        if (t && rulesAt) openRules(rulesAt.gid, t.dataset.nfrTab);
      });
    }
    el.innerHTML = `<div class="modal nfr" role="dialog" aria-modal="true" aria-label="Rules for this zone pair">
        <div class="modal-header">
          <div class="nfr-h">
            <svg class="nfr-ic" viewBox="0 0 24 24" aria-hidden="true">${NF_ICONS.policy}</svg>
            <span class="nfr-zones">${label}</span>
            <span class="nfr-fw">${esc(fwName(d))}</span>
          </div>
          <button class="modal-close nfr-close" type="button" aria-label="Close">✕</button>
        </div>
        <div class="nfr-tabs" role="tablist">${RULE_TABS.map(([k, l]) => `<button type="button" role="tab" class="nfr-tab ${k === first ? 'on' : ''}"
            aria-selected="${k === first}" data-nfr-tab="${k}">${l} ${count(k)}</button>`).join('')}</div>
        <div class="modal-body nfr-body">${rulesBody(d, g, first, sets)}</div>
      </div>`;
    requestAnimationFrame(() => {
      el.classList.add('visible');
      const hit = el.querySelector('.nfr-t tr.is-applied, .nfr-t tr.is-hit');
      if (hit && !tab) hit.scrollIntoView({ block: 'center' });
    });
  }

  function closeRules() {
    rulesAt = null;
    const el = document.getElementById('nfRules');
    if (el) el.classList.remove('visible');
  }

  // An interface on a rail: what it is called, and nothing else at a glance. A tunnel says the port
  // it rides on, tunnel.1 (ethernet1/2); a port is its name. Addresses, zone and speed are in the
  // tooltip, and the port's state is the dot.
  const IF_ICONS = {
    port:   '<rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="M8 18v-3.2h8V18"/><path d="M8.5 6v2.6M11 6v2.6M13.5 6v2.6M16 6v2.6"/>',
    tunnel: '<path d="M3 17V11a9 9 0 0 1 18 0v6"/><path d="M7 17v-5a5 5 0 0 1 10 0v5"/><path d="M2 17h20"/>',
  };
  const shortIf = (name) => String(name || '').replace(/^ethernet/, 'eth');
  const mbps = (v) => !known(v) || !+v ? '' : +v >= 1000 ? (+v / 1000) + ' Gbps' : v + ' Mbps';
  function railNode(d, n) {
    const outer = (t) => (linksOf(d.oid).find(l => l.tunnel_interface === t) || {}).interface || '';
    let name, via = '', info = '', icon = 'tunnel', tone, tip, det = ['fwpath', d.oid];
    if (n.kind === 'port') {
      const port = ifaceOf(d, n.name), ips = addressesOf(port);
      name = n.name; icon = 'port'; tone = n.side === 'right' ? 'sc' : 'ok';
      info = [ips[0], ips.length > 1 && '+' + (ips.length - 1), n.down ? 'link down' : mbps(port.speed)].filter(Boolean).join(' · ');
      tip = [n.name, ...ips, n.zone && 'Zone ' + n.zone, mbps(port.speed), port.comment, n.down && 'Link down'];
    } else if (n.kind === 'gp') {
      const lane = n.lane, p = n.port, users = gpUsers(d);
      name = lane.tunnel || p.name; via = lane.tunnel ? p.name : ''; tone = 'gw';
      info = ['GP ' + lane.name, users !== null && plural(users, 'user')].filter(Boolean).join(' · ');
      tip = [`GlobalProtect gateway ${lane.name}`, `${p.name} ${p.addresses.join(', ')}`, lane.tunnel && 'Users are in ' + lane.tunnel,
             lane.published && 'Published as ' + publishedTip(lane.published, bare(p.addresses[0]) || p.name),
             lane.split && 'Split tunnel', (lane.pools || []).length && 'Client pool ' + lane.pools.join(', ')];
    } else if (n.kind === 'tunnel') {
      const vpn = linksOf(d.oid).find(l => l.tunnel_interface === n.tunnel);
      name = n.tunnel; via = n.port || outer(n.tunnel); tone = 'rn'; det = ['sites', ''];
      info = vpn ? [vpn.tunnel || vpn.label, tunnelWord(vpn)].filter(Boolean).join(' · ') : 'IPSec';
      tip = [vpn && `${vpn.tunnel || vpn.label} · ${tunnelWord(vpn)}`, vpn && vpn.peer && 'Peer ' + vpn.peer, `${n.tunnel} over ${via || 'a port not known'}`];
    } else if (n.kind === 'tunnels') {
      const over = [...new Set(n.list.map(i => outer(i.tunnel)).filter(Boolean))];
      const links = n.list.map(i => linksOf(d.oid).find(l => l.tunnel_interface === i.tunnel)).filter(Boolean);
      name = plural(n.list.length, 'tunnel'); via = over.length === 1 ? over[0] : ''; tone = 'rn'; det = ['sites', ''];
      info = links.length ? `${links.filter(alive).length}/${links.length} up · IPSec` : 'IPSec';
      tip = n.list.map((i) => {
        const l = links.find(x => x.tunnel_interface === i.tunnel);
        return `${i.tunnel}${outer(i.tunnel) ? ' (' + outer(i.tunnel) + ')' : ''}${l ? ' · ' + (l.tunnel || l.label) + ' · ' + tunnelWord(l) : ''}`;
      });
    } else {
      name = 'not routed'; icon = 'port'; tone = 'other';
    }
    const standby = allStandby(n);
    return `<button class="nf-if is-${n.side} ${n.down ? 'is-down' : ''} ${standby ? 'is-standby' : ''}" type="button" id="${n.id}" data-hl="${n.id}"
        data-tags="${esc([...n.tags].join(' '))}" data-det="${det[0]}" data-detk="${esc(det[1])}" style="--topo-tone:var(--tc-${n.down ? 'bad' : tone})">
        <svg class="nf-if-ic" viewBox="0 0 24 24" aria-hidden="true">${IF_ICONS[icon]}</svg>
        <span class="nf-if-nm">${esc(shortIf(name))}${via ? ` <em>(${esc(shortIf(via))})</em>` : ''}</span>
        <span class="nf-if-st"></span>
        ${info ? `<span class="nf-if-info">${esc(info)}</span>` : ''}
      </button>`;
  }

  // What a group without a zone is. The running interface list gives every L3 interface its
  // router; one that has a router there and no zone is on the firewall in no zone at all, and PAN-OS
  // passes no traffic on it. One with neither was not in that list, so its zone is not known here.
  function zonelessWord(d, z) {
    const names = z.list.reduce((a, i) => a.concat(i.kind === 'port' ? [i.name] : i.kind === 'tunnel' ? [i.tunnel]
      : i.kind === 'tunnels' ? i.list.map(x => x.tunnel) : i.kind === 'gp' ? [i.lane.tunnel || i.port.name] : []), []);
    const seen = names.filter(n => ifaceOf(d, n).router);
    return seen.length === names.length && names.length
      ? { label: 'no zone', tip: 'Not in any security zone on the firewall: PAN-OS drops traffic on these.\n' + names.join(', ') }
      : { label: 'zone not collected', tip: 'Not in the running interface list (show interface all), so their zone is not known.\n' + names.join(', ') };
  }

  function zoneHtml(d, view, pipe) {
    const head = (z) => {
      if (z.name) return `<span class="nf-zone-h"><span>zone</span>${esc(z.name)}</span>`;
      const w = zonelessWord(d, z);
      return `<span class="nf-zone-h is-none"><span>zone</span>${esc(w.label)}</span>`;
    };
    const rail = (list, side) => `<div class="nf-rail is-${side}">${list.map(z => `<div class="nf-zone ${z.name ? '' : 'is-none'}" data-tags="${esc([...new Set(z.list.reduce((a, i) => a.concat([...i.tags]), []))].join(' '))}">
        ${head(z)}
        ${z.list.slice(0, PIPE_NODES).map(i => railNode(d, i)).join('')}</div>`).join('')
      || '<span class="topo-empty-slot">none</span>'}</div>`;
    // A little more room between the directions than within one, and nothing written there.
    let last = -1;
    const gates = view.gates.slice(0, PIPE_NODES * 2).map((g) => {
      const gap = last >= 0 && g.dir !== last ? '<span class="nf-gw-sep"></span>' : '';
      last = g.dir;
      return gap + gateHtml(d, g);
    }).join('');
    const dirs = new Set(view.gates.map(g => DIR_KEYS[g.dir]));
    const chip = (group, key, label, tone, on) => `<button class="nf-src ${on ? 'on' : ''}" type="button" data-nf="${group}" data-nfv="${key}"
        aria-pressed="${on}"${tone ? ` style="--topo-tone:var(--tc-${tone})"` : ''}>${tone ? '<span class="topo-mini-dot"></span>' : ''}${label}</button>`;
    const group = (name, label, all, list) => `<div class="nf-srcs" role="group" aria-label="${label}">
        ${chip(name, '', all, '', !state[name])}${list.map(([k, l, t]) => chip(name, k, l, t, state[name] === k)).join('')}</div>`;
    return `<div class="nf-pipe-h">
        ${group('nfDir', 'Direction', 'All', DIR_CHIPS.filter(([k]) => dirs.has(k)))}
      </div>
      <div class="nf-zv">
        ${rail(view.left, 'left')}
        <div class="nf-gates">${gates || '<span class="topo-empty-slot">—</span>'}</div>
        ${rail(view.right, 'right')}
      </div>`;
  }

  // The networks the firewall protects: one entity, a row per inside zone. Its people open sessions
  // out; its servers answer the ones opened in.
  function insideCard(d, view) {
    const servers = new Set(serverRules(d).map(r => r.dnat.address)).size;
    const lan = view.left.filter(z => z.list.some(i => i.kind === 'port' || i.kind === 'unrouted'));
    if (!lan.length) {
      return (d.collection || {}).streams ? endCard('nf-in', 'pending', ICONS.lan, 'Internal Network', 'inside zones',
        pendingTag((d.interfaces || {}).collected ? 'no inside interface' : 'not collected'), true) : '';
    }
    return endCard('nf-in', 'ok', ICONS.lan, 'Internal Network', 'users and servers inside', lan.map((z) => {
      const nets = z.list.reduce((a, i) => a + (i.kind === 'port' ? behind(d, i.name).total + addressesOf(ifaceOf(d, i.name)).length : 0), 0);
      return `<div class="topo-lane" id="nf-zr-${esc(z.name)}" data-hl="zone-${esc(z.name)}">
          <span class="topo-mini-dot"></span><span class="topo-lane-nm">${esc(z.name || 'not known')}</span>
          ${nets ? `<span class="nf-st">${plural(nets, 'network')}</span>` : ''}<span class="topo-lane-l">zone</span></div>`;
    }).join('') + (servers ? `<div class="topo-end-line">Published servers <b>${servers}</b></div>` : ''));
  }

  function managementPlane(d) {
    const sys = d.system || {};
    const h = d.health || {};
    const gp = d.gp || {};
    const mate = (d.ha || {}).peer_device ? fwByOid(d.ha.peer_device) : null;
    const chip = (name, value, tip) => `<span class="topo-chip" title="${esc(tip || '')}"><span class="topo-chip-nm">${esc(name)}</span>
        <span class="topo-chip-z">${esc(value)}</span></span>`;
    const chips = [
      (sys.mgmt_ip || d.target) && chip('MGT IP', sys.mgmt_ip || d.target, 'Reached at ' + (d.target || '')),
      known(h.mgmt_cpu) && chip('CPU', h.mgmt_cpu + '%'),
      haWord(d) && (mate ? `<button class="topo-chip" type="button" data-fwopen="${esc(mate.oid)}" title="${esc('Open ' + fwName(mate))}">
          <span class="topo-chip-nm">${esc(haWord(d))}</span><span class="topo-chip-z">peer ${esc(fwName(mate))}</span></button>` : chip('HA', d.ha.state)),
    ].concat((gp.portals || []).map(p => `<span class="topo-chip" title="${esc([p.name, p.interface, bare(p.local_ip),
          p.published && publishedTip(p.published, bare(p.local_ip) || p.interface)].filter(Boolean).join('\n'))}">
        <span class="topo-mini-dot" style="--topo-tone:var(--tc-portal)"></span><span class="topo-chip-nm">GP Portal</span>
        <span class="topo-chip-z">${esc(p.name)} · ${esc(p.published
          ? `NAT ${p.published.address} → ${bare(p.local_ip) || p.interface}` : p.interface || '')}</span></span>`)).filter(Boolean);
    return `<div class="topo-ctl topo-pa" id="nf-mp">
        ${detailBtn('fw', d.oid, 'Management plane')}
        ${cardHead(ICONS.sliders, 'Management Plane', [sys.version && 'PAN-OS ' + sys.version, 'carries no user traffic'].filter(Boolean).join(' · '))}
        <div class="topo-chips">${chips.join('')}</div>
      </div>`;
  }

  // What the box does besides sending people out: the servers it publishes, and the tunnels that end on
  // it. The fabric deck keeps its two hand-offs in the same place.
  function serverRules(d) {
    const own = new Set();
    ((d.gp || {}).portals || []).concat((d.gp || {}).gateways || []).forEach(x => ((x.published || {}).rules || []).forEach(r => own.add(r.rule)));
    return ((d.nat || {}).list || []).filter(r => r.dnat && !r.disabled && !own.has(r.name));
  }
  function dataPlane(d, ports, lanes) {
    const h = d.health || {};
    const load = [known(h.dp_cpu) && 'CPU ' + h.dp_cpu + '%', known(h.sessions) && num(h.sessions) + ' sessions', known(h.kbps) && rate(h.kbps)].filter(Boolean);
    const pipe = pipeOf(d, lanes);
    const add = '<a href="settings?tab=api-connector">API Connector</a>';
    const from = (d.nat || {}).collected ? 'read from the NAT rules' : 'not known';
    const missing = !(d.collection || {}).streams ? `Nothing collected yet. Add an ${add} for this firewall.`
      : !(d.interfaces || {}).collected ? `Interfaces are not collected yet. Add the endpoint in ${add}.`
      : (d.routing || {}).empty ? `This firewall answers show routing route with an empty table, as one on Advanced Routing does, so the way out is ${from}. Add show advanced-routing route in ${add}.`
      : !routed(d) ? `The routing table is not collected, so the way out is ${from}. Add the endpoint in ${add}.`
      : (d.nat || {}).unresolved ? `${plural(d.nat.unresolved, 'inbound NAT rule')} name an address object or group, so where they lead is not known. Add the address objects endpoint in ${add}.` : '';

    return `<div class="topo-plane topo-pa" id="nf-dp">
        ${detailBtn('fwpath', d.oid, 'Routing and NAT')}
        ${cardHead(ICONS.layers, 'Data Plane', load.join(' · ') || 'where user sessions land')}
        ${pipe.cols.in.size ? `<div class="topo-plane-b">${zoneHtml(d, zoneView(d, pipe), pipe)}${moreRow(lanes.more, 'fw', d.oid)}</div>` : ''}
        ${missing ? `<div class="topo-note nf-spare">${missing}</div>` : ''}
      </div>`;
  }

  function sitesCard(d) {
    const gone = unusedSet(d);
    const rows = peersOf(d).filter(r => !gone.has(r.link.tunnel_interface));
    const tun = d.tunnels || {};
    if (!rows.length) {
      return (d.collection || {}).streams ? endCard('nf-sites', 'pending', ICONS.branch, 'Remote Networks', 'site-to-site IPSec',
        pendingTag(tun.total && !tun.live ? 'VPN status not collected' : tun.collected ? 'not configured' : 'not collected'), true) : '';
    }
    const up = rows.filter(r => alive(r.st)).length;
    const down = rows.filter(r => r.st.state === 'down').length;
    const html = rows.slice(0, PEER_ROWS).map((r, i) => {
      const l = r.link;
      const tip = [l.tunnel, [l.interface, l.tunnel_interface].filter(Boolean).join(' · '),
                   r.peer ? 'to ' + [r.peer.interface, r.peer.tunnel_interface].filter(Boolean).join(' · ') : l.peer || 'Dynamic address']
        .concat(behind(d, l.tunnel_interface).list).filter(Boolean).join('\n');
      const inner = `${dot(tunnelTone(r.st))}<span class="topo-lane-nm">${esc(r.name)}</span>
          <span class="nf-st">${esc(tunnelWord(r.st))}</span>`;
      const at = `class="topo-lane" id="nf-site-${i}" title="${esc(tip)}"`;
      return r.peer ? `<button ${at} type="button" data-fwopen="${esc(r.peer.device)}">${inner}</button>` : `<div ${at}>${inner}</div>`;
    }).join('');
    return endCard('nf-sites', 'rn', ICONS.branch, 'Remote Networks', 'site-to-site IPSec', `
      <div class="topo-end-line">Tunnels up <b>${up}/${rows.length}</b>${down ? `<span class="nf-bad"><b>${down}</b> down</span>` : ''}</div>
      ${html}
      ${moreRow(rows.length - PEER_ROWS, 'sites')}`, false, 'sites');
  }

  // The addresses the Internet sees this firewall's people come from. A tunnel's are not among them.
  function egressIps(d) {
    const out = new Map();
    pathsOf(d).filter(p => !p.tunnel && p.state !== 'standby').forEach((p) => {
      const own = bare(ifaceOf(d, p.to).ip);
      const list = p.nat && p.nat.kind !== 'none' && (p.nat.addresses || []).length ? p.nat.addresses : own ? [own] : [];
      list.forEach(a => out.set(a, p.to));
    });
    return [...out];
  }

  function flowBody(d) {
    const ports = portsOf(d);
    const lanes = lanesOf(d, ports);
    const wan = wanOf(ports);
    const leaves = egressIps(d);
    const sites = Math.min(peersOf(d).length, PEER_ROWS);
    // The frame fills the deck up to the height its tallest stage column looks right at.
    const pipe = pipeOf(d, lanes);
    const view = zoneView(d, pipe);
    const railRows = (list) => list.reduce((n, z) => n + Math.min(z.list.length, PIPE_NODES) + 0.7, 0);
    const rows = Math.max(railRows(view.left), railRows(view.right), view.gates.length * 1.15 + new Set(view.gates.map(g => g.dir)).size * 0.5, 2);
    const tall = Math.max(400 + 56 * rows, 240 + 18 * Math.min(leaves.length, 6) + 27 * sites + 90, 520);
    return `<div class="topo-cols nf-flow" style="--nf-tall:${tall}px">
        <div class="topo-col topo-col-edge">${mobileCard(d)}${sitesCard(d)}${insideCard(d, view)}</div>
        <div class="topo-col">
          <div class="topo-pa-zone nf-box" id="nf-of-${esc(d.oid)}">
            <span class="topo-pa-zone-t">${esc([fwName(d), (d.system || {}).model].filter(Boolean).join(' · '))}</span>
            ${managementPlane(d)}
            ${dataPlane(d, ports, lanes)}
          </div>
        </div>
        <div class="topo-col topo-col-dest nf-dest">
          ${endCard('nf-net', wan.length ? 'ok' : 'pending', ICONS.globe, 'Internet & SaaS', 'out to it · in from it by DNAT', wan.length ? `
            <div class="topo-end-line">WAN links up <b>${wan.filter(i => !portDown(i)).length}/${wan.length}</b></div>
            ${leaves.length ? `<div class="topo-end-line">Egress addresses <b>${leaves.length}</b></div>
              <div class="topo-ips">${leaves.slice(0, 6).map(([a, port]) => `<span class="topo-ip">${esc(a)} <em>(${esc(port)})</em></span>`).join('')}</div>` : ''}`
            : pendingTag('no WAN interface'), !wan.length)}
        </div>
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

    const one = focused();
    // With a handful of cards everything is already in sight.
    const sick = all.filter(d => fwIssues(d).length).length;
    const tools = all.length > SEARCH_FROM ? `
        <span class="topo-bar-spacer"></span>
        <input class="topo-search" id="ngfwSearch" type="search" autocomplete="off" spellcheck="false"
               placeholder="Name, IP, zone, tunnel" aria-label="Search firewalls" value="${esc(state.fwQuery)}">
        ${sick ? `<button class="topo-toggle ${state.fwFilter === 'attention' ? 'on' : ''}" type="button"
               id="ngfwSick" aria-pressed="${state.fwFilter === 'attention'}">Attention ${sick}</button>` : ''}` : '';

    return `<div class="topo-stage topo-stage-ngfw" id="ngfwStage">
        <svg class="topo-links" id="ngfwLinks" aria-hidden="true"></svg>
        <div class="topo-deck-h">
          ${one ? `<button class="topo-toggle" id="ngfwBack" type="button" data-fwopen="">
              <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4"
                   stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 6 9 12 15 18"/></svg>
              All firewalls</button>
              <span class="topo-deck-t">${esc(fwName(one))}</span>
              <span class="nf-issues">${fwIssues(one).map(i => `<span class="is-${i.sev}">${esc(i.text)}</span>`).join('')}</span>`
          : `<span class="topo-deck-t">NGFW Infrastructure</span><span class="topo-deck-sum"><b>${all.length}</b> firewall${
              all.length === 1 ? '' : 's'}</span>${tools}`}
        </div>
        <div class="nf-body" id="ngfwBody">${one ? flowBody(one) : `<div class="nf-grid" id="ngfwGrid">${gridHtml()}</div>`}</div>
      </div>`;
  }

  // The grid alone, so typing in the search box does not rebuild the box being typed in.
  function paintGrid() {
    const grid = document.getElementById('ngfwGrid');
    if (grid) grid.innerHTML = gridHtml();
  }

  // ── Into one firewall and back ──────────────────────────────────────────────
  // The card that was pressed is the one thing both views have, so it travels: to the middle while the
  // rest drift away from it, then what is connected to it comes up on either side, and then the lines
  // run. Going back is the reverse.
  const EASE = 'cubic-bezier(.22, .8, .26, 1)';
  const SLIDE_MS = 460;
  let siteScroll = 0;

  function openFirewall(oid) {
    const deck = document.getElementById('deck-ngfw');
    const before = document.getElementById('ngfwStage');
    if (!deck || !before) return;
    const ghost = before.querySelector('.nf-ghost');
    if (ghost) ghost.remove();   // pressed again before the last move was over
    const from = focused();
    if (!from) siteScroll = deck.scrollTop;

    const moving = !!before.animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const cardId = 'nf-of-' + (oid || (from || {}).oid);
    const card = document.getElementById(cardId);
    const was = moving && card ? card.getBoundingClientRect() : null;
    const box = moving ? before.getBoundingClientRect() : null;

    state.focus = oid;
    lit = '';
    const oldZoom = zoomOf(before);
    deck.innerHTML = ngfwDeck();
    deck.scrollTop = oid ? 0 : siteScroll;
    fitNgfw();         // the new view at the size it will stay, before anything is measured
    drawNgfwLinks();   // measured now, while nothing is on the move
    const next = document.getElementById(oid ? 'ngfwBack' : cardId);
    if (next) next.focus({ preventScroll: true });
    if (moving) slide(before, box, cardId, was, oldZoom);
  }

  // Every distance here is measured on screen and written into a zoomed element, where it is
  // multiplied by that element's zoom: so each is divided by the zoom it is written under. The view
  // being left keeps the zoom it had (oldZoom), inside a stage that may now have another.
  function slide(before, box, cardId, was, oldZoom) {
    const stage = document.getElementById('ngfwStage');
    const at = stage.getBoundingClientRect();
    const newZoom = zoomOf(stage);
    const runs = [];
    const run = (el, frames, o) => runs.push(el.animate(frames, Object.assign({ easing: EASE, fill: 'both' }, o)));
    // Away from the card that travels, which is also where things come back from.
    const away = (rect, hub, far, z) => {
      const x = rect.left + rect.width / 2 - hub.left - hub.width / 2;
      const y = rect.top + rect.height / 2 - hub.top - hub.height / 2;
      const n = Math.hypot(x, y) || 1;
      return `translate(${(x / n * far / z).toFixed(1)}px, ${(y / n * far / z).toFixed(1)}px)`;
    };
    const parts = (root) => [...root.querySelectorAll('.nf-card, .nf-box, .nf-flow > .topo-col > .topo-end')];

    // The view being left, held where it was while it goes.
    const ghost = document.createElement('div');
    ghost.className = 'nf-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    Object.assign(before.style, { position: 'absolute', zoom: String(oldZoom / newZoom),
                                  left: (box.left - at.left) / oldZoom + 'px', top: (box.top - at.top) / oldZoom + 'px',
                                  width: box.width / oldZoom + 'px', height: box.height / oldZoom + 'px' });
    ghost.appendChild(before);
    const arriving = parts(stage);
    stage.appendChild(ghost);
    before.querySelector('.topo-deck-h').style.visibility = 'hidden';
    run(before.querySelector('.topo-links'), [{ opacity: 1 }, { opacity: 0 }], { duration: 140 });
    parts(before).map(el => [el, el.getBoundingClientRect()]).forEach(([el, rect]) => {
      if (el.id === cardId) { el.style.visibility = 'hidden'; return; }
      run(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: away(rect, was || box, 70, oldZoom) }], { duration: 320 });
    });
    before.removeAttribute('id');
    before.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));

    // The card grows or shrinks into its new place as it goes, and then says the rest.
    const card = document.getElementById(cardId);
    const now = card ? card.getBoundingClientRect() : at;
    if (card && was) {
      const size = was.width / now.width || 1;
      run(card, [{ transformOrigin: 'top left', transform: `translate(${(was.left - now.left) / newZoom}px, ${(was.top - now.top) / newZoom}px) scale(${size.toFixed(3)})` },
                 { transformOrigin: 'top left', transform: 'none' }], { duration: SLIDE_MS });
      card.querySelectorAll(':scope > :not(.topo-hd, .topo-pa-zone-t)').forEach(el =>
        run(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: SLIDE_MS - 180 }));
    }
    const wait = card && was ? SLIDE_MS - 140 : 60;
    arriving.filter(el => el !== card || !was).map(el => [el, el.getBoundingClientRect()]).forEach(([el, rect], i) =>
      run(el, [{ opacity: 0, transform: away(rect, now, el.classList.contains('nf-card') ? 70 : -36, newZoom) },
               { opacity: 1, transform: 'none' }], { duration: 300, delay: wait + Math.min(i, 8) * 35 }));
    // The wires wait for the cards. Drawn while the cards are still sliding in, a line ends where a
    // card WILL be, not where it is, and the picture reads as broken until it settles. So they stay
    // out of sight until every card has arrived, are measured then, and fade in where they belong.
    const wires = document.getElementById('ngfwLinks');
    if (wires) wires.style.opacity = '0';

    Promise.all(runs.map(r => r.finished)).catch(() => {}).then(() => {
      ghost.remove();
      runs.forEach(r => r.cancel());   // what they filled in is what the styles already say
      drawNgfwLinks();
      const now = document.getElementById('ngfwLinks');
      if (!now) return;
      requestAnimationFrame(() => {
        drawNgfwLinks();   // once more, on the frame after the last transform came off
        now.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: EASE })
          .finished.catch(() => {}).then(() => { now.style.opacity = ''; });
        now.style.opacity = '1';
      });
    });
  }

  // ── The drawer's firewall view ──────────────────────────────────────────────
  function peerCell(p) {
    if (!p || !p.kind || p.kind === 'unknown') return '<span class="topo-none">—</span>';
    const tag = p.kind === 'service_connection' ? 'SC' : p.kind === 'remote_network' ? 'RN' : '';
    return `<span class="topo-peer k-${esc(p.kind)}">${tag ? `<span class="topo-peer-k">${tag}</span>` : ''}${
      esc(p.kind === 'dynamic' ? 'Dynamic address' : p.label || p.addr)}</span>`;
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
      const word = !t.enabled ? 'Disabled' : t.state ? tunnelWord(t) : '';
      const tone = !t.enabled || isStandby(d) && !alive(t) ? 'off' : tunnelTone(t);
      return `<tr>
        <td>${dot(tone, word || 'state not collected')}${esc(t.name)}</td>
        <td>${esc(word) || dash}</td>
        <td class="mono">${[t.outer, t.interface].filter(Boolean).map(esc).join('<br>') || dash}</td>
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
        <td class="mono">${(g.pools || []).map(esc).join('<br>') || dash}</td>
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

  // How traffic leaves: what was worked out, and the routes and rules it was worked out from.
  function openPathDrawer(oid) {
    const d = fwByOid(oid);
    if (!d) return;
    const dash = '<span class="topo-none">—</span>';
    const list = (a) => (a || []).map(esc).join('<br>') || 'any';
    const table = (title, part, cols, rows) => `<div class="topo-dsec">${title}${part.collected ? ` <b>${rows.length}</b>` : ''}
        ${part.collected && part.collected_at ? `<span class="topo-dsec-age">read ${esc(relStamp(part.collected_at))}</span>` : ''}</div>
      ${!part.collected ? `<div class="topo-none-block">Not collected. Add this endpoint in
           <a href="settings?tab=api-connector">API Connector</a>.</div>`
        : rows.length ? `<table class="topo-dtable"><thead><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead>
           <tbody>${rows.join('')}</tbody></table>${part.cut ? '<p class="field-hint">Long list, shortened here.</p>' : ''}`
        : '<div class="topo-none-block">None.</div>'}`;
    const named = (port) => `${esc(port)}${ifaceOf(d, port).zone ? `<br><span class="topo-sub-z">${esc(ifaceOf(d, port).zone)}</span>` : ''}`;
    const translated = (n) => !n ? dash : `${esc(natWord(n))}<br><span class="topo-sub-z">${esc(n.rule)}${n.some ? ', for part of it' : ''}</span>`;
    const routing = d.routing || {};

    drawer(fwName(d) + ' — Routing and NAT', table('Ways out', { collected: true }, ['From', 'To', 'Way', 'NAT'],
        pathsOf(d).map(p => `<tr><td>${dot(p.state === 'standby' ? 'off' : 'ok')}<span>${named(p.from)}</span></td><td>${p.tunnel ? `${esc(p.tunnel)}${p.to ? `<br><span class="topo-sub-z">over ${esc(p.to)}</span>` : ''}` : named(p.to)}</td>
          <td>${esc(pathWord(p))}${p.via && p.via.length > 1 ? `<br><span class="topo-sub-z">via ${esc(p.via.slice(1).join(', '))}</span>` : ''}${
            p.rule ? `<br><span class="topo-sub-z">${esc(p.rule)}</span>` : ''}</td><td>${translated(p.nat)}</td></tr>`)) +
      ((d.gp || {}).gateways || []).filter(g => g.reach).map(g => table(`${esc(g.name)} — where its users get to`, { collected: true }, ['Way', 'Networks', 'NAT'],
        (g.reach.internet ? [`<tr><td>Internet</td><td class="mono">${list(g.reach.online)}</td><td><span class="topo-sub-z">under Ways out</span></td></tr>`] : [])
          .concat(g.reach.inside.map(i => `<tr><td>${i.tunnel ? `${esc(i.tunnel)}<br><span class="topo-sub-z">site-to-site VPN</span>` : named(i.to)}</td>
            <td class="mono">${i.networks.slice(0, 12).map(esc).join('<br>')}${i.total > 12 ? `<br>+${i.total - 12} more` : ''}</td><td>${translated(i.nat)}</td></tr>`),
                  (g.reach.unrouted || []).length ? [`<tr><td>${dot('warn')}No route</td><td class="mono">${list(g.reach.unrouted)}</td><td>${dash}</td></tr>`] : []))).join('') +
      table('Default routes', routing, ['Router', 'Next hop', 'Interface', 'Metric'],
        (routing.defaults || []).map(r => `<tr><td>${dot(r.active ? 'ok' : 'off', r.active ? 'in use' : 'standby')}${esc(r.router)}</td>
          <td class="mono">${esc(r.next_router ? 'router ' + r.next_router : r.nexthop) || dash}</td><td>${esc(r.interface) || dash}</td><td>${esc(r.metric)}</td></tr>`)) +
      table('Forwarding rules (PBF)', d.pbf || {}, ['Rule', 'From', 'Destination', 'Out'],
        ((d.pbf || {}).list || []).map(r => `<tr><td>${dot(r.disabled ? 'off' : 'ok', r.disabled ? 'disabled' : '')}${esc(r.name)}</td>
          <td>${list(r.from)}</td><td>${list(r.destination)}</td><td>${esc(r.interface)}</td></tr>`)) +
      table('NAT rules', d.nat || {}, ['Rule', 'From → to', 'Source', 'Translated to'],
        ((d.nat || {}).list || []).map(r => `<tr><td>${dot(r.disabled ? 'off' : 'ok', r.disabled ? 'disabled' : '')}${esc(r.name)}</td>
          <td>${list(r.from)}<br>→ ${list(r.to)}</td><td>${list(r.source)}</td>
          <td class="mono">${[r.snat && ((r.snat.addresses || []).join(', ') || 'egress interface address'),
                              r.dnat && `${(r.destination || []).join(', ')} → ${[r.dnat.address, r.dnat.port].filter(Boolean).join(':')}`].filter(Boolean).map(esc).join('<br>') || 'No NAT'}</td></tr>`)));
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
    requestAnimationFrame(() => { syncDeck(false); drawLinks(); drawNgfwLinks(true); });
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
    setTimeout(() => (view === 'fabric' ? drawLinks() : drawNgfwLinks(true)), 560);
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

  function drawLinks(refit) {
    if (state.view !== 'fabric') return;   // the deck is scaled away; its rects would lie
    const stage = document.getElementById('topoStage');
    const svg = document.getElementById('topoLinks');
    if (!stage || !svg || !model) return;
    if (refit !== false) fitFabric();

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
    // A stage zoomed to fit is measured on screen and drawn in its own units: back by the zoom.
    const z = parseFloat(stage.style.zoom) || 1;
    return (el) => {
      const r = el.getBoundingClientRect();
      return { l: (r.left - origin.left) / z, r: (r.right - origin.left) / z, t: (r.top - origin.top) / z,
               b: (r.bottom - origin.top) / z, cx: (r.left + r.width / 2 - origin.left) / z,
               cy: (r.top + r.height / 2 - origin.top) / z };
    };
  }

  // A deck fits its screen: a drawing taller than the deck is zoomed down until it is not, rather
  // than scrolled, so every card and every line is in view at once on a laptop as on a monitor. Never
  // below 60%, past which the addresses stop being readable; beyond that it scrolls. The fabric deck
  // fits while its regions are folded (opening every region is asking for the long list), the
  // firewall deck while one firewall is open (the estate grid is a list, and lists scroll).
  function fitDeck(deckId, stageId, on) {
    const deck = document.getElementById(deckId);
    const stage = document.getElementById(stageId);
    if (!deck || !stage) return;
    stage.style.zoom = '';
    if (!on || !deck.clientHeight) return;
    // Measured again after each step: what the deck adds around the stage does not shrink with the
    // drawing, so one ratio leaves it a few pixels over and the scrollbar stays.
    let f = 1;
    for (let k = 0; k < 4 && deck.scrollHeight > deck.clientHeight + 1 && f > 0.6; k++) {
      const over = deck.scrollHeight - deck.clientHeight;
      const shrinkable = stage.getBoundingClientRect().height;   // on screen, whatever the zoom
      f = Math.max(0.6, f * (shrinkable - over - 2) / shrinkable);
      stage.style.zoom = f.toFixed(3);
    }
  }
  const fitFabric = () => fitDeck('deck-fabric', 'topoStage', !state.planeOpen);
  // Not while a firewall is sliding in or out: its moves are measured against the zoom it started with.
  const fitNgfw = () => !document.querySelector('#ngfwStage .nf-ghost') && fitDeck('deck-ngfw', 'ngfwStage', !!focused());
  const zoomOf = (el) => parseFloat((el && el.style.zoom) || '') || 1;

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
      if (spec.kind === 'pending' || spec.kind === 'down' || spec.kind === 'attach') return;   // nothing is moving on these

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
  // Only an opened firewall has any. A flow keeps one colour from the people it belongs to, through its
  // lane, to where it goes: GlobalProtect's and the LAN's. A lane that has only a route standing by is
  // drawn on, with nothing moving on it. The portal hands out configuration and carries no traffic, so
  // nothing runs on from it. `on` is the lane a line belongs to: pointing at any part of a flow shows
  // all of it.
  function ngfwEdgeSpecs() {
    const d = focused();
    if (!d) return [];
    const dead = unreachable(d) || isStandby(d);   // nothing moves on these
    const out = [];
    const add = (from, to, kind, more) => out.push(Object.assign({ from, to, kind: dead ? 'pending' : kind }, more));
    const lanes = lanesOf(d, portsOf(d));

    if (((d.gp || {}).portals || []).length) add('nf-app', 'nf-mp', 'ctl');
    // A line from the interface a session comes in by to the gate of its zone pair, and on to the
    // interface it leaves by: per stretch and per kind of user on it. A stretch that some session
    // uses for real is drawn live even when another only stands by on it. The entities outside the
    // box are tied to the interfaces they are behind by a plain line; which way a session goes is
    // said inside the box.
    const pipe = pipeOf(d, lanes);
    const view = zoneView(d, pipe);
    const segs = new Map();
    const SIDES = { left: ['r', 'l'], right: ['l', 'r'] };
    const seg = (from, to, sides, zf) => {
      const key = from + '>' + to + '>' + zf.f.src;
      if (!segs.has(key)) segs.set(key, { from, to, sides, kinds: new Set(), tags: new Set(), src: zf.f.src });
      const x = segs.get(key);
      x.kinds.add(zf.f.kind);
      zf.tags.forEach(t => x.tags.add(t));
    };
    view.gates.forEach(g => g.flows.forEach((zf) => {
      seg(zf.a.id, g.id, SIDES[zf.a.side], zf);
      seg(g.id, zf.b.id, zf.b.side === 'left' ? ['l', 'r'] : ['r', 'l'], zf);
    }));
    // The entity behind each interface, joined to it the way the sessions on it go. A session the
    // entity opens comes IN from it; one it answers goes OUT to it. Each way is its own line, in the
    // colour of whoever opened the session, exactly as the lines through the box are: so LAN to a site
    // runs green all the way into Remote Networks, and a site to the LAN pink all the way into the
    // Internal Network, and the two read as mirror images.
    view.gates.forEach(g => g.flows.forEach((zf) => {
      [[zf.a, true], [zf.b, false]].forEach(([i, opens]) => {
        const left = i.side === 'left';
        // Into the box from the entity, or out of the box to it, on the side the entity stands.
        if (opens) seg(i.entity, i.id, left ? ['r', 'l'] : ['l', 'r'], zf);
        else seg(i.id, i.entity, left ? ['l', 'r'] : ['r', 'l'], zf);
      });
    }));
    // A gateway nobody's sessions go through yet still hangs off its entity, standing by.
    view.ifaces.forEach((i) => {
      if (!i.flows.length) add(i.entity, i.id, i.down ? 'down' : 'pending', { tags: [...i.tags], sides: i.side === 'left' ? ['r', 'l'] : ['l', 'r'], short: true });
    });
    segs.forEach((x) => {
      const live = SOURCES[x.src].kind;
      const kind = x.kinds.has(live) ? live : x.kinds.has('down') ? 'down' : 'pending';
      add(x.from, x.to, kind, { tags: [...x.tags], sides: x.sides, short: true });
    });
    return out;
  }

  // Lines that share an end leave it a few pixels apart, in the order of where they are going.
  function fanOut(drawn) {
    const ends = new Map();
    drawn.forEach((x) => {
      [[x.spec.from + '>', x.a, x.b], ['>' + x.spec.to, x.b, x.a]].forEach(([key, me, far]) => {
        if (!ends.has(key)) ends.set(key, []);
        ends.get(key).push({ me, far: far.cy });
      });
    });
    ends.forEach((list) => {
      list.sort((p, q) => p.far - q.far);
      const gap = Math.min(5, 18 / Math.max(1, list.length - 1));
      list.forEach((e, i) => { e.y = e.me.cy + (i - (list.length - 1) / 2) * gap; });
    });
    ends.forEach(list => list.forEach((e) => { e.me.cy = e.y; }));
  }

  // The row, port or card the pointer is on: its lines keep their strength, the others step back.
  let lit = '';

  function drawNgfwLinks(refit) {
    if (state.view !== 'ngfw') return;
    const stage = document.getElementById('ngfwStage');
    const svg = document.getElementById('ngfwLinks');
    if (!stage || !svg) return;
    if (refit === true) fitNgfw();

    const rectOf = rectReader(stage);
    const drawn = [];
    // What is pointed at wins over the traffic picked above the pipeline; either is a list of keys.
    const keys = (lit || nfKey()).split(' ').filter(Boolean);
    const hit = (list) => !keys.length || keys.some(k => list.indexOf(k) >= 0);
    stage.querySelectorAll('#nf-dp [data-tags]').forEach((el) => {
      el.classList.toggle('is-off', !hit(el.dataset.tags.split(' ')));
    });
    ngfwEdgeSpecs().forEach((spec) => {
      const a = document.getElementById(spec.from), b = document.getElementById(spec.to);
      if (!a || !b) return;
      // A line to a whole card comes in level with its title; the Internet card, which stands the
      // full height of its column, takes its lines at its middle, as Internet & SaaS does above.
      const rect = (el) => {
        const r = rectOf(el), head = el.id !== 'nf-net' && el.querySelector('.topo-hd');
        return head ? Object.assign(r, { cy: rectOf(head).cy }) : r;
      };
      drawn.push({ spec, a: rect(a), b: rect(b), dim: !hit([spec.from, spec.to, spec.on].concat(spec.tags || [])) });
    });
    if (lit && drawn.every(x => x.dim)) drawn.forEach((x) => { x.dim = false; });
    // A filter that would leave nothing lit, together with the other one, is not offered.
    stage.querySelectorAll('.nf-src[data-nf]').forEach((b) => {
      const other = b.dataset.nf === 'nfDir' ? state.nfSrc : state.nfDir;
      const mine = b.dataset.nfv;
      const key = mine && other ? (b.dataset.nf === 'nfDir' ? mine + '|' + other : other + '|' + mine) : mine || other;
      b.disabled = !!key && !stage.querySelector(`#nf-dp [data-tags~="${key}"]`);
    });
    if (drawn.filter(x => !x.spec.flat).length > BUSY_LINKS) drawn.forEach((x) => { x.spec.short = true; });
    fanOut(drawn);
    drawn.forEach((x) => { x.d = geometry(x.spec, x.a, x.b); });
    paintInto(svg, drawn);
  }

  // Where one link runs, given the two boxes it joins. Pure geometry: no DOM, so it can be re-run on
  // every frame of a resize without touching the drawing.
  function geometry(s, ra, rb) {
    // Named sides: out of one edge and into another, whichever way that runs. A session opened from
    // the outside leaves an interface's left edge and comes in at its gate's right.
    if (s.sides) {
      const [fa, fb] = s.sides;
      const p1 = { x: fa === 'r' ? ra.r : ra.l, y: ra.cy }, p2 = { x: fb === 'l' ? rb.l : rb.r, y: rb.cy };
      const k1 = fa === 'r' ? 1 : -1, k2 = fb === 'l' ? -1 : 1;
      const dx = Math.max(24, Math.min(140, Math.abs(p2.x - p1.x) * 0.45));
      return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${(p1.x + k1 * dx).toFixed(1)} ${p1.y.toFixed(1)}, ` +
             `${(p2.x + k2 * dx).toFixed(1)} ${p2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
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
    if (s.flat) return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    const dx = s.tight ? (p2.x - p1.x) / 2 : Math.max(26, Math.min(150, Math.abs(p2.x - p1.x) * 0.45));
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
    if (kind === 'fwpath') return openPathDrawer(key);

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

    if (kind === 'sites') {
      const d = focused();
      if (!d) return;
      const lines = (...parts) => parts.filter(Boolean).map(esc).join('<br>') || '—';
      return drawer(`${fwName(d)} — Other sites`, `
        <table class="topo-dtable"><thead><tr><th>Tunnel</th><th>State</th><th>Interface</th><th>Peer</th><th>Networks</th></tr></thead><tbody>
          ${peersOf(d).map(r => `<tr>
            <td>${dot(tunnelTone(r.st))}${esc(r.link.tunnel || r.name)}</td>
            <td>${esc(tunnelWord(r.st))}</td>
            <td class="mono">${lines(r.link.interface, r.link.tunnel_interface)}</td>
            <td>${r.peer ? lines(r.name) + `<div class="topo-sub mono">${lines(r.peer.interface, r.peer.tunnel_interface)}</div>`
              : isFabric(r.link) ? lines(r.name, r.link.region) : `<span class="mono">${lines(r.link.peer || 'Dynamic address')}</span>`}</td>
            <td>${behind(d, r.link.tunnel_interface).total || '—'}</td>
          </tr>`).join('')}
        </tbody></table>`);
    }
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
      state.focus = '';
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
      const pick = e.target.closest('[data-nf]');
      if (pick) {
        state[pick.dataset.nf] = pick.dataset.nfv;
        document.querySelectorAll(`.nf-src[data-nf="${pick.dataset.nf}"]`).forEach((b) => {
          b.classList.toggle('on', b === pick);
          b.setAttribute('aria-pressed', String(b === pick));
        });
        drawNgfwLinks();
        return;
      }
      const rules = e.target.closest('[data-rules]');
      if (rules) { openRules(rules.dataset.rules); return; }
      const det = e.target.closest('[data-det]');
      if (det) { openDetail(det.dataset.det, det.dataset.detk); return; }

      // Node chips keep their whole-chip click. They are chips inside a lane, not cards, and an icon
      // on each would cost more room than the address it sits beside — the lane's own icon opens the
      // same addresses in a list.
      const n = e.target.closest('.topo-node[data-node]');
      if (n) { openDetail('node', n.dataset.node); return; }

      // The NGFW deck's own controls. They touch that deck and nothing else.
      const sick = e.target.closest('#ngfwSick');
      if (sick) {
        const on = state.fwFilter !== 'attention';
        state.fwFilter = on ? 'attention' : 'all';
        sick.classList.toggle('on', on);
        sick.setAttribute('aria-pressed', on);
        paintGrid();
        return;
      }

      const fw = e.target.closest('[data-fwopen]');
      if (fw) { closeDrawer(); openFirewall(fw.dataset.fwopen); return; }

      if (e.target.closest('input, a')) return;

      // Nothing above claimed the click, so it was aimed at the drawing rather than at anything in
      // it — which is how someone puts a panel away. Every opener returns before reaching here, so
      // moving between two details still swaps the panel rather than closing and reopening it. The
      // drawer is a sibling of the canvas, so a click inside the panel never arrives here at all.
      closeDrawer();
    });

    // On the canvas rather than on the deck's own elements, which are replaced on the way into a
    // firewall and back out.
    lit = '';
    if (canvas) {
      canvas.addEventListener('input', (e) => {
        if (e.target.id !== 'ngfwSearch') return;
        state.fwQuery = e.target.value;
        paintGrid();
      });
      canvas.addEventListener('keydown', (e) => {
        if (state.view !== 'ngfw') return;
        const first = document.querySelector('#ngfwGrid .nf-card');
        if (e.key === 'Enter' && e.target.id === 'ngfwSearch' && state.fwQuery.trim() && first) openFirewall(first.dataset.fwopen);
        if (e.key === 'Escape' && state.detail) closeDrawer();
        else if (e.key === 'Escape' && focused()) openFirewall('');
      });
      const point = (id) => {
        if (id === lit || state.view !== 'ngfw' || !focused()) return;
        lit = id;
        drawNgfwLinks();
      };
      canvas.addEventListener('pointerover', (e) => {
        const on = e.target.closest('.nf-flow [data-hl], .nf-flow [data-lane], .nf-flow .topo-lane[id], .nf-flow .topo-ctl, .nf-flow .topo-half, .nf-flow > .topo-col > .topo-end');
        const id = on && (on.dataset.hl || on.dataset.lane || on.id);
        if (on && on.dataset.hl) { point(id); return; }
        // A row whose lines were drawn to the card as one answers for the card.
        const line = id && ngfwEdgeSpecs().some(s => [s.from, s.to, s.on].indexOf(id) >= 0);
        point(!on ? '' : line ? id : (on.closest('.topo-end') || on).id);
      });
      canvas.addEventListener('pointerleave', () => point(''));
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
        // The off-box relationships and the tunnels with both ends here. Both are composed by
        // topologyd from the IKE gateway document — the page draws them, it does not derive them.
        state.links = (d.ngfw && Array.isArray(d.ngfw.links)) ? d.ngfw.links : [];
        state.pairs = (d.ngfw && Array.isArray(d.ngfw.pairs)) ? d.ngfw.pairs : [];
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
      requestAnimationFrame(() => { pending = false; drawLinks(); drawNgfwLinks(true); });
    };

    if (root && window.ResizeObserver) new ResizeObserver(redraw).observe(root);
    else window.addEventListener('resize', debounce(() => { drawLinks(); drawNgfwLinks(true); }, 120));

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
