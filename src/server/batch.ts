import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ActorType,
  CanvasItem,
  Page,
  Project,
  Section,
  SectionOverflowReport,
} from "../shared/types.js";
import { computeDisplaySize, slugify } from "../shared/utils.js";
import type { PinboardConfig } from "./config.js";
import type { PinboardDB } from "./db.js";
import { HttpError } from "./http.js";
import { parseImageMetadata } from "./image-meta.js";
import {
  autoLayoutPage,
  checkSectionOverflow,
  computeNextPlacement,
  findCollisionFreePlacement,
  fitSectionBounds,
  pushOverlappingSections,
  shiftOverlappingRowsDown,
} from "./layout.js";

export interface BatchMediaSource {
  localFilePath?: string;
  dataBase64?: string;
  filename: string;
}

export interface ServerBatchSectionInput {
  title: string;
  description?: string | null;
  color?: string;
  column?: number;
  columnOrder?: number;
}

export interface ServerBatchNoteInput {
  slotKey?: string;
  title: string;
  body: string;
  section?: string | null;
  color?: string | null;
}

export interface ServerBatchItemInput {
  slotKey?: string;
  title?: string;
  caption?: string | null;
  sourcePath?: string | null;
  badge?: string | null;
  group?: string | null;
  section?: string | null;
  file?: BatchMediaSource;
  beforeFile?: BatchMediaSource;
  afterFile?: BatchMediaSource;
  refSlotKey?: string | null;
  refSection?: string | null;
  revisionLabel?: string;
  commitSha?: string | null;
  beforeCommitSha?: string | null;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface ServerBatchTarget {
  projectId?: string;
  projectSlug?: string;
  projectName?: string;
  repoPath?: string | null;
  pageId?: string;
  pageSlug?: string;
  pageTitle?: string;
  pageDescription?: string | null;
  parentPath?: string | null;
  pageDisplaySlug?: string | null;
}

export interface ServerBatchRequest {
  dryRun: boolean;
  target: ServerBatchTarget;
  manifest: {
    columns?: string[][];
    sections?: ServerBatchSectionInput[];
    notes?: ServerBatchNoteInput[];
    items?: ServerBatchItemInput[];
    archiveSlots?: Array<{ slotKey: string; reason?: string }>;
    archiveOmitted?: boolean;
    autoLayout?: boolean;
    fitSections?: boolean;
    commitSha?: string | null;
  };
  actor: string;
  actorType: ActorType;
}

interface LoadedMedia {
  buf: Buffer;
  filename: string;
  contentHash: string;
  width: number;
  height: number;
  mimeType: string;
  ext: string;
  assetFilename: string;
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function rootItemOverlapsAnySection(db: PinboardDB, item: CanvasItem): boolean {
  if (item.sectionId) return false;
  const chrome = item.kind === "image" ? 76 : 24;
  return db
    .listSections(item.pageId)
    .some((sec) => rectsOverlap(item.x, item.y, item.width, item.height + chrome, sec.x, sec.y, sec.width, sec.height));
}

function scheduleReferenceIndices(
  itemsList: ServerBatchItemInput[],
  initialAvailableSlots: Set<string>,
  initialEdgeMap: Map<string, string>
): number[] {
  const refIdxs: number[] = [];
  for (let i = 0; i < itemsList.length; i++) {
    const entry = itemsList[i];
    if (entry.refSlotKey || entry.refSection) refIdxs.push(i);
  }
  if (refIdxs.length === 0) return [];
  const availableSlots = new Set(initialAvailableSlots);
  const currentEdge = new Map(initialEdgeMap);
  const reachesInGraph = (startNode: string, targetNode: string): boolean => {
    const seen = new Set<string>();
    let cur: string | undefined = startNode;
    while (cur && !seen.has(cur)) {
      if (cur === targetNode) return true;
      seen.add(cur);
      cur = currentEdge.get(cur);
    }
    return false;
  };
  const ordered: number[] = [];
  const pending = [...refIdxs];
  while (pending.length > 0) {
    let pickedPos = -1;
    for (let p = 0; p < pending.length; p++) {
      const idx = pending[p];
      const entry = itemsList[idx];
      const tgt = entry.refSlotKey;
      if (tgt && !availableSlots.has(tgt)) continue;
      if (tgt && entry.slotKey && reachesInGraph(`slot:${tgt}`, `slot:${entry.slotKey}`)) continue;
      pickedPos = p;
      break;
    }
    if (pickedPos === -1) pickedPos = 0;
    const [idx] = pending.splice(pickedPos, 1);
    ordered.push(idx);
    const entry = itemsList[idx];
    if (entry.slotKey) {
      availableSlots.add(entry.slotKey);
      if (entry.refSlotKey) {
        currentEdge.set(`slot:${entry.slotKey}`, `slot:${entry.refSlotKey}`);
      } else {
        currentEdge.delete(`slot:${entry.slotKey}`);
      }
    }
  }
  return ordered;
}

function resolveExistingProject(db: PinboardDB, target: ServerBatchTarget): Project | null {
  if (target.projectId) {
    const byId = db.getProject(target.projectId);
    if (byId) return byId;
  }
  const resolvedRepo = target.repoPath ? path.resolve(target.repoPath) : null;
  if (resolvedRepo) {
    const byRepo = db.getProjectByRepoPath(resolvedRepo);
    if (byRepo) return byRepo;
    const rawSlug = target.projectSlug || target.projectName;
    if (rawSlug) {
      const byExact = db.getProject(rawSlug) || db.getProject(slugify(rawSlug));
      if (byExact && (!byExact.repoPath || path.resolve(byExact.repoPath) === resolvedRepo)) {
        return byExact;
      }
      if (byExact?.repoPath && path.resolve(byExact.repoPath) !== resolvedRepo) {
        const suffix = crypto.createHash("sha256").update(resolvedRepo).digest("hex").slice(0, 6);
        const bySuffixed = db.getProject(`${slugify(rawSlug)}-${suffix}`);
        if (bySuffixed) return bySuffixed;
      }
    }
    return null;
  }
  if (target.projectSlug) {
    return db.getProject(target.projectSlug) || db.getProject(slugify(target.projectSlug)) || null;
  }
  return null;
}

function resolveExistingPage(db: PinboardDB, projectId: string, target: ServerBatchTarget): Page | null {
  const pages = db.listPages(projectId);
  if (target.pageId) {
    const byId = pages.find((p) => p.id === target.pageId);
    if (byId) return byId;
  }
  if (target.parentPath) {
    const cleanedParent = target.parentPath.trim().replace(/^\/+|\/+$/g, "");
    const parentSlugPath = cleanedParent
      .split("/")
      .map((s) => slugify(s))
      .join("/");
    const parentPage =
      pages.find((p) => p.id === cleanedParent) || pages.find((p) => p.path === parentSlugPath);
    if (!parentPage) return null;
    const leafSlug = slugify((target.pageSlug || target.pageTitle || "").replace(/\//g, "-"));
    return pages.find((p) => p.parentId === parentPage.id && p.slug === leafSlug) ?? null;
  }
  const rawSlug = (target.pageSlug || target.pageTitle || "").trim().replace(/^\/+|\/+$/g, "");
  if (!rawSlug) return null;
  const byId = pages.find((p) => p.id === rawSlug);
  if (byId) return byId;
  const canonical = rawSlug
    .split("/")
    .map((s) => slugify(s))
    .join("/");
  return (
    pages.find((p) => p.path === canonical) ||
    pages.find((p) => p.parentId === null && p.slug === canonical) ||
    null
  );
}

function ensureTargetPage(
  db: PinboardDB,
  project: Project,
  target: ServerBatchTarget,
  actor: string,
  actorType: ActorType
): Page {
  if (target.pageId) {
    const existing = db.getPageById(target.pageId);
    if (existing && existing.projectId === project.id) {
      if (existing.archivedAt) {
        throw new HttpError(
          409,
          `Page "${existing.title}" (${existing.slug}) is archived. Restore it first or target a different page.`
        );
      }
      return existing;
    }
    throw new HttpError(404, `Page not found: ${target.pageId}`);
  }
  let parentId: string | null = null;
  if (target.parentPath) {
    const cleanedParent = target.parentPath.trim().replace(/^\/+|\/+$/g, "");
    const projectPages = db.listPages(project.id);
    const exactParentById = projectPages.find((p) => p.id === cleanedParent);
    if (exactParentById) {
      parentId = exactParentById.id;
    } else {
      const segments = cleanedParent
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean);
      let curParentId: string | null = null;
      for (const seg of segments) {
        const segPage = db.ensurePage({
          projectId: project.id,
          title: seg.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          slug: seg,
          parentId: curParentId,
          actor,
          actorType,
        });
        curParentId = segPage.id;
      }
      parentId = curParentId;
    }
  }
  const rawSlug = target.pageSlug || target.pageTitle;
  if (!rawSlug) {
    throw new HttpError(400, "Page title or slug is required");
  }
  return db.ensurePage({
    projectId: project.id,
    title: target.pageTitle || rawSlug.split("/").pop()!,
    slug: target.pageSlug || rawSlug,
    parentId,
    description: target.pageDescription ?? null,
    actor,
    actorType,
  });
}

function loadMediaSource(
  spec: BatchMediaSource,
  allowLocalFilePaths: boolean,
  cache: Map<string, LoadedMedia>
): LoadedMedia {
  const cacheKey = spec.localFilePath ? `file:${path.resolve(spec.localFilePath)}` : `b64:${spec.filename}:${spec.dataBase64?.length ?? 0}`;
  if (spec.localFilePath && cache.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }
  let buf: Buffer;
  if (spec.localFilePath) {
    if (!allowLocalFilePaths) {
      throw new HttpError(403, "Local file paths are only permitted for authenticated local CLI batch requests");
    }
    const abs = path.resolve(spec.localFilePath);
    if (!fs.existsSync(abs)) {
      throw new HttpError(400, `File not found: ${abs}`);
    }
    buf = fs.readFileSync(abs);
  } else if (typeof spec.dataBase64 === "string" && spec.dataBase64.length > 0) {
    buf = Buffer.from(spec.dataBase64, "base64");
  } else {
    throw new HttpError(400, `Missing media content for "${spec.filename}"`);
  }
  let meta: ReturnType<typeof parseImageMetadata>;
  try {
    meta = parseImageMetadata(buf, spec.filename);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : `Invalid media file: ${spec.filename}`);
  }
  const contentHash = crypto.createHash("sha256").update(buf).digest("hex");
  const safeBase = slugify(path.basename(spec.filename, path.extname(spec.filename))).slice(0, 48);
  const assetFilename = `${contentHash.slice(0, 12)}-${safeBase}${meta.ext}`;
  const loaded: LoadedMedia = {
    buf,
    filename: spec.filename,
    contentHash,
    width: meta.width,
    height: meta.height,
    mimeType: meta.mimeType,
    ext: meta.ext,
    assetFilename,
  };
  if (spec.localFilePath) cache.set(cacheKey, loaded);
  return loaded;
}

export interface ServerBatchResult {
  payload: Record<string, unknown>;
  changed: boolean;
  projectId: string;
  pageId: string;
  projectSlug: string;
  pagePath: string;
}

/**
 * Executes a Pinboard batch (either `dryRun: true` preview or `dryRun: false` publish)
 * inside a single atomic SQLite transaction (`BEGIN IMMEDIATE`).
 *
 * - On `dryRun: true`: runs the EXACT same destination resolution, section resolution,
 *   validation, archival, placement, layout, and overflow calculations, then executes
 *   `ROLLBACK` without persisting any database rows or asset files.
 * - On `dryRun: false`: commits atomically; if any step fails, rolls back SQLite and
 *   unlinks any newly written asset files so partial mutations cannot occur.
 */
export function executeServerBatch(
  db: PinboardDB,
  config: PinboardConfig,
  req: ServerBatchRequest,
  opts: { allowLocalFilePaths: boolean }
): ServerBatchResult {
  const { manifest, target, dryRun, actor, actorType } = req;
  const preserveSectionsOnWrite = manifest.autoLayout === false;
  const archiveOmitted = manifest.archiveOmitted === true;
  const fitSections = manifest.fitSections === true;
  const manifestItems = manifest.items || [];
  const manifestNotes = manifest.notes || [];
  const manifestSections = manifest.sections || [];
  const normalizedColumns = manifest.columns;
  const explicitArchiveList = manifest.archiveSlots || [];

  // Load and validate all media files before opening the write transaction
  const mediaCache = new Map<string, LoadedMedia>();
  const loadForEntry = (spec: BatchMediaSource) =>
    loadMediaSource(spec, opts.allowLocalFilePaths, mediaCache);

  for (const entry of manifestItems) {
    if (entry.refSlotKey || entry.refSection) continue;
    if (entry.beforeFile) loadForEntry(entry.beforeFile);
    if (entry.afterFile) loadForEntry(entry.afterFile);
    if (entry.file) loadForEntry(entry.file);
  }

  const writtenAssetPaths: string[] = [];
  const persistAssetIfNeeded = (loaded: LoadedMedia): void => {
    if (dryRun) return;
    const destPath = path.join(config.assetsDir, loaded.assetFilename);
    if (!fs.existsSync(destPath)) {
      fs.writeFileSync(destPath, loaded.buf, { mode: 0o600 });
      writtenAssetPaths.push(destPath);
    }
  };

  db.db.exec("BEGIN IMMEDIATE");
  try {
    // 0. Snapshot pre-existing project & page state
    const existingProject = resolveExistingProject(db, target);
    const existingPage = existingProject ? resolveExistingPage(db, existingProject.id, target) : null;

    const beforeActiveItems: CanvasItem[] = existingPage ? db.listItems(existingPage.id) : [];
    const beforeAllItems: CanvasItem[] = existingPage
      ? db.listItems(existingPage.id, { includeArchived: true })
      : [];
    const beforeBySlot = new Map<string, CanvasItem>();
    for (const it of beforeAllItems) {
      if (it.slotKey) beforeBySlot.set(it.slotKey, it);
    }
    const beforeSections: Section[] = existingPage ? db.listSections(existingPage.id) : [];
    const beforeSectionById = new Map(beforeSections.map((s) => [s.id, s]));
    const persistedSectionIds = new Set(beforeSections.map((s) => s.id));

    const openCommentsByItem = new Map<string, string[]>();
    if (existingPage) {
      const openComments = db.listComments(existingPage.id, { status: "open" });
      for (const c of openComments) {
        if (!c.itemId) continue;
        const arr = openCommentsByItem.get(c.itemId) || [];
        arr.push(c.id);
        openCommentsByItem.set(c.itemId, arr);
      }
    }

    // 1. Ensure project & page inside the transaction (rolled back automatically on dryRun or error)
    const project = db.ensureProject({
      name: target.projectName || target.projectSlug || existingProject?.name || "Workspace",
      slug: target.projectId || target.projectSlug || existingProject?.slug || undefined,
      repoPath: target.repoPath ?? existingProject?.repoPath ?? null,
    });
    const page = ensureTargetPage(db, project, target, actor, actorType);

    // 2. Collect manifest slots, explicit archives, and final active/archived sets
    const explicitArchives = new Map<string, { slotKey: string; reason?: string }>();
    for (const a of explicitArchiveList) {
      const sk = a.slotKey.trim();
      if (sk && !explicitArchives.has(sk)) {
        explicitArchives.set(sk, { slotKey: sk, reason: a.reason });
      }
    }

    const manifestSlotKeys = new Set<string>();
    for (const n of manifestNotes) {
      if (n.slotKey) manifestSlotKeys.add(n.slotKey);
    }
    for (const it of manifestItems) {
      if (it.slotKey) manifestSlotKeys.add(it.slotKey);
    }

    const finalArchivedSlotKeys = new Set<string>(explicitArchives.keys());
    if (archiveOmitted) {
      for (const it of beforeActiveItems) {
        if (it.slotKey && !manifestSlotKeys.has(it.slotKey)) {
          finalArchivedSlotKeys.add(it.slotKey);
        }
      }
    }
    const finalActiveSlotKeys = new Set<string>();
    for (const it of beforeActiveItems) {
      if (it.slotKey && !finalArchivedSlotKeys.has(it.slotKey)) {
        finalActiveSlotKeys.add(it.slotKey);
      }
    }
    for (const sk of manifestSlotKeys) {
      if (!finalArchivedSlotKeys.has(sk)) {
        finalActiveSlotKeys.add(sk);
      }
    }

    // 3. Ensure all sections up front inside the transaction so EVERY section has a real DB row!
    //    First validate canonical column uniqueness using persisted IDs + newly named sections.
    const resolveSectionForBatch = (name: string): Section | undefined => {
      const trimmed = name.trim();
      const lower = trimmed.toLowerCase();
      const sSlug = slugify(trimmed);
      const allSecs = db.listSections(page.id);
      return (
        allSecs.find((s) => persistedSectionIds.has(s.id) && s.id === trimmed) ||
        allSecs.find((s) => s.slug === sSlug) ||
        allSecs.find((s) => s.title.trim().toLowerCase() === lower) ||
        allSecs.find((s) => slugify(s.title) === sSlug)
      );
    };

    const ensureSectionForBatch = (
      title: string,
      extra?: { description?: string | null; color?: string; columnIndex?: number; columnOrder?: number }
    ): Section => {
      const existing = resolveSectionForBatch(title);
      if (existing) {
        if (extra && (extra.description !== undefined || extra.color !== undefined || extra.columnIndex !== undefined || extra.columnOrder !== undefined)) {
          return (
            db.updateSection(existing.id, {
              ...(extra.description !== undefined ? { description: extra.description } : {}),
              ...(extra.color !== undefined ? { color: extra.color } : {}),
              ...(extra.columnIndex !== undefined ? { columnIndex: extra.columnIndex } : {}),
              ...(extra.columnOrder !== undefined ? { columnOrder: extra.columnOrder } : {}),
              actor,
              actorType,
            }) || existing
          );
        }
        return existing;
      }
      return db.ensureSection({
        pageId: page.id,
        title: title.trim(),
        description: extra?.description ?? null,
        color: extra?.color,
        columnIndex: extra?.columnIndex,
        columnOrder: extra?.columnOrder,
        actor,
        actorType,
      });
    };

    // Ensure every declared/referenced section (manifest.sections + columns + notes + items)
    for (const sec of manifestSections) {
      ensureSectionForBatch(sec.title);
    }
    for (const colNames of normalizedColumns || []) {
      for (const name of colNames) ensureSectionForBatch(name);
    }
    for (const n of manifestNotes) {
      if (n.section) ensureSectionForBatch(n.section);
    }
    for (const it of manifestItems) {
      if (it.section) ensureSectionForBatch(it.section);
    }

    // Now run full preflight validation against the real transaction state
    const preflightErrors: string[] = [];

    if (normalizedColumns) {
      const seenResolvedColSections = new Map<string, string>();
      for (const colNames of normalizedColumns) {
        for (const name of colNames) {
          const resolvedSec = resolveSectionForBatch(name);
          const canonicalKey = resolvedSec ? `id:${resolvedSec.id}` : `slug:${slugify(name)}`;
          const prevName = seenResolvedColSections.get(canonicalKey);
          if (prevName) {
            preflightErrors.push(
              `Section "${name}" resolves to the same section as "${prevName}" and cannot appear more than once in "columns".`
            );
          } else {
            seenResolvedColSections.set(canonicalKey, name);
          }
        }
      }
    }

    for (const note of manifestNotes) {
      if (note.slotKey) {
        const existing = beforeBySlot.get(note.slotKey);
        if (existing && existing.kind !== "note") {
          preflightErrors.push(
            `Note slot "${note.slotKey}" already exists as kind "${existing.kind}" and cannot be replaced with a note.`
          );
        }
      }
    }

    // Build complete node-keyed reference graph (slotted + unslotted) for cycle detection
    const beforeActiveById = new Map(beforeActiveItems.map((it) => [it.id, it]));
    const nodeKeyForItem = (it: CanvasItem) => (it.slotKey ? `slot:${it.slotKey}` : `id:${it.id}`);
    const refEdgeByNode = new Map<string, string>();
    const nodeDisplayLabel = new Map<string, string>();
    for (const it of beforeActiveItems) {
      if (it.slotKey && finalArchivedSlotKeys.has(it.slotKey)) continue;
      const fromNode = nodeKeyForItem(it);
      nodeDisplayLabel.set(fromNode, it.slotKey || it.title || it.id);
      if (it.kind !== "reference") continue;
      let toNode: string | null = null;
      if (it.refSlotKey) {
        toNode = `slot:${it.refSlotKey}`;
      } else if (it.refItemId) {
        const tgt = beforeActiveById.get(it.refItemId);
        if (tgt) toNode = nodeKeyForItem(tgt);
      }
      if (toNode) refEdgeByNode.set(fromNode, toNode);
    }

    for (const entry of manifestItems) {
      const isRef = Boolean(entry.refSlotKey || entry.refSection);
      const expectedKind = isRef ? "reference" : "image";
      if (entry.slotKey) {
        const existing = beforeBySlot.get(entry.slotKey);
        if (existing && existing.kind !== expectedKind) {
          preflightErrors.push(
            `Slot "${entry.slotKey}" already exists as kind "${existing.kind}" and cannot be replaced with kind "${expectedKind}".`
          );
        }
      }
      if (entry.refSlotKey) {
        if (finalArchivedSlotKeys.has(entry.refSlotKey)) {
          preflightErrors.push(
            `Reference item "${entry.title || entry.slotKey || "reference"}" points to refSlotKey "${entry.refSlotKey}" which will be archived by this batch.`
          );
        } else if (!finalActiveSlotKeys.has(entry.refSlotKey)) {
          const existingTarget = beforeBySlot.get(entry.refSlotKey);
          if (existingTarget?.archivedAt) {
            preflightErrors.push(
              `Reference item "${entry.title || entry.slotKey || "reference"}" points to archived refSlotKey "${entry.refSlotKey}" (restore it first or include it in this batch).`
            );
          } else {
            preflightErrors.push(
              `Reference item "${entry.title || entry.slotKey || "reference"}" points to unknown refSlotKey "${entry.refSlotKey}" (not in batch or active page).`
            );
          }
        }
        if (entry.slotKey) {
          const fromNode = `slot:${entry.slotKey}`;
          nodeDisplayLabel.set(fromNode, entry.slotKey);
          refEdgeByNode.set(fromNode, `slot:${entry.refSlotKey}`);
        }
      } else if (entry.slotKey) {
        refEdgeByNode.delete(`slot:${entry.slotKey}`);
      }
      if (entry.refSection && !resolveSectionForBatch(entry.refSection)) {
        preflightErrors.push(
          `Reference item "${entry.title || entry.slotKey || "reference"}" points to unknown refSection "${entry.refSection}" (not in batch or existing page).`
        );
      }
    }

    const cycleVisited = new Set<string>();
    for (const startNode of refEdgeByNode.keys()) {
      if (cycleVisited.has(startNode)) continue;
      const pathSet = new Set<string>();
      let cur: string | undefined = startNode;
      while (cur && refEdgeByNode.has(cur)) {
        if (pathSet.has(cur)) {
          const label =
            nodeDisplayLabel.get(cur) || (cur.startsWith("slot:") ? cur.slice(5) : cur.slice(3));
          preflightErrors.push(`Circular reference detected involving slot "${label}".`);
          break;
        }
        pathSet.add(cur);
        cycleVisited.add(cur);
        cur = refEdgeByNode.get(cur);
      }
    }

    // Ensure no remaining active existing reference would be left dangling by an archive
    for (const it of beforeActiveItems) {
      if (it.kind !== "reference") continue;
      if (it.slotKey && finalArchivedSlotKeys.has(it.slotKey)) continue;
      if (it.slotKey && manifestSlotKeys.has(it.slotKey)) continue;
      const targetItem = it.refItemId
        ? beforeAllItems.find((cand) => cand.id === it.refItemId)
        : it.refSlotKey
          ? beforeBySlot.get(it.refSlotKey)
          : undefined;
      const targetSlot = it.refSlotKey ?? targetItem?.slotKey ?? null;
      if (targetSlot && finalArchivedSlotKeys.has(targetSlot)) {
        preflightErrors.push(
          `Cannot archive slot "${targetSlot}" because active reference "${it.title}"${it.slotKey ? ` (slot: ${it.slotKey})` : ""} still targets it. Archive or retarget the reference first.`
        );
      }
    }

    if (preflightErrors.length > 0) {
      throw new HttpError(
        400,
        `Batch aborted before modifying Pinboard:\n${preflightErrors.map((e) => `- ${e}`).join("\n")}`
      );
    }

    // 4. Apply section metadata & column ordering keyed by canonical resolved section ID
    const sectionColMeta = new Map<string, { columnIndex: number; columnOrder: number }>();
    if (normalizedColumns) {
      normalizedColumns.forEach((colNames, colIdx) => {
        colNames.forEach((name, ordIdx) => {
          const sec = resolveSectionForBatch(name);
          if (sec) sectionColMeta.set(sec.id, { columnIndex: colIdx, columnOrder: ordIdx });
        });
      });
    }
    const appliedSectionIds = new Set<string>();
    for (const sec of manifestSections) {
      const resolved = resolveSectionForBatch(sec.title);
      const colMeta = resolved ? sectionColMeta.get(resolved.id) : undefined;
      const explicitColumnIndex = sec.column !== undefined ? sec.column : colMeta?.columnIndex;
      const explicitColumnOrder =
        sec.columnOrder !== undefined ? sec.columnOrder : colMeta?.columnOrder;
      const updated = ensureSectionForBatch(sec.title, {
        description: sec.description ?? null,
        color: sec.color,
        ...(explicitColumnIndex !== undefined ? { columnIndex: explicitColumnIndex } : {}),
        ...(explicitColumnOrder !== undefined ? { columnOrder: explicitColumnOrder } : {}),
      });
      appliedSectionIds.add(updated.id);
    }
    for (const [secId, colMeta] of sectionColMeta.entries()) {
      if (appliedSectionIds.has(secId)) continue;
      db.updateSection(secId, {
        columnIndex: colMeta.columnIndex,
        columnOrder: colMeta.columnOrder,
        actor,
        actorType,
      });
      appliedSectionIds.add(secId);
    }

    // 5. Compute omitted slots, archive warnings, and Stage A / Stage C archive plan
    const warnings: string[] = [];
    const omittedSlots: Array<Record<string, unknown>> = [];
    const toArchiveSlots: Array<Record<string, unknown>> = [];

    const omittedActiveItems = beforeActiveItems.filter(
      (it) => !it.slotKey || !manifestSlotKeys.has(it.slotKey)
    );
    for (const it of omittedActiveItems) {
      const openIds = openCommentsByItem.get(it.id) || [];
      const explicitArchive = it.slotKey ? explicitArchives.get(it.slotKey) : undefined;
      const willArchive = Boolean(explicitArchive || (archiveOmitted && it.slotKey));
      const secTitle = it.sectionId ? beforeSectionById.get(it.sectionId)?.title ?? null : null;

      omittedSlots.push({
        itemId: it.id,
        slotKey: it.slotKey,
        kind: it.kind,
        title: it.title,
        section: secTitle,
        pairGroup: it.pairGroup,
        openCommentCount: openIds.length,
        openCommentIds: openIds,
        action: willArchive ? "archive" : "keep",
      });

      if (willArchive) {
        toArchiveSlots.push({
          itemId: it.id,
          slotKey: it.slotKey,
          title: it.title,
          section: secTitle,
          reason: explicitArchive?.reason ?? (archiveOmitted ? "Omitted from batch" : undefined),
          openCommentCount: openIds.length,
          openCommentIds: openIds,
        });
      }

      if (openIds.length > 0) {
        const slotLabel = it.slotKey ? `${it.title} (slot: ${it.slotKey})` : it.title;
        warnings.push(
          `Omitted item "${slotLabel}" has ${openIds.length} open ${openIds.length === 1 ? "comment" : "comments"} (${openIds.join(", ")}) — action: ${willArchive ? "archive (history preserved)" : "keep untouched"}.`
        );
      }
    }

    for (const [slotKey, archiveSpec] of explicitArchives.entries()) {
      const existing = beforeBySlot.get(slotKey);
      if (!existing) {
        warnings.push(`archiveSlots entry "${slotKey}" does not exist on this page (will be skipped).`);
      } else if (existing.archivedAt) {
        warnings.push(`archiveSlots entry "${slotKey}" is already archived.`);
      } else if (!toArchiveSlots.some((s) => s.slotKey === slotKey)) {
        const openIds = openCommentsByItem.get(existing.id) || [];
        toArchiveSlots.push({
          itemId: existing.id,
          slotKey,
          title: existing.title,
          section: existing.sectionId ? beforeSectionById.get(existing.sectionId)?.title ?? null : null,
          reason: archiveSpec.reason,
          openCommentCount: openIds.length,
          openCommentIds: openIds,
        });
      }
    }

    interface PlannedArchive {
      item: CanvasItem;
      reason: string | null;
    }
    const topoSortArchiveTargets = (targets: PlannedArchive[]): PlannedArchive[] => {
      const ordered: PlannedArchive[] = [];
      const visited = new Set<string>();
      const visiting = new Set<string>();
      const refMatches = (referrer: CanvasItem, tgt: CanvasItem): boolean =>
        referrer.kind === "reference" &&
        (referrer.refItemId === tgt.id ||
          Boolean(tgt.slotKey && referrer.refSlotKey === tgt.slotKey));

      const visit = (entry: PlannedArchive) => {
        if (visited.has(entry.item.id) || visiting.has(entry.item.id)) return;
        visiting.add(entry.item.id);
        for (const other of targets) {
          if (other.item.id !== entry.item.id && refMatches(other.item, entry.item)) {
            visit(other);
          }
        }
        visiting.delete(entry.item.id);
        visited.add(entry.item.id);
        ordered.push(entry);
      };
      for (const t of targets) visit(t);
      return ordered;
    };

    const allPlannedArchives: PlannedArchive[] = [];
    const plannedArchiveIds = new Set<string>();
    for (const [slotKey, spec] of explicitArchives.entries()) {
      const match = beforeActiveItems.find((it) => it.slotKey === slotKey);
      if (match && !plannedArchiveIds.has(match.id)) {
        plannedArchiveIds.add(match.id);
        allPlannedArchives.push({ item: match, reason: spec.reason ?? null });
      }
    }
    if (archiveOmitted) {
      for (const it of beforeActiveItems) {
        if (it.slotKey && !manifestSlotKeys.has(it.slotKey) && !plannedArchiveIds.has(it.id)) {
          plannedArchiveIds.add(it.id);
          allPlannedArchives.push({ item: it, reason: "Omitted from batch" });
        }
      }
    }

    const deferredArchiveIds = new Set<string>();
    for (const pa of allPlannedArchives) {
      const targetedByRetargetedRef = beforeActiveItems.some(
        (other) =>
          other.id !== pa.item.id &&
          !plannedArchiveIds.has(other.id) &&
          other.kind === "reference" &&
          Boolean(other.slotKey && manifestSlotKeys.has(other.slotKey)) &&
          (other.refItemId === pa.item.id ||
            Boolean(pa.item.slotKey && other.refSlotKey === pa.item.slotKey))
      );
      if (targetedByRetargetedRef) deferredArchiveIds.add(pa.item.id);
    }

    const stageAArchives = topoSortArchiveTargets(
      allPlannedArchives.filter((pa) => !deferredArchiveIds.has(pa.item.id))
    );
    const stageCArchives = topoSortArchiveTargets(
      allPlannedArchives.filter((pa) => deferredArchiveIds.has(pa.item.id))
    );

    const archivedItemsResult: Array<{
      itemId: string;
      slotKey: string | null;
      title: string;
      reason: string | null;
      openCommentCount: number;
      openCommentIds: string[];
    }> = [];

    const executeArchiveList = (list: PlannedArchive[]) => {
      for (const { item: targetItem, reason } of list) {
        db.updateItem(targetItem.id, {
          archived: true,
          archivedReason: reason,
          expectedPageId: page.id,
          actor,
          actorType,
        });
        const openIds = openCommentsByItem.get(targetItem.id) || [];
        archivedItemsResult.push({
          itemId: targetItem.id,
          slotKey: targetItem.slotKey,
          title: targetItem.title,
          reason,
          openCommentCount: openIds.length,
          openCommentIds: openIds,
        });
      }
    };

    // Execute Stage A archives before placement
    executeArchiveList(stageAArchives);

    // Track created/updated items for diff classification & publish output
    interface TrackedMutation {
      kind: "note" | "image" | "reference";
      itemId: string;
      before: CanvasItem | undefined;
      slotKey: string | null;
      title: string;
      section: string | null;
      pairGroup?: string | null;
      refSlotKey?: string | null;
      refSection?: string | null;
      nextDimensions?: { width: number; height: number };
    }
    const trackedMutations: TrackedMutation[] = [];
    const createdItems: CanvasItem[] = [];

    const fitOrPushSection = (secId: string | null, isNewItem: boolean) => {
      if (!secId || preserveSectionsOnWrite) return;
      const secBefore = db.getSection(secId);
      const secAfter = fitSectionBounds(db, secId, {
        expandOnly: true,
        onlyIfOverflow: !isNewItem,
      });
      if (
        secBefore &&
        secAfter &&
        (secAfter.x < secBefore.x ||
          secAfter.y < secBefore.y ||
          secAfter.x + secAfter.width > secBefore.x + secBefore.width ||
          secAfter.y + secAfter.height > secBefore.y + secBefore.height)
      ) {
        pushOverlappingSections(db, secId, secBefore, actor, actorType);
      }
    };

    // 6. Notes
    for (const note of manifestNotes) {
      const before = note.slotKey ? beforeBySlot.get(note.slotKey) : undefined;
      const wasArchived = Boolean(before?.archivedAt);
      let sectionId: string | null | undefined;
      if (note.section !== undefined) {
        sectionId = note.section ? (resolveSectionForBatch(note.section)?.id ?? null) : null;
      }
      const effectiveSectionId = sectionId !== undefined ? sectionId : (before?.sectionId ?? null);
      let x: number | undefined;
      let y: number | undefined;
      if (!before) {
        const pos = computeNextPlacement(db, page.id, effectiveSectionId, 380, 220, "row", null);
        x = pos.x;
        y = pos.y;
      }
      let item = db.createNoteItem({
        pageId: page.id,
        sectionId,
        slotKey: note.slotKey ?? null,
        title: note.title,
        body: note.body,
        color: note.color !== undefined ? note.color || "#FEF9C3" : undefined,
        x,
        y,
        width: 380,
        height: 220,
        actor,
        actorType,
      });
      if (wasArchived) {
        const placement = findCollisionFreePlacement(db, item);
        if (placement.repositioned) {
          item = db.updateItem(item.id, {
            x: placement.x,
            y: placement.y,
            actor,
            actorType,
            silentHistory: true,
          })!;
        }
      } else if (!item.sectionId && rootItemOverlapsAnySection(db, item)) {
        const placement = findCollisionFreePlacement(db, item);
        if (placement.repositioned) {
          item = db.updateItem(item.id, {
            x: placement.x,
            y: placement.y,
            actor,
            actorType,
            silentHistory: true,
          })!;
        }
      }
      if (item.sectionId) {
        shiftOverlappingRowsDown(db, item, actor, actorType);
        fitOrPushSection(item.sectionId, !before);
      }
      const existingSecTitle = before?.sectionId ? beforeSectionById.get(before.sectionId)?.title ?? null : null;
      trackedMutations.push({
        kind: "note",
        itemId: item.id,
        before,
        slotKey: note.slotKey ?? null,
        title: note.title,
        section: note.section !== undefined ? note.section : existingSecTitle,
      });
      createdItems.push(item);
    }

    // 7. Visual items (Pass 1: images / before-after; Pass 2: shared references)
    let hasManualCoords = false;
    const itemSlotsInOrder: Array<CanvasItem | null> = new Array(manifestItems.length).fill(null);

    const upsertImageInsideTx = (
      loaded: LoadedMedia,
      entryOpts: {
        title?: string;
        caption?: string | null;
        sourcePath?: string | null;
        badge?: string | null;
        pairGroup?: string | null;
        slotKey?: string;
        replaceItemId?: string;
        sectionId?: string | null;
        revisionLabel?: string;
        commitSha?: string | null;
        seedIfEmpty?: boolean;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
      }
    ): { item: CanvasItem; created: boolean; deduped?: boolean } => {
      const existingForSlot = entryOpts.replaceItemId
        ? db.getItem(entryOpts.replaceItemId)
        : entryOpts.slotKey
          ? db.getItemBySlot(page.id, entryOpts.slotKey)
          : null;
      if (existingForSlot && existingForSlot.kind !== "image") {
        throw new HttpError(
          400,
          `Slot "${entryOpts.slotKey || existingForSlot.id}" already exists as kind "${existingForSlot.kind}" and cannot be updated as an image`
        );
      }

      const defaultDisplay = computeDisplaySize(loaded.width, loaded.height);
      const placementWidth =
        entryOpts.width ??
        (entryOpts.height !== undefined && loaded.height > 0
          ? Math.max(1, Math.round(entryOpts.height * (loaded.width / loaded.height)))
          : defaultDisplay.width);
      const placementHeight =
        entryOpts.height ??
        (entryOpts.width !== undefined && loaded.width > 0
          ? Math.max(1, Math.round(entryOpts.width * (loaded.height / loaded.width)))
          : defaultDisplay.height);

      let x = entryOpts.x;
      let y = entryOpts.y;
      const targetSecId =
        entryOpts.sectionId !== undefined ? entryOpts.sectionId : (existingForSlot?.sectionId ?? null);
      if (!existingForSlot && (x === undefined || y === undefined)) {
        const pos = computeNextPlacement(
          db,
          page.id,
          targetSecId,
          placementWidth,
          placementHeight,
          "column",
          entryOpts.pairGroup ?? null
        );
        x = x ?? pos.x;
        y = y ?? pos.y;
      }

      const title =
        entryOpts.title ||
        existingForSlot?.title ||
        path.basename(loaded.filename, path.extname(loaded.filename));
      const wasArchivedBefore = Boolean(existingForSlot?.archivedAt);

      persistAssetIfNeeded(loaded);
      let result: ReturnType<PinboardDB["createOrUpdateImageItem"]>;
      try {
        result = db.createOrUpdateImageItem({
          pageId: page.id,
          sectionId: entryOpts.sectionId,
          slotKey: entryOpts.slotKey,
          replaceItemId: entryOpts.replaceItemId,
          title,
          caption: entryOpts.caption,
          sourcePath: entryOpts.sourcePath,
          badge: entryOpts.badge,
          pairGroup: entryOpts.pairGroup,
          x,
          y,
          width: entryOpts.width,
          height: entryOpts.height,
          assetFilename: loaded.assetFilename,
          contentHash: loaded.contentHash,
          mimeType: loaded.mimeType,
          byteSize: loaded.buf.length,
          naturalWidth: loaded.width,
          naturalHeight: loaded.height,
          revisionLabel: entryOpts.revisionLabel,
          commitSha: entryOpts.commitSha,
          seedIfEmpty: entryOpts.seedIfEmpty,
          actor,
          actorType,
        });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : "Invalid image upload");
      }

      if (entryOpts.x === undefined && entryOpts.y === undefined) {
        if (wasArchivedBefore || (!result.item.sectionId && rootItemOverlapsAnySection(db, result.item))) {
          const placement = findCollisionFreePlacement(db, result.item);
          if (placement.repositioned) {
            result.item = db.updateItem(result.item.id, {
              x: placement.x,
              y: placement.y,
              actor,
              actorType,
              silentHistory: true,
            })!;
          }
        }
        if (result.item.sectionId) {
          shiftOverlappingRowsDown(db, result.item, actor, actorType);
        }
      }
      if (result.item.sectionId) {
        fitOrPushSection(result.item.sectionId, result.created);
      }
      return result;
    };

    for (let i = 0; i < manifestItems.length; i++) {
      const entry = manifestItems[i];
      if (entry.x !== undefined || entry.y !== undefined) hasManualCoords = true;
      if (entry.refSlotKey || entry.refSection) continue;

      const before = entry.slotKey ? beforeBySlot.get(entry.slotKey) : undefined;
      let sectionId: string | null | undefined;
      if (entry.section !== undefined) {
        sectionId = entry.section ? (resolveSectionForBatch(entry.section)?.id ?? null) : null;
      }

      let finalItem: CanvasItem;
      let primaryLoaded: LoadedMedia;
      if (entry.beforeFile && entry.afterFile) {
        const beforeLoaded = loadForEntry(entry.beforeFile);
        const afterLoaded = loadForEntry(entry.afterFile);
        primaryLoaded = afterLoaded;
        const bRes = upsertImageInsideTx(beforeLoaded, {
          title: entry.title,
          caption: entry.caption,
          sourcePath: entry.sourcePath,
          badge: entry.badge,
          pairGroup: entry.group,
          slotKey: entry.slotKey,
          sectionId,
          revisionLabel: "Before",
          commitSha: entry.beforeCommitSha ?? null,
          seedIfEmpty: Boolean(entry.slotKey),
          x: entry.x,
          y: entry.y,
        });
        const afterDefaultDisplay = computeDisplaySize(afterLoaded.width, afterLoaded.height);
        const useAfterDefaultSize =
          bRes.created && entry.width === undefined && entry.height === undefined;
        const aRes = upsertImageInsideTx(afterLoaded, {
          title: entry.title,
          caption: entry.caption,
          sourcePath: entry.sourcePath,
          badge: entry.badge,
          pairGroup: entry.group,
          slotKey: entry.slotKey,
          replaceItemId: bRes.item.id,
          sectionId,
          revisionLabel: entry.revisionLabel || "After",
          commitSha: entry.commitSha ?? manifest.commitSha ?? null,
          x: entry.x,
          y: entry.y,
          width: useAfterDefaultSize ? afterDefaultDisplay.width : entry.width,
          height: useAfterDefaultSize ? afterDefaultDisplay.height : entry.height,
        });
        finalItem = aRes.item;
      } else if (entry.file) {
        primaryLoaded = loadForEntry(entry.file);
        const res = upsertImageInsideTx(primaryLoaded, {
          title: entry.title,
          caption: entry.caption,
          sourcePath: entry.sourcePath,
          badge: entry.badge,
          pairGroup: entry.group,
          slotKey: entry.slotKey,
          sectionId,
          revisionLabel: entry.revisionLabel,
          commitSha: entry.commitSha ?? manifest.commitSha ?? null,
          x: entry.x,
          y: entry.y,
          width: entry.width,
          height: entry.height,
        });
        finalItem = res.item;
      } else {
        continue;
      }

      const existingSecTitle = before?.sectionId ? beforeSectionById.get(before.sectionId)?.title ?? null : null;
      trackedMutations.push({
        kind: "image",
        itemId: finalItem.id,
        before,
        slotKey: entry.slotKey ?? null,
        title: entry.title || finalItem.title,
        section: entry.section !== undefined ? entry.section : existingSecTitle,
        pairGroup: entry.group !== undefined ? entry.group : (before?.pairGroup ?? null),
        nextDimensions: { width: primaryLoaded.width, height: primaryLoaded.height },
      });
      itemSlotsInOrder[i] = finalItem;
    }

    // 8. Pass 2: Shared references in dynamic cycle-free order
    const hasAnyRefs = manifestItems.some((entry) => Boolean(entry.refSlotKey || entry.refSection));
    let orderedRefIndices: number[] = [];
    if (hasAnyRefs) {
      const preRefItems = db.listItems(page.id);
      const preItemById = new Map(preRefItems.map((it) => [it.id, it]));
      const availableSlots = new Set<string>();
      const currentEdge = new Map<string, string>();
      for (const it of preRefItems) {
        if (it.slotKey) availableSlots.add(it.slotKey);
        if (it.kind !== "reference") continue;
        const fromNode = nodeKeyForItem(it);
        let toNode: string | null = null;
        if (it.refSlotKey) {
          toNode = `slot:${it.refSlotKey}`;
        } else if (it.refItemId) {
          const tgt = preItemById.get(it.refItemId);
          if (tgt) toNode = nodeKeyForItem(tgt);
        }
        if (toNode) currentEdge.set(fromNode, toNode);
      }
      orderedRefIndices = scheduleReferenceIndices(manifestItems, availableSlots, currentEdge);
    }

    for (const i of orderedRefIndices) {
      const entry = manifestItems[i];
      const before = entry.slotKey ? beforeBySlot.get(entry.slotKey) : undefined;
      const wasArchivedRef = Boolean(before?.archivedAt);

      let sectionId: string | null | undefined;
      if (entry.section !== undefined) {
        sectionId = entry.section ? (resolveSectionForBatch(entry.section)?.id ?? null) : null;
      }

      let refSectionId: string | null = null;
      if (entry.refSection) {
        const refSec = resolveSectionForBatch(entry.refSection);
        if (!refSec) {
          throw new HttpError(400, `Referenced section "${entry.refSection}" not found on this page`);
        }
        refSectionId = refSec.id;
      }

      const existingRef = entry.slotKey ? db.getItemBySlot(page.id, entry.slotKey) : null;
      const width = entry.width ?? existingRef?.width ?? 380;
      const height = entry.height ?? existingRef?.height ?? 150;
      const targetSecId = sectionId !== undefined ? sectionId : (existingRef?.sectionId ?? null);

      let x = entry.x;
      let y = entry.y;
      if (!existingRef && (x === undefined || y === undefined)) {
        const pos = computeNextPlacement(
          db,
          page.id,
          targetSecId,
          width,
          height,
          "column",
          entry.group ?? null
        );
        x = x ?? pos.x;
        y = y ?? pos.y;
      }

      let result: ReturnType<PinboardDB["createOrUpdateReferenceItem"]>;
      try {
        result = db.createOrUpdateReferenceItem({
          pageId: page.id,
          sectionId,
          slotKey: entry.slotKey ?? null,
          title: entry.title || entry.slotKey || "Reference",
          caption: entry.caption,
          badge: entry.badge,
          pairGroup: entry.group,
          refSlotKey: entry.refSlotKey ?? null,
          refSectionId,
          x,
          y,
          width: existingRef ? entry.width : width,
          height: existingRef ? entry.height : height,
          actor,
          actorType,
        });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : "Invalid reference item");
      }

      if (entry.x === undefined && entry.y === undefined) {
        if (wasArchivedRef || (!result.item.sectionId && rootItemOverlapsAnySection(db, result.item))) {
          const placement = findCollisionFreePlacement(db, result.item);
          if (placement.repositioned) {
            result.item = db.updateItem(result.item.id, {
              x: placement.x,
              y: placement.y,
              actor,
              actorType,
              silentHistory: true,
            })!;
          }
        }
        if (result.item.sectionId) {
          shiftOverlappingRowsDown(db, result.item, actor, actorType);
        }
      }
      if (result.item.sectionId) {
        fitOrPushSection(result.item.sectionId, result.created);
      }

      const existingSecTitle = before?.sectionId ? beforeSectionById.get(before.sectionId)?.title ?? null : null;
      trackedMutations.push({
        kind: "reference",
        itemId: result.item.id,
        before,
        slotKey: entry.slotKey ?? null,
        title: entry.title || result.item.title,
        section: entry.section !== undefined ? entry.section : existingSecTitle,
        refSlotKey: entry.refSlotKey ?? null,
        refSection: entry.refSection ?? null,
      });
      itemSlotsInOrder[i] = result.item;
    }

