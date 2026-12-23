import type React from "react";
import { Download, LayoutGrid, MessageSquarePlus, StickyNote, Trash2, Upload } from "lucide-react";
import type { CanvasItem, ItemRevision } from "../../shared/types.js";
import type { DraftPin } from "./CommentPopover.js";

export type CanvasContextMenuState =
  | {
      kind: "asset";
      screenX: number;
      screenY: number;
      item: CanvasItem;
      revision: ItemRevision;
      pinX: number;
      pinY: number;
      initialBody?: string;
    }
  | {
      kind: "note";
      screenX: number;
      screenY: number;
      item: CanvasItem;
    }
  | {
      kind: "canvas";
      screenX: number;
      screenY: number;
      worldX: number;
      worldY: number;
    };

function triggerAssetDownload(item: CanvasItem, rev: ItemRevision) {
  const rawExt = rev.assetUrl.split(".").pop()?.split("?")[0]?.toLowerCase() || "png";
  const ext = /^[a-z0-9]{2,5}$/.test(rawExt) ? rawExt : "png";
  const baseSlug =
    item.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "asset";
  const a = document.createElement("a");
  a.href = rev.assetUrl;
  a.download = `${baseSlug}-v${rev.version}.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

interface CanvasContextMenuProps {
  menu: CanvasContextMenuState;
  menuRef: React.RefObject<HTMLDivElement | null>;
  hasItems: boolean;
  onClose: () => void;
  onStartComment: (draft: Omit<DraftPin, "id" | "body" | "attachments">) => void;
  onUploadRevision: (item: CanvasItem) => void;
  onDeleteItem: (itemId: string) => void;
  onUploadAt: (worldPos: { x: number; y: number }) => void;
  onAddNoteAt: (worldPos: { x: number; y: number }) => void;
  onAutoLayout: () => void;
}

export const CanvasContextMenu: React.FC<CanvasContextMenuProps> = ({
  menu,
  menuRef,
  hasItems,
  onClose,
  onStartComment,
  onUploadRevision,
  onDeleteItem,
  onUploadAt,
  onAddNoteAt,
  onAutoLayout,
}) => {
  const estW = 216;
  const estH =
    menu.kind === "asset" ? 210 : menu.kind === "canvas" ? (hasItems ? 136 : 96) : 64;
  const menuX = Math.max(
    8,
    Math.min(menu.screenX, (typeof window !== "undefined" ? window.innerWidth : 1280) - estW - 8)
  );
  const menuY = Math.max(
    8,
    Math.min(menu.screenY, (typeof window !== "undefined" ? window.innerHeight : 800) - estH - 8)
  );

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      style={{ left: menuX, top: menuY }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.kind === "asset" && (
        <>
          <div className="context-menu-header" title={menu.item.title}>
            <span className="context-menu-title">{menu.item.title}</span>
            <span className="context-menu-version">v{menu.revision.version}</span>
          </div>
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => {
              onClose();
              onStartComment({
                itemId: menu.item.id,
                revisionId: menu.revision.id,
                x: menu.pinX,
                y: menu.pinY,
                screenX: menu.screenX,
                screenY: menu.screenY,
                initialBody: menu.initialBody,
              });
            }}
          >
            <MessageSquarePlus size={14} />
            <span>Add comment</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => {
              onClose();
              onUploadRevision(menu.item);
            }}
          >
            <Upload size={14} />
            <span>Upload revision</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => {
              onClose();
              triggerAssetDownload(menu.item, menu.revision);
            }}
          >
            <Download size={14} />
            <span>Download</span>
          </button>
          <div className="context-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            className="context-menu-item danger"
            onClick={() => {
              onClose();
              onDeleteItem(menu.item.id);
            }}
          >
            <Trash2 size={14} />
            <span>Delete</span>
          </button>
        </>
      )}

      {menu.kind === "note" && (
        <>
          <div className="context-menu-header" title={menu.item.title}>
            <span className="context-menu-title">{menu.item.title}</span>
          </div>
          <button
            type="button"
            role="menuitem"
            className="context-menu-item danger"
            onClick={() => {
              onClose();
              onDeleteItem(menu.item.id);
            }}
          >
            <Trash2 size={14} />
            <span>Delete note</span>
          </button>
        </>
      )}

      {menu.kind === "canvas" && (
        <>
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => {
              const pos = { x: menu.worldX, y: menu.worldY };
              onClose();
              onUploadAt(pos);
            }}
          >
            <Upload size={14} />
            <span>Upload asset</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="context-menu-item"
            onClick={() => {
              const pos = { x: menu.worldX, y: menu.worldY };
              onClose();
              onAddNoteAt(pos);
            }}
          >
            <StickyNote size={14} />
            <span>Add sticky note</span>
          </button>
          {hasItems && (
            <>
              <div className="context-menu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="context-menu-item"
                onClick={() => {
                  onClose();
                  onAutoLayout();
                }}
              >
                <LayoutGrid size={14} />
                <span>Tidy layout</span>
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
};
