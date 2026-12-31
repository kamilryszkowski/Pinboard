import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ActorType,
  BulkOperationError,
  CanvasItem,
  CommentAttachment,
  CommentOutcome,
  CommentOutcomeKind,
  CommentReply,
  CommentStatus,
  CommentThread,
  CommentVerification,
  CommentVerificationVerdict,
  EvidenceBox,
  HistoryEvent,
  ItemKind,
  ItemRevision,
  LinkedCommentSummary,
  Page,
  PageDetail,
  Project,
  RevisionRound,
  RevisionRoundStatus,
  RoundCheckCommentItem,
  RoundCheckReport,
  Section,
  SlotCheckEntry,
  WorkspaceTree,
} from "../shared/types.js";
import { computeDisplaySize, slugify, validatePublicUrl } from "../shared/utils.js";
import { ensureDataDirs, type PinboardConfig } from "./config.js";
import {
  type CommentCropResult,
  type DecodeJpegFrameResult,
  resolveCommentCrop,
  resolveEffectiveImageDimensions,
} from "./image-crop.js";

export { computeDisplaySize, slugify };

export const UNIDENTIFIED_ACTOR = "Unidentified API client";

export class DbError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function resolveDbActor(
  actor?: string | null,
  actorType?: ActorType | null
): { actor: string; actorType: ActorType } {
  const trimmed = typeof actor === "string" ? actor.trim() : "";
  if (actorType === "human") {
    return { actor: trimmed || "You", actorType: "human" };
  }
  if (actorType === "ai") {
    return { actor: trimmed || "AI", actorType: "ai" };
  }
  return { actor: trimmed || UNIDENTIFIED_ACTOR, actorType: "ai" };
}

function normalizeCommitSha(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  return /^[0-9a-f]{4,40}$/.test(cleaned) ? cleaned : null;
}

