import type React from "react";
import { useState } from "react";
import { Check, Copy, History, MessageSquare, RotateCcw, Send, X } from "lucide-react";
import type {
  CanvasItem,
  CommentThread,
  HistoryEvent,
  PageWatcherInfo,
  RevisionRound,
} from "../../shared/types.js";

export type CommentFilter = "open" | "resolved" | "all";

interface RightPanelProps {
  comments: CommentThread[];
  items: CanvasItem[];
  history: HistoryEvent[];
  rounds: RevisionRound[];
  watchers: PageWatcherInfo[];
  submittingRound: boolean;
  activeCommentId: string | null;
  filter: CommentFilter;
  onFilterChange: (filter: CommentFilter) => void;
  onSelectComment: (comment: CommentThread) => void;
  onToggleResolve: (comment: CommentThread) => void;
  onCopyFixPrompt: (comment?: CommentThread) => void;
  onSubmitRound: () => void;
  onCancelRound: (roundId: string) => void;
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
  rounds,
  watchers,
  submittingRound,
  activeCommentId,
  filter,
  onFilterChange,
  onSelectComment,
  onToggleResolve,
  onCopyFixPrompt,
  onSubmitRound,
  onCancelRound,
}) => {
  const [tab, setTab] = useState<"comments" | "history">("comments");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const itemById = new Map(items.map((it) => [it.id, it]));

  const triggerCopy = (key: string, comment?: CommentThread) => {
    onCopyFixPrompt(comment);
    setCopiedId(key);
    window.setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1600);
  };

  const openComments = comments.filter((c) => c.status === "open");
  const openCount = openComments.length;
  const resolvedCount = comments.filter((c) => c.status === "resolved").length;
  const filtered = comments.filter((c) => filter === "all" || c.status === filter);

  const activeRounds = rounds
    .filter((r) => r.status === "submitted" || r.status === "claimed")
    .sort((a, b) => a.number - b.number);
  const commentToActiveRound = new Map<string, RevisionRound>();
  for (const r of activeRounds) {
    for (const cid of r.commentIds) {
      commentToActiveRound.set(cid, r);
    }
  }
  const unsubmittedOpenCount = openComments.filter((c) => !commentToActiveRound.has(c.id)).length;
  const watcherCount = watchers.length;
  const watcherLabel =
    watcherCount === 1
      ? `Agent listening · ${watchers[0].actor}`
      : watcherCount > 1
        ? `${watcherCount} agents listening`
        : "";
  const showAgentBar = openCount > 0 || activeRounds.length > 0 || watcherCount > 0;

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
              Open ({openCount})
            </button>
            <button
              aria-pressed={filter === "resolved"}
              className={`filter-pill ${filter === "resolved" ? "active" : ""}`}
              onClick={() => onFilterChange("resolved")}
            >
              Resolved ({resolvedCount})
            </button>
            <button
              aria-pressed={filter === "all"}
              className={`filter-pill ${filter === "all" ? "active" : ""}`}
              onClick={() => onFilterChange("all")}
            >
              All ({comments.length})
            </button>
          </div>

          {showAgentBar && (
            <div className="panel-agent-bar">
              {watcherCount > 0 && (
                <div className="watcher-status-row" title="An agent is running `pinboard comments watch` on this page">
                  <span className="watcher-dot" />
                  <span className="watcher-status-text">{watcherLabel}</span>
                </div>
              )}

              {unsubmittedOpenCount > 0 ? (
                <div className="panel-agent-actions">
                  {watcherCount > 0 ? (
                    <>
                      <button
                        type="button"
                        className="btn agent-send-btn"
                        disabled={submittingRound}
                        title={`Freeze ${unsubmittedOpenCount} open ${
                          unsubmittedOpenCount === 1 ? "comment" : "comments"
                        } and wake the listening agent`}
                        onClick={onSubmitRound}
                      >
                        <Send size={13} />
                        <span>
                          {submittingRound
                            ? "Sending..."
                            : `Send to agent (${unsubmittedOpenCount})`}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn agent-icon-action"
                        title="Copy fix prompt"
                        aria-label="Copy fix prompt"
                        onClick={() => triggerCopy("all")}
                      >
                        {copiedId === "all" ? <Check size={13} /> : <Copy size={13} />}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn agent-prompt-btn"
                        title="Copy a ready-to-paste prompt for your coding agent"
                        onClick={() => triggerCopy("all")}
                      >
                        {copiedId === "all" ? <Check size={13} /> : <Copy size={13} />}
                        <span>
                          {copiedId === "all"
                            ? "Copied fix prompt"
                            : `Copy fix prompt (${openCount} open)`}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn agent-round-btn"
                        disabled={submittingRound}
                        title="Freeze these open comments as a revision round for `pinboard comments watch`"
                        aria-label={`Mark revision round done (${unsubmittedOpenCount})`}
                        onClick={onSubmitRound}
                      >
                        <Send size={12} />
                        <span>{submittingRound ? "…" : "Done"}</span>
                      </button>
                    </>
                  )}
                </div>
              ) : (
                openCount > 0 && (
                  <div className="panel-agent-actions">
                    <button
                      type="button"
                      className="btn agent-prompt-btn"
                      title="Copy a ready-to-paste prompt for your coding agent"
                      onClick={() => triggerCopy("all")}
                    >
                      {copiedId === "all" ? <Check size={13} /> : <Copy size={13} />}
                      <span>
                        {copiedId === "all"
                          ? "Copied fix prompt"
                          : `Copy fix prompt (${openCount} open)`}
                      </span>
                    </button>
                  </div>
                )
              )}

              {activeRounds.length > 0 && (
                <div className="active-rounds-list">
                  {activeRounds.map((round) => {
                    const count = round.commentIds.length;
                    const isClaimed = round.status === "claimed";
                    return (
                      <div
                        key={round.id}
                        className={`active-round-chip ${isClaimed ? "claimed" : "submitted"}`}
                      >
                        <span className={`round-dot ${isClaimed ? "claimed" : "submitted"}`} />
                        <span className="active-round-text">
                          <strong>R{round.number}</strong>{" "}
                          {isClaimed
                            ? `sent${round.claimedBy ? ` to ${round.claimedBy}` : ""}`
                            : "queued"}{" "}
                          · {count} {count === 1 ? "pin" : "pins"}
                        </span>
                        <button
                          type="button"
                          className="mini-icon-btn"
                          title={
                            isClaimed
                              ? `Reset round #${round.number} so its open pins can be resent`
                              : `Cancel queued round #${round.number}`
                          }
                          aria-label={`Cancel revision round #${round.number}`}
                          onClick={() => onCancelRound(round.id)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    );
                  })}
                </div>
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
                  className={`comment-list-card ${c.status === "resolved" ? "resolved" : ""} ${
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
                    {c.status === "open" && commentToActiveRound.has(c.id) && (
                      <span
                        className="round-chip"
                        title={`Included in revision round #${commentToActiveRound.get(c.id)!.number}`}
                      >
                        R{commentToActiveRound.get(c.id)!.number}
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
