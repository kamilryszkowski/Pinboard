import type React from "react";
import { useEffect, useRef, useState } from "react";
import { Check, ImagePlus, Link2, Pencil, RotateCcw, Send, Trash2, X } from "lucide-react";
import type { CanvasItem, CommentAttachment, CommentThread, LinkedCommentSummary } from "../../shared/types.js";
import { api } from "../api.js";
import { isSupportedImageFile, MOD_KEY, readFileAsDataUrl, SUPPORTED_IMAGE_ACCEPT } from "../utils.js";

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
  width?: number | null;
  height?: number | null;
  screenX: number;
  screenY: number;
  body: string;
  initialBody?: string;
  attachments: PendingAttachment[];
}

export function hasDraftContent(
  d: Pick<DraftPin, "body" | "initialBody" | "attachments">
): boolean {
  if (d.attachments.length > 0) return true;
  const trimmed = d.body.trim();
  if (trimmed.length === 0) return false;
  if (d.initialBody && trimmed === d.initialBody.trim()) return false;
  return true;
}

interface CommentPopoverProps {
  projectId: string;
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
    attachments: PendingAttachment[],
    opts?: { appliesEverywhere?: boolean; raisedBeforeCommentId?: string | null }
  ) => Promise<void>;
  onReply: (commentId: string, body: string, attachments: PendingAttachment[]) => Promise<void>;
  onUpdateComment: (
    commentId: string,
    patch: {
      body?: string;
      status?: "open" | "resolved";
      appliesEverywhere?: boolean;
      raisedBeforeCommentId?: string | null;
    }
  ) => Promise<void>;
  onAcceptComment: (commentId: string) => Promise<void>;
  onOpenReview?: (commentId: string) => void;
  onDeleteComment: (commentId: string) => Promise<void>;
  onUpdateReply: (replyId: string, body: string) => Promise<void>;
  onDeleteReply: (replyId: string) => Promise<void>;
  onOpenLightbox: (src: string, caption: string) => void;
  onError?: (msg: string) => void;
}

