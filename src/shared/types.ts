export type ActorType = "human" | "ai";

export interface Project {
  id: string;
  slug: string;
  name: string;
  repoPath: string | null;
  description: string | null;
  createdAt: string;
  updatedAt: string;
  pageCount?: number;
  openCommentCount?: number;
}

export interface Page {
  id: string;
  projectId: string;
  parentId: string | null;
  slug: string;
  path: string; // e.g. "pr-206" or "pr-206/admin-panel"
  title: string;
  description: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  openCommentCount?: number;
  itemCount?: number;
}

export interface Section {
  id: string;
  pageId: string;
  slug: string;
  title: string;
  description: string | null;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  columnIndex?: number | null;
  columnOrder?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SectionOverflowItem {
  itemId: string;
  slotKey: string | null;
  title: string;
  overflowLeft: number;
  overflowTop: number;
  overflowRight: number;
  overflowBottom: number;
}

export interface SectionOverflowReport {
  sectionId: string;
  sectionTitle: string;
  overflows: boolean;
  items: SectionOverflowItem[];
  currentBounds: { x: number; y: number; width: number; height: number };
  requiredBounds: { x: number; y: number; width: number; height: number };
}

export interface ItemRevision {
  id: string;
  itemId: string;
  version: number;
  assetFilename: string;
  assetUrl: string;
  contentHash?: string | null;
  mimeType: string;
  byteSize: number;
  naturalWidth: number;
  naturalHeight: number;
  label: string | null;
  commitSha: string | null;
  uploadedBy: string;
  createdAt: string;
}

export type ItemKind = "image" | "note" | "reference";

export interface CanvasItem {
  id: string;
  pageId: string;
  sectionId: string | null;
  slotKey: string | null;
  kind: ItemKind;
  title: string;
  caption: string | null;
  sourcePath: string | null;
  badge: string | null;
  pairGroup: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  currentRevisionId: string | null;
  noteBody: string | null;
  noteColor: string | null;
  refItemId?: string | null;
  refSlotKey?: string | null;
  refSectionId?: string | null;
  refSectionTitle?: string | null;
  archivedAt?: string | null;
  archivedBy?: string | null;
  archivedReason?: string | null;
  createdAt: string;
  updatedAt: string;
  revisions: ItemRevision[];
}

export interface CommentAttachment {
  id: string;
  assetFilename: string;
  assetUrl: string;
  filePath: string;
  originalName: string;
  mimeType: string;
  byteSize: number;
  naturalWidth: number;
  naturalHeight: number;
  createdAt: string;
}

export interface CommentReply {
  id: string;
  commentId: string;
  author: string;
  authorType: ActorType;
  body: string;
  commitSha: string | null;
  attachments: CommentAttachment[];
  createdAt: string;
  updatedAt: string;
}

export type CommentStatus = "open" | "resolved";

export type RevisionRoundStatus = "submitted" | "claimed" | "completed" | "cancelled";

export interface RevisionRound {
  id: string;
  pageId: string;
  number: number;
  status: RevisionRoundStatus;
  commentIds: string[];
  submittedBy: string;
  submittedAt: string;
  claimedBy: string | null;
  claimedAt: string | null;
  completedAt: string | null;
  comments?: CommentThread[];
}

export interface PageWatcherInfo {
  id: string;
  pageId: string;
  actor: string;
  connectedAt: string;
}

export interface CropBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CommentThread {
  id: string;
  pageId: string;
  itemId: string | null;
  revisionId: string | null;
  pinnedRevisionId?: string | null;
  pinnedRevisionVersion?: number | null;
  pinnedRevisionMimeType?: string | null;
  currentRevisionId?: string | null;
  currentRevisionVersion?: number | null;
  isOnCurrentRevision?: boolean | null;
  number: number;
  x: number;
  y: number;
  width: number | null;
  height: number | null;
  pixelX?: number | null;
  pixelY?: number | null;
  pixelWidth?: number | null;
  pixelHeight?: number | null;
  cropFilePath?: string | null;
  cropBounds?: CropBounds | null;
  cropUnavailableReason?: string | null;
  itemTitle?: string | null;
  itemSlotKey?: string | null;
  itemPairGroup?: string | null;
  itemSectionId?: string | null;
  itemSectionTitle?: string | null;
  itemSourcePath?: string | null;
  itemBadge?: string | null;
  itemArchived?: boolean;
  author: string;
  authorType: ActorType;
  body: string;
  attachments: CommentAttachment[];
  status: CommentStatus;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolvedCommitSha: string | null;
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
}

export interface HistoryEvent {
  id: string;
  projectId: string | null;
  pageId: string | null;
  entityType: "project" | "page" | "section" | "item" | "revision" | "comment" | "reply" | "round";
  entityId: string;
  action: string;
  actor: string;
  actorType: ActorType;
  summary: string;
  payload: Record<string, unknown> | null;
  createdAt: string;
}

export interface PageDetail {
  project: Project;
  page: Page;
  ancestors: Page[];
  children: Page[];
  sections: Section[];
  items: CanvasItem[];
  archivedItems?: CanvasItem[];
  comments: CommentThread[];
  rounds: RevisionRound[];
  watchers: PageWatcherInfo[];
}

export interface WorkspaceTree {
  projects: Array<Project & { pages: Page[] }>;
}

export interface ServerEvent {
  type:
    | "workspace:changed"
    | "page:changed"
    | "comment:changed"
    | "history:added"
    | "round:submitted"
    | "round:changed"
    | "watchers:changed";
  projectId?: string;
  pageId?: string;
  actorType?: ActorType;
  reason?: "item" | "revision" | "note" | "section" | "page" | "comment" | "reply" | "round";
  itemId?: string;
  itemTitle?: string;
  pageTitle?: string;
  projectName?: string;
  version?: number;
  roundId?: string;
  roundNumber?: number;
  watcherCount?: number;
  watchers?: PageWatcherInfo[];
  timestamp: string;
}
