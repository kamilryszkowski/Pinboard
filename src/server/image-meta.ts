import path from "node:path";

export interface ImageDimensions {
  width: number;
  height: number;
  mimeType: string;
  ext: string;
}

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
};

export function inferMimeAndExt(filename?: string, contentType?: string): { mimeType: string; ext: string } {
  const cleanType = contentType ? contentType.split(";")[0].trim().toLowerCase() : "";
  if (cleanType && MIME_TO_EXT[cleanType]) {
    return { mimeType: cleanType, ext: MIME_TO_EXT[cleanType] };
  }
  const ext = filename ? path.extname(filename).toLowerCase() : "";
  if (ext && EXT_TO_MIME[ext]) {
    return { mimeType: EXT_TO_MIME[ext], ext: ext === ".jpeg" ? ".jpg" : ext };
  }
  return { mimeType: "image/png", ext: ".png" };
}

/**
 * Pure-JS image dimension parser for PNG, GIF, JPEG, WebP, and SVG.
 * Falls back cleanly to 1200x800 if an unrecognized format is uploaded.
 */
export function parseImageMetadata(buffer: Buffer, filename?: string, contentType?: string): ImageDimensions {
  const fallback = inferMimeAndExt(filename, contentType);

  // PNG: 8-byte signature + IHDR chunk (width at offset 16, height at offset 20)
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      mimeType: "image/png",
      ext: ".png",
    };
  }

  // GIF: "GIF87a" or "GIF89a", little-endian width/height at offsets 6 and 8
  if (
    buffer.length >= 10 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46
  ) {
    return {
      width: buffer.readUInt16LE(6),
      height: buffer.readUInt16LE(8),
      mimeType: "image/gif",
      ext: ".gif",
    };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 30 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buffer.length >= 30) {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      return { width, height, mimeType: "image/webp", ext: ".webp" };
    }
    if (chunk === "VP8 " && buffer.length >= 30) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      return { width, height, mimeType: "image/webp", ext: ".webp" };
    }
    if (chunk === "VP8L" && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height, mimeType: "image/webp", ext: ".webp" };
    }
  }

  // JPEG: scan SOF markers
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buffer[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buffer.length) break;
      const segLen = buffer.readUInt16BE(offset);
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buffer.length) {
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        return { width, height, mimeType: "image/jpeg", ext: ".jpg" };
      }
      if (segLen < 2) break;
      offset += segLen;
    }
    return { width: 1200, height: 800, mimeType: "image/jpeg", ext: ".jpg" };
  }

  // SVG: check text header for <svg
  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString("utf8");
  if (head.includes("<svg")) {
    let width = 800;
    let height = 600;
    const vbMatch = head.match(/viewBox\s*=\s*["']\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
    if (vbMatch) {
      width = Math.round(Number(vbMatch[1])) || width;
      height = Math.round(Number(vbMatch[2])) || height;
    } else {
      const wMatch = head.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i);
      const hMatch = head.match(/\bheight\s*=\s*["']\s*([\d.]+)/i);
      if (wMatch) width = Math.round(Number(wMatch[1])) || width;
      if (hMatch) height = Math.round(Number(hMatch[1])) || height;
    }
    return { width, height, mimeType: "image/svg+xml", ext: ".svg" };
  }

  return {
    width: 1200,
    height: 800,
    mimeType: fallback.mimeType,
    ext: fallback.ext,
  };
}
