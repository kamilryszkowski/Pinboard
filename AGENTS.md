# Pinboard Agent Guide

Pinboard is a local Figma-like infinite canvas for human + AI visual reviews.

## Installing Pinboard (For AI Agents)

When a user asks you to install and use Pinboard from this repository:

1. **Check if already installed:** Run `command -v pinboard || ~/.local/bin/pinboard --version`. If present, skip installation.
2. **Prerequisites:** Requires **Node.js `>= 24.0.0`** (uses built-in `node:sqlite`) and **pnpm**.
3. **Standalone install:** Clone the repo into a temporary directory, run:
   ```bash
   pnpm install && pnpm build && pnpm install:global
   ```
   Then delete the temporary clone — `pnpm install:global` installs a self-contained runtime into `~/.pinboard/install/`, links `~/.local/bin/pinboard`, and non-destructively links `skills/pinboard/SKILL.md` into Antigravity (`~/.agents/skills/pinboard`), Codex (`~/.codex/skills/pinboard`), and Claude Code (`~/.claude/skills/pinboard` if `~/.claude` exists). Never pass `--force` unless the user asks to replace an existing conflicting path.
4. **PATH:** If `pinboard` is not found on `PATH`, run `~/.local/bin/pinboard` directly and let the user know to add `export PATH="$HOME/.local/bin:$PATH"` to their shell profile.
5. **Run & publish:** Follow `skills/pinboard/SKILL.md` when uploading visuals, organizing sections/groups/slots, and reading/replying to comments. Every `pinboard` command auto-starts the single local server at `http://localhost:4789` (never start separate servers on custom ports). Open the board locally with `pinboard open --page <slug>` and share the clickable board URL.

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
