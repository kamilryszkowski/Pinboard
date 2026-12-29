import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { CropBounds } from "../shared/types.js";

function setRgbaPixel(
  rgba: Buffer,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
  const off = (iy * width + ix) * 4;
  rgba[off] = r;
  rgba[off + 1] = g;
  rgba[off + 2] = b;
  rgba[off + 3] = 255;
}

function fillRgbaRect(
  rgba: Buffer,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.ceil(x + w));
  const y1 = Math.min(height, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      setRgbaPixel(rgba, width, height, px, py, r, g, b);
    }
  }
}

function strokeRgbaRect(
  rgba: Buffer,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  r: number,
  g: number,
  b: number
): void {
  if (w <= 0 || h <= 0) return;
  fillRgbaRect(rgba, width, height, x, y, w, thickness, r, g, b);
  fillRgbaRect(rgba, width, height, x, y + h - thickness, w, thickness, r, g, b);
  fillRgbaRect(rgba, width, height, x, y, thickness, h, r, g, b);
  fillRgbaRect(rgba, width, height, x + w - thickness, y, thickness, h, r, g, b);
}

/**
 * Draws a high-contrast hollow reticle around a point pin so the exact target pixels
 * inside the inner radius remain completely unobscured.
 */
export function drawPinMarkerOnRgba(
  rgba: Buffer,
  width: number,
  height: number,
  localX: number,
  localY: number
): void {
  const cx = Math.max(0, Math.min(width - 1, Math.round(localX)));
  const cy = Math.max(0, Math.min(height - 1, Math.round(localY)));

  const minDim = Math.min(width, height);
  const innerR = minDim < 48 ? 6 : 11;
  const redOuterR = minDim < 48 ? 9 : 15;
  const haloOuterR = redOuterR + 2;

  const y0 = Math.max(0, cy - haloOuterR - 6);
  const y1 = Math.min(height - 1, cy + haloOuterR + 6);
  const x0 = Math.max(0, cx - haloOuterR - 6);
  const x1 = Math.min(width - 1, cx + haloOuterR + 6);

  for (let py = y0; py <= y1; py++) {
    const dy = py - cy;
    for (let px = x0; px <= x1; px++) {
      const dx = px - cx;
      const dist = Math.hypot(dx, dy);
      if (dist >= innerR && dist <= redOuterR) {
        setRgbaPixel(rgba, width, height, px, py, 239, 68, 68);
      } else if (
        (dist >= innerR - 1.5 && dist < innerR) ||
        (dist > redOuterR && dist <= haloOuterR)
      ) {
        setRgbaPixel(rgba, width, height, px, py, 255, 255, 255);
      }
    }
  }

  const tickStart = haloOuterR + 1;
  const tickLen = minDim < 48 ? 4 : 6;
  fillRgbaRect(rgba, width, height, cx - 1, cy - tickStart - tickLen, 3, tickLen, 255, 255, 255);
  fillRgbaRect(rgba, width, height, cx, cy - tickStart - tickLen, 1, tickLen, 239, 68, 68);
  fillRgbaRect(rgba, width, height, cx - 1, cy + tickStart, 3, tickLen, 255, 255, 255);
  fillRgbaRect(rgba, width, height, cx, cy + tickStart, 1, tickLen, 239, 68, 68);
  fillRgbaRect(rgba, width, height, cx - tickStart - tickLen, cy - 1, tickLen, 3, 255, 255, 255);
  fillRgbaRect(rgba, width, height, cx - tickStart - tickLen, cy, tickLen, 1, 239, 68, 68);
  fillRgbaRect(rgba, width, height, cx + tickStart, cy - 1, tickLen, 3, 255, 255, 255);
  fillRgbaRect(rgba, width, height, cx + tickStart, cy, tickLen, 1, 239, 68, 68);
}

/**
 * Draws a crisp high-contrast outline around an area selection box without hiding
 * any pixels inside the box.
 */
export function drawAreaBoxOnRgba(
  rgba: Buffer,
  width: number,
  height: number,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number
): void {
  const x = Math.max(2, Math.min(width - 4, Math.round(boxX)));
  const y = Math.max(2, Math.min(height - 4, Math.round(boxY)));
  const w = Math.max(2, Math.min(width - x - 2, Math.round(boxW)));
  const h = Math.max(2, Math.min(height - y - 2, Math.round(boxH)));

  strokeRgbaRect(rgba, width, height, x - 3, y - 3, w + 6, h + 6, 1, 255, 255, 255);
  strokeRgbaRect(rgba, width, height, x - 2, y - 2, w + 4, h + 4, 2, 239, 68, 68);
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const MAX_JPEG_DECODE_PIXELS = 25_000_000;
const MAX_JPEG_TOTAL_COEFFS = 32_000_000; // <= 64 MB aggregate Int16Array budget
const MAX_JPEG_SCANS = 32;
const MAX_FAILURE_CACHE_ENTRIES = 256;

const FAILED_CROP_CACHE = new Map<string, string>();
let cachedExternalDecoders: Array<{ cmd: string; kind: "sips" | "ffmpeg" | "magick" | "convert" }> | null = null;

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

// ---------- Pure-JS JPEG Decoder (ITU-T T.81: Baseline, Extended Sequential, Progressive) ----------

const ZIGZAG_TO_NATURAL = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

const IDCT_COS = (() => {
  const table = new Float64Array(64);
  const invSqrt2 = 1 / Math.SQRT2;
  for (let u = 0; u < 8; u++) {
    const scale = u === 0 ? invSqrt2 : 1;
    for (let x = 0; x < 8; x++) {
      table[u * 8 + x] = scale * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return table;
})();

interface HuffmanTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valPtr: Int32Array;
  values: Uint8Array;
}

interface JpegFrameComponent {
  id: number;
  h: number;
  v: number;
  qtId: number;
  blocksPerLine: number;
  blocksPerColumn: number;
  blocksPerLineForMcu: number;
  blocksPerColumnForMcu: number;
  coeffs: Int16Array;
  pred: number;
}

function buildHuffmanTable(counts: Uint8Array, values: Uint8Array): HuffmanTable {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17).fill(-1);
  const valPtr = new Int32Array(17);

  let code = 0;
  let k = 0;
  for (let bits = 1; bits <= 16; bits++) {
    const count = counts[bits - 1];
    if (count > 0) {
      valPtr[bits] = k;
      minCode[bits] = code;
      code += count;
      maxCode[bits] = code - 1;
      k += count;
    }
    code <<= 1;
  }

  return { minCode, maxCode, valPtr, values };
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return v | 0;
}

function idct8x8(
  zigzagCoeffs: Int16Array,
  coeffOffset: number,
  qtZigzag: Int32Array,
  outBlock: Uint8Array
): void {
  const block = new Float64Array(64);
  for (let k = 0; k < 64; k++) {
    const c = zigzagCoeffs[coeffOffset + k];
    if (c !== 0) {
      block[ZIGZAG_TO_NATURAL[k]] = c * qtZigzag[k];
    }
  }

  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) {
    const rowOff = y * 8;
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) {
        const val = block[rowOff + u];
        if (val !== 0) {
          sum += val * IDCT_COS[u * 8 + x];
        }
      }
      tmp[rowOff + x] = sum * 0.5;
    }
  }

  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) {
        sum += tmp[v * 8 + x] * IDCT_COS[v * 8 + y];
      }
      outBlock[y * 8 + x] = clampByte(Math.round(sum * 0.5 + 128));
    }
  }
}

class JpegBitReader {
  private buf: Buffer;
  offset: number;
  private bitsData = 0;
  private bitsCount = 0;
  private eof = false;

  constructor(buf: Buffer, offset: number) {
    this.buf = buf;
    this.offset = offset;
  }

  resetBits(): void {
    this.bitsData = 0;
    this.bitsCount = 0;
  }

