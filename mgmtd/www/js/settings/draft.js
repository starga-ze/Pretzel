(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const DRAFT_PREFIX = 'pz.draft.';
  const BASE_KEY = DRAFT_PREFIX + '__base_version';
  const STAMP_KEY = DRAFT_PREFIX + '__staged_at';

  function stampNow(key) {
    try {
      const all = JSON.parse(sessionStorage.getItem(STAMP_KEY) || '{}');
      all[key] = new Date().toISOString();
      sessionStorage.setItem(STAMP_KEY, JSON.stringify(all));
    } catch (_) {  }
  }

  window.NMS.draft = {
    get(key, fallback) {
      try {
        const raw = sessionStorage.getItem(DRAFT_PREFIX + key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (_) { return fallback; }
    },
    set(key, value) {
      try { sessionStorage.setItem(DRAFT_PREFIX + key, JSON.stringify(value)); } catch (_) {  }
      stampNow(key);
    },
    stampOf(key) {
      try { return (JSON.parse(sessionStorage.getItem(STAMP_KEY) || '{}'))[key] || null; }
      catch (_) { return null; }
    },
    clear(key) {
      try {
        sessionStorage.removeItem(DRAFT_PREFIX + key);
        const all = JSON.parse(sessionStorage.getItem(STAMP_KEY) || '{}');
        delete all[key];
        sessionStorage.setItem(STAMP_KEY, JSON.stringify(all));
      } catch (_) {  }
    },

    checkBase(version) {
      if (typeof version !== 'number' || version <= 0) return;
      let base = 0;
      try { base = parseInt(sessionStorage.getItem(BASE_KEY), 10) || 0; } catch (_) { return; }

      if (base && version < base) {
        try {
          Object.keys(sessionStorage)
            .filter(k => k.indexOf(DRAFT_PREFIX) === 0 && k !== BASE_KEY)
            .forEach(k => sessionStorage.removeItem(k));
        } catch (_) {  }
        window.NMS.setPendingChanges(0);
        staleBase = { from: base, to: version };
      }

      try { sessionStorage.setItem(BASE_KEY, String(version)); } catch (_) {  }
    },
  };

  let staleBase = null;

  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
      if (!staleBase) return;
      const { from, to } = staleBase;
      staleBase = null;
      window.NMS.notice({
        title: 'Staged changes discarded',
        message: 'Staged changes were discarded. Nothing was published.',
        detail: `They were made against configuration version ${from}, but the appliance is now on `
              + `version ${to} — the configuration they referred to no longer exists `
              + `(a reset or a rollback).`,
      });
    }, 0);
  });
})();
