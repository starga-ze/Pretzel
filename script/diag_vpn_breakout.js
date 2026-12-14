(async () => {
  const NAME = /sherpain|global-hq/i;
  const m = await (await fetch('/api/topology?site=', { credentials: 'same-origin' })).json();
  const ipNum = (s) => { const p = String(s || '').split('/')[0].split('.'); return p.length === 4 && p.every(x => x !== '' && +x >= 0 && +x <= 255) ? p.reduce((a, x) => a * 256 + +x, 0) : null; };
  const inCidr = (ip, cidr) => { const [n, b] = String(cidr || '').split('/'); const a = ipNum(ip), c = ipNum(n), k = b === undefined ? 32 : +b; if (a === null || c === null || !(k >= 0 && k <= 32)) return false; const sz = 2 ** (32 - k); return Math.floor(a / sz) === Math.floor(c / sz); };
  const anyOr = (l, v) => !(l || []).length || l.includes('any') || l.includes(v);
  const devs = (m.ngfw && m.ngfw.devices) || [], links = (m.ngfw && m.ngfw.links) || [];
  if (m.pending) console.warn('model still composing; run again in a few seconds');
  devs.filter(d => NAME.test(d.name || d.target || '')).forEach((d) => {
    const ifs = (d.interfaces || {}).list || [], iface = (n) => ifs.find(i => i.name === n) || {};
    const tun = links.filter(l => l.device === d.oid && l.tunnel_interface).map(l => l.tunnel_interface);
    const nets = (d.routing || {}).networks || {};
    console.group('%c' + (d.name || d.target), 'font-weight:bold');
    console.log('tunnels', tun.length, tun.slice(0, 10).map(t => `${t} zone=${iface(t).zone || '-'} router=${iface(t).router || '-'} behind=${(nets[t] || {}).total || 0}`));
    const zones = [...new Set(tun.map(t => iface(t).zone || ''))];
    console.log('tunnel zones', zones, zones.length > 1 && tun.length > 2 ? '<-- mixed zones: grouped node has no zone, flow dropped' : '');
    const siteNets = tun.reduce((a, t) => a.concat((nets[t] || {}).list || []), []);
    console.log('site networks (routes via tunnels)', siteNets.length, siteNets.slice(0, 10));
    console.log('routing collected', !!(d.routing || {}).collected, 'defaults', (d.routing || {}).defaults);
    const wans = ifs.filter(i => ['wan', 'edge'].includes(i.role) && i.zone && i.ip && !/^(tunnel|loopback)/.test(i.name));
    console.log('WAN ports', wans.map(w => `${w.name} zone=${w.zone} router=${w.router}`));
    const z = zones[0] || '';
    const snats = ((d.nat || {}).list || []).filter(r => !r.disabled && r.snat && !r.dnat);
    console.table(snats.map(r => ({
      rule: r.name, from: (r.from || []).join(','), to: (r.to || []).join(','), source: (r.source || []).join(',').slice(0, 80),
      dst_any: anyOr(r.destination, 'any'), iface: r.interface || '',
      from_ok: anyOr(r.from, z),
      to_wan: wans.filter(w => anyOr(r.to, w.zone)).map(w => w.name).join(','),
      source_covers_sites: anyOr(r.source, 'any') || (r.source || []).some(a => siteNets.some(n => inCidr(String(a).split('/')[0], n) || inCidr(String(n).split('/')[0], a))),
    })));
    console.groupEnd();
  });
})();
