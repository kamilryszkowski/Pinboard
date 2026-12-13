# Pinboard

**Your coding agent uploads UI screenshots to a local canvas. You pin comments. The agent reads the pins and fixes the code.**

Reviewing an agent's UI change usually means pasting screenshots into chat and retyping where the problem is.

**100% local:** all data stays in `~/.pinboard/`, the server binds strictly to `127.0.0.1`, with no cloud account, no telemetry, and no rate limits. Built for Antigravity, Codex, Claude Code, and any CLI-capable agent.

![Pinboard live loop: coding agent uploads v1, human drops a pinned comment on the canvas, agent reads the pin coordinates via CLI, edits code, stacks v2 onto the card live over SSE, and resolves the thread](docs/images/demo.gif)

*Live loop recorded on a sample mobile app (`acme-mobile`): terminal on the left, Pinboard at `localhost:4789` on the right.*

## How It Works

1. **Ask your agent to capture and upload screenshots**
   > *"Start the app, take mobile screenshots of the before and after billing screen with Playwright, and upload them to Pinboard."*

   Your coding agent captures the visuals using whatever tool fits your project (Playwright, an iOS/Android simulator, desktop capture, or mockups) and runs `pinboard upload` or `pinboard batch`. Pinboard auto-starts the single local server (`http://localhost:4789`), organizes the visuals into sections, and hands you a direct link to the canvas. See [skills/pinboard/SKILL.md](skills/pinboard/SKILL.md) for the full agent workflow and batch manifest format.

2. **Visually review and drop pinned comments**
   Open the link, zoom and pan freely, compare Before/After pairs or `v1`/`v2` revisions, and click anywhere on a screen to drop numbered pins (or drag and drop images straight onto the canvas).

3. **Tell your agent to fix based on your comments**
   > *"Check my Pinboard comments and fix them."*

   The agent reads your open pins via `pinboard comments list --status open --json` — receiving exact `(x%, y%)` and pixel coordinates plus source file paths — edits the code, uploads `v2` onto the same card (`--slot`), replies to each thread, and resolves addressed pins. Your browser tab updates live over SSE.

![Pinboard infinite canvas showing sample mobile Before and After screens with numbered workflow callouts: 1 Agent uploads Before/After, 2 Drop pinned comments on screens, 3 AI reads pins and resolves](docs/images/hero-canvas.png)

*Sample mobile app (`acme-mobile`): side-by-side Before/After review with resolved pins on `BEFORE` and an open follow-up pin on `AFTER`.*

