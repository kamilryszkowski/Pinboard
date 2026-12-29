# <img src="docs/images/icon.svg" width="32" height="32" align="absmiddle" alt="" /> Pinboard

**A local review canvas for UI developers working with AI coding agents.**

<img src="docs/images/demo.webp" width="720" alt="Pinboard loop: drop numbered pins and area highlight boxes, click Send 2 comments to wake your coding agent, watch live working status turn into Revision ready, and click Refresh to compare Before and After side-by-side" />

Built for the single developer ↔ AI agent iteration loop: compare multiple screens, viewports, and design directions on one local canvas, click to drop pins or drag to highlight regions, and let your coding agent (**Antigravity**, **Codex**, **Claude Code**, or any CLI agent) fix the code and push `v2` side-by-side. 100% local with no account or script tags — it works on **anything your agent can capture** (web apps, mobile simulators, desktop apps, emails, mockups, GIFs, or native `MP4`/`WebM` UI recordings).

## Quick Start

Paste this into your AI coding agent inside any UI project (requires Node.js `>= 24` and `pnpm`):

```text
Install Pinboard from https://github.com/kamilryszkowski/Pinboard if it isn't
installed yet. Then capture screenshots of a few UI screens I recently worked
on, upload them to Pinboard, and open the board locally so I can pin comments.
```

---

## How It Works

1. **Ask your agent to upload screenshots**

   > *"Start the app, take mobile screenshots of the before and after billing screen, and upload them to Pinboard."*

   Your agent captures visuals with whatever fits your stack (a headless browser, iOS/Android simulator, desktop capture, or mockups) and runs `pinboard upload` or `pinboard batch`. Pinboard auto-starts at `http://localhost:4789` and returns a direct link to the board.

2. **Review visually and drop pins or highlight boxes**

   The canvas loads visible images as you pan. With FFmpeg and its libwebp encoder on the server, large PNG and JPEG screenshots use smaller WebP previews until you zoom in. Previews are cached in `~/.pinboard/previews/` and can be deleted while the server is stopped. Without the encoder, Pinboard serves originals.

   Zoom and pan across screens and viewports, click to drop a numbered pin — or **click and drag** to highlight a region — and attach reference screenshots via paste, drop, or file picker.

3. **Let your agent fix and push the next revision**

   In **Claude Code** and **Antigravity**, your agent watches the board in the background by default (`pinboard comments watch`, opt-out). When you finish pinning comments, click the floating **Send N comments** pill at the bottom of the canvas — or use **Copy fix prompt** in the Comments panel (or prompt your agent directly in **Codex** / manual mode):

   > *"Check my Pinboard comments and fix them."*

   Clicking **Send** freezes the current batch of open comments into a revision round ID, wakes your background watcher automatically, and turns the pill into a live **working…** indicator. If you leave additional comments while the agent is working, click **Send N more** to queue them into the ongoing iteration — Pinboard surfaces queued follow-up rounds right in the CLI so the agent can fold them into the next revision. The agent reads exact pin/box coordinates plus an **auto-cropped close-up PNG** of each comment, edits the code, stacks `v2` onto the same card (`--slot`) with the git commit SHA recorded, and resolves the threads. When `v2` is ready, the pill turns into **Revision ready · Refresh** (alongside the non-blocking top banner) and opens Before/Latest side-by-side on click.

![Pinboard infinite canvas in light mode showing consolidated Before and Latest mobile screens side-by-side with numbered workflow callouts: 1 Agent uploads Before/After, 2 Drop pinned comments on screens, 3 AI reads pins and resolves](docs/images/hero-canvas.png)

---

## Key Features

- **Multi-screen canvas & revision history:** Compare multiple directions, desktop + mobile viewports, and light/dark states together. Stack `v1 → v2 → v3` onto the same card (`--slot`) with auto-recorded git commit SHAs, anchored pins per revision, and side-by-side compare (`Shift+C`).
- **Pins, highlight boxes & auto-cropped close-ups:** Click to drop a pin or drag to draw a highlight rectangle (on videos, new pins automatically start with the `[M:SS]` playback timestamp). Every image comment generates a local cropped PNG (`cropFilePath`) alongside exact `(x%, y%)` and pixel bounds so agents see fine detail even on tall full-page screenshots.
- **Multi-repo & git worktree safe:** One local hub (`http://localhost:4789`) organized by **Repo → Pages**. Git worktrees group under their canonical repo (`--git-common-dir`) and bind invisibly to their own page so parallel agent threads never mix comments.
- **Built for solo UI developers:** Frozen **revision rounds** with `pinboard comments watch` (auto-wakes Claude Code & Antigravity without window-switching), one-click **Copy fix prompt**, custom canvas right-click menu (**Tidy layout**, download, upload revision), pending draft pins, image attachments, drag-and-drop uploads (`PNG`, `JPEG`, `GIF`, `WebP`, `AVIF`, `SVG`, `MP4`, `WebM` — prefer native `MP4`/`WebM` over animated WebP for hardware-accelerated 60fps playback with viewport-aware auto-pause and scrubbing), and offline **HTML snapshot export**.
- **Light & dark mode:** Follows your OS color scheme by default, with a `System` / `Light` / `Dark` toggle in the sidebar header.
- **Zero runtime dependencies:** Uses Node 24+'s built-in `node:sqlite` (WAL mode) and pure-JS PNG cropping — no native compilation or external database required.

