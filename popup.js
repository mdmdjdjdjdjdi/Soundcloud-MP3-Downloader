// Toolbar popup UI. It is a thin front end: the real work (API calls, downloads,
// MP3 conversion) happens in content.js inside the SoundCloud tab, so a download
// keeps going even if you close this popup.
(function () {
  'use strict';

  const $app = document.getElementById('app');
  const $sub = document.getElementById('sub');

  // ---------- tiny helpers ----------
  const ICON = {
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-5-5m5 5 5-5M5 20h14"/></svg>',
    cloud: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9.6 4.2 4.2 0 0 1 17.4 18H7z"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/></svg>',
    list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/></svg>',
  };

  function icon(name) { // static strings only
    const t = document.createElement('template');
    t.innerHTML = ICON[name];
    return t.content.firstElementChild;
  }

  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) n.append(c);
    return n;
  }

  function fmtTime(ms) {
    const s = Math.round(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? h + ':' + String(m).padStart(2, '0') + ':' + sec : m + ':' + sec;
  }

  let tabId = null;
  const watchers = new Map(); // job key -> function(job) that updates one button

  function setSub(text) { $sub.textContent = text; }
  function setView(...nodes) { watchers.clear(); $app.replaceChildren(...nodes.filter(Boolean)); }

  async function send(msg) {
    const res = await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
    if (res && res.error) throw new Error(res.error);
    return res;
  }

  // ---------- job polling (state lives in the page, so reopening the popup resumes) ----------
  async function poll() {
    if (!watchers.size) return;
    let jobs;
    try { ({ jobs } = await send({ type: 'jobs' })); } catch (e) { return; }
    for (const [key, fn] of watchers) fn(jobs[key] || null);
  }

  // A button that starts a job and shows its progress
  function actionButton({ label, key, start, kind = '', iconName, onState }) {
    const isIcon = !!iconName;
    const fill = el('span', { class: 'fill' });
    const text = el('span', { class: 'txt' });
    const b = el('button', { class: ['btn', kind, isIcon ? 'icon' : ''].filter(Boolean).join(' ') }, fill, text);
    let localErr = null;

    const idle = () => (isIcon ? [icon(iconName)] : [label]);

    const apply = job => {
      b.classList.remove('running', 'done', 'error');
      b.removeAttribute('title');
      fill.style.width = '0';
      if (localErr) job = localErr;
      if (onState) onState(job);

      if (!job) { b.disabled = false; text.replaceChildren(...idle()); return; }

      if (job.state === 'running') {
        b.classList.add('running');
        b.disabled = true;
        const pct = job.pct != null ? job.pct + '%' : '\u2026';
        text.textContent = isIcon ? pct : (job.phase || 'Working') + ' ' + pct;
        fill.style.width = (job.pct || 0) + '%';
      } else if (job.state === 'done') {
        b.classList.add('done');
        b.disabled = false;
        text.textContent = isIcon ? '\u2713' : 'Saved \u2713  \u00b7  download again';
        b.title = 'Saved. Click to download again';
      } else {
        b.classList.add('error');
        b.disabled = false;
        text.textContent = isIcon ? '!' : 'Failed: ' + job.error + '  \u00b7  retry';
        b.title = job.error || 'Failed';
      }
    };

    b.addEventListener('click', async e => {
      e.stopPropagation();
      localErr = null;
      apply({ state: 'running', phase: 'Starting', pct: null });
      try { await start(); }
      catch (err) { localErr = { state: 'error', error: err.message }; apply(null); return; }
      poll();
    });

    apply(null);
    if (key) watchers.set(key, apply);
    return b;
  }

  // ---------- reusable view pieces ----------
  function stateView({ ic, title, text, actions = [], error }) {
    return el('div', { class: 'state' + (error ? ' error' : '') },
      el('div', { class: 'bubble' }, icon(ic)),
      el('h2', {}, title),
      el('p', {}, text),
      el('div', { class: 'stack' }, ...actions));
  }

  function plainButton(label, onclick, kind) {
    return el('button', { class: 'btn ' + (kind || ''), onclick }, el('span', { class: 'txt' }, label));
  }

  function loadingRow(text) {
    return el('div', { class: 'loading' }, el('div', { class: 'spin' }), text);
  }

  function errorCard(message, retry) {
    return el('div', { class: 'stack' },
      el('div', { class: 'card err' }, message),
      retry ? plainButton('Try again', retry) : null);
  }

  function artEl(src) {
    const img = el('img', { class: 'art', alt: '' });
    if (src) {
      img.src = src;
      img.addEventListener('error', () => img.removeAttribute('src'));
    }
    return img;
  }

  function hero(t) {
    return el('div', { class: 'hero' },
      artEl(t.artwork),
      el('div', { class: 'meta' },
        el('div', { class: 't' }, t.title),
        el('div', { class: 'a' }, t.artist),
        t.duration ? el('div', { class: 'd' }, fmtTime(t.duration)) : null));
  }

  // ---------- views ----------
  function viewNotSoundCloud() {
    setSub('Not on SoundCloud');
    setView(stateView({
      ic: 'cloud',
      title: 'Go to a SoundCloud track',
      text: 'Open a track or playlist on SoundCloud, then click this icon again.',
      actions: [plainButton('Open SoundCloud', () => {
        chrome.tabs.create({ url: 'https://soundcloud.com' });
        window.close();
      }, 'primary')],
    }));
  }

  function viewReload() {
    setSub('Needs a reload');
    setView(stateView({
      ic: 'refresh',
      title: 'Reload this tab',
      text: 'This SoundCloud tab was opened before the extension was installed or updated.',
      actions: [plainButton('Reload tab', () => {
        chrome.tabs.reload(tabId);
        window.close();
      }, 'primary')],
    }));
  }

  function viewWrongPage() {
    setSub('Open a track');
    setView(stateView({
      ic: 'list',
      title: 'Open a track or playlist',
      text: 'You\u2019re on SoundCloud, but not on a track or set page. Click a track, then open this again.',
      actions: [plainButton('Check again', loadPage)],
    }));
  }

  function viewError(message) {
    setSub('Something went wrong');
    setView(stateView({
      ic: 'alert',
      title: 'Couldn\u2019t read this page',
      text: message,
      error: true,
      actions: [plainButton('Try again', loadPage, 'primary')],
    }));
  }

  function viewTrack(track, onBack) {
    setSub(onBack ? 'Track from playlist' : 'SoundCloud track');
    const box = el('div', { class: 'stack' });
    setView(
      onBack ? el('button', { class: 'btn small link back', onclick: onBack }, '\u2190 Back') : null,
      hero(track),
      box
    );
    loadFormats(track.id, box);
  }

  async function loadFormats(id, box) {
    box.replaceChildren(loadingRow('Finding streams\u2026'));
    let r;
    try { r = await send({ type: 'lookup', id }); }
    catch (e) { box.replaceChildren(errorCard(e.message, () => loadFormats(id, box))); return; }
    renderFormats(id, r, box);
  }

  function renderFormats(id, r, box) {
    const nodes = [];
    const p = r.primary >= 0 ? r.formats[r.primary] : null;
    const dl = (index, mode) => () => send({ type: 'download', id, index, mode });

    if (p) {
      if (p.snipped) nodes.push(el('div', {}, el('span', { class: 'chip' }, '30-second preview only')));

      if (p.isMp3) {
        nodes.push(actionButton({
          label: 'Download MP3', kind: 'primary',
          key: id + '|' + p.i + '|original', start: dl(p.i, 'original'),
        }));
      } else {
        nodes.push(actionButton({
          label: 'Download as MP3', kind: 'primary',
          key: id + '|' + p.i + '|mp3', start: dl(p.i, 'mp3'),
        }));
        nodes.push(actionButton({
          label: 'Download original ' + p.ext,
          key: id + '|' + p.i + '|original', start: dl(p.i, 'original'),
        }));
        nodes.push(el('div', { class: 'note' },
          'Only offered as ' + p.ext + '. The MP3 is converted in your browser at 192 kbps. Nothing is uploaded.'));
      }
    }

    if (r.official) {
      nodes.push(plainButton('Official download (enabled by the artist)', () => chrome.tabs.create({ url: r.official })));
    }

    if (!p && !r.official) {
      nodes.push(el('div', { class: 'card err' },
        'No playable stream could be resolved for this track.',
        r.noFormats ? el('div', { class: 'muted' }, 'SoundCloud returned no formats at all for it.') : null,
        ...r.errors.map(m => el('div', { class: 'muted' }, m)),
        el('div', { class: 'muted' },
          'Track policy: ' + r.policy + (r.monetization ? ' \u00b7 ' + r.monetization : '') +
          '. A 404 here usually means the stream is region-blocked, Go+ only, or has been removed.')));
      nodes.push(plainButton('Try again', () => loadFormats(id, box)));
    }

    if (r.formats.length) {
      const details = el('details', {}, el('summary', {}, 'Stream links'));
      for (const f of r.formats) {
        const label = f.proto === 'progressive'
          ? 'Direct stream \u00b7 ' + f.mime + (f.snipped ? ' \u00b7 30s PREVIEW ONLY' : '')
          : 'HLS playlist (.m3u8) \u00b7 ' + f.mime + (f.snipped ? ' \u00b7 PREVIEW ONLY' : '');
        const input = el('input', { readonly: '', value: f.url });
        input.addEventListener('focus', () => input.select());
        const copy = el('button', { class: 'btn small' }, 'Copy');
        copy.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(f.url); copy.textContent = 'Copied'; }
          catch (e) { input.select(); document.execCommand('copy'); }
          setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
        });
        const open = el('button', { class: 'btn small', onclick: () => chrome.tabs.create({ url: f.url }) }, 'Open');
        const row = el('div', { class: 'row' }, copy, open);
        if (f.i !== r.primary) {
          row.append(actionButton({
            label: 'Download', kind: 'small',
            key: id + '|' + f.i + '|original', start: dl(f.i, 'original'),
          }));
        }
        details.append(el('div', { class: 'stream' }, el('div', { class: 'label' }, label), input, row));
      }
      details.append(el('div', { class: 'note', style: 'margin-top:10px' }, 'Stream URLs are signed and expire after a while.'));
      nodes.push(details);
    }

    box.replaceChildren(...nodes);
    poll(); // pick up any download already in progress
  }

  function playlistRow(t, data) {
    const errLine = el('div', { class: 'err-line' });
    const btn = actionButton({
      iconName: 'down', key: t.id + '|quick',
      start: () => send({ type: 'quick', id: t.id }),
      onState: job => { errLine.textContent = job && job.state === 'error' ? job.error : ''; },
    });
    const item = el('div', { class: 'item' },
      artEl(t.artwork),
      el('div', { class: 'meta' },
        el('div', { class: 't' }, t.title),
        el('div', { class: 'a' }, [t.artist, t.duration ? fmtTime(t.duration) : ''].filter(Boolean).join(' \u00b7 ')),
        errLine),
      btn);
    item.addEventListener('click', () => viewTrack(t, () => viewPlaylist(data)));
    return item;
  }

  function viewPlaylist(data) {
    setSub(data.tracks.length + (data.tracks.length === 1 ? ' track' : ' tracks'));
    setView(
      el('h3', { class: 'sec-title' }, data.title + (data.artist ? ' \u00b7 ' + data.artist : '')),
      el('div', { class: 'list' }, ...data.tracks.map(t => playlistRow(t, data)))
    );
    poll();
  }

  // ---------- startup ----------
  async function loadPage() {
    setSub('Looking up\u2026');
    setView(loadingRow('Looking up this page\u2026'));
    let data;
    try { data = await send({ type: 'page' }); }
    catch (e) { viewError(e.message); return; }

    if (data.kind === 'track') viewTrack(data.track, null);
    else if (data.kind === 'playlist') viewPlaylist(data);
    else viewWrongPage();
  }

  async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return viewNotSoundCloud();

    let host = null;
    if (tab.url) { try { host = new URL(tab.url).hostname; } catch (e) { /* ignore */ } }
    if (host && host !== 'soundcloud.com') return viewNotSoundCloud();

    tabId = tab.id;
    try { await send({ type: 'ping' }); }
    catch (e) { return host === 'soundcloud.com' ? viewReload() : viewNotSoundCloud(); }

    setInterval(poll, 400);
    loadPage();
  }

  document.getElementById('logo').append(icon('down'));
  init();
})();
