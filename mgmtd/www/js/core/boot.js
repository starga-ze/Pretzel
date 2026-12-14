(function () {
  'use strict';

  window.NMS = window.NMS || {};

  document.addEventListener('DOMContentLoaded', () => {
    window.NMS.nav.build();
    window.NMS.navBadge.paintAll();
    window.NMS.topbar.build();
    window.NMS.nav.initSidebar();
    window.NMS.nav.initTiers();
    window.NMS.nav.initFlyouts();
    window.NMS.chrome.initTooltips();
    window.NMS.chrome.initTheme();
    window.NMS.session.initUserFooter();
  });
})();
