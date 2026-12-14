import React, { useEffect, useRef, useState } from "react";
import { Check, ImagePlus, Pencil, RotateCcw, Send, Trash2, X } from "lucide-react";
import type { CanvasItem, CommentAttachment, CommentThread } from "../../shared/types.js";

export interface PendingAttachment {
  id: string;
  filename: string;
  dataUrl: string;
}

export interface DraftPin {
  id: string;
  itemId: string | null;
  revisionId: string | null;
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  body: string;
  attachments: PendingAttachment[];
}

interface CommentPopoverProps {
  draftPin: DraftPin | null;
  activeComment: CommentThread | null;
  anchorScreen: { x: number; y: number } | null;
  items: CanvasItem[];
  onClose: () => void;
  onDraftChange: (draftId: string, body: string) => void;
  onDraftAttachmentsChange: (draftId: string, attachments: PendingAttachment[]) => void;
  onDiscardDraft: (draftId: string) => void;
  onCreateComment: (
    draft: DraftPin,
    body: string,
    attachments: PendingAttachment[]
  ) => Promise<void>;
  onReply: (commentId: string, body: string, attachments: PendingAttachment[]) => Promise<void>;
  onUpdateComment: (
    commentId: string,
    patch: { body?: string; status?: "open" | "resolved" }
  ) => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
  onDeleteReply: (replyId: string) => Promise<void>;
  onOpenLightbox: (src: string, caption: string) => void;
  onError?: (msg: string) => void;
}

const SUPPORTED_IMAGE_RE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;

function isSupportedImage(file: File): boolean {
  if (file.type && file.type.startsWith("image/")) {
    return /^image\/(png|jpeg|jpg|gif|webp|avif|svg\+xml)$/i.test(file.type);
  }
  return SUPPORTED_IMAGE_RE.test(file.name);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function filesToPendingAttachments(
  files: File[],
  onError?: (msg: string) => void
): Promise<PendingAttachment[]> {
  const valid = files.filter(isSupportedImage);
  const rejected = files.length - valid.length;
  if (rejected > 0 && onError) {
    onError(
      `Skipped ${rejected} unsupported file(s). Supported images: PNG, JPEG, GIF, WebP, AVIF, SVG.`
    );
  }
  const results: PendingAttachment[] = [];
  for (const file of valid) {
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const ext = file.type === "image/jpeg" ? ".jpg" : file.type === "image/webp" ? ".webp" : file.type === "image/gif" ? ".gif" : ".png";
      const filename = file.name && file.name.trim() ? file.name : `pasted-image-${Date.now()}${ext}`;
      results.push({
        id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        filename,
        dataUrl,
      });
    } catch (err) {
      if (onError) onError(err instanceof Error ? err.message : "Failed to read image");
    }
  }
  return results;
}

