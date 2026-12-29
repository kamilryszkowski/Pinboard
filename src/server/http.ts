import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { ActorType } from "../shared/types.js";
import { isVideoMimeType, parseByteRange } from "../shared/utils.js";
import type { PinboardDB } from "./db.js";
import { parseImageMetadata } from "./image-meta.js";

export const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const MAX_BODY_BYTES = 80 * 1024 * 1024; // 80 MB for large high-res GIFs/screenshots

export class HttpError extends Error {
  status: number;
  details?: Record<string, unknown>;
  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, "Payload too large (max 80MB)");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const buf = await readBodyBuffer(req);
  if (buf.length === 0) return {} as T;
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

export function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "Malformed URL encoding");
  }
}

export function isWithinDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export { parseByteRange };

export function streamFile(
  res: ServerResponse,
  filePath: string,
  headers: Record<string, string | number>
): void {
  const stream = fs.createReadStream(filePath);
  res.on("close", () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on("error", () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Failed to read file" });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
  res.writeHead(200, headers);
  stream.pipe(res);
}

export function streamMediaFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  totalSize: number,
  baseHeaders: Record<string, string | number>
): void {
  const isHead = (req.method || "GET").toUpperCase() === "HEAD";
  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range.trim() : "";

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, totalSize);
    if (parsed.kind === "unsatisfiable") {
      res.writeHead(416, {
        ...baseHeaders,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${totalSize}`,
        "Content-Length": 0,
      });
      res.end();
      return;
    }

    const { start, end } = parsed;
    const chunkSize = end - start + 1;
    const rangeHeaders: Record<string, string | number> = {
      ...baseHeaders,
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${totalSize}`,
      "Content-Length": chunkSize,
    };

    if (isHead) {
      res.writeHead(206, rangeHeaders);
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath, { start, end });
    res.on("close", () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Failed to read file" });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    res.writeHead(206, rangeHeaders);
    stream.pipe(res);
    return;
  }

  const fullHeaders: Record<string, string | number> = {
    ...baseHeaders,
    "Accept-Ranges": "bytes",
    "Content-Length": totalSize,
  };
  if (isHead) {
    res.writeHead(200, fullHeaders);
    res.end();
    return;
  }
  streamFile(res, filePath, fullHeaders);
}

export function assertFiniteOptional(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new HttpError(400, `Field "${field}" must be a finite number`);
  }
}

export function extractActorFromHeaders(req: IncomingMessage): {
  actor?: string;
  actorType?: ActorType;
} {
  const rawActor = req.headers["x-pinboard-actor"];
  const rawType = req.headers["x-pinboard-actor-type"];
  const actor = typeof rawActor === "string" && rawActor.trim() ? rawActor.trim() : undefined;
  const actorType = rawType === "human" || rawType === "ai" ? rawType : undefined;
  return { actor, actorType };
}

/**
 * Resolves the actor for an API write.
 * Note: This is actor attribution, NOT cryptographic authentication.
 * Unidentified writes (no explicit actorType) are recorded as a non-human
 * "Unidentified API client" so they are subject to the AI resolve/completion gates.
 */
export function resolveRequestActor(
  req: IncomingMessage,
  body?: { actor?: string; author?: string; actorType?: ActorType; authorType?: ActorType } | null
): { actor: string; actorType: ActorType } {
  const fromHeaders = extractActorFromHeaders(req);
  const rawType = body?.actorType ?? body?.authorType ?? fromHeaders.actorType;
  const rawActor =
    (typeof body?.actor === "string" && body.actor.trim()) ||
    (typeof body?.author === "string" && body.author.trim()) ||
    fromHeaders.actor;

  if (rawType === "human") {
    return { actor: rawActor || "You", actorType: "human" };
  }
  if (rawType === "ai") {
    return { actor: rawActor || "AI", actorType: "ai" };
  }
  return { actor: rawActor || "Unidentified API client", actorType: "ai" };
}

export function parseAndSaveAttachments(
  db: PinboardDB,
  rawAttachments: Array<{ dataBase64?: string; filename?: string }>
): Array<{
  assetFilename: string;
  originalName: string;
  mimeType: string;
  byteSize: number;
  naturalWidth: number;
  naturalHeight: number;
}> {
  if (rawAttachments.length === 0) return [];
  if (rawAttachments.length > 12) {
    throw new HttpError(400, "Maximum 12 image attachments per comment or reply");
  }

  // Validate all attachments up front before writing any files
  const validated: Array<{
    buffer: Buffer;
    originalName: string;
    meta: ReturnType<typeof parseImageMetadata>;
  }> = [];

  for (let i = 0; i < rawAttachments.length; i++) {
    const entry = rawAttachments[i];
    if (!entry || typeof entry.dataBase64 !== "string" || !entry.dataBase64.trim()) {
      throw new HttpError(400, `Attachment #${i + 1} is missing image data`);
    }
    const cleaned = entry.dataBase64.replace(/^data:[^;]+;base64,/, "");
    const buffer = Buffer.from(cleaned, "base64");
    if (buffer.length === 0) {
      throw new HttpError(400, `Attachment #${i + 1} is empty`);
    }
    let meta: ReturnType<typeof parseImageMetadata>;
    try {
      meta = parseImageMetadata(buffer, entry.filename);
    } catch (err) {
      throw new HttpError(
        400,
        err instanceof Error ? err.message : `Attachment #${i + 1} is not a supported image`
      );
    }
    if (isVideoMimeType(meta.mimeType)) {
      throw new HttpError(
        400,
        `Attachment #${i + 1} is a video; comment attachments only support images (PNG, JPEG, GIF, WebP, AVIF, SVG)`
      );
    }
    const originalName = entry.filename?.trim()
      ? path.basename(entry.filename.trim())
      : `attachment-${i + 1}${meta.ext}`;
    validated.push({ buffer, originalName, meta });
  }

  return validated.map(({ buffer, originalName, meta }) => {
    const { filename: assetFilename } = db.saveAssetFile(buffer, meta.ext);
    return {
      assetFilename,
      originalName,
      mimeType: meta.mimeType,
      byteSize: buffer.length,
      naturalWidth: meta.width,
      naturalHeight: meta.height,
    };
  });
}
