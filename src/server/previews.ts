import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { PREVIEW_HEIGHT_RATIO, PREVIEW_WIDTHS } from "../shared/previews.js";

const encode = promisify(execFile);
const pending = new Map<string, Promise<string | null>>();
const queue: Array<() => void> = [];
let active = 0;
let unavailable = false;

async function generate(source: string, dest: string, width: number, size: number, mime: string) {
  if (active >= 2) await new Promise<void>((resolve) => queue.push(resolve));
  else active++;
  const tmp = `${dest}.${crypto.randomUUID()}.tmp`;
  try {
    if (unavailable) return null;
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    // Force a still-image decoder. Never let an uploaded file select a playlist demuxer.
    await encode("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror", "-max_pixels", "64000000", "-threads", "1", "-filter_threads", "1",
      "-f", mime === "image/png" ? "png_pipe" : "jpeg_pipe", "-i", source,
      "-frames:v", "1", "-vf",
      `scale=${width}:${width * PREVIEW_HEIGHT_RATIO}:force_original_aspect_ratio=decrease:flags=area`,
      "-c:v", "libwebp", "-quality", "78", "-compression_level", "2",
      "-threads", "1", "-f", "webp", tmp,
    ], { timeout: 15000, killSignal: "SIGKILL" });
    const output = await fs.stat(tmp);
    if (!output.size || output.size >= size) return null;
    await fs.rename(tmp, dest);
    return dest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") unavailable = true;
    return null;
  } finally {
    const next = queue.shift();
    if (next) next();
    else active--;
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function getPreview(home: string, source: string, mime: string, size: number, width: number) {
  if (!PREVIEW_WIDTHS.includes(width) || (mime !== "image/png" && mime !== "image/jpeg")) return null;
  const dest = path.join(home, "previews", `${path.basename(source)}.${width}.webp`);
  if (await fs.stat(dest).then((s) => s.isFile(), () => false)) return dest;
  if (unavailable || queue.length >= 256) return null;
  let job = pending.get(dest);
  if (!job) {
    job = generate(source, dest, width, size, mime).finally(() => pending.delete(dest));
    pending.set(dest, job);
  }
  return job;
}
