(function () {
  'use strict';

  window.NMS = window.NMS || {};

  (function installSessionGuard() {
    const origFetch = window.fetch.bind(window);
    let redirecting = false;
    window.fetch = async function (...args) {
      const res = await origFetch(...args);
      if (res.status === 401 && !redirecting) {
        try {
          const data = await res.clone().json();
          if (data && data.code === 'UNAUTHENTICATED') {
            redirecting = true;
            window.location.href = '/';
          }
        } catch (e) {  }
      }
      return res;
    };
  })();

  (function installSessionHeartbeat() {
    const RENEW_MS = 30000;
    const PROBE_MS = 60000;
    const PROBE_MIN_MS = 3000;

    let renewedAt = 0, probedAt = 0;

    function noteActivity() {
      const now = Date.now();
      if (now - renewedAt < RENEW_MS) return;
      renewedAt = now;
      probedAt = now;
      window.fetch('/api/session/keepalive', { method: 'POST', credentials: 'same-origin' })
        .catch(() => {});
    }

    function probe() {
      const now = Date.now();
      if (now - probedAt < PROBE_MIN_MS) return;
      probedAt = now;
      window.fetch('/api/whoami', { credentials: 'same-origin' }).catch(() => {});
    }

    ['pointerdown', 'keydown', 'wheel'].forEach(
      t => document.addEventListener(t, noteActivity, { capture: true, passive: true }));

    setInterval(probe, PROBE_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') probe();
    });
    window.addEventListener('focus', probe);
  })();

  function initUserFooter() {
    const nameEl = document.getElementById('navUserName');
    const userEl = document.getElementById('navUser');

    fetch('/api/whoami', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(r => (r.ok ? r.json() : null))
      .then(info => {
        const name = info && info.username ? info.username : '—';
        if (nameEl) nameEl.textContent = name;
        if (userEl) userEl.setAttribute('data-tooltip', name);
        if (info && info.username) window.NMS.currentUser = info.username;
      })
      .catch(() => { if (nameEl) nameEl.textContent = '—'; });

    document.getElementById('navLogout')?.addEventListener('click', async () => {
      for (const key of window.NMS._userStoreKeys || []) {
        try { localStorage.removeItem(key); } catch (_) {  }
      }
      try {
        await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
      } catch (_) {  }
      window.location.href = '/';
    });
  }

  window.NMS._userStoreKeys = [];
  window.NMS.clearOnLogout = function (key) {
    if (key && !window.NMS._userStoreKeys.includes(key)) window.NMS._userStoreKeys.push(key);
  };

  window.NMS.session = { initUserFooter };
})();
