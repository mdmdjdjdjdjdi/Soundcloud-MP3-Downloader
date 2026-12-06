// Runs in the PAGE's own JavaScript world (manifest: "world": "MAIN") so it can
// see the requests SoundCloud's web app makes. It only forwards the client_id
// to content.js via window.postMessage.
(function () {
  'use strict';
  if (window.__scMp3Hooked) return;
  window.__scMp3Hooked = true;

  let last = null;

  function grab(url) {
    try {
      const u = new URL(url, location.href);
      if (u.hostname === 'api-v2.soundcloud.com') {
        const id = u.searchParams.get('client_id');
        if (id && id !== last) {
          last = id;
          window.postMessage({ __scMp3Finder: true, clientId: id }, location.origin);
        }
      }
    } catch (e) { /* ignore */ }
  }

  try {
    const origFetch = window.fetch;
    window.fetch = function (input) {
      grab(typeof input === 'string' ? input : (input && input.url) || String(input));
      return origFetch.apply(this, arguments);
    };
    const origOpen = window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open = function (method, url) {
      grab(url);
      return origOpen.apply(this, arguments);
    };
  } catch (e) {
    console.warn('[SC MP3 Finder] could not hook page requests', e);
  }
})();
