# Changelog

All notable changes to Pinboard are documented in this file.

## Unreleased

- **Native MP4 & WebM video support:** Zero-dependency pure-JS ISOBMFF (`ftyp`/`moov`/`trak`/`tkhd`/`stsd`, including rotation matrices) and WebM/EBML (`PixelWidth`/`PixelHeight`, including unknown-size streaming `Segment`) header validation & dimension parsing; HTTP `Range` (`206 Partial Content` / `416 Range Not Satisfiable`) streaming on `/media/*`; GPU-decoded `<video>` canvas cards with `IntersectionObserver` viewport-aware play/pause, compact hover/paused scrub & mute controls, `[M:SS]` timestamp-prefilled pins and accurate area-box coordinates (`cropFilePath: null`), fullscreen lightbox & side-by-side compare (`Shift+C`), drag-and-drop/file-picker upload, and `<video>` offline HTML snapshot export (`media-src data:`). Prefer native `.mp4`/`.webm` over animated `.webp` for smooth 60fps multi-video boards.
- **Frozen revision rounds & default live agent watcher (`pinboard comments watch`):** Zero-window-switching feedback loop enabled by default (opt-out) in `SKILL.md` / `AGENTS.md` for harnesses that wake on background command exit (Claude Code, Antigravity). Clicking the floating bottom-right **Send N comments** pill freezes open comments into a round ID (`rnd_...`), atomically wakes one listening watcher with coordinates + auto-cropped PNGs, shows a live **working…** indicator with **Send N more** follow-up queueing (`pendingRounds` surfaced on `upload`/`reply`/`resolve`), and transitions into **Revision ready · Refresh** when the new revision arrives.
- **Comments panel polish:** Simplified filter pills to **Open** / **All** (no line wrapping) and fixed **Copy fix prompt** hover contrast specificity.

## 0.1.0 — Initial Open-Source Release

### Highlights

- **100% local single-player review canvas** (`http://localhost:4789`, `127.0.0.1` loopback binding) backed by Node 24+'s built-in `node:sqlite` (WAL mode) with zero runtime third-party dependencies.
- **Multi-repo & git worktree isolation:** 2-level sidebar (**Repo → Pages**), canonical repo grouping via `--git-common-dir`, collision-safe branch slugs, and invisible per-worktree page bindings.
- **Multi-screen canvas & revision history:** Consolidated Before/After & `v1`/`v2`/`v3` revision cards (`--slot`) with **auto-recorded git commit SHAs**, non-blocking **Refresh** banner on new AI uploads that opens and frames Before/Latest side-by-side (`Shift+C`), vertical stacking with horizontal grouping (`--group`), full-page screenshot sizing, custom right-click context menu + **Tidy layout**, and drag-and-drop uploads (`PNG`, `JPEG`, `GIF`, `WebP`, `AVIF`, `SVG`).
- **Precision feedback loop:** Click to drop point pins or click-and-drag to highlight area boxes, with zero-dep **auto-cropped local PNGs** (`cropFilePath`) alongside exact `(x%, y%)` and natural pixel bounds, one-click **Copy fix prompt**, pending draft pins, image attachments on comments and replies (paste, drop, picker, or CLI `--attach`), offline **HTML snapshot export**, resizable sidebars, and full append-only history.
- **Dark mode, responsive UI & accessibility:** Full dark/light palette following system color preference by default with a sidebar-header switcher (`System` / `Light` / `Dark`), responsive icon-collapsing topbar, aspect-adaptive drag-to-scrub minimap with tiny-viewport locator guides, and full keyboard navigation.
- **Standalone install & safe agent workflows:** `pnpm install:global` installs a manifest-tracked standalone runtime in `~/.pinboard/install/` without overwriting unrelated files, links `SKILL.md` for Antigravity, Codex, and Claude Code, and validates `batch` manifests atomically before mutating boards.