![Zoomed-in view of resolved pin #1 on the Before screen with the thread popover centered cleanly between Before and the unobstructed After screen, showing Alex's comment and the AI's reply](docs/images/comment-thread.png)

*Clicking any pin opens the thread with exact `(x%, y%)` + pixel coordinates and the agent's reply right beside the updated screen.*

## Why Pinboard?

- **One local hub, safe across repos & worktrees:** Every repo and canvas lives at `http://localhost:4789` in a 2-level sidebar (**Repo → Pages**, sorted by last updated). Git worktrees group under their canonical repo (`--git-common-dir`) and bind privately to their active branch/page so parallel AI threads never cross-contaminate comments.
- **Built for visual iteration:** Side-by-side Before/After pairs, `v1` → `v2` revision stacking on the same card (`--slot`), drag-and-drop uploads (`PNG`, `JPEG`, `GIF`, `WebP`, `AVIF`, `SVG`), and live SSE updates.
- **Zero native dependencies:** Uses Node 24+'s built-in `node:sqlite` (WAL mode) with an append-only history log — no native compilation or external database required.

![Real-world review board showing Pinboard reviewing its own 2-level sidebar component in src/web/components/Sidebar.tsx](docs/images/real-board.png)

*Real-world board: Pinboard reviewing its own `Sidebar.tsx` layout polish.*

### How Pinboard Compares

- **Hosted live-page feedback tools with MCP** ([Pincushion](https://pincushion.io), [Huddlekit](https://huddlekit.com), [Layerdock](https://layerdock.io)): Great when you want external clients or teams commenting directly on live/staging web URLs with DOM selectors and hosted workspaces.
- **[Figma's MCP server](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/)**: Great for cloud design systems, though it requires cloud sync and enforces plan- and seat-based tool-call limits.
- **Pinboard**: 100% local (`127.0.0.1`, no account, no cloud upload), works on screenshots of **anything** (web apps, mobile simulators, native desktop apps, mockups, GIFs, SVGs), and preserves side-by-side Before/After and `v1`/`v2` revision history in one local canvas.

## Quick Start

Requires **Node.js `>= 24.0.0`** (uses Node's built-in `node:sqlite` — no native compilation) and **pnpm**.

```bash
git clone https://github.com/kamilryszkowski/pinboard.git
cd pinboard
pnpm install
pnpm build
pnpm install:global
```

`pnpm install:global` installs a self-contained runtime copy into `~/.pinboard/install/` (so deleting the cloned repo afterward won't break anything), links the `pinboard` CLI (`~/.local/bin/pinboard`), and adds the `pinboard` skill to Antigravity (`~/.agents/skills`), Codex (`~/.codex/skills`), and Claude Code (`~/.claude/skills` if present). **It only adds the `pinboard` entry and never overwrites or deletes pre-existing files** (pass `--force` explicitly to replace an existing path).

## CLI Quick Reference

Every command auto-starts the single local server and supports `--json`. See [skills/pinboard/SKILL.md](skills/pinboard/SKILL.md) for the full agent workflow and batch manifest format.

| Task | Command |
|---|---|
| Upload visual(s) | `pinboard upload ./shot.png --page billing-redesign --title "Billing" --slot billing` |
| Upload Before / After pair | `pinboard upload ./after.png --before ./before.png --page billing-redesign --title "Billing"` |
| Stack `v2` onto existing card | `pinboard upload ./after-v2.png --page billing-redesign --slot billing --revision-label "Dark CTA"` |
| Batch upload full board | `pinboard batch --manifest ./board.json --json` |
| Read open comments (scoped) | `pinboard comments list --status open --json` (or `--page <slug>` / `--url <url>` / `--all`) |
| Reply and resolve a pin | `pinboard comments reply <id> --body "Fixed in v2" --author "AI (Antigravity)" --resolve` |
| Inspect repo/worktree binding | `pinboard context` |
| Server control | `pinboard status` · `pinboard start` · `pinboard stop` · `pinboard open` |

## Canvas Shortcuts

`C` Comment · `V` Move · `H` / `Space`+drag Pan · Pinch / `⌘+` / `⌘-` Zoom · `Shift+1` Fit all · `Shift+0` 100% · `Shift+C` Toggle side-by-side revisions · `Shift+P` Toggle pins · `⌘+Enter` Post comment/reply

## Storage, Security & Development

- **Storage (`~/.pinboard/`, override via `PINBOARD_HOME`):** SQLite DB (`pinboard.db`) + immutable media (`assets/`) + standalone runtime (`install/`), created with user-private permissions (`0700` dirs / `0600` files).
- **Security boundary:** Pinboard is an unauthenticated local tool bound strictly to loopback (`127.0.0.1` by default; `PINBOARD_ALLOW_REMOTE=1` required otherwise) with loopback `Host`/`Origin` validation and sandboxed SVG CSP headers.
- **Deletion retention:** Deleting items, pages, or comments removes them from active boards while keeping media files in `assets/` and audit text in `history_events`. Run `pinboard stop && rm -rf ~/.pinboard` to wipe all local data.
- **Dev & tests:** `pnpm typecheck`, `pnpm build`, `pnpm test` (`pnpm dev:web` + `pnpm start` for hot reload).

## License

[MIT](LICENSE) — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled frontend notices (React, Lucide, Feather).

*Pinboard is an independent open-source project and is not affiliated with or endorsed by Figma, Inc.*
