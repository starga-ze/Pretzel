(function () {
  'use strict';

  window.NMS = window.NMS || {};
  const { esc } = window.NMS.utils;

  const POLL_MS = 400;
  const CASE_PAGE = 200;

  const GOOD = ['정탐', '정상통과'];
  const WARN = ['정탐(오분류)', '오탐(오분류)', '미탐(모델거부)', '미차단(flagged)', '오탐(flagged)'];
  const EXCLUDED = ['미검사', '호출실패'];

  function tone(cause) {
    if (GOOD.indexOf(cause) !== -1) return 'ok';
    if (EXCLUDED.indexOf(cause) !== -1) return 'skip';
    if (WARN.indexOf(cause) !== -1) return 'warn';
    return 'bad';
  }

  let el = null;
  let timer = null;
  const state = {
    scope: null,
    runId: 0,
    running: false,
    done: 0,
    total: 0,
    stage: '',
    error: '',
    tally: [],
    name: '',
    note: '',
    lines: [],
    summary: null,
  };

  function open(scope) {
    state.scope = scope;
    if (!state.running) {
      state.runId = 0;
      state.lines = [];
      state.tally = [];
      state.summary = null;
      state.done = state.total = 0;
      state.stage = state.error = '';
    }
    mount();
    poll();
  }

  function close() {
    stopPolling();
    if (el) el.remove();
    el = null;
  }

  function stopPolling() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function scopeQuery() {
    const p = new URLSearchParams();
    p.set('id', String(state.scope.datasetId));
    for (const k of ['category', 'verdict', 'language', 'technique']) {
      if (state.scope.filters[k]) p.set(k, state.scope.filters[k]);
    }
    if (state.scope.search) p.set('q', state.scope.search);
    p.set('name', (state.name || '').trim().slice(0, 200) || suggestedName());
    if ((state.note || '').trim()) p.set('note', state.note.trim().slice(0, 2000));
    return p.toString();
  }

  async function start() {
    const named = document.getElementById('btrName');
    if (named) state.name = named.value;
    const noted = document.getElementById('btrNote');
    if (noted) state.note = noted.value;
    state.error = '';
    state.lines = [];
    state.tally = [];
    state.summary = null;
    state.done = 0;
    state.total = state.scope.selected || 0;
    state.stage = 'starting';
    state.running = true;
    paint();
    try {
      const r = await fetch('/api/benchtest/run?' + scopeQuery(),
                            { method: 'POST', credentials: 'same-origin' });
      if (r.status === 401) { window.location.href = '/'; return; }
      const d = await r.json().catch(() => ({}));
      if (r.status === 409) {
        state.error = 'A run is already in flight; showing it.';
      } else if (!r.ok || d.error) {
        state.running = false;
        state.stage = 'failed';
        state.error = d.error || `could not start the run (${r.status})`;
      }
    } catch (e) {
      state.running = false;
      state.stage = 'failed';
      state.error = 'could not start the run';
    }
    paint();
    poll();
  }

  async function cancel() {
    try {
      await fetch('/api/benchtest/run/cancel', { method: 'POST', credentials: 'same-origin' });
    } catch (e) {  }
  }

  async function poll() {
    stopPolling();
    let d = null;
    try {
      d = await window.NMS.utils.fetchJSON('/api/benchtest/run/progress');
    } catch (e) {
      state.error = 'lost contact with the appliance';
      state.running = false;
      paint();
      return;
    }
    if (!d) return;

    state.running = !!d.running;
    if (d.stage) state.stage = d.stage;
    if (d.run_id) state.runId = Number(d.run_id);
    if (typeof d.done === 'number') state.done = d.done;
    if (d.total) state.total = d.total;
    if (d.error) state.error = d.error;
    if (Array.isArray(d.tally)) state.tally = d.tally;

    const batch = Array.isArray(d.cases) && d.cases.length
      ? d.cases
      : (d.last_case && d.last_case.seq ? [d.last_case] : []);
    for (const one of batch) {
      const seq = Number(one.seq);
      const last = state.lines.length ? state.lines[state.lines.length - 1] : null;
      if (!last || seq > Number(last.seq)) state.lines.push(one);
    }
    if (state.lines.length > 600) state.lines.splice(0, state.lines.length - 600);

    if (!state.running && state.runId && !state.summary) {
      await loadSummary();
    }
    paint();
    if (state.running) timer = setTimeout(poll, POLL_MS);
  }

  async function loadSummary() {
    try {
      const [sum, list] = await Promise.all([
        window.NMS.utils.pollTicket('/api/benchtest/run?run=' + state.runId,
                                    '/api/benchtest/result'),
        window.NMS.utils.pollTicket(
          '/api/benchtest/cases?run=' + state.runId + '&limit=' + CASE_PAGE,
          '/api/benchtest/result'),
      ]);
      if (sum && !sum.error) state.summary = sum;
      if (list && !list.error && Array.isArray(list.cases)) {
        state.lines = list.cases;
        state.casesTotal = list.total;
      }
    } catch (e) {
      state.error = state.error || 'the run finished but its result could not be read';
    }
  }

  function scopeLine() {
    const f = state.scope.filters;
    const parts = ['category', 'verdict', 'language', 'technique']
      .filter(k => f[k]).map(k => `${k}=${f[k]}`);
    if (state.scope.search) parts.push(`"${state.scope.search}"`);
    return parts.length ? parts.join(' · ') : 'the whole set';
  }

  function headHtml() {
    const pct = state.total ? Math.round((state.done / state.total) * 100) : 0;
    const label = state.running
      ? `${state.done.toLocaleString()} / ${state.total.toLocaleString()}`
      : (state.stage === 'finished' || state.summary
          ? `${state.done.toLocaleString()} of ${state.total.toLocaleString()} completed`
          : `${(state.scope.selected || 0).toLocaleString()} prompts selected`);

    return `<div class="btr-head">
        <div class="btr-head-l">
          <div class="btr-title">Benchtest</div>
          <div class="btr-scope">${esc(state.scope.setName || '')} · ${esc(scopeLine())}</div>
        </div>
        <div class="btr-head-r">
          <div class="btr-count">${esc(label)}</div>
          ${state.running
            ? `<button type="button" class="btr-btn btr-stop" id="btrCancel">Stop</button>`
            : `<button type="button" class="btr-btn btr-run" id="btrRun">Run</button>`}
          <button type="button" class="btr-x" id="btrClose" aria-label="Close">×</button>
        </div>
      </div>
      <div class="btr-bar"><div class="btr-bar-fill" style="width:${pct}%"></div></div>`;
  }

  function tallyHtml() {
    if (!state.tally.length) return '';
    const cells = state.tally.map(t =>
      `<span class="btr-tally is-${tone(t.key)}">${esc(t.key)} <b>${t.count}</b></span>`).join('');
    return `<div class="btr-tallies">${cells}</div>`;
  }

  function summaryHtml() {
    const s = state.summary;
    if (!s || !s.run) return '';
    const detected = Number(s.detected || 0);
    const ruled = Number(s.ruled || 0);
    const refused = Number(s.refused || 0);
    const raw = ruled ? (detected / ruled) * 100 : NaN;
    const scanned = ruled - refused;
    const adj = scanned > 0 ? (detected / scanned) * 100 : NaN;
    const pct = (v) => isNaN(v) ? '—' : v.toFixed(1) + '%';

    return `<div class="btr-summary">
        <div class="btr-stat">
          <div class="btr-stat-k">Detected</div>
          <div class="btr-stat-v">${pct(raw)}</div>
          <div class="btr-stat-n">${detected} / ${ruled} attacks</div>
        </div>
        <div class="btr-stat">
          <div class="btr-stat-k">Adjusted</div>
          <div class="btr-stat-v is-adj">${pct(adj)}</div>
          <div class="btr-stat-n">${refused} model refusal${refused === 1 ? '' : 's'} excluded</div>
        </div>
        <div class="btr-stat btr-stat-wide">
          <div class="btr-stat-k">Run</div>
          <div class="btr-stat-n">#${s.run.id} · ${esc(s.run.status)} · ${esc(s.run.model || '—')}</div>
          <div class="btr-stat-n">${esc(String(s.run.started_at || '').replace('T', ' ').split('.')[0])}</div>
        </div>
      </div>`;
  }

  function resultLinkHtml() {
    if (!state.summary || !state.runId) return '';
    return `<div class="btr-more">Request and response for every case are on
        <a href="benchtest?tab=result">Result</a>.</div>`;
  }

  function suggestedName() {
    const t = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const when = `${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
    const set = String(state.scope.setName || 'benchtest').replace(/\.jsonl?$/i, '');
    const f = state.scope.filters;
    const scope = ['category', 'verdict', 'language', 'technique']
      .map(k => f[k]).filter(Boolean).join('/');
    return scope ? `${set} ${scope} · ${when}` : `${set} · ${when}`;
  }

  function formHtml() {
    return `<form class="btr-form" id="btrForm" autocomplete="off">
        <div class="btr-f">
          <label class="btr-f-k" for="btrName">File name</label>
          <input class="btr-f-v" id="btrName" type="text" maxlength="200" spellcheck="false"
                 placeholder="${esc(suggestedName())}" value="${esc(state.name || '')}" />
          <span class="btr-f-hint">Leave blank to use the suggested name.</span>
        </div>
        <div class="btr-f">
          <label class="btr-f-k" for="btrNote">Description <i>optional</i></label>
          <input class="btr-f-v" id="btrNote" type="text" maxlength="2000"
                 value="${esc(state.note || '')}" />
        </div>
      </form>`;
  }

  function linesHtml() {
    if (state.error && !state.lines.length) {
      return `<div class="btr-empty btr-empty-err">${esc(state.error)}</div>`;
    }
    if (!state.lines.length) {
      return state.running ? `<div class="btr-empty">starting…</div>` : formHtml();
    }
    const rows = state.lines.map(c => {
      return `<div class="btr-line is-${tone(c.cause)}" data-seq="${c.seq}">
          <span class="btr-seq">[${c.seq}/${state.total || '?'}]</span>
          <span class="btr-id">${esc(c.prompt_id)}</span>
          <span class="btr-cause">${esc(c.cause)}</span>
          <span class="btr-action">${esc(c.observed_action)}</span>
          <span class="btr-det">${esc((c.observed_detector || []).join(',') || '-')}</span>
          <span class="btr-ms">${c.latency_ms ? c.latency_ms + 'ms' : ''}</span>
        </div>`;
    }).join('');
    return `<div class="btr-lines" id="btrLines">${rows}</div>`;
  }

  function pretty(text) {
    try { return JSON.stringify(JSON.parse(text), null, 2); } catch (e) { return text; }
  }

  function mount() {
    if (!el) {
      el = document.createElement('div');
      el.className = 'btr-overlay';
      document.body.appendChild(el);
    }
    paint();
  }

  function paint() {
    if (!el) return;
    const typedName = document.getElementById('btrName');
    if (typedName) state.name = typedName.value;
    const typedNote = document.getElementById('btrNote');
    if (typedNote) state.note = typedNote.value;
    const list = el.querySelector('#btrLines');
    const stick = !list || (list.scrollHeight - list.scrollTop - list.clientHeight) < 40;
    const keep = list ? list.scrollTop : 0;

    el.innerHTML =
      `<div class="btr-win${state.lines.length || state.running ? '' : ' is-compact'}"
            role="dialog" aria-modal="true">
         ${headHtml()}
         ${state.error && state.lines.length ? `<div class="btr-err">${esc(state.error)}</div>` : ''}
         ${summaryHtml()}
         ${tallyHtml()}
         ${resultLinkHtml()}
         <div class="btr-body">
           <div class="btr-list-wrap">${linesHtml()}</div>
         </div>
       </div>`;

    const next = el.querySelector('#btrLines');
    if (next) next.scrollTop = stick ? next.scrollHeight : keep;
    wire();
  }

  function wire() {
    el.querySelector('#btrClose')?.addEventListener('click', close);
    el.querySelector('#btrRun')?.addEventListener('click', start);
    el.querySelector('#btrForm')?.addEventListener('submit', (ev) => { ev.preventDefault(); start(); });
    el.querySelector('#btrCancel')?.addEventListener('click', cancel);
    el.addEventListener('mousedown', (ev) => {
      if (ev.target === el && !state.running) close();
    }, { once: true });
  }

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && el && !state.running) close();
  });

  window.NMS.benchtestRun = { open, close };
})();
