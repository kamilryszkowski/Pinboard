import fs from "node:fs";
import path from "node:path";
import type { CanvasItem, CommentThread, ItemRevision, PageDetail } from "../shared/types.js";
import { isVideoMimeType } from "../shared/utils.js";

const MAX_SNAPSHOT_VIDEO_BYTES = 20 * 1024 * 1024; // 20 MB cap for base64-embedded video snapshots

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isWithinDir(parentDir: string, targetPath: string): boolean {
  const parent = path.resolve(parentDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(parent, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

type AssetDataUriResult =
  | { status: "ok"; uri: string }
  | { status: "too-large"; byteSize: number }
  | { status: "missing" };

function readAssetDataUriResult(
  assetsDir: string,
  assetFilename: string,
  mimeType: string,
  maxBytes?: number
): AssetDataUriResult {
  if (!assetFilename || assetFilename.includes("/") || assetFilename.includes("\\")) {
    return { status: "missing" };
  }
  const fullPath = path.resolve(assetsDir, assetFilename);
  if (!isWithinDir(assetsDir, fullPath) || !fs.existsSync(fullPath)) {
    return { status: "missing" };
  }
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return { status: "missing" };
    if (maxBytes !== undefined && stat.size > maxBytes) {
      return { status: "too-large", byteSize: stat.size };
    }
    const buf = fs.readFileSync(fullPath);
    const safeMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType)
      ? mimeType
      : "application/octet-stream";
    return { status: "ok", uri: `data:${safeMime};base64,${buf.toString("base64")}` };
  } catch {
    return { status: "missing" };
  }
}

function readAssetDataUri(assetsDir: string, assetFilename: string, mimeType: string): string | null {
  const res = readAssetDataUriResult(assetsDir, assetFilename, mimeType);
  return res.status === "ok" ? res.uri : null;
}

function renderPinsHtml(comments: CommentThread[]): string {
  return comments
    .map((c) => {
      const isResolved = c.status === "resolved";
      const roleCls = isResolved ? "resolved" : c.authorType === "ai" ? "ai" : "";
      const cls = ["pin", roleCls].filter(Boolean).join(" ");
      const title = escapeHtml(`#${c.number} (${c.author}): ${c.body || "Attachment"}`);
      const boxHtml =
        c.width != null && c.height != null && c.width > 0 && c.height > 0
          ? `<span class="pin-box ${roleCls}" style="left:${Number(c.x).toFixed(2)}%;top:${Number(c.y).toFixed(2)}%;width:${Number(c.width).toFixed(2)}%;height:${Number(c.height).toFixed(2)}%;" title="${title}"></span>`
          : "";
      return `${boxHtml}<span class="${cls}" style="left:${Number(c.x).toFixed(2)}%;top:${Number(c.y).toFixed(2)}%;" title="${title}">${c.number}</span>`;
    })
    .join("");
}

function renderCommentsHtml(comments: CommentThread[], assetsDir: string): string {
  if (comments.length === 0) return "";
  return `<div class="threads">${comments
    .map((c) => {
      const statusCls = c.status === "resolved" ? "resolved" : "open";
      const attachmentsHtml = (c.attachments || [])
        .map((att) => {
          const uri = readAssetDataUri(assetsDir, att.assetFilename, att.mimeType);
          return uri
            ? `<img class="att-img" src="${uri}" alt="${escapeHtml(att.originalName)}" />`
            : "";
        })
        .join("");
      const repliesHtml = c.replies
        .map((r) => {
          const repAtts = (r.attachments || [])
            .map((att) => {
              const uri = readAssetDataUri(assetsDir, att.assetFilename, att.mimeType);
              return uri
                ? `<img class="att-img" src="${uri}" alt="${escapeHtml(att.originalName)}" />`
                : "";
            })
            .join("");
          return `<div class="reply">
            <div class="meta"><strong>${escapeHtml(r.author)}</strong>${r.authorType === "ai" ? '<span class="chip ai">AI</span>' : ""}${r.commitSha ? `<code class="commit">${escapeHtml(r.commitSha.slice(0, 7))}</code>` : ""}</div>
            ${r.body ? `<div class="body">${escapeHtml(r.body)}</div>` : ""}
            ${repAtts ? `<div class="atts">${repAtts}</div>` : ""}
          </div>`;
        })
        .join("");

      return `<div class="thread ${statusCls}">
        <div class="thread-head">
          <span class="num ${statusCls}">${c.number}</span>
          <strong>${escapeHtml(c.author)}</strong>
          ${c.authorType === "ai" ? '<span class="chip ai">AI</span>' : ""}
          <span class="chip ${statusCls}">${c.status}</span>
          ${c.resolvedCommitSha ? `<code class="commit">${escapeHtml(c.resolvedCommitSha.slice(0, 7))}</code>` : ""}
        </div>
        ${c.body ? `<div class="body">${escapeHtml(c.body)}</div>` : ""}
        ${attachmentsHtml ? `<div class="atts">${attachmentsHtml}</div>` : ""}
        ${repliesHtml}
      </div>`;
    })
    .join("")}</div>`;
}

function renderRevisionPane(
  rev: ItemRevision,
  label: string,
  badgeClass: "before" | "after",
  paneComments: CommentThread[],
  assetsDir: string
): string {
  const isVideo = isVideoMimeType(rev.mimeType);
  const asset = readAssetDataUriResult(
    assetsDir,
    rev.assetFilename,
    rev.mimeType,
    isVideo ? MAX_SNAPSHOT_VIDEO_BYTES : undefined
  );
  const sub = rev.label ? `v${rev.version} · ${rev.label}` : `v${rev.version}`;
  let mediaEl = `<div class="missing">Asset missing</div>`;
  if (asset.status === "too-large") {
    const mb = (asset.byteSize / (1024 * 1024)).toFixed(1);
    mediaEl = `<div class="missing">Video omitted from offline snapshot (${mb} MB &gt; 20 MB limit · ${rev.naturalWidth}×${rev.naturalHeight})</div>`;
  } else if (asset.status === "ok") {
    mediaEl = isVideo
      ? `<video src="${asset.uri}" controls muted loop playsinline preload="metadata"></video>`
      : `<img src="${asset.uri}" alt="${escapeHtml(sub)}" />`;
  }
  return `<div class="pane">
    <div class="pane-head">
      <span class="badge ${badgeClass}">${escapeHtml(label)}</span>
      <span class="rev-meta">${escapeHtml(sub)}</span>
      ${rev.commitSha ? `<code class="commit">${escapeHtml(rev.commitSha.slice(0, 7))}</code>` : ""}
      <span class="dims">${rev.naturalWidth}×${rev.naturalHeight}</span>
    </div>
    <div class="img-wrap">
      ${mediaEl}
      ${renderPinsHtml(paneComments)}
    </div>
  </div>`;
}

function renderItemCard(
  item: CanvasItem,
  allComments: CommentThread[],
  assetsDir: string
): string {
  if (item.kind === "note") {
    return `<article id="item-${escapeHtml(item.id)}" class="note-card">
      <h3>${escapeHtml(item.title)}</h3>
      <div class="note-body">${escapeHtml(item.noteBody || "")}</div>
    </article>`;
  }

  if (item.kind === "reference") {
    const targetHref = item.refItemId
      ? `#item-${escapeHtml(item.refItemId)}`
      : item.refSectionId
        ? `#section-${escapeHtml(item.refSectionId)}`
        : "#";
    const targetLabel = item.refSlotKey || item.refSectionTitle || "Shared destination";
    return `<article id="item-${escapeHtml(item.id)}" class="ref-card">
      <div class="card-head">
        <span class="badge info">${escapeHtml(item.badge || "SHARED REFERENCE")}</span>
        <h3>${escapeHtml(item.title)}</h3>
      </div>
      ${item.caption ? `<p class="caption">${escapeHtml(item.caption)}</p>` : ""}
      <a class="ref-link" href="${targetHref}">Jump to ${escapeHtml(targetLabel)} &rarr;</a>
    </article>`;
  }

  const itemComments = allComments.filter((c) => c.itemId === item.id);
  const latest = item.revisions[item.revisions.length - 1];
  const prev = item.revisions.length > 1 ? item.revisions[item.revisions.length - 2] : undefined;

  let mediaHtml = "";
  if (prev && latest) {
    const prevComments = itemComments.filter((c) => !c.revisionId || c.revisionId !== latest.id);
    const latestComments = itemComments.filter((c) => c.revisionId === latest.id);
    mediaHtml = `<div class="compare-grid">
      ${renderRevisionPane(prev, "BEFORE", "before", prevComments, assetsDir)}
      ${renderRevisionPane(latest, "LATEST", "after", latestComments, assetsDir)}
    </div>`;
  } else if (latest) {
    mediaHtml = `<div class="single-pane">
      ${renderRevisionPane(latest, "LATEST", "after", itemComments, assetsDir)}
    </div>`;
  }

  return `<article id="item-${escapeHtml(item.id)}" class="visual-card">
    <div class="card-head">
      ${item.badge ? `<span class="badge info">${escapeHtml(item.badge)}</span>` : ""}
      ${item.archivedAt ? `<span class="badge before">ARCHIVED</span>` : ""}
      <h3>${escapeHtml(item.title)}</h3>
      ${item.sourcePath ? `<code class="src-path">${escapeHtml(item.sourcePath)}</code>` : ""}
    </div>
    ${item.caption ? `<p class="caption">${escapeHtml(item.caption)}</p>` : ""}
    ${mediaHtml}
    ${renderCommentsHtml(itemComments, assetsDir)}
  </article>`;
}

/**
 * Generates a 100% self-contained, offline-readable HTML snapshot of a Pinboard page
 * with embedded base64 visuals, overlaid comment pins, sticky notes, and full threads.
 */
export function buildPageSnapshotHtml(detail: PageDetail, assetsDir: string): string {
  const openCount = detail.comments.filter((c) => c.status === "open").length;
  const resolvedCount = detail.comments.filter((c) => c.status === "resolved").length;
  const exportedAt = new Date().toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });

  const rootItems = detail.items.filter((it) => !it.sectionId);
  const freeComments = detail.comments.filter((c) => !c.itemId);

  const referencedSectionIds = new Set(
    detail.items
      .filter((it) => it.kind === "reference" && it.refSectionId)
      .map((it) => it.refSectionId as string)
  );

  const sectionsHtml = detail.sections
    .map((sec) => {
      const secItems = detail.items.filter((it) => it.sectionId === sec.id);
      if (secItems.length === 0 && !referencedSectionIds.has(sec.id)) return "";
      const cardsHtml =
        secItems.length > 0
          ? `<div class="cards">${secItems.map((it) => renderItemCard(it, detail.comments, assetsDir)).join("")}</div>`
          : `<div class="missing">Empty section</div>`;
      return `<section id="section-${escapeHtml(sec.id)}" class="board-section">
        <div class="sec-head">
          <span class="sec-pill">${escapeHtml(sec.title)}</span>
          ${sec.description ? `<span class="sec-desc">${escapeHtml(sec.description)}</span>` : ""}
        </div>
        ${cardsHtml}
      </section>`;
    })
    .join("");

  const archivedItems = detail.archivedItems || [];
  const archivedHtml =
    archivedItems.length > 0
      ? `<section class="board-section">
          <div class="sec-head"><span class="sec-pill">Archived Items (${archivedItems.length})</span></div>
          <div class="cards">${archivedItems.map((it) => renderItemCard(it, detail.comments, assetsDir)).join("")}</div>
        </section>`
      : "";

  const rootHtml =
    rootItems.length > 0
      ? `<section class="board-section"><div class="cards">${rootItems
          .map((it) => renderItemCard(it, detail.comments, assetsDir))
          .join("")}</div></section>`
      : "";

  const freeHtml =
    freeComments.length > 0
      ? `<section class="board-section">
          <div class="sec-head"><span class="sec-pill">General Canvas Comments</span></div>
          ${renderCommentsHtml(freeComments, assetsDir)}
        </section>`
      : "";

  const pageTitle = `${detail.project.name} · ${detail.page.title} — Pinboard Snapshot`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>${escapeHtml(pageTitle)}</title>