![Pinboard in dark mode showing the consolidated Before and Latest screens unobstructed on the left with resolved pin #1's thread popover beside them, showing Alex's comment, the AI's reply, and image attachment support](docs/images/comment-thread.png)

![Pinboard in dark mode reviewing its own 2-level sidebar component in src/web/components/Sidebar.tsx](docs/images/real-board.png)

---

## How Pinboard Compares

| Tool | Best for | Tradeoff vs. Pinboard |
|---|---|---|
| **Claude Artifacts** | Quickly previewing standalone HTML/React snippets inside Claude | Tied to Claude and isolated HTML components; Pinboard works on screenshots of your real app and lets you switch or mix any coding agents on the same board |
| **Live-DOM overlays** ([Agentation](https://github.com/benjitaylor/agentation), [Redline](https://redlinejs.com), Cursor Design Mode) | Clicking a single live web element with CSS selectors / component paths | One live page at a time; "Before" vanishes on hot-reload; web-only |
| **Hosted client tools + MCP** ([Pinthread](https://pinthread.dev), [Layerdock](https://layerdock.io), [Pincushion](https://pincushion.io), [Pastel](https://usepastel.com), [Huddlekit](https://huddlekit.com)) | External clients or teams commenting on staging URLs | Cloud-hosted accounts/workspaces; built around live-site links |
| **[Figma + MCP](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/)** | Cloud vector design systems and team multiplayer | Heavyweight; requires cloud accounts, paid seats, and MCP rate limits |
| **Pinboard** | Solo UI developers reviewing multi-screen AI iterations locally | Single-player & capture-based (no live DOM selectors or cloud multiplayer); works across any agent (or combination of agents) on **anything your agent can capture** (screenshots & `MP4`/`WebM` recordings) with persistent Before/After history |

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
pinboard status --json
```

The installer leaves running servers alone. Batch preview and publish require `batch-v1` in
`health.capabilities`, even when the CLI and server versions match. If it is missing, wait
until shared sessions are idle. For a standalone daemon, run `pinboard stop && pinboard start`
after installation. If a service manager owns the server, restart it through that manager.
Installers that manage a service should finish replacing all runtime files before starting
it, then verify `batch-v1` with `pinboard status --json` or `GET /api/health`.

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
| Read open comments (scoped) | `pinboard comments list --status open --json` (or `--page <slug>` / `--url <url>` / `--round <id>` / `--all`) |
| Watch for submitted round | `pinboard comments watch --page billing-redesign --timeout 30m --json` |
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

- **Storage (`~/.pinboard/`, override via `PINBOARD_HOME`):** SQLite DB (`pinboard.db`), immutable media (`assets/`), cached pin close-ups (`crops/`), and standalone runtime (`install/`), with user-private POSIX permissions (`0700`/`0600`).
- **Security & authorship:** Unauthenticated loopback-only server (`127.0.0.1` by default; `PINBOARD_ALLOW_REMOTE=1` required otherwise) with `Host` validation, same-port CORS isolation, and sandboxed SVG/snapshot CSP headers. Actor headers (`X-Pinboard-Actor` / `X-Pinboard-Actor-Type`) provide **attribution, not cryptographic authentication**: the web UI identifies itself explicitly as human, while unidentified API writes are treated as non-human (`Unidentified API client`) and subject to the AI evidence/verification resolve gate. See [SECURITY.md](SECURITY.md).
- **Known limitations:** Single-user local tool; deleting a page archives it by default (keeping visuals, comments, and history, restorable in UI/CLI; permanent deletion is a separate action on archived pages), while files in `assets/` / `crops/` and audit logs in `history_events` remain on disk (`pinboard stop && rm -rf ~/.pinboard` wipes all local data); CI covers macOS and Linux (Windows and Firefox are best-effort).
- **Env vars:** `PINBOARD_HOME`, `PINBOARD_PORT` (`4789`), `PINBOARD_HOST` (`127.0.0.1`), `PINBOARD_PUBLIC_URL`, `PINBOARD_ACTOR` (`AI`), `PINBOARD_CORS_ORIGINS`.
- **Development:** `pnpm verify` (`typecheck`, `lint`, `build`, `test`), or `pnpm start` + `pnpm dev:web` for hot reload. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE) — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled frontend notices (React, Lucide, Feather).

*Pinboard is an independent open-source project and is not affiliated with or endorsed by Figma, Inc.*
