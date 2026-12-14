# Pinboard Agent Guide

Pinboard is a local Figma-like infinite canvas for human + AI visual reviews.

## Repo Layout

- `src/shared/types.ts` — Shared TypeScript interfaces for projects, pages, sections, items, revisions, comments, and history.
- `src/server/` — Zero-dependency Node HTTP + SSE server using built-in `node:sqlite` (`~/.pinboard/pinboard.db` + `~/.pinboard/assets/`).
- `src/cli/` — `pinboard` CLI with background daemon auto-start, git repo auto-detection, batch manifest upload, revision stacking, and comment CRUD.
- `src/web/` — React + TypeScript + Vite infinite canvas UI (GPU-composited camera, counter-scaled pins, minimap, live SSE sync).
- `skills/pinboard/SKILL.md` — Agent skill linked into Antigravity (`~/.agents/skills/pinboard`), Codex (`~/.codex/skills/pinboard`), and Claude Code (`~/.claude/skills/pinboard` if present).
- `test/` — Unit and integration tests (`pnpm test`).

## Development Commands

- `pnpm build` — Build both frontend (`dist/web/`) and Node bundles (`dist/server.js`, `dist/cli.js`).
- `pnpm typecheck` — TypeScript check across server, CLI, and frontend.
- `pnpm test` — Run all SQLite, API, and CLI end-to-end tests in isolated temp directories.
- `pnpm install:global` — Install a standalone runtime copy into `~/.pinboard/install/`, link `~/.local/bin/pinboard`, and link `SKILL.md` into Antigravity, Codex, and Claude Code skill folders.
