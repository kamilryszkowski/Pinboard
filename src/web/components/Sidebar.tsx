import type React from "react";
import { useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  FileImage,
  FolderGit2,
  FolderPlus,
  Monitor,
  Moon,
  Plus,
  Sun,
  Trash2,
} from "lucide-react";
import type { Page, Project, WorkspaceTree } from "../../shared/types.js";

export type ThemePreference = "system" | "light" | "dark";

interface SidebarProps {
  workspace: WorkspaceTree | null;
  activePageId: string | null;
  liveConnected: boolean;
  themePref: ThemePreference;
  resolvedTheme: "light" | "dark";
  onCycleTheme: () => void;
  onSelectPage: (project: Project, page: Page) => void;
  onCreateProject: () => void;
  onCreatePage: (project: Project) => void;
  onDeleteProject: (project: Project) => void;
  onDeletePage: (page: Page) => void;
  onRestorePage: (page: Page) => void;
  onPermanentlyDeletePage: (page: Page) => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  workspace,
  activePageId,
  liveConnected,
  themePref,
  resolvedTheme,
  onCycleTheme,
  onSelectPage,
  onCreateProject,
  onCreatePage,
  onDeleteProject,
  onDeletePage,
  onRestorePage,
  onPermanentlyDeletePage,
}) => {
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [expandedArchived, setExpandedArchived] = useState<Record<string, boolean>>({});

  const projectsWithPages = useMemo(() => {
    if (!workspace) return [];
    return workspace.projects.map((proj) => ({
      project: proj,
      pages: [...proj.pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      archivedPages: [...(proj.archivedPages || [])].sort((a, b) =>
        (b.archivedAt || b.updatedAt).localeCompare(a.archivedAt || a.updatedAt)
      ),
    }));
  }, [workspace]);

  const toggleProject = (id: string) =>
    setCollapsedProjects((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        <div className="brand">
          <img src="/favicon.svg" alt="" className="brand-mark" />
          <span>Pinboard</span>
          <span
            className={`live-dot ${liveConnected ? "" : "offline"}`}
            title={liveConnected ? "Live sync connected" : "Reconnecting..."}
          />
        </div>
        <div className="sidebar-head-actions">
          <button
            className="icon-btn"
            title={
              themePref === "system"
                ? `Theme: System (${resolvedTheme === "dark" ? "Dark" : "Light"}) — click to switch`
                : `Theme: ${themePref === "dark" ? "Dark" : "Light"} — click to switch`
            }
            aria-label={
              themePref === "system"
                ? `Theme: System (${resolvedTheme})`
                : `Theme: ${themePref}`
            }
            onClick={onCycleTheme}
          >
            {themePref === "system" ? (
              <Monitor size={15} />
            ) : themePref === "dark" ? (
              <Moon size={15} />
            ) : (
              <Sun size={15} />
            )}
          </button>
          <button className="icon-btn" title="New project" aria-label="New project" onClick={onCreateProject}>
            <FolderPlus size={16} />
          </button>
        </div>
      </div>

      <div className="sidebar-scroll">
        {!workspace || projectsWithPages.length === 0 ? (
          <div className="sidebar-empty">
            No projects yet.
            <br />
            Create one here or let an AI run <code>pinboard upload</code>.
          </div>
        ) : (
          projectsWithPages.map(({ project, pages, archivedPages }) => {
            const isCollapsed = !!collapsedProjects[project.id];
            const showArchived = !!expandedArchived[project.id];
            return (
              <div className="project-block" key={project.id}>
                <div
                  className="project-row"
                  role="button"
                  tabIndex={0}
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleProject(project.id)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleProject(project.id);
                    }
                  }}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <FolderGit2 size={14} style={{ color: "var(--muted)", flexShrink: 0 }} />
                  <span className="project-name" title={project.repoPath || project.slug}>
                    {project.name}
                  </span>
                  {(project.openCommentCount ?? 0) > 0 && (
                    <span className="count-pill">{project.openCommentCount}</span>
                  )}
                  <div className="row-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      className="mini-icon-btn"
                      title="New page in project"
                      aria-label={`New page in ${project.name}`}
                      onClick={() => onCreatePage(project)}
                    >
                      <Plus size={13} />
                    </button>
                    <button
                      className="mini-icon-btn"
                      title="Delete project"
                      aria-label={`Delete project ${project.name}`}
                      onClick={() => onDeleteProject(project)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                {!isCollapsed && (
                  <div className="page-list">
                    {pages.length === 0 ? (
                      <div className="page-list-empty">No pages yet</div>
                    ) : (
                      pages.map((page) => {
                        const isActive = page.id === activePageId;
                        return (
                          <div
                            key={page.id}
                            className={`page-row ${isActive ? "active" : ""}`}
                            role="button"
                            tabIndex={0}
                            aria-current={isActive ? "page" : undefined}
                            onClick={() => onSelectPage(project, page)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelectPage(project, page);
                              }
                            }}
                          >
                            <FileImage size={13} style={{ opacity: 0.65, flexShrink: 0 }} />
                            <span className="page-title" title={page.title}>
                              {page.title}
                            </span>
                            {(page.openCommentCount ?? 0) > 0 && (
                              <span className="count-pill">{page.openCommentCount}</span>
                            )}
                            <div className="row-actions" onClick={(e) => e.stopPropagation()}>
                              <button
                                className="mini-icon-btn"
                                title="Archive page"
                                aria-label={`Archive page ${page.title}`}
                                onClick={() => onDeletePage(page)}
                              >
                                <Archive size={12} />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                    {archivedPages.length > 0 && (
                      <div className="archived-pages-block">
                        <button
                          type="button"
                          className="archived-pages-toggle"
                          aria-expanded={showArchived}
                          onClick={() =>
                            setExpandedArchived((prev) => ({
                              ...prev,
                              [project.id]: !prev[project.id],
                            }))
                          }
                        >
                          {showArchived ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          <span>Archived ({archivedPages.length})</span>
                        </button>
                        {showArchived &&
                          archivedPages.map((pg) => (
                            <div key={pg.id} className="page-row archived-page-row">
                              <Archive size={12} style={{ opacity: 0.5, flexShrink: 0 }} />
                              <span className="page-title" title={`${pg.title} (archived)`}>
                                {pg.title}
                              </span>
                              <div className="row-actions" onClick={(e) => e.stopPropagation()}>
                                <button
                                  className="mini-icon-btn"
                                  title="Restore page"
                                  aria-label={`Restore page ${pg.title}`}
                                  onClick={() => onRestorePage(pg)}
                                >
                                  <ArchiveRestore size={12} />
                                </button>
                                <button
                                  className="mini-icon-btn danger"
                                  title="Delete permanently"
                                  aria-label={`Permanently delete page ${pg.title}`}
                                  onClick={() => onPermanentlyDeletePage(pg)}
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