    for (const it of itemSlotsInOrder) {
      if (it) createdItems.push(it);
    }

    // 9. Execute Stage C deferred archives (now that Pass 2 references have been retargeted)
    executeArchiveList(stageCArchives);

    // 10. Classify new / revised / unchanged directly from REAL pre-layout persisted state
    //     (after Pass 2 & referrer sync so order-dependent section moves are 100% reflected,
    //      and BEFORE autoLayoutPage so layout shifts don't cause false revised reports).
    const newSlots: Array<Record<string, unknown>> = [];
    const revisedSlots: Array<Record<string, unknown>> = [];
    const unchangedSlots: Array<Record<string, unknown>> = [];

    for (const tm of trackedMutations) {
      const after = db.getItem(tm.itemId);
      if (!after) continue;
      if (!tm.before) {
        if (tm.kind === "note") {
          newSlots.push({
            kind: "note",
            slotKey: tm.slotKey,
            title: tm.title,
            section: tm.section,
          });
        } else if (tm.kind === "reference") {
          newSlots.push({
            kind: "reference",
            slotKey: tm.slotKey,
            title: tm.title,
            section: tm.section,
            refSlotKey: tm.refSlotKey ?? null,
            refSection: tm.refSection ?? null,
          });
        } else {
          newSlots.push({
            kind: "image",
            slotKey: tm.slotKey,
            title: tm.title,
            section: tm.section,
            pairGroup: tm.pairGroup ?? null,
            dimensions: tm.nextDimensions ?? null,
          });
        }
        continue;
      }

      const before = tm.before;
      const wasArchived = Boolean(before.archivedAt);
      if (tm.kind === "note") {
        const changed =
          wasArchived ||
          before.title !== after.title ||
          (before.noteBody ?? "") !== (after.noteBody ?? "") ||
          (before.noteColor ?? "#FEF9C3") !== (after.noteColor ?? "#FEF9C3") ||
          (before.sectionId ?? null) !== (after.sectionId ?? null);
        const info = {
          kind: "note",
          itemId: after.id,
          slotKey: tm.slotKey,
          title: tm.title,
          section: tm.section,
          ...(wasArchived ? { wasArchived: true } : {}),
        };
        if (changed) revisedSlots.push(info);
        else unchangedSlots.push(info);
      } else if (tm.kind === "reference") {
        const changed =
          wasArchived ||
          before.title !== after.title ||
          (before.caption ?? null) !== (after.caption ?? null) ||
          (before.badge ?? null) !== (after.badge ?? null) ||
          (before.pairGroup ?? null) !== (after.pairGroup ?? null) ||
          (before.sectionId ?? null) !== (after.sectionId ?? null) ||
          (before.refItemId ?? null) !== (after.refItemId ?? null) ||
          (before.refSlotKey ?? null) !== (after.refSlotKey ?? null) ||
          (before.refSectionId ?? null) !== (after.refSectionId ?? null) ||
          before.x !== after.x ||
          before.y !== after.y ||
          before.width !== after.width ||
          before.height !== after.height;
        const info = {
          kind: "reference",
          itemId: after.id,
          slotKey: tm.slotKey,
          title: tm.title,
          section: tm.section,
          refSlotKey: tm.refSlotKey ?? null,
          refSection: tm.refSection ?? null,
          ...(wasArchived ? { wasArchived: true } : {}),
        };
        if (changed) revisedSlots.push(info);
        else unchangedSlots.push(info);
      } else {
        const activeBeforeRev =
          before.revisions.find((r) => r.id === before.currentRevisionId) ||
          before.revisions[before.revisions.length - 1];
        const activeAfterRev =
          after.revisions.find((r) => r.id === after.currentRevisionId) ||
          after.revisions[after.revisions.length - 1];
        const sameContent =
          before.currentRevisionId === after.currentRevisionId &&
          before.revisions.length === after.revisions.length;
        const metadataChanged =
          before.title !== after.title ||
          (before.caption ?? null) !== (after.caption ?? null) ||
          (before.sourcePath ?? null) !== (after.sourcePath ?? null) ||
          (before.badge ?? null) !== (after.badge ?? null) ||
          (before.pairGroup ?? null) !== (after.pairGroup ?? null) ||
          (before.sectionId ?? null) !== (after.sectionId ?? null) ||
          before.x !== after.x ||
          before.y !== after.y ||
          before.width !== after.width ||
          before.height !== after.height;
        const info = {
          kind: "image",
          itemId: after.id,
          slotKey: tm.slotKey,
          title: tm.title,
          section: tm.section,
          pairGroup: tm.pairGroup ?? null,
          currentVersion: activeBeforeRev?.version ?? before.revisions.length,
          nextVersion: activeAfterRev?.version ?? after.revisions.length,
          previousDimensions: activeBeforeRev
            ? { width: activeBeforeRev.naturalWidth, height: activeBeforeRev.naturalHeight }
            : null,
          nextDimensions: tm.nextDimensions ?? null,
          contentChanged: !sameContent,
          ...(wasArchived ? { wasArchived: true } : {}),
          ...(metadataChanged ? { metadataChanged: true } : {}),
        };
        if (wasArchived || !sameContent || metadataChanged) {
          revisedSlots.push(info);
        } else {
          unchangedSlots.push(info);
        }
      }
    }