async function filesToPendingAttachments(
  files: File[],
  onError?: (msg: string) => void
): Promise<PendingAttachment[]> {
  const valid = files.filter(isSupportedImageFile);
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
      const filename = file.name?.trim() ? file.name : `pasted-image-${Date.now()}${ext}`;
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
      if (isSupportedImageFile(f)) files.push(f);
    }
  }
  return files;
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
  projectId,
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
  onAcceptComment,
  onOpenReview,
  onDeleteComment,
  onUpdateReply,
  onDeleteReply,
  onOpenLightbox,
  onError,
}) => {
  const [text, setText] = useState("");
  const [replyAttachments, setReplyAttachments] = useState<PendingAttachment[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busy, setBusy] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [draftEverywhere, setDraftEverywhere] = useState(false);
  const [draftRaisedBefore, setDraftRaisedBefore] = useState<LinkedCommentSummary | null>(null);
  const [linkPickerOpen, setLinkPickerOpen] = useState(false);
  const [linkQuery, setLinkQuery] = useState("");
  const [linkResults, setLinkResults] = useState<LinkedCommentSummary[]>([]);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const popoverKey = draftPin?.id ?? activeComment?.id ?? null;

  useEffect(() => {
    if (!popoverKey) return;
    setText("");
    setReplyAttachments([]);
    setEditingId(null);
    setEditText("");
    setDropActive(false);
    setDraftEverywhere(false);
    setDraftRaisedBefore(null);
    setLinkPickerOpen(false);
    setLinkQuery("");
    setLinkResults([]);
    const t = setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }, 20);
    return () => clearTimeout(t);
  }, [popoverKey]);

  useEffect(() => {
    if (!linkPickerOpen || !projectId) return;
    let cancelled = false;
    const t = setTimeout(() => {
      void api
        .searchProjectComments(projectId, linkQuery, activeComment?.id)
        .then((res) => {
          if (!cancelled) setLinkResults(res.comments);
        })
        .catch(() => {
          if (!cancelled) setLinkResults([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [linkPickerOpen, linkQuery, projectId, activeComment?.id]);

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

  const popW = Math.min(350, Math.max(260, maxRight - minLeft));
  let left = anchor.x + 36;
  if (left + popW > maxRight) left = anchor.x - popW - 22;
  if (left + popW > maxRight) left = maxRight - popW;
  if (left < minLeft) left = minLeft;
  const top = Math.max(minTop, anchor.y - 24);
  const popoverStyle = {
    left,
    top,
    // Shift up only when the popover's actual height exceeds the space below the pin.
    transform: `translateY(min(0px, calc(100vh - ${top + 14}px - 100%)))`,
  };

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
    const hasContent = hasDraftContent(draftPin);
    const submit = async () => {
      if (!hasContent || busy) return;
      setBusy(true);
      try {
        await onCreateComment(draftPin, draftBody.trim(), draftPin.attachments, {
          appliesEverywhere: draftEverywhere,
          raisedBeforeCommentId: draftRaisedBefore?.id ?? null,
        });
      } catch (err) {
        onError?.(err instanceof Error ? err.message : "Failed to post comment");
      } finally {
        setBusy(false);
      }
    };

    return (
      <div
        className={`comment-popover ${dropActive ? "drop-active" : ""}`}
        style={popoverStyle}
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
          accept={SUPPORTED_IMAGE_ACCEPT}
          style={{ display: "none" }}
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            e.target.value = "";
            void addFilesToDraft(files);
          }}
        />

        <div className="pop-head">
          <div className="pop-head-title">
            <div className="pop-title">
              {hasContent
                ? "Pending draft"
                : draftPin.width && draftPin.height
                  ? "New area"
                  : "New pin"}{" "}
              {targetItem ? `· ${targetItem.title}` : "· Canvas"}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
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
          <div className="pop-options-row">
            <label className="pop-checkbox">
              <input
                type="checkbox"
                checked={draftEverywhere}
                onChange={(e) => setDraftEverywhere(e.target.checked)}
              />
              <span>Applies everywhere</span>
            </label>
            <button
              type="button"
              className="clist-inline-btn"
              onClick={() => setLinkPickerOpen((v) => !v)}
            >
              <Link2 size={11} /> {draftRaisedBefore ? `Linked #${draftRaisedBefore.number}` : "Raised before"}
            </button>
          </div>
          {draftRaisedBefore && (
            <div className="pop-linked-chip">
              <span>
                #{draftRaisedBefore.number} ({draftRaisedBefore.pageTitle}): {draftRaisedBefore.body.slice(0, 50)}
              </span>
              <button
                type="button"
                className="mini-icon-btn"
                onClick={() => setDraftRaisedBefore(null)}
                aria-label="Clear link"
              >
                <X size={11} />
              </button>
            </div>
          )}
          {linkPickerOpen && (
            <div className="pop-link-picker">
              <input
                type="text"
                className="pop-link-input"
                placeholder="Search project comments (#num or text)..."
                value={linkQuery}
                onChange={(e) => setLinkQuery(e.target.value)}
                autoFocus
              />
              <div className="pop-link-list">
                {linkResults.length === 0 ? (
                  <div className="pop-link-empty">No matching comments</div>
                ) : (
                  linkResults.slice(0, 6).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="pop-link-option"
                      onClick={() => {
                        setDraftRaisedBefore(item);
                        setLinkPickerOpen(false);
                      }}
                    >
                      <strong>
                        #{item.number} · {item.pageTitle}
                      </strong>
                      <span>{item.body.slice(0, 65)}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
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

  const toggleEdit = (id: string, body: string) => {
    setEditingId(editingId === id ? null : id);
    setEditText(body);
  };

  const saveEdit = async () => {
    const trimmed = editText.trim();
    if (!editingId || !trimmed || busy) return;
    setBusy(true);
    try {
      if (editingId === activeComment.id) {
        await onUpdateComment(activeComment.id, { body: trimmed });
      } else {
        await onUpdateReply(editingId, trimmed);
      }
      setEditingId(null);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : "Failed to update comment");
    } finally {
      setBusy(false);
    }
  };

  const renderMessage = ({ id, body }: { id: string; body: string }) =>
    editingId === id ? (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <textarea
          className="pop-textarea"
          aria-label={id === activeComment.id ? "Comment text" : "Reply text"}
          style={{ minHeight: 54 }}
          value={editText}
          disabled={busy}
          onChange={(e) => setEditText(e.target.value)}
        />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
          <button className="btn" disabled={busy} onClick={() => setEditingId(null)}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !editText.trim()} onClick={() => void saveEdit()}>
            Save
          </button>
        </div>
      </div>
    ) : (
      body && <div className="msg-text">{body}</div>
    );

  return (
    <div
      className={`comment-popover ${dropActive ? "drop-active" : ""}`}
      style={popoverStyle}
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
        <div className="pop-head-title">
          <div className="pop-title" title={`#${activeComment.number} · ${activeComment.itemTitle || "Canvas"}`}>
            #{activeComment.number} · {activeComment.itemTitle || "Canvas"}
          </div>
          {(() => {
            const targetItem = activeComment.itemId
              ? items.find((i) => i.id === activeComment.itemId)
              : null;
            if (!targetItem || targetItem.revisions.length <= 1) return null;
            const rev =
              targetItem.revisions.find((r) => r.id === activeComment.revisionId) ||
              targetItem.revisions[0];
            if (!rev) return null;
            const isLatest = rev.id === targetItem.revisions[targetItem.revisions.length - 1]?.id;
            return (
              <span className={`rev-chip ${isLatest ? "latest" : "previous"}`}>
                v{rev.version}
              </span>
            );
          })()}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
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
            disabled={busy}
            onClick={() => toggleEdit(activeComment.id, activeComment.body)}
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
          {renderMessage(activeComment)}
          {renderAttachments(activeComment.attachments)}
          <div className="pop-options-row" style={{ marginTop: 6 }}>
            <label className="pop-checkbox">
              <input
                type="checkbox"
                checked={Boolean(activeComment.appliesEverywhere)}
                disabled={busy}
                onChange={(e) =>
                  void onUpdateComment(activeComment.id, { appliesEverywhere: e.target.checked })
                }
              />
              <span>Applies everywhere</span>
            </label>
            <button
              type="button"
              className="clist-inline-btn"
              onClick={() => setLinkPickerOpen((v) => !v)}
            >
              <Link2 size={11} />{" "}
              {activeComment.raisedBefore ? `Linked #${activeComment.raisedBefore.number}` : "Raised before"}
            </button>
          </div>
          {linkPickerOpen && (
            <div className="pop-link-picker">
              <input
                type="text"
                className="pop-link-input"
                placeholder="Search project comments (#num or text)..."
                value={linkQuery}
                onChange={(e) => setLinkQuery(e.target.value)}
                autoFocus
              />
              <div className="pop-link-list">
                {activeComment.raisedBefore && (
                  <button
                    type="button"
                    className="pop-link-option"
                    onClick={() => {
                      setLinkPickerOpen(false);
                      void onUpdateComment(activeComment.id, { raisedBeforeCommentId: null });
                    }}
                  >
                    <strong>Unlink current reference</strong>
                  </button>
                )}
                {linkResults.length === 0 ? (
                  <div className="pop-link-empty">No matching comments</div>
                ) : (
                  linkResults.slice(0, 6).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="pop-link-option"
                      onClick={() => {
                        setLinkPickerOpen(false);
                        void onUpdateComment(activeComment.id, { raisedBeforeCommentId: item.id });
                      }}
                    >
                      <strong>
                        #{item.number} · {item.pageTitle}
                      </strong>
                      <span>{item.body.slice(0, 65)}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
          {activeComment.raisedBefore && (
            <div className="pop-linked-history">
              <div className="pop-linked-title">
                Raised before · #{activeComment.raisedBefore.number} on {activeComment.raisedBefore.pageTitle} ({activeComment.raisedBefore.status})
              </div>
              <div className="pop-linked-body">{activeComment.raisedBefore.body}</div>
              {activeComment.raisedBefore.replies.slice(-2).map((lr) => (
                <div key={lr.id} className="pop-linked-reply">
                  {lr.author}: {lr.body}
                </div>
              ))}
            </div>
          )}
          {activeComment.raisedAgainBy && activeComment.raisedAgainBy.length > 0 && (
            <div className="pop-linked-history">
              <div className="pop-linked-title">
                Raised again in {activeComment.raisedAgainBy.length} later thread(s)
              </div>
              {activeComment.raisedAgainBy.map((again) => (
                <div key={again.id} className="pop-linked-reply">
                  #{again.number} on {again.pageTitle}: {again.body.slice(0, 80)}
                </div>
              ))}
            </div>
          )}
        </div>

        {activeComment.currentOutcome && (
          <div className="pop-outcome-box">
            <div className="pop-outcome-head">
              <strong>
                {activeComment.status === "resolved" && activeComment.resolvedByType === "ai" && !activeComment.acceptedAt
                  ? "Resolved by AI"
                  : activeComment.currentOutcome.outcome === "partial" ||
                      activeComment.currentOutcome.outcome === "disagree" ||
                      activeComment.currentOutcome.outcome === "question"
                    ? `Needs you · ${activeComment.currentOutcome.outcome}`
                    : `Outcome: ${activeComment.currentOutcome.outcome}`}
              </strong>
              <span>{activeComment.currentOutcome.author}</span>
            </div>
            <div className="msg-text">{activeComment.currentOutcome.explanation}</div>
            {activeComment.currentVerification && (
              <div className="pop-ver-line">
                <span>
                  {activeComment.currentVerification.verdict} ·{" "}
                  {activeComment.currentVerification.isIndependent ? "Independently checked" : "Self-checked"}
                </span>
                <div>{activeComment.currentVerification.observation}</div>
              </div>
            )}
            <div className="pop-outcome-actions">
              {activeComment.status === "resolved" &&
                activeComment.resolvedByType === "ai" &&
                !activeComment.acceptedAt && (
                  <>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy}
                      onClick={() => void onAcceptComment(activeComment.id)}
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void onUpdateComment(activeComment.id, { status: "open" })}
                    >
                      Not fixed
                    </button>
                  </>
                )}
              {onOpenReview && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => onOpenReview(activeComment.id)}
                >
                  Review crops
                </button>
              )}
            </div>
          </div>
        )}

        {activeComment.replies.map((rep) => (
          <div className="msg-block" key={rep.id}>
            <div className="msg-meta">
              <span className="author-tag">
                {rep.author}
                {rep.authorType === "ai" && <span className="author-chip">AI</span>}
                {rep.commitSha && (
                  <code className="commit-chip" title={`Git commit ${rep.commitSha}`}>
                    {rep.commitSha.slice(0, 7)}
                  </code>
                )}
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <span className="msg-time">{formatTime(rep.createdAt)}</span>
                {rep.authorType === "human" && (
                  <button
                    className="mini-icon-btn"
                    title="Edit reply"
                    aria-label="Edit reply"
                    disabled={busy}
                    onClick={() => toggleEdit(rep.id, rep.body)}
                  >
                    <Pencil size={11} />
                  </button>
                )}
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
            {renderMessage(rep)}
            {renderAttachments(rep.attachments)}
          </div>
        ))}

        {activeComment.status === "resolved" &&
          activeComment.resolvedCommitSha &&
          !activeComment.replies.some((r) => r.commitSha === activeComment.resolvedCommitSha) && (
            <div className="resolved-commit-note">
              <span>Resolved</span>
              <code className="commit-chip" title={`Git commit ${activeComment.resolvedCommitSha}`}>
                {activeComment.resolvedCommitSha.slice(0, 7)}
              </code>
            </div>
          )}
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
