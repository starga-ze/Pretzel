(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const page = (section, id, label) => ({ id, label, section, tabs: [{ id, label }] });
  const SETTINGS_GROUPS = [
    page('infra',  'sites',         'Sites'),
    page('infra',  'devices',       'Devices'),
    page('infra',  'api-key',       'API Credentials'),
    page('infra',  'api-endpoint',  'API Endpoint'),
    page('infra',  'api-connector', 'API Connector'),
    page('ai',     'ai-provider',   'AI Provider'),
    page('ai',     'ai-route',      'AI Route'),
    page('system', 'user',          'User Management'),
    { id: 'system-operation', label: 'System Operation', staging: false, tabs: [
        { id: 'operation',    label: 'System Operation' } ] },
  ];

  const SETTINGS_SECTIONS = { infra: 'Infrastructure', ai: 'AI', system: 'System' };

  const SETTINGS_TABS = SETTINGS_GROUPS.reduce((acc, g) => acc.concat(g.tabs), []);
  window.NMS = window.NMS || {};
  window.NMS.settingsDefaultTab = SETTINGS_TABS[0].id;
  const groupOfTab = (tabId) =>
    SETTINGS_GROUPS.find(g => g.tabs.some(t => t.id === tabId)) || SETTINGS_GROUPS[0];

  const SIDEBAR_NAV = [

    {
      type: 'link', id: 'home', label: 'Home', href: 'home',
      icon: `<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
             <polyline points="9 22 9 12 15 12 15 22"/>`,
    },

    { type: 'tier', id: 'site', label: 'Site', scoped: true,
      icon: `<path d="M12 21s7-5.686 7-11a7 7 0 1 0-14 0c0 5.314 7 11 7 11z"/>
             <circle cx="12" cy="10" r="2.6"/>` },


    { type: 'section', label: 'Infrastructure' },
    {
      type: 'link', id: 'site-topology', label: 'Topology', href: 'topology', scoped: true,
      icon: `<circle cx="5" cy="12" r="2.4"/><circle cx="12" cy="5.5" r="2.4"/>
             <circle cx="12" cy="18.5" r="2.4"/><circle cx="19" cy="12" r="2.4"/>
             <path d="M7 11l3-4M7 13l3 4M14 7l3 3.4M14 17l3-3.4"/>`,
    },
    {
      type: 'link', id: 'api-collection', label: 'API Collection', href: 'collection', scoped: true,
      icon: `<path d="M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z"/>
             <path d="M4 7v5c0 1.7 3.6 3 8 3s8-1.3 8-3V7"/>
             <path d="M4 12v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5"/>`,
    },

    { type: 'section', label: 'Control' },
    {
      type: 'link', id: 'user-requests', label: 'User Requests', href: 'user-requests',
      scoped: true, badgeId: 'navUserRequests',
      icon: `<circle cx="9.5" cy="8" r="3.4"/>
             <path d="M3.5 20c0-3.2 2.7-5.4 6-5.4 1 0 1.9.2 2.7.5"/>
             <polyline points="14.4 17.4 16.7 19.7 21 15.4"/>`,
    },
    {
      type: 'link', id: 'remote-access', label: 'Remote Access', href: '#', soon: true,
      icon: `<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>`,
    },
    {
      type: 'link', id: 'power', label: 'Power Control', href: '#', soon: true,
      icon: `<path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/>`,
    },

    { type: 'tier', id: 'shared', label: 'Shared',
      icon: `<polygon points="12 2.5 3 7 12 11.5 21 7 12 2.5"/>
             <polyline points="3 16.5 12 21 21 16.5"/>
             <polyline points="3 11.75 12 16.25 21 11.75"/>` },
    { type: 'section', label: 'AI' },
    {
      type: 'link', id: 'assistant', label: 'Assistant', href: 'chatbot',
      icon: `<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>
             <path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>`,
    },
    {
      type: 'link', id: 'benchtest', label: 'Benchtest', href: 'benchtest',
      icon: `<path d="M4 20h16"/><rect x="5" y="11" width="3.6" height="6" rx="1"/>
             <rect x="10.2" y="7" width="3.6" height="10" rx="1"/>
             <rect x="15.4" y="13" width="3.6" height="4" rx="1"/>`,
    },

    { type: 'section', label: 'Knowledge' },
    {
      type: 'link', id: 'pa-tech-docs', label: 'Tech Documentation', href: 'tech-doc',
      icon: `<path d="M12 6.6C10.4 5.1 8.4 4.6 6 4.6a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1
                      c2.4 0 4.4.5 6 2"/>
             <path d="M12 6.6c1.6-1.5 3.6-2 6-2a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1
                      c-2.4 0-4.4.5-6 2"/>
             <path d="M12 6.6v13"/>`,
    },
    {
      type: 'link', id: 'pa-advisories', label: 'Security Advisories', href: 'advisories',
      icon: `<path d="M12 3.2l7.2 2.7v5.3c0 4.2-2.9 7.9-7.2 9.3-4.3-1.4-7.2-5.1-7.2-9.3V5.9z"/>
             <line x1="12" y1="8.8" x2="12" y2="13"/>
             <line x1="12" y1="15.8" x2="12.01" y2="15.8"/>`,
    },

    { type: 'section', label: 'Administrator' },
    {
      type: 'group', id: 'configuration', label: 'Configuration',
      subitems: SETTINGS_GROUPS.filter(g => g.section).map(g => ({
        id: g.id,
        label: g.label,
        section: SETTINGS_SECTIONS[g.section] || '',
        href: `settings?tab=${g.tabs[0].id}`,
        tabs: g.tabs.map(t => t.id),
      })),
      icon: `<circle cx="12" cy="12" r="3"/>
             <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06
                      a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09
                      A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83
                      l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09
                      A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83
                      l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09
                      a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83
                      l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09
                      a1.65 1.65 0 0 0-1.51 1z"/>`,
    },
    {
      type: 'link', id: 'system-operation', label: 'System Operation', href: 'settings?tab=operation',
      icon: `<path d="M12 3v4"/><path d="M12 17v4"/><path d="M5.6 5.6l2.9 2.9"/>
             <path d="M15.5 15.5l2.9 2.9"/><path d="M3 12h4"/><path d="M17 12h4"/>
             <circle cx="12" cy="12" r="3.2"/>`,
    },
    { type: 'section', label: 'Monitor' },
    {
      type: 'link', id: 'system-log', label: 'System Log', href: 'log-viewer',
      icon: `<path d="M4 5h16"/><path d="M4 12h10"/><path d="M4 19h7"/>
             <path d="M15 16l2.5 3 3.5-6"/>`,
    },

    { type: 'section', label: 'Laboratory' },
    {
      type: 'link', id: 'laboratory', label: 'Laboratory', href: 'laboratory',
      icon: `<path d="M9 3h6"/>
             <path d="M10 3v6.5L4.6 18.2A2 2 0 0 0 6.3 21h11.4a2 2 0 0 0 1.7-2.8L14 9.5V3"/>
             <line x1="7" y1="15" x2="17" y2="15"/>`,
    },
];

  function buildSvg(inner) {
    return `<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor">${inner}</svg>`;
  }

  const PAGES = {
    'home':            { title: 'Home' },
    'chatbot':         { title: 'Assistant', bareTopbar: true },
    'benchtest':       { title: 'Benchtest', tabs: [
                           { id: 'test',   label: 'Test'   },
                           { id: 'result', label: 'Result' } ] },
    'settings':        { title: 'Configuration', groups: SETTINGS_GROUPS, staging: true },
    'topology':        { title: 'Topology' },
    'collection':      { title: 'API Collection' },
    'user-requests':   { title: 'User Requests' },
    'log-viewer':      { title: 'System Log' },
    'laboratory':      { title: 'Laboratory' },
    'tech-doc':        { title: 'Tech Documentation' },
    'advisories':      { title: 'Security Advisories' },
  };

  function syncSidebarActive(tabId) {
    document.querySelectorAll('.nav-group .nav-group-toggle').forEach(toggle => {
      let subs;
      try { subs = JSON.parse(toggle.dataset.subitems || '[]'); } catch (_) { return; }
      if (!subs.some(s => s.tabs)) return;
      let any = false;
      subs.forEach(s => {
        s.active = !!(s.tabs && s.tabs.indexOf(tabId) !== -1);
        any = any || s.active;
      });
      toggle.dataset.subitems = JSON.stringify(subs);
      toggle.classList.toggle('active', any);
    });

    document.querySelectorAll('a.nav-item[data-page]').forEach(a => {
      const h = parseHref(a.dataset.page);
      if (h.page !== 'settings') return;
      a.classList.toggle('active', !h.tab || h.tab === tabId);
    });
  }


  function parseHref(href) {
    const [page, query] = String(href || '').split('?');
    const p = new URLSearchParams(query || '');
    return { page, tab: p.get('tab') || '', proto: p.get('proto') || '' };
  }

  function buildSidebar() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;

    const activePage  = location.pathname.split('/').pop() || 'home';
    const params      = new URLSearchParams(location.search);
    const activeProto = params.get('proto') || '';
    const requestedTab = params.get('tab') || '';
    const activeTab = (activePage === 'settings' && !SETTINGS_TABS.some(t => t.id === requestedTab))
      ? SETTINGS_TABS[0].id
      : requestedTab;

    const hrefActive = (href, disabled) => {
      if (disabled) return false;
      const h = parseHref(href);
      if (!h.page || h.page === '#' || h.page !== activePage) return false;
      if (h.tab   && h.tab   !== activeTab)   return false;
      if (h.proto && h.proto !== activeProto) return false;
      return true;
    };

    let html = `
      <div class="sidebar-brand">
        <div class="brand-icon">P</div>
        <span class="brand-name">Pretzel</span>
        <button class="sidebar-toggle" id="sidebarToggle" aria-label="Collapse sidebar">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
               stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <rect x="3" y="3" width="18" height="18" rx="2"/>
            <line x1="9" y1="3" x2="9" y2="21"/>
            <polyline points="15 9 12 12 15 15"/>
          </svg>
        </button>
      </div>
      <nav class="sidebar-nav">`;

    let tierOpen = false;
    let bodyOpen = false;
    const closeTier = () => {
      let out = '';
      if (bodyOpen) { out += '</div></div>'; bodyOpen = false; }
      if (tierOpen) { out += '</div>'; tierOpen = false; }
      return out;
    };

    for (const item of SIDEBAR_NAV) {
      if (item.type === 'tier') {
        html += closeTier();
        html += `<div class="nav-tier-label${item.scoped ? ' is-site' : ''}" data-tier="${item.id}"` +
                ` role="button" tabindex="0" aria-controls="navTierBody-${item.id}" aria-expanded="false">` +
                `<svg class="nav-tier-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                      aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>` +
                `<svg class="nav-tier-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                      aria-hidden="true">${item.icon || ''}</svg>` +
                `<span class="nav-tier-name">${item.label}</span>` +
                (item.scoped
                  ? `<div class="nav-group nav-site" data-group-id="site-scope" id="navSite"></div>`
                  : '') +
                `</div>`;
        html += `<div class="nav-tier">`;
        tierOpen = true;
        html += `<div class="nav-tier-body" id="navTierBody-${item.id}"><div class="nav-tier-body-in">`;
        bodyOpen = true;
        continue;
      }

      if (item.type === 'section') {
        html += `<div class="nav-section-label">${item.label}</div>`;
        continue;
      }

      if (item.type === 'link') {
        const active = hrefActive(item.href, item.disabled);
        const cls = ['nav-item', active ? 'active' : '', item.disabled ? 'nav-disabled' : ''].filter(Boolean).join(' ');
        const href = item.disabled ? '#' : item.href;
        const tooltip = item.disabled ? `${item.label} (Coming soon)` : item.label;
        html += `<a class="${cls}" href="${href}" data-page="${item.href || ''}" data-tooltip="${tooltip}"${
          item.scoped ? ` data-scoped="1" data-label="${item.label}"` : ''}>
          ${buildSvg(item.icon)}
          <span class="nav-label">${item.label}</span>
          ${item.soon ? '<span class="nav-badge-soon">Coming soon</span>' : ''}
          ${item.badgeId ? `<span class="nav-badge" id="${item.badgeId}"></span>` : ''}
        </a>`;
        continue;
      }

      if (item.type === 'group') {
        const subs = item.subitems.map(s => ({
          id: s.id, label: s.label, href: s.href, tabs: s.tabs || null,
          section: s.section || '',
          soon: !!s.soon,
          active: s.tabs
            ? (parseHref(s.href).page === activePage && s.tabs.indexOf(activeTab) !== -1)
            : hrefActive(s.href, false),
        }));
        const groupActive = subs.some(s => s.active);
        const cls = ['nav-item', 'nav-group-toggle', groupActive ? 'active' : ''].filter(Boolean).join(' ');
        const dataSubs = JSON.stringify(subs).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
        html += `<div class="nav-group" data-group-id="${item.id}">
          <button type="button" class="${cls}" data-tooltip="${item.label}"
                  data-label="${item.label}" data-subitems="${dataSubs}" aria-haspopup="true" aria-expanded="false">
            ${buildSvg(item.icon)}
            <span class="nav-label">${item.label}</span>
            ${item.badgeId ? `<span class="nav-badge" id="${item.badgeId}"></span>` : ''}
            <svg class="nav-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none"
                 stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <polyline points="9 6 15 12 9 18"/>
            </svg>
          </button>
        </div>`;
      }
    }

    html += `</nav>
      <div class="sidebar-footer">
        <button type="button" class="nav-item nav-theme" id="navTheme" data-tooltip="Theme"
                aria-pressed="false">
          <span class="nav-theme-ic" id="navThemeIc"></span>
          <span class="nav-label" id="navThemeLabel">Dark mode</span>
          <span class="nav-sw" aria-hidden="true"><span class="nav-sw-knob"></span></span>
        </button>
        <div class="nav-item nav-user" id="navUser" data-tooltip="Signed in">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
            <circle cx="12" cy="7" r="4"/>
          </svg>
          <span class="nav-label nav-user-name" id="navUserName">--</span>
        </div>
        <button type="button" class="nav-item nav-logout" id="navLogout" data-tooltip="Log out">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
            <polyline points="16 17 21 12 16 7"/>
            <line x1="21" y1="12" x2="9" y2="12"/>
          </svg>
          <span class="nav-label">Log out</span>
        </button>
        <div class="nav-item nav-version" data-tooltip="v0.1.0-dev"
             style="cursor:default;opacity:.35;pointer-events:none;">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <circle cx="12" cy="12" r="10"/>
            <line x1="12" y1="8" x2="12" y2="12"/>
            <line x1="12" y1="16" x2="12.01" y2="16"/>
          </svg>
          <span class="nav-label">v0.1.0-dev</span>
        </div>
      </div>`;

    html += closeTier();

    sidebar.innerHTML = html;

    window.NMS.utils.syncSidebarScope?.();
  }

  const COLLAPSED_KEY = 'sidebarCollapsed';

  const RAIL_COLLAPSED_PAGES = new Set(['chatbot']);
  const pageOf = (href) => String(href || '').split('?')[0].split('/').pop();
  const wantsIconRail = (page) => RAIL_COLLAPSED_PAGES.has(page || '');

  function initSidebar() {
    const sidebar       = document.getElementById('sidebar');
    const overlay       = document.getElementById('sidebarOverlay');
    const railToggle    = document.getElementById('railToggle');
    const railToggleBtn = document.getElementById('railToggleBtn');
    if (!sidebar) return;

    const isMobile = () => window.innerWidth <= 680;

    function isCollapsed() { return sidebar.classList.contains('collapsed'); }

    function applyCollapsed(collapsed) {
      sidebar.classList.toggle('collapsed', collapsed);
      if (railToggle)
        railToggle.style.display = (!isMobile() && collapsed) ? 'flex' : 'none';
      window.NMS.syncTiers?.();
    }

    if (isMobile()) {
      sidebar.classList.remove('collapsed');
      if (railToggle) railToggle.style.display = 'flex';
    } else {
      applyCollapsed(wantsIconRail(location.pathname.split('/').pop())
                     || localStorage.getItem(COLLAPSED_KEY) === 'true');
    }

    document.documentElement.classList.remove('sb-init-collapsed');

    const toggleBtn = document.getElementById('sidebarToggle');
    toggleBtn?.addEventListener('click', () => {
      const next = !isCollapsed();
      applyCollapsed(next);
      localStorage.setItem(COLLAPSED_KEY, String(next));
    });

    document.addEventListener('click', (e) => {
      const link = e.target.closest('a.nav-item[href], a.nav-flyout-item[href]');
      if (!link || isMobile() || e.defaultPrevented) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;

      const href = link.getAttribute('href');
      if (!href || href === '#') return;
      if (!wantsIconRail(pageOf(href)) || isCollapsed()) return;

      e.preventDefault();
      applyCollapsed(true);

      let gone = false;
      const go = () => { if (!gone) { gone = true; location.href = href; } };
      sidebar.addEventListener('transitionend', function once(ev) {
        if (ev.propertyName !== 'width') return;
        sidebar.removeEventListener('transitionend', once);
        go();
      });
      setTimeout(go, 400);
    });

    function openMobile()  { sidebar.classList.add('mobile-open'); overlay?.classList.add('visible'); if (railToggle) railToggle.style.display = 'none'; }
    function closeMobile() { sidebar.classList.remove('mobile-open'); overlay?.classList.remove('visible'); if (railToggle) railToggle.style.display = 'flex'; }

    railToggleBtn?.addEventListener('click', () => {
      isMobile() ? openMobile() : applyCollapsed(false) || localStorage.setItem(COLLAPSED_KEY, 'false');
    });
    overlay?.addEventListener('click', closeMobile);

    window.addEventListener('resize', () => {
      if (!isMobile()) {
        sidebar.classList.remove('mobile-open');
        overlay?.classList.remove('visible');
        applyCollapsed(localStorage.getItem(COLLAPSED_KEY) === 'true');
      } else {
        sidebar.classList.remove('collapsed');
        applyCollapsed(false);
        if (railToggle) railToggle.style.display = 'flex';
      }
    });
  }

  function initFlyouts() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;

    let flyout = document.getElementById('navFlyout');
    if (!flyout) {
      flyout = document.createElement('div');
      flyout.id = 'navFlyout';
      flyout.className = 'nav-flyout';
      document.body.appendChild(flyout);
    }

    let hideTimer = null;
    const cancelHide   = () => clearTimeout(hideTimer);
    const scheduleHide = () => { clearTimeout(hideTimer); hideTimer = setTimeout(hide, 160); };

    function hide() {
      flyout.classList.remove('visible');
      sidebar.querySelectorAll('.nav-group-toggle[aria-expanded="true"]')
        .forEach(t => t.setAttribute('aria-expanded', 'false'));
    }

    function show(group) {
      const toggle = group.querySelector('.nav-group-toggle');
      if (!toggle) return;

      let subs = [];
      try { subs = JSON.parse(toggle.dataset.subitems || '[]'); } catch (_) {  }

      const sectioned = subs.some(s => s.section);
      let section = null;
      flyout.innerHTML =
        (sectioned ? '' : `<div class="nav-flyout-title">${toggle.dataset.label || ''}</div>`) +
        subs.map(s => {
          let head = '';
          if ((s.section || '') !== (section || '')) {
            section = s.section || '';
            if (section) head = `<div class="nav-flyout-sec">${section}</div>`;
          }
          const cls  = ['nav-flyout-item', s.active ? 'active' : '', s.soon ? 'is-soon' : ''].filter(Boolean).join(' ');
          const href = s.soon ? '#' : s.href;
          const tab  = (s.tabs && s.tabs.length) ? ` data-goto-tab="${s.tabs[0]}"` : '';
          const site = s.site ? ` data-set-site="${s.site}"` : '';
          const title = s.title ? ` title="${s.title}"` : '';
          return head + `<a class="${cls}" href="${href}"${tab}${site}${title}>` +
                 `<span>${s.label}</span>` +
                 (s.note ? `<span class="nav-flyout-note">${s.note}</span>` : '') +
                 (s.soon ? '<span class="nav-badge-soon">Soon</span>' : '') +
                 `</a>`;
        }).join('');

      flyout.querySelectorAll('[data-set-site]').forEach(a => {
        a.addEventListener('click', (e) => {
          e.preventDefault();
          window.NMS.utils.siteScope.set(a.dataset.setSite);
          hide();
        });
      });

      flyout.querySelectorAll('[data-goto-tab]').forEach(a => {
        a.addEventListener('click', (e) => {
          if (typeof window.NMS.gotoSettingsTab !== 'function') return;
          e.preventDefault();
          window.NMS.gotoSettingsTab(a.dataset.gotoTab);
          hide();
        });
      });

      const r = toggle.getBoundingClientRect();
      flyout.style.visibility = 'hidden';
      flyout.classList.add('visible');
      const fh = flyout.offsetHeight;
      let top = r.top;
      if (top + fh > window.innerHeight - 8) top = Math.max(8, window.innerHeight - 8 - fh);
      flyout.style.top  = `${top}px`;
      flyout.style.left = `${r.right + 6}px`;
      flyout.style.visibility = '';

      sidebar.querySelectorAll('.nav-group-toggle[aria-expanded="true"]')
        .forEach(t => t.setAttribute('aria-expanded', 'false'));
      toggle.setAttribute('aria-expanded', 'true');
    }

    sidebar.querySelectorAll('.nav-group').forEach(group => {
      group.addEventListener('mouseenter', () => { cancelHide(); show(group); });
      group.addEventListener('mouseleave', scheduleHide);
    });
    sidebar.addEventListener('click', (e) => {
      const toggle = e.target.closest('.nav-group-toggle');
      if (!toggle) return;
      e.preventDefault();
      cancelHide();
      show(toggle.closest('.nav-group'));
    });

    flyout.addEventListener('mouseenter', cancelHide);
    flyout.addEventListener('mouseleave', scheduleHide);

    document.addEventListener('click', (e) => {
      if (!flyout.contains(e.target) && !e.target.closest('.nav-group')) hide();
    });
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
  }

  const TIERS_KEY = 'pz.nav.tiers';

  function tierPrefs() {
    try { return JSON.parse(localStorage.getItem(TIERS_KEY) || '{}') || {}; }
    catch (_) { return {}; }
  }

  function tierWanted(id) {
    return tierPrefs()[id] !== false;
  }

  function setTierWanted(id, open) {
    const prefs = tierPrefs();
    prefs[id] = open;
    try { localStorage.setItem(TIERS_KEY, JSON.stringify(prefs)); } catch (_) {  }
  }

  function tierOpenState(id) {
    if (id === 'site' && !window.NMS.utils.siteScope.get()) return false;
    if (document.getElementById('sidebar')?.classList.contains('collapsed')) return true;
    return tierWanted(id);
  }

  function syncTiers() {
    document.querySelectorAll('.nav-tier-label[data-tier]').forEach((label) => {
      const id   = label.dataset.tier;
      const open = tierOpenState(id);
      label.classList.toggle('is-open', open);
      label.setAttribute('aria-expanded', String(open));
      document.getElementById(`navTierBody-${id}`)?.classList.toggle('is-open', open);
    });
  }
  window.NMS = window.NMS || {};
  window.NMS.syncTiers = syncTiers;

  function initTiers() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;

    const toggle = (label) => {
      const id = label.dataset.tier;
      if (!id || sidebar.classList.contains('collapsed')) return;
      setTierWanted(id, !tierOpenState(id));
      syncTiers();
    };

    sidebar.addEventListener('click', (e) => {
      if (e.target.closest('.nav-group')) return;
      const label = e.target.closest('.nav-tier-label[data-tier]');
      if (label) toggle(label);
    });
    sidebar.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target.closest('.nav-group')) return;
      const label = e.target.closest('.nav-tier-label[data-tier]');
      if (!label) return;
      e.preventDefault();
      toggle(label);
    });

    syncTiers();
  }

  window.NMS.nav = {
    PAGES, SETTINGS_GROUPS, SETTINGS_SECTIONS, SETTINGS_TABS,
    groupOfTab, parseHref, buildSvg,
    build: buildSidebar,
    initSidebar, initFlyouts, initTiers,
    syncActive: syncSidebarActive,
  };
})();
