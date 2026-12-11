# Pinboard Agent Guide

Pinboard is a local Figma-like infinite canvas for human + AI visual reviews.

## Repo Layout

- `src/shared/types.ts` — Shared TypeScript interfaces for projects, pages, sections, items, revisions, comments, and history.
- `src/server/` — Zero-dependency Node HTTP + SSE server using built-in `node:sqlite` (`~/.pinboard/pinboard.db` + `~/.pinboard/assets/`).
- `src/cli/` — `pinboard` CLI with background daemon auto-start, git repo auto-detection, batch manifest upload, revision stacking, and comment CRUD.
- `src/web/` — React + TypeScript + Vite infinite canvas UI (GPU-composited camera, counter-scaled pins, minimap, live SSE sync).
- `skills/pinboard/SKILL.md` — Agent skill installed into `~/.agents/skills/pinboard` (Antigravity) and `~/.codex/skills/pinboard` (Codex).
- `test/` — Unit and integration tests (`pnpm test`).

## Development Commands

- `pnpm build` — Build both frontend (`dist/web/`) and Node bundles (`dist/server.js`, `dist/cli.js`).
- `pnpm typecheck` — TypeScript check across server, CLI, and frontend.
- `pnpm test` — Run all SQLite, API, and CLI end-to-end tests in isolated temp directories.
- `pnpm install:global` — Symlink the `pinboard` CLI into `~/.local/bin/pinboard` and `SKILL.md` into Antigravity/Codex skill folders.
