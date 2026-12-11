# Pinboard

**A local-first, Figma-like infinite canvas for visual reviews and pinned comment threads between humans and local AI coding agents.**

Pinboard gives AI coding agents (Antigravity, Codex, Claude Code, and any CLI-capable agent) a structured place to publish screenshots, before/after redesign comparisons, animated GIFs, and review briefs — and gives you a fast infinite canvas to zoom, pan, drop numbered pins on exact pixels, and have the agent read your comments, apply fixes, upload `v2` revisions, and reply directly in the thread.

![Pinboard infinite canvas showing mobile Before/After comparison, v2 revision switcher, indented 2-level sidebar, and open comment pins](docs/images/hero-canvas.png)

---

## Why Pinboard?

Iterating on UI with local AI agents usually turns into a messy loop of pasting screenshots into chat, trying to describe *"move that button 8px left"*, and losing track of which screenshot belongs to which branch or iteration. And while Figma's MCP server exists for AI workflows, it enforces [plan- and seat-based tool-call rate limits](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/) and requires cloud sync and accounts just to review local screenshots.

Pinboard replaces that loop with one persistent, zero-rate-limit local visual workbench at `http://localhost:4789`:

- **Infinite Canvas & Drop-to-Upload** — Smooth GPU-composited pan & trackpad pinch/wheel zoom, `Space`+drag hand pan, interactive minimap, `Shift+1` fit-to-view, Figma-style titled sections, and drag-and-drop upload (drop PNG, JPEG, GIF, WebP, AVIF, or SVG files directly onto the canvas to upload, auto-size, and place them right where you drop them).
- **Pinned Threaded Comments (Zero Copy/Paste)** — Click anywhere on an image to drop a numbered, draggable, counter-scaled pin. Coordinates are saved in both normalized `%` and exact natural pixels (`816×155px`). Your AI reads open comments directly via the CLI — no copy-pasting prompts.
- **Before/After Pairs & Revision Stacks (`v1` → `v2`)** — Upload side-by-side comparisons (`--before`) or re-upload to the same `--slot` key so updated screenshots stack as `v2`, `v3`, etc. right on the same artboard while preserving comment pins.
- **Live Real-Time Updates (SSE)** — Keep one browser tab open. As an AI uploads `v2` screenshots, replies to a thread, or resolves comments, the canvas updates live.
- **Single Local Hub, Multi-Worktree Safe** — One server (`http://localhost:4789`) serves every repo and canvas in a clean 2-level sidebar (**Repo → Pages**, sorted by last updated). Git worktrees automatically group under their canonical repo and bind privately to their own active page so parallel AI threads never step on each other.
- **Zero Runtime Dependencies & Persisted History** — Runs on Node's built-in `node:sqlite` (WAL mode) with an append-only audit log of every upload, revision, pin, reply, edit, resolve, and delete.

---

## Visual Tour

### Pinned Threads with Exact Pixel Context
Click any pin (or comment in the right panel) to smoothly focus that spot on the canvas. Each thread carries both percentage and natural pixel coordinates (`304×301px`), plus the source file path so your AI knows the exact UI element and component you're pointing at.

