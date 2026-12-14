(function () {
  'use strict';

  const RN_SITE_ROWS = 6;

  const REFRESH_MS = 60000;
  const REFRESH_LABEL = '1m';

  const PENDING_RETRY_MS = 400;

  const COMPOSE_PACE_MS = 2000;

  const COMPOSE_TIMEOUT_MS = 15000;
  const PX_PER_SEC = 92;
  const NS = 'http://www.w3.org/2000/svg';

  const esc = (s) => window.NMS.utils.esc(s);

  const SVC = {
    gp_gateway: { label: 'MU-SPN · GlobalProtect', sub: 'GlobalProtect Gateway', tone: 'gw', flow: 'mu',
                  note: '', egress: true },
    swg_proxy:  { label: 'MU-SPN · Explicit Proxy', sub: 'Secure Web Gateway', tone: 'swg', flow: 'swg',
                  note: '', egress: true },
    gp_portal:  { label: 'GP Portal', sub: 'agent config + gateway list', tone: 'portal', flow: 'ctl',
                  note: 'control plane', egress: false },
    remote_network: { label: 'RN-SPN · Remote Network', sub: 'branch IPsec termination', tone: 'rn',
                      flow: 'rn', note: '', egress: true },
  };
  const svcOf = (k) => SVC[k] || { label: k || 'unknown service', sub: '', tone: 'other', flow: 'mu',
                                   note: 'unrecognised serviceType', egress: false };

  const BASELINE_SVC = ['gp_gateway', 'swg_proxy', 'remote_network'];

  const ADDR_LABEL = {
    active: 'egress address',
    network_load_balancer: 'load balancer',
    auth_cache_service: 'auth cache',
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
    sliders: '<line x1="3.5" y1="8" x2="20.5" y2="8"/><circle cx="9" cy="8" r="2.3"/>' +
             '<line x1="3.5" y1="16" x2="20.5" y2="16"/><circle cx="15" cy="16" r="2.3"/>',
    layers:  '<path d="M12 3 3 7.5l9 4.5 9-4.5L12 3z"/><path d="M3 13 12 17.5 21 13"/>',
    link:    '<path d="M10.5 13.2a5 5 0 0 0 7.4.4l2.4-2.4a5 5 0 0 0-7-7l-1.4 1.3"/>' +
             '<path d="M13.5 10.8a5 5 0 0 0-7.4-.4l-2.4 2.4a5 5 0 0 0 7 7l1.4-1.3"/>',
    plug:    '<path d="M9 2.5v5M15 2.5v5"/><path d="M6 7.5h12v3.2a6 6 0 0 1-12 0V7.5z"/><path d="M12 17v4.5"/>',
    detail: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5"/><path d="M8 8h6M8 12h4"/>' +
            '<circle cx="16.5" cy="15.5" r="3.2"/><path d="m19 18 2.2 2.2"/>',
  };

  const detailBtn = (kind, key, label) =>
    `<button class="topo-det" type="button" data-det="${esc(kind)}" data-detk="${esc(key == null ? '' : key)}"
             title="${esc(label || 'Detail')}" aria-label="${esc(label || 'Detail')}">
       <svg viewBox="0 0 24 24">${ICONS.detail}</svg>
     </button>`;

  const state = {
    site: '',
    booting: true,
    tenants: [],
    ngfw: [],
    region: 'all',
    live: true,
    flow: true,
    pending: false,
    composing: false,
    answered: false,
    siteList: [],
    sources: {},
    planeOpen: true,
    view: 'fabric',
    links: [],
    pairs: [],
    focus: '',
    fwQuery: '',
    fwFilter: 'all',
    nfSrc: '',
    nfDir: '',
    detail: null,
    layers: {},
    selected: null,
    generatedAt: '',
    error: '',
  };

  try { state.planeOpen = localStorage.getItem('topo.plane') !== 'closed'; } catch (_) {  }

  state.site = window.NMS.utils.siteScope.get();

  function siteList() {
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

  const seen = {};
  let timer = null;
  let pendingTimer = null;
  let ringTimer = null;
  let composeStart = 0;
  let pendingSince = 0;
  let model = null;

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
      const auxOnly = list.every(g => !g.nodes.length && !g.lbs.length && g.aux.length);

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
        lanes: list.filter(g => !g.absent && (g.nodes.length || g.lbs.length)).length,
        addrs: list.reduce((a, g) => a + g.nodes.length + g.lbs.length + g.aux.length, 0),
        raw: z,
      };
    });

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

    zones.sort((a, b) => (b.dataplane - a.dataplane) || (a.auxOnly - b.auxOnly) ||
                         (b.lanes - a.lanes) || (b.addrs - a.addrs) || a.name.localeCompare(b.name));
    zones.forEach((z, i) => { z.zi = i; });

    const counts = { gw: 0, swg: 0, portal: 0, lb: 0,
                     rnEgress: 0, rnService: 0, rnPre: 0, rnZones: 0, rnSites: [], egressIps: [] };
    const egressSeen = new Set();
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
      if (g.spec.egress) g.nodes.forEach((n) => {
        if (n.addressType !== 'active') return;
        const k = z.name + '|' + n.address;
        if (egressSeen.has(k)) return;
        egressSeen.add(k);
        counts.egressIps.push({ address: n.address, zone: z.name });
      });
    }));

    counts.rnSites = [...rnSite.values()].sort((a, b) => a.name.localeCompare(b.name));

    const dataZones = zones.filter(z => z.dataplane);
    const ctlZones = zones.filter(z => !z.dataplane);

    return { tenant, zones, dataZones, ctlZones, counts };
  }
  const nodeKey = (zone, addr, type) => (zone || '') + '|' + (addr || '') + '|' + (type || '');

  const prevSvc = {};
  const order = (svc) => (svc === 'gp_gateway' ? 0 : svc === 'swg_proxy' ? 1 : svc === 'gp_portal' ? 2 : 3);

  const visibleZone = (z) => state.region === 'all' || z.name === state.region;

  function barHtml() {
    const t = tenantsForSite();
    const fw = ngfwForSite();
    const scope = `${t.length} SASE · ${fw.length} NGFW`;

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

  function freshness() {
    if (state.error) return `<b style="color:var(--red)">${esc(state.error)}</b> — showing last known`;
    return '';
  }

  function ageSeconds(iso) {
    const t = Date.parse(String(iso).replace(/([+-]\d{2})$/, '$1:00'));
    return isFinite(t) ? Math.max(0, (Date.now() - t) / 1000) : 0;
  }

  function relStamp(iso) {
    const t = Date.parse(String(iso).replace(/([+-]\d{2})$/, '$1:00'));
    if (!isFinite(t)) return iso;
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return Math.round(s) + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return window.NMS.utils.fmtTs(new Date(t));
  }

  const cnt = (n, one, many) =>
    `<span class="topo-stat"><b>${n}</b>${esc(n === 1 ? one : (many || one + 's'))}</span>`;
  const cntHealth = (up, total, word) => total
    ? `<span class="topo-stat is-health"><span class="topo-dot ${up === total ? 'ok' : 'bad'}"></span>
         <b>${up}/${total}</b>${esc(word)}</span>`
    : '';
  const cnts = (...items) => `<div class="topo-stats">${items.filter(Boolean).join('')}</div>`;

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
    const mu = endCard('end-mu', 'gw', ICONS.mobile, 'Mobile Users', 'MU · three ways in', `
        <div class="topo-lane" id="ep-gp"><span class="topo-mini-dot" style="--topo-tone:var(--tc-gw)"></span>
          <span class="topo-lane-nm">GlobalProtect app</span><span class="topo-lane-l">L4</span></div>
        <div class="topo-lane" id="ep-pab"><span class="topo-mini-dot" style="--topo-tone:var(--tc-swg)"></span>
          <span class="topo-lane-nm">Prisma Browser</span><span class="topo-lane-l">L7</span></div>
        <div class="topo-lane" id="ep-pac"><span class="topo-mini-dot" style="--topo-tone:var(--tc-swg)"></span>
          <span class="topo-lane-nm">Browser + PAC</span><span class="topo-lane-l">L7</span></div>`,
        false, 'mu');

    const rnLane = (id, tone, name, tag, n) =>
      `<div class="topo-lane"${id ? ` id="${id}"` : ''}><span class="topo-mini-dot" style="--topo-tone:var(--tc-${tone})"></span>
         <span class="topo-lane-nm">${esc(name)}</span>${n === undefined ? '' : `<b>${n}</b>`}
         <span class="topo-lane-l">${esc(tag)}</span></div>`;

    const sites = c.rnSites || [];
    const shownSites = sites.slice(0, RN_SITE_ROWS);
    const siteRows = shownSites.map((x, i) =>
      `<div class="topo-lane" id="ep-rn-${i}" title="${esc(x.name + ' — onboarded in ' + x.zones.join(', '))}">
         <span class="topo-mini-dot" style="--topo-tone:var(--tc-rn)"></span>
         <span class="topo-lane-nm">${esc(x.name)}</span><span class="topo-lane-l">L3</span></div>`).join('') +
      (sites.length > shownSites.length
        ? `<div class="topo-lane is-more">+${sites.length - shownSites.length} more</div>` : '');

    const rn = (c.rnEgress || c.rnService)
      ? endCard('end-rn', 'rn', ICONS.branch, 'Remote Networks',
                sites.length ? 'RN · branch sites over IPsec' : 'RN · a branch subnet, not a user',
        sites.length ? siteRows : `
          ${rnLane('ep-rn', 'rn', 'Branch IPsec tunnel', 'L3')}
          ${rnLane('', 'rn', 'Tunnel endpoint', 'IN', c.rnService)}
          ${rnLane('', 'rn', 'Egress address', 'OUT', c.rnEgress)}
          ${c.rnPre ? rnLane('', 'pending', 'Pre-allocated', 'RSVD', c.rnPre) : ''}`, false, 'rn')
      : endCard('end-rn', 'pending', ICONS.branch, 'Remote Networks', 'RN · a branch subnet, not a user', `
          ${rnLane('', 'pending', 'Branch IPsec tunnel', 'L3')}
          <div class="topo-end-line"><span class="topo-tag pending">not configured</span></div>`, true, 'rn');

    return `<div class="topo-col topo-col-edge">${mu}${rn}</div>`;
  }

  function destColumn(m) {
    const ips = m.counts.egressIps;
    const rows = ips.map(x => `<span class="topo-ip">${esc(x.address)}
        <em>(${esc(x.zone)})</em></span>`).join('');
    const net = endCard('dst-net', 'ok', ICONS.globe, 'Internet & SaaS', 'egress from the fabric', `
        <div class="topo-end-line">Egress addresses <b>${ips.length}</b></div>
        <div class="topo-ips">${rows}</div>`, false, 'net');

    return `<div class="topo-col topo-col-dest">${net}</div>`;
  }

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

  const goneCards = (list) => (list || []).map(x =>
    `<span class="topo-node is-gone"><span class="topo-node-ip">${esc(x.address)}</span>
       <span class="topo-node-sub">withdrawn</span></span>`).join('');
  const goneCardsOf = (g) => goneCards(g.goneNodes);

  function rnGroup(z, g, gi) {
    const byAddr = new Map();
    g.nodes.forEach((n) => {
      const e = byAddr.get(n.address) || { node: n, roles: [] };
      if (n.addressType === 'active') e.node = n;
      if (e.roles.indexOf(n.addressType) < 0) e.roles.push(n.addressType);
      byAddr.set(n.address, e);
    });

    const allEndpoints = byAddr.size > 0 &&
      [...byAddr.values()].every(e => e.roles.indexOf('service_ip') >= 0);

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
    const gw = z.groups.find(g => g.svc === 'gp_gateway' && !g.absent);
    const swg = z.groups.find(g => g.svc === 'swg_proxy' && !g.absent);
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

    return `<div class="topo-priv-split">
        <div class="topo-half topo-pa ${scConns.length ? '' : 'is-pending'}" id="dst-sc">
          ${detailBtn('sc', '', 'Service Connection')}
          ${cardHead(ICONS.link, 'Service Connection', 'SC-CAN · IPsec into your network')}
          ${scBody}
        </div>
        ${ztnaLane(tenant)}
      </div>`;
  }

  const shownZones = (m) => state.planeOpen ? m.dataZones : m.dataZones.slice(0, 2);

  function planeFrame(m, tenant) {
    const open = state.planeOpen;
    const shown = shownZones(m);
    const hidden = m.dataZones.length - shown.length;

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

    return `<div class="topo-ctl topo-pa" id="ctl-strip">
        ${detailBtn('ctl', '', 'Control plane & shared services')}
        ${cardHead(ICONS.sliders, 'Control Plane', 'portals and auth · carries no user traffic')}
        <div class="topo-chips">${chips}</div>
      </div>`;
  }

  function canvasHtml(m) {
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
          <div><b>${t ? 'No answer from this SASE tenant yet' : 'No SASE tenant on this site yet'}</b>
          ${t ? 'Run its Infrastructure Test in <a href="settings?tab=devices">Configuration › Devices</a>.'
            : 'Add one in <a href="settings?tab=devices">Configuration › Devices</a>.'}</div>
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

  const SEARCH_FROM = 6;
  const PEER_ROWS = 8;
  const LAN_ROWS = 8;
  const ZONE_LANES = 8;
  const LANE_NODES = 4;
  const HOST_TRACKS = 2;
  const ROW_LINES = 6;
  const BUSY_LINKS = 12;

  const linksOf = (oid) => (state.links || []).filter(l => l.device === oid);
  const unusedTunnels = (d) => linksOf(d.oid).filter(l => l.tunnel_interface && !alive(l)
    && !(((d.interfaces || {}).list || []).find(i => i.name === l.tunnel_interface) || {}).zone);
  const unusedSet = (d) => new Set(unusedTunnels(d).map(l => l.tunnel_interface));
  const isFabric = (l) => l.kind === 'service_connection' || l.kind === 'remote_network';
  const fwName = (d) => d.name || d.target || 'unnamed';
  const fwByOid = (oid) => state.ngfw.find(x => x.oid === oid);
  const byText = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  const byFwName = (a, b) => byText(fwName(a), fwName(b));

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

  const TUNNEL_TONE = { up: 'ok', partial: 'warn', split: 'warn', down: 'bad', idle: 'off' };
  const tunnelTone = (t) => TUNNEL_TONE[t.state] || 'off';
  const tunnelWord = (t) => t.state === 'down' ? 'Down'
    : t.state === 'idle' ? 'Not established'
    : t.state === 'split' ? `Up on ${t.on} only`
    : t.state !== 'up' && t.state !== 'partial' ? 'State unknown'
    : t.total > 1 ? `Proxy ID ${t.up}/${t.total} up` : 'Up';
  const dot = (tone, tip) => `<span class="topo-dot ${tone}"${tip ? ` title="${esc(tip)}"` : ''}></span>`;
  const alive = (t) => t.state === 'up' || t.state === 'partial';

  function pairState(p) {
    const { a, b } = p;
    if (!b.state) return a;
    if (!a.state) return b;
    if (alive(a) !== alive(b)) return { state: 'split', on: (alive(a) ? a : b).device_name };
    if (alive(a)) return a.state === 'partial' ? a : b;
    return a.state === 'down' ? a : b;
  }
  const pairsHere = () => (state.pairs || []).filter(p => fwByOid(p.a.device) && fwByOid(p.b.device));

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
      bad('Unreachable');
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

  const tunnelsAt = (d, port) => linksOf(d.oid).filter(l => (l.interface || '') === port);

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
  const wanOf = (ports) => ports.outside.filter(i => i.name && i.ip && !/^loopback/.test(i.name));

  const pathsOf = (d) => d.paths || [];
  const routed = (d) => !!(d.routing || {}).collected;
  const behind = (d, port) => ((d.routing || {}).networks || {})[port] || { total: 0, list: [] };
  const ifaceOf = (d, name) => ((d.interfaces || {}).list || []).find(i => i.name === name) || {};
  const PATH_RANK = { active: 0, some: 1, standby: 2 };
  const pathWord = (p) => p.by === 'pbf' ? (p.state === 'some' ? 'Forwarding rule, some traffic' : 'Forwarding rule')
    : p.by === 'nat' ? 'From the NAT rule' : p.state === 'standby' ? 'Standby route' : 'Default route';
  const natWord = (n) => !n ? '' : n.kind === 'none' ? 'No NAT' : 'NAT ' + (n.addresses || []).join(', ');

  const gwRouter = (d, g) => g.tunnel_interface ? ifaceOf(d, g.tunnel_interface).router || '' : g.tunnel_mode ? ifaceOf(d, g.interface).router || '' : null;
  const bare = (ip) => (ip || '').split('/')[0];
  const defaultWays = (d, router) => {
    const out = new Map();
    const defs = ((d.routing || {}).defaults || []);
    const walk = (r, on, seen) => {
      if (seen.length > 4 || seen.indexOf(r) >= 0) return;
      defs.filter(x => (x.router || '') === r).forEach((x) => {
        const live = on && !!x.active;
        if (x.next_router) { walk(x.next_router, live, seen.concat(r)); return; }
        if (!x.interface) return;
        const had = out.get(x.interface);
        if (!had || (live && !had.active)) out.set(x.interface, { active: live });
      });
    };
    walk(router, true, []);
    return out;
  };
  const addressesOf = (i) => (i.addresses || []).length ? i.addresses : i.ip ? [i.ip] : [];

  function tracksOf(g) {
    const inside = (g.reach || {}).inside || [];
    const ports = inside.filter(i => !i.tunnel), vpn = inside.filter(i => i.tunnel);
    return (ports.length > HOST_TRACKS ? [ports] : ports.map(p => [p])).map((list, n) => ({ key: 'lan' + n, to: 'nf-hosts', list }))
      .concat(vpn.length ? { key: 'vpn', to: 'nf-sites', list: vpn } : []);
  }
  const networksIn = (track) => track.list.reduce((n, i) => n + i.total, 0);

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
  const gpUsers = (d) => {
    const n = (d.health || {}).gp_users;
    return (d.gp || {}).collected && known(n) && (n || hasGp(d)) ? n : null;
  };

  const STATE_RANK = { down: 0, split: 1, partial: 1, up: 2, idle: 3 };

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

  function sumState(list) {
    const bad = list.some(t => t.state === 'down');
    if (list.some(alive)) return bad || list.some(t => t.state === 'partial' || t.state === 'split') ? 'partial' : 'up';
    return list.some(t => t.state === 'split') ? 'partial' : bad ? 'down'
         : list.some(t => t.state === 'idle') ? 'idle' : '';
  }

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

  const stepNode = ([det, key], tone, cls, name, sub, tip, icon) => `<button class="topo-node ${cls}" type="button" data-det="${det}" data-detk="${esc(key)}"
        style="--topo-tone:var(--tc-${tone})" title="${esc(tip)}">${icon ? `<svg class="nf-ic" viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>` : ''}
      <span class="topo-node-ip">${esc(name)}</span><span class="topo-node-sub">${esc(sub)}</span></button>`;

  const publishedTip = (p, to) => [`${p.address} → ${to}`].concat((p.rules || []).map(r => `${r.rule}: ${[r.service || 'any', r.port].filter(Boolean).join(' → ')}`)).join('\n');

  const STAGES = [
    { key: 'in',  name: 'Ingress',           sub: 'source zone · interface' },
    { key: 'rt',  name: 'Forwarding lookup', sub: 'route · PBF' },
    { key: 'nt',  name: 'NAT policy',        sub: 'SNAT · DNAT re-route' },
    { key: 'pl',  name: 'Security policy',   sub: 'zone → zone' },
    { key: 'out', name: 'Egress',            sub: 'destination zone · interface' },
  ];
  const PIPE_COLS = STAGES.map(s => s.key);
  const PIPE_NODES = 12;
  const NF_ICONS = {
    policy: '<path d="M12 3l7.5 3v5.5c0 4.6-3.1 8.3-7.5 9.5-4.4-1.2-7.5-4.9-7.5-9.5V6z"/><path d="m8.8 12 2.2 2.2 4.2-4.4"/>',
    nat:    '<path d="M4 8h13"/><path d="m14 4.5 3.5 3.5-3.5 3.5"/><path d="M20 16H7"/><path d="m10 12.5-3.5 3.5 3.5 3.5"/>',
    dnat:   '<path d="M4 12h12"/><path d="m12 7 5 5-5 5"/><path d="M20 5v14"/>',
    none:   '<path d="M5 12h14"/>',
    route:  '<circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="6" r="2.2"/><path d="M8 18h4a4 4 0 0 0 4-4v-6"/>',
    lock:   '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  };
  const SOURCES = {
    gp:   { kind: 'mu',     tone: 'gw', label: 'Mobile users',  start: () => 'nf-app' },
    lan:  { kind: 'egress', tone: 'ok', label: 'Internal users' },
    site: { kind: 'rn',     tone: 'rn', label: 'Remote sites',  start: () => 'nf-rs-0' },
    net:  { kind: 'sc',     tone: 'sc', label: 'Inbound',       start: () => 'nf-wan-0' },
  };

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
      if (!ins.zone || !leg.out.zone) return;
      const pl = node('pl', (ins.zone || '?') + '>' + (leg.out.zone || '?'), () => ({ from: ins.zone, to: leg.out.zone }));
      const steps = [ins, leg.rt, leg.nt, pl, leg.out];
      const key = src + '|' + steps.map(s => s.id).join('>') + '>' + leg.dest;
      const down = (lane && lane.down) || ins.down || leg.out.down;
      const kind = dead ? 'pending' : down ? 'down' : leg.state === 'standby' ? 'pending' : SOURCES[src].kind;
      if (seen.has(key)) {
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

    const vpn = linksOf(d.oid).filter(l => l.tunnel_interface && !gone.has(l.tunnel_interface)).map(l => ({ tunnel: l.tunnel_interface, to: l.interface, link: l }));
    const routedVpn = vpn.filter(v => behind(d, v.tunnel).total > 0);

    lanes.gateways.forEach((lane) => {
      const p = lane.ports[0];
      const ins = node('in', 'gp|' + lane.name, () => ({ kind: 'gp', lane, port: p, zone: zoneOf(lane.tunnel) || zoneOf(p.name), down: lane.down }));
      ins.tags.add('src-gp').add(lane.id).add(ins.id);
      lanePaths(lane).concat(trackLegs(lane)).forEach(leg => flow('gp', lane, ins, leg));
    });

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
        lanePaths(lane).concat(src === 'lan' ? toSites : []).forEach(leg => flow(src, lane, ins, leg));
      });
    });

    if (vpn.length) {
      const ins = tunnelNode('in', vpn) || null;
      const insList = ins ? [ins] : vpn.map(v => markDown(oneTunnel('in', v.tunnel, v.to)));
      const insides = [...new Set(lanes.lans.reduce((a, l) => a.concat(l.ports.map(p => p.name)), []))].filter(n => !isTunnel(n));
      const wans = ((d.interfaces || {}).list || []).filter(i => OUTSIDE_ROLES.indexOf(i.role) >= 0 && i.zone && i.ip && !/^(tunnel|loopback)/.test(i.name));
      const snats = ((d.nat || {}).list || []).filter(r => !r.disabled && r.snat && !r.dnat);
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
        const ways = routed(d) ? defaultWays(d, router) : null;
        wans.forEach((w) => {
          const way = ways ? ways.get(w.name) : { active: true };
          if (!way) return;
          const r = snats.find(x => anyOr(x.from, i.zone) && anyOr(x.to, w.zone) && anyOr(x.destination, 'any')
            && (!x.interface || x.interface === 'any' || x.interface === w.name) && fromSites(x.source));
          if (!r) return;
          const rt = node('rt', 'rt|' + router, () => ({ kind: 'route', router, hops: new Set(), by: new Set(), online: [] }));
          rt.by.add('nat');
          const addresses = (r.snat.addresses || []).length ? r.snat.addresses : [bare(w.ip)];
          flow('site', null, i, { rt, out: markDown(portNode('out', w.name)), nt: natNode({ rule: r.name, kind: r.snat.kind || 'interface', addresses }),
                                  dest: 'nf-net', state: way.active ? 'active' : 'standby' });
        });
      });
    }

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
    return wrap(stepNode(det, 'portal', cls('nf-gate is-policy'), `${n.from || '?'} → ${n.to || '?'}`, 'Security policy',
      ['Security policy lookup', `From zone ${n.from || 'not known'}`, `To zone ${n.to || 'not known'} (after NAT)`,
       'Matched on the original addresses. App-ID and content inspection run under the rule it allows.'].join('\n'), NF_ICONS.policy));
  }

  const OUTSIDE_ROLES = ['wan', 'edge'];
  const DIR_KEYS = ['dir-out', 'dir-in', 'dir-ew', 'dir-ew'];
  const DIR_CHIPS = [['dir-out', 'Outbound'], ['dir-in', 'Inbound'], ['dir-ew', 'East-West']];
  const nfKey = () => state.nfDir && state.nfSrc ? state.nfDir + '|' + state.nfSrc : state.nfDir || state.nfSrc || '';
  function zoneView(d, pipe) {
    const ifaces = new Map(), zones = new Map(), gates = new Map();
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
    pipe.cols.in.forEach(n => n.kind === 'gp' && !n.flows.length && ifaceOfNode(n).tags.add('src-gp'));
    ifaces.forEach((i) => {
      const z = (i.side === 'left' ? 'L|' : 'R|') + (i.zone || '');
      if (!zones.has(z)) zones.set(z, { name: i.zone || '', side: i.side, list: [] });
      zones.get(z).list.push(i);
    });
    const rank = (z) => Math.min(...z.list.map(i => i.kind === 'gp' ? 0 : i.kind === 'tunnel' || i.kind === 'tunnels' ? 1 : 2));
    const left = [...zones.values()].filter(z => z.side === 'left').sort((x, y) => rank(x) - rank(y));
    const right = [...zones.values()].filter(z => z.side === 'right');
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
    gl.forEach((g) => {
      const k = DIR_KEYS[g.dir];
      g.flows.forEach(zf => [k, k + '|src-' + zf.f.src].forEach((t) => {
        zf.tags.push(t);
        [zf.a, zf.b, g].forEach(x => x.tags.add(t));
      }));
    });
    return { left, right, gates: gl, ifaces };
  }

  function gateHtml(d, g) {
    const standby = g.flows.every(x => x.f.state === 'standby');
    return `<button class="topo-node nf-gw ${standby ? 'is-standby' : ''}" type="button" id="${g.id}" data-hl="${g.id}" data-tags="${esc([...g.tags].join(' '))}"
        data-rules="${esc((g.from || '?') + '>' + (g.to || '?'))}" style="--topo-tone:var(--tc-portal)">
        <svg class="nf-ic" viewBox="0 0 24 24" aria-hidden="true">${NF_ICONS.policy}</svg>
        <span class="nf-gw-z">${g.dir === 1
          ? `<b>${esc(g.to || 'unknown')}</b><i>←</i><b>${esc(g.from || '?')}</b>` : `<b>${esc(g.from || '?')}</b><i>→</i><b>${esc(g.to || 'unknown')}</b>`}</span>
      </button>`;
  }

  const anyOf = (list, v) => !(list || []).length || list.indexOf('any') >= 0 || list.indexOf(v) >= 0;
  const RULE_TABS = [['security', 'Security'], ['nat', 'NAT'], ['pbf', 'Policy-based forwarding']];
  let rulesAt = null;

  function gateRules(d, g) {
    const A = g.from || '', B = g.to || '';
    const zoneOfIf = (n) => ifaceOf(d, n).zone || '';
    const used = { nat: new Set(), pbf: new Set() };
    g.nts.forEach(n => (n.rules ? [...n.rules] : []).forEach(r => used.nat.add(r)));
    g.rts.forEach(n => n.kind === 'pbf' && n.rule && used.pbf.add(n.rule));
    const dnat = [...g.nts].some(n => n.kind === 'dnat');
    const live = (r) => !r.disabled;

    const sec = (d.security || {}).list || [];
    const typed = (r) => r.rule_type === 'intrazone' ? A === B && anyOf(r.from, A)
      : r.rule_type === 'interzone' ? A !== B && anyOf(r.from, A) && anyOf(r.to, B)
      : anyOf(r.from, A) && anyOf(r.to, B);
    const security = sec.map(r => ({ r, hit: live(r) && typed(r) }));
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
    const negated = (on, html) => on ? `<span class="nfr-tag is-off">not</span> ${html}` : html;
    const kind = (r) => r.rule_type && r.rule_type !== 'universal' ? `<span class="nfr-tag">${esc(r.rule_type)}</span>` : '';
    const name = (x) => `<b>${esc(x.r.name || '—')}</b>${kind(x.r)}${x.r.builtin ? '<span class="nfr-tag">default</span>' : ''}${
      x.applied ? '<span class="nfr-tag is-applied">applied</span>' : ''}${x.r.disabled ? '<span class="nfr-tag is-off">disabled</span>' : ''}`;
    const row = (x, i, cells) => `<tr class="${x.hit ? 'is-hit' : 'is-dim'} ${x.applied ? 'is-applied' : ''}">
        <td class="nfr-n">${x.r.builtin ? '' : i + 1}</td><td>${name(x)}</td>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
    const head = (cols) => `<thead><tr><th class="nfr-n">#</th><th>Name</th>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead>`;
    if (tab === 'security') {
      return `<table class="nfr-t">${head(['From', 'To', 'Source', 'Destination', 'Application', 'Service', 'Action'])}<tbody>${rows.map((x, i) => row(x, i, [
        list(x.r.from), x.r.rule_type === 'intrazone' ? '<span class="nfr-any">same zone</span>' : list(x.r.to),
        negated(x.r.negate_source, list(x.r.source, true)), negated(x.r.negate_destination, list(x.r.destination, true)), list(x.r.application), list(x.r.service),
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
    const partial = block.incomplete ? `<div class="nfr-cut is-warn">The firewall's answer was larger than the stored limit (512 KB),
        so ${(block.list || []).length ? 'only the start of this rulebase was read' : 'this rulebase could not be read'}. Narrow the endpoint, or collect it over the XML API, which is read entry by entry.</div>` : '';
    if (!rows.length) return partial || '<div class="nfr-empty">No rules in this rulebase.</div>';
    const kept = (block.list || []).length;
    const cut = (block.total || 0) <= kept ? ''
      : kept ? `<div class="nfr-cut">Showing the first ${num(kept)} of ${num(block.total)} rules: the rest did not fit with this site's topology.</div>`
      : `<div class="nfr-cut">This rulebase (${num(block.total)} rules) is too large to carry with this site's topology; only the built-in defaults are shown.</div>`;
    return partial + rulesTable(d, tab, rows) + cut;
  }

  function openRules(pair, tab) {
    const d = focused();
    if (!d || (rulesAt && rulesAt.oid !== d.oid && tab)) { closeRules(); return; }
    const view = zoneView(d, pipeOf(d, lanesOf(d, portsOf(d))));
    const g = view.gates.find(x => (x.from || '?') + '>' + (x.to || '?') === pair);
    if (!g) { closeRules(); return; }
    const sets = gateRules(d, g);
    const first = tab || RULE_TABS.map(t => t[0]).find(k => (d[k] || {}).collected) || 'security';
    rulesAt = { kind: 'rules', oid: d.oid, pair, tab: first };
    const count = (k) => {
      const all = sets[k].filter(x => !x.r.builtin).length, hit = sets[k].filter(x => x.hit && !x.r.builtin).length;
      return (d[k] || {}).collected ? `<em>${hit}/${all}</em>` : '<em class="is-none">—</em>';
    };
    const label = g.dir === 1 ? `${esc(g.to || 'unknown')} <i>←</i> ${esc(g.from || '?')}` : `${esc(g.from || '?')} <i>→</i> ${esc(g.to || 'unknown')}`;
    const el = dialogShell();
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

  function dialogShell() {
    let el = document.getElementById('nfRules');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'nfRules';
    el.className = 'modal-overlay nfr-overlay';
    document.body.appendChild(el);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && rulesAt) { e.stopPropagation(); closeRules(); }
    }, true);
    el.addEventListener('click', (e) => {
      if (e.target === el || e.target.closest('.nfr-close')) { closeRules(); return; }
      const t = e.target.closest('[data-nfr-tab]');
      if (!t || !rulesAt) return;
      if (rulesAt.kind === 'routes') openRoutes(rulesAt.names, t.dataset.nfrTab);
      else openRules(rulesAt.pair, t.dataset.nfrTab);
    });
    return el;
  }

  const PROTO_WORD = { connected: 'Connected', static: 'Static', bgp: 'BGP', ospf: 'OSPF', rip: 'RIP' };
  const protoOf = (r) => PROTO_WORD[r.protocol] ? r.protocol : 'other';
  const prefixLen = (dst) => +(String(dst).split('/')[1] || 32);

  function openRoutes(names, tab) {
    const d = focused();
    if (!d || !names.length) return;
    if (rulesAt && rulesAt.oid !== d.oid && tab) { closeRules(); return; }
    const routing = d.routing || {};
    const table = routing.routes || {};
    const many = names.length > 1;
    const rows = [];
    let total = 0, kept = 0;
    names.forEach((n) => {
      const block = table[n] || { total: 0, list: [] };
      total += block.total || 0;
      kept += (block.list || []).length;
      (block.list || []).forEach(r => rows.push(Object.assign({ iface: n }, r)));
    });
    rows.sort((a, b) => (b.destination === '0.0.0.0/0') - (a.destination === '0.0.0.0/0')
      || (b.active === true) - (a.active === true) || prefixLen(b.destination) - prefixLen(a.destination));
    const kinds = ['all'].concat(Object.keys(PROTO_WORD).concat('other').filter(k => rows.some(r => protoOf(r) === k)));
    const on = kinds.indexOf(tab) >= 0 ? tab : 'all';
    rulesAt = { kind: 'routes', oid: d.oid, names, tab: on };
    const shown = rows.filter(r => on === 'all' || protoOf(r) === on);

    const port = ifaceOf(d, names[0]);
    const title = many ? plural(names.length, 'interface') : names[0];
    const sub = many ? names.join(', ')
      : [port.zone && 'zone ' + port.zone, port.router && 'router ' + port.router, addressesOf(port).join(', ')].filter(Boolean).join(' · ');
    const head = `<thead><tr>${many ? '<th>Interface</th>' : ''}<th>Destination</th><th>Protocol</th><th>Next hop</th><th>Metric</th><th>Router</th><th>State</th></tr></thead>`;
    const row = (r) => `<tr class="${r.active ? 'is-hit' : 'is-dim'}">${many ? `<td><span class="mono">${esc(r.iface)}</span></td>` : ''}
        <td><b class="mono">${esc(r.destination)}</b>${r.destination === '0.0.0.0/0' ? '<span class="nfr-tag">default</span>' : ''}</td>
        <td><span class="nfr-proto is-${protoOf(r)}">${esc(PROTO_WORD[r.protocol] || r.protocol || '—')}</span></td>
        <td>${r.protocol === 'connected' ? '<span class="nfr-any">directly connected</span>'
          : r.nexthop ? `<span class="mono">${esc(r.nexthop)}</span>` : '<span class="nfr-any">—</span>'}</td>
        <td>${r.metric === undefined ? '<span class="nfr-any">—</span>' : esc(String(r.metric))}</td><td>${esc(r.router || '—')}</td>
        <td>${r.active ? '<span class="nfr-act is-allow">in use</span>' : '<span class="nfr-act is-off">not in use</span>'}</td></tr>`;
    let body;
    if (!routing.collected) {
      body = `<div class="nfr-empty">The routing table is not collected for this firewall.
        Add <span class="mono">&lt;show&gt;&lt;routing&gt;&lt;route&gt;</span> (or the advanced-routing one) as an operational command in <a href="settings?tab=api-connector">API Connector</a>.</div>`;
    } else if (!routing.routes) {
      body = '<div class="nfr-empty">This firewall\'s routes were read before the routing view existed: they appear at the next topology refresh.</div>';
    } else if (!rows.length) {
      body = `<div class="nfr-empty">No route leaves by ${many ? 'these interfaces' : esc(names[0])}.</div>`;
    } else {
      body = `<table class="nfr-t nfr-routes">${head}<tbody>${shown.map(row).join('')}</tbody></table>`
        + (total > kept ? `<div class="nfr-cut">Showing ${num(kept)} of ${num(total)} routes: the rest did not fit with this site's topology.</div>` : '');
    }
    const count = (k) => `<em>${(k === 'all' ? rows : rows.filter(r => protoOf(r) === k)).length}</em>`;
    const el = dialogShell();
    el.innerHTML = `<div class="modal nfr" role="dialog" aria-modal="true" aria-label="Routes by this interface">
        <div class="modal-header">
          <div class="nfr-h">
            <svg class="nfr-ic" viewBox="0 0 24 24" aria-hidden="true">${NF_ICONS.route}</svg>
            <span class="nfr-zones">${esc(title)}</span>
            <span class="nfr-fw">${esc([sub, fwName(d), routing.collected_at && 'read ' + relStamp(routing.collected_at)].filter(Boolean).join(' · '))}</span>
          </div>
          <button class="modal-close nfr-close" type="button" aria-label="Close">✕</button>
        </div>
        ${rows.length > 0 ? `<div class="nfr-tabs" role="tablist">${kinds.map(k => `<button type="button" role="tab" class="nfr-tab ${k === on ? 'on' : ''}"
            aria-selected="${k === on}" data-nfr-tab="${k}">${k === 'all' ? 'All' : PROTO_WORD[k] || 'Other'} ${count(k)}</button>`).join('')}</div>` : ''}
        <div class="modal-body nfr-body">${body}</div>
      </div>`;
    requestAnimationFrame(() => el.classList.add('visible'));
  }

  function closeRules() {
    rulesAt = null;
    const el = document.getElementById('nfRules');
    if (el) el.classList.remove('visible');
  }

  const IF_ICONS = {
    port:   '<rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="M8 18v-3.2h8V18"/><path d="M8.5 6v2.6M11 6v2.6M13.5 6v2.6M16 6v2.6"/>',
    tunnel: '<path d="M3 17V11a9 9 0 0 1 18 0v6"/><path d="M7 17v-5a5 5 0 0 1 10 0v5"/><path d="M2 17h20"/>',
  };
  const shortIf = (name) => String(name || '').replace(/^ethernet/, 'eth');
  const mbps = (v) => !known(v) || !+v ? '' : +v >= 1000 ? (+v / 1000) + ' Gbps' : v + ' Mbps';
  const monoIps = (html) => html.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?\b/g, m => `<span class="mono">${m}</span>`);

  function railNode(d, n) {
    const outer = (t) => (linksOf(d.oid).find(l => l.tunnel_interface === t) || {}).interface || '';
    let name, via = '', info = '', icon = 'tunnel', tone, tip;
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
      name = n.tunnel; via = n.port || outer(n.tunnel); tone = 'rn';
      info = vpn ? [vpn.tunnel || vpn.label, tunnelWord(vpn)].filter(Boolean).join(' · ') : 'IPSec';
      tip = [vpn && `${vpn.tunnel || vpn.label} · ${tunnelWord(vpn)}`, vpn && vpn.peer && 'Peer ' + vpn.peer, `${n.tunnel} over ${via || 'a port not known'}`];
    } else if (n.kind === 'tunnels') {
      const over = [...new Set(n.list.map(i => outer(i.tunnel)).filter(Boolean))];
      const links = n.list.map(i => linksOf(d.oid).find(l => l.tunnel_interface === i.tunnel)).filter(Boolean);
      name = plural(n.list.length, 'tunnel'); via = over.length === 1 ? over[0] : ''; tone = 'rn';
      info = links.length ? `${links.filter(alive).length}/${links.length} up · IPSec` : 'IPSec';
      tip = n.list.map((i) => {
        const l = links.find(x => x.tunnel_interface === i.tunnel);
        return `${i.tunnel}${outer(i.tunnel) ? ' (' + outer(i.tunnel) + ')' : ''}${l ? ' · ' + (l.tunnel || l.label) + ' · ' + tunnelWord(l) : ''}`;
      });
    } else {
      name = 'not routed'; icon = 'port'; tone = 'other';
    }
    const standby = allStandby(n);
    const names = n.kind === 'port' ? [n.name] : n.kind === 'tunnel' ? [n.tunnel] : n.kind === 'tunnels' ? n.list.map(i => i.tunnel)
      : n.kind === 'gp' ? [n.lane.tunnel || n.port.name] : [];
    return `<button class="nf-if is-${n.side} ${n.down ? 'is-down' : ''} ${standby ? 'is-standby' : ''}" type="button" id="${n.id}" data-hl="${n.id}"
        data-tags="${esc([...n.tags].join(' '))}" ${names.length ? `data-routes="${esc(names.join(','))}"` : ''} style="--topo-tone:var(--tc-${n.down ? 'bad' : tone})">
        <svg class="nf-if-ic" viewBox="0 0 24 24" aria-hidden="true">${IF_ICONS[icon]}</svg>
        <span class="nf-if-nm">${esc(shortIf(name))}${via ? ` <em>(${esc(shortIf(via))})</em>` : ''}</span>
        <span class="nf-if-st"></span>
        ${info ? `<span class="nf-if-info">${monoIps(esc(info))}</span>` : ''}
      </button>`;
  }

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

  function insideCard(d, view) {
    const lan = view.left.filter(z => z.list.some(i => i.kind === 'port' || i.kind === 'unrouted'));
    if (!lan.length) {
      return (d.collection || {}).streams ? endCard('nf-in', 'pending', ICONS.lan, 'Internal Network', 'inside zones',
        pendingTag((d.interfaces || {}).collected ? 'no inside interface' : 'not collected'), true) : '';
    }
    return endCard('nf-in', 'ok', ICONS.lan, 'Internal Network', 'users and servers inside', lan.map((z) => {
      return `<div class="topo-lane" id="nf-zr-${esc(z.name)}" data-hl="zone-${esc(z.name)}">
          <span class="topo-mini-dot"></span><span class="topo-lane-nm">${esc(z.name || 'not known')}</span>
          <span class="topo-lane-l">zone</span></div>`;
    }).join(''));
  }

  function egressIps(d) {
    const out = new Map();
    pathsOf(d).filter(p => !p.tunnel && p.state !== 'standby').forEach((p) => {
      const own = addressesOf(ifaceOf(d, p.to)).map(bare).filter(a => ipNum(a) !== null);
      const nat = p.nat && p.nat.kind !== 'none' && (p.nat.addresses || []).length ? p.nat : null;
      (nat ? nat.addresses : own.slice(0, 1)).forEach((a) => {
        const ip = ipNum(bare(a)) !== null ? bare(a) : nat && nat.kind === 'interface' ? own[0] : null;
        if (ip && !out.has(ip)) out.set(ip, p.to);
      });
    });
    return [...out];
  }

  function internetCard(d, wan) {
    if (!wan.length) return endCard('nf-net', 'pending', ICONS.globe, 'Internet & SaaS', 'out to it · in from it by DNAT', pendingTag('no WAN interface'), true);
    const leaves = egressIps(d);
    const zones = new Map();
    wan.forEach(i => (zones.get(i.zone || '') || zones.set(i.zone || '', []).get(i.zone || '')).push(i));
    return endCard('nf-net', 'ok', ICONS.globe, 'Internet & SaaS', 'out to it · in from it by DNAT', [...zones].map(([z, ports]) => {
      const down = ports.every(portDown);
      return `<div class="topo-lane ${down ? 'is-down' : ''}" data-hl="zone-${esc(z)}" ${down ? 'style="--topo-tone:var(--tc-bad)"' : ''}>
          <span class="topo-mini-dot"></span><span class="topo-lane-nm">${esc(z || 'no zone')}</span>
          <span class="topo-lane-l">zone</span></div>`;
    }).join('') + (leaves.length ? `<div class="topo-end-line">Egress addresses <b>${leaves.length}</b></div>
        <div class="topo-ips">${leaves.map(([a, port]) => `<span class="topo-ip">${esc(a)} <em>(${esc(port)})</em></span>`).join('')}</div>` : ''));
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

  function flowBody(d) {
    const ports = portsOf(d);
    const lanes = lanesOf(d, ports);
    const wan = wanOf(ports);
    const sites = Math.min(peersOf(d).length, PEER_ROWS);
    const pipe = pipeOf(d, lanes);
    const view = zoneView(d, pipe);
    const railRows = (list) => list.reduce((n, z) => n + Math.min(z.list.length, PIPE_NODES) + 0.7, 0);
    const rows = Math.max(railRows(view.left), railRows(view.right), view.gates.length * 1.15 + new Set(view.gates.map(g => g.dir)).size * 0.5, 2);
    const tall = Math.max(400 + 56 * rows, 240 + 18 * (new Set(wan.map(i => i.zone)).size + Math.min(egressIps(d).length, 8)) + 27 * sites + 90, 520);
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
          ${internetCard(d, wan)}
        </div>
      </div>`;
  }

  function ngfwDeck() {
    const all = ngfwForSite();
    if (!all.length) {
      return `<div class="topo-stage topo-stage-ngfw"><div class="topo-msg">
          <div><b>No firewall on this site yet</b>
          Add one in <a href="settings?tab=devices">Configuration › Devices</a>.</div>
        </div></div>`;
    }

    const one = focused();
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

  function paintGrid() {
    const grid = document.getElementById('ngfwGrid');
    if (grid) grid.innerHTML = gridHtml();
  }

  const EASE = 'cubic-bezier(.22, .8, .26, 1)';
  const SLIDE_MS = 460;
  let siteScroll = 0;

  function openFirewall(oid) {
    const deck = document.getElementById('deck-ngfw');
    const before = document.getElementById('ngfwStage');
    if (!deck || !before) return;
    const ghost = before.querySelector('.nf-ghost');
    if (ghost) ghost.remove();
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
    fitNgfw();
    drawNgfwLinks();
    const next = document.getElementById(oid ? 'ngfwBack' : cardId);
    if (next) next.focus({ preventScroll: true });
    if (moving) slide(before, box, cardId, was, oldZoom);
  }

  function slide(before, box, cardId, was, oldZoom) {
    const stage = document.getElementById('ngfwStage');
    const at = stage.getBoundingClientRect();
    const newZoom = zoomOf(stage);
    const runs = [];
    const run = (el, frames, o) => runs.push(el.animate(frames, Object.assign({ easing: EASE, fill: 'both' }, o)));
    const away = (rect, hub, far, z) => {
      const x = rect.left + rect.width / 2 - hub.left - hub.width / 2;
      const y = rect.top + rect.height / 2 - hub.top - hub.height / 2;
      const n = Math.hypot(x, y) || 1;
      return `translate(${(x / n * far / z).toFixed(1)}px, ${(y / n * far / z).toFixed(1)}px)`;
    };
    const parts = (root) => [...root.querySelectorAll('.nf-card, .nf-box, .nf-flow > .topo-col > .topo-end')];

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
    const wires = document.getElementById('ngfwLinks');
    if (wires) wires.style.opacity = '0';

    Promise.all(runs.map(r => r.finished)).catch(() => {}).then(() => {
      ghost.remove();
      runs.forEach(r => r.cancel());
      drawNgfwLinks();
      const now = document.getElementById('ngfwLinks');
      if (!now) return;
      requestAnimationFrame(() => {
        drawNgfwLinks();
        now.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: EASE })
          .finished.catch(() => {}).then(() => { now.style.opacity = ''; });
        now.style.opacity = '1';
      });
    });
  }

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

  const deckBarHtml = () =>
    `<div class="topo-deck-bar" id="deckBar">${deckBtn(state.view === 'fabric' ? 'ngfw' : 'fabric')}</div>`;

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

  function tickRing() {
    const fills = document.querySelectorAll('.topo-ring .tr-fill');
    if (!fills.length) return;

    const elapsed = Date.now() - composeStart;
    const ceiling = state.answered ? 1 : 0.9;
    const pct = Math.min(ceiling, elapsed / COMPOSE_PACE_MS);
    const offset = (RING_C * (1 - pct)).toFixed(1);
    fills.forEach(f => f.setAttribute('stroke-dashoffset', offset));

    const pctHtml = Math.round(pct * 100) + '<small>%</small>';
    document.querySelectorAll('.topo-ring-pct').forEach(p => { p.innerHTML = pctHtml; });

    document.querySelectorAll('.topo-compose-stage').forEach((s) => {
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

    const scopeChosen = !!state.site;

    const composing = state.composing && scopeChosen;
    model = (scopeChosen && scoped.length) ? buildModel(scoped[0]) : null;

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

    decks.style.transition = animate ? '' : 'none';
    decks.style.transform = `translateY(${-i * 100}%)`;
    if (!animate) {
      void decks.offsetHeight;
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

    const deck = document.getElementById('deck-' + view);
    if (deck) {
      deck.classList.add('is-entering');
      setTimeout(() => deck.classList.remove('is-entering'), 900);
    }

    setTimeout(() => (view === 'fabric' ? drawLinks() : drawNgfwLinks(true)), 560);
  }

  function edgeSpecs(m) {
    const out = [];

    shownZones(m).forEach((z) => {
      const gwGroup = z.groups.findIndex(g => g.svc === 'gp_gateway' && !g.absent);
      const swgGroup = z.groups.findIndex(g => g.svc === 'swg_proxy' && !g.absent);

      z.groups.forEach((g, gi) => {
        const gid = 'svc-' + z.zi + '-' + gi;
        if (!g.nodes.length && !g.lbs.length) return;

        if (g.spec.flow === 'rn') {
          const rows = (m.counts.rnSites || []).slice(0, RN_SITE_ROWS)
            .map((x, i) => ({ x, i })).filter(r => r.x.zones.indexOf(z.name) >= 0);
          if (rows.length) rows.forEach(r => out.push({ from: 'ep-rn-' + r.i, to: gid, kind: 'rn', zone: z.name }));
          else out.push({ from: 'ep-rn', to: gid, kind: 'rn', zone: z.name });
        } else if (g.spec.flow === 'swg') {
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

      if (gwGroup >= 0 && swgGroup >= 0) {
        out.push({ from: 'svc-' + z.zi + '-' + gwGroup, to: 'svc-' + z.zi + '-' + swgGroup,
                   kind: 'chain', zone: z.name, short: true,
                   label: z.zi === 0 ? 'full tunnel → SWG' : '' });
      }

    });

    return out.concat(coarseEdges(m));
  }

  function coarseEdges(m) {
    const out = [];
    const scBuilt = (((m.tenant || {}).sc || {}).connections || []).some(c => c.linked);

    if (m.dataZones.length) {
      out.push({ from: 'plane-regions', to: 'dst-sc', kind: scBuilt ? 'sc' : 'pending', zone: 'all' });
      out.push({ from: 'plane-regions', to: 'dst-ztna', kind: 'pending', zone: 'all' });
    }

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
    if (state.view !== 'fabric') return;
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

  function rectReader(stage) {
    const origin = stage.getBoundingClientRect();
    const z = parseFloat(stage.style.zoom) || 1;
    return (el) => {
      const r = el.getBoundingClientRect();
      return { l: (r.left - origin.left) / z, r: (r.right - origin.left) / z, t: (r.top - origin.top) / z,
               b: (r.bottom - origin.top) / z, cx: (r.left + r.width / 2 - origin.left) / z,
               cy: (r.top + r.height / 2 - origin.top) / z };
    };
  }

  function fitDeck(deckId, stageId, on) {
    const deck = document.getElementById(deckId);
    const stage = document.getElementById(stageId);
    if (!deck || !stage) return;
    stage.style.zoom = '';
    if (!on || !deck.clientHeight) return;
    let f = 1;
    for (let k = 0; k < 4 && deck.scrollHeight > deck.clientHeight + 1 && f > 0.6; k++) {
      const over = deck.scrollHeight - deck.clientHeight;
      const shrinkable = stage.getBoundingClientRect().height;
      f = Math.max(0.6, f * (shrinkable - over - 2) / shrinkable);
      stage.style.zoom = f.toFixed(3);
    }
  }
  const fitFabric = () => fitDeck('deck-fabric', 'topoStage', !state.planeOpen);
  const fitNgfw = () => !document.querySelector('#ngfwStage .nf-ghost') && fitDeck('deck-ngfw', 'ngfwStage', !!focused());
  const zoomOf = (el) => parseFloat((el && el.style.zoom) || '') || 1;

  function paintInto(svg, drawn) {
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

    paths.forEach(({ path, spec, dim }, i) => {
      if (spec.kind === 'pending' && spec.label) label(svg, path, spec.label, dim);
      if (spec.kind === 'pending' || spec.kind === 'down' || spec.kind === 'attach') return;

      const len = path.getTotalLength();
      if (!len) return;
      const dur = Math.max(0.9, len / PX_PER_SEC);
      const count = spec.short ? 1 : Math.max(2, Math.round(len / 150));
      const d = path.getAttribute('d');
      for (let k = 0; k < count; k++) {
        const dot = document.createElementNS(NS, 'circle');
        dot.setAttribute('class', 'topo-dot kind-' + spec.kind + (dim ? ' is-dimmed' : ''));
        dot.setAttribute('r', '2.5');
        dot.setAttribute('cx', '0');
        dot.setAttribute('cy', '0');
        dot.dataset.fp = String(i);
        dot.style.offsetPath = `path('${d}')`;
        dot.style.animationDuration = dur.toFixed(2) + 's';
        dot.style.animationDelay = (-(dur / count) * k).toFixed(2) + 's';
        svg.appendChild(dot);
      }
    });
  }

  function ngfwEdgeSpecs() {
    const d = focused();
    if (!d) return [];
    const dead = unreachable(d) || isStandby(d);
    const out = [];
    const add = (from, to, kind, more) => out.push(Object.assign({ from, to, kind: dead ? 'pending' : kind }, more));
    const lanes = lanesOf(d, portsOf(d));

    if (((d.gp || {}).portals || []).length) add('nf-app', 'nf-mp', 'ctl');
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
    view.gates.forEach(g => g.flows.forEach((zf) => {
      [[zf.a, true], [zf.b, false]].forEach(([i, opens]) => {
        const left = i.side === 'left';
        if (opens) seg(i.entity, i.id, left ? ['r', 'l'] : ['l', 'r'], zf);
        else seg(i.id, i.entity, left ? ['l', 'r'] : ['r', 'l'], zf);
      });
    }));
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

  let lit = '';

  function drawNgfwLinks(refit) {
    if (state.view !== 'ngfw') return;
    const stage = document.getElementById('ngfwStage');
    const svg = document.getElementById('ngfwLinks');
    if (!stage || !svg) return;
    if (refit === true) fitNgfw();

    const rectOf = rectReader(stage);
    const drawn = [];
    const keys = (lit || nfKey()).split(' ').filter(Boolean);
    const hit = (list) => !keys.length || keys.some(k => list.indexOf(k) >= 0);
    stage.querySelectorAll('#nf-dp [data-tags]').forEach((el) => {
      el.classList.toggle('is-off', !hit(el.dataset.tags.split(' ')));
    });
    ngfwEdgeSpecs().forEach((spec) => {
      const a = document.getElementById(spec.from), b = document.getElementById(spec.to);
      if (!a || !b) return;
      const rect = (el) => {
        const r = rectOf(el), head = el.id !== 'nf-net' && el.querySelector('.topo-hd');
        return head ? Object.assign(r, { cy: rectOf(head).cy }) : r;
      };
      drawn.push({ spec, a: rect(a), b: rect(b), dim: !hit([spec.from, spec.to, spec.on].concat(spec.tags || [])) });
    });
    if (lit && drawn.every(x => x.dim)) drawn.forEach((x) => { x.dim = false; });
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

  function geometry(s, ra, rb) {
    if (s.sides) {
      const [fa, fb] = s.sides;
      const p1 = { x: fa === 'r' ? ra.r : ra.l, y: ra.cy }, p2 = { x: fb === 'l' ? rb.l : rb.r, y: rb.cy };
      const k1 = fa === 'r' ? 1 : -1, k2 = fb === 'l' ? -1 : 1;
      const dx = Math.max(24, Math.min(140, Math.abs(p2.x - p1.x) * 0.45));
      return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${(p1.x + k1 * dx).toFixed(1)} ${p1.y.toFixed(1)}, ` +
             `${(p2.x + k2 * dx).toFixed(1)} ${p2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    if (s.enter === 'right') {
      const chanX = Math.max(ra.r, rb.r) + 18;
      return roundedPath([{ x: ra.r, y: ra.cy }, { x: chanX, y: ra.cy },
                          { x: chanX, y: rb.cy }, { x: rb.r, y: rb.cy }], 12);
    }

    if (s.route !== undefined) {
      const i = s.route;
      const laneY = ra.b + 16 + i * 9;
      const chanX = rb.l - 9 - i * 4;
      return roundedPath([{ x: ra.cx, y: ra.b }, { x: ra.cx, y: laneY }, { x: chanX, y: laneY },
                          { x: chanX, y: rb.cy }, { x: rb.l, y: rb.cy }], 14);
    }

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

  function drawer(title, html) {
    state.selected = null;
    document.getElementById('topoDrawerT').textContent = title;
    document.getElementById('topoDrawerB').innerHTML = html;
    document.getElementById('topoDrawer').classList.add('open');
    document.querySelectorAll('.topo-node.selected').forEach(el => el.classList.remove('selected'));
  }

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

    const same = g.nodes.concat(g.lbs, g.aux).filter(x => x.address === n.address);
    const roles = same.map(x => ADDR_LABEL[x.addressType] || x.addressType)
                      .filter((v, i, a) => a.indexOf(v) === i).join(' · ');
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
      if (!state.site) state.view = 'fabric';
      state.tenants = [];
      state.ngfw = [];
      state.sources = {};
      state.generatedAt = '';
      pendingSince = 0;
      state.error = '';
      clearTimeout(pendingTimer);
      if (state.site) startComposing();
      render();
      load();
    });
  }

  function wire() {
    document.getElementById('planeToggle')?.addEventListener('click', () => {
      state.planeOpen = !state.planeOpen;
      try { localStorage.setItem('topo.plane', state.planeOpen ? 'open' : 'closed'); } catch (_) {  }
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
      const routes = e.target.closest('[data-routes]');
      if (routes) { openRoutes(routes.dataset.routes.split(',')); return; }
      const det = e.target.closest('[data-det]');
      if (det) { openDetail(det.dataset.det, det.dataset.detk); return; }

      const n = e.target.closest('.topo-node[data-node]');
      if (n) { openDetail('node', n.dataset.node); return; }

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

      closeDrawer();
    });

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
        const line = id && ngfwEdgeSpecs().some(s => [s.from, s.to, s.on].indexOf(id) >= 0);
        point(!on ? '' : line ? id : (on.closest('.topo-end') || on).id);
      });
      canvas.addEventListener('pointerleave', () => point(''));
    }

    const x = document.getElementById('topoDrawerX');
    if (x) x.addEventListener('click', closeDrawer);
  }

  async function load() {
    let settled = false;

    try {
      const r = await fetch('/api/topology?site=' + encodeURIComponent(state.site),
                            { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (r.status === 401) { location.href = '/'; return; }
      const d = await r.json();

      if (d.sase || d.ngfw) {
        state.tenants = (d.sase && Array.isArray(d.sase.tenants)) ? d.sase.tenants : [];
        state.ngfw = (d.ngfw && Array.isArray(d.ngfw.devices)) ? d.ngfw.devices : [];
        state.links = (d.ngfw && Array.isArray(d.ngfw.links)) ? d.ngfw.links : [];
        state.pairs = (d.ngfw && Array.isArray(d.ngfw.pairs)) ? d.ngfw.pairs : [];
        state.siteList = Array.isArray(d.sites) ? d.sites : [];
        window.NMS.utils.siteScope.publish(state.siteList);
        state.sources = d.sources || {};
      }
      state.generatedAt = d.generated_at || '';
      state.pending = !!d.pending;
      state.error = '';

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
        if (!haveData && state.site && !state.booting) startComposing();

        if (!pendingSince) pendingSince = Date.now();

        if (Date.now() - pendingSince < COMPOSE_TIMEOUT_MS) {
          clearTimeout(pendingTimer);
          pendingTimer = setTimeout(load, PENDING_RETRY_MS);
        } else {
          state.pending = false;
          state.error = 'topologyd did not answer';
          pendingSince = 0;
          settled = true;
        }
      } else {
        pendingSince = 0;
        state.answered = true;
        settled = true;
      }

      try {
        const lr = await fetch('/api/status/devices', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (lr.ok) state.layers = (await lr.json()) || {};
      } catch (_) {  }
    } catch (e) {
      state.error = e.message || 'load failed';
      state.booting = false;
      settled = true;
    }

    const draw = render;

    if (settled && state.composing) {
      finishComposing(draw);
    } else if (state.composing) {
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
