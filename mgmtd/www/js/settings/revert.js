(function () {
  'use strict';

  window.NMS = window.NMS || {};

  const { esc } = window.NMS.utils;

  window.NMS.revertFlow = function (opts) {
    const staged = {}, running = {};
    opts.dirty.forEach(p => {
      Object.assign(staged, p.after());
      Object.assign(running, p.before());
    });

    const ov = window.NMS.modal.ensure();
    ov.querySelector('#cmTitle').textContent = 'Revert to running configuration';
    ov.querySelector('#cmBody').innerHTML = `
      <div class="cm-warn">
        <div class="cm-warn-h">These staged changes will be discarded</div>
        <ul><li>Nothing is sent to the appliance and nothing it is running changes. Only the
          edits staged in this browser tab are dropped, and every tab is re-read from the
          configuration the daemons are already on.</li></ul>
        <div class="cm-warn-note">Staged API keys and passwords are dropped with them — they were
          never sent, so they cannot be recovered and will have to be entered again.</div>
      </div>` + window.NMS.diff.html(staged, running);
    ov.querySelector('#cmFoot').innerHTML = `
      <button class="btn-sm" id="cmCancel">Cancel</button>
      <button class="btn-danger btn-sm" id="cmRevert">Revert</button>`;
    ov.querySelector('#cmCancel').onclick = () => {
      if (typeof opts.onCancel === 'function') opts.onCancel();
      else window.NMS.modal.close();
    };
    ov.querySelector('#cmRevert').onclick = () => {
      opts.onReverted();
      window.NMS.modal.close();
      if (typeof window.NMS._onRefresh === 'function') {
        try { window.NMS._onRefresh(); } catch (_) {  }
      }
    };
    ov.classList.add('open');
  };
})();
