# FrameNotes – website

Frame-by-frame movie notes in the browser, synced with the FrameNotes Android app.

**Open it:** https://milanmishrarighter.github.io/framenotes-website/ (Chrome or Edge on a PC)

## What it does

- Opens local video files (MKV, MP4, MOV, WebM – H.264, HEVC, AV1, VP9). The file never leaves your PC; Chrome/Edge remember it, so reopening is one click.
- Frame-exact viewing built like an editing app: the browser's hardware decoder (WebCodecs) fills a frame cache in memory around the current frame, so stepping, scrubbing and holding ← / → to scan backwards or forwards show cached frames instantly.
- Sound for every common format: AAC, Opus, FLAC, MP3 by the browser; AC3, E-AC3, DTS and TrueHD by FFmpeg compiled to WebAssembly (`vendor/ffmpeg`, @ffmpeg/core 0.12.10).
- Notes on single frames or IN/OUT ranges, colours, drawings (arrow, dot, box, circle, pen, text), zoom with saved zoom per note, timeline markers, search, subtitles (MKV text and Blu-ray PGS tracks, or .srt / .ass / .vtt files).
- **Two files, one set of notes:** “📱 Link phone file” loads the phone's copy of the movie (e.g. 1080p) next to the PC copy (e.g. 4K), finds its notes, lets you line the two up frame by frame, and from then on both files share the same notes. Notes are stored on the phone file's timeline; the PC file keeps an offset.

## Sync

Notes live in a private GitHub repository (default `milanmishrarighter/framenotes-notes`), one JSON file per movie at `projects/<id>.json` – the same format the Android app uses (`framenotes-project`, version 1). There is no server of our own: the page and the app call GitHub's API directly with a fine-grained token (Contents: read and write on the notes repository only). Every change is a commit, so the repository is also a full history.

Merging (same rules in the app and the site): notes by id, the newer edit wins; deletions are remembered (`deletedNotes`) and win over older edits; linked files and aliases are united; a frame rate set by hand beats a detected one.

The token is entered once per browser (⚙ Settings), or by opening the site once with `#token=<token>` at the end of the address – it is stored in that browser only and removed from the address bar.

## Keyboard

Space play/pause · ← → frame (hold to scan) · Shift+← → 1 s · Ctrl+← → 10 s · ↑ ↓ previous/next note · I / O mark IN/OUT · N or Enter new note · D draw · Ctrl+Z undo drawing · wheel zoom, drag to move · 0 reset zoom · G go to · [ ] speed · M mute · P notes panel · ? help

## Code

Plain ES modules, no build step: `js/mkv.js`, `js/mp4.js` (file readers), `js/source.js` (decoder setup, packets), `js/engine.js` (frame cache + planner), `js/audio.js` + `js/ffworker.js` (sound), `js/subs.js`, `js/player.js`, `js/link.js`, `js/sync.js`, `js/model.js`, `js/store.js`, `js/app.js`. Deployed to GitHub Pages by `.github/workflows/pages.yml`.
