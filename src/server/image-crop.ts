import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { CropBounds } from "../shared/types.js";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Computes the natural-pixel crop rectangle around either an area highlight box
 * (with surrounding layout context padding) or a point pin (centered 480x480 window).
 */
export function computePinCropBounds(
  naturalWidth: number,
  naturalHeight: number,
  pin: { x: number; y: number; width?: number | null; height?: number | null }
): CropBounds | null {
  if (!Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight) || naturalWidth < 1 || naturalHeight < 1) {
    return null;
  }
  const W = Math.round(naturalWidth);
  const H = Math.round(naturalHeight);

  if (
    typeof pin.width === "number" &&
    typeof pin.height === "number" &&
    Number.isFinite(pin.width) &&
    Number.isFinite(pin.height) &&
    pin.width > 0 &&
    pin.height > 0
  ) {
    const bx = Math.round((pin.x / 100) * W);
    const by = Math.round((pin.y / 100) * H);
    const bw = Math.max(1, Math.round((pin.width / 100) * W));
    const bh = Math.max(1, Math.round((pin.height / 100) * H));
    const pad = Math.min(120, Math.max(48, Math.round(Math.min(bw, bh) * 0.25)));

    const left = Math.max(0, Math.min(W - 1, bx - pad));
    const top = Math.max(0, Math.min(H - 1, by - pad));
    const right = Math.max(left + 1, Math.min(W, bx + bw + pad));
    const bottom = Math.max(top + 1, Math.min(H, by + bh + pad));
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  // Point pin: crop a crisp ~480x480 window centered on the pin (clamped to image edges)
  const cx = Math.round((pin.x / 100) * W);
  const cy = Math.round((pin.y / 100) * H);
  const cropW = Math.min(W, 480);
  const cropH = Math.min(H, 480);
  const left = Math.max(0, Math.min(W - cropW, cx - Math.floor(cropW / 2)));
  const top = Math.max(0, Math.min(H - cropH, cy - Math.floor(cropH / 2)));
  return { x: left, y: top, width: Math.max(1, cropW), height: Math.max(1, cropH) };
}

/**
 * Pure-JS zero-dependency PNG cropper supporting standard non-interlaced 8-bit and 16-bit PNGs
 * (grayscale, RGB, palette/indexed, grayscale+alpha, RGBA) and all 5 PNG scanline filters.
 */
