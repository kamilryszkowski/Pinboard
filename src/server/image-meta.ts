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
  return { mimeType: "application/octet-stream", ext: "" };
}

function parseSvgLengthPx(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) return null;
  const m = trimmed.match(/^([\d.]+)(px)?$/i);
  if (!m) return null;
  const val = Math.round(Number(m[1]));
  return Number.isFinite(val) && val > 0 ? val : null;
}

/**
 * Recursively scans ISOBMFF boxes to extract AVIF `ispe` (Image Spatial Extents) width & height.
 */
function findIspeDimensions(buffer: Buffer, start: number, end: number): { width: number; height: number } | null {
  let offset = start;
  while (offset + 8 <= end) {
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) break;
      const big = buffer.readBigUInt64BE(offset + 8);
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) break;
    const bodyStart = offset + headerSize;
    const boxEnd = offset + size;

    if (type === "ispe" && boxEnd - bodyStart >= 12) {
      // FullBox: 1 byte version + 3 bytes flags + 4 bytes width + 4 bytes height
      const width = buffer.readUInt32BE(bodyStart + 4);
      const height = buffer.readUInt32BE(bodyStart + 8);
      if (width > 0 && height > 0) return { width, height };
    }

    // Container boxes that wrap `ispe`
    if (type === "meta" && boxEnd - bodyStart > 4) {
      // `meta` is a FullBox (4-byte version+flags before child boxes)
      const found = findIspeDimensions(buffer, bodyStart + 4, boxEnd);
      if (found) return found;
    } else if (type === "iprp" || type === "ipco") {
      const found = findIspeDimensions(buffer, bodyStart, boxEnd);
      if (found) return found;
    }

    offset = boxEnd;
  }
  return null;
}

function isAvifBuffer(buffer: Buffer): boolean {
  if (buffer.length < 16) return false;
  if (buffer.toString("ascii", 4, 8) !== "ftyp") return false;
  const boxSize = Math.min(buffer.length, buffer.readUInt32BE(0));
  if (boxSize < 12) return false;
  const brands = buffer.toString("ascii", 8, boxSize);
  return brands.includes("avif") || brands.includes("avis");
}

/**
 * Pure-JS strict image validator & dimension parser for PNG, JPEG, GIF, WebP, AVIF, and SVG.
 * Rejects plain text or unrecognized binary formats instead of falling back silently.
 */
export function parseImageMetadata(buffer: Buffer, filename?: string): ImageDimensions {
  if (!buffer || buffer.length < 4) {
    throw new Error(`Invalid or empty image file${filename ? `: ${filename}` : ""}`);
  }

  // PNG: 8-byte signature + IHDR chunk (width at offset 16, height at offset 20)
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height, mimeType: "image/png", ext: ".png" };
    }
  }

  // GIF: "GIF87a" or "GIF89a"
  if (
    buffer.length >= 10 &&
    (buffer.toString("ascii", 0, 6) === "GIF87a" || buffer.toString("ascii", 0, 6) === "GIF89a")
  ) {
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    if (width > 0 && height > 0) {
      return { width, height, mimeType: "image/gif", ext: ".gif" };
    }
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

  // AVIF: ISOBMFF ftyp(avif/avis) + ispe spatial extents box
  if (isAvifBuffer(buffer)) {
    const dims = findIspeDimensions(buffer, 0, buffer.length);
    if (dims) {
      return { width: dims.width, height: dims.height, mimeType: "image/avif", ext: ".avif" };
    }
    throw new Error(`Could not determine AVIF dimensions${filename ? ` for ${filename}` : ""}`);
  }

  // JPEG: SOI + scan SOF markers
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
        if (width > 0 && height > 0) {
          return { width, height, mimeType: "image/jpeg", ext: ".jpg" };
        }
      }
      if (segLen < 2) break;
      offset += segLen;
    }
    throw new Error(`Invalid or truncated JPEG file${filename ? `: ${filename}` : ""}`);
  }

  // SVG: must contain an opening <svg ...> root element (ignoring leading XML declaration / comments)
  const head = buffer.subarray(0, Math.min(buffer.length, 8192)).toString("utf8").trimStart();
  const svgOpenMatch = head.match(/^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)*<svg\b([^>]*)>/i);
  if (svgOpenMatch) {
    const attrs = svgOpenMatch[1] || "";
    const wMatch = attrs.match(/\bwidth\s*=\s*["']([^"']+)["']/i);
    const hMatch = attrs.match(/\bheight\s*=\s*["']([^"']+)["']/i);
    const vbMatch = attrs.match(/\bviewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i);

    // Match browser intrinsic SVG sizing: explicit numeric width/height take precedence over viewBox
    const explicitW = parseSvgLengthPx(wMatch?.[1]);
    const explicitH = parseSvgLengthPx(hMatch?.[1]);
    const vbW = vbMatch ? Math.round(Number(vbMatch[1])) : null;
    const vbH = vbMatch ? Math.round(Number(vbMatch[2])) : null;

    let width = explicitW ?? (explicitH && vbW && vbH ? Math.round((explicitH * vbW) / vbH) : vbW) ?? 800;
    let height = explicitH ?? (explicitW && vbW && vbH ? Math.round((explicitW * vbH) / vbW) : vbH) ?? 600;
    width = Math.max(1, width);
    height = Math.max(1, height);

    return { width, height, mimeType: "image/svg+xml", ext: ".svg" };
  }

  throw new Error(
    `Unsupported or invalid image file${filename ? ` "${filename}"` : ""}. Supported formats: PNG, JPEG, GIF, WebP, AVIF, SVG.`
  );
}
