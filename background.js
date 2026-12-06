// Replaces GM_xmlhttpRequest from the userscript.
// Content scripts are bound by the page's CORS rules; the service worker is not
// (it uses the host_permissions in manifest.json). Extension messages can't
// carry binary data, so the file is streamed back as base64 chunks.

const ALLOWED_HOST = /(^|\.)(sndcdn\.com|soundcloud\.cloud)$/;
const CHUNK_LIMIT = 512 * 1024;

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'fetch') return;

  let open = true;
  port.onDisconnect.addListener(() => { open = false; });
  const post = msg => { if (open) { try { port.postMessage(msg); } catch (e) { open = false; } } };

  port.onMessage.addListener(async msg => {
    try {
      const url = new URL(msg.url);
      if (url.protocol !== 'https:' || !ALLOWED_HOST.test(url.hostname)) {
        throw new Error('Blocked host: ' + url.hostname);
      }

      const r = await fetch(url.toString());
      if (!r.ok) throw new Error('HTTP ' + r.status);

      post({
        type: 'head',
        total: Number(r.headers.get('content-length')) || 0,
        contentType: r.headers.get('content-type') || '',
      });

      const reader = r.body.getReader();
      let parts = [];
      let size = 0;
      const flush = () => {
        if (!size) return;
        const out = new Uint8Array(size);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        parts = [];
        size = 0;
        post({ type: 'chunk', data: toBase64(out) });
      };

      while (open) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        size += value.length;
        if (size >= CHUNK_LIMIT) flush();
      }
      flush();
      post({ type: 'done' });
    } catch (e) {
      post({ type: 'error', error: String((e && e.message) || e) });
    }
  });
});
