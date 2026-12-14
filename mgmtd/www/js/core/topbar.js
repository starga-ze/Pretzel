(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const { PAGES, SETTINGS_GROUPS, groupOfTab } = window.NMS.nav;
  const syncSidebarActive = window.NMS.nav.syncActive;

  function buildTopbar() {
    const el = document.getElementById('pageTopbar');
    if (!el) return;

    const page = location.pathname.split('/').pop() || 'home';
    const cfg = PAGES[page];
    if (!cfg) { el.remove(); return; }

    const allTabs = cfg.groups ? cfg.groups.reduce((acc, g) => acc.concat(g.tabs), []) : (cfg.tabs || []);
    const defaultTab = allTabs.length ? allTabs[0].id : '';
    const params = new URLSearchParams(location.search);
    const requested = params.get('tab');
    const activeTab = allTabs.some(t => t.id === requested) ? requested : defaultTab;
    const activeGroup = cfg.groups
      ? (cfg.groups.find(g => g.tabs.some(t => t.id === activeTab)) || cfg.groups[0])
      : null;

    const heading = activeGroup ? activeGroup.label : cfg.title;
    document.title = 'Pretzel — ' + heading;

    if (PAGES[page] && PAGES[page].bareTopbar) { el.remove(); return; }

    const stages = !!cfg.staging && (!activeGroup || activeGroup.staging !== false);

    const stagingButtons = `
          <button class="topbar-review-btn" id="reviewBtn" type="button" disabled
                  title="Review the staged configuration">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
            </svg>
            <span>Config Review</span>
            <span class="topbar-review-count" id="reviewCount" hidden>0</span>
          </button>`;

    let html = `
      <div class="topbar-main">
        <h1 class="topbar-title">${heading}</h1>
        <div class="topbar-actions">${stages ? stagingButtons : ''}
          <button class="btn btn-ghost btn-icon-only" id="refreshBtn" type="button" title="Refresh" aria-label="Refresh">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <polyline points="23 4 23 10 17 10"/>
              <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
            </svg>
          </button>
        </div>
      </div>`;

    const tabRow = (tabs) => `<nav class="page-tabs">` + tabs.map(t =>
      `<a class="page-tab ${t.id === activeTab ? 'active' : ''}" href="${page}?tab=${t.id}" data-tab="${t.id}">${t.label}</a>`
    ).join('') + `</nav>`;

    if (cfg.tabs) {
      el.classList.add('has-tabs');
      html += tabRow(cfg.tabs);
    }

    el.innerHTML = html;

    if (cfg.groups && page === 'settings') {
      const currentTab = () => {
        const t = new URLSearchParams(location.search).get('tab');
        return allTabs.some(x => x.id === t) ? t : defaultTab;
      };

      function switchTab(tabId, push) {
        if (push) history.pushState({ tab: tabId }, '', `${page}?tab=${tabId}`);

        const group = groupOfTab(tabId);

        const title = el.querySelector('.topbar-title');
        if (title) title.textContent = group.label;
        document.title = 'Pretzel — ' + group.label;

        syncSidebarActive(tabId);

        document.dispatchEvent(new CustomEvent('nms:tab-change', { detail: { tab: tabId, group: group.id } }));
      }

      window.addEventListener('popstate', () => switchTab(currentTab(), false));

      if (stages) {
        window.NMS.gotoSettingsTab = (tabId) => {
          if (!allTabs.some(t => t.id === tabId) || tabId === currentTab()) return false;
          switchTab(tabId, true);
          return true;
        };
      }
    }

    document.getElementById('reviewBtn')?.addEventListener('click', () => {
      if (typeof window.NMS._onCommit === 'function') window.NMS._onCommit();
    });

    document.getElementById('refreshBtn')?.addEventListener('click', (e) => {
      const b = e.currentTarget;
      b.classList.add('spinning');
      setTimeout(() => b.classList.remove('spinning'), 600);
      if (typeof window.NMS._onRefresh === 'function') window.NMS._onRefresh();
      else window.location.reload();
    });
  }

  function tracePending(count) {
    try {
      if (!localStorage.getItem('pzDebugReview')) return;
      const who = window.NMS.staging ? window.NMS.staging.dirtyKeys() : ['(registry not loaded)'];
      console.info('[pz-review] count=%d at %dms dirty=[%s]', count,
                   Math.round(performance.now()), who.join(', '));
      console.info((new Error().stack || '').split('\n').slice(2, 6).join('\n'));
    } catch (_) {  }
  }

  function applyPending(n) {
    const count = n | 0;
    tracePending(count);
    const btn = document.getElementById('reviewBtn');
    if (btn) btn.disabled = count <= 0;
    const badge = document.getElementById('reviewCount');
    if (badge) {
      badge.textContent = String(count);
      badge.hidden = count <= 0;
    }
  }

  const NAV_BADGE_KEY = 'pz.navBadge.';

  window.NMS.navBadge = {
    set(id, n) {
      const v = Math.max(0, n | 0);
      try {
        if (v > 0) sessionStorage.setItem(NAV_BADGE_KEY + id, String(v));
        else sessionStorage.removeItem(NAV_BADGE_KEY + id);
      } catch (_) {  }
      this.paint(id);
    },
    get(id) {
      try { return parseInt(sessionStorage.getItem(NAV_BADGE_KEY + id), 10) || 0; } catch (_) { return 0; }
    },
    paint(id) {
      const el = document.getElementById(id);
      if (!el) return;
      const n = this.get(id);
      el.textContent = n > 0 ? String(n) : '';
    },
    paintAll() {
      document.querySelectorAll('.nav-badge[id]').forEach(el => this.paint(el.id));
    },
  };

  window.NMS.setPendingChanges = function (n) { applyPending(n); };
  window.NMS.onCommit = function (fn) { window.NMS._onCommit = fn; };

  window.NMS.onRefresh = function (fn) { window.NMS._onRefresh = fn; };

  window.NMS.topbar = { build: buildTopbar };
})();
