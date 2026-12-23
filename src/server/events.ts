import crypto from "node:crypto";
import type { ServerResponse } from "node:http";
import type { PageWatcherInfo, ServerEvent } from "../shared/types.js";

function sanitizeWatcherActor(raw?: string | null): string {
  if (!raw) return "Agent";
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 32 || code === 127 ? " " : ch;
  }
  const normalized = cleaned.replace(/\s+/g, " ").trim().slice(0, 80);
  return normalized || "Agent";
}

export class EventHub {
  private clients = new Set<ServerResponse>();
  private watchersByPage = new Map<string, Map<string, PageWatcherInfo>>();
  private watcherByClient = new Map<ServerResponse, PageWatcherInfo>();

  subscribe(
    res: ServerResponse,
    opts?: { watchPageId?: string | null; watcherActor?: string | null }
  ): void {
    // Disable idle socket timeouts for long-lived SSE & CLI watcher streams
    res.setTimeout?.(0);
    res.socket?.setTimeout?.(0);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let watcher: PageWatcherInfo | null = null;
    if (opts?.watchPageId) {
      watcher = {
        id: `wtc_${crypto.randomBytes(6).toString("hex")}`,
        pageId: opts.watchPageId,
        actor: sanitizeWatcherActor(opts.watcherActor),
        connectedAt: new Date().toISOString(),
      };
      let pageMap = this.watchersByPage.get(watcher.pageId);
      if (!pageMap) {
        pageMap = new Map();
        this.watchersByPage.set(watcher.pageId, pageMap);
      }
      pageMap.set(watcher.id, watcher);
      this.watcherByClient.set(res, watcher);
    }

    res.write(
      `event: connected\ndata: ${JSON.stringify({ ok: true, watcherId: watcher?.id ?? null })}\n\n`
    );
    this.clients.add(res);

    if (watcher) {
      this.broadcastWatchers(watcher.pageId);
    }

    const cleanup = () => {
      clearInterval(heartbeat);
      this.removeClient(res);
    };

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        cleanup();
      }
    }, 25000);

    res.on("close", cleanup);
  }

  private removeClient(res: ServerResponse): void {
    this.clients.delete(res);
    const watcher = this.watcherByClient.get(res);
    if (!watcher) return;
    this.watcherByClient.delete(res);
    const pageMap = this.watchersByPage.get(watcher.pageId);
    if (pageMap) {
      pageMap.delete(watcher.id);
      if (pageMap.size === 0) {
        this.watchersByPage.delete(watcher.pageId);
      }
    }
    this.broadcastWatchers(watcher.pageId);
  }

  getPageWatchers(pageId: string): PageWatcherInfo[] {
    const pageMap = this.watchersByPage.get(pageId);
    if (!pageMap) return [];
    return Array.from(pageMap.values());
  }

  private broadcastWatchers(pageId: string): void {
    const watchers = this.getPageWatchers(pageId);
    this.broadcast({
      type: "watchers:changed",
      pageId,
      watcherCount: watchers.length,
      watchers,
    });
  }

  broadcast(event: Omit<ServerEvent, "timestamp">): void {
    const payload: ServerEvent = {
      ...event,
      timestamp: new Date().toISOString(),
    };
    const msg = `event: update\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of Array.from(this.clients)) {
      if (client.writableEnded || client.destroyed) {
        this.removeClient(client);
        continue;
      }
      try {
        client.write(msg);
      } catch {
        this.removeClient(client);
      }
    }
  }

  closeAll(): void {
    this.watchersByPage.clear();
    this.watcherByClient.clear();
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}
