# SoundCloud MP3 Finder

Chrome/Brave extension (Manifest V3). Click the toolbar icon on a SoundCloud
track or playlist page to find the audio stream and save it as MP3.

## Install (personal use)
1. Make sure lame.min.js is in this folder (MP3 encoder, from
   https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js).
2. Go to brave://extensions (or chrome://extensions) and turn on Developer mode.
3. Click Load unpacked and select this folder.
4. Pin the extension, then reload any open SoundCloud tabs.

## Files
- manifest.json: extension settings and permissions
- inject.js: runs in the page, captures SoundCloud's client_id
- content.js: runs in the SoundCloud tab, looks up streams and handles downloads
- background.js: fetches files from the CDN and passes them to content.js
- popup.html / popup.css / popup.js: the toolbar popup
- icons/: toolbar icons

## Updating
After editing any file, click the reload icon on the extension's card at
brave://extensions, then refresh the SoundCloud tab.

## Notes
- Downloading tracks the artist hasn't made available goes against SoundCloud's terms of service. Use at your own risk.
- Stream URLs are signed and expire, so look them up fresh each time.