<style>
  :root {
    --bg: #eef1f6; --surface: #ffffff; --subtle: #f8fafc; --ink: #0f172a; --muted: #64748b;
    --border: #e2e8f0; --accent: #2563eb; --pin: #e5482e; --pin-ai: #2563eb; --pin-res: #94a3b8;
    --before-bg: #fef2f2; --before-fg: #b91c1c; --after-bg: #ecfdf5; --after-fg: #047857;
    --info-bg: #eff6ff; --info-fg: #1d4ed8; --note-bg: #fef9c3; --note-border: #fde047;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b111e; --surface: #131c2e; --subtle: #0f172a; --ink: #f1f5f9; --muted: #94a3b8;
      --border: #243044; --accent: #60a5fa; --pin: #f05d43; --pin-ai: #60a5fa; --pin-res: #64748b;
      --before-bg: rgba(239,68,68,.16); --before-fg: #fca5a5; --after-bg: rgba(16,185,129,.16); --after-fg: #6ee7b7;
      --info-bg: rgba(96,165,250,.16); --info-fg: #93c5fd; --note-bg: #3b3314; --note-border: #66571f;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
  .shell { max-width: 1180px; margin: 0 auto; padding: 28px 20px 64px; }
  .header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 12px; padding-bottom: 18px; border-bottom: 1px solid var(--border); margin-bottom: 24px; }
  .header h1 { margin: 0; font-size: 22px; letter-spacing: -0.02em; }
  .header .proj { color: var(--muted); font-weight: 500; }
  .header .stats { font-size: 12.5px; color: var(--muted); }
  .board-section { margin-bottom: 28px; }
  .sec-head { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
  .sec-pill { font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px; background: var(--accent); color: #fff; }
  .sec-desc { font-size: 13px; color: var(--muted); }
  .cards { display: flex; flex-direction: column; gap: 22px; }
  .visual-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 18px; }
  .card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .card-head h3 { margin: 0; font-size: 15px; }
  .src-path { margin-left: auto; font-size: 11.5px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .caption { margin: 0 0 12px; font-size: 13px; color: var(--muted); }
  .badge { font-size: 10px; font-weight: 800; letter-spacing: 0.04em; padding: 2px 7px; border-radius: 5px; text-transform: uppercase; }
  .badge.before { background: var(--before-bg); color: var(--before-fg); }
  .badge.after { background: var(--after-bg); color: var(--after-fg); }
  .badge.info { background: var(--info-bg); color: var(--info-fg); }
  .compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: start; }
  @media (max-width: 780px) { .compare-grid { grid-template-columns: 1fr; } }
  .pane-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 12px; color: var(--muted); }
  .dims { margin-left: auto; font-size: 11px; }
  .img-wrap { position: relative; display: inline-block; max-width: 100%; border-radius: 10px; overflow: hidden; border: 1px solid var(--border); background: var(--subtle); }
  .img-wrap img, .img-wrap video { display: block; max-width: 100%; height: auto; }
  .pin { position: absolute; transform: translate(0, -100%); width: 24px; height: 24px; border-radius: 50% 50% 50% 4px; background: var(--pin); color: #fff; font-size: 11px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; border: 2px solid #fff; box-shadow: 0 3px 10px rgba(0,0,0,.35); }
  .pin.ai { background: var(--pin-ai); }
  .pin.resolved { background: var(--pin-res); }
  .pin-box { position: absolute; border: 2px solid var(--pin); background: rgba(229,72,46,.14); border-radius: 4px; pointer-events: none; }
  .pin-box.ai { border-color: var(--pin-ai); background: rgba(37,99,235,.14); }
  .pin-box.resolved { border-color: var(--pin-res); background: rgba(148,163,184,.12); opacity: 0.72; }
  .commit { font-size: 10.5px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 1px 5px; border-radius: 4px; background: var(--border); color: var(--muted); }
  .note-card { background: var(--note-bg); border: 1px solid var(--note-border); border-radius: 12px; padding: 14px 16px; }
  .note-card h3 { margin: 0 0 6px; font-size: 14px; }
  .note-body { font-size: 13px; white-space: pre-wrap; }
  .ref-card { background: var(--surface); border: 1.5px dashed var(--accent); border-radius: 12px; padding: 14px 16px; }
  .ref-link { display: inline-block; margin-top: 6px; color: var(--accent); font-size: 13px; font-weight: 600; text-decoration: none; }
  .ref-link:hover { text-decoration: underline; }
  .threads { margin-top: 14px; display: flex; flex-direction: column; gap: 10px; }
  .thread { background: var(--subtle); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
  .thread.resolved { opacity: 0.78; }
  .thread-head { display: flex; align-items: center; gap: 7px; font-size: 12.5px; margin-bottom: 5px; }
  .num { width: 20px; height: 20px; border-radius: 50%; background: var(--pin); color: #fff; font-size: 11px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; }
  .num.resolved { background: var(--pin-res); }
  .chip { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; text-transform: uppercase; background: var(--border); color: var(--muted); }
  .chip.open { background: var(--before-bg); color: var(--before-fg); }
  .chip.resolved { background: var(--after-bg); color: var(--after-fg); }
  .chip.ai { background: var(--info-bg); color: var(--info-fg); }
  .body { font-size: 13px; white-space: pre-wrap; }
  .reply { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border); padding-left: 10px; }
  .reply .meta { display: flex; align-items: center; gap: 6px; font-size: 12px; margin-bottom: 3px; }
  .atts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  .att-img { max-height: 160px; max-width: 260px; border-radius: 8px; border: 1px solid var(--border); }
  .missing { padding: 32px; color: var(--muted); font-size: 12px; }
  .footer { margin-top: 32px; padding-top: 14px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); text-align: center; }
</style>
</head>
<body>
  <div class="shell">
    <header class="header">
      <h1><span class="proj">${escapeHtml(detail.project.name)} /</span> ${escapeHtml(detail.page.title)}</h1>
      <div class="stats">${openCount} open · ${resolvedCount} resolved · Exported ${escapeHtml(exportedAt)}</div>
    </header>
    ${rootHtml}
    ${sectionsHtml}
    ${archivedHtml}
    ${freeHtml}
    <footer class="footer">Exported from Pinboard (local offline snapshot)</footer>
  </div>
</body>
</html>`;
}
