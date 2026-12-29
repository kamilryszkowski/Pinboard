import type {
  ActorType,
  CanvasItem,
  CommentStatus,
  CommentThread,
  HistoryEvent,
  LinkedCommentSummary,
  Page,
  PageDetail,
  Project,
  RevisionRound,
  Section,
  WorkspaceTree,
} from "../shared/types.js";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (init?.headers) {
    Object.assign(headers, init.headers);
  }
  const res = await fetch(url, {
    ...init,
    headers,
  });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

const getHumanActor = () => {
  try {
    return localStorage.getItem("pinboard_user") || "You";
  } catch {
    return "You";
  }
};

const humanActorHeaders = () => ({
  "X-Pinboard-Actor": getHumanActor(),
  "X-Pinboard-Actor-Type": "human",
});

export const api = {
  getWorkspace: () => req<WorkspaceTree>("/api/workspace"),

  resolveDeepLink: (project: string, page?: string) => {
    const q = new URLSearchParams({ project });
    if (page) q.set("page", page);
    return req<PageDetail | { project: Project; page: null }>(`/api/resolve?${q.toString()}`);
  },

  getPageDetail: (pageId: string) => req<PageDetail>(`/api/pages/${encodeURIComponent(pageId)}`),

  createProject: (input: { name: string; repoPath?: string; description?: string }) =>
    req<{ project: Project }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({ ...input, actor: getHumanActor(), actorType: "human" }),
    }),

  deleteProject: (idOrSlug: string) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(idOrSlug)}`, {
      method: "DELETE",
      headers: humanActorHeaders(),
    }),

  createPage: (
    projectId: string,
    input: { title: string; parentId?: string | null; description?: string }
  ) =>
    req<{ page: Page; project: Project }>(`/api/projects/${encodeURIComponent(projectId)}/pages`, {
      method: "POST",
      body: JSON.stringify({ ...input, actor: getHumanActor(), actorType: "human" }),
    }),

  deletePage: (pageId: string, permanent = false) =>
    req<{ ok: boolean; archived?: boolean; permanent?: boolean }>(
      `/api/pages/${encodeURIComponent(pageId)}${permanent ? "?permanent=1" : ""}`,
      {
        method: "DELETE",
        headers: humanActorHeaders(),
      }
    ),

  archivePage: (pageId: string) =>
    req<{ ok: boolean; archived: boolean; page: Page }>(
      `/api/pages/${encodeURIComponent(pageId)}/archive`,
      {
        method: "POST",
        body: JSON.stringify({ actor: getHumanActor(), actorType: "human" }),
      }
    ),

  restorePage: (pageId: string) =>
    req<{ ok: boolean; page: Page; renamedSlug?: string }>(
      `/api/pages/${encodeURIComponent(pageId)}/restore`,
      {
        method: "POST",
        body: JSON.stringify({ actor: getHumanActor(), actorType: "human" }),
      }
    ),

  searchProjectComments: (projectId: string, query: string, excludeCommentId?: string) => {
    const q = new URLSearchParams({ q: query });
    if (excludeCommentId) q.set("exclude", excludeCommentId);
    return req<{ comments: LinkedCommentSummary[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/comments/search?${q.toString()}`
    );
  },

  autoLayoutPage: (pageId: string) =>
    req<PageDetail>(`/api/pages/${encodeURIComponent(pageId)}/auto-layout`, {
      method: "POST",
      body: JSON.stringify({ actor: getHumanActor(), actorType: "human" }),
    }),

  updateSection: (
    sectionId: string,
    patch: {
      title?: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      moveChildrenBy?: { dx: number; dy: number };
    }
  ) =>
    req<{ section: Section }>(`/api/sections/${encodeURIComponent(sectionId)}`, {
      method: "PATCH",
      body: JSON.stringify({ ...patch, actor: getHumanActor(), actorType: "human" }),
    }),

  uploadImage: (
    pageId: string,
    input: {
      dataBase64: string;
      filename: string;
      mimeType?: string;
      title?: string;
      caption?: string;
      sourcePath?: string;
      badge?: string;
      sectionTitle?: string;
      replaceItemId?: string;
      revisionLabel?: string;
      x?: number;
      y?: number;
    }
  ) =>
    req<{ item: CanvasItem; created: boolean }>(`/api/pages/${encodeURIComponent(pageId)}/items/upload`, {
      method: "POST",
      body: JSON.stringify({ ...input, actor: getHumanActor(), actorType: "human" }),
    }),

  createNote: (
    pageId: string,
    input: { title: string; body: string; color?: string; x?: number; y?: number }
  ) =>
    req<{ item: CanvasItem }>(`/api/pages/${encodeURIComponent(pageId)}/items/note`, {
      method: "POST",
      body: JSON.stringify({ ...input, actor: getHumanActor(), actorType: "human" }),
    }),

  updateItem: (
    itemId: string,
    patch: {
      title?: string;
      caption?: string | null;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      currentRevisionId?: string | null;
      noteBody?: string | null;
      noteColor?: string | null;
    }
  ) =>
    req<{ item: CanvasItem }>(`/api/items/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      body: JSON.stringify({ ...patch, actor: getHumanActor(), actorType: "human" }),
    }),

  deleteItem: (itemId: string) =>
    req<{ ok: boolean }>(`/api/items/${encodeURIComponent(itemId)}`, {
      method: "DELETE",
      headers: humanActorHeaders(),
    }),

  createComment: (
    pageId: string,
    input: {
      itemId?: string | null;
      revisionId?: string | null;
      x: number;
      y: number;
      width?: number | null;
      height?: number | null;
      body: string;
      appliesEverywhere?: boolean;
      raisedBeforeCommentId?: string | null;
      attachments?: Array<{ filename: string; dataBase64: string }>;
      author?: string;
      authorType?: ActorType;
    }
  ) =>
    req<{ comment: CommentThread }>(`/api/pages/${encodeURIComponent(pageId)}/comments`, {
      method: "POST",
      body: JSON.stringify({ author: getHumanActor(), authorType: "human", ...input }),
    }),

  updateComment: (
    commentId: string,
    patch: {
      body?: string;
      x?: number;
      y?: number;
      width?: number | null;
      height?: number | null;
      status?: CommentStatus;
      appliesEverywhere?: boolean;
      raisedBeforeCommentId?: string | null;
    }
  ) =>
    req<{ comment: CommentThread }>(`/api/comments/${encodeURIComponent(commentId)}`, {
      method: "PATCH",
      body: JSON.stringify({ ...patch, actor: getHumanActor(), actorType: "human" }),
    }),

  acceptComment: (commentId: string) =>
    req<{ comment: CommentThread }>(`/api/comments/${encodeURIComponent(commentId)}/accept`, {
      method: "POST",
      body: JSON.stringify({ actor: getHumanActor(), actorType: "human" }),
    }),

  acceptAllComments: (pageId: string) =>
    req<{ acceptedCount: number }>(
      `/api/pages/${encodeURIComponent(pageId)}/comments/accept-all`,
      {
        method: "POST",
        body: JSON.stringify({ actor: getHumanActor(), actorType: "human" }),
      }
    ),

  deleteComment: (commentId: string) =>
    req<{ ok: boolean }>(`/api/comments/${encodeURIComponent(commentId)}`, {
      method: "DELETE",
      headers: humanActorHeaders(),
    }),

  addReply: (
    commentId: string,
    body: string,
    attachments?: Array<{ filename: string; dataBase64: string }>
  ) =>
    req<{ comment: CommentThread }>(`/api/comments/${encodeURIComponent(commentId)}/replies`, {
      method: "POST",
      body: JSON.stringify({ body, attachments, author: getHumanActor(), authorType: "human" }),
    }),

  updateReply: (replyId: string, body: string) =>
    req<{ comment: CommentThread }>(`/api/replies/${encodeURIComponent(replyId)}`, {
      method: "PATCH",
      body: JSON.stringify({ body, actor: getHumanActor(), actorType: "human" }),
    }),

  deleteReply: (replyId: string) =>
    req<{ comment: CommentThread }>(`/api/replies/${encodeURIComponent(replyId)}`, {
      method: "DELETE",
      headers: humanActorHeaders(),
    }),

  submitRound: (pageId: string, commentIds?: string[]) =>
    req<{ round: RevisionRound }>(`/api/pages/${encodeURIComponent(pageId)}/rounds`, {
      method: "POST",
      body: JSON.stringify({
        ...(commentIds ? { commentIds } : {}),
        actor: getHumanActor(),
        actorType: "human",
      }),
    }),

  cancelRound: (roundId: string) =>
    req<{ round: RevisionRound }>(`/api/rounds/${encodeURIComponent(roundId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ actor: getHumanActor(), actorType: "human" }),
    }),

  getHistory: (opts: { pageId?: string; projectId?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (opts.pageId) q.set("pageId", opts.pageId);
    if (opts.projectId) q.set("projectId", opts.projectId);
    if (opts.limit) q.set("limit", String(opts.limit));
    return req<{ events: HistoryEvent[] }>(`/api/history?${q.toString()}`);
  },
};
