import type React from "react";
import { useState } from "react";
import { Check, CheckCheck, Copy, History, ListChecks, MessageSquare, RotateCcw } from "lucide-react";
import type { CanvasItem, CommentThread, HistoryEvent } from "../../shared/types.js";

export type CommentFilter = "open" | "all";

interface RightPanelProps {
  comments: CommentThread[];
  items: CanvasItem[];
  history: HistoryEvent[];
  activeCommentId: string | null;
  filter: CommentFilter;
  onFilterChange: (filter: CommentFilter) => void;
  onSelectComment: (comment: CommentThread) => void;
  onToggleResolve: (comment: CommentThread) => void;
  onAcceptComment: (comment: CommentThread) => void;
  onAcceptAllComments: () => void;
  onOpenReview: (commentId?: string) => void;
  onCopyFixPrompt: (comment?: CommentThread) => void;
}

export function isAiResolvedUnaccepted(c: CommentThread): boolean {
  return c.status === "resolved" && c.resolvedByType === "ai" && !c.acceptedAt;
}

function getNeedsHumanLabel(c: CommentThread): string | null {
  if (c.status !== "open") return null;
  const out = c.currentOutcome;
  if (!out || out.isStale) return null;
  if (out.outcome === "partial" || out.outcome === "disagree" || out.outcome === "question") {
    return out.outcome;
  }
  return null;
}

function relativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

