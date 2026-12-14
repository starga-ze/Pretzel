(function () {
  'use strict';

  window.NMS = window.NMS || {};
  const { esc } = window.NMS.utils;
  const modal = () => window.NMS.modal;

  const MAX_BYTES = 32 * 1024 * 1024;

  let sets = null;
  let msg = null;
  let busy = false;

  const IC = window.NMS.utils.icons;

  const trimTs = (s) => (s ? String(s).split('.')[0].replace('T', ' ') : '—');

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  async function load() {
    try {
      const d = await window.NMS.utils.pollTicket(
        '/api/benchtest/datasets', '/api/benchtest/result');
      if (!d) return;
      sets = Array.isArray(d.datasets) ? d.datasets : [];
      if (d.error) msg = { text: d.error, err: true };
    } catch (e) {
      sets = [];
      msg = { text: 'could not read the benchtest sets', err: true };
    }
    render();
  }

  function render() {
    const mount = document.getElementById('benchtestMount');
    if (!mount) return;

    const total = sets ? sets.length : 0;
    const rows = sets ? sets.reduce((a, s) => a + (Number(s.row_count) || 0), 0) : 0;
    const newest = sets && sets.length ? sets[0] : null;

    mount.innerHTML =
      `<div class="info-card op-card">
         <div class="info-card-title">Benchtest Data
           <span class="info-hint">jsonl</span></div>

         <div class="info-row"><span class="info-label">Sets</span>
           <span class="info-value">${sets === null ? '—' : total}</span></div>
         <div class="info-row"><span class="info-label">Prompts</span>
           <span class="info-value">${sets === null ? '—' : rows.toLocaleString()}</span></div>
         <div class="info-row"><span class="info-label">Latest</span>
           <span class="info-value">${newest ? esc(newest.name) + ' · ' + esc(trimTs(newest.uploaded_at)) : '—'}</span></div>

         <div class="op-toolbar">
           <button class="op-btn" id="btView" ${total ? '' : 'disabled'}
                   title="Open the benchtest browser">${IC.view}<span>View</span></button>
           <span class="op-sep"></span>
           <button class="op-btn" id="btImport" ${busy ? 'disabled' : ''}
                   title="Upload a .jsonl set to the appliance">${IC.imp}<span>Import</span></button>
           <button class="op-btn" id="btExport" ${total && !busy ? '' : 'disabled'}
                   title="Download a stored set to this device">${IC.exp}<span>Export</span></button>
           <input type="file" id="btFile" accept="application/jsonl,application/json,.jsonl,.json" hidden>
         </div>

         ${msg ? `<div class="op-msg ${msg.err ? 'err' : 'ok'}">${esc(msg.text)}</div>` : ''}
       </div>`;

    wire();
  }

  function setMsg(text, err) { msg = { text, err: !!err }; render(); }

  async function doImport(file) {
    if (!file) return;
    if (file.size > MAX_BYTES) {
      return setMsg(`${file.name} is ${fmtBytes(file.size)}; the limit is ${fmtBytes(MAX_BYTES)}.`, true);
    }
    if (!file.size) return setMsg(`${file.name} is empty.`, true);

    busy = true;
    setMsg(`Uploading ${file.name}…`, false);
    try {
      const d = await window.NMS.utils.pollTicket(
        '/api/benchtest/datasets?filename=' + encodeURIComponent(file.name),
        '/api/benchtest/result',
        { dispatch: { method: 'POST', headers: { 'Content-Type': 'application/x-ndjson' }, body: file },
          everyMs: 400, tries: 150 });
      if (!d) return;

      if (d.duplicate && d.dataset) {
        setMsg(`Already stored as "${d.dataset.name}" (${trimTs(d.dataset.uploaded_at)}).`, false);
      } else if (d.error) {
        showProblems(file.name, d.error, d.problems || []);
        setMsg(d.error || `Could not import ${file.name}.`, true);
      } else if (d.dataset) {
        setMsg(`Imported "${d.dataset.name}" — ${Number(d.dataset.row_count).toLocaleString()} prompts.`, false);
      } else {
        setMsg(`Imported ${file.name}.`, false);
      }
    } catch (e) {
      setMsg(`Could not import ${file.name}.`, true);
    }
    busy = false;
    load();
  }

  function showProblems(filename, message, problems) {
    if (!problems.length || !modal()) return;
    const list = problems.map(p => `<li>${esc(p)}</li>`).join('');
    modal().open({
      title: 'Import rejected',
      body: `<p class="field-hint">${esc(filename)} — ${esc(message)}</p>
             <ul class="bt-problems">${list}</ul>`,
      okLabel: 'Close',
      onOk: () => true,
    });
  }

  function doExport() {
    if (!sets || !sets.length) return;
    if (sets.length === 1) return download(sets[0]);
    if (!modal()) return download(sets[0]);

    const options = sets.map(s =>
      `<option value="${esc(String(s.id))}">${esc(s.name)} — ${Number(s.row_count).toLocaleString()} prompts, ${esc(trimTs(s.uploaded_at))}</option>`
    ).join('');
    modal().open({
      title: 'Export benchtest set',
      body: `<label class="field-label" for="btExportPick">Set</label>
             <select class="input" id="btExportPick">${options}</select>`,
      okLabel: 'Download',
      onOk: () => {
        const pick = document.getElementById('btExportPick');
        const chosen = sets.find(s => String(s.id) === (pick && pick.value));
        if (chosen) download(chosen);
        return true;
      },
    });
  }

  async function download(set) {
    setMsg(`Preparing "${set.name}"…`, false);
    try {
      const first = await window.NMS.utils.fetchJSON(
        '/api/benchtest/export?id=' + encodeURIComponent(set.id));
      if (!first) return;
      if (first.error) return setMsg(first.error, true);
      if (!first.ticket) throw new Error('no ticket');

      const url = '/api/benchtest/result?ticket=' + first.ticket;
      for (let i = 0; i < 150; i++) {
        await new Promise(r => setTimeout(r, 400));
        const r = await fetch(url, { credentials: 'same-origin' });
        if (r.status === 401) { window.location.href = '/'; return; }

        const type = r.headers.get('content-type') || '';
        if (type.indexOf('json') !== -1) {
          const d = await r.json().catch(() => ({}));
          if (d.status === 'pending') continue;
          return setMsg(d.error || `Could not export "${set.name}".`, true);
        }
        if (!r.ok) throw new Error(r.status);

        const blob = await r.blob();
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = /\.jsonl?$/i.test(set.filename || '') ? set.filename : `${set.name}.jsonl`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(href);
        return setMsg(`Exported "${set.name}".`, false);
      }
      setMsg(`Timed out exporting "${set.name}".`, true);
    } catch (e) {
      setMsg(`Could not export "${set.name}".`, true);
    }
  }

  function wire() {
    const file = document.getElementById('btFile');
    document.getElementById('btImport')?.addEventListener('click', () => file && file.click());
    file?.addEventListener('change', () => {
      const chosen = file.files && file.files[0];
      file.value = '';
      doImport(chosen);
    });
    document.getElementById('btExport')?.addEventListener('click', doExport);
    document.getElementById('btView')?.addEventListener('click', () => {
      window.location.href = 'benchtest';
    });
  }

  async function mount() {
    render();
    await load();
  }

  window.NMS.benchtestCard = { mount };
})();
