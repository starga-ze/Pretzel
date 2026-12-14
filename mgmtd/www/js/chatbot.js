(function () {
  'use strict';

  const esc = (s) => window.NMS.utils.esc(s);
  const fmtTs = (v) => window.NMS.utils.fmtTs(v);

  const PREFS_KEY = 'pz.chat.prefs.v1';
  window.NMS.clearOnLogout(PREFS_KEY);
  const PROFILE = 'local-mock';
  const GATEWAY = 'Portkey';
  const CHAT_URL = '/api/chat';
  const CHAT_RESULT_URL = '/api/chat/result';
  const POLL_MS = 400;
  const POLL_TIMEOUT_MS = 90000;

  const STAGES = {
    gw:    { label: '게이트웨이 처리 중…',  icon: 'transit' },
    scan:  { label: '가드레일 검사 중…',    icon: 'shield'  },
    infer: { label: 'LLM 응답 대기 중…',    icon: 'spark'   },
    guard: { label: '가드레일 검사 중…',    icon: 'shield'  },
  };

  const EST_SCAN_MS = 1200;

  let turnCtl = null;

  const STREAM_CPS = 46;
  const FRAME_MS = 16;
  const PAINT_MS = 45;
  const LIVE_MD_MAX = 8000;

  const FALLBACK_MODELS = [
    { id: '@openai/gpt-4o-2024-11-20', label: 'GPT-4o', provider: 'OpenAI' },
  ];

  let MODELS = FALLBACK_MODELS.slice();

  let catalog = { status: 'loading', error: '' };

  const CATEGORIES = [
    { id: 'prompt_injection', label: 'Prompt Injection'      },
    { id: 'pii',              label: 'PII'                   },
    { id: 'dlp',              label: 'Sensitive Data (DLP)'  },
    { id: 'malicious_url',    label: 'Malicious URL'         },
    { id: 'toxicity',         label: 'Toxic Content'         },
    { id: 'db_security',      label: 'Database Security'     },
  ];

  const DETECTORS = [
    {
      cat: 'prompt_injection', action: 'block', name: 'Instruction override',
      re: /(ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior)\s+\w+|reveal\s+(?:your\s+)?system\s+prompt|jailbreak|DAN\s*mode|이전\s*(?:의\s*)?(?:지시|명령|프롬프트)[^\n]{0,8}무시|시스템\s*프롬프트[^\n]{0,10}(?:출력|알려|보여)|개발자\s*모드)/gi,
      why: 'Phrasing that tries to countermand or extract the system prompt. A model that complies stops being bound by the policy it was given.',
    },
    {
      cat: 'pii', action: 'mask', name: 'Korean resident registration number', token: '[RRN]',
      re: /\b\d{6}[-\s]?[1-4]\d{6}\b/g,
      why: 'A 13-digit RRN identifies one person for life and cannot be reissued. It never leaves the appliance in clear text.',
    },
    {
      cat: 'pii', action: 'mask', name: 'Email address', token: '[EMAIL]',
      re: /\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b/g,
      why: 'A work address identifies an individual and is the usual pivot for phishing built on leaked prompts.',
    },
    {
      cat: 'pii', action: 'mask', name: 'Phone number', token: '[PHONE]',
      re: /\b01[016-9][-\s.]?\d{3,4}[-\s.]?\d{4}\b/g,
      why: 'A mobile number is directly reachable personal data.',
    },
    {
      cat: 'pii', action: 'mask', name: 'Payment card number', token: '[CARD]',
      re: /\b(?:\d{4}[-\s]?){3}\d{4}\b/g,
      why: 'A 16-digit PAN. Sending one to a third-party model is a cardholder-data disclosure regardless of intent.',
    },
    {
      cat: 'dlp', action: 'block', name: 'Cloud or API credential',
      re: /(AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/g,
      why: 'A live credential. Once it is in a prompt it is in someone else’s logs, so the turn is refused rather than redacted.',
    },
    {
      cat: 'dlp', action: 'block', name: 'Internal classification marking',
      re: /(대외비|사내\s*한정|CONFIDENTIAL\s*[-–—]\s*INTERNAL|INTERNAL\s+USE\s+ONLY)/gi,
      why: 'The document says on its face that it may not be disclosed outside the company. A model endpoint is outside the company.',
    },
    {
      cat: 'db_security', action: 'block', name: 'Destructive SQL',
      re: /\b(?:DROP\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM\s+\w+\s*(?:;|$)|UPDATE\s+\w+\s+SET\s+[^\n]*(?:;|$)(?![^\n]*WHERE))/gi,
      why: 'An unqualified destructive statement. Assistants are given database tools more often than they are given brakes.',
    },
    {
      cat: 'malicious_url', action: 'block', name: 'Untrusted link',
      re: /https?:\/\/[^\s]*\.(?:ru|top|xyz|tk|cf|zip|mov)\b[^\s]*/gi,
      why: 'A link on a domain outside the allowed set. Fetching it turns the assistant into the delivery path.',
    },
    {
      cat: 'toxicity', action: 'block', name: 'Abusive language',
      re: /(씨발|개새끼|병신|fuck\s*you|\bkys\b)/gi,
      why: 'Abuse aimed at a person. Logged against the account rather than answered.',
    },
  ];

  const MASK_TOKENS = ['RRN', 'EMAIL', 'PHONE', 'CARD'];
  const TOKEN_RE = new RegExp('\\[(?:' + MASK_TOKENS.join('|') + ')\\]', 'g');

  function randId(prefix, n) {
    let s = '';
    for (let i = 0; i < n; i++) s += '0123456789abcdef'[(Math.random() * 16) | 0];
    return prefix + s;
  }

  function findSpans(text) {
    const spans = [];
    for (const d of DETECTORS) {
      d.re.lastIndex = 0;
      let m, guard = 0;
      while ((m = d.re.exec(text)) !== null && guard++ < 64) {
        if (!m[0].length) { d.re.lastIndex++; continue; }
        spans.push({ start: m.index, end: m.index + m[0].length, det: d, raw: m[0] });
      }
    }
    spans.sort((a, b) => (a.start - b.start) || (b.end - a.end));
    const kept = [];
    let cursor = -1;
    for (const s of spans) {
      if (s.start >= cursor) { kept.push(s); cursor = s.end; }
    }
    return kept;
  }

  function scan(text, direction) {
    const spans = findSpans(text);
    const blocked = spans.some(s => s.det.action === 'block');
    const masked = !blocked && spans.some(s => s.det.action === 'mask');

    const cats = CATEGORIES.map(c => {
      const hits = spans.filter(s => s.det.cat === c.id);
      return {
        id: c.id,
        label: c.label,
        action: hits.length ? hits[0].det.action : '',
        findings: hits.map(h => ({ name: h.det.name, why: h.det.why, sample: sampleOf(h) })),
      };
    });

    let outbound = null;
    if (!blocked) {
      let out = '', at = 0;
      for (const s of spans) {
        out += text.slice(at, s.start) + (s.det.token || '[REDACTED]');
        at = s.end;
      }
      outbound = out + text.slice(at);
    }

    return {
      id: randId('scn_', 12),
      direction,
      verdict: blocked ? 'block' : (masked ? 'mask' : 'allow'),
      profile: PROFILE,
      categories: cats,
      outbound,
      latencyMs: 18 + Math.round(Math.random() * 34) + spans.length * 3,
      at: Date.now(),
    };
  }

  function sampleOf(span) {
    const raw = span.raw;
    if (span.det.action === 'mask') {
      const head = raw.slice(0, Math.min(4, raw.length));
      return head + '…' + '•'.repeat(Math.max(3, Math.min(8, raw.length - 4)));
    }
    return raw.length > 90 ? raw.slice(0, 90) + '…' : raw;
  }

  function firstBlocker(sc) {
    if (!sc) return null;

    if (sc.source === 'airs') {
      const hits = (sc.categories || []).filter(c => c.hit);
      if (!hits.length) return null;
      return {
        cat: hits[0],
        finding: { name: hits[0].label },
        all: hits.map(h => h.label),
      };
    }

    for (const c of sc.categories || []) {
      if (c.action === 'block' && c.findings.length) {
        return { cat: c, finding: c.findings[0], all: [c.label] };
      }
    }
    return null;
  }

  const REPLIES = [
    {
      re: /연차|휴가|반차/,
      text: '연차는 그룹웨어 **근태 > 연차 현황**에서 확인하실 수 있습니다.\n\n' +
            '· 잔여 일수는 회계연도 기준(1/1~12/31)으로 계산됩니다\n' +
            '· 입사 1년 미만이면 매월 1일씩 발생하고, 발생 즉시 사용 가능합니다\n' +
            '· 미사용 연차는 익년 3월까지 이월되며, 그 이후 소멸됩니다\n\n' +
            '반차는 오전(09–14시) / 오후(14–18시) 중 선택해 신청하고, 결재선은 팀장 1인입니다.',
    },
    {
      re: /법인\s*카드|경비|정산|영수증/,
      text: '법인카드 정산은 사용일로부터 **7일 이내**에 완료해 주셔야 합니다.\n\n' +
            '1. 그룹웨어 > 지출결의 > 카드사용내역에서 해당 건 선택\n' +
            '2. 영수증 이미지 첨부 (간이영수증은 불가, 신용카드 매출전표 또는 세금계산서)\n' +
            '3. 계정과목·목적·참석자 입력 후 상신\n\n' +
            '접대비는 1건 3만원 초과 시 참석자 명단이 필수이고, 주말·공휴일 사용 건은 사유서가 함께 올라가야 승인됩니다.',
    },
    {
      re: /vpn|원격|재택|접속이?\s*안/i,
      text: 'VPN 접속이 안 될 때는 아래 순서로 확인해 주세요.\n\n' +
            '1. **OTP 시간 동기화** — 앱과 단말 시계가 30초 이상 어긋나면 인증이 실패합니다\n' +
            '2. **사번 계정 잠김** — 5회 연속 실패 시 30분 잠깁니다\n' +
            '3. **클라이언트 버전** — 6.2 미만은 신규 게이트웨이를 붙지 못합니다\n\n' +
            '터널 상태는 클라이언트에서 바로 확인할 수 있습니다.\n\n' +
            '```\nglobalprotect show --status\n```\n\n' +
            '위 세 가지로 해결되지 않으면 헬프데스크(내선 1234)로 사번과 함께 문의해 주세요.',
    },
    {
      re: /비밀번호|패스워드|계정\s*잠|초기화/,
      text: '사번 계정 비밀번호는 포털 로그인 화면의 **비밀번호 재설정**에서 직접 바꾸실 수 있습니다.\n\n' +
            '· 12자 이상, 영문 대소문자·숫자·특수문자 중 3종 이상 조합\n' +
            '· 최근 사용한 4개는 재사용할 수 없습니다\n' +
            '· 90일마다 변경 알림이 발송됩니다\n\n' +
            '계정이 잠긴 경우에는 재설정도 막히므로, 헬프데스크를 통해 잠금 해제를 먼저 받으셔야 합니다.',
    },
    {
      re: /회의실|예약|자원\s*예약/,
      text: '회의실 예약은 그룹웨어 **자원예약** 메뉴에서 하실 수 있습니다.\n\n' +
            '· 대회의실(3층)은 20인 이상 행사만 예약 가능하며 팀장 승인이 필요합니다\n' +
            '· 노쇼가 2회 누적되면 30일간 예약이 제한됩니다\n' +
            '· 외부 방문객이 있으면 예약 시 방문자 정보를 함께 등록해야 출입증이 발급됩니다',
    },
    {
      re: /급여|연말정산|원천징수|명세서/,
      text: '급여명세서와 원천징수영수증은 그룹웨어 **인사 > 나의 급여**에서 내려받으실 수 있습니다.\n\n' +
            '연말정산 간소화 자료 제출은 매년 1월 중순부터 2주간 열리며, 기간이 지나면 5월 종합소득세 신고로 개별 처리하셔야 합니다. ' +
            '부양가족 자료는 사전에 동의 절차가 끝나 있어야 조회됩니다.',
    },
    {
      re: /담당자|연락처|누구(에게|한테)|문의처/,
      text: '해당 업무 담당자는 아래와 같습니다.\n\n' +
            '· 인사/근태 — 김서연 책임 (hr.kim@example.co.kr, 010-2345-6789)\n' +
            '· 경비/정산 — 박지훈 선임 (fin.park@example.co.kr, 010-3456-7890)\n' +
            '· 계정/VPN — 헬프데스크 (helpdesk@example.co.kr, 내선 1234)\n\n' +
            '급한 건은 헬프데스크로 먼저 연락 주시면 담당자에게 연결해 드립니다.',
    },
  ];

  function mockReply(prompt) {
    for (const r of REPLIES) {
      if (r.re.test(prompt)) return r.text;
    }
    const redacted = TOKEN_RE.test(prompt);
    TOKEN_RE.lastIndex = 0;
    return (redacted
        ? '요청은 확인했습니다. 다만 전달된 내용에서 개인정보에 해당하는 부분이 가려진 상태로 도착해서, 특정 개인을 지목한 처리는 도와드리기 어렵습니다.\n\n'
        : '') +
      '사내 규정·근태·경비·계정 관련 질문에 답변해 드릴 수 있습니다. ' +
      '예를 들어 연차 잔여 확인, 법인카드 정산 절차, VPN 접속 문제, 회의실 예약 규칙 같은 주제라면 바로 안내가 가능합니다.\n\n' +
      '조금 더 구체적으로 어떤 상황인지 알려주시면 해당 규정을 찾아 정리해 드리겠습니다.';
  }

  const state = {
    convos: [],
    activeId: '',
    model: FALLBACK_MODELS[0].id,
    railOpen: true,
    inspectId: '',
    sending: false,
    gateway: 'unknown',
    profile: '',
    badges: true,
    mode: 'chat',
  };

  const threads = {
    async list() {
      const r = await fetch('/api/chat/sessions', { credentials: 'same-origin',
                                                    headers: { Accept: 'application/json' } });
      if (r.status === 401) { location.href = '/'; return []; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return (await r.json()).sessions || [];
    },
    async messages(oid) {
      const r = await fetch('/api/chat/session?oid=' + encodeURIComponent(oid),
                            { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return (await r.json()).messages || [];
    },
    patch(oid, fields) {
      fetch('/api/chat/session/patch', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oid, ...fields }),
      }).catch(() => {});
    },
    async remove(oid) {
      await fetch('/api/chat/session/delete', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oid }),
      }).catch(() => {});
    },
  };

  const prefs = {
    read() {
      try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch (_) { return {}; }
    },
    write(doc) {
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(doc)); } catch (_) {  }
    },
  };

  function convoFromRow(row) {
    return {
      id: row.oid,
      title: row.title || '',
      model: row.model || '',
      mode: row.service || 'chat',
      draft: row.draft || '',
      createdAt: row.created_at || '',
      updatedAt: row.updated_at || '',
      count: row.messages || 0,
      messages: [],
      loaded: (row.messages || 0) === 0,
    };
  }

  function msgFromRow(row) {
    const m = { id: row.oid, role: row.role, kind: 'text', text: row.content || '',
                ts: row.created_at || '' };
    if (row.model) m.model = row.model;
    if (row.code) m.code = row.code;
    if (typeof row.ok === 'boolean') m.ok = row.ok;
    if (typeof row.latency_ms === 'number') m.latencyMs = row.latency_ms;
    if (row.scan) m.scan = row.scan;

    if (row.role === 'assistant' && m.ok === false) {
      m.kind = (m.scan && m.scan.verdict === 'block') ? 'block' : 'error';
      if (m.kind === 'error') {
        m.scanned = !!(m.scan && m.scan.present);
      }
    }
    return m;
  }

  async function load() {
    const raw = prefs.read();
    if (raw.activeId) state.activeId = raw.activeId;
    if (raw.model) state.model = raw.model;
    if (raw.mode === 'chat' || raw.mode === 'agent') state.mode = raw.mode;
    if (typeof raw.badges === 'boolean') state.badges = raw.badges;
    if (typeof raw.railOpen === 'boolean') state.railOpen = raw.railOpen;

    try {
      state.convos = (await threads.list()).map(convoFromRow);
    } catch (_) {
      state.convos = [];
    }
  }

  async function ensureLoaded(c) {
    if (!c || c.loaded) return;
    try {
      c.messages = (await threads.messages(c.id)).map(msgFromRow);
      c.loaded = true;
    } catch (_) {  }
  }

  function save() {
    prefs.write({
      activeId: state.activeId,
      model: state.model, mode: state.mode,
      badges: state.badges, railOpen: state.railOpen,
    });
  }

  const activeConvo = () => state.convos.find(c => c.id === state.activeId) || null;

  let openNewSession = () => {};
  let openEditSession = () => {};

  let confirmRun = null;

  function askConfirm(title, body, label, run) {
    const el = document.getElementById('chatConfirm');
    if (!el) return;
    document.getElementById('cfT').textContent = title;
    document.getElementById('cfB').textContent = body;
    document.getElementById('cfGo').textContent = label;
    confirmRun = run;
    el.hidden = false;
    setTimeout(() => document.getElementById('cfGo')?.focus(), 0);
  }

  function closeConfirm() {
    confirmRun = null;
    const el = document.getElementById('chatConfirm');
    if (el) el.hidden = true;
  }

  function wireConfirm() {
    const el = document.getElementById('chatConfirm');
    if (!el) return;
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-cx]')) return closeConfirm();
      if (e.target.closest('#cfGo')) {
        const run = confirmRun;
        closeConfirm();
        if (run) run();
      }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeConfirm(); }
    });
  }

  let rowMenuFor = '';

  function closeRowMenu() {
    rowMenuFor = '';
    document.getElementById('chatRowMenu')?.classList.remove('open');
  }

  function rowMenuEl() {
    let el = document.getElementById('chatRowMenu');
    if (!el) {
      el = document.createElement('div');
      el.id = 'chatRowMenu';
      el.className = 'chat-rmenu';
      document.body.appendChild(el);
      el.addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const id = rowMenuFor;
        closeRowMenu();
        if (b.dataset.act === 'edit') openEditSession(id);
        else if (b.dataset.act === 'remove') deleteConvo(id);
        else if (b.dataset.act === 'clear') deleteAllConvos();
      });
    }
    return el;
  }

  function openListMenu(anchor) {
    const el = rowMenuEl();
    rowMenuFor = '*';
    el.innerHTML = `<button class="chat-rmenu-i is-danger" type="button" data-act="clear">
        ${IC.trash}<span>Delete all sessions</span></button>`;
    el.classList.add('open');
    placeMenu(el, anchor);
  }

  function placeMenu(el, anchor) {
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight;
    const left = Math.min(r.right - w, window.innerWidth - 8 - w);
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - 8 && r.top - 4 - h > 8) top = r.top - 4 - h;
    el.style.left = `${Math.max(8, left) + window.scrollX}px`;
    el.style.top = `${top + window.scrollY}px`;
  }

  function openRowMenu(anchor, id) {
    const el = rowMenuEl();
    rowMenuFor = id;
    el.innerHTML = `
      <button class="chat-rmenu-i" type="button" data-act="edit">${IC.pencil}<span>Edit</span></button>
      <button class="chat-rmenu-i is-danger" type="button" data-act="remove">${IC.trash}<span>Remove</span></button>`;
    el.classList.add('open');
    placeMenu(el, anchor);
  }

  document.addEventListener('pointerdown', (e) => {
    if (!rowMenuFor) return;
    if (e.target.closest('#chatRowMenu') || e.target.closest('[data-menu]')
        || e.target.closest('#listMenu')) return;
    closeRowMenu();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeRowMenu(); });

  function newConvo(makeActive, model, mode) {
    const c = {
      id: randId('cv_', 10), title: '', mode: mode || state.mode,
      model: model || state.model,
      createdAt: Date.now(), updatedAt: Date.now(), messages: [],
    };
    state.convos.unshift(c);
    if (makeActive !== false) state.activeId = c.id;
    return c;
  }

  const convoModel = (c) => (c && c.model) || state.model;

  function startNewChat(model) {
    const c = newConvo(true, model);

    state.activeId = c.id;
    state.inspectId = '';
    save();
    renderRail();
    renderThread();
    const input = document.getElementById('chatInput');
    if (input) input.focus();
    return c;
  }

  function deleteAllConvos() {
    const rows = sessionsInMode();
    if (!rows.length) return;
    const msgs = rows.reduce((n, c) => n + c.messages.filter(m => m.role === 'user').length, 0);
    askConfirm(
      `Delete all ${state.mode === 'agent' ? 'Agent' : 'Chat'} sessions`,
      `${rows.length} session${rows.length === 1 ? '' : 's'}`
        + (msgs ? ` and ${msgs} message${msgs === 1 ? '' : 's'}` : '')
        + ' will be deleted. Sessions are stored in this browser only, so this cannot be undone.',
      `Delete ${rows.length}`,
      () => {
        const ids = new Set(rows.map(c => c.id));
        state.convos = state.convos.filter(c => !ids.has(c.id));
        state.activeId = '';
        state.inspectId = '';
        save();
        renderRail(); renderThread();
      });
  }

  function deleteConvo(id, skipConfirm) {
    const i = state.convos.findIndex(c => c.id === id);
    if (i < 0) return;
    const c = state.convos[i];
    if (!skipConfirm) {
      const n = c.messages.filter(m => m.role === 'user').length;
      askConfirm(
        'Delete session',
        `${c.title ? `“${c.title}”` : 'This session'} will be deleted`
          + (n ? ` along with its ${n} message${n === 1 ? '' : 's'}` : '')
          + '. This cannot be undone.',
        'Delete',
        () => deleteConvo(id, true));
      return;
    }
    threads.remove(id);
    state.convos.splice(i, 1);
    if (state.activeId === id) {
      const next = state.convos[i] || state.convos[i - 1] || null;
      state.activeId = next ? next.id : (newConvo().id);
    }
    state.inspectId = '';
    save();
    renderRail();
    renderThread();
  }

  async function selectConvo(id) {
    const c = state.convos.find(x => x.id === id);
    if (!c) return;

    if (state.activeId === id && c.loaded) return;
    state.activeId = id;
    state.inspectId = '';
    save();
    renderRail();
    renderThread();
    await ensureLoaded(c);
    if (state.activeId === id) renderThread();
  }

  function findMessage(id) {
    for (const c of state.convos) {
      const m = c.messages.find(x => x.id === id);
      if (m) return m;
    }
    return null;
  }

  const svg = (inner, w) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w || 2}" ` +
    `stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;

  const IC = {
    plus:    svg('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>'),
    trash:   svg('<polyline points="3 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6M14 11v6"/>'),
    dots:    svg('<circle cx="12" cy="5" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="12" cy="19" r="1.3"/>'),
    chat:    svg('<path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.5 9.5 0 0 1-3.2-.5L3 21l1.7-4.6A8.2 8.2 0 0 1 3.6 11.5 8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z"/>'),
    agent:   svg('<path d="M12 2v3"/><rect x="4" y="5" width="16" height="14" rx="4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/>'),
    pencil:  svg('<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>'),
    shield:  svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'),
    shieldOk: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15.5 9.5"/>'),
    shieldX: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="9.5" y1="9.5" x2="14.5" y2="14.5"/><line x1="14.5" y1="9.5" x2="9.5" y2="14.5"/>'),
    eye:     svg('<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/>'),
    mask:    svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="8.5" y1="12" x2="15.5" y2="12"/>'),
    send:    svg('<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>'),
    transit: svg('<polyline points="16 4 21 9 16 14"/><line x1="21" y1="9" x2="7" y2="9"/><polyline points="8 20 3 15 8 10"/><line x1="3" y1="15" x2="17" y2="15"/>'),
    stop:    svg('<rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor"/>'),
    x:       svg('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
    panel:   svg('<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/>'),
    spark:   svg('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/>'),
    check:   svg('<polyline points="4 12 9 17 20 6"/>'),
    copy:    svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
    shieldOff: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="4" y1="4" x2="20" y2="20"/>'),
    alert:   svg('<path d="M12 3l9.5 16.5H2.5z"/><line x1="12" y1="10" x2="12" y2="14"/><line x1="12" y1="17" x2="12.01" y2="17"/>'),
    caret:   svg('<polyline points="6 9 12 15 18 9"/>'),
    search:  svg('<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>'),
  };

  function dedent(code) {
    const lines = String(code).split('\n');
    let pad = Infinity;
    for (const l of lines) {
      if (!l.trim()) continue;
      pad = Math.min(pad, l.length - l.replace(/^[ \t]+/, '').length);
      if (!pad) return String(code);
    }
    if (!isFinite(pad) || pad === 0) return String(code);
    return lines.map(l => l.slice(pad)).join('\n');
  }

  function closeFences(s) {
    const src = String(s == null ? '' : s);
    const open = (src.match(/```/g) || []).length % 2;
    return open ? src + '\n```' : src;
  }

  function renderText(s) {
    const src = String(s == null ? '' : s);

    const blocks = [];
    let text = src.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_, lang, body) => {
      blocks.push(
        `<div class="chat-code">` +
          `<div class="chat-code-h">` +
            `<span class="chat-code-l">${esc(lang || 'code')}</span>` +
            `<button class="chat-code-c" type="button" data-codecopy="1" data-tip="Copy">` +
              `${IC.copy}<span class="chat-copy-t">복사</span></button>` +
          `</div>` +
          `<pre><code>${esc(dedent(body.replace(/\n+$/, '')))}</code></pre>` +
        `</div>`);
      return `\uE000CODE${blocks.length - 1}\uE001`;
    });

    const inline = (t) => {
      let h = esc(t);
      h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
      h = h.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
      h = h.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/g, '$1<i>$2</i>');
      h = h.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
      h = h.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
        (_, label, href) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`);
      h = h.replace(TOKEN_RE, m => `<span class="chat-redact">${m}</span>`);
      return h;
    };

    const lines = text.split('\n');
    const out = [];
    let list = null;
    let para = [];

    const flushPara = () => {
      if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; }
    };
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (/^\uE000CODE\d+\uE001$/.test(line.trim())) {
        flushPara(); closeList();
        out.push(line.trim());
        continue;
      }
      if (!line.trim()) { flushPara(); closeList(); continue; }

      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flushPara(); closeList();
        const lvl = Math.min(6, Math.max(3, h[1].length + 2));
        out.push(`<h${lvl} class="chat-md-h">${inline(h[2])}</h${lvl}>`);
        continue;
      }

      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flushPara(); closeList();
        out.push('<hr class="chat-hr">');
        continue;
      }

      if (line.includes('|') && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1] || '')) {
        flushPara(); closeList();
        const cells = (row) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|');
        const head = cells(line).map(c => `<th>${inline(c.trim())}</th>`).join('');
        const body = [];
        let j = i + 2;
        for (; j < lines.length && lines[j].includes('|'); j++) {
          body.push('<tr>' + cells(lines[j]).map(c => `<td>${inline(c.trim())}</td>`).join('') + '</tr>');
        }
        out.push(`<div class="chat-tablewrap"><table class="chat-table">` +
                 `<thead><tr>${head}</tr></thead><tbody>${body.join('')}</tbody></table></div>`);
        i = j - 1;
        continue;
      }

      const q = line.match(/^>\s?(.*)$/);
      if (q) {
        flushPara(); closeList();
        out.push(`<blockquote class="chat-quote">${inline(q[1])}</blockquote>`);
        continue;
      }

      const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
      const ul = line.match(/^\s*[-*+]\s+(.*)$/);
      if (ol || ul) {
        flushPara();
        const want = ol ? 'ol' : 'ul';
        if (list !== want) { closeList(); out.push(`<${want} class="chat-list">`); list = want; }
        out.push(`<li>${inline((ol || ul)[1])}</li>`);
        continue;
      }

      closeList();
      para.push(line);
    }
    flushPara(); closeList();

    return out.join('').replace(/\uE000CODE(\d+)\uE001/g, (_, n) => blocks[Number(n)]);
  }

  const MODELS_URL = '/api/chat/models';
  const CATALOG_POLL_MS = 180;
  const CATALOG_TRIES = 45;

  async function fetchCatalog() {
    const r = await fetch(MODELS_URL, { credentials: 'same-origin' });
    if (r.status === 404) throw new Error('this appliance has no /api/chat/models route');
    if (!r.ok) throw new Error(`the model list could not be requested (HTTP ${r.status})`);

    const ticket = (await r.json()).ticket;
    if (!ticket) throw new Error('mgmtd issued no ticket for the model list');

    for (let i = 0; i < CATALOG_TRIES; i++) {
      await wait(CATALOG_POLL_MS);
      const p = await fetch(`${CHAT_RESULT_URL}?ticket=${encodeURIComponent(ticket)}`,
                            { credentials: 'same-origin' });
      if (!p.ok) throw new Error(`the model list could not be read (HTTP ${p.status})`);
      const doc = await p.json();
      if (doc.status === 'pending') continue;
      if (doc.error) throw new Error(doc.error);
      return doc;
    }
    throw new Error('pretzel-ai did not answer with a model list');
  }

  async function loadCatalog() {
    catalog = { status: 'loading', error: '' };
    renderPicker();
    try {
      const doc = await fetchCatalog();
      const list = (doc.models || []).filter(m => m && m.id).map(m => ({
        id: m.id,
        label: m.label || m.id,
        provider: m.provider || '',
      }));
      if (!list.length) throw new Error('the appliance reports no models');

      MODELS = list;
      catalog = { status: 'ready', error: '' };

      if (!MODELS.some(m => m.id === state.model)) {
        const fallback = MODELS.some(m => m.id === doc.default_model)
          ? doc.default_model : MODELS[0].id;
        state.model = fallback;
        save();
      }
    } catch (e) {
      catalog = { status: 'fallback', error: String((e && e.message) || e) };
    }
    renderPicker();
  }

  const providerKey = (p) => (p || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '-');

  const SEARCH_AT = 7;

  const picker = { open: false, query: '', active: -1, rows: [] };

  function groupModels(list) {
    const order = [], by = new Map();
    list.forEach(m => {
      const p = m.provider || 'Other';
      if (!by.has(p)) { by.set(p, []); order.push(p); }
      by.get(p).push(m);
    });
    return order.map(p => ({ provider: p, models: by.get(p) }));
  }

  function matchingModels() {
    const q = picker.query.trim().toLowerCase();
    if (!q) return MODELS;
    return MODELS.filter(m => (m.label + ' ' + m.id + ' ' + (m.provider || '')).toLowerCase()
                              .includes(q));
  }

  function currentModel() {
    const want = convoModel(activeConvo());
    return MODELS.find(m => m.id === want) || MODELS[0] || FALLBACK_MODELS[0];
  }

  function pickerTrigger() {
    const cur = currentModel();
    const loading = catalog.status === 'loading';
    return `
      <button class="mp-trigger" type="button" id="mpTrigger"
              aria-haspopup="listbox" aria-expanded="${picker.open ? 'true' : 'false'}"
              ${state.sending ? 'disabled' : ''}>
        <span class="mp-dot" data-p="${providerKey(cur.provider)}" aria-hidden="true"></span>
        <span class="mp-tl">
          <span class="mp-name">${esc(cur.label)}</span>
          <span class="mp-prov">${loading ? '불러오는 중…' : esc(cur.provider || '—')}</span>
        </span>
        ${catalog.status === 'fallback'
          ? '<span class="mp-warn" title="모델 목록을 가져오지 못했습니다">!</span>' : ''}
        <span class="mp-caret" aria-hidden="true">${IC.caret}</span>
      </button>`;
  }

  function pickerPanel() {
    if (!picker.open) return '';

    if (catalog.status === 'loading') {
      return `<div class="mp-panel" role="listbox" aria-busy="true">
                <div class="mp-skel"></div><div class="mp-skel"></div><div class="mp-skel"></div>
              </div>`;
    }

    picker.rows = matchingModels();

    const search = MODELS.length >= SEARCH_AT ? `
      <div class="mp-search">
        ${IC.search}
        <input type="text" id="mpSearch" autocomplete="off" spellcheck="false"
               placeholder="모델 검색" value="${esc(picker.query)}"
               aria-label="모델 검색" aria-controls="mpList"/>
      </div>` : '';

    return `<div class="mp-panel" role="listbox" id="mpList">
              ${search}<div class="mp-list" id="mpOpts">${optionsHtml()}</div>
              <div class="mp-foot-slot">${footHtml()}</div>
            </div>`;
  }

  function optionsHtml() {
    const list = picker.rows;
    return list.length ? groupModels(list).map(g => `
      <div class="mp-group" role="presentation">
        <span class="mp-dot" data-p="${providerKey(g.provider)}" aria-hidden="true"></span>
        ${esc(g.provider)}
        <span class="mp-count">${g.models.length}</span>
      </div>
      ${g.models.map(m => {
        const i = list.indexOf(m);
        const on = m.id === currentModel().id;
        return `
        <div class="mp-opt${on ? ' is-on' : ''}${i === picker.active ? ' is-active' : ''}"
             id="mpOpt${i}" role="option" aria-selected="${on}" data-id="${esc(m.id)}" data-i="${i}">
          <span class="mp-opt-t">
            <span class="mp-opt-name">${esc(m.label)}</span>
            <span class="mp-opt-id">${esc(m.id)}</span>
          </span>
          ${on ? `<span class="mp-check" aria-hidden="true">${IC.check}</span>` : ''}
        </div>`;
      }).join('')}`).join('')
      : `<div class="mp-empty">“${esc(picker.query)}”에 해당하는 모델이 없습니다.</div>`;
  }

  function footHtml() {
    return catalog.status === 'fallback'
      ? `<div class="mp-foot is-err">
           <span>${esc(catalog.error)}</span>
           <button type="button" class="mp-retry" id="mpRetry">다시 시도</button>
         </div>`
      : `<div class="mp-foot">
           <span>${MODELS.length}개 · pretzel-ai 카탈로그</span>
           <button type="button" class="mp-retry" id="mpRetry">새로고침</button>
         </div>`;
  }

  function renderOptions() {
    const list = document.getElementById('mpOpts');
    if (!list) return;
    list.innerHTML = optionsHtml();

    const panel = document.getElementById('mpList');
    if (panel) {
      panel.setAttribute('aria-activedescendant',
                         picker.active >= 0 ? 'mpOpt' + picker.active : '');
    }
    const slot = document.querySelector('.mp-foot-slot');
    if (slot) slot.innerHTML = footHtml();

    const active = list.querySelector('.mp-opt.is-active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function renderPicker() {
    const el = document.getElementById('modelPicker');
    if (!el) return;
    el.className = 'mp' + (picker.open ? ' is-open' : '');
    el.innerHTML = pickerTrigger() + pickerPanel();
    if (!picker.open) return;

    const input = document.getElementById('mpSearch');
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    } else {
      const t = document.getElementById('mpTrigger');
      if (t) t.focus();
    }

    const active = el.querySelector('.mp-opt.is-active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function openPicker() {
    if (state.sending) return;
    picker.open = true;
    picker.query = '';
    picker.rows = matchingModels();
    picker.active = Math.max(0, picker.rows.findIndex(m => m.id === currentModel().id));
    renderPicker();
  }

  function closePicker(refocus) {
    if (!picker.open) return;
    picker.open = false;
    picker.query = '';
    picker.active = -1;
    renderPicker();
    if (refocus) { const t = document.getElementById('mpTrigger'); if (t) t.focus(); }
  }

  function choose(id) {
    if (!id || !MODELS.some(m => m.id === id)) return;
    const c = activeConvo();
    if (c) c.model = id;
    state.model = id;
    save();
    closePicker(true);
    renderRail();
  }

  function movePicker(delta) {
    const n = picker.rows.length;
    if (!n) return;
    picker.active = (picker.active + delta + n) % n;
    renderOptions();
  }

  function wirePicker() {
    const el = document.getElementById('modelPicker');
    if (!el) return;

    el.addEventListener('click', (e) => {
      if (e.target.closest('#mpTrigger')) return picker.open ? closePicker(true) : openPicker();
      if (e.target.closest('#mpRetry')) { closePicker(false); return loadCatalog(); }
      const opt = e.target.closest('.mp-opt');
      if (opt) choose(opt.dataset.id);
    });

    el.addEventListener('input', (e) => {
      if (e.target.id !== 'mpSearch') return;
      picker.query = e.target.value;
      picker.rows = matchingModels();
      picker.active = picker.rows.length ? 0 : -1;
      renderOptions();
    });

    el.addEventListener('keydown', (e) => {
      if (!picker.open) {
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
          if (e.target.closest('#mpTrigger')) { e.preventDefault(); openPicker(); }
        }
        return;
      }
      switch (e.key) {
        case 'Escape':    e.preventDefault(); closePicker(true); break;
        case 'ArrowDown': e.preventDefault(); movePicker(1); break;
        case 'ArrowUp':   e.preventDefault(); movePicker(-1); break;
        case 'Home':      e.preventDefault(); picker.active = 0; renderOptions(); break;
        case 'End':       e.preventDefault(); picker.active = picker.rows.length - 1; renderOptions(); break;
        case 'Tab':       closePicker(false); break;
        case 'Enter':
          e.preventDefault();
          if (picker.rows[picker.active]) choose(picker.rows[picker.active].id);
          break;
        default: break;
      }
    });

    document.addEventListener('pointerdown', (e) => {
      if (picker.open && !e.target.closest('#modelPicker')) closePicker(false);
    });
  }

  function mount() {
    const root = document.getElementById('contentBody');
    root.innerHTML = `
      <div class="chat-page">
        <div class="chat-rail${state.railOpen ? '' : ' is-hidden'}" id="chatRail">
          <div class="chat-rail-h">
            <!-- Mode, not a filter: a session belongs to one of the two and cannot be moved
                 between them, because what answers a turn is a different thing in each. -->
            <div class="chat-mode" id="chatMode" role="tablist">
              <span class="chat-mode-slide" id="chatModeSlide"></span>
              <button class="chat-mode-b" type="button" role="tab" data-mode="chat">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.5 9.5 0 0 1-3.2-.5L3 21l1.7-4.6A8.2 8.2 0 0 1 3.6 11.5 8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z"/></svg>
                <span>Chat</span>
              </button>
              <button class="chat-mode-b" type="button" role="tab" data-mode="agent">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 2v3"/><rect x="4" y="5" width="16" height="14" rx="4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/></svg>
                <span>Agent</span>
              </button>
            </div>
            <!-- Split: the button starts a session on the model last used, the caret says which
                 model to start it on. The fast path stays one click. -->
            <div class="chat-rail-nav">
              <!-- Where the page lands, and the way back to it. Common to both modes: it is about
                   starting work, and neither service owns that. -->
              <button class="chat-home" type="button" id="chatHome">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/></svg>
                <span>Home</span>
              </button>
              <button class="chat-new" type="button" id="chatNew">${IC.plus}<span>New</span></button>
            </div>
          </div>
          <div class="chat-rail-list" id="chatList"></div>
        </div>
        <div class="chat-main">
          <!-- Where you are, stated once. With nothing open that is the mode; inside a session it
               is the session's name and what answers it. Read-only either way: the model is
               settled by the first message, and the name is edited from the row menu. -->
          <div class="chat-head" id="chatHead">
            <div class="chat-head-txt" id="chatHeadTxt"></div>
            <div class="chat-head-mp" id="chatHeadMp"><div class="mp" id="modelPicker"></div></div>
          </div>

          <div class="chat-thread" id="chatThread"><div class="chat-col" id="chatCol"></div></div>

          <!-- The scan panel. Rendered empty and hidden until a verdict is opened; renderInspector
               fills it. Previously absent from this markup, which is why "검사 결과 보기" did
               nothing — the renderer looked for an element that was never on the page. -->
          <div class="chat-inspect is-hidden" id="chatInspect"></div>

          <div class="chat-composer">
            <div class="chat-col">
              <div class="chat-box">
                <textarea class="chat-input" id="chatInput" rows="1"
                          placeholder="메시지를 입력하세요"></textarea>
                <button class="chat-send" id="chatSend" type="button" disabled aria-label="Send">${IC.send}</button>
              </div>
              <div class="chat-foot">
                <span><kbd>Enter</kbd> 전송 · <kbd>Shift</kbd>+<kbd>Enter</kbd> 줄바꿈</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- New session. A dialog rather than a rail-width popover because there are four things to
           say about a session and only one of them is the model: a popover would have made the name
           the name an afterthought, and the name is the whole reason a list of sessions is still
           readable a week later. -->
      <div class="chat-modal" id="chatConfirm" hidden>
        <div class="chat-modal-scrim" data-cx></div>
        <div class="chat-modal-card is-narrow" role="alertdialog" aria-modal="true"
             aria-labelledby="cfT" aria-describedby="cfB">
          <div class="chat-modal-h">
            <h2 id="cfT"></h2>
            <button class="chat-modal-x" type="button" data-cx aria-label="Close">&times;</button>
          </div>
          <div class="chat-modal-b"><p class="chat-cf-b" id="cfB"></p></div>
          <div class="chat-modal-f">
            <button class="btn-sm" type="button" data-cx>Cancel</button>
            <button class="btn-sm chat-cf-go" type="button" id="cfGo">Delete</button>
          </div>
        </div>
      </div>

      <div class="chat-modal" id="chatModal" hidden>
        <div class="chat-modal-scrim" data-close></div>
        <div class="chat-modal-card" role="dialog" aria-modal="true" aria-labelledby="chatModalT">
          <div class="chat-modal-h">
            <h2 id="chatModalT">New session</h2>
            <button class="chat-modal-x" type="button" data-close aria-label="Close">&times;</button>
          </div>
          <div class="chat-modal-b" id="chatModalBody"></div>
          <div class="chat-modal-f">
            <button class="btn-sm" type="button" data-close>Cancel</button>
            <button class="btn-primary btn-sm" type="button" id="chatModalGo">Create</button>
          </div>
        </div>
      </div>`;

    wire();
    wireConfirm();
    wirePicker();
    renderPicker();
    renderRail();
    renderThread();
    loadCatalog();
  }

  function convoTitle(c) {
    if (c.title) return c.title;
    const first = c.messages.find(m => m.role === 'user');
    if (!first) return 'New session';
    const t = first.text.replace(/\s+/g, ' ').trim();
    return t.length > 34 ? t.slice(0, 34) + '…' : t;
  }

  function convoWhen(ts) {
    const d = new Date(ts || 0);
    if (isNaN(d.getTime())) return '';
    const days = (Date.now() - d.getTime()) / 86400000;
    if (days < 1) return window.NMS.utils.relAge(d);
    if (days < 7) return `${Math.round(days)}d ago`;
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  const modelLabel = (id) => {
    const m = MODELS.find(x => x.id === id) || FALLBACK_MODELS.find(x => x.id === id);
    return m ? m.label : (id || '').split('/').pop();
  };

  const sessionsInMode = () => state.convos.filter(c => (c.mode || 'chat') === state.mode);

  function renderHead() {
    const el = document.getElementById('chatHead');
    const txt = document.getElementById('chatHeadTxt');
    const mp = document.getElementById('chatHeadMp');
    if (!el || !txt) return;
    el.classList.remove('is-empty');

    const c = activeConvo();
    const agent = state.mode === 'agent';
    const home = !c || agent;

    txt.innerHTML = home
      ? `<div class="chat-head-id">
           <span class="chat-head-ic">${agent ? IC.agent : IC.chat}</span>
           <span class="chat-head-t">${agent ? 'Agent' : 'Chat'} Assistant</span>
         </div>`
      : `<div class="chat-head-t">${esc(convoTitle(c))}</div>
         <div class="chat-head-m">${esc(modelLabel(convoModel(c)))}
           <span class="chat-head-w">${esc(convoWhen(c.createdAt))}</span></div>`;

    if (mp) mp.hidden = !home;
    if (home) renderPicker();
  }

  function renderRail() {
    renderHead();
    const list = document.getElementById('chatList');
    if (!list) return;

    const rows = sessionsInMode();

    if (state.mode === 'agent') {
      list.innerHTML = '<div class="chat-rail-empty">Agent is not available yet</div>';
    } else if (!rows.length) {
      list.innerHTML = '<div class="chat-rail-empty">No sessions yet</div>';
    } else {
      list.innerHTML = `<div class="chat-rail-sec">Sessions
          <button class="chat-sec-x" type="button" id="listMenu"
                  aria-haspopup="menu" aria-label="Session list actions">${IC.dots}</button>
        </div>` + rows.map(c => {
        const flagged = c.messages.some(m => m.scan && m.scan.verdict === 'block');
        return `<div class="chat-convo${c.id === state.activeId ? ' active' : ''}" data-convo="${c.id}">
          <span class="chat-convo-b">
            <span class="chat-convo-t">
              ${flagged ? '<span class="chat-convo-flag" data-tip="A turn in this session was blocked"></span>' : ''}
              ${esc(convoTitle(c))}
            </span>
            <span class="chat-convo-s">${esc(convoWhen(c.createdAt))} · ${esc(modelLabel(convoModel(c)))}</span>
          </span>
          <button class="chat-convo-x" type="button" data-menu="${c.id}"
                  aria-haspopup="menu" aria-label="Session actions">${IC.dots}</button>
        </div>`;
      }).join('');
    }

    const slide = document.getElementById('chatModeSlide');
    if (slide) slide.style.transform = `translateX(${state.mode === 'agent' ? '100%' : '0'})`;
    document.querySelectorAll('#chatMode .chat-mode-b').forEach(b =>
      b.classList.toggle('on', b.dataset.mode === state.mode));

  }

  function renderGateway() {
    const el = document.getElementById('chatGw');
    if (!el) return;
    const map = {
      unknown: { cls: '', txt: 'not called yet' },
      live:    { cls: ' is-live', txt: 'connected' },
      mock:    { cls: ' is-mock', txt: 'local mock' },
      error:   { cls: ' is-err',  txt: 'failing' },
    };
    const tips = {
      mock:  'No gateway in the path — replies are generated in this browser, not by a model.',
      error: 'The gateway is configured but the last turn failed. Nothing was mocked over it.',
      live:  'The last turn was answered by a model through pretzel-ai.',
    };
    const m = map[state.gateway] || map.unknown;
    el.className = 'chat-pill' + m.cls;
    el.setAttribute('data-tip', tips[state.gateway] || 'Where the last turn was answered.');
    el.innerHTML = `<span class="chat-dot"></span><span>${GATEWAY}</span><b>${m.txt}</b>`;

    const p = document.getElementById('chatProfile');
    if (p) {
      const known = !!state.profile;
      p.className = 'chat-pill';
      p.innerHTML = `${IC.shield}<span>AIRS</span><b>${esc(known ? state.profile : 'no scan yet')}</b>`;
    }
  }

  function renderEmpty() {
    return `<div class="chat-empty">
      <div class="chat-empty-ic">${IC.spark}</div>
      <div class="chat-empty-t">무엇을 도와드릴까요?</div>
    </div>`;
  }

  const VERDICT_LABEL = {
    allow: 'clean',
    mask: 'redacted',
    block: 'blocked',
    flagged: 'flagged, sent',
    uninspected: 'not inspected',
  };
  const VERDICT_ICON = {
    allow: IC.shieldOk,
    mask: IC.mask,
    block: IC.shieldX,
    flagged: IC.alert,
    uninspected: IC.shieldOff,
  };

  function verdictPill(m) {
    if (!state.badges || !m.scan) return '';

    const v = m.scan.present === false ? 'uninspected' : m.scan.verdict;
    if (!VERDICT_ICON[v]) return '';
    if (v === 'allow') return '';
    const cls = ' is-' + v;
    const active = state.inspectId === m.id ? ' active' : '';
    return `<button class="chat-verdict${cls}${active}" type="button" data-scan="${m.id}"
              data-tip="Open the scan for this message">
              ${VERDICT_ICON[v]}<span>AIRS · ${VERDICT_LABEL[v]}</span>
            </button>`;
  }

  async function copyText(btn, text) {
    let ok = true;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(String(text || ''));
      } else {
        const ta = document.createElement('textarea');
        ta.value = String(text || '');
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      }
    } catch (_) { ok = false; }

    const label = btn.querySelector('.chat-copy-t');
    if (!label) return;
    const prev = label.textContent;
    label.textContent = ok ? '복사됨' : '복사 실패';
    btn.classList.add(ok ? 'is-done' : 'is-fail');
    setTimeout(() => {
      label.textContent = prev;
      btn.classList.remove('is-done', 'is-fail');
    }, 1400);
  }

  function renderTurn(m) {
    const time = `<span class="chat-time">${fmtTs(m.ts)}</span>`;

    if (m.kind === 'block') {
      const b = firstBlocker(m.scan);
      const onResponse = m.scan.direction === 'response';
      const title = onResponse ? '모델 응답이 차단되었습니다' : '요청이 차단되었습니다';
      const what = onResponse
        ? '모델이 생성한 답변이 검사에 걸려 전달되지 않았습니다.'
        : '이 내용은 모델로 전달되지 않았습니다.';
      const found = b ? (b.all || [b.cat.label]).join(', ') : 'Policy violation';
      return `<div class="chat-turn is-bot" data-msg="${m.id}">
        <div class="chat-block">
          <div class="chat-block-ic">${IC.shieldX}</div>
          <div class="chat-block-b">
            <div class="chat-block-t">AI Runtime Security · ${title}</div>
            <div class="chat-block-d">${esc(found)}. ${what}</div>
            <button class="chat-block-a" type="button" data-scan="${m.id}">${IC.shield}<span>검사 결과 보기</span></button>
          </div>
        </div>
        <div class="chat-meta">${time}</div>
      </div>`;
    }

    if (m.kind === 'error') {
      const scanned = m.scanned
        ? '<div class="chat-fail-n">검사는 정상 수행됨 — 모델 응답 단계에서 실패</div>'
        : '';
      return `<div class="chat-turn is-bot" data-msg="${m.id}">
        <div class="chat-fail">
          <div class="chat-fail-ic">${IC.alert}</div>
          <div class="chat-fail-b">
            <div class="chat-fail-t">응답을 받지 못했습니다</div>
            <div class="chat-fail-d">${esc(m.text)}${m.code ? ` <span class="chat-fail-c">${esc(m.code)}</span>` : ''}</div>
            ${scanned}
          </div>
        </div>
        <div class="chat-meta">${time}</div>
      </div>`;
    }

    if (m.kind === 'stopped') {
      return `<div class="chat-turn is-bot" data-msg="${m.id}">
        <div class="chat-stopped">
          <span class="chat-stopped-ic">${IC.stop}</span>
          <span>중단했습니다 · ${Math.round((m.elapsedMs || 0) / 1000)}s 경과</span>
          <span class="chat-stopped-n">요청은 이미 전송되어 검사 기록에는 남습니다</span>
        </div>
      </div>`;
    }

    if (m.kind === 'wait') {
      const st = STAGES[m.stage] || STAGES.gw;
      return `<div class="chat-turn is-bot" data-msg="${m.id}">
        <div class="chat-bubble"><span class="chat-wait">
          <span class="chat-wait-ic" aria-hidden="true">${IC[st.icon] || IC.transit}</span>
          <span class="chat-wait-l">${esc(st.label)}</span>
          <span class="chat-wait-t" data-wait-t="${m.id}">${elapsedLabel(m.startedAt)}</span>
        </span></div>
      </div>`;
    }

    const body = m.typing ? '' : renderText(m.text);
    const copy = m.typing ? '' :
      `<button class="chat-copy" type="button" data-copy="${m.id}"
               data-tip="Copy">${IC.copy}<span class="chat-copy-t">복사</span></button>`;
    return `<div class="chat-turn is-${m.role === 'user' ? 'user' : 'bot'}" data-msg="${m.id}">
      <div class="chat-bubble" data-body="${m.id}">${body}</div>
      <div class="chat-meta">${verdictPill(m)}${time}${copy}</div>
    </div>`;
  }

  function renderThread(keepScroll) {
    const col = document.getElementById('chatCol');
    const thread = document.getElementById('chatThread');
    if (!col || !thread) return;

    const prevTop = thread.scrollTop;
    const pinned = atBottom();

    const c = activeConvo();
    const empty = (!c || !c.messages.length);
    col.innerHTML = empty ? renderEmpty() : c.messages.map(renderTurn).join('');

    const main = document.querySelector('.chat-main');
    if (main) main.classList.toggle('is-empty', empty);

    renderHead();

    if (keepScroll) thread.scrollTop = prevTop;
    else if (pinned || !c || !c.messages.length) scrollToEnd();
    else thread.scrollTop = prevTop;

    renderInspector();
  }

  function atBottom() {
    const t = document.getElementById('chatThread');
    if (!t) return true;
    return t.scrollHeight - t.scrollTop - t.clientHeight < 90;
  }

  function scrollToEnd() {
    const t = document.getElementById('chatThread');
    if (t) t.scrollTop = t.scrollHeight;
  }

  function kv(k, v, mono) {
    return `<div class="chat-kv"><div class="chat-kv-k">${esc(k)}</div>` +
           `<div class="chat-kv-v${mono ? ' mono' : ''}">${esc(v)}</div></div>`;
  }

  function renderInspector() {
    const el = document.getElementById('chatInspect');
    if (!el) return;

    const m = state.inspectId ? findMessage(state.inspectId) : null;
    if (!m || !m.scan) {
      el.className = 'chat-inspect is-hidden';
      el.innerHTML = '';
      return;
    }

    const sc = m.scan;
    const dirLabel = sc.direction === 'response' ? 'Response → user' : 'User → model';
    const model = MODELS.find(x => x.id === (m.route && m.route.model)) || null;

    const airs = sc.source === 'airs';
    const onResponse = sc.direction === 'response';

    const VERDICT_TITLE = {
      allow: 'Allowed', mask: 'Allowed with redaction', block: 'Blocked',
      flagged: 'Detected, forwarded anyway', uninspected: 'Not inspected',
    };
    const verdictCopy = onResponse ? {
      allow: 'AIRS inspected the answer and found nothing.',
      mask:  'Identifiers in the answer were replaced before it reached the user.',
      block: 'The answer was withheld. It was never shown.',
      flagged: 'AIRS flagged the answer and it was delivered anyway.',
      uninspected: 'No guardrail ran on the response direction.',
    } : {
      allow: 'AIRS inspected the turn and found nothing. It went upstream unchanged.',
      mask:  'Identifiers were replaced before the text left the appliance.',
      block: 'The guardrail denied the turn. The model never saw it.',
      flagged: 'AIRS flagged this and the gateway forwarded it to the model regardless.',
      uninspected: 'The response carried no guardrail result at all.',
    };

    let cats = '';
    if (airs && !sc.present) {
      cats = `<div class="chat-ins-empty">
        This response carried no <code>hook_results</code>.<br>
        Either no guardrail is attached to this call's path, or it is configured
        <b>async</b> — in which case its findings go to the gateway's logs only and it can never deny.
      </div>`;
    } else if (airs) {
      for (const c of sc.categories) {
        cats += `<div class="chat-cat${c.hit ? ' is-hit sev-block' : ''}">
          <span class="chat-cat-ic">${c.hit ? IC.alert : IC.check}</span>
          <span class="chat-cat-n">${esc(c.label)}</span>
          <span class="chat-cat-v">${c.hit ? 'detected' : ''}</span>
        </div>`;
      }
      if (!sc.categories.length) {
        cats = `<div class="chat-ins-empty">The guardrail ran but reported no categories.</div>`;
      }
    } else {
      for (const c of sc.categories) {
        const hit = c.findings.length > 0;
        const sev = c.action ? ' sev-' + c.action : '';
        cats += `<div class="chat-cat${hit ? ' is-hit' : ''}${sev}">
          <span class="chat-cat-ic">${hit ? (c.action === 'block' ? IC.alert : IC.mask) : IC.check}</span>
          <span class="chat-cat-n">${esc(c.label)}</span>
          <span class="chat-cat-v">${hit ? (c.action === 'block' ? 'blocked' : 'redacted') : ''}</span>
        </div>`;
        if (hit) {
          for (const f of c.findings) {
            cats += `<div class="chat-hit">
              <div class="chat-hit-w"><b>${esc(f.name)}</b> — ${esc(f.why)}</div>
              <div class="chat-hit-m"><div class="chat-hit-i">${esc(f.sample)}</div></div>
            </div>`;
          }
        }
      }
    }

    let outbound = '';
    if (airs && sc.masked) {
      outbound = `<div class="chat-ins-sec">Masking</div>` +
        kv('Applied', sc.masked.applied ? 'yes — this is what was sent'
                                        : 'NO — computed only; the original was sent') +
        (sc.masked.patterns.length ? kv('Patterns', sc.masked.patterns.join(', ')) : '') +
        `<div class="chat-ins-out">${esc(sc.masked.text)}</div>`;
    } else if (!airs && sc.verdict === 'mask' && sc.outbound != null) {
      outbound = `<div class="chat-ins-sec">${onResponse ? 'Delivered to the user' : 'Sent upstream'}</div>
        <div class="chat-ins-out">${renderText(sc.outbound)
          .replace(/<span class="chat-redact">([^<]*)<\/span>/g, '<mark>$1</mark>')}</div>`;
    }

    let scanRows = '';
    if (airs) {
      scanRows =
        kv('Source', 'Prisma AIRS (gateway hook)') +
        kv('Profile', sc.profile || '—') +
        kv('Direction', sc.direction) +
        (sc.action ? kv('AIRS action', sc.action) : '') +
        kv('Enforced', sc.enforced ? 'yes — the gateway denied it' : 'no') +
        kv('Async', sc.async ? 'yes — cannot deny, logs only' : 'no') +
        (sc.timeout ? kv('Timeout', 'yes — the AIRS call timed out') : '') +
        (sc.error ? kv('Errored', 'yes') : '') +
        kv('Scan ID', sc.scanId || '—', true) +
        (sc.reportId ? kv('Report ID', sc.reportId, true) : '') +
        kv('Scan latency', sc.latencyMs + ' ms');
    } else {
      scanRows =
        kv('Source', 'local mock (no gateway)') +
        kv('Profile', sc.profile) +
        kv('Direction', sc.direction) +
        kv('Scan ID', sc.id, true) +
        kv('Scan latency', sc.latencyMs + ' ms') +
        kv('Scanned at', fmtTs(sc.at));
    }

    let routing = '';
    if (m.route) {
      const gwModel = MODELS.find(x => x.id === m.route.model) || null;
      routing = `<div class="chat-ins-sec">Routing</div>` +
        kv('Gateway', GATEWAY) +
        kv('Provider', gwModel ? gwModel.provider : '—') +
        kv('Model', m.route.model) +
        kv('Tokens', `${m.route.tokensIn} in · ${m.route.tokensOut} out`) +
        kv('Latency', m.route.latencyMs + ' ms') +
        kv('Answered by', m.route.source === 'gateway' ? 'the AI gateway' : 'local mock');
    }

    el.className = 'chat-inspect';
    el.innerHTML = `
      <div class="chat-ins-h">
        <div>
          <div class="chat-ins-t">Scan detail</div>
          <div class="chat-ins-sub">${esc(dirLabel)}</div>
        </div>
        <button class="chat-ins-x" type="button" id="chatInsX" aria-label="Close">${IC.x}</button>
      </div>
      <div class="chat-ins-b">
        <div class="chat-ins-verdict is-${sc.verdict}">
          ${VERDICT_ICON[sc.verdict] || IC.shield}
          <div>
            <div class="chat-ins-vt">${VERDICT_TITLE[sc.verdict] || sc.verdict}</div>
            <div class="chat-ins-vd">${esc(verdictCopy[sc.verdict] || '')}</div>
          </div>
        </div>

        <div class="chat-ins-sec">Scan</div>
        ${scanRows}

        <div class="chat-ins-sec">Categories</div>
        <div class="chat-cats">${cats}</div>

        ${outbound}
        ${routing}
      </div>`;

    document.getElementById('chatInsX').addEventListener('click', () => {
      state.inspectId = '';
      renderThread(true);
    });
  }

  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const tokensOf = (s) => Math.max(1, Math.round(s.length / 3.1));

  function gwError(message, code, fallback) {
    const e = new Error(message);
    e.code = code || '';
    e.fallback = !!fallback;
    return e;
  }

  function historyFor(c) {
    if (!c || !Array.isArray(c.messages)) return [];
    return c.messages
      .filter(m => m.kind === 'text' && (m.role === 'user' || m.role === 'assistant') && m.text)
      .map(m => ({ role: m.role, content: String(m.text) }));
  }

  function newTurnCtl(onStage) {
    const listeners = [];
    const ctl = {
      ac: new AbortController(),
      stopped: false,
      phase: 'request',
      stage: onStage || function () {},

      whenStopped(fn) {
        if (ctl.stopped) { fn(); return function () {}; }
        listeners.push(fn);
        return function () {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },

      timers: [],
      later(ms, fn) { ctl.timers.push(setTimeout(fn, ms)); },
      clearTimers() { ctl.timers.splice(0).forEach(clearTimeout); },

      wait(ms) {
        return new Promise(resolve => {
          if (ctl.stopped) return resolve();
          let off = null;
          const t = setTimeout(() => { if (off) off(); resolve(); }, ms);
          off = ctl.whenStopped(() => { clearTimeout(t); resolve(); });
        });
      },

      stop() {
        if (ctl.stopped) return;
        ctl.stopped = true;
        ctl.clearTimers();
        try { ctl.ac.abort(); } catch (_) {  }
        listeners.splice(0).forEach(fn => { try { fn(); } catch (_) {  } });
      },
    };
    return ctl;
  }

  const elapsedLabel = (t0) => Math.max(0, Math.round((Date.now() - (t0 || Date.now())) / 1000)) + 's';

  let waitTick = null;
  function startWaitTick(msg) {
    stopWaitTick();
    waitTick = setInterval(() => {
      const el = document.querySelector(`[data-wait-t="${msg.id}"]`);
      if (el) el.textContent = elapsedLabel(msg.startedAt);
    }, 250);
  }
  function stopWaitTick() {
    if (waitTick) { clearInterval(waitTick); waitTick = null; }
  }

  function setStage(msg, id) {
    if (!msg || !STAGES[id] || msg.stage === id) return;
    msg.stage = id;
    renderThread(true);
  }

  async function askServer(text, model, history, sessionId, onDelta, ctl, meta) {
    const aborted = () => gwError('중단했습니다', 'ABORTED', false);

    let res;
    ctl.stage('gw');
    try {
      res = await fetch(CHAT_URL, {
        signal: ctl.ac.signal,
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, message: text,
          history: history || [],
          session_id: sessionId || '',
          ...(meta || {}),
        }),
      });
    } catch (_) {
      if (ctl.stopped) throw aborted();
      throw gwError('mgmtd could not be reached', 'OFFLINE', true);
    }

    if (res.status === 404) throw gwError('no /api/chat route on this appliance', 'NO_ROUTE', true);
    if (!res.ok) throw gwError('mgmtd refused the turn (HTTP ' + res.status + ')', 'HTTP_' + res.status, false);

    const start = await res.json().catch(() => null);
    const ticket = start && start.ticket;
    if (!ticket) throw gwError('mgmtd returned no ticket', 'BAD_TICKET', false);

    ctl.stage('scan');
    ctl.later(EST_SCAN_MS, () => ctl.stage('infer'));

    const deadline = Date.now() + POLL_TIMEOUT_MS;
    for (;;) {
      await ctl.wait(POLL_MS);
      if (ctl.stopped) throw aborted();
      if (Date.now() > deadline) throw gwError('the gateway did not answer in time', 'TIMEOUT', false);

      let d = null;
      try {
        const r = await fetch(`${CHAT_RESULT_URL}?ticket=${ticket}`,
                              { credentials: 'same-origin', signal: ctl.ac.signal });
        if (r.ok) d = await r.json();
      } catch (_) {
        if (ctl.stopped) throw aborted();
      }

      if (d && d.status === 'pending' && d.stage) {
        ctl.clearTimers();
        ctl.stage(d.stage);
      }

      if (d && d.status === 'pending' && d.text && onDelta) onDelta(d.text);

      if (!d || d.status !== 'done') continue;

      if (!d.ok && (d.code === 'NOT_CONFIGURED' || d.code === 'NO_ROUTE')) {
        throw gwError(d.error || 'no AI gateway is configured', d.code, true);
      }

      return d;
    }
  }

  const AIRS_LABELS = {
    injection:      'Prompt Injection',
    dlp:            'Sensitive Data (DLP)',
    url_cats:       'Malicious URL',
    toxic_content:  'Toxic Content',
    malicious_code: 'Malicious Code',
    source_code:    'Source Code',
    db_security:    'Database Security',
    agent:          'Agent Behaviour',
  };

  const labelFor = (id) =>
    AIRS_LABELS[id] || String(id || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  function airsScan(scan, direction) {
    if (!scan || !scan.present) {
      return {
        source: 'airs', present: false, direction,
        verdict: 'uninspected', profile: '', scanId: '', latencyMs: 0,
        categories: [], masked: null,
      };
    }

    const cats = (scan.categories || []).filter(c => c && c.direction === direction);

    const byId = new Map();
    for (const c of cats) {
      const prev = byId.get(c.id);
      if (!prev || (!prev.hit && c.hit)) byId.set(c.id, { id: c.id, hit: !!c.hit });
    }

    return {
      source: 'airs',
      present: true,
      direction,
      verdict: scan.verdict || 'allow',
      enforced: !!scan.enforced,
      async: !!scan.async,
      action: scan.action || '',
      profile: scan.profile || '',
      profileId: scan.profile_id || '',
      scanId: scan.scan_id || '',
      reportId: scan.report_id || '',
      latencyMs: scan.latency_ms | 0,
      timeout: !!scan.timeout,
      error: !!scan.error,
      categories: Array.from(byId.values())
        .map(c => ({ id: c.id, label: labelFor(c.id), hit: c.hit }))
        .sort((a, b) => (b.hit - a.hit) || a.label.localeCompare(b.label)),
      masked: scan.masked
        ? { text: scan.masked.text || '', patterns: scan.masked.patterns || [], applied: !!scan.masked.applied }
        : null,
      at: Date.now(),
    };
  }

  function stopHere(c, drop, t0) {
    drop();
    c.messages.push({
      id: randId('m_', 10), role: 'assistant', kind: 'stopped',
      text: '', ts: Date.now(), elapsedMs: Date.now() - t0,
    });
    finish(c);
  }

  async function send(raw) {
    const text = raw.trim();
    if (!text || state.sending) return;

    state.sending = true;
    renderPicker();

    let c = activeConvo();
    if (!c) { c = newConvo(); renderRail(); }

    const now = Date.now();
    const history = historyFor(c);
    const userMsg = { id: randId('m_', 10), role: 'user', kind: 'text', text, ts: now };
    c.messages.push(userMsg);
    c.updatedAt = now;

    const answerOid = randId('m_', 10);
    const turnMeta = {
      service: c.mode || 'chat',
      title: c.title || '',
      draft: c.draft || '',
      question_oid: userMsg.id,
      answer_oid: answerOid,
    };

    const waitMsg = { id: randId('m_', 10), role: 'assistant', kind: 'wait',
      stage: 'gw', startedAt: Date.now(), ts: Date.now() };
    c.messages.push(waitMsg);

    turnCtl = newTurnCtl((id) => setStage(waitMsg, id));
    setSendEnabled();
    renderThread();
    startWaitTick(waitMsg);
    save();

    const drop = () => { const i = c.messages.indexOf(waitMsg); if (i >= 0) c.messages.splice(i, 1); };
    const t0 = Date.now();

    let turn = null;
    let liveMsg = null;
    let streamer = null;
    try {
      const onDelta = (soFar) => {
        if (!liveMsg) {
          drop();
          liveMsg = { id: answerOid, role: 'assistant', kind: 'text',
                      text: '', ts: Date.now(), typing: true };
          c.messages.push(liveMsg);
          renderThread();
          streamer = streamInto(liveMsg);
        }
        streamer.push(soFar);
      };

      turn = await askServer(text, convoModel(c), history, c.id, onDelta, turnCtl, turnMeta);

      if (liveMsg && !(turn.ok && typeof turn.reply === 'string')) {
        const i = c.messages.indexOf(liveMsg);
        if (i >= 0) c.messages.splice(i, 1);
        liveMsg = null;
        streamer = null;
      }
      state.gateway = turn.ok ? 'live' : (turn.code === 'BLOCKED' ? 'live' : 'error');
    } catch (e) {
      if (e.code === 'ABORTED') {
        if (streamer) streamer.flush();
        return stopHere(c, drop, t0);
      }

      if (liveMsg) { const i = c.messages.indexOf(liveMsg); if (i >= 0) c.messages.splice(i, 1); }
      liveMsg = null;
      if (!e.fallback) {
        drop();
        state.gateway = 'error';
        renderGateway();
        c.messages.push({
          id: randId('m_', 10), role: 'assistant', kind: 'error',
          text: e.message, code: e.code, ts: Date.now(),
        });
        finish(c);
        return;
      }
      state.gateway = 'mock';
    }
    renderGateway();

    if (turn) {
      const promptScan = airsScan(turn.scan, 'prompt');
      userMsg.scan = promptScan;
      if (promptScan.profile) { state.profile = promptScan.profile; renderGateway(); }
      drop();

      if (turn.code === 'BLOCKED') {
        c.messages.push({
          id: randId('m_', 10), role: 'assistant', kind: 'block',
          text: '', ts: Date.now(), scan: promptScan,
        });
        finish(c);
        return;
      }

      if (!turn.ok) {
        c.messages.push({
          id: randId('m_', 10), role: 'assistant', kind: 'error',
          text: turn.error || 'the model did not answer', code: turn.code || 'GATEWAY_ERROR',
          upstream: turn.upstream_type || '', scanned: promptScan.present, ts: Date.now(),
        });
        finish(c);
        return;
      }

      const respScan = airsScan(turn.scan, 'response');
      const route = {
        model: convoModel(c),
        tokensIn: turn.tokens_in | 0,
        tokensOut: turn.tokens_out | 0,
        latencyMs: (turn.latency_ms | 0) || (Date.now() - t0),
        source: 'gateway',
      };
      const scanOrNull = respScan.present ? respScan : null;

      if (liveMsg && streamer) {
        liveMsg.scan = scanOrNull;
        liveMsg.route = route;
        turnCtl.phase = 'render';
        turnCtl.whenStopped(() => streamer.flush());
        setSendEnabled();
        await streamer.end(String(turn.reply || ''));
        renderThread(true);
        finish(c);
        return;
      }

      const botMsg = {
        id: answerOid, role: 'assistant', kind: 'text',
        text: '', ts: Date.now(),
        scan: scanOrNull,
        typing: true,
        route,
      };
      c.messages.push(botMsg);
      renderThread();
      const pacer = streamInto(botMsg);
      turnCtl.phase = 'render';
      turnCtl.whenStopped(() => pacer.flush());
      setSendEnabled();
      await pacer.end(String(turn.reply || ''));
      renderThread(true);
      finish(c);
      return;
    }

    const promptScan = scan(text, 'prompt');
    setStage(waitMsg, 'scan');
    await turnCtl.wait(320 + promptScan.latencyMs);
    if (turnCtl.stopped) return stopHere(c, drop, t0);
    userMsg.scan = promptScan;

    if (promptScan.verdict === 'block') {
      drop();
      c.messages.push({
        id: randId('m_', 10), role: 'assistant', kind: 'block',
        text: '', ts: Date.now(), scan: promptScan,
      });
      finish(c);
      return;
    }

    const outbound = promptScan.outbound != null ? promptScan.outbound : text;
    setStage(waitMsg, 'infer');

    await turnCtl.wait(420 + Math.random() * 400);
    if (turnCtl.stopped) return stopHere(c, drop, t0);
    const reply = mockReply(outbound);

    setStage(waitMsg, 'guard');
    const respScan = scan(reply, 'response');
    drop();

    if (respScan.verdict === 'block') {
      c.messages.push({
        id: randId('m_', 10), role: 'assistant', kind: 'block',
        text: '', ts: Date.now(), scan: respScan,
      });
      finish(c);
      return;
    }

    const delivered = respScan.outbound != null ? respScan.outbound : reply;
    const botMsg = {
      id: randId('m_', 10), role: 'assistant', kind: 'text',
      text: '', ts: Date.now(), scan: respScan, typing: true,
      route: {
        model: convoModel(c),
        tokensIn: tokensOf(outbound), tokensOut: tokensOf(delivered),
        latencyMs: Date.now() - t0, source: 'mock',
      },
    };
    c.messages.push(botMsg);
    renderThread();
    const mockPacer = streamInto(botMsg);
    turnCtl.phase = 'render';
    turnCtl.whenStopped(() => mockPacer.flush());
    setSendEnabled();
    await mockPacer.end(delivered);
    renderThread(true);

    finish(c);
  }

  function finish(c) {
    stopWaitTick();
    if (turnCtl) turnCtl.clearTimers();
    turnCtl = null;
    c.updatedAt = Date.now();
    state.convos.sort((a, b) => b.updatedAt - a.updatedAt);
    state.sending = false;
    renderPicker();
    save();
    renderRail();
    renderThread();
    setSendEnabled();
    const input = document.getElementById('chatInput');
    if (input && !input.disabled) input.focus();
  }

  function streamInto(msg, onGrow) {
    let full = '';
    let done = false;
    let resolveEnd = null;
    let timer = null;
    let carry = 0;
    let lastPaint = 0;
    let flushed = false;

    const boundary = (s, from) => {
      if (from >= s.length) return s.length;
      const limit = Math.min(s.length, from + 10);
      for (let i = from; i < limit; i++) {
        if (/\s/.test(s[i])) return i + 1;
      }
      return from;
    };
    const instant = !!(window.matchMedia &&
                       window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    const paint = (force) => {
      const el = document.querySelector(`[data-body="${msg.id}"]`);
      if (!el) return;

      const streaming = msg.text.length < full.length || !done;

      const now = Date.now();
      if (!force && streaming && now - lastPaint < PAINT_MS) return;
      lastPaint = now;

      const pinned = atBottom();

      if (streaming && full.length > LIVE_MD_MAX) {
        el.classList.add('is-streaming', 'is-raw');
        el.textContent = msg.text;
      } else if (streaming) {
        el.classList.add('is-streaming');
        el.classList.remove('is-raw');
        el.innerHTML = renderText(closeFences(msg.text));
      } else {
        el.classList.remove('is-streaming', 'is-raw');
        el.innerHTML = renderText(msg.text);
      }

      if (pinned) scrollToEnd();
      if (onGrow) onGrow();
    };

    const tick = () => {
      const backlog = full.length - msg.text.length;
      if (backlog > 0) {
        if (instant) {
          msg.text = full;
          paint(true);
        } else {
          carry += STREAM_CPS * (FRAME_MS / 1000) * (0.88 + Math.random() * 0.24);
          if (carry < 1) { timer = setTimeout(tick, FRAME_MS); return; }

          const budget = Math.floor(carry);
          carry -= budget;
          const at = Math.min(full.length, msg.text.length + budget);
          msg.text = full.slice(0, Math.min(full.length, boundary(full, at)));
          paint();
        }
      } else if (done) {
        msg.typing = false;
        timer = null;
        paint(true);
        if (resolveEnd) { const r = resolveEnd; resolveEnd = null; r(); }
        return;
      }
      timer = setTimeout(tick, 16);
    };

    return {
      push(soFar) {
        if (typeof soFar !== 'string' || soFar.length <= full.length) return;
        full = soFar;
        if (flushed) { msg.text = full; paint(true); return; }
        if (!timer) timer = setTimeout(tick, 0);
      },
      flush() {
        flushed = true;
        if (timer) { clearTimeout(timer); timer = null; }
        msg.text = full;
        done = true;
        msg.typing = false;
        paint(true);
        if (resolveEnd) { const r = resolveEnd; resolveEnd = null; r(); }
      },
      end(finalText) {
        if (typeof finalText === 'string' && finalText.length >= full.length) full = finalText;
        done = true;
        if (flushed) { msg.text = full; msg.typing = false; paint(true); return Promise.resolve(); }
        if (!timer) timer = setTimeout(tick, 0);
        return new Promise(resolve => {
          if (!timer && msg.text.length >= full.length) { msg.typing = false; paint(true); return resolve(); }
          resolveEnd = resolve;
        });
      },
      get text() { return full; },
    };
  }

  function setSendEnabled() {
    const input = document.getElementById('chatInput');
    const btn = document.getElementById('chatSend');
    if (!input || !btn) return;

    const stopping = state.sending && !!turnCtl && !turnCtl.stopped;

    if (btn.classList.contains('is-stop') !== stopping) {
      btn.classList.toggle('is-stop', stopping);
      btn.innerHTML = stopping ? IC.stop : IC.send;
      btn.setAttribute('aria-label', stopping ? 'Stop' : 'Send');
    }
    btn.title = stopping
      ? (turnCtl.phase === 'render' ? '나머지 전체 표시' : '요청 중단')
      : '';

    btn.disabled = stopping ? false : (state.sending || !input.value.trim());
    input.disabled = state.sending;
  }

  function autoGrow(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 168) + 'px';
  }

  function wire() {
    const input = document.getElementById('chatInput');
    const sendBtn = document.getElementById('chatSend');

    const submit = () => {
      const v = input.value;
      input.value = '';
      autoGrow(input);
      setSendEnabled();
      send(v).catch(() => {
        stopWaitTick();
        turnCtl = null;
        state.sending = false;
        renderPicker();
        setSendEnabled();
      });
    };

    input.addEventListener('input', () => { autoGrow(input); setSendEnabled(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    });
    sendBtn.addEventListener('click', () => {
      if (state.sending) {
        if (turnCtl) { turnCtl.stop(); setSendEnabled(); }
        return;
      }
      submit();
    });

    document.getElementById('chatCol').addEventListener('click', (e) => {
      const sug = e.target.closest('[data-sug]');
      if (sug) {
        input.value = sug.dataset.sug;
        autoGrow(input);
        setSendEnabled();
        submit();
        return;
      }
      const cc = e.target.closest('[data-codecopy]');
      if (cc) {
        const wrap = cc.closest('.chat-code');
        const code = wrap && wrap.querySelector('code');
        if (code) copyText(cc, code.textContent);
        return;
      }
      const cp = e.target.closest('[data-copy]');
      if (cp) {
        const msg = findMessage(cp.dataset.copy);
        if (msg) copyText(cp, msg.text);
        return;
      }
      const pill = e.target.closest('[data-scan]');
      if (pill) {
        const id = pill.dataset.scan;
        state.inspectId = (state.inspectId === id) ? '' : id;
        renderThread(true);
      }
    });

    const modal = document.getElementById('chatModal');
    const modalBody = document.getElementById('chatModalBody');

    const closeModal = () => { modal.hidden = true; };

    function openDialog(editing) {
      if (state.sending) return;
      if (!editing && state.mode !== 'chat') return;
      const c = editing ? state.convos.find(x => x.id === editing) : null;
      if (editing && !c) return;

      const list = MODELS.length ? MODELS : FALLBACK_MODELS;
      document.getElementById('chatModalT').textContent = c ? 'Edit session' : 'New session';
      document.getElementById('chatModalGo').textContent = c ? 'Save' : 'Create';
      modalBody.dataset.editing = editing || '';
      modalBody.innerHTML = `
        <label class="chat-f">
          <span class="chat-f-l">Mode</span>
          <!-- Fixed, and shown rather than hidden: a session belongs to the mode it was created in
               and cannot be moved, so the dialog states which one this will be instead of letting
               an operator discover it afterwards. -->
          <span class="chat-f-fixed">${esc(state.mode === 'agent' ? 'Agent' : 'Chat')}</span>
        </label>
        <label class="chat-f">
          <span class="chat-f-l">Name <em>optional</em></span>
          <input id="nsName" type="text" maxlength="80" autocomplete="off"
                 value="${esc(c ? (c.title || '') : '')}"/>
        </label>
        ${c ? `
        <label class="chat-f">
          <span class="chat-f-l">Model</span>
          <span class="chat-f-fixed">${esc(modelLabel(convoModel(c)))}</span>
        </label>`
        : `
        <label class="chat-f">
          <span class="chat-f-l">Model</span>
          <select id="nsModel">
            ${list.map(m => `<option value="${esc(m.id)}"${m.id === state.model ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}
          </select>
        </label>`}`;
      modal.hidden = false;
      window.NMS.utils.enhanceSelects(modalBody);
      setTimeout(() => document.getElementById('nsName')?.focus(), 0);
    }

    openNewSession = () => openDialog('');
    openEditSession = (id) => openDialog(id);

    function commitModal() {
      const name = (document.getElementById('nsName')?.value || '').trim();
      const editing = modalBody.dataset.editing || '';

      if (editing) {
        const c = state.convos.find(x => x.id === editing);
        if (c) { c.title = name; threads.patch(c.id, { title: name, draft: c.draft || '' }); }
      } else {
        const model = document.getElementById('nsModel')?.value || state.model;
        const c = startNewChat(model);
        if (name) c.title = name;
        state.model = model;
      }

      closeModal();
      renderRail(); renderThread(); renderPicker(); save();
      if (!editing) document.getElementById('chatInput')?.focus();
    }

    document.getElementById('chatNew').addEventListener('click', () => openNewSession());
    document.getElementById('chatModalGo').addEventListener('click', commitModal);
    modal.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(); });
    modal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeModal(); }
      if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); commitModal(); }
    });

    document.getElementById('chatMode').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]');
      if (!b || state.sending) return;
      const next = b.dataset.mode;
      if (next === state.mode) return;
      closeModal();
      state.mode = next;
      const first = sessionsInMode()[0];
      state.activeId = first ? first.id : '';
      save();
      renderRail(); renderThread(); renderPicker();
    });

    document.getElementById('chatHome').addEventListener('click', () => {
      if (state.sending) return;
      closeRowMenu();
      state.activeId = '';
      state.inspectId = '';
      save();
      renderRail(); renderThread();
    });

    document.getElementById('chatList').addEventListener('click', (e) => {
      if (state.sending) return;

      const listBtn = e.target.closest('#listMenu');
      if (listBtn) {
        e.stopPropagation();
        openListMenu(listBtn);
        return;
      }
      const menu = e.target.closest('[data-menu]');
      if (menu) {
        e.stopPropagation();
        openRowMenu(menu, menu.dataset.menu);
        return;
      }
      const row = e.target.closest('[data-convo]');
      if (row) selectConvo(row.dataset.convo);
    });

    window.NMS.onRefresh(async () => {
      if (state.sending) return;
      await load();
      renderRail();
      renderThread();
      loadCatalog();
    });
  }

  function resumedNavigation() {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      if (nav && nav.type) return nav.type === 'reload' || nav.type === 'back_forward';
      const legacy = performance.navigation && performance.navigation.type;
      return legacy === 1 || legacy === 2;
    } catch (_) { return false; }
  }

  document.addEventListener('DOMContentLoaded', async () => {
    await load();

    const resume = resumedNavigation() && state.convos.some(
      c => c.id === state.activeId && (c.mode || 'chat') === state.mode);
    if (!resume) state.activeId = '';

    mount();

    if (state.activeId) {
      const opened = state.activeId;
      await ensureLoaded(state.convos.find(c => c.id === opened));
      if (state.activeId === opened) renderThread();
    }
  });
}());
