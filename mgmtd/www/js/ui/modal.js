(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const { esc } = window.NMS.utils;

  function ensureModal() {
    let ov = document.getElementById('cmOverlay');
    if (ov) { ov.querySelector('.cm-dialog')?.classList.remove('cm-dialog-wide'); return ov; }
    ov = document.createElement('div');
    ov.id = 'cmOverlay';
    ov.className = 'cm-overlay';
    ov.innerHTML = `
      <div class="cm-dialog" role="dialog" aria-modal="true">
        <div class="cm-head"><span class="cm-title" id="cmTitle">Review changes</span><button class="cm-close" id="cmClose" aria-label="Close">&times;</button></div>
        <div class="cm-body" id="cmBody"></div>
        <div class="cm-foot" id="cmFoot"></div>
      </div>`;
    document.body.appendChild(ov);
    ov.addEventListener('click', (e) => { if (e.target === ov) closeModal(); });
    ov.querySelector('#cmClose').addEventListener('click', closeModal);
    return ov;
  }
  function closeModal() { document.getElementById('cmOverlay')?.classList.remove('open'); }

  window.NMS.modal = {
    open(title, bodyHtml, footHtml) {
      const ov = ensureModal();
      ov.querySelector('#cmTitle').textContent = title;
      ov.querySelector('#cmBody').innerHTML = bodyHtml;
      ov.querySelector('#cmFoot').innerHTML = footHtml || `<button class="btn-sm" id="cmDone">Close</button>`;
      ov.querySelector('#cmDone')?.addEventListener('click', closeModal);
      ov.classList.add('open');
      return ov;
    },
    close: closeModal,
    ensure: ensureModal,
  };

  window.NMS.notice = function (opts) {
    const o = typeof opts === 'string' ? { message: opts } : (opts || {});
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        closeModal();
        resolve();
      };

      const body = `<p class="cf-msg">${esc(o.message || '')}</p>`
        + (o.detail ? `<p class="cf-detail">${esc(o.detail)}</p>` : '');
      const ov = window.NMS.modal.open(
        o.title || 'Notice', body,
        `<button class="btn-primary btn-sm" id="cfOk">${esc(o.okLabel || 'OK')}</button>`);

      ov.querySelector('#cfOk').addEventListener('click', done);
      ov.querySelector('#cfOk').focus();
      ov.addEventListener('click', (e) => { if (e.target === ov) done(); }, { once: true });
      ov.querySelector('#cmClose')?.addEventListener('click', done, { once: true });
      document.addEventListener('keydown', function onKey(e) {
        if (e.key !== 'Escape' && e.key !== 'Enter') return;
        document.removeEventListener('keydown', onKey);
        done();
      });
    });
  };

  window.NMS.confirm = function (opts) {
    const o = typeof opts === 'string' ? { message: opts } : (opts || {});
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        closeModal();
        resolve(v);
      };

      const body = `<p class="cf-msg">${esc(o.message || 'Are you sure?')}</p>`
        + (o.detail ? `<p class="cf-detail">${esc(o.detail)}</p>` : '');
      const ov = window.NMS.modal.open(
        o.title || 'Confirm', body,
        `<button class="btn-sm" id="cfNo">${esc(o.cancelLabel || 'Cancel')}</button>
         <button class="btn-primary btn-sm${o.danger === false ? '' : ' is-danger'}" id="cfYes">${
           esc(o.confirmLabel || 'Remove')}</button>`);

      ov.querySelector('#cfNo').addEventListener('click', () => done(false));
      ov.querySelector('#cfYes').addEventListener('click', () => done(true));
      ov.querySelector('#cfYes').focus();

      ov.addEventListener('click', (e) => { if (e.target === ov) done(false); }, { once: true });
      ov.querySelector('#cmClose')?.addEventListener('click', () => done(false), { once: true });
      document.addEventListener('keydown', function onKey(e) {
        if (e.key === 'Escape') { document.removeEventListener('keydown', onKey, true); done(false); }
      }, true);
    });
  };
})();