  readBit(): number {
    if (this.bitsCount > 0) {
      this.bitsCount--;
      return (this.bitsData >>> this.bitsCount) & 1;
    }
    if (this.eof || this.offset >= this.buf.length) {
      this.eof = true;
      throw new Error("Truncated JPEG entropy stream");
    }
    const b = this.buf[this.offset++];
    if (b === 0xff) {
      if (this.offset >= this.buf.length) {
        this.eof = true;
        throw new Error("Truncated JPEG marker in entropy stream");
      }
      const next = this.buf[this.offset++];
      if (next === 0x00) {
        this.bitsData = 0xff;
        this.bitsCount = 7;
        return 1;
      }
      this.offset -= 2;
      this.eof = true;
      throw new Error("Unexpected JPEG marker in entropy stream");
    }
    this.bitsData = b;
    this.bitsCount = 7;
    return (b >>> 7) & 1;
  }

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i++) {
      val = (val << 1) | this.readBit();
    }
    return val;
  }

  receiveAndExtend(length: number): number {
    if (length === 0) return 0;
    const n = this.readBits(length);
    if (n >= 1 << (length - 1)) return n;
    return n - ((1 << length) - 1);
  }

  decodeHuffman(table: HuffmanTable): number {
    let code = 0;
    for (let bits = 1; bits <= 16; bits++) {
      code = (code << 1) | this.readBit();
      if (code <= table.maxCode[bits]) {
        const idx = table.valPtr[bits] + (code - table.minCode[bits]);
        if (idx >= 0 && idx < table.values.length) {
          return table.values[idx];
        }
        throw new Error("Invalid Huffman code index");
      }
    }
    throw new Error("Invalid Huffman code");
  }

  consumeRestartMarker(): boolean {
    this.resetBits();
    this.eof = false;
    while (this.offset + 1 < this.buf.length && this.buf[this.offset] === 0xff && this.buf[this.offset + 1] === 0xff) {
      this.offset++;
    }
    if (
      this.offset + 1 < this.buf.length &&
      this.buf[this.offset] === 0xff &&
      this.buf[this.offset + 1] >= 0xd0 &&
      this.buf[this.offset + 1] <= 0xd7
    ) {
      this.offset += 2;
      return true;
    }
    return false;
  }

  advanceToNextMarker(): number {
    this.resetBits();
    while (this.offset + 1 < this.buf.length) {
      if (this.buf[this.offset] === 0xff) {
        const next = this.buf[this.offset + 1];
        if (next === 0x00) {
          this.offset += 2;
          continue;
        }
        if (next === 0xff) {
          this.offset++;
          continue;
        }
        return this.offset;
      }
      this.offset++;
    }
    return this.buf.length;
  }
}

function parseExifOrientation(buf: Buffer, segStart: number, segEnd: number): number | null {
  if (segEnd - segStart < 14 || buf.toString("ascii", segStart, segStart + 6) !== "Exif\0\0") {
    return null;
  }
  const tiffStart = segStart + 6;
  const byteOrder = buf.toString("ascii", tiffStart, tiffStart + 2);
  const le = byteOrder === "II";
  const be = byteOrder === "MM";
  if (!le && !be) return null;
  const readU16 = (pos: number) => (le ? buf.readUInt16LE(pos) : buf.readUInt16BE(pos));
  const readU32 = (pos: number) => (le ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos));
  const ifdOffset = readU32(tiffStart + 4);
  const ifdPos = tiffStart + ifdOffset;
  if (ifdPos < tiffStart || ifdPos + 2 > segEnd) return null;
  const entryCount = readU16(ifdPos);
  for (let i = 0; i < entryCount; i++) {
    const ePos = ifdPos + 2 + i * 12;
    if (ePos + 12 > segEnd) break;
    if (readU16(ePos) === 0x0112 && readU16(ePos + 2) === 3) {
      const val = readU16(ePos + 8);
      return val >= 1 && val <= 8 ? val : null;
    }
  }
  return null;
}

export interface DecodedJpegFrame {
  rawWidth: number;
  rawHeight: number;
  width: number;
  height: number;
  orientation: number;
  maxH: number;
  maxV: number;
  adobeTransform: number | null;
  components: JpegFrameComponent[];
  compQts: Int32Array[];
}

export type DecodeJpegFrameResult =
  | { status: "ok"; frame: DecodedJpegFrame }
  | { status: "unsupported"; reason: string }
  | { status: "malformed"; reason: string };

function hasCompleteJpegEoi(buf: Buffer): boolean {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  // Walk marker segments and entropy scans to verify an actual EOI (0xFFD9) terminates the stream.
  let offset = 2;
  let sawSos = false;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) return false;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) return false;
    const marker = buf[offset++];
    if (marker === 0xd9) return sawSos;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) return false;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) return false;
    offset += segLen;
    if (marker === 0xda) {
      sawSos = true;
      // Scan past entropy-coded data (0xFF 0x00 stuffed, 0xFF 0xD0..0xD7 restarts) to next marker
      let foundNextMarker = false;
      while (offset + 1 < buf.length) {
        if (buf[offset] === 0xff) {
          const next = buf[offset + 1];
          if (next === 0x00) {
            offset += 2;
            continue;
          }
          if (next === 0xff) {
            offset++;
            continue;
          }
          if (next >= 0xd0 && next <= 0xd7) {
            offset += 2;
            continue;
          }
          foundNextMarker = true;
          break;
        }
        offset++;
      }
      if (!foundNextMarker) return false;
    }
  }
  return false;
}

/**
 * Entropy-decodes a complete JPEG frame (requiring a valid EOI marker and complete scans)
 * into DCT coefficient storage, distinguishing malformed/truncated streams (which must not
 * fall back to lenient external decoders) from valid but unsupported encodings.
 */
