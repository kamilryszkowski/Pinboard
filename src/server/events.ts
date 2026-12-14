import type { ServerResponse } from "node:http";
import type { ServerEvent } from "../shared/types.js";

export class EventHub {
  private clients = new Set<ServerResponse>();

  subscribe(res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    this.clients.add(res);

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeat);
        this.clients.delete(res);
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(heartbeat);
        this.clients.delete(res);
      }
    }, 25000);

    res.on("close", () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
    });
  }

  broadcast(event: Omit<ServerEvent, "timestamp">): void {
    const payload: ServerEvent = {
      ...event,
      timestamp: new Date().toISOString(),
    };
    const msg = `event: update\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      if (client.writableEnded || client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.write(msg);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  closeAll(): void {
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