![Zoomed-in mobile UI canvas showing pin #1 with an open threaded popover containing human feedback and an AI reply](docs/images/comment-thread.png)

### Persisted Audit History
Every upload, revision (`v1` → `v2`), pin creation, move, edit, reply, resolve, and delete is stored in SQLite (`~/.pinboard/pinboard.db`) and browsable chronologically in the **History** tab or via `pinboard history`.

![Right panel switched to the History tab displaying chronological human and AI CRUD events](docs/images/history-panel.png)

---

## How It Works

```mermaid
flowchart LR
  subgraph Agents["Local AI Agents (Antigravity · Codex · Claude Code)"]
    A1["Worktree A (branch: billing-redesign)"]
    A2["Worktree B (branch: mobile-nav)"]
  end

  CLI["pinboard CLI<br/>auto-starts server · detects canonical repo<br/>binds page per git worktree"]
  SRV["Single Local Server<br/>http://localhost:4789<br/>HTTP API + Live SSE"]
  DB[("~/.pinboard/<br/>pinboard.db (SQLite WAL)<br/>assets/ (PNG/JPG/GIF/WebP/SVG)")]
  UI["Infinite Canvas UI<br/>(Browser Tab)"]

  A1 --> CLI
  A2 --> CLI
  CLI <-->|"REST JSON"| SRV
  SRV <--> DB
  SRV <-->|"REST + SSE Live Sync"| UI
```

1. **You ask your AI** to share screenshots or a before/after visual review on Pinboard.
2. **The AI runs `pinboard upload` or `pinboard batch`**. The CLI automatically starts the single background server (`http://localhost:4789`) if it isn't running, detects your git repo, organizes visuals into sections, and returns a clickable deep link (e.g. `http://localhost:4789/p/acme-dashboard/billing-redesign`).
3. **You review on the infinite canvas** — zoom in, pan around, compare Before/After or `v1`/`v2`, and click anywhere in Comment mode (`C`) to drop numbered pins.
4. **You tell the AI** *"check my Pinboard comments"*. The AI runs `pinboard comments list --status open --json`, gets every pin's text, `(x%, y%)`, exact pixel coordinates, and source path, implements the fixes, pushes `v2` onto the same `--slot` keys, and replies/resolves threads via `pinboard comments reply`.
5. **Your browser updates live** via SSE — flip between `v1` and `v2` on the card to verify the fix.

---

## Quick Start

### Requirements
- **Node.js `>= 26.0.0`** (LTS — uses built-in `node:sqlite`; no native compilation required)
- **pnpm** (`npm i -g pnpm`)

### Install & Link Globally

```bash
git clone https://github.com/kamilryszkowski/pinboard.git
cd pinboard
pnpm install
pnpm build
pnpm install:global
```

`pnpm install:global` **only adds** the `pinboard` entry and **never overwrites or deletes pre-existing skill files, directories, or binaries** (pass `--force` explicitly if you want to replace an existing path):
- **Global CLI:** `~/.local/bin/pinboard` (make sure `~/.local/bin` is on your `PATH`)
- **AI Skill (`skills/pinboard/SKILL.md`):**
  - Antigravity / standard agents: `~/.agents/skills/pinboard`
  - Codex: `~/.codex/skills/pinboard`
  - Claude Code (if `~/.claude` exists): `~/.claude/skills/pinboard`

Verify everything is ready:

```bash
pinboard status
```

---

## Using Pinboard with AI Coding Agents

Once `SKILL.md` is linked, you don't need to memorize CLI flags — just mention **Pinboard** in your prompt:

- **Publishing visuals for review:**
  > *"Take before/after screenshots of the billing redesign and upload them to Pinboard for my review."*
  
  The agent groups them into sections, adds a Review Brief sticky note, and hands you a link like `http://localhost:4789/p/acme-dashboard/billing-redesign`.

- **Acting on your pinned feedback:**
  > *"I left comments on Pinboard — check them, apply the fixes, upload v2, and reply to the threads."*
  
  The agent reads open comments directly with `pinboard comments list --status open --json`, fixes the code, uploads `v2` onto the same `--slot`, and replies/resolves each thread.

See [skills/pinboard/SKILL.md](skills/pinboard/SKILL.md) for the full agent playbook.

---

## Multi-Repo & Multi-Worktree Workflow

Pinboard is designed for running multiple AI threads in parallel across repositories and git worktrees without ever launching multiple servers or mixing up comments:

- **One URL for everything:** Every repo and canvas lives at `http://localhost:4789`. Switch between repos and pages in the left sidebar.
- **Canonical repo grouping & disambiguation:** `pinboard` resolves git worktrees via `git rev-parse --git-common-dir`, so `/code/acme-dashboard`, `/code/acme-dashboard-billing`, and `~/.codex/worktrees/.../acme-dashboard` all group under the same `acme-dashboard` project — while two unrelated repos sharing a folder name (e.g. `/client-a/dashboard` and `/client-b/dashboard`) automatically get distinct projects.
- **Per-worktree, branch-checked active page binding:** Uploading from a worktree writes `{ project, page, repoPath, branch }` into that worktree's private git directory (`$(git rev-parse --git-dir)/pinboard.json`, invisible to `git status`). Subsequent `pinboard comments list` calls from that worktree automatically scope **only** to its bound canvas — and if you switch branches in the same checkout, the old branch's binding is ignored automatically.
- **No cross-repo leakage & ambiguity guard:** Read commands (`comments list`, `history`, `export`) are strictly read-only and never create empty pages on typos. A fresh checkout with no board never receives open comments from another unrelated repo, and if multiple pages in the current repo have open comments without a binding, Pinboard returns `ambiguous: true` so you can pass `--page <slug>` or `--url <pinboard-url>`.

Check what Pinboard sees in any directory:

```bash
pinboard context
```

---

## CLI Reference

Every command auto-starts the local server if needed and supports `--json` for structured agent output.

### Upload Visuals, Before/After Pairs & Revisions

```bash
# Single screenshot (auto-detects canonical repo and binds current worktree)
pinboard upload ./screenshots/billing.png \
  --page billing-redesign \
  --page-title "Billing Redesign" \
  --section "Desktop" \
  --title "Billing & Subscription Panel" \
  --badge DESKTOP \
  --source-path src/pages/BillingSettings.tsx \
  --slot billing-panel \
  --auto-layout \
  --author "AI (Antigravity)"

# Side-by-side Before / After comparison pair
pinboard upload ./after/billing.png \
  --before ./before/billing.png \
  --page billing-redesign \
  --section "Before vs After" \
  --title "Billing & Subscription Panel" \
  --source-path src/pages/BillingSettings.tsx \
  --slot billing-panel \
  --author "AI (Antigravity)"

# Upload v2 onto an existing card (preserves title and existing comment pins)
pinboard upload ./after/billing-v2.png \
  --page billing-redesign \
  --slot billing-panel--after \
  --revision-label "Dark CTA + softer border" \
  --author "AI (Antigravity)"

# Add a sticky note review brief
pinboard note add \
  --page billing-redesign \
  --title "Review Brief — PR #142" \
  --body "Drop pins on any spacing or copy issues." \
  --slot brief
```

### Batch Publish a Full Board

Publish sections, notes, before/after pairs, and individual screenshots in one idempotent command (from a file or stdin via `--manifest -`):

```bash
pinboard batch --manifest - --json <<'EOF'
{
  "page": "billing-redesign",
  "pageTitle": "Billing Redesign",
  "author": "AI (Antigravity)",
  "autoLayout": true,
  "notes": [
    {
      "slotKey": "brief",
      "title": "Review Brief — PR #142",
      "body": "Updated plan card hierarchy and invoice rows."
    }
  ],
  "sections": [
    { "title": "Billing Settings — Before vs After", "color": "#2563EB" }
  ],
  "items": [
    {
      "beforeFile": "./before/billing.png",
      "afterFile": "./after/billing.png",
      "section": "Billing Settings — Before vs After",
      "title": "Billing & Subscription Panel",
      "sourcePath": "src/pages/BillingSettings.tsx",
      "slotKey": "billing-panel"
    }
  ]
}
EOF
```

### Read, Reply & Manage Comments

```bash
# Read open comments for this worktree's bound page
pinboard comments list --status open --json

# Read open comments for a specific page or pasted Pinboard URL
pinboard comments list --page billing-redesign --status open --json
pinboard comments list --url http://localhost:4789/p/acme-dashboard/billing-redesign --json

# Read open comments across every repo/page
pinboard comments list --all --status open --json

# Reply to a thread (add --resolve to close it in the same command)
pinboard comments reply cmt_abc123 \
  --body "Updated in v2: switched CTA to #0F172A." \
  --author "AI (Antigravity)" \
  --resolve

# Resolve, reopen, edit, or delete
pinboard comments resolve cmt_abc123
pinboard comments reopen cmt_abc123
pinboard comments edit cmt_abc123 --body "Updated note"
pinboard comments delete cmt_abc123
```

### History, Server & Utilities

```bash
pinboard history --page billing-redesign --limit 50
pinboard project list
pinboard page list
pinboard open --page billing-redesign
pinboard status | start | stop
```

---

## Canvas Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `C` | Comment pin mode (default — click any visual to drop a pin) |
| `V` | Move / select mode (drag cards & sections on canvas) |
| `H` or hold `Space` | Pan mode (drag anywhere to pan) |
| Trackpad pinch / `⌘+` / `⌘-` | Zoom around cursor |
| Two-finger scroll | Pan freely in X and Y |
| `Shift+1` | Fit entire board to view |
| `Shift+0` | Reset zoom to 100% |
| `Shift+P` | Hide / show comment pins |
| `⌘+Enter` | Submit comment or reply |
| `Esc` | Close active popover, modal, or lightbox |

---

## Storage, Security & Data Retention

All state persists locally in `~/.pinboard/` by default with private user-only permissions (`0700` directories, `0600` database, logs, and media files):

```text
~/.pinboard/
├── pinboard.db       # SQLite database (WAL mode): projects, pages, sections, items, revisions, comments, replies, history
├── assets/           # Immutable uploaded PNG, JPEG, WebP, GIF, AVIF, and SVG files
├── server.json       # Active daemon PID, port, and URL
└── server.log        # Background server log
```

- **Localhost-only security boundary:** Pinboard is an unauthenticated local tool. By default it binds strictly to loopback (`127.0.0.1`), validates loopback `Host` and `Origin` headers (blocking cross-origin API calls from external websites), and serves SVGs with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and `X-Content-Type-Options: nosniff`. Binding to a non-loopback `PINBOARD_HOST` is refused unless `PINBOARD_ALLOW_REMOTE=1` is explicitly set.
- **Data retention on delete:** Deleting a page, visual, or comment removes it from the active board, while uploaded files remain in `~/.pinboard/assets/` and the append-only audit trail (including deleted comment text) remains in `history_events` inside `~/.pinboard/pinboard.db`. To permanently erase all local Pinboard data, stop the server (`pinboard stop`) and remove `~/.pinboard/`.

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PINBOARD_HOME` | `~/.pinboard` | Directory for SQLite DB and uploaded media |
| `PINBOARD_PORT` | `4789` | Port for the single local Pinboard server |
| `PINBOARD_HOST` | `127.0.0.1` | Loopback bind host (`PINBOARD_ALLOW_REMOTE=1` required for non-loopback) |
| `PINBOARD_ACTOR` | `AI` | Default actor name for CLI commands (e.g. `AI (Codex)`) |

---

## Development

```bash
pnpm install
pnpm typecheck     # Type-check server, CLI, and React frontend
pnpm build         # Build dist/web/ (Vite) + dist/server.js & dist/cli.js (esbuild)
pnpm test          # Run end-to-end SQLite, HTTP API, CLI, and multi-worktree tests
```

For hot-reloading UI development against the local server:

```bash
pnpm start         # Terminal 1: API + SSE server on :4789
pnpm dev:web       # Terminal 2: Vite dev server on :5179 (proxies /api & /media to :4789)
```

---

## License

[MIT](LICENSE) — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for frontend dependency licenses (React, Lucide, Feather).

*Pinboard is an independent open-source project and is not affiliated with or endorsed by Figma, Inc.*