let lastNowMs = 0;
function nowIso(): string {
  const now = Date.now();
  lastNowMs = now > lastNowMs ? now : lastNowMs + 1;
  return new Date(lastNowMs).toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

export class PinboardDB {
  readonly db: DatabaseSync;
  readonly config: PinboardConfig;

  constructor(config: PinboardConfig) {
    this.config = config;
    ensureDataDirs(config);
    this.db = new DatabaseSync(config.dbPath);
    try {
      fs.chmodSync(config.dbPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
    this.acceptPreviouslyVerifiedComments();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        repo_path TEXT,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        archived_at TEXT,
        archived_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sections (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        color TEXT NOT NULL DEFAULT '#2563EB',
        x REAL NOT NULL DEFAULT 0,
        y REAL NOT NULL DEFAULT 0,
        width REAL NOT NULL DEFAULT 900,
        height REAL NOT NULL DEFAULT 600,
        column_index INTEGER,
        column_order INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_sections_page_slug
        ON sections(page_id, slug);

      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        section_id TEXT REFERENCES sections(id) ON DELETE SET NULL,
        slot_key TEXT,
        kind TEXT NOT NULL DEFAULT 'image',
        title TEXT NOT NULL,
        caption TEXT,
        source_path TEXT,
        badge TEXT,
        pair_group TEXT,
        x REAL NOT NULL DEFAULT 0,
        y REAL NOT NULL DEFAULT 0,
        width REAL NOT NULL DEFAULT 600,
        height REAL NOT NULL DEFAULT 420,
        current_revision_id TEXT,
        note_body TEXT,
        note_color TEXT,
        ref_item_id TEXT,
        ref_slot_key TEXT,
        ref_section_id TEXT,
        archived_at TEXT,
        archived_by TEXT,
        archived_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_items_page_slot_key
        ON items(page_id, slot_key) WHERE slot_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS item_revisions (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        asset_filename TEXT NOT NULL,
        content_hash TEXT,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        natural_width INTEGER NOT NULL,
        natural_height INTEGER NOT NULL,
        label TEXT,
        commit_sha TEXT,
        uploaded_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
        revision_id TEXT,
        number INTEGER NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        width REAL,
        height REAL,
        author TEXT NOT NULL,
        author_type TEXT NOT NULL DEFAULT 'human',
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        resolved_by TEXT,
        resolved_by_type TEXT,
        resolved_at TEXT,
        resolved_commit_sha TEXT,
        accepted_at TEXT,
        accepted_by TEXT,
        applies_everywhere INTEGER NOT NULL DEFAULT 0,
        raised_before_comment_id TEXT REFERENCES comments(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS comment_outcomes (
        id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
        outcome TEXT NOT NULL,
        explanation TEXT NOT NULL,
        evidence_revision_id TEXT REFERENCES item_revisions(id) ON DELETE SET NULL,
        evidence_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
        evidence_slot_key TEXT,
        evidence_x REAL,
        evidence_y REAL,
        evidence_width REAL,
        evidence_height REAL,
        no_visual_reason TEXT,
        slots_checked_json TEXT,
        author TEXT NOT NULL,
        author_type TEXT NOT NULL DEFAULT 'ai',
        commit_sha TEXT,
        stale_at TEXT,
        stale_reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS comment_verifications (
        id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
        outcome_id TEXT NOT NULL REFERENCES comment_outcomes(id) ON DELETE CASCADE,
        verdict TEXT NOT NULL,
        observation TEXT NOT NULL,
        evidence_revision_id TEXT,
        author TEXT NOT NULL,
        author_type TEXT NOT NULL DEFAULT 'ai',
        is_independent INTEGER NOT NULL DEFAULT 0,
        stale_at TEXT,
        stale_reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS comment_replies (
        id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
        author TEXT NOT NULL,
        author_type TEXT NOT NULL DEFAULT 'human',
        body TEXT NOT NULL,
        commit_sha TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS comment_attachments (
        id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
        reply_id TEXT REFERENCES comment_replies(id) ON DELETE CASCADE,
        asset_filename TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        natural_width INTEGER NOT NULL,
        natural_height INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS history_events (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        page_id TEXT,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        actor_type TEXT NOT NULL DEFAULT 'human',
        summary TEXT NOT NULL,
        payload_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS revision_rounds (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        number INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'submitted',
        comment_ids_json TEXT NOT NULL,
        submitted_by TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        claimed_by TEXT,
        claimed_at TEXT,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_history_page_created ON history_events(page_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_history_project_created ON history_events(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_comments_page ON comments(page_id, number ASC);
      CREATE INDEX IF NOT EXISTS idx_comment_attachments_comment ON comment_attachments(comment_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_items_page ON items(page_id);
      CREATE INDEX IF NOT EXISTS idx_projects_repo_path ON projects(repo_path);
      CREATE INDEX IF NOT EXISTS idx_revision_rounds_page ON revision_rounds(page_id, number DESC);
      CREATE INDEX IF NOT EXISTS idx_comment_outcomes_comment ON comment_outcomes(comment_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_comment_verifications_comment ON comment_verifications(comment_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_comment_verifications_outcome ON comment_verifications(outcome_id, created_at DESC);
    `);

    // Safe additive migrations for existing databases
    const pageCols = this.db.prepare(`PRAGMA table_info(pages)`).all() as Array<{ name: string }>;
    if (!pageCols.some((c) => c.name === "archived_at")) {
      this.db.exec(`ALTER TABLE pages ADD COLUMN archived_at TEXT;`);
    }
    if (!pageCols.some((c) => c.name === "archived_by")) {
      this.db.exec(`ALTER TABLE pages ADD COLUMN archived_by TEXT;`);
    }
    // Replace legacy full unique index with active-only partial unique index so archived page slugs can be reused
    const legacyPageIdx = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_pages_project_parent_slug'`)
      .get() as { sql?: string } | undefined;
    if (legacyPageIdx?.sql && !legacyPageIdx.sql.includes("archived_at IS NULL")) {
      this.db.exec(`DROP INDEX IF EXISTS idx_pages_project_parent_slug;`);
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pages_project_parent_slug_active
        ON pages(project_id, COALESCE(parent_id, ''), slug) WHERE archived_at IS NULL;
    `);

    const revCols = this.db.prepare(`PRAGMA table_info(item_revisions)`).all() as Array<{ name: string }>;
    if (!revCols.some((c) => c.name === "content_hash")) {
      this.db.exec(`ALTER TABLE item_revisions ADD COLUMN content_hash TEXT;`);
    }
    if (!revCols.some((c) => c.name === "commit_sha")) {
      this.db.exec(`ALTER TABLE item_revisions ADD COLUMN commit_sha TEXT;`);
    }

    const commentCols = this.db.prepare(`PRAGMA table_info(comments)`).all() as Array<{ name: string }>;
    if (!commentCols.some((c) => c.name === "width")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN width REAL;`);
    }
    if (!commentCols.some((c) => c.name === "height")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN height REAL;`);
    }
    if (!commentCols.some((c) => c.name === "resolved_commit_sha")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN resolved_commit_sha TEXT;`);
    }
    if (!commentCols.some((c) => c.name === "resolved_by_type")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN resolved_by_type TEXT;`);
    }
    let addedAcceptedAt = false;
    if (!commentCols.some((c) => c.name === "accepted_at")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN accepted_at TEXT;`);
      addedAcceptedAt = true;
    }
    if (!commentCols.some((c) => c.name === "accepted_by")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN accepted_by TEXT;`);
    }
    if (!commentCols.some((c) => c.name === "applies_everywhere")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN applies_everywhere INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!commentCols.some((c) => c.name === "raised_before_comment_id")) {
      this.db.exec(`ALTER TABLE comments ADD COLUMN raised_before_comment_id TEXT;`);
    }
    if (addedAcceptedAt) {
      // Mark comments that were already resolved before this migration as accepted so old boards don't flood
      this.db.exec(`
        UPDATE comments
        SET accepted_at = COALESCE(resolved_at, updated_at),
            accepted_by = COALESCE(resolved_by, 'Migrated')
        WHERE status = 'resolved' AND accepted_at IS NULL;
      `);
    }

    const replyCols = this.db.prepare(`PRAGMA table_info(comment_replies)`).all() as Array<{ name: string }>;
    if (!replyCols.some((c) => c.name === "commit_sha")) {
      this.db.exec(`ALTER TABLE comment_replies ADD COLUMN commit_sha TEXT;`);
    }

    const sectionCols = this.db.prepare(`PRAGMA table_info(sections)`).all() as Array<{ name: string }>;
    if (!sectionCols.some((c) => c.name === "column_index")) {
      this.db.exec(`ALTER TABLE sections ADD COLUMN column_index INTEGER;`);
    }
    if (!sectionCols.some((c) => c.name === "column_order")) {
      this.db.exec(`ALTER TABLE sections ADD COLUMN column_order INTEGER;`);
    }

    const itemCols = this.db.prepare(`PRAGMA table_info(items)`).all() as Array<{ name: string }>;
    if (!itemCols.some((c) => c.name === "ref_item_id")) {
      this.db.exec(`ALTER TABLE items ADD COLUMN ref_item_id TEXT;`);
    }
    if (!itemCols.some((c) => c.name === "ref_slot_key")) {
      this.db.exec(`ALTER TABLE items ADD COLUMN ref_slot_key TEXT;`);
    }
    if (!itemCols.some((c) => c.name === "ref_section_id")) {
      this.db.exec(`ALTER TABLE items ADD COLUMN ref_section_id TEXT;`);
    }
    if (!itemCols.some((c) => c.name === "archived_at")) {
      this.db.exec(`ALTER TABLE items ADD COLUMN archived_at TEXT;`);
    }
    if (!itemCols.some((c) => c.name === "archived_by")) {
      this.db.exec(`ALTER TABLE items ADD COLUMN archived_by TEXT;`);
    }
    if (!itemCols.some((c) => c.name === "archived_reason")) {
      this.db.exec(`ALTER TABLE items ADD COLUMN archived_reason TEXT;`);
    }

    // Collision-aware normalization of legacy whitespace-padded slot_key / ref_slot_key rows
    // (using JS .trim() so tabs, newlines, and Unicode whitespace are normalized, not just ASCII spaces)
    const slottedRows = this.db
      .prepare(
        `SELECT id, page_id, slot_key, ref_slot_key FROM items
         WHERE slot_key IS NOT NULL OR ref_slot_key IS NOT NULL`
      )
      .all() as Array<{ id: string; page_id: string; slot_key: string | null; ref_slot_key: string | null }>;
    for (const row of slottedRows) {
      if (row.slot_key !== null && row.slot_key !== row.slot_key.trim()) {
        const trimmed = row.slot_key.trim();
        if (trimmed) {
          const conflict = this.db
            .prepare(`SELECT id FROM items WHERE page_id = ? AND slot_key = ? AND id != ?`)
            .get(row.page_id, trimmed, row.id);
          if (!conflict) {
            this.db.prepare(`UPDATE items SET slot_key = ? WHERE id = ?`).run(trimmed, row.id);
          }
        }
      }
      if (row.ref_slot_key !== null && row.ref_slot_key !== row.ref_slot_key.trim()) {
        const trimmedRef = row.ref_slot_key.trim();
        if (trimmedRef) {
          this.db.prepare(`UPDATE items SET ref_slot_key = ? WHERE id = ?`).run(trimmedRef, row.id);
        }
      }
    }
  }

  // ---------- Settings ----------

  getSetting(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string): void {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, ts);
  }

  deleteSetting(key: string): void {
    this.db.prepare(`DELETE FROM settings WHERE key = ?`).run(key);
  }

  getPublicUrl(): string | null {
    const raw = this.getSetting("public_url");
    if (!raw) return null;
    try {
      return validatePublicUrl(raw);
    } catch {
      return null;
    }
  }

  setPublicUrl(raw: string | null): string | null {
    if (raw === null || raw.trim() === "") {
      this.deleteSetting("public_url");
      return null;
    }
    const normalized = validatePublicUrl(raw);
    this.setSetting("public_url", normalized);
    return normalized;
  }

  // ---------- History ----------

  recordHistory(input: {
    projectId?: string | null;
    pageId?: string | null;
    entityType: HistoryEvent["entityType"];
    entityId: string;
    action: string;
    actor?: string;
    actorType?: ActorType;
    summary: string;
    payload?: Record<string, unknown> | null;
  }): HistoryEvent {
    const id = makeId("evt");
    const createdAt = nowIso();
    const { actor, actorType } = resolveDbActor(input.actor, input.actorType);
    const payloadJson = input.payload ? JSON.stringify(input.payload) : null;

    this.db
      .prepare(
        `INSERT INTO history_events
         (id, project_id, page_id, entity_type, entity_id, action, actor, actor_type, summary, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId ?? null,
        input.pageId ?? null,
        input.entityType,
        input.entityId,
        input.action,
        actor,
        actorType,
        input.summary,
        payloadJson,
        createdAt
      );

    return {
      id,
      projectId: input.projectId ?? null,
      pageId: input.pageId ?? null,
      entityType: input.entityType,
      entityId: input.entityId,
      action: input.action,
      actor,
      actorType,
      summary: input.summary,
      payload: input.payload ?? null,
      createdAt,
    };
  }

  listHistory(opts?: { projectId?: string; pageId?: string; limit?: number }): HistoryEvent[] {
    const limit = Math.max(1, Math.min(500, opts?.limit ?? 100));
    let rows: Record<string, unknown>[];
    if (opts?.pageId) {
      rows = this.db
        .prepare(`SELECT * FROM history_events WHERE page_id = ? ORDER BY created_at DESC LIMIT ?`)
        .all(opts.pageId, limit) as Record<string, unknown>[];
    } else if (opts?.projectId) {
      rows = this.db
        .prepare(`SELECT * FROM history_events WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`)
        .all(opts.projectId, limit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare(`SELECT * FROM history_events ORDER BY created_at DESC LIMIT ?`)
        .all(limit) as Record<string, unknown>[];
    }
    return rows.map((r) => ({
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      pageId: r.page_id ? String(r.page_id) : null,
      entityType: String(r.entity_type) as HistoryEvent["entityType"],
      entityId: String(r.entity_id),
      action: String(r.action),
      actor: String(r.actor),
      actorType: String(r.actor_type) as ActorType,
      summary: String(r.summary),
      payload: r.payload_json ? JSON.parse(String(r.payload_json)) : null,
      createdAt: String(r.created_at),
    }));
  }

  // ---------- Projects ----------

  private mapProject(row: Record<string, unknown>): Project {
    return {
      id: String(row.id),
      slug: String(row.slug),
      name: String(row.name),
      repoPath: row.repo_path ? String(row.repo_path) : null,
      description: row.description ? String(row.description) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      pageCount: row.page_count !== undefined ? Number(row.page_count) : undefined,
      openCommentCount: row.open_comment_count !== undefined ? Number(row.open_comment_count) : undefined,
    };
  }

  listProjects(): Project[] {
    const rows = this.db
      .prepare(
        `SELECT p.*,
          (SELECT COUNT(*) FROM pages pg WHERE pg.project_id = p.id AND pg.archived_at IS NULL) AS page_count,
          (SELECT COUNT(*) FROM comments c JOIN pages pg ON pg.id = c.page_id WHERE pg.project_id = p.id AND pg.archived_at IS NULL AND c.status = 'open') AS open_comment_count
         FROM projects p
         ORDER BY p.updated_at DESC, p.name ASC`
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  getProject(idOrSlug: string): Project | null {
    const key = idOrSlug.trim();
    const row = this.db
      .prepare(
        `SELECT p.*,
          (SELECT COUNT(*) FROM pages pg WHERE pg.project_id = p.id AND pg.archived_at IS NULL) AS page_count,
          (SELECT COUNT(*) FROM comments c JOIN pages pg ON pg.id = c.page_id WHERE pg.project_id = p.id AND pg.archived_at IS NULL AND c.status = 'open') AS open_comment_count
         FROM projects p
         WHERE p.id = ? OR p.slug = ?
         ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END
         LIMIT 1`
      )
      .get(key, key, key) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  getProjectByRepoPath(repoPath: string): Project | null {
    const normalized = path.resolve(repoPath);
    const row = this.db
      .prepare(
        `SELECT p.*,
          (SELECT COUNT(*) FROM pages pg WHERE pg.project_id = p.id AND pg.archived_at IS NULL) AS page_count,
          (SELECT COUNT(*) FROM comments c JOIN pages pg ON pg.id = c.page_id WHERE pg.project_id = p.id AND pg.archived_at IS NULL AND c.status = 'open') AS open_comment_count
         FROM projects p
         WHERE p.repo_path = ?`
      )
      .get(normalized) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  ensureProject(input: {
    name: string;
    slug?: string;
    repoPath?: string | null;
    description?: string | null;
    actor?: string;
    actorType?: ActorType;
  }): Project {
    const normalizedRepoPath = input.repoPath ? path.resolve(input.repoPath) : null;

    // 1. If a canonical repoPath is supplied, match by repoPath first so two unrelated repos
    //    with the same basename (e.g. /a/dashboard vs /b/dashboard) never collide!
    if (normalizedRepoPath) {
      const byRepo = this.getProjectByRepoPath(normalizedRepoPath);
      if (byRepo) {
        if (input.description && input.description !== byRepo.description) {
          return this.updateProject(byRepo.id, {
            description: input.description,
            actor: input.actor,
            actorType: input.actorType,
          })!;
        }
        return byRepo;
      }
    }

    const rawKey = (input.slug || input.name).trim();
    const baseSlug = slugify(rawKey);
    let slug = baseSlug;
    let displayName = input.name.trim();
    const existing = this.getProject(rawKey) || this.getProject(baseSlug);

    if (existing) {
      // Reuse existing project if no repoPath conflict exists
      if (!normalizedRepoPath || !existing.repoPath || path.resolve(existing.repoPath) === normalizedRepoPath) {
        const needsUpdate =
          (normalizedRepoPath && normalizedRepoPath !== existing.repoPath) ||
          (input.description && input.description !== existing.description);
        if (needsUpdate) {
          return this.updateProject(existing.id, {
            repoPath: normalizedRepoPath ?? existing.repoPath,
            description: input.description ?? existing.description,
            actor: input.actor,
            actorType: input.actorType,
          })!;
        }
        return existing;
      }

      // Slug collision with a DIFFERENT repository path -> disambiguate cleanly!
      const suffix = crypto.createHash("sha256").update(normalizedRepoPath).digest("hex").slice(0, 6);
      const parentName = path.basename(path.dirname(normalizedRepoPath));
      slug = `${baseSlug}-${suffix}`;
      if (parentName && parentName !== "/" && !displayName.includes("/")) {
        displayName = `${parentName}/${displayName}`;
      }
      const disambiguatedExisting = this.getProject(slug);
      if (disambiguatedExisting) return disambiguatedExisting;
    }

    const id = makeId("proj");
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO projects (id, slug, name, repo_path, description, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, slug, displayName, normalizedRepoPath, input.description ?? null, ts, ts);

    this.recordHistory({
      projectId: id,
      entityType: "project",
      entityId: id,
      action: "created",
      actor: input.actor,
      actorType: input.actorType,
      summary: `Created project "${displayName}"`,
      payload: { slug, repoPath: normalizedRepoPath },
    });

    return this.getProject(id)!;
  }

  updateProject(
    idOrSlug: string,
    patch: {
      name?: string;
      repoPath?: string | null;
      description?: string | null;
      actor?: string;
      actorType?: ActorType;
    }
  ): Project | null {
    const existing = this.getProject(idOrSlug);
    if (!existing) return null;
    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    const repoPath = patch.repoPath !== undefined ? patch.repoPath : existing.repoPath;
    const description = patch.description !== undefined ? patch.description : existing.description;
    const ts = nowIso();

    this.db
      .prepare(`UPDATE projects SET name = ?, repo_path = ?, description = ?, updated_at = ? WHERE id = ?`)
      .run(name, repoPath, description, ts, existing.id);

    this.recordHistory({
      projectId: existing.id,
      entityType: "project",
      entityId: existing.id,
      action: "updated",
      actor: patch.actor,
      actorType: patch.actorType,
      summary: `Updated project "${name}"`,
      payload: { name, repoPath, description },
    });

    return this.getProject(existing.id);
  }

  deleteProject(idOrSlug: string, actor?: string, actorType?: ActorType): boolean {
    const existing = this.getProject(idOrSlug);
    if (!existing) return false;
    const resolved = resolveDbActor(actor, actorType);
    if (resolved.actorType !== "human") {
      const humanHit = this.db
        .prepare(
          `SELECT 1 FROM comments c
           JOIN pages pg ON pg.id = c.page_id
           WHERE pg.project_id = ?
             AND (c.author_type = 'human'
               OR EXISTS (SELECT 1 FROM comment_replies r WHERE r.comment_id = c.id AND r.author_type = 'human'))
           LIMIT 1`
        )
        .get(existing.id);
      if (humanHit) {
        throw new DbError(
          403,
          `Cannot delete project "${existing.name}" because it contains human feedback. Archive pages individually instead or ask a human to delete the project.`
        );
      }
    }
    this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(existing.id);
    this.recordHistory({
      projectId: existing.id,
      entityType: "project",
      entityId: existing.id,
      action: "deleted",
      actor: resolved.actor,
      actorType: resolved.actorType,
      summary: `Deleted project "${existing.name}"`,
      payload: { slug: existing.slug },
    });
    return true;
  }

  // ---------- Pages & Subpages ----------

  private buildPagePaths(rows: Record<string, unknown>[]): Page[] {
    const byId = new Map<string, Record<string, unknown>>();
    for (const r of rows) byId.set(String(r.id), r);

    const pathCache = new Map<string, string>();
    const computePath = (id: string, seen = new Set<string>()): string => {
      if (pathCache.has(id)) return pathCache.get(id)!;
      const row = byId.get(id);
      if (!row) return "";
      if (seen.has(id)) return String(row.slug);
      seen.add(id);
      const parentId = row.parent_id ? String(row.parent_id) : null;
      const p = parentId && byId.has(parentId) ? `${computePath(parentId, seen)}/${String(row.slug)}` : String(row.slug);
      pathCache.set(id, p);
      return p;
    };

    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      parentId: r.parent_id ? String(r.parent_id) : null,
      slug: String(r.slug),
      path: computePath(String(r.id)),
      title: String(r.title),
      description: r.description ? String(r.description) : null,
      sortOrder: Number(r.sort_order ?? 0),
      archivedAt: r.archived_at ? String(r.archived_at) : null,
      archivedBy: r.archived_by ? String(r.archived_by) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      openCommentCount: r.open_comment_count !== undefined ? Number(r.open_comment_count) : undefined,
      itemCount: r.item_count !== undefined ? Number(r.item_count) : undefined,
    }));
  }

  listPages(projectId: string, opts?: { includeArchived?: boolean; onlyArchived?: boolean }): Page[] {
    const allRows = this.db
      .prepare(
        `SELECT pg.*,
          (SELECT COUNT(*) FROM comments c WHERE c.page_id = pg.id AND c.status = 'open') AS open_comment_count,
          (SELECT COUNT(*) FROM items i WHERE i.page_id = pg.id AND i.archived_at IS NULL) AS item_count
         FROM pages pg
         WHERE pg.project_id = ?
         ORDER BY pg.updated_at DESC, pg.created_at DESC`
      )
      .all(projectId) as Record<string, unknown>[];
    const allBuilt = this.buildPagePaths(allRows);
    if (opts?.onlyArchived) return allBuilt.filter((p) => Boolean(p.archivedAt));
    if (opts?.includeArchived) return allBuilt;
    return allBuilt.filter((p) => !p.archivedAt);
  }

  getWorkspaceTree(opts?: { includeArchived?: boolean }): WorkspaceTree {
    const projects = this.listProjects();
    return {
      projects: projects.map((proj) => {
        const all = this.listPages(proj.id, { includeArchived: true });
        const pages = all.filter((p) => !p.archivedAt);
        const archivedPages = all.filter((p) => Boolean(p.archivedAt));
        return {
          ...proj,
          pages,
          ...(opts?.includeArchived || archivedPages.length > 0 ? { archivedPages } : {}),
        };
      }),
    };
  }

  getPageById(pageId: string): Page | null {
    const row = this.db.prepare(`SELECT project_id FROM pages WHERE id = ?`).get(pageId) as
      | { project_id: string }
      | undefined;
    if (!row) return null;
    const pages = this.listPages(row.project_id, { includeArchived: true });
    return pages.find((p) => p.id === pageId) || null;
  }

  assertPageActive(page: Page | null, pageIdForMsg?: string): Page {
    if (!page) throw new DbError(404, `Page not found${pageIdForMsg ? `: ${pageIdForMsg}` : ""}`);
    if (page.archivedAt) {
      throw new DbError(
        409,
        `Page "${page.title}" (${page.slug}) is archived. Restore it first or target a different page.`
      );
    }
    return page;
  }

  resolvePage(
    projectIdOrSlug: string,
    pageIdOrPath: string,
    opts?: { includeArchived?: boolean }
  ): { project: Project; page: Page } | null {
    const project = this.getProject(projectIdOrSlug);
    if (!project) return null;
    const pages = this.listPages(project.id, { includeArchived: opts?.includeArchived });
    const cleaned = pageIdOrPath.trim().replace(/^\/+|\/+$/g, "");
    const exact =
      pages.find((p) => p.id === cleaned) ||
      pages.find((p) => p.path === cleaned);
    if (exact) return { project, page: exact };
    const slugMatches = pages.filter((p) => p.slug === cleaned);
    if (slugMatches.length > 1) {
      throw new Error(
        `Ambiguous page "${cleaned}": matches multiple pages (${slugMatches.map((p) => p.path).join(", ")}). Pass the full path.`
      );
    }
    const page = slugMatches[0];
    if (!page) return null;
    return { project, page };
  }

  ensurePage(input: {
    projectId: string;
    title: string;
    slug?: string;
    parentId?: string | null;
    description?: string | null;
    actor?: string;
    actorType?: ActorType;
  }): Page {
    const allPages = this.listPages(input.projectId, { includeArchived: true });
    const activePages = allPages.filter((p) => !p.archivedAt);
    const parentId = input.parentId ?? null;
    if (parentId) {
      const parent = activePages.find((p) => p.id === parentId);
      if (!parent) {
        const archivedParent = allPages.find((p) => p.id === parentId && p.archivedAt);
        if (archivedParent) {
          throw new DbError(409, `Parent page "${archivedParent.title}" is archived. Restore it first.`);
        }
        throw new Error(`Parent page ${parentId} does not belong to project ${input.projectId}`);
      }
    }
    const rawInput = (input.slug || input.title).trim();
    const rawSlug = rawInput.replace(/\//g, "-");
    const slug = slugify(rawSlug);
    if (parentId === null) {
      const archivedById = allPages.find((p) => p.id === rawInput && p.archivedAt);
      if (archivedById) {
        throw new DbError(
          409,
          `Page "${archivedById.title}" (${archivedById.id}) is archived. Restore it first before uploading.`
        );
      }
    }
    const existing =
      (parentId === null ? activePages.find((p) => p.id === rawInput) : undefined) ||
      activePages.find((p) => (p.parentId ?? null) === parentId && p.slug === slug);
    if (existing) {
      if (input.description && input.description !== existing.description) {
        return this.updatePage(existing.id, {
          description: input.description,
          actor: input.actor,
          actorType: input.actorType,
        })!;
      }
      return existing;
    }

    const id = makeId("page");
    const ts = nowIso();
    const maxSortRow = this.db
      .prepare(`SELECT COALESCE(MAX(sort_order), -1) AS m FROM pages WHERE project_id = ? AND COALESCE(parent_id, '') = COALESCE(?, '') AND archived_at IS NULL`)
      .get(input.projectId, parentId) as { m: number };
    const sortOrder = Number(maxSortRow.m) + 1;

    this.db
      .prepare(
        `INSERT INTO pages (id, project_id, parent_id, slug, title, description, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.projectId, parentId, slug, input.title.trim(), input.description ?? null, sortOrder, ts, ts);

    this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, input.projectId);

    this.recordHistory({
      projectId: input.projectId,
      pageId: id,
      entityType: "page",
      entityId: id,
      action: "created",
      actor: input.actor,
      actorType: input.actorType,
      summary: `Created page "${input.title.trim()}"`,
      payload: { slug, parentId },
    });

    return this.getPageById(id)!;
  }

  updatePage(
    pageId: string,
    patch: {
      title?: string;
      description?: string | null;
      parentId?: string | null;
      actor?: string;
      actorType?: ActorType;
    }
  ): Page | null {
    const existing = this.getPageById(pageId);
    if (!existing) return null;
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    const description = patch.description !== undefined ? patch.description : existing.description;
    const parentId = patch.parentId !== undefined ? patch.parentId : existing.parentId;
    if (parentId !== null && parentId !== existing.parentId) {
      if (parentId === existing.id) {
        throw new Error("A page cannot be its own parent");
      }
      const projectPages = this.listPages(existing.projectId);
      const byId = new Map(projectPages.map((p) => [p.id, p]));
      const targetParent = byId.get(parentId);
      if (!targetParent) {
        throw new Error(`Parent page ${parentId} does not belong to project ${existing.projectId}`);
      }
      let cur: Page | undefined = targetParent;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        if (cur.id === existing.id) {
          throw new Error("Circular page hierarchy is not allowed");
        }
        seen.add(cur.id);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
    }
    const ts = nowIso();

    this.db
      .prepare(`UPDATE pages SET title = ?, description = ?, parent_id = ?, updated_at = ? WHERE id = ?`)
      .run(title, description, parentId, ts, existing.id);

    this.recordHistory({
      projectId: existing.projectId,
      pageId: existing.id,
      entityType: "page",
      entityId: existing.id,
      action: "updated",
      actor: patch.actor,
      actorType: patch.actorType,
      summary: `Updated page "${title}"`,
      payload: { title, description, parentId },
    });

    return this.getPageById(existing.id);
  }

  archivePage(pageId: string, actor?: string, actorType?: ActorType): Page | null {
    const existing = this.getPageById(pageId);
    if (!existing) return null;
    if (existing.archivedAt) return existing;
    const resolved = resolveDbActor(actor, actorType);
    const ts = nowIso();
    // Archive this page and any active descendant subpages so nothing is orphaned
    const allPages = this.listPages(existing.projectId, { includeArchived: true });
    const toArchive = new Set<string>([existing.id]);
    let added = true;
    while (added) {
      added = false;
      for (const p of allPages) {
        if (!p.archivedAt && p.parentId && toArchive.has(p.parentId) && !toArchive.has(p.id)) {
          toArchive.add(p.id);
          added = true;
        }
      }
    }
    const stmt = this.db.prepare(
      `UPDATE pages SET archived_at = ?, archived_by = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL`
    );
    for (const id of toArchive) {
      stmt.run(ts, resolved.actor, ts, id);
    }
    this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, existing.projectId);
    this.recordHistory({
      projectId: existing.projectId,
      pageId: existing.id,
      entityType: "page",
      entityId: existing.id,
      action: "archived",
      actor: resolved.actor,
      actorType: resolved.actorType,
      summary: `Archived page "${existing.title}"`,
      payload: { path: existing.path, archivedCount: toArchive.size },
    });
    return this.getPageById(existing.id);
  }

  restorePage(
    pageId: string,
    opts?: { slug?: string; actor?: string; actorType?: ActorType }
  ): { page: Page; renamedSlug?: string } | null {
    const existing = this.getPageById(pageId);
    if (!existing) return null;
    if (!existing.archivedAt) return { page: existing };
    const resolved = resolveDbActor(opts?.actor, opts?.actorType);
    const ts = nowIso();

    // If parent is archived, reparent to root (null) or fail? Reparenting to root if parent is archived keeps it accessible.
    let nextParentId = existing.parentId;
    if (nextParentId) {
      const parent = this.getPageById(nextParentId);
      if (!parent || parent.archivedAt) {
        nextParentId = null;
      }
    }

    const activeSiblings = this.listPages(existing.projectId).filter(
      (p) => (p.parentId ?? null) === (nextParentId ?? null)
    );
    const activeSlugs = new Set(activeSiblings.map((p) => p.slug));
    const desiredSlug = opts?.slug ? slugify(opts.slug) : existing.slug;
    let finalSlug = desiredSlug;
    let renamedSlug: string | undefined;
    if (activeSlugs.has(finalSlug)) {
      if (opts?.slug) {
        throw new DbError(409, `Active page with slug "${finalSlug}" already exists in this project`);
      }
      let suffix = 2;
      finalSlug = `${desiredSlug}-restored`;
      while (activeSlugs.has(finalSlug)) {
        finalSlug = `${desiredSlug}-restored-${suffix++}`;
      }
      renamedSlug = finalSlug;
    }

    this.db
      .prepare(
        `UPDATE pages SET parent_id = ?, slug = ?, archived_at = NULL, archived_by = NULL, updated_at = ? WHERE id = ?`
      )
      .run(nextParentId, finalSlug, ts, existing.id);
    this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, existing.projectId);

    this.recordHistory({
      projectId: existing.projectId,
      pageId: existing.id,
      entityType: "page",
      entityId: existing.id,
      action: "restored",
      actor: resolved.actor,
      actorType: resolved.actorType,
      summary: `Restored page "${existing.title}"${renamedSlug ? ` as "${renamedSlug}"` : ""}`,
      payload: { previousSlug: existing.slug, slug: finalSlug, renamedSlug: renamedSlug ?? null },
    });

    return { page: this.getPageById(existing.id)!, ...(renamedSlug ? { renamedSlug } : {}) };
  }

  permanentlyDeletePage(pageId: string, actor?: string, actorType?: ActorType): boolean {
    const existing = this.getPageById(pageId);
    if (!existing) return false;
    if (!existing.archivedAt) {
      throw new DbError(
        409,
        `Page "${existing.title}" must be archived before permanent deletion.`
      );
    }
    const resolved = resolveDbActor(actor, actorType);
    if (resolved.actorType !== "human") {
      const humanHit = this.db
        .prepare(
          `SELECT 1 FROM comments c
           WHERE c.page_id = ?
             AND (c.author_type = 'human'
               OR EXISTS (SELECT 1 FROM comment_replies r WHERE r.comment_id = c.id AND r.author_type = 'human'))
           LIMIT 1`
        )
        .get(existing.id);
      if (humanHit) {
        throw new DbError(
          403,
          `Cannot permanently delete archived page "${existing.title}" because it contains human feedback. Keep it archived or ask a human to permanently delete it.`
        );
      }
    }
    this.db.prepare(`DELETE FROM pages WHERE id = ?`).run(existing.id);
    this.recordHistory({
      projectId: existing.projectId,
      pageId: existing.id,
      entityType: "page",
      entityId: existing.id,
      action: "permanently_deleted",
      actor: resolved.actor,
      actorType: resolved.actorType,
      summary: `Permanently deleted page "${existing.title}"`,
      payload: { path: existing.path },
    });
    return true;
  }

  deletePage(pageId: string, actor?: string, actorType?: ActorType): boolean {
    return Boolean(this.archivePage(pageId, actor, actorType));
  }

  // ---------- Sections ----------

  private mapSection(row: Record<string, unknown>): Section {
    return {
      id: String(row.id),
      pageId: String(row.page_id),
      slug: String(row.slug),
      title: String(row.title),
      description: row.description ? String(row.description) : null,
      color: String(row.color || "#2563EB"),
      x: Number(row.x),
      y: Number(row.y),
      width: Number(row.width),
      height: Number(row.height),
      columnIndex: row.column_index != null ? Number(row.column_index) : null,
      columnOrder: row.column_order != null ? Number(row.column_order) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listSections(pageId: string): Section[] {
    const rows = this.db
      .prepare(`SELECT * FROM sections WHERE page_id = ? ORDER BY y ASC, x ASC, created_at ASC, rowid ASC`)
      .all(pageId) as Record<string, unknown>[];
    return rows.map((r) => this.mapSection(r));
  }

  getSection(sectionId: string): Section | null {
    const row = this.db.prepare(`SELECT * FROM sections WHERE id = ?`).get(sectionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSection(row) : null;
  }

  findSectionByNameOrSlug(pageId: string, nameOrSlug: string): Section | null {
    const trimmed = nameOrSlug.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    const targetSlug = slugify(trimmed);
    const sections = this.listSections(pageId);
    return (
      sections.find((s) => s.id === trimmed) ||
      sections.find((s) => s.slug === targetSlug) ||
      sections.find((s) => s.title.trim().toLowerCase() === lower) ||
      sections.find((s) => slugify(s.title) === targetSlug) ||
      null
    );
  }

  ensureSection(input: {
    pageId: string;
    title: string;
    slug?: string;
    description?: string | null;
    color?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    columnIndex?: number | null;
    columnOrder?: number | null;
    actor?: string;
    actorType?: ActorType;
  }): Section {
    const page = this.assertPageActive(this.getPageById(input.pageId), input.pageId);
    const slug = slugify(input.slug || input.title);
    const existingSections = this.listSections(input.pageId);
    const existing = this.findSectionByNameOrSlug(input.pageId, input.slug || input.title);
    const nextOrderInCol = (colIdx: number, excludeId?: string): number => {
      const orders = existingSections
        .filter((s) => s.id !== excludeId && s.columnIndex === colIdx && s.columnOrder != null)
        .map((s) => s.columnOrder!);
      return orders.length > 0 ? Math.max(...orders) + 1 : 0;
    };

    if (existing) {
      // Preserve existing geometry and columnOrder unless explicitly provided (or moving to a new column)
      const colIdxChanged =
        input.columnIndex !== undefined && input.columnIndex !== (existing.columnIndex ?? null);
      const colOrdChanged =
        input.columnOrder !== undefined && input.columnOrder !== (existing.columnOrder ?? null);
      if (colIdxChanged || colOrdChanged) {
        const ts = nowIso();
        const nextColIdx = input.columnIndex !== undefined ? input.columnIndex : (existing.columnIndex ?? null);
        const nextColOrd =
          input.columnOrder !== undefined
            ? input.columnOrder
            : colIdxChanged && nextColIdx !== null
              ? nextOrderInCol(nextColIdx, existing.id)
              : (existing.columnOrder ?? null);
        this.db
          .prepare(`UPDATE sections SET column_index = ?, column_order = ?, updated_at = ? WHERE id = ?`)
          .run(nextColIdx, nextColOrd, ts, existing.id);
        return this.getSection(existing.id)!;
      }
      return existing;
    }

    const palette = ["#2563EB", "#7C3AED", "#0D9488", "#D97706", "#DB2777", "#4F46E5"];
    const color = input.color || palette[existingSections.length % palette.length];
    const resolvedColumnOrder =
      input.columnOrder !== undefined
        ? input.columnOrder
        : input.columnIndex !== undefined && input.columnIndex !== null
          ? nextOrderInCol(input.columnIndex)
          : null;

    // Place below existing sections and unsectioned items if coordinates not specified
    let defaultY = 80;
    const bottoms: number[] = existingSections.map((s) => s.y + s.height);
    for (const item of this.listItems(input.pageId)) {
      if (!item.sectionId) bottoms.push(item.y + item.height + 76);
    }
    if (bottoms.length > 0) {
      defaultY = Math.max(...bottoms) + 120;
    }

    const id = makeId("sec");
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO sections (id, page_id, slug, title, description, color, x, y, width, height, column_index, column_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.pageId,
        slug,
        input.title.trim(),
        input.description ?? null,
        color,
        input.x ?? 80,
        input.y ?? defaultY,
        input.width ?? 960,
        input.height ?? 560,
        input.columnIndex ?? null,
        resolvedColumnOrder,
        ts,
        ts
      );

    this.recordHistory({
      projectId: page.projectId,
      pageId: page.id,
      entityType: "section",
      entityId: id,
      action: "created",
      actor: input.actor,
      actorType: input.actorType,
      summary: `Created section "${input.title.trim()}"`,
      payload: { slug, color },
    });

    return this.getSection(id)!;
  }

  updateSection(
    sectionId: string,
    patch: {
      title?: string;
      description?: string | null;
      color?: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      columnIndex?: number | null;
      columnOrder?: number | null;
      moveChildrenBy?: { dx: number; dy: number };
      actor?: string;
      actorType?: ActorType;
      silentHistory?: boolean;
    }
  ): Section | null {
    const existing = this.getSection(sectionId);
    if (!existing) return null;
    const page = this.getPageById(existing.pageId);
    const ts = nowIso();
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    const description = patch.description !== undefined ? patch.description : existing.description;
    const color = patch.color !== undefined ? patch.color : existing.color;
    const x = patch.x !== undefined ? patch.x : existing.x;
    const y = patch.y !== undefined ? patch.y : existing.y;
    const width = patch.width !== undefined ? Math.max(240, patch.width) : existing.width;
    const height = patch.height !== undefined ? Math.max(180, patch.height) : existing.height;
    const columnIndex = patch.columnIndex !== undefined ? patch.columnIndex : (existing.columnIndex ?? null);
    const columnOrder = patch.columnOrder !== undefined ? patch.columnOrder : (existing.columnOrder ?? null);

    this.db
      .prepare(
        `UPDATE sections SET title = ?, description = ?, color = ?, x = ?, y = ?, width = ?, height = ?, column_index = ?, column_order = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(title, description, color, x, y, width, height, columnIndex, columnOrder, ts, existing.id);

    if (patch.moveChildrenBy && (patch.moveChildrenBy.dx !== 0 || patch.moveChildrenBy.dy !== 0)) {
      this.db
        .prepare(`UPDATE items SET x = x + ?, y = y + ?, updated_at = ? WHERE section_id = ? AND archived_at IS NULL`)
        .run(patch.moveChildrenBy.dx, patch.moveChildrenBy.dy, ts, existing.id);
    }

    if (!patch.silentHistory) {
      const action = patch.x !== undefined || patch.y !== undefined ? "moved" : "updated";
      this.recordHistory({
        projectId: page?.projectId ?? null,
        pageId: existing.pageId,
        entityType: "section",
        entityId: existing.id,
        action,
        actor: patch.actor,
        actorType: patch.actorType,
        summary: action === "moved" ? `Moved section "${title}"` : `Updated section "${title}"`,
        payload: { x, y, width, height, title },
      });
    }

    return this.getSection(existing.id);
  }

  deleteSection(sectionId: string, actor?: string, actorType?: ActorType): boolean {
    const existing = this.getSection(sectionId);
    if (!existing) return false;
    const activeReferrers = this.listItems(existing.pageId).filter(
      (other) =>
        other.kind === "reference" &&
        other.refSectionId === existing.id &&
        !other.refItemId &&
        !other.refSlotKey
    );
    if (activeReferrers.length > 0) {
      const labels = activeReferrers.map((r) => r.slotKey || r.title).join(", ");
      throw new Error(
        `Cannot delete section "${existing.title}" because active reference(s) still target it: ${labels}. Delete, archive, or retarget those references first.`
      );
    }
    const page = this.getPageById(existing.pageId);
    this.db.prepare(`UPDATE items SET ref_section_id = NULL WHERE ref_section_id = ?`).run(existing.id);
    this.db.prepare(`DELETE FROM sections WHERE id = ?`).run(existing.id);
    this.recordHistory({
      projectId: page?.projectId ?? null,
      pageId: existing.pageId,
      entityType: "section",
      entityId: existing.id,
      action: "deleted",
      actor,
      actorType,
      summary: `Deleted section "${existing.title}"`,
    });
    return true;
  }

  // ---------- Items & Revisions ----------

  private mapRevision(row: Record<string, unknown>): ItemRevision {
    const filename = String(row.asset_filename);
    return {
      id: String(row.id),
      itemId: String(row.item_id),
      version: Number(row.version),
      assetFilename: filename,
      assetUrl: `/media/${filename}`,
      contentHash: row.content_hash ? String(row.content_hash) : null,
      mimeType: String(row.mime_type),
      byteSize: Number(row.byte_size),
      naturalWidth: Number(row.natural_width),
      naturalHeight: Number(row.natural_height),
      label: row.label ? String(row.label) : null,
      commitSha: row.commit_sha ? String(row.commit_sha) : null,
      uploadedBy: String(row.uploaded_by),
      createdAt: String(row.created_at),
    };
  }

  listItems(pageId: string, opts?: { includeArchived?: boolean }): CanvasItem[] {
    const sql = opts?.includeArchived
      ? `SELECT * FROM items WHERE page_id = ? ORDER BY created_at ASC, rowid ASC`
      : `SELECT * FROM items WHERE page_id = ? AND archived_at IS NULL ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(pageId) as Record<string, unknown>[];
    if (!rows.length) return [];

    const revRows = this.db
      .prepare(
        `SELECT r.* FROM item_revisions r
         JOIN items i ON i.id = r.item_id
         WHERE i.page_id = ?
         ORDER BY r.version ASC`
      )
      .all(pageId) as Record<string, unknown>[];

    const revMap = new Map<string, ItemRevision[]>();
    for (const r of revRows) {
      const rev = this.mapRevision(r);
      const list = revMap.get(rev.itemId) || [];
      list.push(rev);
      revMap.set(rev.itemId, list);
    }

    const sectionTitleById = new Map<string, string>();
    for (const sec of this.listSections(pageId)) {
      sectionTitleById.set(sec.id, sec.title);
    }

    return rows.map((r) => {
      const refSectionId = r.ref_section_id ? String(r.ref_section_id) : null;
      return {
        id: String(r.id),
        pageId: String(r.page_id),
        sectionId: r.section_id ? String(r.section_id) : null,
        slotKey: r.slot_key ? String(r.slot_key) : null,
        kind: String(r.kind) as ItemKind,
        title: String(r.title),
        caption: r.caption ? String(r.caption) : null,
        sourcePath: r.source_path ? String(r.source_path) : null,
        badge: r.badge ? String(r.badge) : null,
        pairGroup: r.pair_group ? String(r.pair_group) : null,
        x: Number(r.x),
        y: Number(r.y),
        width: Number(r.width),
        height: Number(r.height),
        currentRevisionId: r.current_revision_id ? String(r.current_revision_id) : null,
        noteBody: r.note_body ? String(r.note_body) : null,
        noteColor: r.note_color ? String(r.note_color) : null,
        refItemId: r.ref_item_id ? String(r.ref_item_id) : null,
        refSlotKey: r.ref_slot_key ? String(r.ref_slot_key) : null,
        refSectionId,
        refSectionTitle: refSectionId ? (sectionTitleById.get(refSectionId) ?? null) : null,
        archivedAt: r.archived_at ? String(r.archived_at) : null,
        archivedBy: r.archived_by ? String(r.archived_by) : null,
        archivedReason: r.archived_reason ? String(r.archived_reason) : null,
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        revisions: revMap.get(String(r.id)) || [],
      };
    });
  }

  getItem(itemId: string): CanvasItem | null {
    const row = this.db.prepare(`SELECT page_id FROM items WHERE id = ?`).get(itemId) as
      | { page_id: string }
      | undefined;
    if (!row) return null;
    return this.listItems(row.page_id, { includeArchived: true }).find((i) => i.id === itemId) || null;
  }

  getItemBySlot(pageId: string, slotKey: string): CanvasItem | null {
    const trimmed = slotKey.trim();
    if (!trimmed) return null;
    const exactRow = this.db
      .prepare(`SELECT id FROM items WHERE page_id = ? AND slot_key = ?`)
      .get(pageId, trimmed) as { id: string } | undefined;
    if (exactRow) return this.getItem(exactRow.id);
    const candidates = this.db
      .prepare(`SELECT id, slot_key FROM items WHERE page_id = ? AND slot_key IS NOT NULL`)
      .all(pageId) as Array<{ id: string; slot_key: string }>;
    const legacy = candidates.find((r) => r.slot_key.trim() === trimmed);
    return legacy ? this.getItem(legacy.id) : null;
  }

  saveAssetFile(buffer: Buffer, ext: string): { filename: string; contentHash: string } {
    const contentHash = crypto.createHash("sha256").update(buffer).digest("hex");
    const unique = crypto.randomBytes(4).toString("hex");
    const safeExt = ext.startsWith(".") ? ext : `.${ext}`;
    const filename = `${contentHash.slice(0, 12)}-${unique}${safeExt}`;
    const dest = path.join(this.config.assetsDir, filename);
    fs.writeFileSync(dest, buffer, { mode: 0o600 });
    return { filename, contentHash };
  }

  createOrUpdateImageItem(input: {
    pageId: string;
    sectionId?: string | null;
    slotKey?: string | null;
    replaceItemId?: string | null;
    title: string;
    caption?: string | null;
    sourcePath?: string | null;
    badge?: string | null;
    pairGroup?: string | null;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    assetFilename: string;
    contentHash?: string | null;
    mimeType: string;
    byteSize: number;
    naturalWidth: number;
    naturalHeight: number;
    revisionLabel?: string | null;
    commitSha?: string | null;
    seedIfEmpty?: boolean;
    actor?: string;
    actorType?: ActorType;
  }): { item: CanvasItem; revision: ItemRevision; created: boolean; deduped?: boolean } {
    const page = this.assertPageActive(this.getPageById(input.pageId), input.pageId);
    if (
      input.width !== undefined &&
      input.height !== undefined &&
      input.naturalWidth > 0 &&
      input.naturalHeight > 0
    ) {
      const expectedH = Math.max(1, Math.round(input.width * (input.naturalHeight / input.naturalWidth)));
      const expectedW = Math.max(1, Math.round(input.height * (input.naturalWidth / input.naturalHeight)));
      if (Math.abs(input.height - expectedH) > 2 && Math.abs(input.width - expectedW) > 2) {
        throw new Error(
          `Image "${input.title}" explicit dimensions (${input.width}x${input.height}) do not match its natural aspect ratio (${input.naturalWidth}x${input.naturalHeight}, expected height ~${expectedH}).`
        );
      }
    }
    if (input.sectionId) {
      const sec = this.getSection(input.sectionId);
      if (!sec || sec.pageId !== input.pageId) {
        throw new Error(`Section ${input.sectionId} does not belong to page ${input.pageId}`);
      }
    }

    const actor = input.actor || "AI";
    const actorType: ActorType = input.actorType || "ai";
    const commitSha = normalizeCommitSha(input.commitSha);
    const ts = nowIso();

    const normalizedSlotKey = input.slotKey ? input.slotKey.trim() || null : null;
    let existing: CanvasItem | null = null;
    if (input.replaceItemId) {
      const candidate = this.getItem(input.replaceItemId);
      if (candidate && candidate.pageId !== input.pageId) {
        throw new Error(`Item ${input.replaceItemId} does not belong to page ${input.pageId}`);
      }
      existing = candidate;
    } else if (normalizedSlotKey) {
      existing = this.getItemBySlot(input.pageId, normalizedSlotKey);
    }

    if (existing) {
      if (existing.kind !== "image") {
        try {
          fs.unlinkSync(path.join(this.config.assetsDir, input.assetFilename));
        } catch {
          // ignore
        }
        throw new Error(
          `Slot "${existing.slotKey || existing.id}" already exists as kind "${existing.kind}" and cannot be updated as an image`
        );
      }
      if (input.seedIfEmpty) {
        // Slot already exists — skip re-seeding the initial "Before" revision (idempotent before/after upload)
        try {
          fs.unlinkSync(path.join(this.config.assetsDir, input.assetFilename));
        } catch {
          // ignore
        }
        const activeRev =
          existing.revisions.find((r) => r.id === existing!.currentRevisionId) ||
          existing.revisions[existing.revisions.length - 1];
        return { item: existing, revision: activeRev, created: false, deduped: true };
      }

      // Idempotency check: if re-uploading identical bytes to the active revision of this slot,
      // avoid creating redundant duplicate revisions!
      if (input.contentHash && existing.currentRevisionId) {
        const curRevRow = this.db
          .prepare(`SELECT content_hash, asset_filename FROM item_revisions WHERE id = ?`)
          .get(existing.currentRevisionId) as { content_hash?: string | null; asset_filename?: string } | undefined;
        const matchesHash =
          (curRevRow?.content_hash && curRevRow.content_hash === input.contentHash) ||
          (curRevRow?.asset_filename?.startsWith(`${input.contentHash.slice(0, 12)}-`));
        if (matchesHash) {
          // Remove redundant newly-written duplicate asset file on disk
          if (curRevRow?.asset_filename && curRevRow.asset_filename !== input.assetFilename) {
            try {
              fs.unlinkSync(path.join(this.config.assetsDir, input.assetFilename));
            } catch {
              // ignore
            }
          }
          // Still apply any non-null metadata updates (title/caption/sourcePath/badge/pairGroup/sectionId)
          // and unarchive if this slot had been archived previously
          const wasArchived = Boolean(existing.archivedAt);
          const normOpt = (v?: string | null): string | null => (v ? v : null);
          const nextTitle = (input.title || existing.title).trim();
          const nextCaption = input.caption !== undefined ? normOpt(input.caption) : existing.caption;
          const nextSourcePath = input.sourcePath !== undefined ? normOpt(input.sourcePath) : existing.sourcePath;
          const nextBadge = input.badge !== undefined ? normOpt(input.badge) : existing.badge;
          const nextPairGroup = input.pairGroup !== undefined ? normOpt(input.pairGroup) : existing.pairGroup;
          const nextSectionId = input.sectionId !== undefined ? input.sectionId : existing.sectionId;
          const dedupWidth =
            input.width !== undefined
              ? input.width
              : input.height !== undefined && input.naturalHeight > 0
                ? Math.max(1, Math.round(input.height * (input.naturalWidth / input.naturalHeight)))
                : null;
          const dedupHeight =
            input.height !== undefined
              ? input.height
              : input.width !== undefined && input.naturalWidth > 0
                ? Math.max(1, Math.round(input.width * (input.naturalHeight / input.naturalWidth)))
                : null;
          const metadataOrGeomChanged =
            wasArchived ||
            nextTitle !== existing.title ||
            nextCaption !== existing.caption ||
            nextSourcePath !== existing.sourcePath ||
            nextBadge !== existing.badge ||
            nextPairGroup !== existing.pairGroup ||
            nextSectionId !== existing.sectionId ||
            (input.x !== undefined && input.x !== existing.x) ||
            (input.y !== undefined && input.y !== existing.y) ||
            (dedupWidth !== null && dedupWidth !== existing.width) ||
            (dedupHeight !== null && dedupHeight !== existing.height);
          this.db
            .prepare(
              `UPDATE items
               SET title = ?, caption = ?, source_path = ?,
                   badge = ?, pair_group = ?,
                   section_id = ?,
                   x = COALESCE(?, x), y = COALESCE(?, y),
                   width = COALESCE(?, width), height = COALESCE(?, height),
                   archived_at = NULL, archived_by = NULL, archived_reason = NULL,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(
              nextTitle,
              nextCaption,
              nextSourcePath,
              nextBadge,
              nextPairGroup,
              nextSectionId,
              input.x ?? null,
              input.y ?? null,
              dedupWidth,
              dedupHeight,
              ts,
              existing.id
            );
          this.syncReferrersOnSectionMove(
            page.id,
            existing.id,
            existing.sectionId ?? null,
            nextSectionId ?? null,
            ts
          );
          if (wasArchived) {
            this.recordHistory({
              projectId: page.projectId,
              pageId: page.id,
              entityType: "item",
              entityId: existing.id,
              action: "unarchived",
              actor,
              actorType,
              summary: `Restored archived "${nextTitle}"`,
              payload: { slotKey: existing.slotKey },
            });
          }
          const updatedItem = this.getItem(existing.id)!;
          const activeRev =
            updatedItem.revisions.find((r) => r.id === updatedItem.currentRevisionId) ||
            updatedItem.revisions[updatedItem.revisions.length - 1];
          return { item: updatedItem, revision: activeRev, created: false, deduped: !metadataOrGeomChanged };
        }
      }

      const nextVersion =
        existing.revisions.reduce((m, r) => Math.max(m, r.version), 0) + 1;
      const revId = makeId("rev");
      this.db
        .prepare(
          `INSERT INTO item_revisions
           (id, item_id, version, asset_filename, content_hash, mime_type, byte_size, natural_width, natural_height, label, commit_sha, uploaded_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          revId,
          existing.id,
          nextVersion,
          input.assetFilename,
          input.contentHash ?? null,
          input.mimeType,
          input.byteSize,
          input.naturalWidth,
          input.naturalHeight,
          input.revisionLabel ?? null,
          commitSha,
          actor,
          ts
        );

      const display = computeDisplaySize(input.naturalWidth, input.naturalHeight);
      const aspect = input.naturalHeight / Math.max(1, input.naturalWidth);
      const newWidth =
        input.width ??
        (input.height !== undefined && input.naturalHeight > 0
          ? Math.max(1, Math.round(input.height * (input.naturalWidth / input.naturalHeight)))
          : existing.width > 0
            ? existing.width
            : display.width);
      const newHeight =
        input.height ??
        (input.naturalWidth > 0
          ? Math.max(1, Math.round(newWidth * aspect))
          : display.height);

      const normOpt = (v?: string | null): string | null => (v ? v : null);
      const nextCaption = input.caption !== undefined ? normOpt(input.caption) : existing.caption;
      const nextSourcePath = input.sourcePath !== undefined ? normOpt(input.sourcePath) : existing.sourcePath;
      const nextBadge = input.badge !== undefined ? normOpt(input.badge) : existing.badge;
      const nextPairGroup = input.pairGroup !== undefined ? normOpt(input.pairGroup) : existing.pairGroup;
      const nextSectionId = input.sectionId !== undefined ? input.sectionId : existing.sectionId;

      this.db
        .prepare(
          `UPDATE items
           SET title = ?, caption = ?, source_path = ?,
               badge = ?, pair_group = ?,
               section_id = ?,
               x = COALESCE(?, x), y = COALESCE(?, y),
               width = ?, height = ?, current_revision_id = ?,
               archived_at = NULL, archived_by = NULL, archived_reason = NULL,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          (input.title || existing.title).trim(),
          nextCaption,
          nextSourcePath,
          nextBadge,
          nextPairGroup,
          nextSectionId,
          input.x ?? null,
          input.y ?? null,
          newWidth,
          newHeight,
          revId,
          ts,
          existing.id
        );

      this.syncReferrersOnSectionMove(
        page.id,
        existing.id,
        existing.sectionId ?? null,
        nextSectionId ?? null,
        ts
      );

      this.db.prepare(`UPDATE pages SET updated_at = ? WHERE id = ?`).run(ts, page.id);
      this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, page.projectId);

      // Mark any non-stale outcomes/verifications referencing this evidence item as stale
      this.markEvidenceOutcomesStaleForItem(existing.id, revId, "Evidence slot received a newer revision", ts);

      this.recordHistory({
        projectId: page.projectId,
        pageId: page.id,
        entityType: "revision",
        entityId: revId,
        action: "revision_added",
        actor,
        actorType,
        summary: `Uploaded v${nextVersion} for "${input.title || existing.title}"`,
        payload: {
          itemId: existing.id,
          version: nextVersion,
          label: input.revisionLabel ?? null,
          commitSha,
        },
      });

      const updatedItem = this.getItem(existing.id)!;
      const revision = updatedItem.revisions.find((r) => r.id === revId)!;
      return { item: updatedItem, revision, created: false };
    }

    // Create new item + v1 revision
    const display = computeDisplaySize(input.naturalWidth, input.naturalHeight);
    const width =
      input.width ??
      (input.height !== undefined && input.naturalHeight > 0
        ? Math.max(1, Math.round(input.height * (input.naturalWidth / input.naturalHeight)))
        : display.width);
    const height =
      input.height ??
      (input.width !== undefined && input.naturalWidth > 0
        ? Math.max(1, Math.round(width * (input.naturalHeight / input.naturalWidth)))
        : display.height);

    const itemId = makeId("item");
    const revId = makeId("rev");

    this.db
      .prepare(
        `INSERT INTO items
         (id, page_id, section_id, slot_key, kind, title, caption, source_path, badge, pair_group,
          x, y, width, height, current_revision_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'image', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        itemId,
        input.pageId,
        input.sectionId ?? null,
        normalizedSlotKey,
        input.title.trim(),
        input.caption ?? null,
        input.sourcePath ?? null,
        input.badge ?? null,
        input.pairGroup ?? null,
        input.x ?? 80,
        input.y ?? 140,
        width,
        height,
        revId,
        ts,
        ts
      );

    this.db
      .prepare(
        `INSERT INTO item_revisions
         (id, item_id, version, asset_filename, content_hash, mime_type, byte_size, natural_width, natural_height, label, commit_sha, uploaded_by, created_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        revId,
        itemId,
        input.assetFilename,
        input.contentHash ?? null,
        input.mimeType,
        input.byteSize,
        input.naturalWidth,
        input.naturalHeight,
        input.revisionLabel ?? "Initial upload",
        commitSha,
        actor,
        ts
      );

    this.db.prepare(`UPDATE pages SET updated_at = ? WHERE id = ?`).run(ts, page.id);
    this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, page.projectId);

    this.recordHistory({
      projectId: page.projectId,
      pageId: page.id,
      entityType: "item",
      entityId: itemId,
      action: "created",
      actor,
      actorType,
      summary: `Uploaded "${input.title.trim()}"`,
      payload: {
        slotKey: input.slotKey ?? null,
        sourcePath: input.sourcePath ?? null,
        badge: input.badge ?? null,
        dimensions: `${input.naturalWidth}x${input.naturalHeight}`,
        commitSha,
      },
    });

    const item = this.getItem(itemId)!;
    const revision = item.revisions[0]!;
    return { item, revision, created: true };
  }

  createNoteItem(input: {
    pageId: string;
    sectionId?: string | null;
    slotKey?: string | null;
    title: string;
    body: string;
    color?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    actor?: string;
    actorType?: ActorType;
  }): CanvasItem {
    const page = this.assertPageActive(this.getPageById(input.pageId), input.pageId);
    if (input.sectionId) {
      const sec = this.getSection(input.sectionId);
      if (!sec || sec.pageId !== input.pageId) {
        throw new Error(`Section ${input.sectionId} does not belong to page ${input.pageId}`);
      }
    }

    const ts = nowIso();
    const normalizedSlotKey = input.slotKey ? input.slotKey.trim() || null : null;
    if (normalizedSlotKey) {
      const existing = this.getItemBySlot(input.pageId, normalizedSlotKey);
      if (existing) {
        if (existing.kind !== "note") {
          throw new Error(
            `Slot "${normalizedSlotKey}" already exists as kind "${existing.kind}" and cannot be updated as a note`
          );
        }
        return this.updateItem(existing.id, {
          title: input.title,
          noteBody: input.body,
          noteColor:
            input.color !== undefined
              ? input.color || "#FEF9C3"
              : (existing.noteColor ?? "#FEF9C3"),
          sectionId: input.sectionId !== undefined ? input.sectionId : existing.sectionId,
          archived: false,
          actor: input.actor,
          actorType: input.actorType,
        })!;
      }
    }

    const id = makeId("item");
    this.db
      .prepare(
        `INSERT INTO items
         (id, page_id, section_id, slot_key, kind, title, x, y, width, height, note_body, note_color, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'note', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.pageId,
        input.sectionId ?? null,
        normalizedSlotKey,
        input.title.trim(),
        input.x ?? 80,
        input.y ?? 80,
        input.width ?? 360,
        input.height ?? 220,
        input.body,
        input.color || "#FEF9C3",
        ts,
        ts
      );

    this.recordHistory({
      projectId: page.projectId,
      pageId: page.id,
      entityType: "item",
      entityId: id,
      action: "created",
      actor: input.actor,
      actorType: input.actorType,
      summary: `Added note "${input.title.trim()}"`,
      payload: { kind: "note" },
    });

    return this.getItem(id)!;
  }

  private syncReferrersOnSectionMove(
    pageId: string,
    itemId: string,
    prevSectionId: string | null,
    nextSectionId: string | null,
    ts: string
  ): void {
    if (prevSectionId === nextSectionId) return;
    if (prevSectionId) {
      this.db
        .prepare(
          `UPDATE items
           SET ref_section_id = ?, updated_at = ?
           WHERE page_id = ? AND kind = 'reference' AND ref_item_id = ?
             AND (ref_section_id IS NULL OR ref_section_id = ?)`
        )
        .run(nextSectionId, ts, pageId, itemId, prevSectionId);
    } else {
      this.db
        .prepare(
          `UPDATE items
           SET ref_section_id = ?, updated_at = ?
           WHERE page_id = ? AND kind = 'reference' AND ref_item_id = ?
             AND ref_section_id IS NULL`
        )
        .run(nextSectionId, ts, pageId, itemId);
    }
  }

  private assertValidReferenceTarget(
    pageId: string,
    selfItemId: string | null,
    selfSlotKey: string | null,
    refItemId: string | null,
    refSlotKey: string | null,
    refSectionId: string | null
  ): { refItemId: string | null; refSlotKey: string | null; refSectionId: string | null } {
    let resolvedItemId = refItemId;
    let resolvedSlotKey = refSlotKey;
    let resolvedSectionId = refSectionId;

    const normalizedSelfSlot = selfSlotKey ? selfSlotKey.trim() || null : null;
    if (resolvedSlotKey) resolvedSlotKey = resolvedSlotKey.trim() || null;
    if (resolvedSlotKey) {
      if (normalizedSelfSlot && resolvedSlotKey === normalizedSelfSlot) {
        throw new Error(`Reference slot "${normalizedSelfSlot}" cannot reference itself`);
      }
      const target = this.getItemBySlot(pageId, resolvedSlotKey);
      if (!target) {
        throw new Error(`Referenced slot "${resolvedSlotKey}" does not exist on this page`);
      }
      if (target.archivedAt) {
        throw new Error(`Referenced slot "${resolvedSlotKey}" is archived and cannot be targeted`);
      }
      if (selfItemId && target.id === selfItemId) {
        throw new Error("Reference item cannot reference itself");
      }
      if (resolvedItemId && resolvedItemId !== target.id) {
        throw new Error(
          `Conflicting refItemId "${resolvedItemId}" and refSlotKey "${resolvedSlotKey}"`
        );
      }
      resolvedItemId = target.id;
      if (resolvedSectionId) {
        const sec = this.getSection(resolvedSectionId);
        if (!sec || sec.pageId !== pageId) {
          throw new Error(`Referenced section ${resolvedSectionId} does not belong to page ${pageId}`);
        }
      } else if (target.sectionId) {
        resolvedSectionId = target.sectionId;
      }
    } else if (resolvedItemId) {
      if (selfItemId && resolvedItemId === selfItemId) {
        throw new Error("Reference item cannot reference itself");
      }
      const target = this.getItem(resolvedItemId);
      if (!target || target.pageId !== pageId) {
        throw new Error(`Referenced item ${resolvedItemId} does not belong to page ${pageId}`);
      }
      if (target.archivedAt) {
        throw new Error(`Referenced item "${target.title}" is archived and cannot be targeted`);
      }
      resolvedSlotKey = target.slotKey;
      if (resolvedSectionId) {
        const sec = this.getSection(resolvedSectionId);
        if (!sec || sec.pageId !== pageId) {
          throw new Error(`Referenced section ${resolvedSectionId} does not belong to page ${pageId}`);
        }
      } else if (target.sectionId) {
        resolvedSectionId = target.sectionId;
      }
    } else if (resolvedSectionId) {
      const sec = this.getSection(resolvedSectionId);
      if (!sec || sec.pageId !== pageId) {
        throw new Error(`Referenced section ${resolvedSectionId} does not belong to page ${pageId}`);
      }
    } else {
      throw new Error("Reference item requires refSlotKey, refItemId, or refSectionId");
    }

    // Detect reference cycles (e.g., A -> B -> A)
    if (resolvedItemId) {
      const allItems = this.listItems(pageId, { includeArchived: true });
      const byId = new Map(allItems.map((it) => [it.id, it]));
      const visited = new Set<string>();
      if (selfItemId) visited.add(selfItemId);
      let curId: string | null = resolvedItemId;
      while (curId) {
        if (visited.has(curId)) {
          throw new Error("Circular reference detected between items");
        }
        visited.add(curId);
        const cur = byId.get(curId);
        if (cur?.kind !== "reference") break;
        curId = cur.refItemId ?? null;
      }
    }

    return {
      refItemId: resolvedItemId,
      refSlotKey: resolvedSlotKey,
      refSectionId: resolvedSectionId,
    };
  }

  createOrUpdateReferenceItem(input: {
    pageId: string;
    sectionId?: string | null;
    slotKey?: string | null;
    title: string;
    caption?: string | null;
    badge?: string | null;
    pairGroup?: string | null;
    refItemId?: string | null;
    refSlotKey?: string | null;
    refSectionId?: string | null;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    actor?: string;
    actorType?: ActorType;
  }): { item: CanvasItem; created: boolean } {
    const page = this.assertPageActive(this.getPageById(input.pageId), input.pageId);
    if (input.sectionId) {
      const sec = this.getSection(input.sectionId);
      if (!sec || sec.pageId !== input.pageId) {
        throw new Error(`Section ${input.sectionId} does not belong to page ${input.pageId}`);
      }
    }

    const normalizedSlotKey = input.slotKey ? input.slotKey.trim() || null : null;
    const normalizedRefSlotKey = input.refSlotKey ? input.refSlotKey.trim() || null : null;
    const existing = normalizedSlotKey ? this.getItemBySlot(input.pageId, normalizedSlotKey) : null;
    if (existing && existing.kind !== "reference") {
      throw new Error(`Slot "${normalizedSlotKey}" already exists as kind "${existing.kind}"`);
    }

    const resolvedRef = this.assertValidReferenceTarget(
      input.pageId,
      existing?.id ?? null,
      normalizedSlotKey,
      input.refItemId ?? null,
      normalizedRefSlotKey,
      input.refSectionId ?? null
    );
    const { refItemId, refSlotKey, refSectionId } = resolvedRef;

    const ts = nowIso();
    const actor = input.actor || "AI";
    const actorType: ActorType = input.actorType || "ai";

    if (existing) {
      const updated = this.updateItem(existing.id, {
        title: input.title,
        caption: input.caption !== undefined ? input.caption : existing.caption,
        badge: input.badge !== undefined ? input.badge : existing.badge,
        pairGroup: input.pairGroup !== undefined ? input.pairGroup : existing.pairGroup,
        sectionId: input.sectionId !== undefined ? input.sectionId : existing.sectionId,
        x: input.x,
        y: input.y,
        width: input.width,
        height: input.height,
        refItemId,
        refSlotKey,
        refSectionId,
        archived: false,
        actor,
        actorType,
      })!;
      return { item: updated, created: false };
    }

    const id = makeId("item");
    this.db
      .prepare(
        `INSERT INTO items
         (id, page_id, section_id, slot_key, kind, title, caption, badge, pair_group,
          x, y, width, height, ref_item_id, ref_slot_key, ref_section_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'reference', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.pageId,
        input.sectionId ?? null,
        normalizedSlotKey,
        input.title.trim(),
        input.caption ?? null,
        input.badge ?? null,
        input.pairGroup ?? null,
        input.x ?? 80,
        input.y ?? 140,
        input.width ?? 380,
        input.height ?? 150,
        refItemId,
        refSlotKey,
        refSectionId,
        ts,
        ts
      );

    this.db.prepare(`UPDATE pages SET updated_at = ? WHERE id = ?`).run(ts, page.id);
    this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, page.projectId);

    this.recordHistory({
      projectId: page.projectId,
      pageId: page.id,
      entityType: "item",
      entityId: id,
      action: "created",
      actor,
      actorType,
      summary: `Added reference "${input.title.trim()}"`,
      payload: { kind: "reference", refItemId, refSlotKey, refSectionId },
    });

    return { item: this.getItem(id)!, created: true };
  }

  updateItem(
    itemId: string,
    patch: {
      title?: string;
      caption?: string | null;
      sourcePath?: string | null;
      badge?: string | null;
      pairGroup?: string | null;
      sectionId?: string | null;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      currentRevisionId?: string | null;
      noteBody?: string | null;
      noteColor?: string | null;
      refItemId?: string | null;
      refSlotKey?: string | null;
      refSectionId?: string | null;
      archived?: boolean;
      archivedReason?: string | null;
      expectedPageId?: string;
      actor?: string;
      actorType?: ActorType;
      silentHistory?: boolean;
    }
  ): CanvasItem | null {
    const existing = this.getItem(itemId);
    if (!existing) return null;
    if (patch.expectedPageId && existing.pageId !== patch.expectedPageId) {
      throw new Error(`Item ${existing.id} does not belong to page ${patch.expectedPageId}`);
    }
    const page = this.getPageById(existing.pageId);
    const ts = nowIso();
    const { actor, actorType } = resolveDbActor(patch.actor, patch.actorType);

    const normOpt = (v?: string | null): string | null => (v ? v : null);
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    const caption = patch.caption !== undefined ? normOpt(patch.caption) : existing.caption;
    const sourcePath = patch.sourcePath !== undefined ? normOpt(patch.sourcePath) : existing.sourcePath;
    const badge = patch.badge !== undefined ? normOpt(patch.badge) : existing.badge;
    const pairGroup = patch.pairGroup !== undefined ? normOpt(patch.pairGroup) : existing.pairGroup;
    const sectionId = patch.sectionId !== undefined ? patch.sectionId : existing.sectionId;
    if (sectionId && sectionId !== existing.sectionId) {
      const sec = this.getSection(sectionId);
      if (!sec || sec.pageId !== existing.pageId) {
        throw new Error(`Section ${sectionId} does not belong to page ${existing.pageId}`);
      }
    }
    const x = patch.x !== undefined ? patch.x : existing.x;
    const y = patch.y !== undefined ? patch.y : existing.y;
    const width = patch.width !== undefined ? Math.max(1, patch.width) : existing.width;
    const currentRevisionId =
      patch.currentRevisionId !== undefined ? patch.currentRevisionId : existing.currentRevisionId;
    if (currentRevisionId && !existing.revisions.some((r) => r.id === currentRevisionId)) {
      throw new Error(`Revision ${currentRevisionId} does not belong to item ${existing.id}`);
    }

    let height = patch.height !== undefined ? Math.max(1, patch.height) : existing.height;
    // Recompute card height when switching revisions so aspect ratio stays 1:1 with the displayed revision!
    if (
      patch.height === undefined &&
      patch.currentRevisionId &&
      patch.currentRevisionId !== existing.currentRevisionId
    ) {
      const targetRev = existing.revisions.find((r) => r.id === patch.currentRevisionId);
      if (targetRev && targetRev.naturalWidth > 0 && targetRev.naturalHeight > 0) {
        height = Math.max(1, Math.round(width * (targetRev.naturalHeight / targetRev.naturalWidth)));
      }
    }
    const noteBody = patch.noteBody !== undefined ? patch.noteBody : existing.noteBody;
    const noteColor = patch.noteColor !== undefined ? patch.noteColor : existing.noteColor;
    let refItemId = patch.refItemId !== undefined ? patch.refItemId : (existing.refItemId ?? null);
    let refSlotKey = patch.refSlotKey !== undefined ? patch.refSlotKey : (existing.refSlotKey ?? null);
    let refSectionId =
      patch.refSectionId !== undefined ? patch.refSectionId : (existing.refSectionId ?? null);

    const refChanged =
      patch.refItemId !== undefined || patch.refSlotKey !== undefined || patch.refSectionId !== undefined;
    if (refChanged) {
      if (existing.kind !== "reference") {
        throw new Error(`Cannot set reference target on item of kind "${existing.kind}"`);
      }
      // Normalize the complete requested target before validation so retargeting via PATCH
      // never retains stale refItemId/refSlotKey/refSectionId from the previous destination.
      const reqRefItemId =
        typeof patch.refItemId === "string" ? patch.refItemId.trim() || null : null;
      const reqRefSlotKey =
        typeof patch.refSlotKey === "string" ? patch.refSlotKey.trim() || null : null;
      const reqRefSectionId =
        typeof patch.refSectionId === "string" ? patch.refSectionId.trim() || null : null;

      if (reqRefItemId || reqRefSlotKey) {
        refItemId = reqRefItemId;
        refSlotKey = reqRefSlotKey;
        refSectionId = reqRefSectionId;
      } else if (reqRefSectionId) {
        refItemId = null;
        refSlotKey = null;
        refSectionId = reqRefSectionId;
      } else {
        refItemId = patch.refItemId !== undefined ? reqRefItemId : (existing.refItemId ?? null);
        refSlotKey = patch.refSlotKey !== undefined ? reqRefSlotKey : (existing.refSlotKey ?? null);
        refSectionId = patch.refSectionId !== undefined ? reqRefSectionId : (existing.refSectionId ?? null);
      }

      const validatedRef = this.assertValidReferenceTarget(
        existing.pageId,
        existing.id,
        existing.slotKey,
        refItemId,
        refSlotKey,
        refSectionId
      );
      refItemId = validatedRef.refItemId;
      refSlotKey = validatedRef.refSlotKey;
      refSectionId = validatedRef.refSectionId;
    }

    let archivedAt = existing.archivedAt ?? null;
    let archivedBy = existing.archivedBy ?? null;
    let archivedReason = existing.archivedReason ?? null;
    let archiveAction: "archived" | "unarchived" | null = null;

    if (patch.archived === true && !existing.archivedAt) {
      // Prevent dangling active references pointing to this item
      const activeReferrers = this.listItems(existing.pageId).filter(
        (other) =>
          other.id !== existing.id &&
          other.kind === "reference" &&
          (other.refItemId === existing.id ||
            (existing.slotKey != null && other.refSlotKey === existing.slotKey))
      );
      if (activeReferrers.length > 0) {
        const names = activeReferrers.map((r) => r.slotKey || r.title).join(", ");
        throw new Error(
          `Cannot archive "${existing.title}" because active reference(s) still target it: ${names}. Archive or retarget those references first.`
        );
      }
      archivedAt = ts;
      archivedBy = actor;
      archivedReason = patch.archivedReason ?? null;
      archiveAction = "archived";
    } else if (patch.archived === true && existing.archivedAt && patch.archivedReason !== undefined) {
      archivedReason = patch.archivedReason;
    } else if (patch.archived === false && existing.archivedAt) {
      if (existing.kind === "reference" && !refChanged) {
        const validated = this.assertValidReferenceTarget(
          existing.pageId,
          existing.id,
          existing.slotKey,
          refItemId,
          refSlotKey,
          refSectionId
        );
        refItemId = validated.refItemId;
        refSlotKey = validated.refSlotKey;
        refSectionId = validated.refSectionId;
      }
      archivedAt = null;
      archivedBy = null;
      archivedReason = null;
      archiveAction = "unarchived";
    }

    this.db
      .prepare(
        `UPDATE items
         SET title = ?, caption = ?, source_path = ?, badge = ?, pair_group = ?, section_id = ?,
             x = ?, y = ?, width = ?, height = ?, current_revision_id = ?,
             note_body = ?, note_color = ?,
             ref_item_id = ?, ref_slot_key = ?, ref_section_id = ?,
             archived_at = ?, archived_by = ?, archived_reason = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        title,
        caption,
        sourcePath,
        badge,
        pairGroup,
        sectionId,
        x,
        y,
        width,
        height,
        currentRevisionId,
        noteBody,
        noteColor,
        refItemId,
        refSlotKey,
        refSectionId,
        archivedAt,
        archivedBy,
        archivedReason,
        ts,
        existing.id
      );

    this.syncReferrersOnSectionMove(
      existing.pageId,
      existing.id,
      existing.sectionId ?? null,
      sectionId ?? null,
      ts
    );

    if (!patch.silentHistory) {
      const movedOnly =
        !archiveAction &&
        (patch.x !== undefined || patch.y !== undefined) &&
        patch.title === undefined &&
        patch.noteBody === undefined;
      const action = archiveAction ?? (movedOnly ? "moved" : "updated");
      const summary =
        archiveAction === "archived"
          ? `Archived "${title}"${archivedReason ? ` (${archivedReason})` : ""}`
          : archiveAction === "unarchived"
            ? `Unarchived "${title}"`
            : movedOnly
              ? `Moved "${title}"`
              : `Updated "${title}"`;
      this.recordHistory({
        projectId: page?.projectId ?? null,
        pageId: existing.pageId,
        entityType: "item",
        entityId: existing.id,
        action,
        actor,
        actorType,
        summary,
        payload: archiveAction
          ? { slotKey: existing.slotKey, archivedReason }
          : { x, y, width, height },
      });
    }

    return this.getItem(existing.id);
  }

  deleteItem(itemId: string, actor?: string, actorType?: ActorType): boolean {
    const existing = this.getItem(itemId);
    if (!existing) return false;
    const resolved = resolveDbActor(actor, actorType);
    if (resolved.actorType !== "human") {
      const humanHit = this.db
        .prepare(
          `SELECT 1 FROM comments c
           WHERE c.item_id = ?
             AND (c.author_type = 'human'
               OR EXISTS (SELECT 1 FROM comment_replies r WHERE r.comment_id = c.id AND r.author_type = 'human'))
           LIMIT 1`
        )
        .get(existing.id);
      if (humanHit) {
        throw new DbError(
          403,
          `Cannot delete "${existing.title}" because it has human comments. Use \`pinboard item archive\` instead to retire the slot while preserving comments and history.`
        );
      }
    }
    if (!existing.archivedAt) {
      const activeReferrers = this.listItems(existing.pageId).filter(
        (other) =>
          other.id !== existing.id &&
          other.kind === "reference" &&
          (other.refItemId === existing.id ||
            (existing.slotKey != null && other.refSlotKey === existing.slotKey))
      );
      if (activeReferrers.length > 0) {
        const labels = activeReferrers.map((r) => r.slotKey || r.title).join(", ");
        throw new Error(
          `Cannot delete "${existing.title}" because active reference(s) still target it: ${labels}. Delete, archive, or retarget those references first.`
        );
      }
    }
    const page = this.getPageById(existing.pageId);
    this.db.prepare(`DELETE FROM items WHERE id = ?`).run(existing.id);
    this.reconcileActiveRoundsForPage(existing.pageId);
    this.recordHistory({
      projectId: page?.projectId ?? null,
      pageId: existing.pageId,
      entityType: "item",
      entityId: existing.id,
      action: "deleted",
      actor: resolved.actor,
      actorType: resolved.actorType,
      summary: `Deleted "${existing.title}"`,
      payload: { kind: existing.kind, sourcePath: existing.sourcePath },
    });
    return true;
  }

  // ---------- Comments & Replies ----------

  private mapAttachment(row: Record<string, unknown>): CommentAttachment {
    const assetFilename = String(row.asset_filename);
    return {
      id: String(row.id),
      assetFilename,
      assetUrl: `/media/${encodeURIComponent(assetFilename)}`,
      filePath: path.join(this.config.assetsDir, assetFilename),
      originalName: String(row.original_name),
      mimeType: String(row.mime_type),
      byteSize: Number(row.byte_size),
      naturalWidth: Number(row.natural_width),
      naturalHeight: Number(row.natural_height),
      createdAt: String(row.created_at),
    };
  }

  private mapReply(row: Record<string, unknown>, attachments: CommentAttachment[] = []): CommentReply {
    return {
      id: String(row.id),
      commentId: String(row.comment_id),
      author: String(row.author),
      authorType: String(row.author_type) as ActorType,
      body: String(row.body),
      commitSha: row.commit_sha ? String(row.commit_sha) : null,
      attachments,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listComments(
    pageId: string,
    opts?: { status?: CommentStatus | "all"; itemId?: string; includeCrops?: boolean }
  ): CommentThread[] {
    const status = opts?.status || "all";
    const items = this.listItems(pageId, { includeArchived: true });
    const itemMap = new Map<string, CanvasItem>(items.map((i) => [i.id, i]));
    const sections = this.listSections(pageId);
    const sectionMap = new Map<string, Section>(sections.map((s) => [s.id, s]));

    let sql = `SELECT * FROM comments WHERE page_id = ?`;
    const params: (string | number)[] = [pageId];
    if (status !== "all") {
      sql += ` AND status = ?`;
      params.push(status);
    }
    if (opts?.itemId) {
      sql += ` AND item_id = ?`;
      params.push(opts.itemId);
    }
    sql += ` ORDER BY number ASC`;

    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    if (!rows.length) return [];

    const attachmentRows = this.db
      .prepare(
        `SELECT a.* FROM comment_attachments a
         JOIN comments c ON c.id = a.comment_id
         WHERE c.page_id = ?
         ORDER BY a.created_at ASC`
      )
      .all(pageId) as Record<string, unknown>[];

    const commentAttMap = new Map<string, CommentAttachment[]>();
    const replyAttMap = new Map<string, CommentAttachment[]>();
    for (const ar of attachmentRows) {
      const att = this.mapAttachment(ar);
      const replyId = ar.reply_id ? String(ar.reply_id) : null;
      if (replyId) {
        const list = replyAttMap.get(replyId) || [];
        list.push(att);
        replyAttMap.set(replyId, list);
      } else {
        const cid = String(ar.comment_id);
        const list = commentAttMap.get(cid) || [];
        list.push(att);
        commentAttMap.set(cid, list);
      }
    }

    const replyRows = this.db
      .prepare(
        `SELECT r.* FROM comment_replies r
         JOIN comments c ON c.id = r.comment_id
         WHERE c.page_id = ?
         ORDER BY r.created_at ASC`
      )
      .all(pageId) as Record<string, unknown>[];

    const replyMap = new Map<string, CommentReply[]>();
    for (const r of replyRows) {
      const rep = this.mapReply(r, replyAttMap.get(String(r.id)) || []);
      const list = replyMap.get(rep.commentId) || [];
      list.push(rep);
      replyMap.set(rep.commentId, list);
    }

    // Load outcomes and verifications for all comments on this page
    const outcomeRows = this.db
      .prepare(
        `SELECT o.* FROM comment_outcomes o
         JOIN comments c ON c.id = o.comment_id
         WHERE c.page_id = ?
         ORDER BY o.created_at DESC, o.rowid DESC`
      )
      .all(pageId) as Record<string, unknown>[];
    const outcomesByComment = new Map<string, CommentOutcome[]>();
    for (const orow of outcomeRows) {
      const mapped = this.mapOutcomeRow(orow, itemMap);
      const list = outcomesByComment.get(mapped.commentId) || [];
      list.push(mapped);
      outcomesByComment.set(mapped.commentId, list);
    }

    const verRows = this.db
      .prepare(
        `SELECT v.* FROM comment_verifications v
         JOIN comments c ON c.id = v.comment_id
         WHERE c.page_id = ?
         ORDER BY v.created_at DESC, v.rowid DESC`
      )
      .all(pageId) as Record<string, unknown>[];
    const outcomeById = new Map<string, CommentOutcome>();
    for (const list of outcomesByComment.values()) {
      for (const o of list) outcomeById.set(o.id, o);
    }
    const verificationsByComment = new Map<string, CommentVerification[]>();
    for (const vrow of verRows) {
      const mapped = this.mapVerificationRow(vrow, outcomeById);
      const list = verificationsByComment.get(mapped.commentId) || [];
      list.push(mapped);
      verificationsByComment.set(mapped.commentId, list);
    }

    // Load "Raised before" and "Raised again by" links across pages in the same project
    const linkedIds = new Set<string>();
    const commentIdsOnPage = rows.map((r) => String(r.id));
    for (const r of rows) {
      if (r.raised_before_comment_id) linkedIds.add(String(r.raised_before_comment_id));
    }
    const raisedAgainByMap = new Map<string, LinkedCommentSummary[]>();
    let linkedSummaryMap = new Map<string, LinkedCommentSummary>();
    if (commentIdsOnPage.length > 0) {
      const placeholders = commentIdsOnPage.map(() => "?").join(",");
      const reverseRows = this.db
        .prepare(
          `SELECT id, raised_before_comment_id FROM comments
           WHERE raised_before_comment_id IN (${placeholders})
           ORDER BY created_at ASC`
        )
        .all(...commentIdsOnPage) as Array<{ id: string; raised_before_comment_id: string }>;
      for (const rr of reverseRows) {
        linkedIds.add(String(rr.id));
      }
      const summaryCache = this.loadLinkedCommentSummaries(Array.from(linkedIds));
      for (const rr of reverseRows) {
        const targetId = String(rr.raised_before_comment_id);
        const sum = summaryCache.get(String(rr.id));
        if (sum) {
          const list = raisedAgainByMap.get(targetId) || [];
          list.push(sum);
          raisedAgainByMap.set(targetId, list);
        }
      }
      linkedSummaryMap = summaryCache;
    }

    // Pre-resolve crop jobs grouped by revision assetFilename so at most ONE decoded JPEG frame
    // is retained in memory at any moment (bounded aggregate memory even on huge boards).
    const effectiveDimsByAsset = new Map<string, { width: number; height: number }>();
    const getEffectiveRevDims = (rev: ItemRevision) => {
      let cached = effectiveDimsByAsset.get(rev.assetFilename);
      if (!cached) {
        cached = resolveEffectiveImageDimensions(
          this.config.assetsDir,
          rev.assetFilename,
          rev.mimeType,
          rev.naturalWidth,
          rev.naturalHeight
        );
        effectiveDimsByAsset.set(rev.assetFilename, cached);
      }
      return cached;
    };

    const cropByRowIdx = new Map<number, CommentCropResult>();
    if (opts?.includeCrops) {
      const groupedByAsset = new Map<
        string,
        Array<{
          idx: number;
          rev: ItemRevision;
          x: number;
          y: number;
          width: number | null;
          height: number | null;
        }>
      >();
      rows.forEach((r, idx) => {
        const itemId = r.item_id ? String(r.item_id) : null;
        const item = itemId ? itemMap.get(itemId) : undefined;
        const revId = r.revision_id ? String(r.revision_id) : null;
        const currentRev =
          item?.revisions.find((rv) => rv.id === item.currentRevisionId) ||
          item?.revisions[item.revisions.length - 1];
        const rev = (revId ? item?.revisions.find((rv) => rv.id === revId) : undefined) || currentRev;
        if (!rev) return;
        const list = groupedByAsset.get(rev.assetFilename) || [];
        list.push({
          idx,
          rev,
          x: Number(r.x),
          y: Number(r.y),
          width: r.width != null ? Number(r.width) : null,
          height: r.height != null ? Number(r.height) : null,
        });
        groupedByAsset.set(rev.assetFilename, list);
      });

      for (const jobs of groupedByAsset.values()) {
        const singleAssetCache = new Map<string, DecodeJpegFrameResult>();
        for (const job of jobs) {
          const eff = getEffectiveRevDims(job.rev);
          cropByRowIdx.set(
            job.idx,
            resolveCommentCrop({
              assetsDir: this.config.assetsDir,
              cropsDir: this.config.cropsDir,
              assetFilename: job.rev.assetFilename,
              mimeType: job.rev.mimeType,
              naturalWidth: eff.width,
              naturalHeight: eff.height,
              x: job.x,
              y: job.y,
              width: job.width,
              height: job.height,
              decodedJpegCache: singleAssetCache,
            })
          );
        }
      }
    }

    return rows.map((r, idx) => {
      const itemId = r.item_id ? String(r.item_id) : null;
      const item = itemId ? itemMap.get(itemId) : undefined;
      const section = item?.sectionId ? sectionMap.get(item.sectionId) : undefined;
      const revId = r.revision_id ? String(r.revision_id) : null;
      const currentRev =
        item?.revisions.find((rv) => rv.id === item.currentRevisionId) ||
        item?.revisions[item.revisions.length - 1];
      const rev =
        (revId ? item?.revisions.find((rv) => rv.id === revId) : undefined) ||
        currentRev;

      const x = Number(r.x);
      const y = Number(r.y);
      const width = r.width != null ? Number(r.width) : null;
      const height = r.height != null ? Number(r.height) : null;
      const effDims = rev ? getEffectiveRevDims(rev) : null;
      const pixelX = effDims ? Math.round((x / 100) * effDims.width) : null;
      const pixelY = effDims ? Math.round((y / 100) * effDims.height) : null;
      const pixelWidth = effDims && width != null ? Math.max(1, Math.round((width / 100) * effDims.width)) : null;
      const pixelHeight = effDims && height != null ? Math.max(1, Math.round((height / 100) * effDims.height)) : null;

      const crop = opts?.includeCrops ? (cropByRowIdx.get(idx) ?? null) : null;

      const pinnedRevisionId = rev?.id ?? revId;
      const currentRevisionId = currentRev?.id ?? item?.currentRevisionId ?? null;
      const cid = String(r.id);
      const outcomes = outcomesByComment.get(cid) || [];
      const currentOutcome = outcomes[0] ?? null;
      const verifications = verificationsByComment.get(cid) || [];
      const currentVerification =
        currentOutcome
          ? verifications.find((v) => v.outcomeId === currentOutcome.id) ?? null
          : verifications[0] ?? null;

      let afterCropFilePath: string | null = null;
      if (opts?.includeCrops && currentOutcome?.evidenceRevisionId) {
        const evItem = currentOutcome.evidenceItemId ? itemMap.get(currentOutcome.evidenceItemId) : undefined;
        const evRev = evItem?.revisions.find((rv) => rv.id === currentOutcome.evidenceRevisionId);
        if (evRev) {
          const evEff = getEffectiveRevDims(evRev);
          const evBox = currentOutcome.evidenceBox;
          const evCrop = resolveCommentCrop({
            assetsDir: this.config.assetsDir,
            cropsDir: this.config.cropsDir,
            assetFilename: evRev.assetFilename,
            mimeType: evRev.mimeType,
            naturalWidth: evEff.width,
            naturalHeight: evEff.height,
            x: evBox ? evBox.x : currentOutcome.evidenceItemId === itemId ? x : 50,
            y: evBox ? evBox.y : currentOutcome.evidenceItemId === itemId ? y : 50,
            width: evBox ? evBox.width : currentOutcome.evidenceItemId === itemId ? width : null,
            height: evBox ? evBox.height : currentOutcome.evidenceItemId === itemId ? height : null,
          });
          afterCropFilePath = evCrop.cropFilePath;
        }
      }

      const raisedBeforeCommentId = r.raised_before_comment_id ? String(r.raised_before_comment_id) : null;

      return {
        id: cid,
        pageId: String(r.page_id),
        itemId,
        revisionId: revId,
        pinnedRevisionId,
        pinnedRevisionVersion: rev?.version ?? null,
        pinnedRevisionMimeType: rev?.mimeType ?? null,
        currentRevisionId,
        currentRevisionVersion: currentRev?.version ?? null,
        isOnCurrentRevision:
          item && pinnedRevisionId && currentRevisionId ? pinnedRevisionId === currentRevisionId : null,
        number: Number(r.number),
        x,
        y,
        width,
        height,
        pixelX,
        pixelY,
        pixelWidth,
        pixelHeight,
        ...(opts?.includeCrops
          ? {
              cropFilePath: crop?.cropFilePath ?? null,
              beforeCropFilePath: crop?.cropFilePath ?? null,
              afterCropFilePath,
              cropBounds: crop?.cropBounds ?? null,
              cropUnavailableReason: crop?.cropUnavailableReason ?? null,
            }
          : {}),
        itemTitle: item?.title ?? null,
        itemSlotKey: item?.slotKey ?? null,
        itemPairGroup: item?.pairGroup ?? null,
        itemSectionId: item?.sectionId ?? null,
        itemSectionTitle: section?.title ?? null,
        itemSourcePath: item?.sourcePath ?? null,
        itemBadge: item?.badge ?? null,
        itemArchived: Boolean(item?.archivedAt),
        author: String(r.author),
        authorType: String(r.author_type) as ActorType,
        body: String(r.body),
        attachments: commentAttMap.get(cid) || [],
        status: String(r.status) as CommentStatus,
        resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
        resolvedByType: r.resolved_by_type ? (String(r.resolved_by_type) as ActorType) : null,
        resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
        resolvedCommitSha: r.resolved_commit_sha ? String(r.resolved_commit_sha) : null,
        acceptedAt: r.accepted_at ? String(r.accepted_at) : null,
        acceptedBy: r.accepted_by ? String(r.accepted_by) : null,
        appliesEverywhere: Boolean(Number(r.applies_everywhere ?? 0)),
        raisedBeforeCommentId,
        raisedBefore: raisedBeforeCommentId ? (linkedSummaryMap.get(raisedBeforeCommentId) ?? null) : null,
        raisedAgainBy: raisedAgainByMap.get(cid) || [],
        currentOutcome,
        outcomes,
        currentVerification,
        verifications,
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        replies: replyMap.get(cid) || [],
      };
    });
  }

  private mapOutcomeRow(
    row: Record<string, unknown>,
    itemMap: Map<string, CanvasItem>
  ): CommentOutcome {
    const evidenceItemId = row.evidence_item_id ? String(row.evidence_item_id) : null;
    const evidenceRevisionId = row.evidence_revision_id ? String(row.evidence_revision_id) : null;
    let staleAt = row.stale_at ? String(row.stale_at) : null;
    let staleReason = row.stale_reason ? String(row.stale_reason) : null;
    if (!staleAt && evidenceItemId && evidenceRevisionId) {
      const evItem = itemMap.get(evidenceItemId);
      const latestRev = evItem?.revisions[evItem.revisions.length - 1];
      if (latestRev && latestRev.id !== evidenceRevisionId) {
        staleAt = latestRev.createdAt;
        staleReason = "Evidence slot received a newer revision";
      }
    }
    const evidenceBox: EvidenceBox | null =
      row.evidence_x != null &&
      row.evidence_y != null &&
      row.evidence_width != null &&
      row.evidence_height != null
        ? {
            x: Number(row.evidence_x),
            y: Number(row.evidence_y),
            width: Number(row.evidence_width),
            height: Number(row.evidence_height),
          }
        : null;
    let slotsChecked: SlotCheckEntry[] | null = null;
    if (row.slots_checked_json) {
      try {
        const parsed = JSON.parse(String(row.slots_checked_json));
        if (Array.isArray(parsed)) slotsChecked = parsed as SlotCheckEntry[];
      } catch {
        slotsChecked = null;
      }
    }
    return {
      id: String(row.id),
      commentId: String(row.comment_id),
      outcome: String(row.outcome) as CommentOutcomeKind,
      explanation: String(row.explanation),
      evidenceRevisionId,
      evidenceItemId,
      evidenceSlotKey: row.evidence_slot_key ? String(row.evidence_slot_key) : null,
      evidenceBox,
      noVisualReason: row.no_visual_reason ? String(row.no_visual_reason) : null,
      slotsChecked,
      author: String(row.author),
      authorType: String(row.author_type) as ActorType,
      commitSha: row.commit_sha ? String(row.commit_sha) : null,
      staleAt,
      staleReason,
      isStale: Boolean(staleAt),
      createdAt: String(row.created_at),
    };
  }

  private mapVerificationRow(
    row: Record<string, unknown>,
    outcomeById: Map<string, CommentOutcome>
  ): CommentVerification {
    const outcomeId = String(row.outcome_id);
    const parentOutcome = outcomeById.get(outcomeId);
    const staleAt = row.stale_at
      ? String(row.stale_at)
      : parentOutcome?.staleAt ?? null;
    const staleReason = row.stale_reason
      ? String(row.stale_reason)
      : parentOutcome?.staleReason ?? null;
    return {
      id: String(row.id),
      commentId: String(row.comment_id),
      outcomeId,
      verdict: String(row.verdict) as CommentVerificationVerdict,
      observation: String(row.observation),
      evidenceRevisionId: row.evidence_revision_id ? String(row.evidence_revision_id) : null,
      author: String(row.author),
      authorType: String(row.author_type) as ActorType,
      isIndependent: Boolean(Number(row.is_independent ?? 0)),
      staleAt,
      staleReason,
      isStale: Boolean(staleAt),
      createdAt: String(row.created_at),
    };
  }

  private loadLinkedCommentSummaries(commentIds: string[]): Map<string, LinkedCommentSummary> {
    const map = new Map<string, LinkedCommentSummary>();
    if (commentIds.length === 0) return map;
    const placeholders = commentIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT c.id, c.page_id, c.number, c.body, c.status, c.author, c.author_type, c.created_at,
                pg.project_id, pg.slug AS page_slug, pg.title AS page_title
         FROM comments c
         JOIN pages pg ON pg.id = c.page_id
         WHERE c.id IN (${placeholders})`
      )
      .all(...commentIds) as Record<string, unknown>[];
    if (rows.length === 0) return map;

    const projectPagesCache = new Map<string, Map<string, Page>>();
    const getPagePath = (projectId: string, pageId: string, fallbackSlug: string): string => {
      let pm = projectPagesCache.get(projectId);
      if (!pm) {
        pm = new Map(this.listPages(projectId, { includeArchived: true }).map((p) => [p.id, p]));
        projectPagesCache.set(projectId, pm);
      }
      return pm.get(pageId)?.path || fallbackSlug;
    };

    const replyRows = this.db
      .prepare(
        `SELECT * FROM comment_replies
         WHERE comment_id IN (${placeholders})
         ORDER BY created_at ASC`
      )
      .all(...commentIds) as Record<string, unknown>[];
    const repliesByCid = new Map<string, CommentReply[]>();
    for (const rr of replyRows) {
      const rep = this.mapReply(rr, []);
      const list = repliesByCid.get(rep.commentId) || [];
      list.push(rep);
      repliesByCid.set(rep.commentId, list);
    }

    for (const r of rows) {
      const id = String(r.id);
      const pageId = String(r.page_id);
      const pageSlug = String(r.page_slug);
      map.set(id, {
        id,
        number: Number(r.number),
        pageId,
        pageSlug,
        pagePath: getPagePath(String(r.project_id), pageId, pageSlug),
        pageTitle: String(r.page_title),
        body: String(r.body),
        status: String(r.status) as CommentStatus,
        author: String(r.author),
        authorType: String(r.author_type) as ActorType,
        createdAt: String(r.created_at),
        replies: repliesByCid.get(id) || [],
      });
    }
    return map;
  }

  private markCommentOutcomesStale(commentId: string, reason: string, ts = nowIso()): void {
    this.db
      .prepare(
        `UPDATE comment_outcomes
         SET stale_at = ?, stale_reason = ?
         WHERE comment_id = ? AND stale_at IS NULL`
      )
      .run(ts, reason, commentId);
    this.db
      .prepare(
        `UPDATE comment_verifications
         SET stale_at = ?, stale_reason = ?
         WHERE comment_id = ? AND stale_at IS NULL`
      )
      .run(ts, reason, commentId);
  }

  private markEvidenceOutcomesStaleForItem(
    itemId: string,
    newRevisionId: string,
    reason: string,
    ts = nowIso()
  ): void {
    const affected = this.db
      .prepare(
        `SELECT id FROM comment_outcomes
         WHERE evidence_item_id = ? AND evidence_revision_id IS NOT NULL
           AND evidence_revision_id != ? AND stale_at IS NULL`
      )
      .all(itemId, newRevisionId) as Array<{ id: string }>;
    if (affected.length === 0) return;
    this.db
      .prepare(
        `UPDATE comment_outcomes
         SET stale_at = ?, stale_reason = ?
         WHERE evidence_item_id = ? AND evidence_revision_id IS NOT NULL
           AND evidence_revision_id != ? AND stale_at IS NULL`
      )
      .run(ts, reason, itemId, newRevisionId);
    const placeholders = affected.map(() => "?").join(",");
    this.db
      .prepare(
        `UPDATE comment_verifications
         SET stale_at = ?, stale_reason = ?
         WHERE outcome_id IN (${placeholders}) AND stale_at IS NULL`
      )
      .run(ts, reason, ...affected.map((a) => a.id));
  }

  private acceptPreviouslyVerifiedComments(): void {
    const key = "migration_independent_review_acceptance";
    if (this.getSetting(key)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pending = this.db.prepare(
        `SELECT id FROM comments WHERE status = 'resolved' AND resolved_by_type = 'ai' AND accepted_at IS NULL`
      ).all();
      const accept = this.db.prepare(
        `UPDATE comments SET accepted_at = ?, accepted_by = ?, updated_at = ? WHERE id = ?`
      );
      const ts = nowIso();
      for (const row of pending) {
        try {
          const reviewer = this.independentReviewerInTx(String(row.id));
          if (reviewer) accept.run(ts, reviewer, ts, row.id);
        } catch (error) {
          // Leave stale or incomplete evidence in the manual review queue.
          if (!(error instanceof DbError && error.status === 409)) throw error;
        }
      }
      this.setSetting(key, ts);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // Validate resolution and credit acceptance to the reviewer, even when the coder resolves later.
  private resolveAcceptorInTx(commentId: string, actorType: ActorType, actor: string): string | null {
    return actorType === "human" ? actor : this.independentReviewerInTx(commentId);
  }

  private independentReviewerInTx(commentId: string): string | null {
    const cRow = this.db
      .prepare(`SELECT id, number, page_id FROM comments WHERE id = ?`)
      .get(commentId) as { id: string; number: number; page_id: string } | undefined;
    if (!cRow) throw new DbError(404, `Comment not found: ${commentId}`);
    const num = Number(cRow.number);

    const outRow = this.db
      .prepare(
        `SELECT * FROM comment_outcomes WHERE comment_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(commentId) as Record<string, unknown> | undefined;
    if (!outRow) {
      throw new DbError(
        409,
        `Cannot resolve comment #${num}: missing outcome. Record a 'done' outcome with evidence and a passing verification first.`
      );
    }
    const outcomeKind = String(outRow.outcome);
    if (outcomeKind !== "done") {
      throw new DbError(
        409,
        `Cannot resolve comment #${num}: current outcome is "${outcomeKind}" (only "done" outcomes can be resolved).`
      );
    }
    if (outRow.stale_at) {
      throw new DbError(
        409,
        `Cannot resolve comment #${num}: current "done" outcome is stale (${String(outRow.stale_reason || "superseded")}). Record a fresh outcome and verification.`
      );
    }
    const evItemId = outRow.evidence_item_id ? String(outRow.evidence_item_id) : null;
    const evRevId = outRow.evidence_revision_id ? String(outRow.evidence_revision_id) : null;
    if (evItemId && evRevId) {
      const latestRev = this.db
        .prepare(`SELECT id FROM item_revisions WHERE item_id = ? ORDER BY version DESC LIMIT 1`)
        .get(evItemId) as { id: string } | undefined;
      if (latestRev && latestRev.id !== evRevId) {
        throw new DbError(
          409,
          `Cannot resolve comment #${num}: current "done" outcome is stale (evidence slot received a newer revision).`
        );
      }
    }

    const verRow = this.db
      .prepare(
        `SELECT * FROM comment_verifications
         WHERE comment_id = ? AND outcome_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(commentId, String(outRow.id)) as Record<string, unknown> | undefined;
    if (!verRow) {
      throw new DbError(
        409,
        `Cannot resolve comment #${num}: missing passing verification for the current "done" outcome.`
      );
    }
    if (verRow.stale_at) {
      throw new DbError(
        409,
        `Cannot resolve comment #${num}: verification is stale (${String(verRow.stale_reason || "superseded")}).`
      );
    }
    if (String(verRow.verdict) !== "pass") {
      throw new DbError(
        409,
        `Cannot resolve comment #${num}: latest verification verdict is "${String(verRow.verdict)}" (must be "pass").`
      );
    }
    const verEvRevId = verRow.evidence_revision_id ? String(verRow.evidence_revision_id) : null;
    if (evRevId && verEvRevId !== evRevId) {
      throw new DbError(
        409,
        `Cannot resolve comment #${num}: verification evidence revision does not match the current outcome's evidence revision.`
      );
    }
    return verRow.is_independent ? String(verRow.author) : null;
  }

  listAllComments(opts?: {
    projectId?: string;
    status?: CommentStatus | "all";
    includeCrops?: boolean;
  }): Array<
    CommentThread & { projectSlug: string; projectName: string; pageSlug: string; pagePath: string; pageTitle: string }
  > {
    const projects = opts?.projectId
      ? [this.getProject(opts.projectId)].filter((p): p is Project => !!p)
      : this.listProjects();

    const results: Array<
      CommentThread & { projectSlug: string; projectName: string; pageSlug: string; pagePath: string; pageTitle: string }
    > = [];

    for (const proj of projects) {
      const pages = this.listPages(proj.id);
      for (const pg of pages) {
        const list = this.listComments(pg.id, {
          status: opts?.status || "open",
          includeCrops: opts?.includeCrops,
        });
        for (const c of list) {
          results.push({
            ...c,
            projectSlug: proj.slug,
            projectName: proj.name,
            pageSlug: pg.slug,
            pagePath: pg.path,
            pageTitle: pg.title,
          });
        }
      }
    }

    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return results;
  }

  getComment(commentId: string, opts?: { includeCrops?: boolean }): CommentThread | null {
    const row = this.db.prepare(`SELECT page_id FROM comments WHERE id = ?`).get(commentId) as
      | { page_id: string }
      | undefined;
    if (!row) return null;
    return this.listComments(row.page_id, { includeCrops: opts?.includeCrops }).find((c) => c.id === commentId) || null;
  }

  private insertAttachments(
    commentId: string,
    replyId: string | null,
    attachments: Array<{
      assetFilename: string;
      originalName: string;
      mimeType: string;
      byteSize: number;
      naturalWidth: number;
      naturalHeight: number;
    }>,
    ts: string
  ): void {
    const stmt = this.db.prepare(
      `INSERT INTO comment_attachments
       (id, comment_id, reply_id, asset_filename, original_name, mime_type, byte_size, natural_width, natural_height, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const att of attachments) {
      stmt.run(
        makeId("att"),
        commentId,
        replyId,
        att.assetFilename,
        att.originalName,
        att.mimeType,
        att.byteSize,
        att.naturalWidth,
        att.naturalHeight,
        ts
      );
    }
  }

  createComment(input: {
    pageId: string;
    itemId?: string | null;
    revisionId?: string | null;
    x: number;
    y: number;
    width?: number | null;
    height?: number | null;
    body: string;
    appliesEverywhere?: boolean;
    raisedBeforeCommentId?: string | null;
    attachments?: Array<{
      assetFilename: string;
      originalName: string;
      mimeType: string;
      byteSize: number;
      naturalWidth: number;
      naturalHeight: number;
    }>;
    author?: string;
    authorType?: ActorType;
  }): CommentThread {
    const page = this.assertPageActive(this.getPageById(input.pageId), input.pageId);

    const maxNumRow = this.db
      .prepare(`SELECT COALESCE(MAX(number), 0) AS m FROM comments WHERE page_id = ?`)
      .get(input.pageId) as { m: number };
    const number = Number(maxNumRow.m) + 1;

    let revisionId = input.revisionId ?? null;
    let itemTitle: string | null = null;
    if (input.itemId) {
      const item = this.getItem(input.itemId);
      if (!item || item.pageId !== input.pageId) {
        throw new Error(`Item ${input.itemId} does not belong to page ${input.pageId}`);
      }
      itemTitle = item.title;
      if (revisionId) {
        if (!item.revisions.some((r) => r.id === revisionId)) {
          throw new Error(`Revision ${revisionId} does not belong to item ${input.itemId}`);
        }
      } else {
        revisionId = item.currentRevisionId;
      }
    } else if (revisionId) {
      throw new Error("revisionId cannot be set without an itemId");
    }

    let raisedBeforeCommentId: string | null = null;
    if (input.raisedBeforeCommentId) {
      const target = this.validateRaisedBeforeTarget(page.projectId, null, input.raisedBeforeCommentId);
      raisedBeforeCommentId = target.id;
    }

    const id = makeId("cmt");
    const ts = nowIso();
    const { actor: author, actorType: authorType } = resolveDbActor(input.author, input.authorType);
    const trimmedBody = (input.body || "").trim();
    const attachments = input.attachments || [];
    const appliesEverywhere = input.appliesEverywhere ? 1 : 0;

    const hasArea =
      input.itemId != null &&
      typeof input.width === "number" &&
      typeof input.height === "number" &&
      Number.isFinite(input.width) &&
      Number.isFinite(input.height) &&
      input.width > 0 &&
      input.height > 0;
    const width = hasArea ? Number(Math.min(100, input.width!).toFixed(2)) : null;
    const height = hasArea ? Number(Math.min(100, input.height!).toFixed(2)) : null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO comments
           (id, page_id, item_id, revision_id, number, x, y, width, height, author, author_type, body, status, applies_everywhere, raised_before_comment_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`
        )
        .run(
          id,
          input.pageId,
          input.itemId ?? null,
          revisionId,
          number,
          Number(input.x.toFixed(2)),
          Number(input.y.toFixed(2)),
          width,
          height,
          author,
          authorType,
          trimmedBody,
          appliesEverywhere,
          raisedBeforeCommentId,
          ts,
          ts
        );

      if (attachments.length > 0) {
        this.insertAttachments(id, null, attachments, ts);
      }

      if (raisedBeforeCommentId) {
        this.reopenLinkedCommentInTx(raisedBeforeCommentId, author, authorType, ts);
      }

      this.db.prepare(`UPDATE pages SET updated_at = ? WHERE id = ?`).run(ts, page.id);
      this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, page.projectId);

      const summaryText =
        trimmedBody || (attachments.length === 1 ? `[attached ${attachments[0].originalName}]` : `[attached ${attachments.length} images]`);

      this.recordHistory({
        projectId: page.projectId,
        pageId: page.id,
        entityType: "comment",
        entityId: id,
        action: "created",
        actor: author,
        actorType: authorType,
        summary: `Pinned #${number}${itemTitle ? ` on "${itemTitle}"` : ""}: ${summaryText.slice(0, 80)}`,
        payload: {
          number,
          itemId: input.itemId ?? null,
          x: input.x,
          y: input.y,
          width,
          height,
          body: trimmedBody,
          appliesEverywhere: Boolean(appliesEverywhere),
          raisedBeforeCommentId,
          attachmentCount: attachments.length,
        },
      });
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    return this.getComment(id, { includeCrops: true })!;
  }

  private validateRaisedBeforeTarget(
    projectId: string,
    selfCommentId: string | null,
    targetCommentId: string
  ): { id: string; pageId: string; number: number; status: CommentStatus } {
    const trimmed = targetCommentId.trim();
    if (!trimmed) {
      throw new DbError(400, "raisedBeforeCommentId cannot be empty");
    }
    if (selfCommentId && trimmed === selfCommentId) {
      throw new DbError(400, "A comment cannot be linked to itself");
    }
    const row = this.db
      .prepare(
        `SELECT c.id, c.page_id, c.number, c.status, pg.project_id
         FROM comments c
         JOIN pages pg ON pg.id = c.page_id
         WHERE c.id = ?`
      )
      .get(trimmed) as
      | { id: string; page_id: string; number: number; status: string; project_id: string }
      | undefined;
    if (!row) {
      throw new DbError(404, `Linked comment not found: ${trimmed}`);
    }
    if (String(row.project_id) !== projectId) {
      throw new DbError(400, `Linked comment ${trimmed} does not belong to the same project`);
    }
    return {
      id: String(row.id),
      pageId: String(row.page_id),
      number: Number(row.number),
      status: String(row.status) as CommentStatus,
    };
  }

  private reopenLinkedCommentInTx(
    targetCommentId: string,
    actor: string,
    actorType: ActorType,
    ts: string
  ): void {
    const row = this.db
      .prepare(
        `SELECT c.id, c.page_id, c.number, c.status, pg.project_id
         FROM comments c
         JOIN pages pg ON pg.id = c.page_id
         WHERE c.id = ?`
      )
      .get(targetCommentId) as
      | { id: string; page_id: string; number: number; status: string; project_id: string }
      | undefined;
    if (!row || String(row.status) !== "resolved") return;
    this.db
      .prepare(
        `UPDATE comments
         SET status = 'open', resolved_by = NULL, resolved_by_type = NULL,
             resolved_at = NULL, resolved_commit_sha = NULL,
             accepted_at = NULL, accepted_by = NULL, updated_at = ?
         WHERE id = ?`
      )
      .run(ts, targetCommentId);
    this.markCommentOutcomesStale(targetCommentId, "Reopened via repeat feedback link", ts);
    this.recordHistory({
      projectId: String(row.project_id),
      pageId: String(row.page_id),
      entityType: "comment",
      entityId: targetCommentId,
      action: "reopened",
      actor,
      actorType,
      summary: `Reopened comment #${row.number} (raised again)`,
      payload: { reason: "raised_before_link" },
    });
  }

  updateComment(
    commentId: string,
    patch: {
      body?: string;
      x?: number;
      y?: number;
      width?: number | null;
      height?: number | null;
      status?: CommentStatus;
      appliesEverywhere?: boolean;
      raisedBeforeCommentId?: string | null;
      commitSha?: string | null;
      actor?: string;
      actorType?: ActorType;
    }
  ): CommentThread | null {
    const existing = this.getComment(commentId);
    if (!existing) return null;
    const page = this.getPageById(existing.pageId);
    const ts = nowIso();
    const { actor, actorType } = resolveDbActor(patch.actor, patch.actorType);

    const body = patch.body !== undefined ? patch.body.trim() : existing.body;
    const x = patch.x !== undefined ? Number(patch.x.toFixed(2)) : existing.x;
    const y = patch.y !== undefined ? Number(patch.y.toFixed(2)) : existing.y;
    const width =
      patch.width === null
        ? null
        : patch.width !== undefined && patch.width > 0
          ? Number(Math.min(100, patch.width).toFixed(2))
          : existing.width;
    const height =
      patch.height === null
        ? null
        : patch.height !== undefined && patch.height > 0
          ? Number(Math.min(100, patch.height).toFixed(2))
          : existing.height;
    const status = patch.status !== undefined ? patch.status : existing.status;
    const appliesEverywhere =
      patch.appliesEverywhere !== undefined
        ? patch.appliesEverywhere
          ? 1
          : 0
        : existing.appliesEverywhere
          ? 1
          : 0;
    const commitSha = normalizeCommitSha(patch.commitSha);

    if (actorType !== "human") {
      if (patch.body !== undefined && body !== existing.body && existing.authorType === "human") {
        throw new DbError(
          403,
          `Non-human actors cannot edit the body of human-authored comment #${existing.number}. Post a reply or record an outcome instead.`
        );
      }
      if (patch.appliesEverywhere === false && existing.appliesEverywhere) {
        throw new DbError(
          403,
          `Only a human reviewer can clear "Applies everywhere" on comment #${existing.number}. Cover all active visual slots in slotsChecked instead.`
        );
      }
    }

    let raisedBeforeCommentId = existing.raisedBeforeCommentId ?? null;
    let newlyLinkedTargetId: string | null = null;
    if (patch.raisedBeforeCommentId !== undefined) {
      if (patch.raisedBeforeCommentId === null || patch.raisedBeforeCommentId === "") {
        raisedBeforeCommentId = null;
      } else {
        const target = this.validateRaisedBeforeTarget(
          page!.projectId,
          existing.id,
          patch.raisedBeforeCommentId
        );
        raisedBeforeCommentId = target.id;
        if (raisedBeforeCommentId !== (existing.raisedBeforeCommentId ?? null)) {
          newlyLinkedTargetId = raisedBeforeCommentId;
        }
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Only enforce resolve gate and update resolution fields when transitioning open -> resolved;
      // re-sending status: "resolved" on an already-resolved/accepted comment leaves resolution & acceptance untouched.
      let resolvedBy = existing.resolvedBy;
      let resolvedByType: ActorType | null = existing.resolvedByType ?? null;
      let resolvedAt = existing.resolvedAt;
      let resolvedCommitSha = existing.resolvedCommitSha;
      let acceptedAt = existing.acceptedAt ?? null;
      let acceptedBy = existing.acceptedBy ?? null;

      if (patch.status === "resolved" && existing.status !== "resolved") {
        resolvedBy = actor;
        resolvedByType = actorType;
        resolvedAt = ts;
        resolvedCommitSha = commitSha;
        acceptedBy = this.resolveAcceptorInTx(existing.id, actorType, actor);
        acceptedAt = acceptedBy ? ts : null;
      } else if (patch.status === "resolved" && commitSha && !existing.resolvedCommitSha) {
        resolvedCommitSha = commitSha;
      } else if (patch.status === "open" && existing.status !== "open") {
        resolvedBy = null;
        resolvedByType = null;
        resolvedAt = null;
        resolvedCommitSha = null;
        acceptedAt = null;
        acceptedBy = null;
      }

      this.db
        .prepare(
          `UPDATE comments
           SET body = ?, x = ?, y = ?, width = ?, height = ?, status = ?,
               resolved_by = ?, resolved_by_type = ?, resolved_at = ?, resolved_commit_sha = ?,
               accepted_at = ?, accepted_by = ?,
               applies_everywhere = ?, raised_before_comment_id = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          body,
          x,
          y,
          width,
          height,
          status,
          resolvedBy,
          resolvedByType,
          resolvedAt,
          resolvedCommitSha,
          acceptedAt,
          acceptedBy,
          appliesEverywhere,
          raisedBeforeCommentId,
          ts,
          existing.id
        );

      // Mark outcomes/verifications stale on human edit, pin/area change, or reopen
      const reopened = patch.status === "open" && existing.status !== "open";
      const geomChanged =
        (patch.x !== undefined && x !== existing.x) ||
        (patch.y !== undefined && y !== existing.y) ||
        (patch.width !== undefined && width !== existing.width) ||
        (patch.height !== undefined && height !== existing.height);
      const humanEdited =
        actorType === "human" &&
        ((patch.body !== undefined && body !== existing.body) ||
          (patch.appliesEverywhere !== undefined && Boolean(appliesEverywhere) !== Boolean(existing.appliesEverywhere)) ||
          geomChanged);
      if (reopened) {
        this.markCommentOutcomesStale(existing.id, "Comment was reopened", ts);
      } else if (humanEdited) {
        this.markCommentOutcomesStale(
          existing.id,
          geomChanged ? "Human moved pin or changed area after outcome" : "Human edited comment after outcome",
          ts
        );
      }

      if (newlyLinkedTargetId) {
        this.reopenLinkedCommentInTx(newlyLinkedTargetId, actor, actorType, ts);
      }

      let action = "updated";
      let summary = `Edited comment #${existing.number}`;
      if (patch.status === "resolved" && existing.status !== "resolved") {
        action = "resolved";
        summary = `Resolved comment #${existing.number}`;
      } else if (reopened) {
        action = "reopened";
        summary = `Reopened comment #${existing.number}`;
      } else if ((patch.x !== undefined || patch.y !== undefined) && patch.body === undefined) {
        action = "moved";
        summary = `Moved pin #${existing.number}`;
      }

      this.recordHistory({
        projectId: page?.projectId ?? null,
        pageId: existing.pageId,
        entityType: "comment",
        entityId: existing.id,
        action,
        actor,
        actorType,
        summary,
        payload: {
          number: existing.number,
          before: existing.body,
          after: body,
          status,
          x,
          y,
          width,
          height,
          appliesEverywhere: Boolean(appliesEverywhere),
          raisedBeforeCommentId,
          commitSha: action === "resolved" ? resolvedCommitSha : commitSha,
        },
      });

      this.reconcileActiveRoundsForPage(existing.pageId);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    return this.getComment(existing.id, { includeCrops: true });
  }

  acceptComment(
    commentId: string,
    opts?: { actor?: string; actorType?: ActorType }
  ): CommentThread | null {
    const { actor, actorType } = resolveDbActor(opts?.actor, opts?.actorType);
    if (actorType !== "human") {
      throw new DbError(403, "Only a human reviewer can accept AI-resolved comments.");
    }
    const existing = this.getComment(commentId);
    if (!existing) return null;
    if (existing.status !== "resolved") {
      throw new DbError(409, `Comment #${existing.number} is not resolved`);
    }
    const page = this.getPageById(existing.pageId);
    const ts = nowIso();
    this.db
      .prepare(`UPDATE comments SET accepted_at = ?, accepted_by = ?, updated_at = ? WHERE id = ?`)
      .run(ts, actor, ts, existing.id);
    this.recordHistory({
      projectId: page?.projectId ?? null,
      pageId: existing.pageId,
      entityType: "comment",
      entityId: existing.id,
      action: "accepted",
      actor,
      actorType,
      summary: `Accepted AI resolution on #${existing.number}`,
      payload: { number: existing.number },
    });
    return this.getComment(existing.id, { includeCrops: true });
  }

  acceptAllComments(
    pageId: string,
    opts?: { actor?: string; actorType?: ActorType }
  ): { acceptedCount: number } {
    const { actor, actorType } = resolveDbActor(opts?.actor, opts?.actorType);
    if (actorType !== "human") {
      throw new DbError(403, "Only a human reviewer can accept AI-resolved comments.");
    }
    const page = this.getPageById(pageId);
    if (!page) throw new DbError(404, `Page not found: ${pageId}`);
    const ts = nowIso();
    const res = this.db
      .prepare(
        `UPDATE comments
         SET accepted_at = ?, accepted_by = ?, updated_at = ?
         WHERE page_id = ? AND status = 'resolved' AND accepted_at IS NULL`
      )
      .run(ts, actor, ts, pageId);
    const acceptedCount = Number(res.changes ?? 0);
    if (acceptedCount > 0) {
      this.recordHistory({
        projectId: page.projectId,
        pageId,
        entityType: "page",
        entityId: pageId,
        action: "accepted_all",
        actor,
        actorType,
        summary: `Accepted ${acceptedCount} AI-resolved ${acceptedCount === 1 ? "comment" : "comments"}`,
        payload: { acceptedCount },
      });
    }
    return { acceptedCount };
  }

  searchProjectComments(
    projectId: string,
    query: string,
    opts?: { excludeCommentId?: string; limit?: number }
  ): LinkedCommentSummary[] {
    const limit = Math.max(1, Math.min(50, opts?.limit ?? 20));
    const q = query.trim();
    const numMatch = /^#?(\d+)$/.exec(q);
    let rows: Array<{ id: string }>;
    if (numMatch) {
      rows = this.db
        .prepare(
          `SELECT c.id FROM comments c
           JOIN pages pg ON pg.id = c.page_id
           WHERE pg.project_id = ? AND (? IS NULL OR c.id != ?)
             AND (c.number = ? OR c.body LIKE ?)
           ORDER BY c.created_at DESC
           LIMIT ?`
        )
        .all(
          projectId,
          opts?.excludeCommentId ?? null,
          opts?.excludeCommentId ?? null,
          Number(numMatch[1]),
          `%${q}%`,
          limit
        ) as Array<{ id: string }>;
    } else if (q) {
      rows = this.db
        .prepare(
          `SELECT c.id FROM comments c
           JOIN pages pg ON pg.id = c.page_id
           WHERE pg.project_id = ? AND (? IS NULL OR c.id != ?)
             AND (c.body LIKE ? OR pg.title LIKE ? OR pg.slug LIKE ?)
           ORDER BY c.created_at DESC
           LIMIT ?`
        )
        .all(
          projectId,
          opts?.excludeCommentId ?? null,
          opts?.excludeCommentId ?? null,
          `%${q}%`,
          `%${q}%`,
          `%${q}%`,
          limit
        ) as Array<{ id: string }>;
    } else {
      rows = this.db
        .prepare(
          `SELECT c.id FROM comments c
           JOIN pages pg ON pg.id = c.page_id
           WHERE pg.project_id = ? AND (? IS NULL OR c.id != ?)
           ORDER BY c.created_at DESC
           LIMIT ?`
        )
        .all(
          projectId,
          opts?.excludeCommentId ?? null,
          opts?.excludeCommentId ?? null,
          limit
        ) as Array<{ id: string }>;
    }
    const ids = rows.map((r) => String(r.id));
    const map = this.loadLinkedCommentSummaries(ids);
    return ids.map((id) => map.get(id)).filter((x): x is LinkedCommentSummary => Boolean(x));
  }

  deleteComment(commentId: string, actor?: string, actorType?: ActorType): boolean {
    const existing = this.getComment(commentId);
    if (!existing) return false;
    const resolved = resolveDbActor(actor, actorType);
    if (resolved.actorType !== "human") {
      if (existing.authorType === "human") {
        throw new DbError(
          403,
          `Non-human actors cannot delete human-authored comment #${existing.number}. Record an outcome (disagree/question/partial) or reply instead.`
        );
      }
      if (existing.replies.some((r) => r.authorType === "human")) {
        throw new DbError(
          403,
          `Non-human actors cannot delete comment #${existing.number} because a human has replied in this thread. Record an outcome or reply instead.`
        );
      }
    }
    const page = this.getPageById(existing.pageId);
    this.db.prepare(`DELETE FROM comments WHERE id = ?`).run(existing.id);
    this.reconcileActiveRoundsForPage(existing.pageId);

    this.recordHistory({
      projectId: page?.projectId ?? null,
      pageId: existing.pageId,
      entityType: "comment",
      entityId: existing.id,
      action: "deleted",
      actor: resolved.actor,
      actorType: resolved.actorType,
      summary: `Deleted comment #${existing.number}`,
      payload: { number: existing.number, body: existing.body, replies: existing.replies },
    });
    return true;
  }

  addReply(input: {
    commentId: string;
    body: string;
    commitSha?: string | null;
    resolve?: boolean;
    attachments?: Array<{
      assetFilename: string;
      originalName: string;
      mimeType: string;
      byteSize: number;
      naturalWidth: number;
      naturalHeight: number;
    }>;
    author?: string;
    authorType?: ActorType;
  }): { comment: CommentThread; reply: CommentReply } | null {
    const existing = this.getComment(input.commentId);
    if (!existing) return null;
    const page = this.getPageById(existing.pageId);

    const id = makeId("rep");
    const ts = nowIso();
    const { actor: author, actorType: authorType } = resolveDbActor(input.author, input.authorType);
    const trimmedBody = (input.body || "").trim();
    const commitSha = normalizeCommitSha(input.commitSha);
    const attachments = input.attachments || [];

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const liveRow = this.db
        .prepare(`SELECT status FROM comments WHERE id = ?`)
        .get(existing.id) as { status: string } | undefined;
      const alreadyResolved = liveRow?.status === "resolved";

      // If atomic resolve is requested on an open comment, enforce the resolve gate BEFORE writing the reply
      const acceptedBy = input.resolve && !alreadyResolved
        ? this.resolveAcceptorInTx(existing.id, authorType, author)
        : null;

      this.db
        .prepare(
          `INSERT INTO comment_replies (id, comment_id, author, author_type, body, commit_sha, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, existing.id, author, authorType, trimmedBody, commitSha, ts, ts);

      if (attachments.length > 0) {
        this.insertAttachments(existing.id, id, attachments, ts);
      }

      if (authorType === "human" && !input.resolve) {
        this.markCommentOutcomesStale(existing.id, "Human replied after outcome", ts);
      }

      if (input.resolve && !alreadyResolved) {
        const acceptedAt = acceptedBy ? ts : null;
        this.db
          .prepare(
            `UPDATE comments
             SET status = 'resolved',
                 resolved_by = ?,
                 resolved_by_type = ?,
                 resolved_at = COALESCE(resolved_at, ?),
                 resolved_commit_sha = COALESCE(?, resolved_commit_sha),
                 accepted_at = ?,
                 accepted_by = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(author, authorType, ts, commitSha, acceptedAt, acceptedBy, ts, existing.id);
      } else {
        // A follow-up reply --resolve can supply the commit missing from an automatic resolution.
        this.db.prepare(
          `UPDATE comments SET updated_at = ?, resolved_commit_sha = COALESCE(resolved_commit_sha, ?) WHERE id = ?`
        ).run(ts, input.resolve ? commitSha : null, existing.id);
      }

      if (page) {
        this.db.prepare(`UPDATE pages SET updated_at = ? WHERE id = ?`).run(ts, page.id);
        this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, page.projectId);
      }

      const summaryText =
        trimmedBody || (attachments.length === 1 ? `[attached ${attachments[0].originalName}]` : `[attached ${attachments.length} images]`);

      this.recordHistory({
        projectId: page?.projectId ?? null,
        pageId: existing.pageId,
        entityType: "reply",
        entityId: id,
        action: "replied",
        actor: author,
        actorType: authorType,
        summary: `Replied on #${existing.number}: ${summaryText.slice(0, 80)}`,
        payload: {
          commentId: existing.id,
          number: existing.number,
          body: trimmedBody,
          commitSha,
          resolved: Boolean(input.resolve),
          attachmentCount: attachments.length,
        },
      });

      if (input.resolve && existing.status !== "resolved") {
        this.recordHistory({
          projectId: page?.projectId ?? null,
          pageId: existing.pageId,
          entityType: "comment",
          entityId: existing.id,
          action: "resolved",
          actor: author,
          actorType: authorType,
          summary: `Resolved comment #${existing.number}`,
          payload: { number: existing.number, commitSha },
        });
      }

      this.reconcileActiveRoundsForPage(existing.pageId);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    const updated = this.getComment(existing.id, { includeCrops: true })!;
    const reply = updated.replies.find((r) => r.id === id)!;
    return { comment: updated, reply };
  }

  // ---------- Outcomes & Verifications ----------

  private resolveCommentOnPage(
    pageId: string,
    commentRef: string | number
  ): CommentThread | null {
    const all = this.listComments(pageId, { status: "all" });
    if (typeof commentRef === "number" && Number.isInteger(commentRef)) {
      return all.find((c) => c.number === commentRef) || null;
    }
    const raw = String(commentRef).trim();
    const byId = all.find((c) => c.id === raw);
    if (byId) return byId;
    const numMatch = /^#?(\d+)$/.exec(raw);
    if (numMatch) {
      const num = Number(numMatch[1]);
      return all.find((c) => c.number === num) || null;
    }
    return null;
  }

  private validateAndPrepareOutcome(
    pageId: string,
    input: {
      comment: string | number;
      outcome: CommentOutcomeKind;
      explanation: string;
      evidenceRevisionId?: string | null;
      evidenceSlot?: string | null;
      evidenceItemId?: string | null;
      evidenceBox?: EvidenceBox | null;
      noVisualReason?: string | null;
      slotsChecked?: Array<string | { slotKey: string; note?: string | null }> | null;
      author?: string;
      authorType?: ActorType;
      commitSha?: string | null;
    }
  ): {
    comment: CommentThread;
    outcome: CommentOutcomeKind;
    explanation: string;
    evidenceRevisionId: string | null;
    evidenceItemId: string | null;
    evidenceSlotKey: string | null;
    evidenceBox: EvidenceBox | null;
    noVisualReason: string | null;
    slotsChecked: SlotCheckEntry[] | null;
    author: string;
    authorType: ActorType;
    commitSha: string | null;
  } {
    const comment = this.resolveCommentOnPage(pageId, input.comment);
    if (!comment) {
      throw new DbError(404, `Comment not found on page: ${String(input.comment)}`);
    }
    const validOutcomes: CommentOutcomeKind[] = ["done", "partial", "disagree", "question"];
    if (!validOutcomes.includes(input.outcome)) {
      throw new DbError(
        400,
        `Invalid outcome "${String(input.outcome)}" for comment #${comment.number}; must be one of: ${validOutcomes.join(", ")}`
      );
    }
    const explanation = typeof input.explanation === "string" ? input.explanation.trim() : "";
    if (!explanation) {
      throw new DbError(400, `Comment #${comment.number}: explanation must be non-empty`);
    }

    const { actor: author, actorType: authorType } = resolveDbActor(input.author, input.authorType);
    const commitSha = normalizeCommitSha(input.commitSha);

    let evidenceRevisionId: string | null = null;
    let evidenceItemId: string | null = null;
    let evidenceSlotKey: string | null = null;
    let evidenceBox: EvidenceBox | null = null;
    const noVisualReason: string | null =
      typeof input.noVisualReason === "string" && input.noVisualReason.trim()
        ? input.noVisualReason.trim()
        : null;
    let slotsChecked: SlotCheckEntry[] | null = null;

    if (input.evidenceBox != null) {
      const b = input.evidenceBox;
      if (
        typeof b.x !== "number" ||
        !Number.isFinite(b.x) ||
        typeof b.y !== "number" ||
        !Number.isFinite(b.y) ||
        typeof b.width !== "number" ||
        !Number.isFinite(b.width) ||
        typeof b.height !== "number" ||
        !Number.isFinite(b.height) ||
        b.x < 0 ||
        b.x > 100 ||
        b.y < 0 ||
        b.y > 100 ||
        b.width <= 0 ||
        b.width > 100 ||
        b.height <= 0 ||
        b.height > 100
      ) {
        throw new DbError(
          400,
          `Comment #${comment.number}: evidenceBox must have finite x, y in [0,100] and width, height in (0,100]`
        );
      }
      evidenceBox = {
        x: Number(b.x.toFixed(2)),
        y: Number(b.y.toFixed(2)),
        width: Number(b.width.toFixed(2)),
        height: Number(b.height.toFixed(2)),
      };
    }

    if (input.outcome === "done") {
      const items = this.listItems(pageId, { includeArchived: true });
      const activeVisualItems = items.filter((it) => !it.archivedAt && it.kind === "image");

      const hasVisualRef = Boolean(
        input.evidenceRevisionId || input.evidenceSlot || input.evidenceItemId
      );
      if (!hasVisualRef && !noVisualReason) {
        throw new DbError(
          400,
          `Comment #${comment.number}: "done" outcome requires visual evidence (evidenceRevisionId or evidenceSlot) or an explicit noVisualReason`
        );
      }

      if (hasVisualRef) {
        let targetItem: CanvasItem | undefined;
        let targetRev: ItemRevision | undefined;

        if (input.evidenceRevisionId) {
          for (const it of items) {
            const hit = it.revisions.find((rv) => rv.id === input.evidenceRevisionId);
            if (hit) {
              targetItem = it;
              targetRev = hit;
              break;
            }
          }
          if (!targetItem || !targetRev) {
            throw new DbError(
              400,
              `Comment #${comment.number}: evidenceRevisionId "${input.evidenceRevisionId}" not found on this page`
            );
          }
        } else if (input.evidenceSlot) {
          const slotKey = input.evidenceSlot.trim();
          targetItem = items.find((it) => !it.archivedAt && it.slotKey === slotKey);
          if (!targetItem) {
            throw new DbError(
              400,
              `Comment #${comment.number}: evidenceSlot "${slotKey}" not found as an active slot on this page`
            );
          }
          targetRev = targetItem.revisions[targetItem.revisions.length - 1];
        } else if (input.evidenceItemId) {
          targetItem = items.find((it) => it.id === input.evidenceItemId);
          if (!targetItem) {
            throw new DbError(
              400,
              `Comment #${comment.number}: evidenceItemId "${input.evidenceItemId}" not found on this page`
            );
          }
          targetRev = targetItem.revisions[targetItem.revisions.length - 1];
        }

        if (!targetItem || !targetRev) {
          throw new DbError(
            400,
            `Comment #${comment.number}: evidence target has no revisions`
          );
        }

        // Reject evidence on an archived item
        if (targetItem.archivedAt) {
          throw new DbError(
            409,
            `Comment #${comment.number}: evidence revision ${targetRev.id} belongs to archived item "${targetItem.title}". Upload evidence to an active slot instead.`
          );
        }

        // Check revision is newer than comment
        if (targetRev.createdAt <= comment.createdAt) {
          throw new DbError(
            409,
            `Comment #${comment.number}: evidence revision ${targetRev.id} (v${targetRev.version}) was created before or at the same time as the comment. Upload a newer revision after the comment.`
          );
        }

        // Check identical-content re-upload against pinned revision
        if (comment.itemId && comment.pinnedRevisionId) {
          const pinnedItem = items.find((it) => it.id === comment.itemId);
          const pinnedRev = pinnedItem?.revisions.find((rv) => rv.id === comment.pinnedRevisionId);
          if (
            pinnedRev?.contentHash &&
            targetRev.contentHash &&
            pinnedRev.contentHash === targetRev.contentHash
          ) {
            throw new DbError(
              409,
              `Comment #${comment.number}: evidence revision ${targetRev.id} has identical content to the pinned revision ${pinnedRev.id} and is not valid evidence.`
            );
          }
        }

        // When evidence is on another slot, also reject if identical to that slot's latest revision from before the comment
        // (comparing only against the pre-comment latest revision allows a legitimate revert to an older version).
        if (targetItem.id !== comment.itemId && targetRev.contentHash) {
          const preCommentTargetRevs = targetItem.revisions.filter(
            (rv) => rv.id !== targetRev.id && rv.createdAt <= comment.createdAt
          );
          const latestPreCommentTargetRev = preCommentTargetRevs[preCommentTargetRevs.length - 1];
          if (
            latestPreCommentTargetRev?.contentHash &&
            latestPreCommentTargetRev.contentHash === targetRev.contentHash
          ) {
            throw new DbError(
              409,
              `Comment #${comment.number}: evidence revision ${targetRev.id} on "${targetItem.title}" has identical content to that slot's pre-comment revision ${latestPreCommentTargetRev.id} and is not valid evidence.`
            );
          }
        }

        // Check evidence revision is the latest on its item (otherwise immediately stale)
        const latestRev = targetItem.revisions[targetItem.revisions.length - 1];
        if (latestRev && latestRev.id !== targetRev.id) {
          throw new DbError(
            409,
            `Comment #${comment.number}: evidence revision ${targetRev.id} is superseded by newer revision ${latestRev.id} on "${targetItem.title}".`
          );
        }

        evidenceRevisionId = targetRev.id;
        evidenceItemId = targetItem.id;
        evidenceSlotKey = targetItem.slotKey ?? null;
      }

      // Enforce "Applies everywhere" slot coverage
      if (comment.appliesEverywhere) {
        const rawList = Array.isArray(input.slotsChecked) ? input.slotsChecked : [];
        const normalizedEntries: SlotCheckEntry[] = [];
        const checkedKeySet = new Set<string>();
        for (const entry of rawList) {
          if (typeof entry === "string") {
            const k = entry.trim();
            if (!k) continue;
            checkedKeySet.add(k);
            const matched = activeVisualItems.find((it) => it.slotKey === k || it.id === k);
            normalizedEntries.push({
              slotKey: matched?.slotKey || k,
              itemId: matched?.id ?? null,
              revisionId: matched?.currentRevisionId ?? null,
              note: null,
            });
          } else if (entry && typeof entry === "object" && typeof entry.slotKey === "string") {
            const k = entry.slotKey.trim();
            if (!k) continue;
            checkedKeySet.add(k);
            const matched = activeVisualItems.find((it) => it.slotKey === k || it.id === k);
            normalizedEntries.push({
              slotKey: matched?.slotKey || k,
              itemId: matched?.id ?? null,
              revisionId: matched?.currentRevisionId ?? null,
              note: typeof entry.note === "string" && entry.note.trim() ? entry.note.trim() : null,
            });
          }
        }

        const missingSlots: string[] = [];
        for (const it of activeVisualItems) {
          const key = it.slotKey || it.id;
          if (!checkedKeySet.has(key) && (!it.slotKey || !checkedKeySet.has(it.slotKey)) && !checkedKeySet.has(it.id)) {
            missingSlots.push(it.slotKey ? `${it.slotKey} ("${it.title}")` : `${it.id} ("${it.title}")`);
          }
        }
        if (missingSlots.length > 0) {
          throw new DbError(
            409,
            `Comment #${comment.number} applies everywhere; missing slotsChecked coverage for: ${missingSlots.join(", ")}`
          );
        }
        slotsChecked = normalizedEntries;
      }
    }

    return {
      comment,
      outcome: input.outcome,
      explanation,
      evidenceRevisionId,
      evidenceItemId,
      evidenceSlotKey,
      evidenceBox,
      noVisualReason,
      slotsChecked,
      author,
      authorType,
      commitSha,
    };
  }

  recordOutcome(
    commentId: string,
    input: {
      outcome: CommentOutcomeKind;
      explanation: string;
      evidenceRevisionId?: string | null;
      evidenceSlot?: string | null;
      evidenceItemId?: string | null;
      evidenceBox?: EvidenceBox | null;
      noVisualReason?: string | null;
      slotsChecked?: Array<string | { slotKey: string; note?: string | null }> | null;
      author?: string;
      authorType?: ActorType;
      commitSha?: string | null;
    }
  ): { comment: CommentThread; outcome: CommentOutcome } {
    const existing = this.getComment(commentId);
    if (!existing) throw new DbError(404, `Comment not found: ${commentId}`);
    const bulk = this.bulkRecordOutcomes(existing.pageId, {
      outcomes: [{ ...input, comment: existing.id }],
      author: input.author,
      authorType: input.authorType,
      commitSha: input.commitSha,
    });
    return bulk.results[0]!;
  }

  bulkRecordOutcomes(
    pageId: string,
    input: {
      dryRun?: boolean;
      author?: string;
      authorType?: ActorType;
      commitSha?: string | null;
      outcomes: Array<{
        comment: string | number;
        outcome: CommentOutcomeKind;
        explanation: string;
        evidenceRevisionId?: string | null;
        evidenceSlot?: string | null;
        evidenceItemId?: string | null;
        evidenceBox?: EvidenceBox | null;
        noVisualReason?: string | null;
        slotsChecked?: Array<string | { slotKey: string; note?: string | null }> | null;
        author?: string;
        commitSha?: string | null;
      }>;
    }
  ): {
    ok: boolean;
    dryRun: boolean;
    errors: BulkOperationError[];
    results: Array<{ comment: CommentThread; outcome: CommentOutcome }>;
  } {
    const page = this.assertPageActive(this.getPageById(pageId), pageId);
    if (!Array.isArray(input.outcomes) || input.outcomes.length === 0) {
      throw new DbError(400, "outcomes array must contain at least one entry");
    }

    const errors: BulkOperationError[] = [];
    const prepared: Array<ReturnType<PinboardDB["validateAndPrepareOutcome"]>> = [];

    for (let i = 0; i < input.outcomes.length; i++) {
      const entry = input.outcomes[i];
      try {
        prepared.push(
          this.validateAndPrepareOutcome(pageId, {
            ...entry,
            author: entry.author ?? input.author,
            authorType: input.authorType,
            commitSha: entry.commitSha ?? input.commitSha,
          })
        );
      } catch (err) {
        errors.push({
          index: i,
          comment: entry?.comment ?? i,
          error: err instanceof Error ? err.message : "Invalid outcome entry",
        });
      }
    }

    if (errors.length > 0) {
      const detailLines = errors.map((e) => `- ${e.error}`).join("\n");
      throw new DbError(
        409,
        `Outcome validation failed for ${errors.length} comment(s):\n${detailLines}`,
        { errors }
      );
    }

    if (input.dryRun) {
      const ts = nowIso();
      return {
        ok: true,
        dryRun: true,
        errors: [],
        results: prepared.map((p) => ({
          comment: p.comment,
          outcome: {
            id: "dry_run",
            commentId: p.comment.id,
            outcome: p.outcome,
            explanation: p.explanation,
            evidenceRevisionId: p.evidenceRevisionId,
            evidenceItemId: p.evidenceItemId,
            evidenceSlotKey: p.evidenceSlotKey,
            evidenceBox: p.evidenceBox,
            noVisualReason: p.noVisualReason,
            slotsChecked: p.slotsChecked,
            author: p.author,
            authorType: p.authorType,
            commitSha: p.commitSha,
            staleAt: null,
            staleReason: null,
            isStale: false,
            createdAt: ts,
          },
        })),
      };
    }

    const createdIds: Array<{ commentId: string; outcomeId: string }> = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const p of prepared) {
        const ts = nowIso();
        const id = makeId("out");
        this.db
          .prepare(
            `INSERT INTO comment_outcomes
             (id, comment_id, outcome, explanation, evidence_revision_id, evidence_item_id, evidence_slot_key,
              evidence_x, evidence_y, evidence_width, evidence_height, no_visual_reason, slots_checked_json,
              author, author_type, commit_sha, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            p.comment.id,
            p.outcome,
            p.explanation,
            p.evidenceRevisionId,
            p.evidenceItemId,
            p.evidenceSlotKey,
            p.evidenceBox?.x ?? null,
            p.evidenceBox?.y ?? null,
            p.evidenceBox?.width ?? null,
            p.evidenceBox?.height ?? null,
            p.noVisualReason,
            p.slotsChecked ? JSON.stringify(p.slotsChecked) : null,
            p.author,
            p.authorType,
            p.commitSha,
            ts
          );
        this.db.prepare(`UPDATE comments SET updated_at = ? WHERE id = ?`).run(ts, p.comment.id);
        this.recordHistory({
          projectId: page.projectId,
          pageId,
          entityType: "comment",
          entityId: p.comment.id,
          action: "outcome_recorded",
          actor: p.author,
          actorType: p.authorType,
          summary: `Recorded "${p.outcome}" outcome on #${p.comment.number}`,
          payload: {
            outcomeId: id,
            outcome: p.outcome,
            explanation: p.explanation,
            evidenceRevisionId: p.evidenceRevisionId,
            noVisualReason: p.noVisualReason,
          },
        });
        createdIds.push({ commentId: p.comment.id, outcomeId: id });
      }
      this.reconcileActiveRoundsForPage(pageId);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    const results = createdIds.map(({ commentId, outcomeId }) => {
      const updated = this.getComment(commentId, { includeCrops: true })!;
      const outcome = updated.outcomes!.find((o) => o.id === outcomeId)!;
      return { comment: updated, outcome };
    });
    return { ok: true, dryRun: false, errors: [], results };
  }

  recordVerification(
    commentId: string,
    input: {
      outcomeId?: string;
      verdict: CommentVerificationVerdict;
      observation: string;
      evidenceRevisionId?: string | null;
      author?: string;
      authorType?: ActorType;
      resolve?: boolean;
      commitSha?: string | null;
    }
  ): { comment: CommentThread; verification: CommentVerification } {
    const existing = this.getComment(commentId);
    if (!existing) throw new DbError(404, `Comment not found: ${commentId}`);
    const bulk = this.bulkRecordVerifications(existing.pageId, {
      verifications: [{ ...input, comment: existing.id }],
      author: input.author,
      authorType: input.authorType,
      resolve: input.resolve,
      commitSha: input.commitSha,
    });
    return bulk.results[0]!;
  }

  bulkRecordVerifications(
    pageId: string,
    input: {
      dryRun?: boolean;
      resolve?: boolean;
      author?: string;
      authorType?: ActorType;
      commitSha?: string | null;
      verifications: Array<{
        comment: string | number;
        outcomeId?: string;
        verdict: CommentVerificationVerdict;
        observation: string;
        evidenceRevisionId?: string | null;
        author?: string;
        resolve?: boolean;
        commitSha?: string | null;
      }>;
    }
  ): {
    ok: boolean;
    dryRun: boolean;
    errors: BulkOperationError[];
    results: Array<{ comment: CommentThread; verification: CommentVerification; resolved: boolean }>;
  } {
    const page = this.assertPageActive(this.getPageById(pageId), pageId);
    if (!Array.isArray(input.verifications) || input.verifications.length === 0) {
      throw new DbError(400, "verifications array must contain at least one entry");
    }

    const errors: BulkOperationError[] = [];
    const prepared: Array<{
      comment: CommentThread;
      outcome: CommentOutcome;
      verdict: CommentVerificationVerdict;
      observation: string;
      evidenceRevisionId: string | null;
      author: string;
      authorType: ActorType;
      isIndependent: boolean;
      shouldResolve: boolean;
      commitSha: string | null;
    }> = [];

    for (let i = 0; i < input.verifications.length; i++) {
      const entry = input.verifications[i];
      try {
        const comment = this.resolveCommentOnPage(pageId, entry.comment);
        if (!comment) {
          throw new DbError(404, `Comment not found on page: ${String(entry.comment)}`);
        }
        if (entry.verdict !== "pass" && entry.verdict !== "fail") {
          throw new DbError(
            400,
            `Comment #${comment.number}: verdict must be "pass" or "fail"`
          );
        }
        const observation = typeof entry.observation === "string" ? entry.observation.trim() : "";
        if (!observation) {
          throw new DbError(400, `Comment #${comment.number}: observation must be non-empty`);
        }

        const outcome = entry.outcomeId
          ? comment.outcomes?.find((o) => o.id === entry.outcomeId) ?? null
          : comment.currentOutcome ?? null;
        if (!outcome) {
          throw new DbError(
            409,
            `Comment #${comment.number}: no outcome found to verify`
          );
        }
        if (outcome.outcome !== "done") {
          throw new DbError(
            409,
            `Comment #${comment.number}: cannot verify outcome "${outcome.outcome}" (must be "done")`
          );
        }
        if (outcome.isStale) {
          throw new DbError(
            409,
            `Comment #${comment.number}: outcome ${outcome.id} is stale (${outcome.staleReason || "superseded"})`
          );
        }
        if (outcome.evidenceRevisionId) {
          if (!entry.evidenceRevisionId) {
            throw new DbError(
              400,
              `Comment #${comment.number}: evidenceRevisionId is required and must match outcome evidence (${outcome.evidenceRevisionId})`
            );
          }
          if (entry.evidenceRevisionId !== outcome.evidenceRevisionId) {
            throw new DbError(
              409,
              `Comment #${comment.number}: evidenceRevisionId "${entry.evidenceRevisionId}" does not match outcome evidence "${outcome.evidenceRevisionId}"`
            );
          }
        }

        const { actor: author, actorType: authorType } = resolveDbActor(
          entry.author ?? input.author,
          input.authorType
        );
        const isIndependent =
          author.trim().toLowerCase() !== outcome.author.trim().toLowerCase();
        const wantResolve = entry.resolve ?? input.resolve ?? (authorType === "ai" && isIndependent);
        const shouldResolve = wantResolve === true && entry.verdict === "pass";
        const commitSha = normalizeCommitSha(entry.commitSha ?? input.commitSha ?? outcome.commitSha);

        prepared.push({
          comment,
          outcome,
          verdict: entry.verdict,
          observation,
          evidenceRevisionId: entry.evidenceRevisionId ?? outcome.evidenceRevisionId ?? null,
          author,
          authorType,
          isIndependent,
          shouldResolve,
          commitSha,
        });
      } catch (err) {
        errors.push({
          index: i,
          comment: entry?.comment ?? i,
          error: err instanceof Error ? err.message : "Invalid verification entry",
        });
      }
    }

    if (errors.length > 0) {
      const detailLines = errors.map((e) => `- ${e.error}`).join("\n");
      throw new DbError(
        409,
        `Verification validation failed for ${errors.length} comment(s):\n${detailLines}`,
        { errors }
      );
    }

    if (input.dryRun) {
      const ts = nowIso();
      return {
        ok: true,
        dryRun: true,
        errors: [],
        results: prepared.map((p) => ({
          comment: p.comment,
          verification: {
            id: "dry_run",
            commentId: p.comment.id,
            outcomeId: p.outcome.id,
            verdict: p.verdict,
            observation: p.observation,
            evidenceRevisionId: p.evidenceRevisionId,
            author: p.author,
            authorType: p.authorType,
            isIndependent: p.isIndependent,
            staleAt: null,
            staleReason: null,
            isStale: false,
            createdAt: ts,
          },
          resolved: p.shouldResolve,
        })),
      };
    }

    const created: Array<{ commentId: string; verificationId: string; resolved: boolean }> = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const p of prepared) {
        const ts = nowIso();
        const id = makeId("ver");
        this.db
          .prepare(
            `INSERT INTO comment_verifications
             (id, comment_id, outcome_id, verdict, observation, evidence_revision_id,
              author, author_type, is_independent, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            p.comment.id,
            p.outcome.id,
            p.verdict,
            p.observation,
            p.evidenceRevisionId,
            p.author,
            p.authorType,
            p.isIndependent ? 1 : 0,
            ts
          );
        this.db.prepare(`UPDATE comments SET updated_at = ? WHERE id = ?`).run(ts, p.comment.id);

        this.recordHistory({
          projectId: page.projectId,
          pageId,
          entityType: "comment",
          entityId: p.comment.id,
          action: "verified",
          actor: p.author,
          actorType: p.authorType,
          summary: `Verified #${p.comment.number}: ${p.verdict} (${p.isIndependent ? "independently checked" : "self-checked"})`,
          payload: {
            verificationId: id,
            outcomeId: p.outcome.id,
            verdict: p.verdict,
            isIndependent: p.isIndependent,
            evidenceRevisionId: p.evidenceRevisionId,
          },
        });

        let resolved = false;
        if (p.shouldResolve) {
          const liveRow = this.db
            .prepare(`SELECT status FROM comments WHERE id = ?`)
            .get(p.comment.id) as { status: string } | undefined;
          if (liveRow?.status !== "resolved") {
            // Always go through the transactional resolve gate!
            const acceptedBy = this.resolveAcceptorInTx(p.comment.id, p.authorType, p.author);
            const acceptedAt = acceptedBy ? ts : null;
            this.db
              .prepare(
                `UPDATE comments
                 SET status = 'resolved',
                     resolved_by = ?,
                     resolved_by_type = ?,
                     resolved_at = COALESCE(resolved_at, ?),
                     resolved_commit_sha = COALESCE(?, resolved_commit_sha),
                     accepted_at = ?,
                     accepted_by = ?,
                     updated_at = ?
                 WHERE id = ?`
              )
              .run(
                p.author,
                p.authorType,
                ts,
                p.commitSha,
                acceptedAt,
                acceptedBy,
                ts,
                p.comment.id
              );
            this.recordHistory({
              projectId: page.projectId,
              pageId,
              entityType: "comment",
              entityId: p.comment.id,
              action: "resolved",
              actor: p.author,
              actorType: p.authorType,
              summary: `Resolved comment #${p.comment.number}`,
              payload: { number: p.comment.number, commitSha: p.commitSha },
            });
          } else if (p.isIndependent && p.authorType === "ai") {
            const reviewer = this.independentReviewerInTx(p.comment.id);
            if (reviewer) {
              this.db.prepare(
                `UPDATE comments SET accepted_at = ?, accepted_by = ?, updated_at = ?
                 WHERE id = ? AND accepted_at IS NULL AND resolved_by_type = 'ai'`
              ).run(ts, reviewer, ts, p.comment.id);
            }
          }
          resolved = true;
        }

        created.push({ commentId: p.comment.id, verificationId: id, resolved });
      }
      this.reconcileActiveRoundsForPage(pageId);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    const results = created.map(({ commentId, verificationId, resolved }) => {
      const updated = this.getComment(commentId, { includeCrops: true })!;
      const verification = updated.verifications!.find((v) => v.id === verificationId)!;
      return { comment: updated, verification, resolved };
    });
    return { ok: true, dryRun: false, errors: [], results };
  }

  updateReply(
    replyId: string,
    patch: { body: string; actor?: string; actorType?: ActorType }
  ): CommentThread | null {
    const row = this.db.prepare(`SELECT * FROM comment_replies WHERE id = ?`).get(replyId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const { actor, actorType } = resolveDbActor(patch.actor, patch.actorType);
    if (actorType !== "human" && String(row.author_type) === "human") {
      throw new DbError(
        403,
        "Non-human actors cannot edit human-authored replies. Post a new reply instead."
      );
    }
    const comment = this.getComment(String(row.comment_id));
    if (!comment) return null;
    const page = this.getPageById(comment.pageId);
    const ts = nowIso();
    const trimmedBody = patch.body.trim();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(`UPDATE comment_replies SET body = ?, updated_at = ? WHERE id = ?`)
        .run(trimmedBody, ts, replyId);
      if (actorType === "human") {
        this.markCommentOutcomesStale(comment.id, "Human edited reply after outcome", ts);
      }
      this.db.prepare(`UPDATE comments SET updated_at = ? WHERE id = ?`).run(ts, comment.id);
      this.recordHistory({
        projectId: page?.projectId ?? null,
        pageId: comment.pageId,
        entityType: "reply",
        entityId: replyId,
        action: "updated",
        actor,
        actorType,
        summary: `Edited reply on #${comment.number}`,
        payload: { before: String(row.body), after: trimmedBody },
      });
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    return this.getComment(comment.id);
  }

  deleteReply(replyId: string, actor?: string, actorType?: ActorType): CommentThread | null {
    const row = this.db.prepare(`SELECT * FROM comment_replies WHERE id = ?`).get(replyId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const resolved = resolveDbActor(actor, actorType);
    if (resolved.actorType !== "human" && String(row.author_type) === "human") {
      throw new DbError(
        403,
        "Non-human actors cannot delete human-authored replies."
      );
    }
    const comment = this.getComment(String(row.comment_id));
    if (!comment) return null;
    const page = this.getPageById(comment.pageId);
    const ts = nowIso();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`DELETE FROM comment_replies WHERE id = ?`).run(replyId);
      if (resolved.actorType === "human") {
        this.markCommentOutcomesStale(comment.id, "Human deleted reply after outcome", ts);
      }
      this.db.prepare(`UPDATE comments SET updated_at = ? WHERE id = ?`).run(ts, comment.id);
      this.recordHistory({
        projectId: page?.projectId ?? null,
        pageId: comment.pageId,
        entityType: "reply",
        entityId: replyId,
        action: "deleted",
        actor: resolved.actor,
        actorType: resolved.actorType,
        summary: `Deleted reply on #${comment.number}`,
        payload: { body: String(row.body) },
      });
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    return this.getComment(comment.id);
  }

  // ---------- Revision Rounds ----------

  private mapRound(row: Record<string, unknown>, comments?: CommentThread[]): RevisionRound {
    let commentIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.comment_ids_json || "[]"));
      if (Array.isArray(parsed)) {
        commentIds = parsed.map((id) => String(id));
      }
    } catch {
      commentIds = [];
    }
    const round: RevisionRound = {
      id: String(row.id),
      pageId: String(row.page_id),
      number: Number(row.number),
      status: String(row.status) as RevisionRoundStatus,
      commentIds,
      submittedBy: String(row.submitted_by),
      submittedAt: String(row.submitted_at),
      claimedBy: row.claimed_by ? String(row.claimed_by) : null,
      claimedAt: row.claimed_at ? String(row.claimed_at) : null,
      completedAt: row.completed_at ? String(row.completed_at) : null,
    };
    if (comments !== undefined) {
      round.comments = comments;
    }
    return round;
  }

  private resolveFrozenComments(
    pageId: string,
    commentIds: string[],
    opts?: { includeCrops?: boolean }
  ): CommentThread[] {
    if (commentIds.length === 0) return [];
    const all = this.listComments(pageId, { status: "all", includeCrops: opts?.includeCrops });
    const byId = new Map(all.map((c) => [c.id, c]));
    const resolved: CommentThread[] = [];
    for (const cid of commentIds) {
      const hit = byId.get(cid);
      if (hit) resolved.push(hit);
    }
    return resolved;
  }

  listRounds(
    pageId: string,
    opts?: { includeComments?: boolean; includeCrops?: boolean; activeOnly?: boolean }
  ): RevisionRound[] {
    let sql = `SELECT * FROM revision_rounds WHERE page_id = ?`;
    if (opts?.activeOnly) {
      sql += ` AND status IN ('submitted', 'claimed')`;
    }
    sql += ` ORDER BY number DESC`;
    const rows = this.db.prepare(sql).all(pageId) as Record<string, unknown>[];
    if (!rows.length) return [];

    let commentMap: Map<string, CommentThread> | null = null;
    if (opts?.includeComments) {
      const all = this.listComments(pageId, { status: "all", includeCrops: opts?.includeCrops });
      commentMap = new Map(all.map((c) => [c.id, c]));
    }

    return rows.map((row) => {
      const base = this.mapRound(row);
      if (!commentMap) return base;
      const resolved = base.commentIds
        .map((id) => commentMap!.get(id))
        .filter((c): c is CommentThread => Boolean(c));
      return { ...base, comments: resolved };
    });
  }

  getRound(
    roundId: string,
    opts?: { includeComments?: boolean; includeCrops?: boolean }
  ): RevisionRound | null {
    const row = this.db.prepare(`SELECT * FROM revision_rounds WHERE id = ?`).get(roundId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const base = this.mapRound(row);
    if (!opts?.includeComments) return base;
    return {
      ...base,
      comments: this.resolveFrozenComments(base.pageId, base.commentIds, {
        includeCrops: opts.includeCrops,
      }),
    };
  }

  reconcileActiveRoundsForPage(pageId: string): boolean {
    const activeRows = this.db
      .prepare(
        `SELECT * FROM revision_rounds
         WHERE page_id = ? AND status IN ('submitted', 'claimed', 'handed_back')`
      )
      .all(pageId) as Record<string, unknown>[];
    if (!activeRows.length) return false;

    const allComments = this.listComments(pageId, { status: "all" });
    const commentById = new Map(allComments.map((c) => [c.id, c]));

    const ts = nowIso();
    let changed = false;
    for (const row of activeRows) {
      const round = this.mapRound(row);
      const remainingOpen = round.commentIds
        .map((id) => commentById.get(id))
        .filter((c): c is CommentThread => Boolean(c && c.status === "open"));

      if (remainingOpen.length === 0) {
        this.db
          .prepare(
            `UPDATE revision_rounds
             SET status = 'completed', completed_at = COALESCE(completed_at, ?)
             WHERE id = ? AND status IN ('submitted', 'claimed', 'handed_back')`
          )
          .run(ts, round.id);
        changed = true;
      } else if (round.status === "claimed") {
        // If every remaining open comment has a current non-stale outcome needing the human
        // (partial / disagree / question), transition the round to 'handed_back'.
        const allNeedHuman = remainingOpen.every((c) => {
          const out = c.currentOutcome;
          return (
            out != null &&
            !out.isStale &&
            (out.outcome === "partial" || out.outcome === "disagree" || out.outcome === "question")
          );
        });
        if (allNeedHuman) {
          this.db
            .prepare(
              `UPDATE revision_rounds
               SET status = 'handed_back', completed_at = COALESCE(completed_at, ?)
               WHERE id = ? AND status = 'claimed'`
            )
            .run(ts, round.id);
          changed = true;
        }
      }
    }
    return changed;
  }

  createRound(
    pageId: string,
    opts?: { commentIds?: string[]; actor?: string; actorType?: ActorType }
  ): RevisionRound {
    const page = this.assertPageActive(this.getPageById(pageId), pageId);
    const { actor, actorType } = resolveDbActor(opts?.actor, opts?.actorType);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.reconcileActiveRoundsForPage(pageId);

      const openRows = this.db
        .prepare(`SELECT id FROM comments WHERE page_id = ? AND status = 'open' ORDER BY number ASC`)
        .all(pageId) as Array<{ id: string }>;
      const openIdList = openRows.map((r) => String(r.id));
      const openIdSet = new Set(openIdList);

      const activeRounds = this.db
        .prepare(
          `SELECT comment_ids_json FROM revision_rounds
           WHERE page_id = ? AND status IN ('submitted', 'claimed')`
        )
        .all(pageId) as Array<{ comment_ids_json: string }>;
      const alreadyFrozen = new Set<string>();
      for (const r of activeRounds) {
        try {
          const parsed = JSON.parse(String(r.comment_ids_json || "[]"));
          if (Array.isArray(parsed)) {
            for (const id of parsed) alreadyFrozen.add(String(id));
          }
        } catch {
          // ignore
        }
      }

      let frozenIds: string[];
      if (opts?.commentIds && opts.commentIds.length > 0) {
        const deduped = Array.from(new Set(opts.commentIds.map((id) => String(id))));
        const invalid = deduped.filter((id) => !openIdSet.has(id));
        if (invalid.length > 0) {
          throw new Error(`Comments are not open on this page: ${invalid.join(", ")}`);
        }
        frozenIds = deduped;
      } else {
        frozenIds = openIdList.filter((id) => !alreadyFrozen.has(id));
      }

      if (frozenIds.length === 0) {
        throw new Error(
          openIdList.length > 0
            ? "All open comments on this page are already in an active revision round"
            : "No open comments on this page to submit"
        );
      }

      const maxRow = this.db
        .prepare(`SELECT COALESCE(MAX(number), 0) AS m FROM revision_rounds WHERE page_id = ?`)
        .get(pageId) as { m: number };
      const number = Number(maxRow?.m ?? 0) + 1;
      const id = makeId("rnd");
      const ts = nowIso();

      this.db
        .prepare(
          `INSERT INTO revision_rounds
           (id, page_id, number, status, comment_ids_json, submitted_by, submitted_at)
           VALUES (?, ?, ?, 'submitted', ?, ?, ?)`
        )
        .run(id, pageId, number, JSON.stringify(frozenIds), actor, ts);

      this.db.prepare(`UPDATE pages SET updated_at = ? WHERE id = ?`).run(ts, pageId);
      this.db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(ts, page.projectId);

      this.recordHistory({
        projectId: page.projectId,
        pageId,
        entityType: "round",
        entityId: id,
        action: "submitted",
        actor,
        actorType,
        summary: `Submitted revision round #${number} (${frozenIds.length} ${
          frozenIds.length === 1 ? "comment" : "comments"
        })`,
        payload: { number, commentIds: frozenIds },
      });

      this.db.exec("COMMIT");
      return this.getRound(id, { includeComments: true })!;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }
  }

  claimNextPendingRound(
    pageId: string,
    opts?: { actor?: string; includeCrops?: boolean }
  ): RevisionRound | null {
    const actor = opts?.actor || "AI Agent";
    let claimedId: string | null = null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.reconcileActiveRoundsForPage(pageId);

      const candidate = this.db
        .prepare(
          `SELECT * FROM revision_rounds
           WHERE page_id = ? AND status = 'submitted'
           ORDER BY number ASC
           LIMIT 1`
        )
        .get(pageId) as Record<string, unknown> | undefined;

      if (candidate) {
        const ts = nowIso();
        claimedId = String(candidate.id);
        this.db
          .prepare(
            `UPDATE revision_rounds
             SET status = 'claimed', claimed_by = ?, claimed_at = ?
             WHERE id = ? AND status = 'submitted'`
          )
          .run(actor, ts, claimedId);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    if (!claimedId) return null;
    return this.getRound(claimedId, {
      includeComments: true,
      includeCrops: opts?.includeCrops ?? true,
    });
  }

  cancelRound(
    roundId: string,
    opts?: { actor?: string; actorType?: ActorType }
  ): RevisionRound | null {
    const existing = this.getRound(roundId);
    if (!existing) return null;
    if (existing.status !== "submitted" && existing.status !== "claimed") {
      return existing;
    }
    const page = this.getPageById(existing.pageId);
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE revision_rounds
         SET status = 'cancelled', completed_at = ?
         WHERE id = ?`
      )
      .run(ts, existing.id);

    const resolved = resolveDbActor(opts?.actor, opts?.actorType);
    this.recordHistory({
      projectId: page?.projectId ?? null,
      pageId: existing.pageId,
      entityType: "round",
      entityId: existing.id,
      action: "cancelled",
      actor: resolved.actor,
      actorType: resolved.actorType,
      summary: `Cancelled revision round #${existing.number}`,
      payload: { number: existing.number, commentIds: existing.commentIds },
    });

    return this.getRound(existing.id);
  }

  completeRound(
    roundId: string,
    opts?: { actor?: string; actorType?: ActorType }
  ): RevisionRound | null {
    const existing = this.getRound(roundId);
    if (!existing) return null;
    if (existing.status === "completed") return existing;
    const page = this.getPageById(existing.pageId);
    const { actor, actorType } = resolveDbActor(opts?.actor, opts?.actorType);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const allComments = this.listComments(existing.pageId, { status: "all" });
      const byId = new Map(allComments.map((c) => [c.id, c]));
      const remainingOpen = existing.commentIds
        .map((id) => byId.get(id))
        .filter((c): c is CommentThread => Boolean(c && c.status === "open"));

      if (remainingOpen.length > 0) {
        const nums = remainingOpen.map((c) => `#${c.number}`).join(", ");
        throw new DbError(
          409,
          `Cannot complete round #${existing.number}: ${remainingOpen.length} comment(s) are still open (${nums}). Resolve all comments first, or record partial/disagree/question outcomes to hand back.`
        );
      }

      const ts = nowIso();
      this.db
        .prepare(
          `UPDATE revision_rounds
           SET status = 'completed', completed_at = ?
           WHERE id = ?`
        )
        .run(ts, existing.id);

      this.recordHistory({
        projectId: page?.projectId ?? null,
        pageId: existing.pageId,
        entityType: "round",
        entityId: existing.id,
        action: "completed",
        actor,
        actorType,
        summary: `Completed revision round #${existing.number}`,
        payload: { number: existing.number, commentIds: existing.commentIds },
      });

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    }

    return this.getRound(existing.id);
  }

  getRoundCheckReport(opts: { roundId?: string; pageId?: string }): RoundCheckReport {
    let round: RevisionRound | null = null;
    let page: Page | null = null;
    let comments: CommentThread[] = [];

    if (opts.roundId) {
      round = this.getRound(opts.roundId, { includeComments: true });
      if (!round) throw new DbError(404, `Revision round not found: ${opts.roundId}`);
      page = this.getPageById(round.pageId);
      if (!page) throw new DbError(404, `Page not found: ${round.pageId}`);
      comments = round.comments || [];
    } else if (opts.pageId) {
      page = this.getPageById(opts.pageId);
      if (!page) throw new DbError(404, `Page not found: ${opts.pageId}`);
      comments = this.listComments(page.id, { status: "all" });
    } else {
      throw new DbError(400, "Either roundId or pageId is required");
    }

    const project = this.getProject(page.projectId);
    const categories: RoundCheckReport["categories"] = {
      unanswered: [],
      partial: [],
      disagree: [],
      question: [],
      unverified: [],
      failed: [],
      stale: [],
      readyToResolve: [],
    };

    let resolvedCount = 0;
    let independentlyChecked = 0;
    let selfChecked = 0;

    for (const c of comments) {
      const out = c.currentOutcome ?? null;
      const ver = c.currentVerification ?? null;

      if (c.status === "resolved") {
        resolvedCount++;
        if (ver) {
          if (ver.isIndependent) independentlyChecked++;
          else selfChecked++;
        }
        continue;
      }

      const toSummary = (reason: string): RoundCheckCommentItem => ({
        id: c.id,
        number: c.number,
        itemTitle: c.itemTitle ?? null,
        itemSlotKey: c.itemSlotKey ?? null,
        body: c.body,
        status: c.status,
        appliesEverywhere: Boolean(c.appliesEverywhere),
        outcome: out?.outcome ?? null,
        explanation: out?.explanation ?? null,
        verdict: ver?.verdict ?? null,
        observation: ver?.observation ?? null,
        isIndependent: ver ? ver.isIndependent : null,
        staleReason: out?.staleReason ?? ver?.staleReason ?? null,
        reason,
      });

      if (!out) {
        categories.unanswered.push(toSummary("No outcome recorded"));
      } else if (out.isStale) {
        categories.stale.push(toSummary(`Outcome stale: ${out.staleReason || "superseded"}`));
      } else if (out.outcome === "partial") {
        categories.partial.push(toSummary(out.explanation));
      } else if (out.outcome === "disagree") {
        categories.disagree.push(toSummary(out.explanation));
      } else if (out.outcome === "question") {
        categories.question.push(toSummary(out.explanation));
      } else if (out.outcome === "done") {
        if (!ver) {
          categories.unverified.push(toSummary("Done outcome has no verification yet"));
        } else if (ver.isStale) {
          categories.stale.push(toSummary(`Verification stale: ${ver.staleReason || "superseded"}`));
        } else if (ver.verdict === "fail") {
          categories.failed.push(toSummary(ver.observation));
        } else {
          categories.readyToResolve.push(
            toSummary("Verified pass, but comment is still open (resolve it)")
          );
        }
      }
    }

    const totals: RoundCheckReport["totals"] = {
      total: comments.length,
      resolved: resolvedCount,
      independentlyChecked,
      selfChecked,
      open: comments.length - resolvedCount,
      unanswered: categories.unanswered.length,
      partial: categories.partial.length,
      disagree: categories.disagree.length,
      question: categories.question.length,
      unverified: categories.unverified.length,
      failed: categories.failed.length,
      stale: categories.stale.length,
      readyToResolve: categories.readyToResolve.length,
    };

    const allResolved = totals.open === 0;
    const scopeLabel = round
      ? `Round #${round.number} (${round.id}, ${round.status}) — ${page.title}`
      : `Page "${page.title}" (${page.path})`;

    const lines: string[] = [
      `### Pinboard Check: ${scopeLabel}`,
      "",
      `- **Status:** ${allResolved ? "All resolved" : `${totals.open} of ${totals.total} still open`}`,
      `- **Resolved:** ${totals.resolved}/${totals.total}` +
        (totals.independentlyChecked + totals.selfChecked > 0
          ? ` (${totals.independentlyChecked} independently checked, ${totals.selfChecked} self-checked)`
          : ""),
    ];

    const appendSection = (title: string, list: RoundCheckCommentItem[]) => {
      if (list.length === 0) return;
      lines.push("", `#### ${title} (${list.length})`);
      for (const item of list) {
        const target = item.itemTitle ? ` [${item.itemTitle}]` : "";
        const everywhere = item.appliesEverywhere ? " *(applies everywhere)*" : "";
        lines.push(`- **#${item.number}**${target}${everywhere}: ${item.body.slice(0, 120)} — ${item.reason}`);
      }
    };

    appendSection("Unanswered", categories.unanswered);
    appendSection("Unverified", categories.unverified);
    appendSection("Failed verification", categories.failed);
    appendSection("Stale", categories.stale);
    appendSection("Ready to resolve", categories.readyToResolve);
    appendSection("Partial (needs human)", categories.partial);
    appendSection("Disagree (needs human)", categories.disagree);
    appendSection("Question (needs human)", categories.question);

    return {
      allResolved,
      pageId: page.id,
      pageTitle: page.title,
      pagePath: page.path,
      projectSlug: project?.slug || "",
      roundId: round?.id ?? null,
      roundNumber: round?.number ?? null,
      roundStatus: round?.status ?? null,
      totals,
      categories,
      markdown: lines.join("\n"),
    };
  }

  // ---------- Full Page Detail ----------

  getPageDetail(pageId: string): PageDetail | null {
    const page = this.getPageById(pageId);
    if (!page) return null;
    const project = this.getProject(page.projectId);
    if (!project) return null;
    const allPages = this.listPages(project.id);
    const byId = new Map<string, Page>(allPages.map((p) => [p.id, p]));

    const ancestors: Page[] = [];
    let cur = page.parentId ? byId.get(page.parentId) : undefined;
    const seen = new Set<string>([page.id]);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      ancestors.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }

    const children = allPages.filter((p) => p.parentId === page.id);
    const allItems = this.listItems(page.id, { includeArchived: true });
    const items = allItems.filter((i) => !i.archivedAt);
    const archivedItems = allItems.filter((i) => Boolean(i.archivedAt));

    return {
      project,
      page,
      ancestors,
      children,
      sections: this.listSections(page.id),
      items,
      archivedItems,
      comments: this.listComments(page.id),
      rounds: this.listRounds(page.id),
      watchers: [],
    };
  }
}