export function cropPngBuffer(pngBuffer: Buffer, bounds: CropBounds): Buffer | null {
  if (pngBuffer.length < 33 || !pngBuffer.subarray(0, 8).equals(PNG_SIG)) {
    return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filterMethod = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];
  let plteChunk: Buffer | null = null;
  let trnsChunk: Buffer | null = null;

  let offset = 8;
  while (offset + 12 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuffer.length) break;
    const data = pngBuffer.subarray(dataStart, dataEnd);

    if (type === "IHDR" && length >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      compression = data[10];
      filterMethod = data[11];
      interlace = data[12];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "PLTE") {
      plteChunk = Buffer.from(data);
    } else if (type === "tRNS") {
      trnsChunk = Buffer.from(data);
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (
    width < 1 ||
    height < 1 ||
    compression !== 0 ||
    filterMethod !== 0 ||
    interlace !== 0 ||
    idatChunks.length === 0
  ) {
    return null;
  }

  let channels = 0;
  if (colorType === 0) channels = 1;
  else if (colorType === 2) channels = 3;
  else if (colorType === 3) channels = 1;
  else if (colorType === 4) channels = 2;
  else if (colorType === 6) channels = 4;
  else return null;

  if (bitDepth !== 8 && (bitDepth !== 16 || colorType === 3)) {
    return null;
  }

  const bpp = channels * (bitDepth / 8);
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const expectedRowBytes = stride + 1;
  if (raw.length < height * expectedRowBytes) {
    return null;
  }

  const cx = Math.max(0, Math.min(width - 1, Math.round(bounds.x)));
  const cy = Math.max(0, Math.min(height - 1, Math.round(bounds.y)));
  const cw = Math.max(1, Math.min(width - cx, Math.round(bounds.width)));
  const ch = Math.max(1, Math.min(height - cy, Math.round(bounds.height)));

  const outStride = cw * bpp;
  const outRaw = Buffer.alloc((outStride + 1) * ch);
  let prevRow = Buffer.alloc(stride);
  let currRow = Buffer.alloc(stride);

  const maxNeededRow = cy + ch;
  for (let row = 0; row < maxNeededRow; row++) {
    const rowOffset = row * expectedRowBytes;
    const filter = raw[rowOffset];
    for (let i = 0; i < stride; i++) {
      const xByte = raw[rowOffset + 1 + i];
      const a = i >= bpp ? currRow[i - bpp] : 0;
      const b = row > 0 ? prevRow[i] : 0;
      const c = row > 0 && i >= bpp ? prevRow[i - bpp] : 0;

      let recon: number;
      if (filter === 0) recon = xByte;
      else if (filter === 1) recon = (xByte + a) & 0xff;
      else if (filter === 2) recon = (xByte + b) & 0xff;
      else if (filter === 3) recon = (xByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (xByte + paethPredictor(a, b, c)) & 0xff;
      else return null;

      currRow[i] = recon;
    }

    if (row >= cy) {
      const outRowOffset = (row - cy) * (outStride + 1);
      outRaw[outRowOffset] = 0; // None filter
      currRow.copy(outRaw, outRowOffset + 1, cx * bpp, (cx + cw) * bpp);
    }

    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(cw, 0);
  ihdr.writeUInt32BE(ch, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(outRaw, { level: 6 });
  const chunks: Buffer[] = [PNG_SIG, makePngChunk("IHDR", ihdr)];
  if (colorType === 3 && plteChunk) {
    chunks.push(makePngChunk("PLTE", plteChunk));
    if (trnsChunk) chunks.push(makePngChunk("tRNS", trnsChunk));
  }
  chunks.push(makePngChunk("IDAT", compressed), makePngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

/**
 * Generates (or returns cached) cropped PNG around a comment pin or area selection box.
 * Uses the zero-dependency pure-JS PNG cropper first, with a best-effort macOS `sips`
 * fallback for JPEG/WebP/GIF/AVIF. Never throws on unsupported formats (e.g. SVG).
 */
export function ensureCommentCropFile(opts: {
  assetsDir: string;
  cropsDir: string;
  assetFilename: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
  x: number;
  y: number;
  width?: number | null;
  height?: number | null;
}): { cropFilePath: string; cropBounds: CropBounds } | null {
  if (opts.mimeType === "image/svg+xml" || opts.mimeType.toLowerCase().startsWith("video/")) {
    return null;
  }
  const bounds = computePinCropBounds(opts.naturalWidth, opts.naturalHeight, {
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
  });
  if (!bounds) return null;

  const sourcePath = path.join(opts.assetsDir, path.basename(opts.assetFilename));
  if (!fs.existsSync(sourcePath)) return null;

  const key = crypto
    .createHash("sha256")
    .update(`${opts.assetFilename}:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`)
    .digest("hex")
    .slice(0, 16);
  const cropFilePath = path.join(opts.cropsDir, `crop-${key}.png`);
  if (fs.existsSync(cropFilePath)) {
    return { cropFilePath, cropBounds: bounds };
  }

  try {
    fs.mkdirSync(opts.cropsDir, { recursive: true, mode: 0o700 });

    if (opts.mimeType === "image/png") {
      const buf = fs.readFileSync(sourcePath);
      const cropped = cropPngBuffer(buf, bounds);
      if (!cropped) return null;
      fs.writeFileSync(cropFilePath, cropped, { mode: 0o600 });
      return { cropFilePath, cropBounds: bounds };
    }

    // Best-effort macOS native fallback for JPEG/WebP/GIF/AVIF (zero npm deps)
    if (process.platform === "darwin" && fs.existsSync("/usr/bin/sips")) {
      execFileSync(
        "/usr/bin/sips",
        [
          "-c",
          String(bounds.height),
          String(bounds.width),
          "--cropOffset",
          String(bounds.y),
          String(bounds.x),
          "-s",
          "format",
          "png",
          sourcePath,
          "--out",
          cropFilePath,
        ],
        { stdio: "ignore", timeout: 5000 }
      );
      if (fs.existsSync(cropFilePath)) {
        try {
          fs.chmodSync(cropFilePath, 0o600);
        } catch {
          // ignore
        }
        return { cropFilePath, cropBounds: bounds };
      }
    }
  } catch {
    // Non-fatal: cropping is a helpful visual aid, never block comment operations
    return null;
  }

  return null;
}
