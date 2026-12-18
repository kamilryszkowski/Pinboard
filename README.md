# <img src="docs/images/icon.svg" width="32" height="32" align="absmiddle" alt="" /> Pinboard

**A single-player local review canvas for UI developers working with AI coding agents.**

Your coding agent uploads UI screenshots to a local canvas. You pin comments directly on the UI. The agent reads the exact pin coordinates and fixes the code — no account, no cloud upload, and no team/multiplayer setup. Built for **Antigravity**, **Codex**, **Claude Code**, and any CLI-capable agent.

![Pinboard loop: coding agent uploads v1, developer drops two pinned comments on the canvas, agent reads the exact pin coordinates and edits code, non-blocking refresh banner announces v2, and Refresh opens Before/Latest side-by-side](docs/images/demo.webp)

## Quick Start

Paste this into your AI coding agent inside any UI project (requires Node.js `>= 24` and `pnpm`):

```text
Install Pinboard from https://github.com/kamilryszkowski/Pinboard if it isn't
installed yet. Then capture screenshots of a few UI screens I recently worked
on, upload them to Pinboard, and open the board locally so I can pin comments.
```

---

## How It Works

1. **Ask your agent to capture and upload screenshots**
   > *"Start the app, take mobile screenshots of the before and after billing screen with Playwright, and upload them to Pinboard."*

   Your coding agent captures visuals using whatever fits your project (Playwright, an iOS/Android simulator, desktop capture, or mockups) and runs `pinboard upload` or `pinboard batch`. Pinboard auto-starts the single local server (`http://localhost:4789`), organizes screens into titled sections, and prints a direct link to the board.

2. **Review visually and drop pinned comments**
   Open the link, zoom and pan freely, toggle **Side by side** (`Shift+C`) to compare Before/After or `v1`/`v2` revisions, click anywhere on a screen to drop numbered pins (attach reference screenshots by paste, drop, or file picker), or right-click any asset or empty canvas spot for quick actions.

3. **Tell your agent to fix based on your comments**
   Click **Copy fix prompt** in the Comments panel (or just ask your agent):
   > *"Check my Pinboard comments and fix them."*

   The agent runs `pinboard comments list --status open --json` — receiving exact `(x%, y%)` percentages, natural pixel coordinates, source file paths, and local paths to any attached reference images — edits the code, stacks `v2` onto the same card (`--slot`), replies, and resolves addressed threads. Pinboard notifies you with a non-blocking **New revision available · Refresh** banner so ongoing comments are never disturbed; clicking **Refresh** opens and frames the Before/After comparison automatically.

![Pinboard infinite canvas in light mode showing consolidated Before and Latest mobile screens side-by-side with numbered workflow callouts: 1 Agent uploads Before/After, 2 Drop pinned comments on screens, 3 AI reads pins and resolves](docs/images/hero-canvas.png)

