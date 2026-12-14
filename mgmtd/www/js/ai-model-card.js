(function () {
  'use strict';

  window.NMS = window.NMS || {};
  const { esc } = window.NMS.utils;
  const modal = () => window.NMS.modal;

  const VENDORS = [
    { id: 'openai',    label: 'OpenAI' },
    { id: 'google',    label: 'Google' },
    { id: 'anthropic', label: 'Anthropic' },
  ];

  let catalog = null;
  let keyed = null;
  let msg = null;
  let busy = false;

  const IC = window.NMS.utils.icons;

  const trimTs = (s) => (s ? String(s).split('.')[0].replace('T', ' ') : '—');

  async function load() {
    try {
      const [c, k] = await Promise.all([
        window.NMS.utils.fetchJSON('/api/ai/models'),
        window.NMS.utils.fetchJSON('/api/ai/credentials'),
      ]);
      if (!c || !k) return;

      catalog = (c && typeof c === 'object' && !c.error) ? c : {};
      if (c && c.error) msg = { text: c.error, err: true };

      keyed = new Set();
      const provs = (k && k.providers && typeof k.providers === 'object') ? k.providers : {};
      Object.keys(provs).forEach((id) => { if (provs[id] && provs[id].stored) keyed.add(id); });
    } catch (e) {
      catalog = {};
      keyed = new Set();
      msg = { text: 'could not read the model catalog', err: true };
    }
    render();
  }

  function vendorRow(v) {
    const entry = catalog && catalog[v.id];
    const hasKey = keyed ? keyed.has(v.id) : false;

    let value;
    if (catalog === null) value = '—';
    else if (!hasKey) value = '<span class="muted">no API key stored</span>';
    else if (!entry) value = '<span class="muted">not fetched yet</span>';
    else {
      const n = Array.isArray(entry.models) ? entry.models.length : 0;
      value = `${n} model${n === 1 ? '' : 's'} · ${esc(trimTs(entry.fetched_at))}`;
    }

    return `<div class="info-row"><span class="info-label">${esc(v.label)}</span>
              <span class="info-value">${value}</span></div>`;
  }

  function render() {
    const mount = document.getElementById('aiModelMount');
    if (!mount) return;

    const anyKeyed = keyed ? VENDORS.some(v => keyed.has(v.id)) : false;

    mount.innerHTML =
      `<div class="info-card op-card">
         <div class="info-card-title">AI Model
           <span class="info-hint">per vendor</span></div>

         ${VENDORS.map(vendorRow).join('')}

         <div class="op-toolbar">
           <button class="op-btn op-btn-primary" id="aiModelUpdate" ${anyKeyed && !busy ? '' : 'disabled'}
                   title="Fetch a vendor's model list with its stored API key">${IC.update}<span>Update</span></button>
         </div>

         ${!anyKeyed && keyed !== null
            ? '<p class="field-hint">No vendor has an API key stored. Add one in Configuration ▸ AI Provider first.</p>'
            : ''}
         ${msg ? `<div class="op-msg ${msg.err ? 'err' : 'ok'}">${esc(msg.text)}</div>` : ''}
       </div>`;

    wire();
  }

  function setMsg(text, err) { msg = { text, err: !!err }; render(); }

  const modalStep = { at: null };

  let runs = {};

  const STATE_LABEL = {
    waiting: 'waiting', running: 'asking…', ok: 'updated', failed: 'failed', skipped: 'skipped',
  };

  function paint(title, bodyHtml, footHtml) {
    const ov = modal().open(title, bodyHtml, footHtml);
    ov.querySelectorAll('[data-act]').forEach(
      el => el.addEventListener('click', () => ACTIONS[el.dataset.act]?.()));
    return ov;
  }

  function runRow(v) {
    const r = runs[v.id] || { state: 'waiting', detail: '' };
    return `<div class="info-row">
              <span class="info-label">${esc(v.label)}</span>
              <span class="info-value">
                ${r.detail ? `<span class="muted">${esc(r.detail)}</span>` : ''}
                <span class="aim-state aim-state-${r.state}">${STATE_LABEL[r.state] || r.state}</span>
              </span>
            </div>`;
  }

  function renderWindow() {
    if (modalStep.at === 'confirm') {
      const ready = VENDORS.filter(v => keyed && keyed.has(v.id));
      const without = VENDORS.filter(v => !(keyed && keyed.has(v.id)));
      return paint('Update AI models',
        `<p class="dlg-lede">Asks each vendor for the models this appliance's account serves and
            replaces the stored list with what comes back.</p>
         <dl class="dlg-facts">
           <dt>Will be asked</dt>
           <dd>${ready.map(v => esc(v.label)).join(', ') || 'none'}</dd>
           ${without.length ? `<dt>Skipped</dt>
             <dd>${without.map(v => esc(v.label)).join(', ')} — no API key</dd>` : ''}
         </dl>
         ${ready.length
           ? `<div class="dlg-note">A vendor that cannot be reached keeps the list it has, so a
                failed update never empties a catalogue.</div>`
           : `<div class="dlg-note">No vendor has an API key stored, so there is nothing to ask.
                Add a key under Configuration before updating.</div>`}`,
        `<button class="btn-sm" data-act="close">Cancel</button>
         <button class="btn-sm btn-primary" data-act="start" ${ready.length ? '' : 'disabled'}>Update all</button>`);
    }

    if (modalStep.at === 'running' || modalStep.at === 'ended') {
      const ended = modalStep.at === 'ended';
      const okCount = VENDORS.filter(v => (runs[v.id] || {}).state === 'ok').length;
      return paint(ended ? 'Update finished' : 'Updating AI models',
        `${VENDORS.map(runRow).join('')}
         <p class="field-hint">${ended
            ? `${okCount} of ${VENDORS.length} vendors updated.`
            : 'One vendor at a time — each is an internet round trip.'}</p>`,
        ended
          ? `<button class="btn-sm btn-primary" data-act="close">Close</button>`
          : `<button class="btn-sm" data-act="close" disabled>Working…</button>`);
    }
    return null;
  }

  const ACTIONS = {
    close() { modalStep.at = null; modal().close(); },
    start() { runAll(); },
  };

  function openConfirm() {
    runs = {};
    modalStep.at = 'confirm';
    renderWindow();
  }

  async function runAll() {
    modalStep.at = 'running';
    runs = {};
    VENDORS.forEach((v) => {
      runs[v.id] = (keyed && keyed.has(v.id))
        ? { state: 'waiting', detail: '' }
        : { state: 'skipped', detail: 'no API key stored' };
    });
    renderWindow();

    busy = true;
    render();

    for (const v of VENDORS) {
      if (runs[v.id].state !== 'waiting') continue;

      runs[v.id] = { state: 'running', detail: '' };
      renderWindow();

      const r = await fetchVendor(v.id);
      runs[v.id] = r;
      renderWindow();
    }

    modalStep.at = 'ended';
    renderWindow();

    busy = false;
    const okCount = VENDORS.filter(v => runs[v.id].state === 'ok').length;
    const failed = VENDORS.filter(v => runs[v.id].state === 'failed');
    setMsg(failed.length
      ? `${okCount} updated, ${failed.length} failed — see the window for which.`
      : `${okCount} vendor${okCount === 1 ? '' : 's'} updated.`, failed.length > 0);
    await load();
  }

  async function fetchVendor(provider) {
    try {
      const d = await window.NMS.utils.pollTicket(
        '/api/ai/models/update', '/api/ai/models/update-result',
        { dispatch: { method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ id: provider }) },
          everyMs: 500, tries: 80 });
      if (!d) return { state: 'failed', detail: 'signed out' };

      if (d.ok) {
        const n = Number(d.count) || 0;
        return { state: 'ok', detail: `${n} model${n === 1 ? '' : 's'}` };
      }
      return { state: 'failed', detail: d.message || d.error || 'the update failed' };
    } catch (e) {
      return { state: 'failed', detail: 'did not finish in time' };
    }
  }

  function wire() {
    document.getElementById('aiModelUpdate')?.addEventListener('click', openConfirm);
  }

  async function mount() {
    render();
    await load();
  }

  window.NMS.aiModelCard = { mount };
})();
