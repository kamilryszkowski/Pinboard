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
- **Send without a watcher**: Users can click **Send N comments** even when no watcher is connected — the round queues (`status: "submitted"`). Pending rounds surface in `pinboard comments list` and can be claimed with `pinboard rounds claim --page <slug> --author "AI (...)" --json`. `pinboard comments watch` also claims an already-queued round immediately.
- **Codex (foreground watch)**: Because **Codex** is not woken by background command exits, run `pinboard comments watch --page <slug> --timeout 30m --author "AI (Codex)" --json` as a **foreground blocking session** when waiting for feedback (or run `pinboard rounds claim --page <slug> --json` to pick up an already-queued round).

---

## Workflow 2: Read Feedback, Record Outcomes, Verify & Resolve

AI agents **cannot** resolve comments directly with arbitrary reply text. The server enforces an evidence + verification gate on every resolve path:

1. **Read every comment, reply, attachment, and linked thread**:
   ```bash
   pinboard comments list --page <page-slug> --status open --json
   # Or inspect a claimed round:
   pinboard comments list --round <roundId> --json
   ```
   - Inspect every comment's `body`, `replies[]`, `attachments[]` (`filePath`), `appliesEverywhere` flag, and any `raisedBefore` linked thread.
   - Inspect `cropFilePath` (marked close-up PNG with pin reticle or area box outline) and generate numbered overview sheets when helpful with `pinboard rounds sheet [roundId] --page <slug>`.
2. **Implement fixes & upload new revisions (`--slot`)**:
   Uploads auto-record `HEAD` commit SHA (`--commit <sha>` to override). A revision must be created **after** the comment and differ in content hash from the pinned revision to count as visual evidence.
   ```bash
   pinboard upload ./after/team-access-v2.png \
     --page <page-slug> \
     --slot team-access-desktop \
     --revision-label "Tightened header spacing & aligned badge" \
     --author "AI (Antigravity)"
   ```
3. **Record an honest outcome for every comment** (`done`, `partial`, `disagree`, or `question`):
   - `partial`, `disagree`, and `question` always leave the comment **open** for the human (if all remaining open comments in a claimed round need the human, the round transitions to `handed_back`).
   - `done` requires either post-comment visual evidence (`evidenceRevisionId` or `evidenceSlot`, optional `evidenceBox`) or an explicit `noVisualReason`.
   - Comments marked `appliesEverywhere: true` require `slotsChecked` covering every active image/video slot on the page (optional per-slot `note`).
   ```bash
   pinboard comments outcomes --page <page-slug> --manifest - --author "AI (Antigravity)" --json <<'EOF'
   [
     {
       "comment": 1,
       "outcome": "done",
       "explanation": "Tightened header gap from 16px to 8px in v2.",
       "evidenceSlot": "team-access-desktop"
     },
     {
       "comment": 2,
       "outcome": "question",
       "explanation": "Should this badge wrap on narrow viewports or truncate with ellipsis?"
     }
   ]
   EOF
   ```
4. **Verify by inspecting before/after crops, then resolve**:
   - Inspect the before (`beforeCropFilePath`) and after (`afterCropFilePath`) crops against **every part** of the user's request.
   - **Use an independent agent for verification whenever available** (a different verifier `--author` records `independently checked` instead of `self-checked`).
   - Record pass/fail verifications with a non-empty observation and the inspected `evidenceRevisionId`. An independent AI pass automatically resolves and accepts the comment. Use `--resolve=false` to record verification only. With `--resolve`, passing self-checks resolve but still await human acceptance. Failed checks leave open comments open.
   ```bash
   pinboard comments verify --page <page-slug> --manifest - --resolve --author "AI (Verifier)" --json <<'EOF'
   [
     {
       "comment": 1,
       "verdict": "pass",
       "observation": "After crop on v2 shows 8px header gap and aligned badge with no overlap.",
       "evidenceRevisionId": "rev_..."
     }
   ]
   EOF
   ```
   - `pinboard comments reply <id> --body "..." --resolve` and `pinboard comments resolve <id>` obey the same server gate (atomic: if resolve is refused with `409`, the reply is not posted either).
   - Outcomes and verifications go **stale** if a human later replies, edits or deletes a reply, edits or moves/resizes the comment pin/area, or reopens the comment, or if the evidence slot receives a newer revision.
   - **Human-only boundaries**: Non-human actors cannot call the manual acceptance endpoints, cannot edit or delete human-authored comments or replies (or threads with human replies), cannot clear `appliesEverywhere`, and cannot delete items/pages/projects containing human feedback (use `pinboard item archive` or `pinboard page archive` instead). Evidence revisions must belong to an active (non-archived) item and differ from the pre-comment revision on that slot.
