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
  archivedAt?: string | null;
  archivedBy?: string | null;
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

export type CommentOutcomeKind = "done" | "partial" | "disagree" | "question";

export type CommentVerificationVerdict = "pass" | "fail";

export interface EvidenceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SlotCheckEntry {
  slotKey: string;
  itemId?: string | null;
  revisionId?: string | null;
  note?: string | null;
}

export interface CommentOutcome {
  id: string;
  commentId: string;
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
  staleAt: string | null;
  staleReason: string | null;
  isStale: boolean;
  createdAt: string;
}

export interface CommentVerification {
  id: string;
  commentId: string;
  outcomeId: string;
  verdict: CommentVerificationVerdict;
  observation: string;
  evidenceRevisionId: string | null;
  author: string;
  authorType: ActorType;
  isIndependent: boolean;
  staleAt: string | null;
  staleReason: string | null;
  isStale: boolean;
  createdAt: string;
}

export interface LinkedCommentSummary {
  id: string;
  number: number;
  pageId: string;
  pageSlug: string;
  pagePath: string;
  pageTitle: string;
  body: string;
  status: CommentStatus;
  author: string;
  authorType: ActorType;
  createdAt: string;
  replies: CommentReply[];
}

export type RevisionRoundStatus = "submitted" | "claimed" | "handed_back" | "completed" | "cancelled";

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
  beforeCropFilePath?: string | null;
  afterCropFilePath?: string | null;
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
  resolvedByType?: ActorType | null;
  resolvedAt: string | null;
  resolvedCommitSha: string | null;
  acceptedAt?: string | null;
  acceptedBy?: string | null;
  appliesEverywhere?: boolean;
  raisedBeforeCommentId?: string | null;
  raisedBefore?: LinkedCommentSummary | null;
  raisedAgainBy?: LinkedCommentSummary[];
  currentOutcome?: CommentOutcome | null;
  outcomes?: CommentOutcome[];
  currentVerification?: CommentVerification | null;
  verifications?: CommentVerification[];
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
}

export interface RoundCheckCommentItem {
  id: string;
  number: number;
  itemTitle: string | null;
  itemSlotKey: string | null;
  body: string;
  status: CommentStatus;
  appliesEverywhere: boolean;
  outcome: CommentOutcomeKind | null;
  explanation: string | null;
  verdict: CommentVerificationVerdict | null;
  observation: string | null;
  isIndependent: boolean | null;
  staleReason: string | null;
  reason: string;
}

export interface RoundCheckReport {
  allResolved: boolean;
  pageId: string;
  pageTitle: string;
  pagePath: string;
  projectSlug: string;
  roundId: string | null;
  roundNumber: number | null;
  roundStatus: RevisionRoundStatus | null;
  totals: {
    total: number;
    resolved: number;
    independentlyChecked: number;
    selfChecked: number;
    open: number;
    unanswered: number;
    partial: number;
    disagree: number;
    question: number;
    unverified: number;
    failed: number;
    stale: number;
    readyToResolve: number;
  };
  categories: {
    unanswered: RoundCheckCommentItem[];
    partial: RoundCheckCommentItem[];
    disagree: RoundCheckCommentItem[];
    question: RoundCheckCommentItem[];
    unverified: RoundCheckCommentItem[];
    failed: RoundCheckCommentItem[];
    stale: RoundCheckCommentItem[];
    readyToResolve: RoundCheckCommentItem[];
  };
  markdown: string;
}

export interface BulkOperationError {
  index: number;
  comment: string | number;
  error: string;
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
  projects: Array<Project & { pages: Page[]; archivedPages?: Page[] }>;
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
