'use strict';
  // 在 CSS 应用前就定好主题，避免首帧闪烁
  (function () {
    try {
      var t = localStorage.getItem('amm-theme');
      document.documentElement.setAttribute('data-theme', t === 'cool' ? 'cool' : 'warm');
    } catch (e) {}
  })();
