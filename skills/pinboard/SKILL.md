---
name: pinboard
description: Use Pinboard — the local Figma-like infinite canvas for visual reviews and pinned comment threads between humans and local AI agents (Antigravity, Codex, Claude Code). Use whenever uploading screenshots, UI mockups, before/after comparisons, MP4/WebM recordings, GIFs, or visual assets for human review, or when the user says they left comments on Pinboard and asks you to read, reply to, or act on them.
---

# Pinboard Visual Review Skill

Pinboard is a single shared local visual review hub (`http://localhost:4789`, SQLite + assets persisted in `~/.pinboard/`) serving all repositories, worktrees, and review canvases in one browser tab. The `pinboard` CLI **auto-starts the single local server** on demand — never start separate servers on custom ports.

**Never ask the user to copy/paste comments from Pinboard.** Always read comments directly with the `pinboard comments list` CLI command.

## Multi-Repo & Multi-Worktree Isolation

Multiple AI threads often run in parallel across different repos and git worktrees. Pinboard keeps them cleanly isolated:

1. **Canonical Repo Grouping**: Every git worktree of a repo (e.g. `acme-dashboard`, `acme-dashboard-billing`, `~/.codex/worktrees/...`) resolves via `git rev-parse --git-common-dir` to the **same** Project (`acme-dashboard`) in the sidebar.
2. **One Page per Task / Branch**:
   - The sidebar is 2 levels: **Repo (Project)** → **Pages** (sorted by last updated).
   - Give each feature, PR, or worktree its own page (e.g. `--page pr-206-redesign`). If you omit `--page` on a feature branch, Pinboard defaults to the branch name.
3. **Automatic Per-Worktree Binding**:
   - Uploading to a page binds that specific git worktree (`<git-dir>/pinboard.json`, invisible to `git status`) to that page.
   - Subsequent `pinboard comments list` calls from that worktree automatically read **only that worktree's bound page** — never another worktree's canvas.