export function decodeJpegFrameDetailed(jpegBuffer: Buffer): DecodeJpegFrameResult {
  if (jpegBuffer.length < 4 || jpegBuffer[0] !== 0xff || jpegBuffer[1] !== 0xd8) {
    return { status: "malformed", reason: "Failed to decode JPEG image: missing SOI header" };
  }
  // Always verify structural completeness & EOI BEFORE checking budget/encoding support so
  // truncated large JPEGs are never passed to lenient external decoders like ffmpeg.
  if (!hasCompleteJpegEoi(jpegBuffer)) {
    return { status: "malformed", reason: "Failed to decode JPEG image: truncated or missing EOI" };
  }

  const quantTables = new Map<number, Int32Array>();
  const dcTables = new Map<number, HuffmanTable>();
  const acTables = new Map<number, HuffmanTable>();

  let width = 0;
  let height = 0;
  let progressive = false;
  let maxH = 1;
  let maxV = 1;
  let mcusPerLine = 0;
  let mcusPerColumn = 0;
  let resetInterval = 0;
  let adobeTransform: number | null = null;
  let orientation = 1;
  let components: JpegFrameComponent[] = [];
  const componentById = new Map<number, JpegFrameComponent>();
  let scanCount = 0;
  let sawEoi = false;

  let offset = 2;

  try {
    while (offset < jpegBuffer.length) {
      if (jpegBuffer[offset] !== 0xff) {
        return { status: "malformed", reason: "Failed to decode JPEG image: invalid marker alignment" };
      }
      while (offset < jpegBuffer.length && jpegBuffer[offset] === 0xff) offset++;
      if (offset >= jpegBuffer.length) break;

      const marker = jpegBuffer[offset++];
      if (marker === 0xd9) {
        sawEoi = true;
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

      if (offset + 2 > jpegBuffer.length) {
        return { status: "malformed", reason: "Failed to decode JPEG image: truncated segment header" };
      }
      const segLen = jpegBuffer.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > jpegBuffer.length) {
        return { status: "malformed", reason: "Failed to decode JPEG image: truncated segment body" };
      }
      const segStart = offset + 2;
      const segEnd = offset + segLen;
      offset = segEnd;

      if (marker === 0xdb) {
        let p = segStart;
        while (p < segEnd) {
          const spec = jpegBuffer[p++];
          const precision = spec >> 4;
          const id = spec & 0x0f;
          const qt = new Int32Array(64);
          if (precision === 0) {
            if (p + 64 > segEnd) {
              return { status: "malformed", reason: "Failed to decode JPEG image: truncated DQT table" };
            }
            for (let i = 0; i < 64; i++) qt[i] = jpegBuffer[p++];
          } else if (precision === 1) {
            if (p + 128 > segEnd) {
              return { status: "malformed", reason: "Failed to decode JPEG image: truncated 16-bit DQT table" };
            }
            for (let i = 0; i < 64; i++) {
              qt[i] = jpegBuffer.readUInt16BE(p);
              p += 2;
            }
          } else {
            return { status: "malformed", reason: "Failed to decode JPEG image: invalid DQT precision" };
          }
          quantTables.set(id, qt);
        }
      } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (segEnd - segStart < 6) {
          return { status: "malformed", reason: "Failed to decode JPEG image: truncated SOF segment" };
        }
        const precision = jpegBuffer[segStart];
        if (precision !== 8) {
          return { status: "unsupported", reason: `Unsupported JPEG sample precision (${precision}-bit)` };
        }
        height = jpegBuffer.readUInt16BE(segStart + 1);
        width = jpegBuffer.readUInt16BE(segStart + 3);
        const numComp = jpegBuffer[segStart + 5];
        if (width < 1 || height < 1) {
          return { status: "malformed", reason: "Failed to decode JPEG image: invalid dimensions" };
        }
        if (width * height > MAX_JPEG_DECODE_PIXELS) {
          return { status: "unsupported", reason: "JPEG image exceeds built-in decoder pixel budget" };
        }
        if (numComp !== 1 && numComp !== 3 && numComp !== 4) {
          return { status: "unsupported", reason: `Unsupported JPEG component count (${numComp})` };
        }
        if (segEnd - segStart < 6 + numComp * 3) {
          return { status: "malformed", reason: "Failed to decode JPEG image: truncated SOF components" };
        }
        progressive = marker === 0xc2;
        maxH = 1;
        maxV = 1;

        const rawComps: Array<{ id: number; h: number; v: number; qtId: number }> = [];
        for (let i = 0; i < numComp; i++) {
          const p = segStart + 6 + i * 3;
          const id = jpegBuffer[p];
          const samp = jpegBuffer[p + 1];
          const h = samp >> 4;
          const v = samp & 0x0f;
          const qtId = jpegBuffer[p + 2];
          if (h < 1 || v < 1 || h > 4 || v > 4) {
            return { status: "malformed", reason: "Failed to decode JPEG image: invalid sampling factor" };
          }
          if (h > maxH) maxH = h;
          if (v > maxV) maxV = v;
          rawComps.push({ id, h, v, qtId });
        }

        mcusPerLine = Math.ceil(width / (8 * maxH));
        mcusPerColumn = Math.ceil(height / (8 * maxV));
        components = [];
        componentById.clear();

        let totalCoeffInts = 0;
        for (const rc of rawComps) {
          const blocksPerLine = Math.ceil((Math.ceil(width / 8) * rc.h) / maxH);
          const blocksPerColumn = Math.ceil((Math.ceil(height / 8) * rc.v) / maxV);
          const blocksPerLineForMcu = mcusPerLine * rc.h;
          const blocksPerColumnForMcu = mcusPerColumn * rc.v;
          const coeffCount = blocksPerLineForMcu * blocksPerColumnForMcu * 64;
          totalCoeffInts += coeffCount;
          if (totalCoeffInts > MAX_JPEG_TOTAL_COEFFS) {
            return { status: "unsupported", reason: "JPEG image exceeds built-in decoder memory budget" };
          }
          const comp: JpegFrameComponent = {
            id: rc.id,
            h: rc.h,
            v: rc.v,
            qtId: rc.qtId,
            blocksPerLine,
            blocksPerColumn,
            blocksPerLineForMcu,
            blocksPerColumnForMcu,
            coeffs: new Int16Array(coeffCount),
            pred: 0,
          };
          components.push(comp);
          componentById.set(rc.id, comp);
        }
      } else if (marker === 0xc3 || (marker >= 0xc5 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc)) {
        return { status: "unsupported", reason: `Unsupported JPEG SOF marker 0xFF${marker.toString(16).toUpperCase()}` };
      } else if (marker === 0xc4) {
        let p = segStart;
        while (p < segEnd) {
          if (p + 17 > segEnd) {
            return { status: "malformed", reason: "Failed to decode JPEG image: truncated DHT segment" };
          }
          const spec = jpegBuffer[p++];
          const tc = spec >> 4;
          const th = spec & 0x0f;
          const counts = jpegBuffer.subarray(p, p + 16);
          p += 16;
          let total = 0;
          for (let i = 0; i < 16; i++) total += counts[i];
          if (p + total > segEnd) {
            return { status: "malformed", reason: "Failed to decode JPEG image: truncated DHT values" };
          }
          const values = jpegBuffer.subarray(p, p + total);
          p += total;
          const table = buildHuffmanTable(counts, values);
          if (tc === 0) dcTables.set(th, table);
          else if (tc === 1) acTables.set(th, table);
          else return { status: "malformed", reason: "Failed to decode JPEG image: invalid DHT class" };
        }
      } else if (marker === 0xdd) {
        if (segEnd - segStart < 2) {
          return { status: "malformed", reason: "Failed to decode JPEG image: truncated DRI segment" };
        }
        resetInterval = jpegBuffer.readUInt16BE(segStart);
      } else if (marker === 0xe1) {
        const parsedOrientation = parseExifOrientation(jpegBuffer, segStart, segEnd);
        if (parsedOrientation !== null) orientation = parsedOrientation;
      } else if (marker === 0xee) {
        if (segEnd - segStart >= 12 && jpegBuffer.toString("ascii", segStart, segStart + 5) === "Adobe") {
          adobeTransform = jpegBuffer[segStart + 11];
        }
      } else if (marker === 0xda) {
        if (components.length === 0 || segEnd - segStart < 4) {
          return { status: "malformed", reason: "Failed to decode JPEG image: invalid SOS segment" };
        }
        if (scanCount >= MAX_JPEG_SCANS) {
          return { status: "unsupported", reason: "JPEG image exceeds built-in scan limit" };
        }
        const ns = jpegBuffer[segStart];
        if (ns < 1 || ns > components.length || segEnd - segStart < 1 + ns * 2 + 3) {
          return { status: "malformed", reason: "Failed to decode JPEG image: invalid SOS component count" };
        }

        const scanComps: Array<{
          comp: JpegFrameComponent;
          dcTable: HuffmanTable | undefined;
          acTable: HuffmanTable | undefined;
        }> = [];
        for (let i = 0; i < ns; i++) {
          const cs = jpegBuffer[segStart + 1 + i * 2];
          const tdTa = jpegBuffer[segStart + 2 + i * 2];
          const comp = componentById.get(cs);
          if (!comp) {
            return { status: "malformed", reason: "Failed to decode JPEG image: unknown SOS component" };
          }
          scanComps.push({
            comp,
            dcTable: dcTables.get(tdTa >> 4),
            acTable: acTables.get(tdTa & 0x0f),
          });
        }
        const ss = jpegBuffer[segStart + 1 + ns * 2];
        const se = jpegBuffer[segStart + 2 + ns * 2];
        const approx = jpegBuffer[segStart + 3 + ns * 2];
        const ah = approx >> 4;
        const al = approx & 0x0f;
        if (ss > 63 || se > 63 || ss > se) {
          return { status: "malformed", reason: "Failed to decode JPEG image: invalid spectral range" };
        }

        const reader = new JpegBitReader(jpegBuffer, offset);
        let eobrun = 0;

        for (const sc of scanComps) sc.comp.pred = 0;

        const decodeBaselineBlock = (
          comp: JpegFrameComponent,
          blockIdx: number,
          dcTable: HuffmanTable,
          acTable: HuffmanTable
        ) => {
          const base = blockIdx * 64;
          const t = reader.decodeHuffman(dcTable);
          const diff = reader.receiveAndExtend(t);
          comp.pred += diff;
          comp.coeffs[base] = comp.pred;

          let k = 1;
          while (k <= 63) {
            const rs = reader.decodeHuffman(acTable);
            const r = rs >> 4;
            const s = rs & 0x0f;
            if (s === 0) {
              if (r === 15) {
                k += 16;
                continue;
              }
              break;
            }
            k += r;
            if (k > 63) break;
            comp.coeffs[base + k] = reader.receiveAndExtend(s);
            k++;
          }
        };

        const decodeDcFirst = (comp: JpegFrameComponent, blockIdx: number, dcTable: HuffmanTable) => {
          const t = reader.decodeHuffman(dcTable);
          const diff = reader.receiveAndExtend(t);
          comp.pred += diff;
          comp.coeffs[blockIdx * 64] = comp.pred << al;
        };

        const decodeDcSuccessive = (comp: JpegFrameComponent, blockIdx: number) => {
          comp.coeffs[blockIdx * 64] |= reader.readBit() << al;
        };

        const decodeAcFirst = (comp: JpegFrameComponent, blockIdx: number, acTable: HuffmanTable) => {
          if (eobrun > 0) {
            eobrun--;
            return;
          }
          const base = blockIdx * 64;
          let k = ss;
          while (k <= se) {
            const rs = reader.decodeHuffman(acTable);
            const r = rs >> 4;
            const s = rs & 0x0f;
            if (s === 0) {
              if (r < 15) {
                eobrun = (1 << r) + reader.readBits(r) - 1;
                break;
              }
              k += 16;
              continue;
            }
            k += r;
            if (k > se) break;
            comp.coeffs[base + k] = reader.receiveAndExtend(s) << al;
            k++;
          }
        };

        const decodeAcSuccessive = (comp: JpegFrameComponent, blockIdx: number, acTable: HuffmanTable) => {
          const base = blockIdx * 64;
          const p1 = 1 << al;
          const m1 = -1 << al;
          let k = ss;

          const refineExisting = (idx: number) => {
            const cur = comp.coeffs[idx];
            if (cur !== 0 && reader.readBit() !== 0) {
              if ((cur & p1) === 0) {
                comp.coeffs[idx] = cur > 0 ? cur + p1 : cur + m1;
              }
            }
          };

          if (eobrun === 0) {
            while (k <= se) {
              const rs = reader.decodeHuffman(acTable);
              let r = rs >> 4;
              const s = rs & 0x0f;
              let newCoeff = 0;
              if (s !== 0) {
                if (s !== 1) throw new Error("Invalid AC refinement size");
                newCoeff = reader.readBit() ? p1 : m1;
              } else if (r !== 15) {
                eobrun = 1 << r;
                if (r > 0) eobrun += reader.readBits(r);
                break;
              }

              while (k <= se) {
                const cur = comp.coeffs[base + k];
                if (cur !== 0) {
                  refineExisting(base + k);
                } else {
                  if (r === 0) {
                    if (s !== 0) comp.coeffs[base + k] = newCoeff;
                    k++;
                    break;
                  }
                  r--;
                }
                k++;
              }
            }
          }

          if (eobrun > 0) {
            while (k <= se) {
              if (comp.coeffs[base + k] !== 0) {
                refineExisting(base + k);
              }
              k++;
            }
            eobrun--;
          }
        };

        const decodeOneBlock = (sc: (typeof scanComps)[number], blockIdx: number) => {
          if (!progressive) {
            if (!sc.dcTable || !sc.acTable) throw new Error("Missing baseline Huffman table");
            decodeBaselineBlock(sc.comp, blockIdx, sc.dcTable, sc.acTable);
          } else if (ss === 0) {
            if (ah === 0) {
              if (!sc.dcTable) throw new Error("Missing progressive DC Huffman table");
              decodeDcFirst(sc.comp, blockIdx, sc.dcTable);
            } else {
              decodeDcSuccessive(sc.comp, blockIdx);
            }
          } else {
            if (!sc.acTable) throw new Error("Missing progressive AC Huffman table");
            if (ah === 0) {
              decodeAcFirst(sc.comp, blockIdx, sc.acTable);
            } else {
              decodeAcSuccessive(sc.comp, blockIdx, sc.acTable);
            }
          }
        };

        let mcusUntilRestart = resetInterval;
        const totalUnits =
          ns === 1
            ? scanComps[0].comp.blocksPerColumn * scanComps[0].comp.blocksPerLine
            : mcusPerColumn * mcusPerLine;
        let unitsDecoded = 0;

        const handleRestart = () => {
          unitsDecoded++;
          if (resetInterval <= 0 || unitsDecoded >= totalUnits) return;
          mcusUntilRestart--;
          if (mcusUntilRestart === 0) {
            mcusUntilRestart = resetInterval;
            if (!reader.consumeRestartMarker()) {
              throw new Error("Missing expected JPEG restart marker");
            }
            for (const sc of scanComps) sc.comp.pred = 0;
            eobrun = 0;
          }
        };

        if (ns === 1) {
          const sc = scanComps[0];
          const comp = sc.comp;
          for (let by = 0; by < comp.blocksPerColumn; by++) {
            for (let bx = 0; bx < comp.blocksPerLine; bx++) {
              const blockIdx = by * comp.blocksPerLineForMcu + bx;
              decodeOneBlock(sc, blockIdx);
              handleRestart();
            }
          }
        } else {
          for (let mcuY = 0; mcuY < mcusPerColumn; mcuY++) {
            for (let mcuX = 0; mcuX < mcusPerLine; mcuX++) {
              for (const sc of scanComps) {
                const comp = sc.comp;
                for (let v = 0; v < comp.v; v++) {
                  const by = mcuY * comp.v + v;
                  for (let h = 0; h < comp.h; h++) {
                    const bx = mcuX * comp.h + h;
                    const blockIdx = by * comp.blocksPerLineForMcu + bx;
                    decodeOneBlock(sc, blockIdx);
                  }
                }
              }
              handleRestart();
            }
          }
        }

        scanCount++;
        offset = reader.advanceToNextMarker();
        if (offset >= jpegBuffer.length) {
          return { status: "malformed", reason: "Failed to decode JPEG image: truncated before EOI" };
        }
      }
    }
  } catch (err) {
    return {
      status: "malformed",
      reason: err instanceof Error ? `Failed to decode JPEG image: ${err.message}` : "Failed to decode JPEG image",
    };
  }

  if (!sawEoi || width < 1 || height < 1 || components.length === 0 || scanCount === 0) {
    return { status: "malformed", reason: "Failed to decode JPEG image: incomplete or missing EOI" };
  }

  const compQts: Int32Array[] = [];
  for (const comp of components) {
    const qt = quantTables.get(comp.qtId);
    if (!qt) {
      return { status: "malformed", reason: "Failed to decode JPEG image: missing quantization table" };
    }
    compQts.push(qt);
  }

  const swap = orientation >= 5 && orientation <= 8;
  return {
    status: "ok",
    frame: {
      rawWidth: width,
      rawHeight: height,
      width: swap ? height : width,
      height: swap ? width : height,
      orientation,
      maxH,
      maxV,
      adobeTransform,
      components,
      compQts,
    },
  };
}

