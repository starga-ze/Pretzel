(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const providers = [];

  const anyDirty = () => providers.some(p => p.dirty());

  function refresh() {
    const n = collectChanges().length;
    window.NMS.setPendingChanges(n || (anyDirty() ? 1 : 0));
  }

  const ENTITY_LABELS = {
    sites:           'Site',
    ngfw_devices:    'NGFW Device',
    sase_devices:    'SASE Device',
    api_credentials: 'API Credential',
    endpoints:       'API Endpoint',
    connectors:      'API Connector',
    ai_providers:    'AI Provider',
    ai_route:        'AI Route',
    users:           'User Account',
    api_keys:        'Stored API Key',
    passwords:       'Account Password',
  };

  const labelFor = (key) => ENTITY_LABELS[key]
    || key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  const identityOf = (o, i) => (o && (o.oid || o.id || o.uuid || o.username || o.name)) || ('#' + i);
  const displayName = (o, id) =>
    (o && (o.name || o.username || o.label || o.target)) || String(id);

  const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function pairRows(type, beforeVal, afterVal, meta) {
    const rows = [];
    const push = (id, b, a) => {
      if (same(b, a)) return;
      rows.push(Object.assign({
        type,
        id: String(id),
        name: displayName(a === undefined ? b : a, id),
        change: b === undefined ? 'Added' : (a === undefined ? 'Removed' : 'Modified'),
        before: b,
        after: a,
      }, meta));
    };

    if (Array.isArray(beforeVal) || Array.isArray(afterVal)) {
      const bArr = Array.isArray(beforeVal) ? beforeVal : [];
      const aArr = Array.isArray(afterVal) ? afterVal : [];
      const bMap = new Map(bArr.map((o, i) => [identityOf(o, i), o]));
      const aMap = new Map(aArr.map((o, i) => [identityOf(o, i), o]));
      aMap.forEach((a, id) => push(id, bMap.get(id), a));
      bMap.forEach((b, id) => { if (!aMap.has(id)) push(id, b, undefined); });
      return rows;
    }

    if (isPlainObject(beforeVal) || isPlainObject(afterVal)) {
      const b = isPlainObject(beforeVal) ? beforeVal : {};
      const a = isPlainObject(afterVal) ? afterVal : {};
      Object.keys(a).forEach(k => push(k, Object.prototype.hasOwnProperty.call(b, k) ? b[k] : undefined, a[k]));
      Object.keys(b).forEach(k => {
        if (!Object.prototype.hasOwnProperty.call(a, k)) push(k, b[k], undefined);
      });
      return rows;
    }

    push(type, beforeVal, afterVal);
    return rows;
  }

  function collectChanges() {
    const out = [];
    providers.filter(p => p.dirty()).forEach(p => {
      const meta = {
        draftKey: p.key,
        stamp: window.NMS.draft.stampOf(p.key),
        editor: window.NMS.currentUser || null,
      };

      if (typeof p.changes === 'function') {
        p.changes().forEach(r => out.push(Object.assign({}, meta, r)));
        return;
      }

      let before, after;
      try { before = p.before() || {}; after = p.after() || {}; }
      catch (_) { return; }

      const keys = new Set(Object.keys(before).concat(Object.keys(after)));
      keys.forEach(k => {
        pairRows(labelFor(k), before[k], after[k], meta).forEach(r => out.push(r));
      });
    });
    return out;
  }

  window.NMS.collectChanges = collectChanges;

  window.NMS.staging = {
    register(provider) { providers.push(provider); return provider; },
    refresh,
    anyDirty,
    dirtyKeys: () => providers.filter(p => p.dirty()).map(p => p.key),

    publish() {
      const dirty = providers.filter(p => p.dirty());
      if (!dirty.length) return;
      const payload = [];
      let problems = [];
      dirty.forEach(p => {
        payload.push.apply(payload, p.payload());
        if (typeof p.problems === 'function') problems = problems.concat(p.problems());
      });
      window.NMS.reviewFlow({
        payload, problems,
        changes: collectChanges(),
        onPublished: () => { dirty.forEach(p => p.onPublished()); refresh(); },
      });
    },

    revert(flowOpts) {
      const dirty = providers.filter(p => p.dirty());
      if (!dirty.length) return;

      const missing = dirty.filter(p => typeof p.revert !== 'function');
      if (missing.length) {
        window.NMS.notice(`Revert is unavailable — ${missing.map(p => p.key).join(', ')} cannot be `
                        + 'reverted. Nothing was discarded.');
        return;
      }

      window.NMS.revertFlow({
        dirty,
        onCancel: (flowOpts || {}).onCancel,
        onReverted: () => { dirty.forEach(p => p.revert()); refresh(); },
      });
    },
  };

  window.NMS.onCommit(() => window.NMS.staging.publish());
})();