![Pinboard in dark mode showing the consolidated Before and Latest screens unobstructed on the left with resolved pin #1's thread popover beside them, showing Alex's comment, the AI's reply, and image attachment support](docs/images/comment-thread.png)

---

## Key Features

- **Revision history & side-by-side compare:** Stack `v1` → `v2` → `v3` revisions onto the same card (`--slot`) with descriptive labels while keeping every historical version accessible. Comment pins stay anchored to the exact revision they were left on, new AI revisions surface in a non-blocking **Refresh** banner that opens and frames Before/Latest side-by-side on click, and you can switch or compare any earlier revision against Latest (`Shift+C`).
- **One local hub, safe across repos & git worktrees:** Every repo and review board lives at `http://localhost:4789` in a resizable 2-level sidebar (**Repo → Pages**, sorted by last updated). Git worktrees resolve to their canonical repo (`--git-common-dir`), use collision-safe branch slugs, and bind invisibly (`<git-dir>/pinboard.json`) so parallel AI threads never cross-contaminate comments.
- **Built for solo UI iteration:** Exact `(x%, y%)` + pixel coordinates, one-click **Copy fix prompt** (for all open comments or an individual pin), custom canvas right-click menu, pending draft pins, image attachments on comments and replies (paste, drop, picker, or CLI), drag-and-drop uploads (`PNG`, `JPEG`, `GIF`, `WebP`, `AVIF`, `SVG`), and one-click offline **HTML snapshot export** when you want to share a static copy of a board.
- **Light & dark mode:** Follows your OS color scheme by default, with a minimal theme toggle (`System` / `Light` / `Dark`) in the sidebar header.
- **Zero runtime dependencies:** Uses Node 24+'s built-in `node:sqlite` (WAL mode) with an append-only activity log — no native compilation or external database required.

![Pinboard in dark mode reviewing its own 2-level sidebar component in src/web/components/Sidebar.tsx](docs/images/real-board.png)

### How Pinboard Compares

- **Hosted live-page feedback tools with MCP** ([Pincushion](https://pincushion.io), [Huddlekit](https://huddlekit.com), [Layerdock](https://layerdock.io)): Great when external clients or teams need to comment directly on live/staging web URLs with DOM selectors and hosted workspaces.
- **[Figma's MCP server](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/)**: Great for cloud design systems, though it requires cloud sync and enforces plan- and seat-based tool-call limits.
- **Pinboard**: A single-player, 100% local tool (`127.0.0.1`, no account, no cloud upload) built specifically for UI developers iterating with coding agents — works on screenshots of **anything** (web apps, mobile simulators, native desktop apps, mockups, GIFs, SVGs) and keeps side-by-side Before/After and `v1`/`v2` revision history in one local canvas.

---

## Manual Installation

Requires **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` — no native compilation) and **pnpm**. Works on macOS and Linux (Windows works via Node/npm; the global symlink helper targets POSIX `~/.local/bin`).

```bash
git clone https://github.com/kamilryszkowski/Pinboard.git
cd Pinboard
pnpm install
pnpm build
pnpm install:global
```

What `pnpm install:global` does:
- Copies a self-contained runtime into `~/.pinboard/install/` (safe to delete the cloned repo afterward).
- Links the `pinboard` CLI to `~/.local/bin/pinboard` (make sure `~/.local/bin` is on your `PATH`, e.g. `export PATH="$HOME/.local/bin:$PATH"`).
- Links the `pinboard` agent skill (`SKILL.md`) into Antigravity (`~/.agents/skills/pinboard`), Codex (`~/.codex/skills/pinboard`), and Claude Code (`~/.claude/skills/pinboard` if `~/.claude` exists).
- **Non-destructive:** only adds the `pinboard` entry and never overwrites or deletes pre-existing files unless you pass `--force`.

You can also re-link agent skills at any time from an installed CLI with `pinboard install-skills` (pass `--force` to replace an existing link).

Verify the installation:

```bash
pinboard --version
pinboard status
```

---

## CLI Quick Reference

Every command auto-starts the single local server and supports `--json`. See [skills/pinboard/SKILL.md](skills/pinboard/SKILL.md) for the complete agent workflow, worktree isolation rules, and `pinboard batch` manifest schema.

| Task | Command |
|---|---|
| Upload visual(s) | `pinboard upload ./shot.png --page billing-redesign --title "Billing" --slot billing` |
| Upload Before / After card | `pinboard upload ./after.png --before ./before.png --page billing-redesign --title "Billing"` |
| Stack `v2` onto existing card | `pinboard upload ./after-v2.png --page billing-redesign --slot billing --revision-label "Seat meter"` |
| Pair related visuals horizontally | `pinboard upload ./wide.png --page review --group billing` (+ second image with `--group billing`) |
| Batch upload full board | `pinboard batch --manifest ./board.json --json` (or `--manifest -` from stdin) |
| Add sticky note | `pinboard note add --page billing-redesign --title "Review Brief" --body "Check spacing."` |
| Read open comments (scoped) | `pinboard comments list --status open --json` (or `--page <slug>` / `--url <url>` / `--all`) |
| Reply (+ attach / resolve) | `pinboard comments reply <id> --body "Fixed in v2" [--attach ./ref.png] --author "AI (Antigravity)" --resolve` |
| Export board to Markdown / JSON | `pinboard export --page billing-redesign --format markdown` |
| Inspect repo/worktree binding | `pinboard context` |
| Link agent skills | `pinboard install-skills [--force]` |
| Server control | `pinboard status` · `pinboard start` · `pinboard stop` · `pinboard open` · `pinboard --version` |

## Canvas Shortcuts

| Action | Shortcut |
|---|---|
| Comment / Move / Pan tools | `C` · `V` · `H` (or hold `Space` + drag) |
| Zoom in / out | Pinch · `⌘+`/`Ctrl+` · `⌘-`/`Ctrl-` |
| Fit all / Reset to 100% | `Shift+1` · `Shift+0` |
| Toggle side-by-side revisions | `Shift+C` |
| Show / hide pins | `Shift+P` |
| Post comment or reply | `⌘+Enter` / `Ctrl+Enter` |
| Dismiss popover / modal | `Esc` |

---

## Storage, Security & Development

- **Storage (`~/.pinboard/`, override via `PINBOARD_HOME`):** SQLite database (`pinboard.db`), immutable media (`assets/`), and standalone runtime (`install/`), created with user-private permissions (`0700` dirs / `0600` files on POSIX).
- **Security boundary:** Pinboard is an unauthenticated local tool bound strictly to loopback (`127.0.0.1` by default; `PINBOARD_ALLOW_REMOTE=1` required otherwise) with loopback `Host` validation, same-port CORS isolation (blocking external sites and unrelated `localhost` apps on other ports; opt-in via `PINBOARD_CORS_ORIGINS`), clickjacking headers (`X-Frame-Options: SAMEORIGIN`, `frame-ancestors 'self'`), `Cross-Origin-Resource-Policy: same-origin` on media, and sandboxed SVG CSP headers. See [SECURITY.md](SECURITY.md) for details.
- **Known limitations:** Single-user local tool (no auth or multi-user sync); deleting items, pages, or comments removes them from active boards while keeping media files in `assets/` and audit text in `history_events` (run `pinboard stop && rm -rf ~/.pinboard` to wipe all local data); CI runs on macOS and Linux (Windows and Firefox are best-effort).
- **Configuration env vars:** `PINBOARD_HOME` (default `~/.pinboard`), `PINBOARD_PORT` (default `4789`), `PINBOARD_HOST` (default `127.0.0.1`), `PINBOARD_ACTOR` (default `AI`), `PINBOARD_CORS_ORIGINS` (optional comma-separated allowlist).
- **Development & tests:** `pnpm typecheck`, `pnpm build`, `pnpm test`, or `pnpm dev:web` + `pnpm start` for hot reload. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE) — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled frontend notices (React, Lucide, Feather).

*Pinboard is an independent open-source project and is not affiliated with or endorsed by Figma, Inc.*