export function decodeJpegFrame(jpegBuffer: Buffer): DecodedJpegFrame | null {
  const res = decodeJpegFrameDetailed(jpegBuffer);
  return res.status === "ok" ? res.frame : null;
}

function mapOrientedToRaw(
  x: number,
  y: number,
  rawW: number,
  rawH: number,
  orientation: number
): [number, number] {
  switch (orientation) {
    case 2:
      return [rawW - 1 - x, y];
    case 3:
      return [rawW - 1 - x, rawH - 1 - y];
    case 4:
      return [x, rawH - 1 - y];
    case 5:
      return [y, x];
    case 6:
      return [y, rawH - 1 - x];
    case 7:
      return [rawW - 1 - y, rawH - 1 - x];
    case 8:
      return [rawW - 1 - y, x];
    default:
      return [x, y];
  }
}

/**
 * Extracts only the requested pixel rectangle from an already-decoded JPEG frame,
 * running IDCT and color conversion only on the 8x8 blocks overlapping `bounds`.
 */
export function cropDecodedJpegFrameToRgb(
  frame: DecodedJpegFrame,
  bounds: CropBounds
): { width: number; height: number; rgb: Buffer } {
  const { rawWidth, rawHeight, width, height, orientation, maxH, maxV, adobeTransform, components, compQts } = frame;
  const cx = Math.max(0, Math.min(width - 1, Math.round(bounds.x)));
  const cy = Math.max(0, Math.min(height - 1, Math.round(bounds.y)));
  const cw = Math.max(1, Math.min(width - cx, Math.round(bounds.width)));
  const ch = Math.max(1, Math.min(height - cy, Math.round(bounds.height)));

  const blockCaches: Array<Map<number, Uint8Array>> = components.map(() => new Map());

  const getSample = (compIdx: number, px: number, py: number): number => {
    const comp = components[compIdx];
    const sx = Math.floor((px * comp.h) / maxH);
    const sy = Math.floor((py * comp.v) / maxV);
    const bx = sx >> 3;
    const by = sy >> 3;
    const blockIdx = by * comp.blocksPerLineForMcu + bx;
    const cache = blockCaches[compIdx];
    let spatial = cache.get(blockIdx);
    if (!spatial) {
      spatial = new Uint8Array(64);
      idct8x8(comp.coeffs, blockIdx * 64, compQts[compIdx], spatial);
      cache.set(blockIdx, spatial);
    }
    return spatial[((sy & 7) << 3) | (sx & 7)];
  };

  const isRgb3 =
    components.length === 3 &&
    (adobeTransform === 0 ||
      (components[0].id === 82 && components[1].id === 71 && components[2].id === 66));

  const rgb = Buffer.alloc(cw * ch * 3);
  let outPos = 0;

  for (let y = cy; y < cy + ch; y++) {
    for (let x = cx; x < cx + cw; x++) {
      const [rx, ry] =
        orientation === 1 ? [x, y] : mapOrientedToRaw(x, y, rawWidth, rawHeight, orientation);
      if (components.length === 1) {
        const g = getSample(0, rx, ry);
        rgb[outPos++] = g;
        rgb[outPos++] = g;
        rgb[outPos++] = g;
      } else if (components.length === 3) {
        if (isRgb3) {
          rgb[outPos++] = getSample(0, rx, ry);
          rgb[outPos++] = getSample(1, rx, ry);
          rgb[outPos++] = getSample(2, rx, ry);
        } else {
          const Y = getSample(0, rx, ry);
          const Cb = getSample(1, rx, ry) - 128;
          const Cr = getSample(2, rx, ry) - 128;
          rgb[outPos++] = clampByte(Math.round(Y + 1.402 * Cr));
          rgb[outPos++] = clampByte(Math.round(Y - 0.344136 * Cb - 0.714136 * Cr));
          rgb[outPos++] = clampByte(Math.round(Y + 1.772 * Cb));
        }
      } else {
        let c = getSample(0, rx, ry);
        let m = getSample(1, rx, ry);
        let ye = getSample(2, rx, ry);
        const k = getSample(3, rx, ry);
        if (adobeTransform === 2) {
          const Y = c;
          const Cb = m - 128;
          const Cr = ye - 128;
          c = 255 - clampByte(Math.round(Y + 1.402 * Cr));
          m = 255 - clampByte(Math.round(Y - 0.344136 * Cb - 0.714136 * Cr));
          ye = 255 - clampByte(Math.round(Y + 1.772 * Cb));
        }
        rgb[outPos++] = clampByte(Math.round((c * k) / 255));
        rgb[outPos++] = clampByte(Math.round((m * k) / 255));
        rgb[outPos++] = clampByte(Math.round((ye * k) / 255));
      }
    }
  }

  return { width: cw, height: ch, rgb };
}

