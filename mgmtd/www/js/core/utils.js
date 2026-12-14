(function () {
  'use strict';

  window.NMS = window.NMS || {};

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

  const opIcon = (inner) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" `
    + `stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;

  const OP_ICONS = {
    view: opIcon('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
    save: opIcon('<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>'),
    load: opIcon('<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>'),
    update: opIcon('<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>'),
    imp: opIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>'),
    exp: opIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>'),
    search: opIcon('<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>'),
  };

  let csActiveClose = null;

  window.NMS.utils = {
    icons: OP_ICONS,

    esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"]/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    },
    newUuid() {
      if (crypto && crypto.randomUUID) return crypto.randomUUID();
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      });
    },
    formatUptime(seconds) {
      if (!seconds || seconds < 0) return '--';
      const d = Math.floor(seconds / 86400);
      const h = Math.floor((seconds % 86400) / 3600);
      const m = Math.floor((seconds % 3600) / 60);
      const s = seconds % 60;
      if (d) return `${d}d ${h}h ${m}m`;
      if (h) return `${h}h ${m}m ${s}s`;
      return `${m}m ${s}s`;
    },
    async pollTicket(dispatchUrl, resultUrl, opts) {
      const o = Object.assign({ everyMs: 300, tries: 60 }, opts || {});
      const first = await this.fetchJSON(dispatchUrl, o.dispatch);
      if (!first) return null;
      if (first.error) return first;
      const ticket = first.ticket;
      if (!ticket) throw new Error('no ticket');

      const url = resultUrl + (resultUrl.indexOf('?') === -1 ? '?' : '&') + 'ticket=' + ticket;
      for (let i = 0; i < o.tries; i++) {
        await new Promise(r => setTimeout(r, o.everyMs));
        const got = await this.fetchJSON(url);
        if (!got) return null;
        if (got.status !== 'pending') return got;
      }
      throw new Error('timed out waiting for an answer');
    },

    async loadSettings() {
      const d = await this.fetchJSON('/api/settings', { headers: { Accept: 'application/json' } });
      if (!d) return null;
      if (window.NMS.draft) window.NMS.draft.checkBase(d.version);

      const sites = (((d.scopes || {}).pretzel || {}).site || {}).sites;
      if (Array.isArray(sites)) this.siteScope.publish(sites);

      return d;
    },

    async runConnectorTest(dispatchUrl, payload, opts) {
      const o = Object.assign(
        { everyMs: 700, tries: 40, resultUrl: '/api/connector/test-result', startError: '', timeoutError: '' },
        opts || {});

      const start = await fetch(dispatchUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (start.status === 401) { window.location.href = '/'; return { ok: false, message: 'session expired' }; }
      if (start.status === 404) throw new Error('backend test endpoint is not available');

      const started = await start.json().catch(() => null);
      if (!start.ok || !started || !started.ticket)
        throw new Error((started && started.error) || o.startError || ('HTTP ' + start.status));

      const url = o.resultUrl + (o.resultUrl.indexOf('?') === -1 ? '?' : '&') + 'ticket=' + started.ticket;
      for (let i = 0; i < o.tries; i++) {
        await new Promise(r => setTimeout(r, o.everyMs));
        const r = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (r.status === 401) { window.location.href = '/'; return { ok: false, message: 'session expired' }; }
        const d = await r.json().catch(() => null);
        if (d && d.status === 'done') return d;
      }
      throw new Error(o.timeoutError || 'timed out waiting for the device');
    },

    async fetchJSON(url, opts) {
      const r = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts));
      if (r.status === 401) { window.location.href = '/'; return null; }
      if (!r.ok) throw new Error(r.status);
      return r.json();
    },

    parseTs(s) {
      if (!s) return null;
      const t = new Date(String(s).replace(/([+-]\d{2})$/, '$1:00'));
      return isNaN(t.getTime()) ? null : t;
    },

    fmtTs(v) {
      const t = (v instanceof Date) ? v : (typeof v === 'number' ? new Date(v) : this.parseTs(v));
      if (!t || isNaN(t.getTime())) return '—';
      const p = (n) => String(n).padStart(2, '0');
      return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ` +
             `${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
    },

    siteScope: {
      key: 'pz.site',
      listKey: 'pz.sites',

      get() {
        try { return localStorage.getItem(this.key) || ''; } catch (_) { return ''; }
      },

      set(oid, opts) {
        const next = oid || '';
        if (next === this.get()) return;
        try {
          if (next) localStorage.setItem(this.key, next);
          else localStorage.removeItem(this.key);
        } catch (_) {  }

        this._subs.forEach(fn => { try { fn(next); } catch (_) {  } });
        if (!opts || !opts.silent) window.NMS.utils.syncSidebarScope?.();
      },

      subscribe(fn) {
        this._subs.push(fn);
        return () => { this._subs = this._subs.filter(f => f !== fn); };
      },
      _subs: [],

      options() {
        try { return JSON.parse(localStorage.getItem(this.listKey) || '[]') || []; } catch (_) { return []; }
      },

      publish(list) {
        const clean = (Array.isArray(list) ? list : [])
          .filter(x => x && x.oid)
          .map(x => ({ oid: String(x.oid), name: String(x.name || x.oid) }))
          .sort((a, b) => a.name.localeCompare(b.name));

        const next = JSON.stringify(clean);
        let prev = null;
        try { prev = localStorage.getItem(this.listKey); } catch (_) {  }
        if (prev === next) return clean;

        try { localStorage.setItem(this.listKey, next); } catch (_) {  }
        window.NMS.utils.syncSidebarScope?.();
        return clean;
      },

    },

    relAge(s) {
      const t = this.parseTs(s);
      if (!t) return '—';
      const sec = Math.max(0, (Date.now() - t.getTime()) / 1000);
      if (sec < 5) return 'just now';
      if (sec < 60) return Math.floor(sec) + 's ago';
      if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
      if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
      return Math.floor(sec / 86400) + 'd ago';
    },

    clearInvalid(scope) {
      if (scope) scope.querySelectorAll('.is-invalid').forEach(el => el.classList.remove('is-invalid'));
    },

    markInvalid(scope, names) {
      this.clearInvalid(scope);
      if (!scope) return false;
      (Array.isArray(names) ? names : [names]).forEach(n => {
        const isSelector = n.includes('[') || n.includes('.') || n.includes('#') || n.includes(' ');
        const sel = isSelector ? n : `[data-f="${n}"], [data-pw="${n}"], #${n}`;
        scope.querySelectorAll(sel).forEach(el => el.classList.add('is-invalid'));
      });
      scope.querySelector('.is-invalid')?.focus?.();
      return false;
    },

    editorError(scope, note, field) {
      if (!scope) return false;
      let el = scope.querySelector('.ed-error');
      if (!el) {
        el = document.createElement('div');
        el.className = 'ed-error';
        scope.insertBefore(el, scope.firstChild);
      }
      el.textContent = note;
      if (field) this.markInvalid(scope, field);
      else this.clearInvalid(scope);
      return false;
    },

    clearEditorError(scope) {
      if (!scope) return;
      scope.querySelector('.ed-error')?.remove();
      this.clearInvalid(scope);
    },
    syncSidebarScope() {
      const host = document.getElementById('navSite');
      if (!host) return;

      const scope = this.siteScope;
      const sites = scope.options();
      let cur = scope.get();

      if (cur && sites.length && !sites.some(x => x.oid === cur)) {
        scope.set('', { silent: true });
        cur = '';
      }
      if (!cur && sites.length === 1) {
        scope.set(sites[0].oid, { silent: true });
        cur = sites[0].oid;
      }

      const chosen = sites.find(x => x.oid === cur);
      const label = chosen ? chosen.name : (sites.length ? 'Select a site' : 'No sites');

      const subs = sites.map(x => ({
        id: x.oid, label: x.name, href: '#', site: x.oid,
        note: String(x.oid).slice(0, 8), title: x.oid,
        active: x.oid === cur,
      }));
      if (!sites.length) {
        subs.push({ id: '', label: 'Add a site in Configuration \u25b8 Sites',
                    href: 'settings?tab=sites', note: '', active: false });
      }

      const data = JSON.stringify(subs).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      host.innerHTML =
        `<button type="button" class="nav-group-toggle nav-site-toggle${chosen ? '' : ' is-unset'}"
                 data-tooltip="${this.esc(label)}" data-label="Site" data-subitems="${data}"
                 aria-haspopup="true" aria-expanded="false">
           <svg class="nav-site-ic" width="17" height="17" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"
                aria-hidden="true">
             <path d="M12 21s7-5.686 7-11a7 7 0 1 0-14 0c0 5.314 7 11 7 11z"/>
             <circle cx="12" cy="10" r="2.6"/>
           </svg>
           <span class="nav-site-nm">${this.esc(label)}</span>
           <svg class="nav-site-caret" width="12" height="12" viewBox="0 0 24 24" fill="none"
                stroke="currentColor" stroke-width="2.4" stroke-linecap="round">
             <polyline points="9 6 15 12 9 18"/>
           </svg>
         </button>`;

      this.syncScopeGating();
    },

    syncScopeGating() {
      const chosen = !!this.siteScope.get();
      window.NMS.syncTiers?.();
      document.querySelectorAll('.nav-item[data-scoped="1"]').forEach((el) => {
        el.classList.toggle('nav-disabled', !chosen);
        if (chosen) {
          el.setAttribute('href', el.dataset.page || '#');
          el.setAttribute('data-tooltip', el.dataset.label || '');
        } else {
          el.setAttribute('href', '#');
          el.setAttribute('data-tooltip', (el.dataset.label || '') + ' (select a site first)');
        }
      });
    },
    enhanceSelects(container) {
      if (container) container.querySelectorAll('select').forEach(s => this.enhanceSelect(s));
    },

    enhanceSelect(select) {
      if (!select || select.dataset.csEnhanced) return;
      select.dataset.csEnhanced = '1';

      const wrap = document.createElement('div');
      wrap.className = 'cs';
      select.parentNode.insertBefore(wrap, select);
      wrap.appendChild(select);

      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'cs-trigger';
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.innerHTML = '<span class="cs-label"></span><span class="cs-caret" aria-hidden="true"></span>';
      wrap.appendChild(trigger);
      const label = trigger.querySelector('.cs-label');

      let panel = null, active = -1;

      const syncLabel = () => {
        const o = select.options[select.selectedIndex];
        label.textContent = o ? o.textContent : '';
        label.classList.toggle('cs-placeholder', !o || o.value === '');
      };

      const optionEls = () => (panel ? Array.from(panel.querySelectorAll('.cs-opt:not(.disabled)')) : []);

      const setActive = (i) => {
        const opts = optionEls();
        if (!opts.length) return;
        active = (i + opts.length) % opts.length;
        opts.forEach((el, idx) => el.classList.toggle('active', idx === active));
        opts[active].scrollIntoView({ block: 'nearest' });
      };

      const position = () => {
        const r = trigger.getBoundingClientRect();
        panel.style.width = r.width + 'px';
        panel.style.left = r.left + 'px';
        const below = window.innerHeight - r.bottom;
        const ph = panel.offsetHeight;
        panel.style.top = (below < ph + 8 && r.top > below ? r.top - ph - 6 : r.bottom + 6) + 'px';
      };

      const close = () => {
        if (!panel) return;
        panel.remove(); panel = null; active = -1;
        trigger.setAttribute('aria-expanded', 'false');
        document.removeEventListener('mousedown', onDocDown, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', close, true);
        window.removeEventListener('scroll', onScroll, true);
        if (csActiveClose === close) csActiveClose = null;
      };

      const choose = (optionIndex) => {
        if (select.selectedIndex !== optionIndex) {
          select.selectedIndex = optionIndex;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        syncLabel();
        close();
        trigger.focus();
      };

      const onDocDown = (e) => {
        if (panel && !panel.contains(e.target) && !wrap.contains(e.target)) close();
      };

      const onScroll = (e) => {
        if (panel && e.target instanceof Node && panel.contains(e.target)) return;
        close();
      };

      const onKey = (e) => {
        if (!panel) return;
        if (e.key === 'Escape') { e.preventDefault(); close(); trigger.focus(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
        else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          const opts = optionEls();
          if (active >= 0 && opts[active]) opts[active].click();
        }
      };

      const open = () => {
        if (panel) { close(); return; }
        if (csActiveClose) csActiveClose();

        panel = document.createElement('div');
        panel.className = 'cs-panel';
        panel.setAttribute('role', 'listbox');
        Array.from(select.options).forEach((o, i) => {
          const el = document.createElement('div');
          el.className = 'cs-opt'
            + (o.disabled ? ' disabled' : '')
            + (i === select.selectedIndex ? ' sel' : '')
            + (o.value === '' ? ' placeholder' : '');
          el.setAttribute('role', 'option');
          el.textContent = o.textContent;
          if (!o.disabled) el.addEventListener('click', () => choose(i));
          panel.appendChild(el);
        });
        document.body.appendChild(panel);
        trigger.setAttribute('aria-expanded', 'true');
        position();

        const opts = optionEls();
        const sel = opts.findIndex(el => el.classList.contains('sel'));
        setActive(sel >= 0 ? sel : 0);

        document.addEventListener('mousedown', onDocDown, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', close, true);
        window.addEventListener('scroll', onScroll, true);
        csActiveClose = close;
      };

      trigger.addEventListener('click', open);
      select.addEventListener('change', syncLabel);
      syncLabel();
    },
  };
})();
