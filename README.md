# Pinboard

**A local, Figma-like infinite canvas for reviewing UI screenshots and leaving pinned comments that your AI coding agents read and fix directly.**

Built for local workflows with Antigravity, Codex, Claude Code, and any CLI-capable agent — zero cloud accounts, zero copy-pasting prompts, and zero rate limits.

![Pinboard infinite canvas showing mobile Before and After screens with two resolved pins on Before and one open follow-up comment on After](docs/images/hero-canvas.png)

## How It Works

1. **Ask your AI to post screenshots**
   > *"Post before/after screenshots of the billing redesign to Pinboard."*
   
   The AI runs `pinboard upload` or `pinboard batch`, which auto-starts the single local server (`http://localhost:4789`), organizes the visuals into sections, and hands you a link to the canvas.

2. **Visually review and leave pinned comments**
   Open the link, zoom and pan freely, compare Before/After or `v1`/`v2`, and click anywhere on a screen to drop numbered pins (or drag and drop your own images straight onto the canvas).

3. **Tell your AI to fix based on your comments**
   > *"Check my Pinboard comments and fix them."*
   
   The AI reads your open comments directly via CLI — with exact `(x%, y%)` and pixel coordinates plus source file paths — updates the code, uploads `v2` onto the same card, replies to each thread, and marks addressed pins resolved. Your browser tab updates live.

![Zoomed-in view showing resolved pin #1 on the Before screen with Alex's feedback, AI's reply summarizing the fix, and the updated After screen beside it](docs/images/comment-thread.png)

## Why Pinboard?

- **No rate limits or cloud friction:** Unlike [Figma's MCP server](https://developers.figma.com/docs/figma-mcp-server/rate-limits-access/), which enforces plan- and seat-based tool-call limits and requires cloud sync, Pinboard runs 100% locally with instant uploads and unlimited reads.
- **One local hub, safe across repos & worktrees:** Every repo and canvas lives at `http://localhost:4789` in a 2-level sidebar (**Repo → Pages**, sorted by last updated). Git worktrees group under their canonical repo (`--git-common-dir`) and bind privately to their active branch/page so parallel AI threads don't cross-contaminate comments.
- **Built for iteration:** Supports side-by-side Before/After pairs, `v1` → `v2` revision stacking on the same card (`--slot`), drag-and-drop uploads (`PNG`, `JPEG`, `GIF`, `WebP`, `AVIF`, `SVG`), and live SSE updates.
- **Simple & self-contained:** Zero runtime server dependencies — uses Node 26+'s built-in `node:sqlite` (WAL mode) with an append-only history log.

## Quick Start

Requires **Node.js `>= 26.0.0`** (LTS) and **pnpm**.

```bash
git clone https://github.com/kamilryszkowski/pinboard.git
cd pinboard
pnpm install
pnpm build
pnpm install:global
```

`pnpm install:global` links the `pinboard` CLI (`~/.local/bin/pinboard`) and adds the `pinboard` skill to Antigravity (`~/.agents/skills`), Codex (`~/.codex/skills`), and Claude Code (`~/.claude/skills` if present). **It only adds the `pinboard` entry and never overwrites or deletes pre-existing files** (pass `--force` explicitly to replace an existing path).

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

`C` Comment · `V` Move · `H` / `Space`+drag Pan · Pinch / `⌘+` / `⌘-` Zoom · `Shift+1` Fit all · `Shift+0` 100% · `Shift+P` Toggle pins · `⌘+Enter` Post comment/reply

## Storage, Security & Development

- **Storage (`~/.pinboard/`, override via `PINBOARD_HOME`):** SQLite DB (`pinboard.db`) + immutable media (`assets/`), created with user-private permissions (`0700` dirs / `0600` files).
- **Security boundary:** Pinboard is an unauthenticated local tool bound strictly to loopback (`127.0.0.1` by default; `PINBOARD_ALLOW_REMOTE=1` required otherwise) with loopback `Host`/`Origin` validation and sandboxed SVG CSP headers.
- **Deletion retention:** Deleting items, pages, or comments removes them from active boards while keeping media files in `assets/` and audit text in `history_events`. Run `pinboard stop && rm -rf ~/.pinboard` to wipe all local data.
- **Dev & tests:** `pnpm typecheck`, `pnpm build`, `pnpm test` (`pnpm dev:web` + `pnpm start` for hot reload).

## License

[MIT](LICENSE) — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled frontend notices (React, Lucide, Feather).

*Pinboard is an independent open-source project and is not affiliated with or endorsed by Figma, Inc.*