/**
 * Decodes a JPEG frame (entropy decoding covers the full frame) and runs IDCT / color
 * conversion only on the 8x8 blocks overlapping `bounds`, returning packed 8-bit RGB.
 */
export function decodeJpegRegionToRgb(
  jpegBuffer: Buffer,
  bounds: CropBounds
): { width: number; height: number; rgb: Buffer } | null {
  const frame = decodeJpegFrame(jpegBuffer);
  if (!frame) return null;
  return cropDecodedJpegFrameToRgb(frame, bounds);
}

/**
 * Encodes a packed 8-bit RGB buffer (width * height * 3 bytes) as a valid PNG buffer.
 */
export function encodeRgbToPng(rgb: Buffer, width: number, height: number): Buffer {
  const stride = width * 3;
  const outRaw = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row++) {
    const outOff = row * (stride + 1);
    outRaw[outOff] = 0; // None filter
    rgb.copy(outRaw, outOff + 1, row * stride, (row + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(outRaw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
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
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }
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
 * Pure-JS zero-dependency JPEG cropper: entropy-decodes the full frame (requiring valid EOI)
 * and runs IDCT / RGB conversion only on the 8x8 DCT blocks overlapping `bounds`, writing a
 * PNG close-up buffer. Works identically on Linux, macOS, and Windows.
 */
export function cropJpegBuffer(jpegBuffer: Buffer, bounds: CropBounds): Buffer | null {
  const decoded = decodeJpegRegionToRgb(jpegBuffer, bounds);
  if (!decoded) return null;
  return encodeRgbToPng(decoded.rgb, decoded.width, decoded.height);
}

function isValidPngFile(filePath: string, expectedBounds?: CropBounds): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 45) return false;
    const fd = fs.openSync(filePath, "r");
    try {
      const head = Buffer.alloc(33);
      if (fs.readSync(fd, head, 0, 33, 0) !== 33) return false;
      if (!head.subarray(0, 8).equals(PNG_SIG)) return false;
      if (head.readUInt32BE(8) !== 13 || head.toString("ascii", 12, 16) !== "IHDR") return false;
      const w = head.readUInt32BE(16);
      const h = head.readUInt32BE(20);
      if (w < 1 || h < 1) return false;
      if (expectedBounds && (w !== expectedBounds.width || h !== expectedBounds.height)) {
        return false;
      }
      const tail = Buffer.alloc(12);
      if (fs.readSync(fd, tail, 0, 12, stat.size - 12) !== 12) return false;
      return tail.equals(PNG_IEND_CHUNK);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function writeBufferAtomically(targetPath: string, data: Buffer): void {
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, data, { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function isCommandOnPath(cmd: string): boolean {
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd);
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

function getAvailableExternalDecoders(): Array<{ cmd: string; kind: "sips" | "ffmpeg" | "magick" | "convert" }> {
  if (cachedExternalDecoders) return cachedExternalDecoders;
  const list: Array<{ cmd: string; kind: "sips" | "ffmpeg" | "magick" | "convert" }> = [];
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/sips")) {
    list.push({ cmd: "/usr/bin/sips", kind: "sips" });
  }
  for (const kind of ["ffmpeg", "magick", "convert"] as const) {
    if (isCommandOnPath(kind)) {
      list.push({ cmd: kind, kind });
    }
  }
  cachedExternalDecoders = list;
  return list;
}

function parseJpegOrientedHeader(
  buf: Buffer
): { rawWidth: number; rawHeight: number; width: number; height: number; orientation: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  let rawWidth = 0;
  let rawHeight = 0;
  let orientation = 1;
  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    const segStart = offset + 2;
    const segEnd = offset + segLen;
    if (marker === 0xe1) {
      const parsed = parseExifOrientation(buf, segStart, segEnd);
      if (parsed !== null) orientation = parsed;
    } else if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segLen >= 7) {
        rawHeight = buf.readUInt16BE(segStart + 1);
        rawWidth = buf.readUInt16BE(segStart + 3);
      }
    }
    offset = segEnd;
  }
  if (rawWidth <= 0 || rawHeight <= 0) return null;
  const swapped = orientation >= 5 && orientation <= 8;
  return {
    rawWidth,
    rawHeight,
    width: swapped ? rawHeight : rawWidth,
    height: swapped ? rawWidth : rawHeight,
    orientation,
  };
}

export function decodePngToRgba(
  pngBuffer: Buffer
): { width: number; height: number; rgba: Buffer } | null {
  if (pngBuffer.length < 33 || !pngBuffer.subarray(0, 8).equals(PNG_SIG)) return null;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBuffer.length) return null;
    if (type === "IHDR") {
      if (length !== 13) return null;
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      bitDepth = pngBuffer[dataStart + 8];
      colorType = pngBuffer[dataStart + 9];
      interlace = pngBuffer[dataStart + 12];
    } else if (type === "PLTE") {
      plte = pngBuffer.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = pngBuffer.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || interlace !== 0 || bitDepth !== 8 || idatChunks.length === 0) {
    return null;
  }
  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) return null;
  if (colorType === 3 && !plte) return null;

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }
  const stride = width * channels;
  if (inflated.length < (stride + 1) * height) return null;

  const prevRow = Buffer.alloc(stride);
  const curRow = Buffer.alloc(stride);
  const rgba = Buffer.alloc(width * height * 4);

  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    const filter = inflated[rowOff];
    for (let i = 0; i < stride; i++) {
      const raw = inflated[rowOff + 1 + i];
      const a = i >= channels ? curRow[i - channels] : 0;
      const b = prevRow[i];
      const c = i >= channels ? prevRow[i - channels] : 0;
      let val: number;
      if (filter === 0) val = raw;
      else if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      else return null;
      curRow[i] = val;
    }
    const outRowOff = y * width * 4;
    if (colorType === 6) {
      curRow.copy(rgba, outRowOff);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[outRowOff + x * 4] = curRow[x * 3];
        rgba[outRowOff + x * 4 + 1] = curRow[x * 3 + 1];
        rgba[outRowOff + x * 4 + 2] = curRow[x * 3 + 2];
        rgba[outRowOff + x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = curRow[x];
        rgba[outRowOff + x * 4] = g;
        rgba[outRowOff + x * 4 + 1] = g;
        rgba[outRowOff + x * 4 + 2] = g;
        rgba[outRowOff + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = curRow[x * 2];
        rgba[outRowOff + x * 4] = g;
        rgba[outRowOff + x * 4 + 1] = g;
        rgba[outRowOff + x * 4 + 2] = g;
        rgba[outRowOff + x * 4 + 3] = curRow[x * 2 + 1];
      }
    } else if (colorType === 3 && plte) {
      for (let x = 0; x < width; x++) {
        const idx = curRow[x];
        const pOff = idx * 3;
        rgba[outRowOff + x * 4] = pOff + 2 < plte.length ? plte[pOff] : 0;
        rgba[outRowOff + x * 4 + 1] = pOff + 2 < plte.length ? plte[pOff + 1] : 0;
        rgba[outRowOff + x * 4 + 2] = pOff + 2 < plte.length ? plte[pOff + 2] : 0;
        rgba[outRowOff + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    curRow.copy(prevRow);
  }
  return { width, height, rgba };
}

export function encodeRgbaToPng(rgba: Buffer, width: number, height: number): Buffer {
  const rowBytes = width * 4;
  const outRaw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const outOff = y * (rowBytes + 1);
    outRaw[outOff] = 0;
    rgba.copy(outRaw, outOff + 1, y * rowBytes, (y + 1) * rowBytes);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = zlib.deflateSync(outRaw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function orientRgbaBuffer(
  rawRgba: Buffer,
  rawW: number,
  rawH: number,
  orientation: number
): { width: number; height: number; rgba: Buffer } {
  if (orientation <= 1 || orientation > 8) {
    return { width: rawW, height: rawH, rgba: rawRgba };
  }
  const swapped = orientation >= 5 && orientation <= 8;
  const outW = swapped ? rawH : rawW;
  const outH = swapped ? rawW : rawH;
  const out = Buffer.alloc(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const [rx, ry] = mapOrientedToRaw(x, y, rawW, rawH, orientation);
      const srcOff = (ry * rawW + rx) * 4;
      const dstOff = (y * outW + x) * 4;
      out[dstOff] = rawRgba[srcOff];
      out[dstOff + 1] = rawRgba[srcOff + 1];
      out[dstOff + 2] = rawRgba[srcOff + 2];
      out[dstOff + 3] = rawRgba[srcOff + 3];
    }
  }
  return { width: outW, height: outH, rgba: out };
}

function mapOrientedBoundsToRaw(
  bounds: CropBounds,
  rawWidth: number,
  rawHeight: number,
  orientation: number
): CropBounds {
  if (orientation <= 1 || orientation > 8) return bounds;
  const [rx0, ry0] = mapOrientedToRaw(bounds.x, bounds.y, rawWidth, rawHeight, orientation);
  const [rx1, ry1] = mapOrientedToRaw(
    bounds.x + bounds.width - 1,
    bounds.y + bounds.height - 1,
    rawWidth,
    rawHeight,
    orientation
  );
  return {
    x: Math.min(rx0, rx1),
    y: Math.min(ry0, ry1),
    width: Math.abs(rx1 - rx0) + 1,
    height: Math.abs(ry1 - ry0) + 1,
  };
}

function exifOrientationToFfmpegFilter(orientation: number): string | null {
  switch (orientation) {
    case 2:
      return "hflip";
    case 3:
      return "hflip,vflip";
    case 4:
      return "vflip";
    case 5:
      return "transpose=0";
    case 6:
      return "transpose=1";
    case 7:
      return "transpose=3";
    case 8:
      return "transpose=2";
    default:
      return null;
  }
}

export function trySipsRasterCrop(
  sourcePath: string,
  cropFilePath: string,
  bounds: CropBounds,
  exifOrientation = 1,
  rawDims?: { width: number; height: number } | null
): boolean {
  if (process.platform !== "darwin" || !fs.existsSync("/usr/bin/sips")) return false;
  // sips operates in raw, unrotated pixel coordinates and ignores EXIF orientation.
  // If orientation != 1 and we don't know raw dimensions, refuse rather than producing a wrong crop.
  if (exifOrientation !== 1 && (!rawDims || rawDims.width <= 0 || rawDims.height <= 0)) {
    return false;
  }
  const rawBounds =
    exifOrientation !== 1 && rawDims
      ? mapOrientedBoundsToRaw(bounds, rawDims.width, rawDims.height, exifOrientation)
      : bounds;

  const tmpPath = `${cropFilePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp.png`;
  try {
    // macOS `sips --cropOffset` mishandles zero offsets (0 0 silently centers; y 0 can skip cropping).
    // Whenever either offset is 0 and we need a sub-crop, convert to PNG via sips and crop in pure JS.
    const needsZeroOffsetWorkaround =
      (rawBounds.x === 0 || rawBounds.y === 0) &&
      (!rawDims || rawBounds.width < rawDims.width || rawBounds.height < rawDims.height);

    if (needsZeroOffsetWorkaround) {
      execFileSync("/usr/bin/sips", ["-s", "format", "png", sourcePath, "--out", tmpPath], {
        stdio: "ignore",
        timeout: 8000,
      });
      const fullPng = fs.readFileSync(tmpPath);
      const croppedPng = cropPngBuffer(fullPng, rawBounds);
      if (!croppedPng) return false;
      if (exifOrientation !== 1) {
        const decoded = decodePngToRgba(croppedPng);
        if (!decoded) return false;
        const oriented = orientRgbaBuffer(decoded.rgba, decoded.width, decoded.height, exifOrientation);
        const finalPng = encodeRgbaToPng(oriented.rgba, oriented.width, oriented.height);
        writeBufferAtomically(cropFilePath, finalPng);
      } else {
        writeBufferAtomically(cropFilePath, croppedPng);
      }
      return isValidPngFile(cropFilePath, bounds);
    }

    const args = [
      "-c",
      String(rawBounds.height),
      String(rawBounds.width),
      "--cropOffset",
      String(rawBounds.y),
      String(rawBounds.x),
      "-s",
      "format",
      "png",
      sourcePath,
      "--out",
      tmpPath,
    ];
    execFileSync("/usr/bin/sips", args, { stdio: "ignore", timeout: 5000 });
    if (!isValidPngFile(tmpPath, rawBounds)) return false;

    if (exifOrientation !== 1) {
      const rawPng = fs.readFileSync(tmpPath);
      const decoded = decodePngToRgba(rawPng);
      if (!decoded) return false;
      const oriented = orientRgbaBuffer(decoded.rgba, decoded.width, decoded.height, exifOrientation);
      const finalPng = encodeRgbaToPng(oriented.rgba, oriented.width, oriented.height);
      writeBufferAtomically(cropFilePath, finalPng);
      return isValidPngFile(cropFilePath, bounds);
    }

    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore
    }
    fs.renameSync(tmpPath, cropFilePath);
    return isValidPngFile(cropFilePath, bounds);
  } catch {
    return false;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

function tryExternalRasterCrop(
  sourcePath: string,
  cropFilePath: string,
  bounds: CropBounds,
  exifOrientation = 1,
  rawDims?: { width: number; height: number } | null
): boolean {
  const decoders = getAvailableExternalDecoders();
  for (const dec of decoders) {
    if (dec.kind === "sips") {
      if (trySipsRasterCrop(sourcePath, cropFilePath, bounds, exifOrientation, rawDims)) {
        return true;
      }
      continue;
    }
    const tmpPath = `${cropFilePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp.png`;
    let args: string[];
    if (dec.kind === "ffmpeg") {
      const orientFilter = exifOrientationToFfmpegFilter(exifOrientation);
      const cropFilter = `crop=${bounds.width}:${bounds.height}:${bounds.x}:${bounds.y}:exact=1`;
      args = [
        "-v",
        "error",
        "-err_detect",
        "explode",
        "-xerror",
        "-y",
        "-noautorotate",
        "-i",
        sourcePath,
        "-vf",
        orientFilter ? `${orientFilter},${cropFilter}` : cropFilter,
        "-frames:v",
        "1",
        "-c:v",
        "png",
        tmpPath,
      ];
    } else {
      args = [
        `${sourcePath}[0]`,
        "-auto-orient",
        "-crop",
        `${bounds.width}x${bounds.height}+${bounds.x}+${bounds.y}`,
        "+repage",
        `png:${tmpPath}`,
      ];
    }

    try {
      execFileSync(dec.cmd, args, { stdio: "ignore", timeout: 5000 });
      if (isValidPngFile(tmpPath, bounds)) {
        try {
          fs.chmodSync(tmpPath, 0o600);
        } catch {
          // ignore
        }
        fs.renameSync(tmpPath, cropFilePath);
        return true;
      }
    } catch {
      // Tool failed to decode — try next available fallback
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }

  return false;
}

function recordFailureCache(key: string, reason: string): void {
  if (FAILED_CROP_CACHE.size >= MAX_FAILURE_CACHE_ENTRIES) {
    const oldest = FAILED_CROP_CACHE.keys().next().value;
    if (oldest !== undefined) FAILED_CROP_CACHE.delete(oldest);
  }
  FAILED_CROP_CACHE.set(key, reason);
}

export function resolveEffectiveImageDimensions(
  assetsDir: string,
  assetFilename: string,
  mimeType: string,
  fallbackWidth: number,
  fallbackHeight: number
): { width: number; height: number } {
  const mime = (mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime === "image/jpeg") {
    const sourcePath = path.join(assetsDir, path.basename(assetFilename));
    try {
      if (fs.statSync(sourcePath).isFile()) {
        const buf = fs.readFileSync(sourcePath);
        const oriented = parseJpegOrientedHeader(buf);
        if (oriented) {
          return { width: oriented.width, height: oriented.height };
        }
      }
    } catch {
      // Fall back to stored dimensions if asset is unavailable on disk
    }
  }
  return { width: fallbackWidth, height: fallbackHeight };
}

export interface CommentCropOptions {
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
  disableExternalDecoders?: boolean;
  /** Optional request-scoped cache so multiple pins on the same JPEG revision decode once. */
  decodedJpegCache?: Map<string, DecodeJpegFrameResult>;
}

export interface CommentCropResult {
  cropFilePath: string | null;
  cropBounds: CropBounds | null;
  cropUnavailableReason: string | null;
}

/**
 * Resolves (or generates and caches) a local cropped PNG around a comment pin or area selection box.
 * Uses zero-dependency pure-JS PNG and JPEG decoders first, with best-effort local CLI fallbacks
 * (sips / ffmpeg / magick / convert) for other raster formats or exotic encodings.
 * Never throws; when cropping is unavailable for a raster image, still returns computed `cropBounds`
 * alongside a clear `cropUnavailableReason` so clients can recover locally.
 */
export function resolveCommentCrop(opts: CommentCropOptions): CommentCropResult {
  const mime = (opts.mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime.startsWith("video/")) {
    return {
      cropFilePath: null,
      cropBounds: null,
      cropUnavailableReason: `Video assets (${mime}) do not support image crops`,
    };
  }
  if (mime === "image/svg+xml") {
    return {
      cropFilePath: null,
      cropBounds: null,
      cropUnavailableReason: "SVG assets do not support raster crops",
    };
  }

  const sourcePath = path.join(opts.assetsDir, path.basename(opts.assetFilename));
  let effectiveWidth = opts.naturalWidth;
  let effectiveHeight = opts.naturalHeight;
  let jpegOrientation = 1;
  let jpegRawDims: { width: number; height: number } | null = null;
  let jpegFileBuf: Buffer | null = null;

  // Resolve EXIF-oriented JPEG dimensions before computing crop bounds and cache keys
  // so legacy revisions stored with unrotated raw dimensions still crop the right region.
  if (mime === "image/jpeg") {
    const cachedDecoded = opts.decodedJpegCache?.get(sourcePath);
    if (cachedDecoded?.status === "ok") {
      effectiveWidth = cachedDecoded.frame.width;
      effectiveHeight = cachedDecoded.frame.height;
      jpegOrientation = cachedDecoded.frame.orientation;
      jpegRawDims = { width: cachedDecoded.frame.rawWidth, height: cachedDecoded.frame.rawHeight };
    } else {
      try {
        if (fs.statSync(sourcePath).isFile()) {
          jpegFileBuf = fs.readFileSync(sourcePath);
          const oriented = parseJpegOrientedHeader(jpegFileBuf);
          if (oriented) {
            effectiveWidth = oriented.width;
            effectiveHeight = oriented.height;
            jpegOrientation = oriented.orientation;
            jpegRawDims = { width: oriented.rawWidth, height: oriented.rawHeight };
          }
        }
      } catch {
        // Missing or unreadable file is reported with stored bounds below
      }
    }
  }

  const bounds = computePinCropBounds(effectiveWidth, effectiveHeight, {
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
  });
  if (!bounds) {
    return {
      cropFilePath: null,
      cropBounds: null,
      cropUnavailableReason: "Invalid image dimensions for crop bounds",
    };
  }

  const isArea =
    opts.width != null &&
    opts.height != null &&
    Number.isFinite(opts.width) &&
    Number.isFinite(opts.height) &&
    opts.width > 0 &&
    opts.height > 0;
  const markerSpec = isArea
    ? {
        kind: "area" as const,
        x: Math.round((opts.x / 100) * effectiveWidth) - bounds.x,
        y: Math.round((opts.y / 100) * effectiveHeight) - bounds.y,
        width: Math.max(1, Math.round((opts.width! / 100) * effectiveWidth)),
        height: Math.max(1, Math.round((opts.height! / 100) * effectiveHeight)),
      }
    : {
        kind: "pin" as const,
        x: Math.round((opts.x / 100) * effectiveWidth) - bounds.x,
        y: Math.round((opts.y / 100) * effectiveHeight) - bounds.y,
      };

  const applyMarkerToPng = (pngBuf: Buffer): Buffer => {
    const decoded = decodePngToRgba(pngBuf);
    if (!decoded) return pngBuf;
    if (markerSpec.kind === "area") {
      drawAreaBoxOnRgba(
        decoded.rgba,
        decoded.width,
        decoded.height,
        markerSpec.x,
        markerSpec.y,
        markerSpec.width,
        markerSpec.height
      );
    } else {
      drawPinMarkerOnRgba(decoded.rgba, decoded.width, decoded.height, markerSpec.x, markerSpec.y);
    }
    return encodeRgbaToPng(decoded.rgba, decoded.width, decoded.height);
  };

  const applyMarkerToFile = (filePath: string): void => {
    const raw = fs.readFileSync(filePath);
    const marked = applyMarkerToPng(raw);
    writeBufferAtomically(filePath, marked);
  };

  const markerKey =
    markerSpec.kind === "area"
      ? `area:${markerSpec.x},${markerSpec.y},${markerSpec.width},${markerSpec.height}`
      : `pin:${markerSpec.x},${markerSpec.y}`;

  // Versioned cache key (`m2`) automatically busts legacy unmarked `crop-*.png` files
  const key = crypto
    .createHash("sha256")
    .update(`m2:${opts.assetFilename}:${bounds.x},${bounds.y},${bounds.width},${bounds.height}:${markerKey}`)
    .digest("hex")
    .slice(0, 16);
  const cropFilePath = path.join(opts.cropsDir, `crop-m2-${key}.png`);
  if (isValidPngFile(cropFilePath, bounds)) {
    return { cropFilePath, cropBounds: bounds, cropUnavailableReason: null };
  }

  let srcStat: fs.Stats;
  try {
    srcStat = fs.statSync(sourcePath);
    if (!srcStat.isFile()) {
      return {
        cropFilePath: null,
        cropBounds: bounds,
        cropUnavailableReason: "Source image file not found on disk",
      };
    }
  } catch {
    return {
      cropFilePath: null,
      cropBounds: bounds,
      cropUnavailableReason: "Source image file not found on disk",
    };
  }

  const assetFailureKey = `${sourcePath}:${srcStat.mtimeMs}:${srcStat.size}:${mime}:${opts.disableExternalDecoders ? "noext" : "ext"}`;
  const cropFailureKey = `${assetFailureKey}:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
  const cachedFailure = FAILED_CROP_CACHE.get(assetFailureKey) ?? FAILED_CROP_CACHE.get(cropFailureKey);
  if (cachedFailure) {
    return { cropFilePath: null, cropBounds: bounds, cropUnavailableReason: cachedFailure };
  }

  try {
    fs.mkdirSync(opts.cropsDir, { recursive: true, mode: 0o700 });

    if (mime === "image/png") {
      const buf = fs.readFileSync(sourcePath);
      const cropped = cropPngBuffer(buf, bounds);
      if (cropped) {
        writeBufferAtomically(cropFilePath, applyMarkerToPng(cropped));
        return { cropFilePath, cropBounds: bounds, cropUnavailableReason: null };
      }
      // Only fall back to external tools for valid-but-unsupported PNG features (e.g. Adam7 interlacing),
      // never for truncated/corrupt PNGs lacking signature/IEND.
      const looksCompletePng =
        buf.length >= 45 &&
        buf.subarray(0, 8).equals(PNG_SIG) &&
        buf.subarray(buf.length - 12).equals(PNG_IEND_CHUNK);
      if (looksCompletePng && !opts.disableExternalDecoders && tryExternalRasterCrop(sourcePath, cropFilePath, bounds)) {
        applyMarkerToFile(cropFilePath);
        return { cropFilePath, cropBounds: bounds, cropUnavailableReason: null };
      }
      const reason = "Failed to decode PNG image";
      recordFailureCache(looksCompletePng && !opts.disableExternalDecoders ? cropFailureKey : assetFailureKey, reason);
      return { cropFilePath: null, cropBounds: bounds, cropUnavailableReason: reason };
    }

    if (mime === "image/jpeg") {
      let decodedResult: DecodeJpegFrameResult;
      if (opts.decodedJpegCache?.has(sourcePath)) {
        decodedResult = opts.decodedJpegCache.get(sourcePath)!;
      } else {
        const buf = jpegFileBuf ?? fs.readFileSync(sourcePath);
        decodedResult = decodeJpegFrameDetailed(buf);
        opts.decodedJpegCache?.set(sourcePath, decodedResult);
      }
      if (decodedResult.status === "ok") {
        const decoded = cropDecodedJpegFrameToRgb(decodedResult.frame, bounds);
        const cropped = encodeRgbToPng(decoded.rgb, decoded.width, decoded.height);
        writeBufferAtomically(cropFilePath, applyMarkerToPng(cropped));
        return { cropFilePath, cropBounds: bounds, cropUnavailableReason: null };
      }
      // Only use external fallback for valid-but-unsupported JPEG encodings (e.g. 12-bit, arithmetic, >budget).
      // Never ask lenient external decoders like ffmpeg to invent pixels for malformed/truncated JPEGs!
      if (
        decodedResult.status === "unsupported" &&
        !opts.disableExternalDecoders &&
        tryExternalRasterCrop(sourcePath, cropFilePath, bounds, jpegOrientation, jpegRawDims)
      ) {
        applyMarkerToFile(cropFilePath);
        return { cropFilePath, cropBounds: bounds, cropUnavailableReason: null };
      }
      const reason = decodedResult.reason || "Failed to decode JPEG image";
      // Malformed files fail for every crop; external fallback failures on valid images are cached per-bounds
      // so one failing crop never suppresses different valid crops on the same asset.
      recordFailureCache(
        decodedResult.status === "unsupported" && !opts.disableExternalDecoders ? cropFailureKey : assetFailureKey,
        reason
      );
      return { cropFilePath: null, cropBounds: bounds, cropUnavailableReason: reason };
    }

    if (!opts.disableExternalDecoders && tryExternalRasterCrop(sourcePath, cropFilePath, bounds)) {
      applyMarkerToFile(cropFilePath);
      return { cropFilePath, cropBounds: bounds, cropUnavailableReason: null };
    }

    const reason = `No local image decoder available for ${mime || "unknown format"} on ${process.platform}`;
    recordFailureCache(opts.disableExternalDecoders ? assetFailureKey : cropFailureKey, reason);
    return { cropFilePath: null, cropBounds: bounds, cropUnavailableReason: reason };
  } catch (err) {
    return {
      cropFilePath: null,
      cropBounds: bounds,
      cropUnavailableReason: err instanceof Error ? `Crop failed: ${err.message}` : "Crop generation failed",
    };
  }
}

/**
 * Backwards-compatible wrapper returning `{ cropFilePath, cropBounds }` when a crop file
 * was produced, or `null` otherwise.
 */
export function ensureCommentCropFile(
  opts: CommentCropOptions
): { cropFilePath: string; cropBounds: CropBounds } | null {
  const res = resolveCommentCrop(opts);
  if (res.cropFilePath && res.cropBounds) {
    return { cropFilePath: res.cropFilePath, cropBounds: res.cropBounds };
  }
  return null;
}
