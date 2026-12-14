(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const { esc } = window.NMS.utils;

  window.NMS.testPanel = {
    step(label, st) {
      const mark = st === 'running' ? '<span class="ts-spin"></span>'
                 : !st ? '<span class="ts-idle">·</span>'
                 : st.ok ? '<span class="ts-ok">✓</span>'
                 : '<span class="ts-fail">✗</span>';
      return `<div class="ts-row"><span class="ts-mark">${mark}</span>
                <span class="ts-label">${esc(label)}</span>
                <span class="ts-detail">${esc((st && st !== 'running' && st.detail) || '')}</span></div>`;
    },

    runningBody(labels, note) {
      return `<div class="test-panel running">
          <div class="ts-head"><span class="ts-spin"></span>
            <span class="ts-head-label">Running</span>
            <span class="ts-elapsed" data-ts-elapsed>0.0s</span></div>
          ${labels.map((l) => this.step(l, 'running')).join('')}
          ${note ? `<div class="ts-note">${esc(note)}</div>` : ''}
        </div>`;
    },

    attachElapsed(root) {
      const began = Date.now();
      const scope = root || document;
      let timer = setInterval(() => {
        const el = scope.querySelector('[data-ts-elapsed]');
        if (!el) { clearInterval(timer); timer = null; return; }
        el.textContent = ((Date.now() - began) / 1000).toFixed(1) + 's';
      }, 100);
      return {
        stop() {
          if (timer) { clearInterval(timer); timer = null; }
          return (Date.now() - began) / 1000;
        },
      };
    },

    start(title, labels, note) {
      window.NMS.modal.open(title, this.runningBody(labels, note));
      return this.attachElapsed(document);
    },
  };
})();
