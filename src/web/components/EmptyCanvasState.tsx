import type React from "react";
import { useState } from "react";
import { Check, Copy, Upload } from "lucide-react";

interface EmptyPageCardProps {
  title: string;
  projectSlug: string;
  pagePath: string;
  onCopyPrompt: (prompt: string) => void;
  onManualUpload: () => void;
}

export const EmptyPageCard: React.FC<EmptyPageCardProps> = ({
  title,
  projectSlug,
  pagePath,
  onCopyPrompt,
  onManualUpload,
}) => {
  const [copied, setCopied] = useState(false);
  const pagePrompt = `Capture screenshots of the UI I'm working on and upload them to Pinboard (--project ${projectSlug} --page ${pagePath}).`;

  return (
    <div className="canvas-empty">
      <div className="empty-card">
        <h2>{title}</h2>
        <p>
          Ask your coding agent to publish screenshots to this board — you review, compare, and pin
          comments here.
        </p>
        <div className="empty-prompt-box">{pagePrompt}</div>
        <div className="empty-actions">
          <button
            className="btn primary"
            onClick={() => {
              onCopyPrompt(pagePrompt);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? "Copied prompt" : "Copy prompt for agent"}
          </button>
          <button className="btn" onClick={onManualUpload}>
            <Upload size={14} /> Upload manually
          </button>
        </div>
      </div>
    </div>
  );
};

interface EmptyWorkspaceCardProps {
  initialLoaded: boolean;
  loadError: string | null;
  onRetry: () => void;
  onCopyPrompt: (prompt: string) => void;
  onCreateBlankBoard: () => void;
}

export const EmptyWorkspaceCard: React.FC<EmptyWorkspaceCardProps> = ({
  initialLoaded,
  loadError,
  onRetry,
  onCopyPrompt,
  onCreateBlankBoard,
}) => {
  const [copied, setCopied] = useState(false);
  const welcomePrompt =
    "Capture screenshots of a few UI screens I recently worked on, upload them to Pinboard, and open the board locally so I can pin comments.";

  return (
    <div className="canvas-stage">
      <div className="canvas-empty">
        {!initialLoaded ? (
          <div className="empty-card">
            <h2>Loading Pinboard…</h2>
            <p>Connecting to your local workspace.</p>
          </div>
        ) : loadError ? (
          <div className="empty-card">
            <h2>Unable to connect</h2>
            <p>{loadError}</p>
            <button className="btn primary" onClick={onRetry}>
              Retry
            </button>
          </div>
        ) : (
          <div className="empty-card">
            <h2>Your coding agent runs the board</h2>
            <p>
              Paste this into Antigravity, Codex, Claude Code, or any CLI-capable agent inside your
              UI project — it will create the board and upload screenshots automatically.
            </p>
            <div className="empty-prompt-box">{welcomePrompt}</div>
            <div className="empty-actions">
              <button
                className="btn primary"
                onClick={() => {
                  onCopyPrompt(welcomePrompt);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1600);
                }}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? "Copied prompt" : "Copy prompt for agent"}
              </button>
              <button className="btn" onClick={onCreateBlankBoard}>
                Create blank board
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
