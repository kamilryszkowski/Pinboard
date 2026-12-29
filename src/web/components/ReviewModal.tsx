import type React from "react";
import { useEffect, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Crosshair, RotateCcw, Send, X } from "lucide-react";
import type { CommentAttachment, CommentThread } from "../../shared/types.js";

interface ReviewModalProps {
  comments: CommentThread[];
  initialCommentId?: string | null;
  onClose: () => void;
  onAccept: (comment: CommentThread) => Promise<void>;
  onNotFixed: (comment: CommentThread, note: string) => Promise<void>;
  onReply: (comment: CommentThread, body: string) => Promise<void>;
  onToggleResolve: (comment: CommentThread) => Promise<void>;
  onOpenLightbox: (src: string, caption: string) => void;
  onJumpToCanvas: (comment: CommentThread) => void;
}

function isAiResolvedUnaccepted(c: CommentThread): boolean {
  return c.status === "resolved" && c.resolvedByType === "ai" && !c.acceptedAt;
}

function needsHumanOutcome(c: CommentThread): string | null {
  if (c.status !== "open") return null;
  const out = c.currentOutcome;
  if (!out || out.isStale) return null;
  if (out.outcome === "partial" || out.outcome === "disagree" || out.outcome === "question") {
    return out.outcome;
  }
  return null;
}

