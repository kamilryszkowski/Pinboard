# Pinboard Agent Guide

Pinboard is a local review canvas for UI developers working with AI coding agents.

## Installing Pinboard (For AI Agents)

When a user asks you to install and use Pinboard from this repository:

1. **Check if already installed:** Run `command -v pinboard || ~/.local/bin/pinboard --version`. If present, skip installation.
2. **Prerequisites:** Requires **Node.js `>= 24.0.0`** (uses built-in `node:sqlite`) and **pnpm**.
3. **Standalone install:** Clone the repo into a temporary directory and run:

   ```bash
   pnpm install && pnpm build && pnpm install:global
   ```

   Then delete the temporary clone — `pnpm install:global` installs a self-contained runtime with a `.pinboard-runtime.json` manifest into `~/.pinboard/install/`, links `~/.local/bin/pinboard`, and non-destructively links `skills/pinboard/SKILL.md` into Antigravity (`~/.agents/skills/pinboard`), Codex (`~/.codex/skills/pinboard`), and Claude Code (`~/.claude/skills/pinboard` if `~/.claude` exists). Never pass `--force` unless the user asks to replace an existing conflicting path or unmanaged file.
4. **PATH:** If `pinboard` is not found on `PATH`, run `~/.local/bin/pinboard` directly and let the user know to add `export PATH="$HOME/.local/bin:$PATH"` to their shell profile.
5. **Run & publish:** Follow `skills/pinboard/SKILL.md` when uploading visuals, organizing sections/groups/slots, and reading/replying to comments. Every `pinboard` command auto-starts the single local server at `http://localhost:4789` (never start separate servers on custom ports). When using `pinboard batch`, put all visuals in the top-level `"items"` array (referencing `"section": "..."`, never nested inside `"sections"`) and include at least one item or note — invalid or empty batches abort before modifying Pinboard. Open the board locally with `pinboard open --page <slug>`, share the clickable board URL, and (in harnesses that wake on background command exit like Claude Code and Antigravity) start `pinboard comments watch --page <slug> --timeout 30m --json` in the background by default (opt-out) so clicking **Send N comments** wakes you automatically.

## Repo Layout

- `src/shared/` — Shared TypeScript types (`types.ts`), pure utilities (`utils.ts`: `slugify`, `computeDisplaySize`, `buildPagePath`, `isVideoMimeType`, `formatVideoTime`, `formatVideoTimestampPrefix`, `parseByteRange`), and build-injected version (`version.ts`).
- `src/server/` — Zero-dependency Node HTTP + SSE server (`api.ts`, `events.ts`, `http.ts` with HTTP `Range` streaming for video and non-human default actor attribution), offline HTML snapshot export (`snapshot.ts`), SQLite persistence (`db.ts`, including frozen `revision_rounds`, `comment_outcomes`, `comment_verifications`, transactional AI resolve gate, `settings`, and page archiving), pure-JS media validation & header parsing (`image-meta.ts`: PNG, JPEG, GIF, WebP, AVIF, SVG, MP4, WebM), pure-JS marked PNG/JPEG pin cropper (`image-crop.ts`, `image-draw.ts` for numbered overview PNG sheets, gracefully skipping SVG/video), and layout engine (`layout.ts`) backed by built-in `node:sqlite` (`~/.pinboard/pinboard.db`, `~/.pinboard/assets/`, and `~/.pinboard/crops/`).
- `src/cli/` — `pinboard` CLI (`index.ts`, including `comments watch|outcomes|verify|link|sheet`, `rounds claim|check|sheet`, `page archive|restore`, and `config set public-url`), arg parser (`args.ts`), git worktree isolation & HEAD commit SHA detection (`git-context.ts`: binding only updates after commands succeed), and background daemon lifecycle (`client.ts`).
- `src/web/` — React + TypeScript + Vite infinite canvas UI (`App.tsx`, `canvas/layout.ts`, `hooks/useTheme.ts`, `components/`, `utils.ts`, `styles.css`) with native `<video>` cards (`VideoCardMedia.tsx`), click-to-pin & drag-to-highlight area comments, "Applies everywhere" & "Raised before" repeat-feedback linking, keyboard-friendly Review stepper (`ReviewModal.tsx`) with before/after crops and Accept/Not fixed/Accept all for AI-resolved pins, archived page restore/permanent-delete in `Sidebar.tsx`, queued/working round pill without requiring a watcher, dark/light/system theming, and live SSE sync.
- `bin/pinboard.mjs` — CLI entrypoint with a Node `>= 24` runtime guard.
- `skills/pinboard/SKILL.md` — Agent skill linked into Antigravity (`~/.agents/skills/pinboard`), Codex (`~/.codex/skills/pinboard`), and Claude Code (`~/.claude/skills/pinboard` if present).
- `test/` — Fast unit tests (`unit.test.mjs`) and isolated API/SSE/CLI integration tests (`api-crud-sse.test.mjs`, `pinboard.test.mjs`, `revision-rounds.test.mjs`).

## Development Commands

- `pnpm verify` — Run full verification (`typecheck`, `lint`, `build`, `test`).
- `pnpm build` — Build both frontend (`dist/web/`) and Node bundles (`dist/server.js`, `dist/cli.js`).
- `pnpm typecheck` — Strict TypeScript check (`noUnusedLocals` + `noUnusedParameters`) across server, CLI, and frontend.
- `pnpm lint` — Run Biome linter across source, scripts, and tests.
- `pnpm test` — Run all unit, API/SSE, SQLite, and CLI end-to-end tests in isolated temp directories.
- `pnpm install:global` — Install a standalone runtime copy into `~/.pinboard/install/`, link `~/.local/bin/pinboard`, and link `SKILL.md` into Antigravity, Codex, and Claude Code skill folders.