    // 11. Auto-layout OR overflow checks / explicit section fitting
    const remainingOverflows: SectionOverflowReport[] = [];
    let layoutMutated = false;
    if (manifest.autoLayout !== false && !hasManualCoords) {
      autoLayoutPage(db, page.id, actor, actorType, {
        ...(normalizedColumns ? { columns: normalizedColumns } : {}),
        itemOrder: createdItems.map((it) => it.id),
        preserveItemSizes: true,
      });
      layoutMutated = true;
    } else {
      const overflows = db
        .listSections(page.id)
        .map((sec) => checkSectionOverflow(db, sec.id))
        .filter((r): r is NonNullable<typeof r> => Boolean(r?.overflows));
      if (overflows.length > 0) {
        if (fitSections) {
          for (const report of overflows) {
            const secBefore = db.getSection(report.sectionId);
            const secAfter = fitSectionBounds(db, report.sectionId, {
              onlyIfOverflow: true,
              expandOnly: true,
            });
            if (
              secBefore &&
              secAfter &&
              (secAfter.x < secBefore.x ||
                secAfter.y < secBefore.y ||
                secAfter.x + secAfter.width > secBefore.x + secBefore.width ||
                secAfter.y + secAfter.height > secBefore.y + secBefore.height)
            ) {
              pushOverlappingSections(db, report.sectionId, secBefore, actor, actorType);
              layoutMutated = true;
            }
            const postFit = checkSectionOverflow(db, report.sectionId);
            if (postFit?.overflows) {
              remainingOverflows.push(postFit);
            }
          }
        } else {
          for (const report of overflows) {
            remainingOverflows.push(report);
            warnings.push(
              `Section "${report.sectionTitle}" kept custom bounds (${report.currentBounds.width}x${report.currentBounds.height}) but overflows due to: ${report.items.map((i) => i.slotKey || i.title).join(", ")} (needs ${report.requiredBounds.width}x${report.requiredBounds.height}). Re-run with --fit-sections or "fitSections": true to expand.`
            );
          }
        }
      }
    }

