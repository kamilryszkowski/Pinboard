import React, { useEffect, useRef, useState } from "react";
import { Check, Pencil, RotateCcw, Send, Trash2, X } from "lucide-react";
import type { CanvasItem, CommentThread } from "../../shared/types.js";

export interface DraftPin {
  id: string;
  itemId: string | null;
  revisionId: string | null;
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  body: string;
}

interface CommentPopoverProps {
  draftPin: DraftPin | null;
  activeComment: CommentThread | null;
  anchorScreen: { x: number; y: number } | null;
  items: CanvasItem[];
  onClose: () => void;
  onDraftChange: (draftId: string, body: string) => void;
  onDiscardDraft: (draftId: string) => void;
  onCreateComment: (draft: DraftPin, body: string) => Promise<void>;
  onReply: (commentId: string, body: string) => Promise<void>;
  onUpdateComment: (commentId: string, patch: { body?: string; status?: "open" | "resolved" }) => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
  onDeleteReply: (replyId: string) => Promise<void>;
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export const CommentPopover: React.FC<CommentPopoverProps> = ({
  draftPin,
  activeComment,
  anchorScreen,
  items,
  onClose,
  onDraftChange,
  onDiscardDraft,
  onCreateComment,
  onReply,
  onUpdateComment,
  onDeleteComment,
  onDeleteReply,
}) => {
  const [text, setText] = useState("");
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setText("");
    setEditing(false);
    setEditText(activeComment?.body || "");
    const t = setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }, 20);
    return () => clearTimeout(t);
  }, [draftPin?.id, activeComment?.id]);

  if (!draftPin && !activeComment) return null;

  const anchor = draftPin
    ? { x: draftPin.screenX, y: draftPin.screenY }
    : anchorScreen || { x: window.innerWidth / 2, y: 180 };

  const stageRect = document.querySelector(".canvas-stage")?.getBoundingClientRect();
  const minLeft = (stageRect ? stageRect.left : 0) + 14;
  const maxRight = (stageRect ? stageRect.right : window.innerWidth) - 14;
  const minTop = (stageRect ? stageRect.top : 54) + 12;
  const maxBottom = (stageRect ? stageRect.bottom : window.innerHeight) - 14;

  const popW = Math.min(340, Math.max(260, maxRight - minLeft));
  const popH = draftPin ? 210 : 380;
  let left = anchor.x + 36;
  let top = anchor.y - 24;
  if (left + popW > maxRight) left = anchor.x - popW - 22;
  if (left + popW > maxRight) left = maxRight - popW;
  if (left < minLeft) left = minLeft;
  if (top + popH > maxBottom) top = maxBottom - popH;
  if (top < minTop) top = minTop;

  if (draftPin) {
    const targetItem = draftPin.itemId ? items.find((i) => i.id === draftPin.itemId) : null;
    const draftBody = draftPin.body;
    const hasDraftText = draftBody.trim().length > 0;
    const submit = async () => {
      const trimmed = draftBody.trim();
      if (!trimmed || busy) return;
      setBusy(true);
      try {
        await onCreateComment(draftPin, trimmed);
      } finally {
        setBusy(false);
      }
    };

    return (
      <div
        className="comment-popover"
        style={{ left, top }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="pop-head">
          <div style={{ minWidth: 0 }}>
            <div className="pop-title">
              {hasDraftText ? "Pending draft" : "New pin"}{" "}
              {targetItem ? `· ${targetItem.title}` : "· Canvas"}
            </div>
            <div className="pop-coords">
              {targetItem
                ? `${draftPin.x.toFixed(1)}%, ${draftPin.y.toFixed(1)}%`
                : `canvas (${Math.round(draftPin.x)}, ${Math.round(draftPin.y)})`}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
            {hasDraftText && (
              <button
                className="icon-btn danger"
                onClick={() => onDiscardDraft(draftPin.id)}
                title="Discard draft"
              >
                <Trash2 size={14} />
              </button>
            )}
            <button
              className="icon-btn"
              onClick={onClose}
              title={hasDraftText ? "Minimize pending draft" : "Close"}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="pop-composer" style={{ borderTop: 0 }}>
          <textarea
            ref={inputRef}
            className="pop-textarea"
            placeholder="Leave visual feedback for AI..."
            value={draftBody}
            onChange={(e) => onDraftChange(draftPin.id, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submit();
              } else if (e.key === "Escape") {
                onClose();
              }
            }}
          />
          <div className="pop-foot">
            <span>⌘ + Enter to post</span>
            <button className="btn primary" disabled={busy || !hasDraftText} onClick={() => void submit()}>
              <Send size={12} /> Post
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!activeComment) return null;

  const submitReply = async () => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onReply(activeComment.id, trimmed);
      setText("");
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    const trimmed = editText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onUpdateComment(activeComment.id, { body: trimmed });
      setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="comment-popover"
      style={{ left, top }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="pop-head">
        <div style={{ minWidth: 0 }}>
          <div className="pop-title">
            #{activeComment.number} · {activeComment.itemTitle || "Canvas"}
          </div>
          <div className="pop-coords">
            {activeComment.itemId
              ? `${activeComment.x}%, ${activeComment.y}%${
                  activeComment.pixelX != null ? ` (${activeComment.pixelX}×${activeComment.pixelY}px)` : ""
                }`
              : `canvas (${Math.round(activeComment.x)}, ${Math.round(activeComment.y)})`}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <button
            className="icon-btn"
            title={activeComment.status === "resolved" ? "Reopen thread" : "Resolve thread"}
            onClick={() =>
              void onUpdateComment(activeComment.id, {
                status: activeComment.status === "resolved" ? "open" : "resolved",
              })
            }
          >
            {activeComment.status === "resolved" ? <RotateCcw size={14} /> : <Check size={15} />}
          </button>
          <button
            className="icon-btn"
            title="Edit comment"
            onClick={() => {
              setEditText(activeComment.body);
              setEditing((v) => !v);
            }}
          >
            <Pencil size={13} />
          </button>
          <button
            className="icon-btn danger"
            title="Delete comment"
            onClick={() => {
              if (confirm(`Delete comment #${activeComment.number}?`)) {
                void onDeleteComment(activeComment.id);
              }
            }}
          >
            <Trash2 size={14} />
          </button>
          <button className="icon-btn" title="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
      </div>

      <div className="pop-messages">
        <div className="msg-block">
          <div className="msg-meta">
            <span className="author-tag">
              {activeComment.author}
              {activeComment.authorType === "ai" && <span className="author-chip">AI</span>}
            </span>
            <span className="msg-time">{formatTime(activeComment.createdAt)}</span>
          </div>
          {editing ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <textarea
                className="pop-textarea"
                style={{ minHeight: 54 }}
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
              />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                <button className="btn" onClick={() => setEditing(false)}>
                  Cancel
                </button>
                <button className="btn primary" disabled={busy} onClick={() => void saveEdit()}>
                  Save
                </button>
              </div>
            </div>
          ) : (
            <div className="msg-text">{activeComment.body}</div>
          )}
        </div>

        {activeComment.replies.map((rep) => (
          <div className="msg-block" key={rep.id}>
            <div className="msg-meta">
              <span className="author-tag">
                {rep.author}
                {rep.authorType === "ai" && <span className="author-chip">AI</span>}
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <span className="msg-time">{formatTime(rep.createdAt)}</span>
                <button
                  className="mini-icon-btn"
                  title="Delete reply"
                  onClick={() => void onDeleteReply(rep.id)}
                >
                  <Trash2 size={11} />
                </button>
              </span>
            </div>
            <div className="msg-text">{rep.body}</div>
          </div>
        ))}
      </div>

      <div className="pop-composer">
        <textarea
          ref={inputRef}
          className="pop-textarea"
          style={{ minHeight: 50 }}
          placeholder="Reply to thread..."
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submitReply();
            } else if (e.key === "Escape") {
              onClose();
            }
          }}
        />
        <div className="pop-foot">
          <span>⌘ + Enter to reply</span>
          <button className="btn primary" disabled={busy || !text.trim()} onClick={() => void submitReply()}>
            <Send size={12} /> Reply
          </button>
        </div>
      </div>
    </div>
  );
};
