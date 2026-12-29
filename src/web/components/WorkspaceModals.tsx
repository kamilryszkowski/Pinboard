import type React from "react";
import type { Project } from "../../shared/types.js";
import { isVideoMimeType } from "../../shared/utils.js";
import { isVideoAssetUrl } from "../utils.js";

export interface ConfirmModalState {
  title: string;
  message: string;
  confirmLabel?: string;
  onConfirm: () => Promise<void> | void;
}

interface WorkspaceModalsProps {
  projectModal: boolean;
  pageModal: { project: Project } | null;
  noteModal: boolean;
  hasActivePage: boolean;
  confirmModal: ConfirmModalState | null;
  lightbox: { src: string; caption: string; mimeType?: string } | null;
  formName: string;
  formExtra: string;
  modalBusy: boolean;
  confirmBusy: boolean;
  isNavigating: boolean;
  onFormNameChange: (v: string) => void;
  onFormExtraChange: (v: string) => void;
  onCloseProjectModal: () => void;
  onClosePageModal: () => void;
  onCloseNoteModal: () => void;
  onCloseConfirmModal: () => void;
  onCloseLightbox: () => void;
  onSubmitProject: () => Promise<void>;
  onSubmitPage: () => Promise<void>;
  onSubmitNote: () => Promise<void>;
  onConfirmAction: () => Promise<void>;
}

export const WorkspaceModals: React.FC<WorkspaceModalsProps> = ({
  projectModal,
  pageModal,
  noteModal,
  hasActivePage,
  confirmModal,
  lightbox,
  formName,
  formExtra,
  modalBusy,
  confirmBusy,
  isNavigating,
  onFormNameChange,
  onFormExtraChange,
  onCloseProjectModal,
  onClosePageModal,
  onCloseNoteModal,
  onCloseConfirmModal,
  onCloseLightbox,
  onSubmitProject,
  onSubmitPage,
  onSubmitNote,
  onConfirmAction,
}) => (
  <>
    {projectModal && (
      <div
        className="modal-backdrop"
        onClick={() => {
          if (!modalBusy) onCloseProjectModal();
        }}
      >
        <form
          className="modal-card"
          role="dialog"
          aria-modal="true"
          aria-label="New Project"
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmitProject();
          }}
        >
          <div className="modal-head">New Project</div>
          <div className="modal-body">
            <div className="field">
              <label htmlFor="pb-proj-name">Project Name</label>
              <input
                id="pb-proj-name"
                autoFocus
                placeholder="e.g. my-web-app"
                value={formName}
                onChange={(e) => onFormNameChange(e.target.value)}
              />
            </div>
            <p className="modal-hint">
              Tip: your coding agent creates and links projects automatically via git when it runs{" "}
              <code>pinboard upload</code>.
            </p>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" disabled={modalBusy} onClick={onCloseProjectModal}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={modalBusy || !formName.trim()}>
              Create Project
            </button>
          </div>
        </form>
      </div>
    )}

    {pageModal && (
      <div
        className="modal-backdrop"
        onClick={() => {
          if (!modalBusy) onClosePageModal();
        }}
      >
        <form
          className="modal-card"
          role="dialog"
          aria-modal="true"
          aria-label={`New Page in ${pageModal.project.name}`}
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmitPage();
          }}
        >
          <div className="modal-head">New Page in {pageModal.project.name}</div>
          <div className="modal-body">
            <div className="field">
              <label htmlFor="pb-page-title">Title</label>
              <input
                id="pb-page-title"
                autoFocus
                placeholder="e.g. PR #206 Redesign or Admin Panel"
                value={formName}
                onChange={(e) => onFormNameChange(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="pb-page-desc">Description (optional)</label>
              <input
                id="pb-page-desc"
                placeholder="Short context for this review board"
                value={formExtra}
                onChange={(e) => onFormExtraChange(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" disabled={modalBusy} onClick={onClosePageModal}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={modalBusy || !formName.trim()}>
              Create Page
            </button>
          </div>
        </form>
      </div>
    )}

    {noteModal && hasActivePage && (
      <div
        className="modal-backdrop"
        onClick={() => {
          if (!modalBusy) onCloseNoteModal();
        }}
      >
        <form
          className="modal-card"
          role="dialog"
          aria-modal="true"
          aria-label="Add Sticky Note"
          onClick={(e) => e.stopPropagation()}
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmitNote();
          }}
        >
          <div className="modal-head">Add Sticky Note</div>
          <div className="modal-body">
            <div className="field">
              <label htmlFor="pb-note-title">Title</label>
              <input
                id="pb-note-title"
                autoFocus
                value={formName}
                onChange={(e) => onFormNameChange(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="pb-note-body">Content</label>
              <textarea
                id="pb-note-body"
                rows={5}
                placeholder="Context, questions, or review instructions..."
                value={formExtra}
                onChange={(e) => onFormExtraChange(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    (e.metaKey || e.ctrlKey) &&
                    !modalBusy &&
                    !isNavigating &&
                    (formName.trim() || formExtra.trim())
                  ) {
                    e.preventDefault();
                    void onSubmitNote();
                  }
                }}
              />
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" disabled={modalBusy} onClick={onCloseNoteModal}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn primary"
              disabled={modalBusy || isNavigating || (!formName.trim() && !formExtra.trim())}
            >
              Add Note
            </button>
          </div>
        </form>
      </div>
    )}

    {confirmModal && (
      <div
        className="modal-backdrop"
        onClick={() => {
          if (!confirmBusy) onCloseConfirmModal();
        }}
      >
        <div
          className="modal-card confirm-modal"
          role="alertdialog"
          aria-modal="true"
          aria-label={confirmModal.title}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="modal-head">{confirmModal.title}</div>
          <div className="modal-body">
            <p className="confirm-message">{confirmModal.message}</p>
          </div>
          <div className="modal-foot">
            <button className="btn" autoFocus disabled={confirmBusy} onClick={onCloseConfirmModal}>
              Cancel
            </button>
            <button className="btn danger" disabled={confirmBusy} onClick={() => void onConfirmAction()}>
              {confirmModal.confirmLabel || "Delete"}
            </button>
          </div>
        </div>
      </div>
    )}

    {lightbox && (
      <div
        className="lightbox"
        role="dialog"
        aria-modal="true"
        aria-label={lightbox.caption || "Media preview"}
        onClick={onCloseLightbox}
      >
        {isVideoMimeType(lightbox.mimeType) || isVideoAssetUrl(lightbox.src) ? (
          <video
            src={lightbox.src}
            controls
            autoPlay
            loop
            muted
            playsInline
            aria-label={lightbox.caption || "Video preview"}
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <img src={lightbox.src} alt={lightbox.caption} />
        )}
        <div className="lightbox-caption">
          {lightbox.caption} (click outside or press Esc to close)
        </div>
      </div>
    )}
  </>
);