4. **Never Step on Another Thread's Canvas**:
   - If you already created/uploaded a page in this conversation, always pass `--page <slug>` explicitly.
   - If the user pastes a Pinboard URL, pass `--url <url>`.
   - If `pinboard comments list --status open --json` returns `"ambiguous": true` (multiple pages in the repo have open comments and this checkout isn't bound to one), inspect the listed `pages[]` and scope to **only** the page matching your current task/branch — or ask the user which page they mean. Never act on comments from another task's canvas.

## Visual Organization Rules

- **Stack Vertically by Default, Pair Related Visuals Horizontally:**
  - Stack distinct screens, steps, or sections **vertically** (top to bottom) so tall screenshots are easy to scan without awkward wrapping.
  - Whenever visuals are directly related (e.g. Before/After, two views of the same screen, light/dark variants, empty/loaded states), put them **side-by-side horizontally** on the same row using `--group <key>` (or `"group": "<key>"` in `batch`, or `--before` / `beforeFile`+`afterFile`).
- **Sections**: Group related visuals on the canvas into titled sections (`--section "Billing Flow"`, `--section "Settings"`, `--section "Before vs After"`).
- **Review Brief**: Add a short sticky note (`pinboard note add` or `notes` in `batch`) summarizing what changed and any specific feedback questions.
- **Metadata**: Include human-readable `--title`, repo-relative `--source-path`, and `--badge` (`BEFORE`, `AFTER`, `DESKTOP`, `MOBILE`, `EMPTY`, `ERROR`, `VIDEO`, `GIF`).
- **Motion & UI Recordings (`.mp4` / `.webm`)**: Prefer native **`.mp4`** or **`.webm`** recordings over animated `.webp` or `.gif` for UI animations and flows — Pinboard validates MP4/WebM headers natively, streams byte ranges (`206 Partial Content`), renders GPU-decoded `<video>` players with viewport-aware auto-play/pause and scrubbing for smooth 60fps multi-video boards, and supports pins, area highlight boxes, revisions (`--slot`), and side-by-side compare (`Shift+C`). Starting a pinned comment on a video automatically prefills `[M:SS] ` with the video timestamp when the user clicked (and still provides exact `(x%, y%)` and pixel coordinates, while `cropFilePath` is `null`).
- **Before / After & Revisions (`--slot`)**: **ALWAYS** pass a stable `--slot` key (e.g. `team-access-desktop`) on every visual upload. Initial before/after redesigns (`--before old.png new.png` or `beforeFile` + `afterFile` in `batch`) create **one card** with `v1` (Before) and `v2` (After/Latest). When fixing feedback in later rounds, **always re-upload using that exact same `--slot`** (and `--revision-label "Fixed padding"`) so `v2`/`v3` stacks onto the existing card rather than creating a duplicate card below the old screenshot — Pinboard notifies the user with a non-blocking **Refresh** banner whose click opens side-by-side compare and frames both Before and After in view, while initial opens show Latest and a global **Side by side** toggle (`Shift+C`) flips compare on/off.
- **Author Attribution**: Always pass `--author "AI (Antigravity)"`, `--author "AI (Codex)"`, or `--author "AI (Claude Code)"`.

---

## Workflow 1: Publish Visuals for Human Review

### Single Screenshot or Before/After Pair
```bash
# Single visual (auto-detects canonical repo and binds this worktree to the page; stacks vertically by default)
pinboard upload ./screenshots/team-access.png \
  --page pr-201-team-access \
  --page-title "PR #201 — Team Access" \
  --section "Admin Panel" \
  --title "Team Access — Default State" \
  --badge DESKTOP \
  --source-path app/src/TeamAccess.tsx \
  --slot team-access-desktop \
  --author "AI (Antigravity)"

# Pair related visuals side-by-side horizontally using the same --group key
pinboard upload ./screenshots/team-access-narrow.png \
  --page pr-201-team-access \
  --section "Admin Panel" \
  --title "Team Access — Narrow" \
  --badge NARROW \
  --group team-access \
  --slot team-access-narrow \
  --author "AI (Antigravity)"

# Side-by-side Before / After comparison
pinboard upload ./after/hero.png \
  --before ./before/hero.png \
  --page pr-206-website \
  --page-title "PR #206 — Website Assets" \
  --section "Landing Page" \
  --title "Hero Demo" \
  --source-path website/static/images/hero.png \
  --slot website-hero \
  --author "AI (Antigravity)"
```

### Multi-Visual Organized Board (Preferred for 3+ Visuals)
Always include stable `slotKey` values on every note and item so re-running the manifest updates/deduplicates existing cards in place instead of creating duplicate cards. Put all visuals in the top-level `"items"` array (using `"section": "..."` to assign them — never nest `items` inside `sections[]`). Distinct screens stack vertically; items sharing a `"group"` (or `beforeFile`+`afterFile`) sit side-by-side horizontally on the same row, sized by the row's tallest card. For multi-journey boards, pass `"columns": [["Path A", ...], ["Path B", ...], ["Shared Checkout"]]` (or `"column": 0` on sections) to arrange ordered sections in parallel columns, and use `"refSlotKey": "<target-slot>"` (or `"refSection": "<section>"`) on converging paths instead of uploading duplicate copies of a shared screen. Preview any batch safely before publishing with `pinboard batch --manifest <file> --dry-run --json` (reports `new`, `revised`, `unchanged`, and `omitted` slots and flags open feedback on omitted items; partial batches leave omitted slots untouched by default — pass `"archiveSlots": [{ "slotKey": "...", "reason": "..." }]` to retire steps while preserving their revision history and comments). When `"autoLayout": false`, custom section dimensions are preserved for revisions that fit; pass `"fitSections": true` or `--fit-sections` to expand only sections that overflow. Invalid or empty manifests abort before modifying Pinboard:
```bash
pinboard batch --manifest - --json <<'EOF'
{
  "page": "pr-206-admin-panel",
  "pageTitle": "PR #206 — Admin Panel",
  "author": "AI (Antigravity)",
  "notes": [
    {
      "slotKey": "review-brief",
      "title": "Review Brief — PR #206",
      "body": "Updated spacing, controls, and responsive states.\n\nDrop pins anywhere that feels cramped or unclear."
    }
  ],
  "sections": [
    { "title": "Admin Screens", "color": "#2563EB" }
  ],
  "items": [
    {
      "beforeFile": "./tmp/before/training-sources.png",
      "afterFile": "./tmp/after/training-sources.png",
      "section": "Admin Screens",
      "title": "Training Sources",
      "sourcePath": "app/src/TrainingSources.tsx",
      "slotKey": "training-sources"
    },
    {
      "file": "./tmp/after/team-access-wide.png",
      "section": "Admin Screens",
      "title": "Team Access — Wide",
      "badge": "WIDE",
      "group": "team-access",
      "sourcePath": "app/src/TeamAccess.tsx",
      "slotKey": "team-access-wide"
    },
    {
      "file": "./tmp/after/team-access-narrow.png",
      "section": "Admin Screens",
      "title": "Team Access — Narrow",
      "badge": "NARROW",
      "group": "team-access",
      "sourcePath": "app/src/TeamAccess.tsx",
      "slotKey": "team-access-narrow"
    }
  ]
}
EOF
```

Always return the exact deep-link URL printed by `pinboard` (`http://localhost:4789/p/<project>/<page>`) as a clickable link plus a 1-line summary.

### Default Live Review Loop (`pinboard comments watch`)
In harnesses that wake you when a background shell command finishes (**Claude Code** and **Antigravity**), **start a watcher in the background by default** right after uploading visuals — and resume it after uploading each new revision — unless the user explicitly asks not to watch (opt-out):

```bash
pinboard comments watch --page <page-slug> --timeout 30m --author "AI (Claude Code)" --json
```

- While `watch` is connected and the page has open comments, Pinboard displays a floating **Send N comments** pill at the bottom of the canvas (next to the navigator).
- When the user clicks **Send**, Pinboard freezes the current batch of open comments into a unique revision round ID (`rnd_...`), wakes **at most one** listening watcher with the frozen payload (including coordinates and `cropFilePath` close-ups), and switches the pill to a live **working…** indicator.
- If the user adds more comments while you are working and clicks **Send N more**, Pinboard queues them as the next round (`status: "submitted"`) and surfaces `pendingRounds` in the output of `pinboard upload`, `pinboard comments reply`, and `pinboard comments resolve`. Always check for `pendingRounds` (or run `pinboard comments watch --page <slug> --json` again) so follow-up comments are folded smoothly into the ongoing revision before stopping.
- When you upload the next revision (`--slot`), the pill morphs into **Revision ready · Refresh** (alongside the top banner). Resolving all comments in the round auto-completes it.
- Check `"status"` in the JSON output of `watch`: `"round"` (exit `0`) delivers the frozen round; `"timeout"` (exit `124`) means no round was submitted before `--timeout` (not an error). If `claimedRounds` is present, earlier claimed rounds on this page have not finished yet — they may still belong to another active agent session, or to a session terminated abruptly (e.g. `SIGKILL` or a lost HTTP response). Inspect them with `pinboard comments list --round <roundId> --json`, and only release a specific round with `pinboard rounds cancel <roundId>` after confirming it was abandoned (note: clicking `×` on the canvas pill cancels **all** active rounds on the page).
- For safe retries on an already-claimed round without re-waiting, run `pinboard comments list --round <roundId> --json`.
- If your harness does not wake on background command exit (e.g. **Codex**) or the user opted out of watching, skip background `watch` — the user can click **Copy fix prompt** or tell you when ready.

---

## Workflow 2: Read Feedback Directly, Apply Fixes & Reply

When the user says they left comments on Pinboard:

1. **Fetch open comments for your canvas directly via CLI**:
   ```bash
   # Uses this worktree's bound page automatically (or warns if ambiguous across multiple pages)
   pinboard comments list --status open --json

   # Explicitly scope to the page you own in this thread
   pinboard comments list --page <page-slug> --status open --json

   # Or read directly from a Pinboard URL pasted by the user
   pinboard comments list --url http://localhost:4789/p/<project>/<page> --status open --json
   ```
   Each comment includes `id`, `number`, `itemTitle`, `itemSlotKey`, `itemSectionId`, `itemSectionTitle`, `itemPairGroup`, `itemBadge`, `itemSourcePath`, `itemArchived`, `revisionId`, `pinnedRevisionId`, `pinnedRevisionVersion`, `pinnedRevisionMimeType`, `currentRevisionId`, `currentRevisionVersion`, `isOnCurrentRevision`, `(x%, y%)`, `(pixelX, pixelY)` (plus `width`/`height` & `pixelWidth`/`pixelHeight` when the user dragged a highlight area box), `cropFilePath`, `cropBounds` & `cropUnavailableReason` (auto-cropped local PNG for PNG and JPEG screenshots on both Linux and macOS, with computed bounds and a reason if decoding fails), `body`, `attachments[]` (each with local `filePath` for reference images attached by the user), `author`, `status`, `resolvedCommitSha`, and `replies[]` (which may also include `commitSha` and `attachments[]`).
2. **Understand every pin precisely**:
   - Inspect `cropFilePath` when present — on tall full-page screenshots, the auto-cropped PNG gives you an immediate close-up of the exact pinned element or highlighted box without downscaling.
   - Check `(x%, y%)`, `(pixelX, pixelY)`, and any `(width%, height%)` area box against the full screenshot if broader layout context is needed.
   - If a comment or reply includes `attachments[]`, read those attached image files via `filePath` so you don't miss visual references or mockups the user attached.
   - If a comment is ambiguous, reply asking a clarifying question and leave it **open**.
3. **Implement fixes & upload v2 revisions**:
   Uploads automatically record the current git `HEAD` short commit SHA on the revision (override with `--commit <sha>` if needed).
   ```bash
   pinboard upload ./after/team-access-v2.png \
     --page <page-slug> \
     --slot team-access-desktop \
     --revision-label "Tightened header spacing & aligned badge" \
     --author "AI (Antigravity)"
   ```
4. **Reply to each thread & resolve addressed ones**:
   Replies and resolutions also auto-record the current git `HEAD` commit SHA (`--commit <sha>` to override).
   ```bash
   pinboard comments reply <commentId> \
     --body "Updated in v2: tightened header gap from 16px to 8px." \
     --author "AI (Antigravity)" \
     --resolve
   ```
5. **Resume watching & share the updated link**: the user's open browser tab receives a non-blocking **Revision ready · Refresh** prompt via SSE so any in-progress comments aren't disturbed. In harnesses that support background-command wakeup (Claude Code, Antigravity), start `pinboard comments watch --page <page-slug> --timeout 30m --author "AI (...)" --json` in the background again by default (unless the user opted out) so follow-up rounds wake you automatically.

---

## Quick Command Reference

| Action | Command |
|---|---|
| Inspect repo/worktree/commit binding | `pinboard context --json` |
| Check/start single local server | `pinboard status` / `pinboard start` |
| List projects & pages | `pinboard project list --json` / `pinboard page list --json` |
| Tidy / re-layout a page | `pinboard page auto-layout --page <slug>` |
| Upload visual(s) | `pinboard upload <file...> --page <slug> [--section <s>] [--group <g>] [--slot <k>] [--commit <sha>]` |
| Before/After pair | `pinboard upload <after> --before <before> --page <slug> --title <t> --slot <k>` |
| Batch upload / preview board | `pinboard batch [preview] --manifest <file.json \| -> [--dry-run] [--fit-sections] [--json]` |
| Archive / restore retired slot | `pinboard item archive\|unarchive --slot <k> --page <slug> [--reason "..."]` |
| Add sticky note | `pinboard note add --page <slug> --title <t> --body <text>` |
| Read open comments (worktree/page/url) | `pinboard comments list [--page <slug> \| --url <url> \| --round <id>] --status open --json` |
| Watch for submitted revision round | `pinboard comments watch [--page <slug> \| --url <url>] [--timeout 30m] --author "AI (...)" --json` |
| List / submit / cancel / complete rounds | `pinboard rounds list\|submit --page <slug>` / `pinboard rounds cancel\|complete <roundId>` |
| Add pin or area comment | `pinboard comments add --page <slug> [--item <id>] --x <n> --y <n> [--width <n> --height <n>] --body "..."` |
| Reply (+ attach / resolve) | `pinboard comments reply <id> --body "..." [--attach <img...>] [--commit <sha>] --author "AI (...)" [--resolve]` |
| Resolve / Reopen | `pinboard comments resolve <id> [--commit <sha>]` / `pinboard comments reopen <id>` |
| Edit / Delete comment | `pinboard comments edit <id> --body "..."` / `pinboard comments delete <id>` |
| View CRUD history | `pinboard history --page <slug> --limit 50 --json` |
| Export board to Markdown / JSON | `pinboard export --page <slug> --format markdown` |
| Re-link agent skills | `pinboard install-skills [--force]` |
| Open in browser / check version | `pinboard open [--page <slug>]` / `pinboard --version` |