export const RightPanel: React.FC<RightPanelProps> = ({
  comments,
  items,
  history,
  activeCommentId,
  filter,
  onFilterChange,
  onSelectComment,
  onToggleResolve,
  onAcceptComment,
  onAcceptAllComments,
  onOpenReview,
  onCopyFixPrompt,
}) => {
  const [tab, setTab] = useState<"comments" | "history">("comments");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const itemById = new Map(items.map((it) => [it.id, it]));

  const triggerCopy = (key: string, comment?: CommentThread) => {
    onCopyFixPrompt(comment);
    setCopiedId(key);
    window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1600);
  };

  const openCount = comments.filter((c) => c.status === "open").length;
  const aiUnacceptedCount = comments.filter(isAiResolvedUnaccepted).length;
  const activeReviewCount = openCount + aiUnacceptedCount;
  const filtered = comments.filter(
    (c) => filter === "all" || c.status === "open" || isAiResolvedUnaccepted(c)
  );

  return (
    <aside className="rightbar">
      <div className="panel-tabs" role="tablist" aria-label="Panel view">
        <button
          role="tab"
          aria-selected={tab === "comments"}
          className={`panel-tab ${tab === "comments" ? "active" : ""}`}
          onClick={() => setTab("comments")}
        >
          <MessageSquare size={14} />
          Comments
          <span className={`count-pill ${openCount === 0 ? "zero" : ""}`}>{openCount}</span>
        </button>
        <button
          role="tab"
          aria-selected={tab === "history"}
          className={`panel-tab ${tab === "history" ? "active" : ""}`}
          onClick={() => setTab("history")}
        >
          <History size={14} />
          History
        </button>
      </div>

      {tab === "comments" ? (
        <>
          <div className="panel-filters" role="group" aria-label="Filter comments">
            <button
              aria-pressed={filter === "open"}
              className={`filter-pill ${filter === "open" ? "active" : ""}`}
              onClick={() => onFilterChange("open")}
            >
              Active ({activeReviewCount})
            </button>
            <button
              aria-pressed={filter === "all"}
              className={`filter-pill ${filter === "all" ? "active" : ""}`}
              onClick={() => onFilterChange("all")}
            >
              All ({comments.length})
            </button>
          </div>

          {(openCount > 0 || aiUnacceptedCount > 0 || comments.length > 0) && (
            <div className="panel-agent-bar">
              {filtered.length > 0 && (
                <button
                  type="button"
                  className="btn"
                  title="Step through comments with before/after crops"
                  onClick={() => onOpenReview()}
                >
                  <ListChecks size={13} />
                  <span>Review</span>
                </button>
              )}
              {aiUnacceptedCount > 0 && (
                <button
                  type="button"
                  className="btn"
                  title="Accept all AI-resolved comments"
                  onClick={onAcceptAllComments}
                >
                  <CheckCheck size={13} />
                  <span>Accept all ({aiUnacceptedCount})</span>
                </button>
              )}
              {openCount > 0 && (
                <button
                  type="button"
                  className="btn agent-prompt-btn"
                  title="Copy a ready-to-paste prompt for your coding agent"
                  onClick={() => triggerCopy("all")}
                >
                  {copiedId === "all" ? <Check size={13} /> : <Copy size={13} />}
                  <span>
                    {copiedId === "all"
                      ? "Copied"
                      : `Copy prompt (${openCount})`}
                  </span>
                </button>
              )}
            </div>
          )}

          <div className="panel-scroll">
            {filtered.length === 0 ? (
              <div className="sidebar-empty">
                {filter === "open"
                  ? "No open comments on this page. Click any visual in Comment mode (C) to drop a pin."
                  : "No matching comments."}
              </div>
            ) : (
              filtered.map((c) => (
                <div
                  key={c.id}
                  className={`comment-list-card ${c.status === "resolved" && !isAiResolvedUnaccepted(c) ? "resolved" : ""} ${
                    c.id === activeCommentId ? "active" : ""
                  }`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectComment(c)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectComment(c);
                    }
                  }}
                >
                  <div className="clist-top">
                    <span
                      className={`clist-num ${c.status === "resolved" ? "resolved" : c.authorType === "ai" ? "ai" : ""}`}
                    >
                      {c.number}
                    </span>
                    <span className="clist-target">{c.itemTitle || "Canvas"}</span>
                    {c.itemArchived && <span className="rev-chip previous">Archived</span>}
                    {(() => {
                      const it = c.itemId ? itemById.get(c.itemId) : undefined;
                      if (!it || it.revisions.length < 2) return null;
                      const rev =
                        it.revisions.find((r) => r.id === c.revisionId) || it.revisions[0];
                      const isLatest = rev.id === it.revisions[it.revisions.length - 1]?.id;
                      return (
                        <span className={`rev-chip ${isLatest ? "latest" : "previous"}`}>
                          {isLatest ? `Latest · v${rev.version}` : `v${rev.version}`}
                        </span>
                      );
                    })()}
                    {c.itemBadge && (
                      <span
                        className={`card-badge ${
                          c.itemBadge.toLowerCase() === "before"
                            ? "before"
                            : c.itemBadge.toLowerCase() === "after"
                              ? "after"
                              : ""
                        }`}
                      >
                        {c.itemBadge}
                      </span>
                    )}
                    <button
                      className="mini-icon-btn"
                      title={`Copy prompt for comment #${c.number}`}
                      aria-label={`Copy prompt for comment #${c.number}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerCopy(c.id, c);
                      }}
                    >
                      {copiedId === c.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                    <button
                      className="mini-icon-btn"
                      title={c.status === "resolved" ? "Reopen" : "Resolve"}
                      aria-label={c.status === "resolved" ? `Reopen comment #${c.number}` : `Resolve comment #${c.number}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleResolve(c);
                      }}
                    >
                      {c.status === "resolved" ? <RotateCcw size={12} /> : <Check size={13} />}
                    </button>
                  </div>
                  {c.body && <div className="clist-body">{c.body}</div>}
                  {(isAiResolvedUnaccepted(c) || getNeedsHumanLabel(c) || c.appliesEverywhere) && (
                    <div className="clist-status-row">
                      {isAiResolvedUnaccepted(c) && (
                        <>
                          <span className="clist-status-tag ai">Resolved by AI</span>
                          <button
                            type="button"
                            className="clist-inline-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              onAcceptComment(c);
                            }}
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            className="clist-inline-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleResolve(c);
                            }}
                          >
                            Not fixed
                          </button>
                        </>
                      )}
                      {getNeedsHumanLabel(c) && (
                        <span className="clist-status-tag warn">
                          Needs you · {getNeedsHumanLabel(c)}
                        </span>
                      )}
                      {c.appliesEverywhere && (
                        <span className="clist-status-tag">Applies everywhere</span>
                      )}
                    </div>
                  )}
                  {c.attachments && c.attachments.length > 0 && (
                    <div className="clist-attachments">
                      {c.attachments.slice(0, 4).map((att) => (
                        <img
                          key={att.id}
                          src={att.assetUrl}
                          alt={att.originalName}
                          className="clist-att-thumb"
                          decoding="async"
                        />
                      ))}
                      {c.attachments.length > 4 && (
                        <span className="clist-att-more">+{c.attachments.length - 4}</span>
                      )}
                    </div>
                  )}
                  <div className="clist-foot">
                    <span>
                      {c.author} · {relativeTime(c.createdAt)}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      {c.status === "resolved" && c.resolvedCommitSha && (
                        <code className="commit-chip" title={`Resolved in commit ${c.resolvedCommitSha}`}>
                          {c.resolvedCommitSha.slice(0, 7)}
                        </code>
                      )}
                      {c.replies.length > 0 && (
                        <span>
                          {c.replies.length} {c.replies.length === 1 ? "reply" : "replies"}
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </>
      ) : (
        <div className="panel-scroll">
          {history.length === 0 ? (
            <div className="sidebar-empty">No history recorded yet for this page.</div>
          ) : (
            history.map((ev) => {
              const commitSha =
                typeof ev.payload?.commitSha === "string" && ev.payload.commitSha
                  ? ev.payload.commitSha
                  : null;
              return (
                <div key={ev.id} className={`history-item ${ev.actorType === "ai" ? "ai" : ""}`}>
                  <div className="history-summary">{ev.summary}</div>
                  <div className="history-meta">
                    <strong>{ev.actor}</strong>
                    {ev.actorType === "ai" && <span className="author-chip">AI</span>}
                    {commitSha && (
                      <code className="commit-chip" title={`Git commit ${commitSha}`}>
                        {commitSha.slice(0, 7)}
                      </code>
                    )}
                    <span>·</span>
                    <span>{relativeTime(ev.createdAt)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </aside>
  );
};