5. **Run `pinboard rounds check` and paste its result**:
   ```bash
   pinboard rounds check [roundId] --page <page-slug>
   ```
   - Exits `0` only when every comment is resolved; exits non-zero if any comment is unanswered, partial, disagree, question, unverified, stale, or failed.
   - **Always paste the `rounds check` markdown report into your final response. Never claim "all addressed" when `rounds check` exits non-zero.**
6. **Resume watching & share the public URL**: In harnesses that wake on background command exit (Claude Code, Antigravity), restart `pinboard comments watch --page <slug> --timeout 30m --author "AI (...)" --json` in the background (opt-out).

---

## Quick Command Reference

| Action | Command |
|---|---|
| Inspect repo/worktree/commit binding | `pinboard context --json` |
| Configure public share URL | `pinboard config set public-url https://host:8443` / `pinboard config get` |
| Check/start single local server | `pinboard status` / `pinboard start` |
| List projects & pages | `pinboard project list --json` / `pinboard page list [--archived \| --include-archived] --json` |
| Archive / restore / permanently delete page | `pinboard page archive <slug>` / `pinboard page restore <id>` / `pinboard page delete <id> --permanent` |
| Tidy / re-layout a page | `pinboard page auto-layout --page <slug>` |
| Upload visual(s) | `pinboard upload <file...> --page <slug> [--section <s>] [--group <g>] [--slot <k>] [--commit <sha>]` |
| Before/After pair | `pinboard upload <after> --before <before> --page <slug> --title <t> --slot <k>` |
| Batch upload / preview board | `pinboard batch [preview] --manifest <file.json \| -> [--dry-run] [--fit-sections] [--json]` |
| Archive / restore retired slot | `pinboard item archive\|unarchive --slot <k> --page <slug> [--reason "..."]` |
| Add sticky note | `pinboard note add --page <slug> --title <t> --body <text>` |
| Read open comments (worktree/page/url) | `pinboard comments list [--page <slug> \| --url <url> \| --round <id>] --status open --json` |
| Watch / claim revision rounds | `pinboard comments watch --page <slug> --timeout 30m --author "AI (...)" --json` / `pinboard rounds claim --page <slug>` |
| Record bulk outcomes / verifications | `pinboard comments outcomes --manifest - [--dry-run]` / `pinboard comments verify --manifest - [--resolve] [--dry-run]` |
| Check round or page completion | `pinboard rounds check [roundId] [--page <slug>] [--json]` |
| Generate numbered overview PNG sheets | `pinboard rounds sheet [roundId] [--page <slug>] [--out-dir <dir>] [--json]` |
| Link repeat feedback ("Raised before") | `pinboard comments link <id> --raised-before <earlierId>` (or `--unlink`) |
| Add pin or area comment | `pinboard comments add --page <slug> [--item <id>] --x <n> --y <n> [--applies-everywhere] [--raised-before <id>] --body "..."` |
| Reply (+ attach / atomic resolve) | `pinboard comments reply <id> --body "..." [--attach <img...>] [--commit <sha>] --author "AI (...)" [--resolve]` |
| Resolve / Reopen | `pinboard comments resolve <id> [--commit <sha>]` / `pinboard comments reopen <id>` |
| Edit / Delete comment | `pinboard comments edit <id> --body "..."` / `pinboard comments delete <id>` |
| View CRUD history | `pinboard history --page <slug> --limit 50 --json` |
| Export board to Markdown / JSON | `pinboard export --page <slug> --format markdown` |
| Re-link agent skills | `pinboard install-skills [--force]` |
| Open in browser / check version | `pinboard open [--page <slug>]` / `pinboard --version` |