function extractClipboardImageFiles(e: React.ClipboardEvent): File[] {
  const files: File[] = [];
  if (e.clipboardData?.items) {
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (files.length === 0 && e.clipboardData?.files?.length) {
    for (const f of Array.from(e.clipboardData.files)) {
      if (isSupportedImage(f)) files.push(f);
    }
  }
  return files;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const MOD_KEY = IS_MAC ? "⌘" : "Ctrl";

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
  onDraftAttachmentsChange,
  onDiscardDraft,
  onCreateComment,
  onReply,
  onUpdateComment,
  onDeleteComment,
  onDeleteReply,
  onOpenLightbox,
  onError,
}) => {
  const [text, setText] = useState("");
  const [replyAttachments, setReplyAttachments] = useState<PendingAttachment[]>([]);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [busy, setBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setText("");
    setReplyAttachments([]);
    setEditing(false);
    setEditText(activeComment?.body || "");
    setDropActive(false);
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

  const anchor = anchorScreen
    ? anchorScreen
    : draftPin
      ? { x: draftPin.screenX, y: draftPin.screenY }
      : { x: window.innerWidth / 2, y: 180 };

  const stageRect = document.querySelector(".canvas-stage")?.getBoundingClientRect();
  const minLeft = (stageRect ? stageRect.left : 0) + 14;
  const maxRight = (stageRect ? stageRect.right : window.innerWidth) - 14;
  const minTop = (stageRect ? stageRect.top : 54) + 12;
  const maxBottom = (stageRect ? stageRect.bottom : window.innerHeight) - 14;

  const popW = Math.min(350, Math.max(260, maxRight - minLeft));
  const popH = draftPin ? (draftPin.attachments.length > 0 ? 275 : 210) : 400;
  let left = anchor.x + 36;
  let top = anchor.y - 24;
  if (left + popW > maxRight) left = anchor.x - popW - 22;
  if (left + popW > maxRight) left = maxRight - popW;
  if (left < minLeft) left = minLeft;
  if (top + popH > maxBottom) top = maxBottom - popH;
  if (top < minTop) top = minTop;

  const addFilesToDraft = async (files: File[]) => {
    if (!draftPin || files.length === 0) return;
    const added = await filesToPendingAttachments(files, onError);
    if (added.length > 0) {
      onDraftAttachmentsChange(draftPin.id, [...draftPin.attachments, ...added].slice(0, 12));
    }
  };

  const addFilesToReply = async (files: File[]) => {
    if (files.length === 0) return;
    const added = await filesToPendingAttachments(files, onError);
    if (added.length > 0) {
      setReplyAttachments((prev) => [...prev, ...added].slice(0, 12));
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDropActive(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    if (draftPin) {
      void addFilesToDraft(files);
    } else {
      void addFilesToReply(files);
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
            title={`${att.originalName} (${att.naturalWidth}×${att.naturalHeight}) — click to enlarge`}
            onClick={() => onOpenLightbox(att.assetUrl, att.originalName)}
          >
            <img src={att.assetUrl} alt={att.originalName} decoding="async" />
          </button>
        ))}
      </div>
    );
  };

  const renderPendingStrip = (
    list: PendingAttachment[],
    onRemove: (id: string) => void
  ) => {
    if (list.length === 0) return null;
    return (
      <div className="pop-attach-strip">
        {list.map((att) => (
          <div key={att.id} className="pop-attach-item" title={att.filename}>
            <img
              src={att.dataUrl}
              alt={att.filename}
              onClick={() => onOpenLightbox(att.dataUrl, att.filename)}
            />
            <button
              type="button"
              className="pop-attach-remove"
              title="Remove attachment"
              onClick={() => onRemove(att.id)}
            >
              <X size={10} />
            </button>
          </div>
        ))}
      </div>
    );
  };

  if (draftPin) {
    const targetItem = draftPin.itemId ? items.find((i) => i.id === draftPin.itemId) : null;
    const draftBody = draftPin.body;
    const hasContent = draftBody.trim().length > 0 || draftPin.attachments.length > 0;
    const submit = async () => {
      if (!hasContent || busy) return;
      setBusy(true);
      try {
        await onCreateComment(draftPin, draftBody.trim(), draftPin.attachments);
      } catch (err) {
        onError?.(err instanceof Error ? err.message : "Failed to post comment");
      } finally {
        setBusy(false);
      }
    };

    return (
      <div
        className={`comment-popover ${dropActive ? "drop-active" : ""}`}
        style={{ left, top }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDropActive(true);
        }}
        onDragLeave={(e) => {
          e.stopPropagation();
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false);
        }}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml"
          style={{ display: "none" }}
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            e.target.value = "";
            void addFilesToDraft(files);
          }}
        />

        <div className="pop-head">
          <div style={{ minWidth: 0 }}>
            <div className="pop-title">
              {hasContent ? "Pending draft" : "New pin"}{" "}
              {targetItem ? `· ${targetItem.title}` : "· Canvas"}
            </div>
            <div className="pop-coords">
              {targetItem
                ? `${draftPin.x.toFixed(1)}%, ${draftPin.y.toFixed(1)}%`
                : `canvas (${Math.round(draftPin.x)}, ${Math.round(draftPin.y)})`}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
            {hasContent && (
              <button
                className="icon-btn danger"
                onClick={() => onDiscardDraft(draftPin.id)}
                title="Discard draft"
                aria-label="Discard draft"
              >
                <Trash2 size={14} />
              </button>
            )}
            <button
              className="icon-btn"
              onClick={onClose}
              title={hasContent ? "Minimize pending draft" : "Close"}
              aria-label={hasContent ? "Minimize pending draft" : "Close"}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="pop-composer" style={{ borderTop: 0 }}>
          <textarea
            ref={inputRef}
            className="pop-textarea"
            placeholder="Leave visual feedback (or paste/drop an image)..."
            value={draftBody}
            onChange={(e) => onDraftChange(draftPin.id, e.target.value)}
            onPaste={(e) => {
              const files = extractClipboardImageFiles(e);
              if (files.length > 0) {
                e.preventDefault();
                void addFilesToDraft(files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void submit();
              } else if (e.key === "Escape") {
                onClose();
              }
            }}
          />
          {renderPendingStrip(draftPin.attachments, (attId) =>
            onDraftAttachmentsChange(
              draftPin.id,
              draftPin.attachments.filter((a) => a.id !== attId)
            )
          )}
          <div className="pop-foot">
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                className="icon-btn"
                title="Attach image (or paste / drop)"
                aria-label="Attach image"
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus size={14} />
              </button>
              <span>{MOD_KEY} + Enter to post</span>
            </div>
            <button className="btn primary" disabled={busy || !hasContent} onClick={() => void submit()}>
              <Send size={12} /> Post
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!activeComment) return null;

  const hasReplyContent = text.trim().length > 0 || replyAttachments.length > 0;
  const submitReply = async () => {
    if (!hasReplyContent || busy) return;
    setBusy(true);
    try {
      await onReply(activeComment.id, text.trim(), replyAttachments);
      setText("");
      setReplyAttachments([]);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : "Failed to post reply");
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
    } catch (err) {
      onError?.(err instanceof Error ? err.message : "Failed to update comment");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`comment-popover ${dropActive ? "drop-active" : ""}`}
      style={{ left, top }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setDropActive(true);
      }}
      onDragLeave={(e) => {
        e.stopPropagation();
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml"
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = "";
          void addFilesToReply(files);
        }}
      />

      <div className="pop-head">
        <div style={{ minWidth: 0 }}>
          <div className="pop-title">
            #{activeComment.number} · {activeComment.itemTitle || "Canvas"}
          </div>
          <div className="pop-coords">
            {(() => {
              const targetItem = activeComment.itemId
                ? items.find((i) => i.id === activeComment.itemId)
                : null;
              const rev =
                targetItem && targetItem.revisions.length > 1
                  ? targetItem.revisions.find((r) => r.id === activeComment.revisionId) ||
                    targetItem.revisions[0]
                  : null;
              const revPrefix = rev
                ? `${rev.id === targetItem!.revisions[targetItem!.revisions.length - 1]?.id ? `Latest (v${rev.version})` : `v${rev.version}`} · `
                : "";
              return activeComment.itemId
                ? `${revPrefix}${activeComment.x}%, ${activeComment.y}%${
                    activeComment.pixelX != null
                      ? ` (${activeComment.pixelX}×${activeComment.pixelY}px)`
                      : ""
                  }`
                : `canvas (${Math.round(activeComment.x)}, ${Math.round(activeComment.y)})`;
            })()}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <button
            className="icon-btn"
            title={activeComment.status === "resolved" ? "Reopen thread" : "Resolve thread"}
            aria-label={activeComment.status === "resolved" ? "Reopen thread" : "Resolve thread"}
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
            aria-label="Edit comment"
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
            aria-label="Delete comment"
            onClick={() => void onDeleteComment(activeComment.id)}
          >
            <Trash2 size={14} />
          </button>
          <button className="icon-btn" title="Close" aria-label="Close" onClick={onClose}>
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
            activeComment.body && <div className="msg-text">{activeComment.body}</div>
          )}
          {renderAttachments(activeComment.attachments)}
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
                  aria-label="Delete reply"
                  onClick={() => void onDeleteReply(rep.id)}
                >
                  <Trash2 size={11} />
                </button>
              </span>
            </div>
            {rep.body && <div className="msg-text">{rep.body}</div>}
            {renderAttachments(rep.attachments)}
          </div>
        ))}
      </div>

      <div className="pop-composer">
        <textarea
          ref={inputRef}
          className="pop-textarea"
          style={{ minHeight: 50 }}
          placeholder="Reply to thread (or paste/drop an image)..."
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = extractClipboardImageFiles(e);
            if (files.length > 0) {
              e.preventDefault();
              void addFilesToReply(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submitReply();
            } else if (e.key === "Escape") {
              onClose();
            }
          }}
        />
        {renderPendingStrip(replyAttachments, (attId) =>
          setReplyAttachments((prev) => prev.filter((a) => a.id !== attId))
        )}
        <div className="pop-foot">
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="icon-btn"
              title="Attach image (or paste / drop)"
              aria-label="Attach image"
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus size={14} />
            </button>
            <span>{MOD_KEY} + Enter to reply</span>
          </div>
          <button
            className="btn primary"
            disabled={busy || !hasReplyContent}
            onClick={() => void submitReply()}
          >
            <Send size={12} /> Reply
          </button>
        </div>
      </div>
    </div>
  );
};
