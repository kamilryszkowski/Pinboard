# Changelog

All notable changes to Pinboard are documented in this file.

## 0.1.0 — Initial Open-Source Release

### Highlights
- **100% local infinite canvas** (`http://localhost:4789`, `127.0.0.1` loopback binding) backed by Node 24+'s built-in `node:sqlite` (WAL mode) with zero runtime third-party dependencies.
- **Multi-repo & git worktree isolation:** 2-level sidebar (**Repo → Pages**), canonical repo grouping via `--git-common-dir`, collision-safe branch slugs, and invisible per-worktree page bindings.
- **Visual iteration workflow:** Consolidated Before/After & `v1`/`v2` revision cards (`--slot`), live SSE auto-compare, global **Side by side** toggle (`Shift+C`), vertical stacking with horizontal grouping (`--group`), and drag-and-drop uploads (`PNG`, `JPEG`, `GIF`, `WebP`, `AVIF`, `SVG`).
- **Pinned feedback loop:** Exact `(x%, y%)` and natural pixel coordinates, pending draft pins, image attachments on comments and replies (paste, drop, picker, or CLI `--attach`), resizable sidebars, and full append-only history.
- **Dark mode, responsive UI & accessibility:** Full dark/light palette following system color preference by default with a top-bar switcher (`System` / `Light` / `Dark`), responsive icon-collapsing topbar, aspect-adaptive drag-to-scrub minimap with tiny-viewport locator guides, and full keyboard navigation.
- **Standalone install & safe agent workflows:** `pnpm install:global` installs a manifest-tracked standalone runtime in `~/.pinboard/install/` without overwriting unrelated files, links `SKILL.md` for Antigravity, Codex, and Claude Code, and validates `batch` manifests atomically before mutating boards.
