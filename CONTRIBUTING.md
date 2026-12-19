# Contributing to Pinboard

Thanks for your interest in contributing to Pinboard!

## Prerequisites

- **Node.js `>= 24.0.0`** (uses Node's built-in `node:sqlite`)
- **pnpm** (see `packageManager` in `package.json`)

## Development Setup

```bash
git clone https://github.com/kamilryszkowski/Pinboard.git
cd Pinboard
pnpm install
pnpm build
```

For active frontend + backend development:

```bash
# Terminal 1: run the local server (or use `pnpm dev:server` to auto-restart)
pnpm start

# Terminal 2: run Vite with hot reload on http://localhost:5179
pnpm dev:web
```

## Project Layout

- `src/shared/` — Shared TypeScript types (`types.ts`), pure utilities (`utils.ts`), and build-injected version (`version.ts`)
- `src/server/` — Zero-dependency Node HTTP + SSE server (`api.ts`, `http.ts`), offline HTML snapshot export (`snapshot.ts`), SQLite persistence (`db.ts`), image validation (`image-meta.ts`), pure-JS PNG pin cropper (`image-crop.ts`), and layout engine (`layout.ts`)
- `src/cli/` — `pinboard` CLI (`index.ts`), arg parser (`args.ts`), git worktree/URL targeting & commit SHA detection (`git-context.ts`), and daemon lifecycle (`client.ts`)
- `src/web/` — React + TypeScript infinite canvas UI (`App.tsx`, `canvas/layout.ts`, `hooks/useTheme.ts`, `components/`, `utils.ts`, `styles.css`)
- `skills/pinboard/SKILL.md` — Agent skill instructions for Antigravity, Codex, and Claude Code
- `test/` — Fast unit tests (`unit.test.mjs`) plus isolated end-to-end API/SSE/CLI suites (`api-crud-sse.test.mjs`, `pinboard.test.mjs`)

## Verification Checklist

Before opening a pull request, make sure all checks pass:

```bash
pnpm verify
```

(`pnpm verify` runs `pnpm typecheck`, `pnpm lint`, `pnpm build`, and `pnpm test`.)

## Pull Request Guidelines

- Keep changes focused and include tests for new CLI commands, API routes, or bug fixes.
- Preserve Pinboard's zero-runtime-dependency Node server/CLI design and loopback-first security boundary.
- If a change updates customer-facing UI or CLI behavior, update `README.md`, `skills/pinboard/SKILL.md`, and screenshots in `docs/images/` where relevant.