export const ReviewModal: React.FC<ReviewModalProps> = ({
  comments,
  initialCommentId,
  onClose,
  onAccept,
  onNotFixed,
  onReply,
  onToggleResolve,
  onOpenLightbox,
  onJumpToCanvas,
}) => {
  const [index, setIndex] = useState(() => {
    if (initialCommentId) {
      const idx = comments.findIndex((c) => c.id === initialCommentId);
      if (idx >= 0) return idx;
    }
    return 0;
  });
  const [notFixedOpen, setNotFixedOpen] = useState(false);
  const [notFixedNote, setNotFixedNote] = useState("");
  const [replyText, setReplyText] = useState("");
  const [busy, setBusy] = useState(false);
  const [beforeErr, setBeforeErr] = useState(false);
  const [afterErr, setAfterErr] = useState(false);

  const safeIndex = Math.max(0, Math.min(comments.length - 1, index));
  const comment = comments[safeIndex] || null;
  const activeId = comment?.id ?? null;

  useEffect(() => {
    if (!activeId) return;
    setNotFixedOpen(false);
    setNotFixedNote("");
    setReplyText("");
    setBeforeErr(false);
    setAfterErr(false);
  }, [activeId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select")) {
        if (e.key === "Escape") {
          setNotFixedOpen(false);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowRight" || e.key === "j" || e.key === "J") {
        e.preventDefault();
        setIndex((i) => Math.min(comments.length - 1, i + 1));
      } else if (e.key === "ArrowLeft" || e.key === "k" || e.key === "K") {
        e.preventDefault();
        setIndex((i) => Math.max(0, i - 1));
      } else if ((e.key === "a" || e.key === "A") && comment && isAiResolvedUnaccepted(comment) && !busy) {
        e.preventDefault();
        setBusy(true);
        void onAccept(comment).finally(() => setBusy(false));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [comments.length, comment, busy, onAccept, onClose]);

  if (!comment) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="review-modal" onClick={(e) => e.stopPropagation()}>
          <div className="review-head">
            <strong>Review</strong>
            <button className="icon-btn" onClick={onClose} aria-label="Close review">
              <X size={16} />
            </button>
          </div>
          <div className="review-empty">No comments to review.</div>
        </div>
      </div>
    );
  }

  const aiUnaccepted = isAiResolvedUnaccepted(comment);
  const humanNeed = needsHumanOutcome(comment);
  const outcome = comment.currentOutcome ?? null;
  const verification = comment.currentVerification ?? null;
  const hasAfterCrop = Boolean(outcome?.evidenceRevisionId);
  const beforeUrl = `/api/comments/${encodeURIComponent(comment.id)}/crop?kind=before&v=${encodeURIComponent(comment.updatedAt)}`;
  const afterUrl = `/api/comments/${encodeURIComponent(comment.id)}/crop?kind=after&v=${encodeURIComponent(outcome?.id || comment.updatedAt)}`;

  const handleAccept = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onAccept(comment);
    } finally {
      setBusy(false);
    }
  };

  const handleNotFixedSubmit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onNotFixed(comment, notFixedNote.trim());
      setNotFixedOpen(false);
      setNotFixedNote("");
    } finally {
      setBusy(false);
    }
  };

  const handleReplySubmit = async () => {
    const trimmed = replyText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onReply(comment, trimmed);
      setReplyText("");
    } finally {
      setBusy(false);
    }
  };

  const renderAttachments = (attachments: CommentAttachment[] | undefined) => {
    if (!attachments || attachments.length === 0) return null;
    return (
      <div className="msg-attachments">
        {attachments.map((att) => (
          <button
            key={att.id}
            type="button"
            className="msg-attachment-thumb"
            title={`${att.originalName} (${att.naturalWidth}×${att.naturalHeight})`}
            onClick={() => onOpenLightbox(att.assetUrl, att.originalName)}
          >
            <img src={att.assetUrl} alt={att.originalName} decoding="async" />
          </button>
        ))}
      </div>
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="review-modal" role="dialog" aria-label="Review comments" onClick={(e) => e.stopPropagation()}>
        <div className="review-head">
          <div className="review-head-left">
            <span className="review-counter">
              {safeIndex + 1} / {comments.length}
            </span>
            <strong>#{comment.number}</strong>
            <span className="review-target">{comment.itemTitle || "Canvas"}</span>
            {aiUnaccepted && <span className="review-state ai">Resolved by AI</span>}
            {humanNeed && <span className="review-state warn">Needs you · {humanNeed}</span>}
            {comment.appliesEverywhere && <span className="review-state">Applies everywhere</span>}
          </div>
          <div className="review-head-right">
            <button
              type="button"
              className="icon-btn"
              title="Jump to pin on canvas"
              onClick={() => {
                onJumpToCanvas(comment);
                onClose();
              }}
            >
              <Crosshair size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={safeIndex <= 0}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
              title="Previous (← / K)"
              aria-label="Previous comment"
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={safeIndex >= comments.length - 1}
              onClick={() => setIndex((i) => Math.min(comments.length - 1, i + 1))}
              title="Next (→ / J)"
              aria-label="Next comment"
            >
              <ChevronRight size={16} />
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close review">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="review-body">
          <div className="review-crops">
            <div className="review-crop-col">
              <div className="review-crop-label">
                Before {comment.pinnedRevisionVersion ? `(v${comment.pinnedRevisionVersion})` : ""}
              </div>
              {comment.itemId && !beforeErr ? (
                <img
                  src={beforeUrl}
                  alt={`Before crop for comment #${comment.number}`}
                  className="review-crop-img"
                  onError={() => setBeforeErr(true)}
                />
              ) : (
                <div className="review-crop-empty">No before crop</div>
              )}
            </div>

            <div className="review-crop-col">
              <div className="review-crop-label">
                After {outcome?.evidenceSlotKey ? `(${outcome.evidenceSlotKey})` : ""}
              </div>
              {hasAfterCrop && !afterErr ? (
                <img
                  src={afterUrl}
                  alt={`After crop for comment #${comment.number}`}
                  className="review-crop-img"
                  onError={() => setAfterErr(true)}
                />
              ) : outcome?.noVisualReason ? (
                <div className="review-crop-empty">No visual change: {outcome.noVisualReason}</div>
              ) : (
                <div className="review-crop-empty">No after crop recorded</div>
              )}
            </div>
          </div>

          <div className="review-details">
            <div className="review-thread">
              <div className="review-msg">
                <span className="review-msg-author">{comment.author}</span>
                {comment.body && <div className="review-msg-text">{comment.body}</div>}
                {renderAttachments(comment.attachments)}
              </div>
              {comment.replies.map((r) => (
                <div key={r.id} className="review-msg reply">
                  <span className="review-msg-author">{r.author}</span>
                  {r.body && <div className="review-msg-text">{r.body}</div>}
                  {renderAttachments(r.attachments)}
                </div>
              ))}
              {comment.raisedBefore && (
                <div className="review-linked">
                  Raised before on <strong>{comment.raisedBefore.pageTitle}</strong> #{comment.raisedBefore.number}:{" "}
                  {comment.raisedBefore.body}
                </div>
              )}
            </div>

            {outcome && (
              <div className="review-meta-block">
                <div className="review-meta-row">
                  <strong>Outcome: {outcome.outcome}</strong>
                  <span>{outcome.author}</span>
                  {outcome.isStale && <span className="review-state warn">Stale</span>}
                </div>
                <div className="review-msg-text">{outcome.explanation}</div>
                {outcome.slotsChecked && outcome.slotsChecked.length > 0 && (
                  <div className="review-slots">
                    Checked slots:{" "}
                    {outcome.slotsChecked
                      .map((s) => (s.note ? `${s.slotKey} (${s.note})` : s.slotKey))
                      .join(", ")}
                  </div>
                )}
              </div>
            )}

            {verification && (
              <div className="review-meta-block">
                <div className="review-meta-row">
                  <strong>Verification: {verification.verdict}</strong>
                  <span>
                    {verification.isIndependent ? "Independently checked" : "Self-checked"} ·{" "}
                    {verification.author}
                  </span>
                  {verification.isStale && <span className="review-state warn">Stale</span>}
                </div>
                <div className="review-msg-text">{verification.observation}</div>
              </div>
            )}
          </div>
        </div>

        <div className="review-foot">
          {notFixedOpen ? (
            <div className="review-not-fixed-row">
              <input
                type="text"
                className="form-input"
                placeholder="Optional note explaining what is still wrong…"
                value={notFixedNote}
                onChange={(e) => setNotFixedNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleNotFixedSubmit();
                  }
                }}
                autoFocus
              />
              <button
                type="button"
                className="btn danger"
                disabled={busy}
                onClick={() => void handleNotFixedSubmit()}
              >
                Reopen
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setNotFixedOpen(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <div className="review-foot-inner">
              {comment.status === "open" && (
                <div className="review-reply-row">
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Reply…"
                    value={replyText}
                    disabled={busy}
                    onChange={(e) => setReplyText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleReplySubmit();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy || !replyText.trim()}
                    onClick={() => void handleReplySubmit()}
                  >
                    <Send size={13} /> Reply
                  </button>
                </div>
              )}
              <div className="review-actions">
                {aiUnaccepted ? (
                  <>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy}
                      onClick={() => void handleAccept()}
                    >
                      <Check size={14} /> Accept
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => setNotFixedOpen(true)}
                    >
                      <RotateCcw size={14} /> Not fixed
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      void onToggleResolve(comment).finally(() => setBusy(false));
                    }}
                  >
                    {comment.status === "resolved" ? (
                      <>
                        <RotateCcw size={14} /> Reopen
                      </>
                    ) : (
                      <>
                        <Check size={14} /> Resolve
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