    // 12. Snapshot final persisted items after layout/fit/sync
    const finalItemsById = new Map(db.listItems(page.id).map((it) => [it.id, it]));
    const finalItems = createdItems.map((it) => finalItemsById.get(it.id) ?? it);
    const finalProject = db.getProject(project.id) || project;
    const finalPage = db.getPageById(page.id) || page;
    const afterSections = db.listSections(page.id);
    const sectionsChanged =
      afterSections.length !== beforeSections.length ||
      afterSections.some((s) => {
        const prev = beforeSectionById.get(s.id);
        return (
          !prev ||
          prev.title !== s.title ||
          prev.x !== s.x ||
          prev.y !== s.y ||
          prev.width !== s.width ||
          prev.height !== s.height ||
          prev.columnIndex !== s.columnIndex ||
          prev.columnOrder !== s.columnOrder
        );
      });
    const anyChange =
      !existingProject ||
      !existingPage ||
      newSlots.length > 0 ||
      revisedSlots.length > 0 ||
      archivedItemsResult.length > 0 ||
      sectionsChanged ||
      layoutMutated;

    if (dryRun) {
      db.db.exec("ROLLBACK");
      const omittedWithOpenComments = omittedSlots.filter(
        (s) => Number(s.openCommentCount || 0) > 0
      ).length;
      const previewPayload: Record<string, unknown> = {
        dryRun: true,
        project: existingProject
          ? existingProject
          : { slug: target.projectSlug || slugify(target.projectName || "workspace"), exists: false },
        page: existingPage
          ? existingPage
          : { slug: target.pageDisplaySlug ?? target.pageSlug ?? null, exists: false },
        summary: {
          new: newSlots.length,
          revised: revisedSlots.length,
          unchanged: unchangedSlots.length,
          omitted: omittedSlots.length,
          toArchive: toArchiveSlots.length,
          omittedWithOpenComments,
        },
        slots: {
          new: newSlots,
          revised: revisedSlots,
          unchanged: unchangedSlots,
          omitted: omittedSlots,
          toArchive: toArchiveSlots,
        },
        ...(remainingOverflows.length > 0 ? { sectionOverflows: remainingOverflows } : {}),
        warnings,
      };
      return {
        payload: previewPayload,
        changed: false,
        projectId: finalProject.id,
        pageId: finalPage.id,
        projectSlug: finalProject.slug,
        pagePath: finalPage.path,
      };
    }

    db.db.exec("COMMIT");
    const publishPayload: Record<string, unknown> = {
      project: finalProject,
      page: finalPage,
      count: finalItems.length,
      items: finalItems,
      ...(archivedItemsResult.length > 0 ? { archived: archivedItemsResult } : {}),
      ...(remainingOverflows.length > 0 ? { sectionOverflows: remainingOverflows } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    return {
      payload: publishPayload,
      changed: anyChange,
      projectId: finalProject.id,
      pageId: finalPage.id,
      projectSlug: finalProject.slug,
      pagePath: finalPage.path,
    };
  } catch (err) {
    try {
      db.db.exec("ROLLBACK");
    } catch {
      // ignore if transaction was already closed
    }
    for (const p of writtenAssetPaths) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
}
