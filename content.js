// Content script (isolated world) - the "engine" of the extension.
// It lives inside the SoundCloud tab, so it keeps working (and keeps downloads
// running) even when the toolbar popup closes. The popup talks to it with
// chrome.tabs.sendMessage. lame.min.js is loaded before this file and provides `lamejs`.

(function () {
  'use strict';

  if (window.__scMp3FinderLoaded) return;
  window.__scMp3FinderLoaded = true;

  const API = 'https://api-v2.soundcloud.com';
  let clientId = null;

  const tracksById = new Map(); // id -> full track object from the API
  const resolved = new Map();   // id -> { name, found: [...] } from the latest lookup
  const jobs = new Map();       // job key -> { state, phase, pct, error }

  // ------------------------------------------------------------------
  // 1. client_id (captured by inject.js in the page world)
  // ------------------------------------------------------------------
  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || e.data.__scMp3Finder !== true) return;
    if (typeof e.data.clientId === 'string') clientId = e.data.clientId;
  });

  function grab(url) {
    try {
      const u = new URL(url, location.href);
      if (u.hostname === 'api-v2.soundcloud.com') {
        const id = u.searchParams.get('client_id');
        if (id) clientId = id;
      }
    } catch (e) { /* ignore */ }
  }

  function scanPerformance() {
    try {
      for (const e of performance.getEntriesByType('resource')) {
        if (e.name.indexOf('api-v2.soundcloud.com') !== -1) grab(e.name);
      }
    } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------
  // 2. API helpers
  // ------------------------------------------------------------------
  function withParams(url, params) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
    return u.toString();
  }

  async function getJSON(url) {
    const r = await fetch(url, { credentials: 'omit' });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' from ' + new URL(url).pathname);
    return r.json();
  }

  async function resolveCurrentPage() {
    if (!clientId) scanPerformance();
    if (!clientId) {
      throw new Error('Still warming up. Wait a second (or press play on a track) and try again.');
    }
    const pageUrl = location.origin + location.pathname;
    return getJSON(withParams(API + '/resolve', { url: pageUrl, client_id: clientId }));
  }

  // Playlist entries are often stubs (id only); fetch the full objects
  async function hydrate(tracks) {
    const missing = tracks.filter(t => !t.media).map(t => t.id);
    if (!missing.length) return tracks;
    const full = new Map();
    for (let i = 0; i < missing.length; i += 30) {
      const batch = await getJSON(withParams(API + '/tracks', {
        ids: missing.slice(i, i + 30).join(','),
        client_id: clientId,
      }));
      batch.forEach(t => full.set(t.id, t));
    }
    return tracks.map(t => full.get(t.id) || t);
  }

  function oauthToken() {
    const m = document.cookie.match(/(?:^|;\s*)oauth_token=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }

  async function streamUrl(transcoding, track) {
    const url = withParams(transcoding.url, {
      client_id: clientId,
      track_authorization: track.track_authorization,
    });
    try {
      return (await getJSON(url)).url;
    } catch (e) {
      // Retry as the logged-in user (helps with some restricted tracks)
      const token = oauthToken();
      if (!token) throw e;
      const r = await fetch(url, { headers: { Authorization: 'OAuth ' + token } });
      if (!r.ok) throw new Error('HTTP ' + r.status + ' (also tried logged in)');
      return (await r.json()).url;
    }
  }

  // ------------------------------------------------------------------
  // 3. Download helpers
  // ------------------------------------------------------------------
  function safeName(track) {
    const raw = (track.user ? track.user.username + ' - ' : '') + track.title;
    return raw.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 150);
  }

  function extFor(mime) {
    if (/mpeg/.test(mime)) return '.mp3';
    if (/ogg|opus/.test(mime)) return '.opus';
    if (/mp4|aac/.test(mime)) return '.m4a';
    return '.audio';
  }

  function saveBlob(blob, name) {
    const a = document.createElement('a');
    const href = URL.createObjectURL(blob);
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  }

  // Fetch a file as a Blob via the background service worker (not limited by CORS).
  // onProgress receives a number 0-100 when the size is known.
  function getBlob(url, onProgress) {
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect({ name: 'fetch' });
      const parts = [];
      let total = 0;
      let loaded = 0;
      let type = '';
      let settled = false;

      port.onMessage.addListener(msg => {
        if (msg.type === 'head') {
          total = msg.total;
          type = msg.contentType;
        } else if (msg.type === 'chunk') {
          const bin = atob(msg.data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          parts.push(bytes);
          loaded += bytes.length;
          if (onProgress && total) onProgress(Math.min(100, Math.round((loaded / total) * 100)));
        } else if (msg.type === 'done') {
          settled = true;
          resolve(new Blob(parts, { type }));
          port.disconnect();
        } else if (msg.type === 'error') {
          settled = true;
          reject(new Error(msg.error));
          port.disconnect();
        }
      });
      port.onDisconnect.addListener(() => {
        if (!settled) reject(new Error('Lost connection to the extension background'));
      });
      port.postMessage({ url });
    });
  }

  // HLS segments are plain chunks of the same audio stream, so joining them
  // (init segment first, if there is one) gives a playable file.
  async function assembleHls(m3u8, mime, onProgress) {
    let url = m3u8;
    let text = await (await getBlob(url)).text();

    if (/#EXT-X-STREAM-INF/.test(text)) { // master playlist -> first variant
      const lines = text.split('\n').map(l => l.trim());
      const i = lines.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
      const variant = lines.slice(i + 1).find(l => l && !l.startsWith('#'));
      if (!variant) throw new Error('No variant in playlist');
      url = new URL(variant, url).toString();
      text = await (await getBlob(url)).text();
    }
    if (/#EXT-X-KEY:METHOD=(?!NONE)/.test(text)) throw new Error('Stream is encrypted');

    const base = new URL(url);
    const lines = text.split('\n').map(l => l.trim());
    const urls = [];
    const map = lines.find(l => l.startsWith('#EXT-X-MAP:'));
    if (map) {
      const m = map.match(/URI="([^"]+)"/);
      if (m) urls.push(new URL(m[1], base).toString());
    }
    lines.filter(l => l && !l.startsWith('#')).forEach(l => urls.push(new URL(l, base).toString()));
    if (!urls.length) throw new Error('Empty playlist');

    const parts = [];
    for (let i = 0; i < urls.length; i++) {
      parts.push(await getBlob(urls[i]));
      onProgress(Math.round(((i + 1) / urls.length) * 100));
    }
    return new Blob(parts, { type: mime.split(';')[0] });
  }

  // Decode any browser-playable audio and re-encode it as MP3, locally (no upload).
  async function convertToMp3(blob, onProgress) {
    if (typeof lamejs === 'undefined') throw new Error('MP3 encoder missing (add lame.min.js to the folder)');
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx({ sampleRate: 44100 });
    let audio;
    try {
      audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    } catch (e) {
      throw new Error('Browser could not decode this audio');
    } finally {
      if (ctx.close) ctx.close();
    }

    const channels = Math.min(2, audio.numberOfChannels);
    const toInt16 = f32 => {
      const out = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        const v = Math.max(-1, Math.min(1, f32[i]));
        out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      return out;
    };
    const left = toInt16(audio.getChannelData(0));
    const right = channels === 2 ? toInt16(audio.getChannelData(1)) : null;

    const enc = new lamejs.Mp3Encoder(channels, audio.sampleRate, 192);
    const out = [];
    const BLOCK = 1152 * 20;
    for (let i = 0, n = 0; i < left.length; i += BLOCK, n++) {
      const l = left.subarray(i, i + BLOCK);
      const buf = channels === 2
        ? enc.encodeBuffer(l, right.subarray(i, i + BLOCK))
        : enc.encodeBuffer(l);
      if (buf.length) out.push(buf);
      if (n % 20 === 0) {
        onProgress(Math.round((i / left.length) * 100));
        await new Promise(r => setTimeout(r)); // let the page breathe
      }
    }
    const end = enc.flush();
    if (end.length) out.push(end);
    return new Blob(out, { type: 'audio/mpeg' });
  }

  // ------------------------------------------------------------------
  // 4. What the popup asks for
  // ------------------------------------------------------------------
  function artwork(t) {
    const u = t.artwork_url || (t.user && t.user.avatar_url);
    return u ? u.replace('-large.', '-t200x200.') : null;
  }

  function summary(t) {
    return {
      id: t.id,
      title: t.title || 'Untitled',
      artist: (t.user && t.user.username) || '',
      artwork: artwork(t),
      duration: t.full_duration || t.duration || 0,
    };
  }

  async function describePage() {
    const data = await resolveCurrentPage();
    if (data.kind === 'track') {
      tracksById.set(data.id, data);
      return { kind: 'track', track: summary(data) };
    }
    if (data.kind === 'playlist') {
      const tracks = await hydrate(data.tracks || []);
      tracks.forEach(t => tracksById.set(t.id, t));
      return {
        kind: 'playlist',
        title: data.title || 'Playlist',
        artist: (data.user && data.user.username) || '',
        artwork: artwork(data),
        tracks: tracks.map(summary),
      };
    }
    return { kind: 'other' };
  }

  // Resolve every stream format for one track
  async function lookupTrack(id) {
    const track = tracksById.get(id);
    if (!track) throw new Error('Track not loaded. Close and reopen this popup.');

    const tcs = (track.media && track.media.transcodings) || [];
    const rank = t => (t.snipped ? 10 : 0) + (/audio\/mpeg/.test(t.format.mime_type) ? 0 : 1);
    const sorted = tcs.slice().sort((a, b) => rank(a) - rank(b));
    const errors = [];
    const found = [];

    // Official download (only when the artist enabled it)
    let official = null;
    if (track.downloadable && track.has_downloads_left) {
      try {
        const d = await getJSON(withParams(API + '/tracks/' + track.id + '/download', { client_id: clientId }));
        official = d.redirectUri || null;
      } catch (e) { /* needs login for some tracks; ignore */ }
    }

    // One failing format must not hide the others; keep the first that works per protocol
    const done = new Set();
    for (const tc of sorted) {
      const proto = tc.format.protocol;
      if (done.has(proto)) continue;
      try {
        const url = await streamUrl(tc, track);
        done.add(proto);
        found.push({ proto, url, mime: tc.format.mime_type, snipped: !!tc.snipped });
      } catch (e) {
        errors.push(proto + ' ' + tc.format.mime_type.split(';')[0] + ': ' + e.message);
      }
    }

    resolved.set(id, { name: safeName(track), found });

    // Prefer a direct file; otherwise the first (best-ranked) HLS stream
    let primary = found.findIndex(f => f.proto === 'progressive');
    if (primary < 0 && found.length) primary = 0;

    return {
      id,
      official,
      errors,
      primary,
      noFormats: !tcs.length,
      policy: track.policy || 'unknown',
      monetization: track.monetization_model || '',
      formats: found.map((f, i) => ({
        i,
        proto: f.proto,
        mime: f.mime.split(';')[0],
        ext: extFor(f.mime),
        isMp3: /audio\/mpeg/.test(f.mime),
        snipped: f.snipped,
        url: f.url,
      })),
    };
  }

  // ------------------------------------------------------------------
  // 5. Download jobs (state is kept here so the popup can close and reopen)
  // ------------------------------------------------------------------
  async function execute(job, id, index, mode) {
    const r = resolved.get(id);
    const f = r && r.found[index];
    if (!f) throw new Error('Stream not resolved yet');
    const fetchAudio = cb => (f.proto === 'progressive'
      ? getBlob(f.url, cb)
      : assembleHls(f.url, f.mime, cb));

    job.phase = 'Downloading';
    job.pct = null;
    const src = await fetchAudio(p => { job.pct = p; });

    if (mode === 'mp3' && !/audio\/mpeg/.test(f.mime)) {
      job.phase = 'Converting';
      job.pct = 0;
      saveBlob(await convertToMp3(src, p => { job.pct = p; }), r.name + '.mp3');
    } else {
      saveBlob(src, r.name + extFor(f.mime));
    }
  }

  function launch(key, work) {
    const old = jobs.get(key);
    if (old && old.state === 'running') return;
    const job = { state: 'running', phase: 'Starting', pct: null, error: null };
    jobs.set(key, job);
    work(job).then(
      () => { job.state = 'done'; job.pct = 100; },
      e => {
        job.state = 'error';
        job.error = String((e && e.message) || e).slice(0, 90);
        console.error('[SC MP3 Finder]', e);
      }
    );
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;
    (async () => {
      switch (msg.type) {
        case 'ping':
          return { ok: true };
        case 'page':
          return describePage();
        case 'lookup':
          return lookupTrack(Number(msg.id));
        case 'download': {
          const id = Number(msg.id);
          const index = Number(msg.index);
          const mode = msg.mode === 'mp3' ? 'mp3' : 'original';
          launch(id + '|' + index + '|' + mode, job => execute(job, id, index, mode));
          return { started: true };
        }
        case 'quick': { // playlist rows: find the best stream and download it in one go
          const id = Number(msg.id);
          launch(id + '|quick', async job => {
            job.phase = 'Finding stream';
            const r = await lookupTrack(id);
            if (r.primary < 0) {
              throw new Error(r.official ? 'Only an official download exists' : 'No playable stream found');
            }
            await execute(job, id, r.primary, 'mp3');
          });
          return { started: true };
        }
        case 'jobs':
          return { jobs: Object.fromEntries(jobs) };
        default:
          throw new Error('Unknown message');
      }
    })().then(sendResponse, e => sendResponse({ error: String((e && e.message) || e) }));
    return true; // keep the channel open for the async response
  });
})();
