import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decodePngToRgba, encodeRgbaToPng } from "./image-crop.js";

type RgbaColor = [number, number, number, number];

const RED: RgbaColor = [239, 68, 68, 255];
const WHITE: RgbaColor = [255, 255, 255, 255];
const DARK_TEXT: RgbaColor = [24, 24, 27, 255];
const MUTED_TEXT: RgbaColor = [100, 116, 139, 255];
const SHEET_BG: RgbaColor = [244, 244, 246, 255];
const CARD_BG: RgbaColor = [255, 255, 255, 255];
const CARD_BORDER: RgbaColor = [212, 212, 216, 255];
const HEADER_BG: RgbaColor = [248, 250, 252, 255];

function setPixel(
  rgba: Buffer,
  width: number,
  height: number,
  x: number,
  y: number,
  color: RgbaColor
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
  const off = (iy * width + ix) * 4;
  const alpha = color[3] / 255;
  if (alpha >= 0.999) {
    rgba[off] = color[0];
    rgba[off + 1] = color[1];
    rgba[off + 2] = color[2];
    rgba[off + 3] = 255;
  } else {
    const inv = 1 - alpha;
    rgba[off] = Math.round(color[0] * alpha + rgba[off] * inv);
    rgba[off + 1] = Math.round(color[1] * alpha + rgba[off + 1] * inv);
    rgba[off + 2] = Math.round(color[2] * alpha + rgba[off + 2] * inv);
    rgba[off + 3] = 255;
  }
}

export function fillRectRgba(
  rgba: Buffer,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: RgbaColor
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.ceil(x + w));
  const y1 = Math.min(height, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      setPixel(rgba, width, height, px, py, color);
    }
  }
}

function strokeRectRgba(
  rgba: Buffer,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  color: RgbaColor
): void {
  if (w <= 0 || h <= 0) return;
  fillRectRgba(rgba, width, height, x, y, w, thickness, color);
  fillRectRgba(rgba, width, height, x, y + h - thickness, w, thickness, color);
  fillRectRgba(rgba, width, height, x, y, thickness, h, color);
  fillRectRgba(rgba, width, height, x + w - thickness, y, thickness, h, color);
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

  // Scale radius gently for very small crops so the ring stays visible and hollow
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
        setPixel(rgba, width, height, px, py, RED);
      } else if (
        (dist >= innerR - 1.5 && dist < innerR) ||
        (dist > redOuterR && dist <= haloOuterR)
      ) {
        setPixel(rgba, width, height, px, py, WHITE);
      }
    }
  }

  // 4 short outer crosshair ticks (never entering the inner hollow area)
  const tickStart = haloOuterR + 1;
  const tickLen = minDim < 48 ? 4 : 6;
  fillRectRgba(rgba, width, height, cx - 1, cy - tickStart - tickLen, 3, tickLen, WHITE);
  fillRectRgba(rgba, width, height, cx, cy - tickStart - tickLen, 1, tickLen, RED);
  fillRectRgba(rgba, width, height, cx - 1, cy + tickStart, 3, tickLen, WHITE);
  fillRectRgba(rgba, width, height, cx, cy + tickStart, 1, tickLen, RED);
  fillRectRgba(rgba, width, height, cx - tickStart - tickLen, cy - 1, tickLen, 3, WHITE);
  fillRectRgba(rgba, width, height, cx - tickStart - tickLen, cy, tickLen, 1, RED);
  fillRectRgba(rgba, width, height, cx + tickStart, cy - 1, tickLen, 3, WHITE);
  fillRectRgba(rgba, width, height, cx + tickStart, cy, tickLen, 1, RED);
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

  // Outer white halo (outside the box perimeter)
  strokeRectRgba(rgba, width, height, x - 3, y - 3, w + 6, h + 6, 1, WHITE);
  // Crisp 2px red border just outside the box
  strokeRectRgba(rgba, width, height, x - 2, y - 2, w + 4, h + 4, 2, RED);
}

// Compact 5x7 bitmap font for overview sheet labels
const FONT_5X7: Record<string, string[]> = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  "/": ["00001", "00010", "00100", "01000", "10000", "00000", "00000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

export function drawTextOnRgba(
  rgba: Buffer,
  width: number,
  height: number,
  startX: number,
  startY: number,
  text: string,
  color: RgbaColor,
  scale = 2
): void {
  const upper = text.toUpperCase();
  let cx = startX;
  for (const ch of upper) {
    const glyph = FONT_5X7[ch] || FONT_5X7[" "];
    for (let row = 0; row < glyph.length; row++) {
      const bits = glyph[row];
      for (let col = 0; col < bits.length; col++) {
        if (bits[col] === "1") {
          fillRectRgba(rgba, width, height, cx + col * scale, startY + row * scale, scale, scale, color);
        }
      }
    }
    cx += 6 * scale;
  }
}

function blitScaledRgba(
  dst: Buffer,
  dstW: number,
  dstH: number,
  src: Buffer,
  srcW: number,
  srcH: number,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number
): void {
  if (srcW <= 0 || srcH <= 0 || boxW <= 0 || boxH <= 0) return;
  const scale = Math.min(boxW / srcW, boxH / srcH, 1);
  const drawW = Math.max(1, Math.round(srcW * scale));
  const drawH = Math.max(1, Math.round(srcH * scale));
  const ox = boxX + Math.floor((boxW - drawW) / 2);
  const oy = boxY + Math.floor((boxH - drawH) / 2);

  for (let y = 0; y < drawH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y / drawH) * srcH));
    for (let x = 0; x < drawW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x / drawW) * srcW));
      const srcOff = (sy * srcW + sx) * 4;
      const dx = ox + x;
      const dy = oy + y;
      if (dx < 0 || dx >= dstW || dy < 0 || dy >= dstH) continue;
      const dstOff = (dy * dstW + dx) * 4;
      dst[dstOff] = src[srcOff];
      dst[dstOff + 1] = src[srcOff + 1];
      dst[dstOff + 2] = src[srcOff + 2];
      dst[dstOff + 3] = 255;
    }
  }
}

export interface OverviewSheetEntry {
  commentId: string;
  number: number;
  title: string;
  beforeCropFilePath: string | null;
  afterCropFilePath: string | null;
}

export function generateOverviewSheets(opts: {
  entries: OverviewSheetEntry[];
  outDir: string;
  prefix?: string;
  maxTilesPerSheet?: number;
}): {
  sheetPaths: string[];
  tiles: Array<{
    commentId: string;
    number: number;
    sheetPath: string;
    beforeCropFilePath: string | null;
    afterCropFilePath: string | null;
  }>;
} {
  fs.mkdirSync(opts.outDir, { recursive: true, mode: 0o700 });
  const perSheet = Math.max(1, Math.min(8, opts.maxTilesPerSheet ?? 6));
  const cols = 2;
  const pad = 24;
  const gap = 20;
  const tileW = 640;
  const headerH = 38;
  const imgH = 360;
  const tileH = headerH + imgH + 16;
  const sheetW = pad * 2 + cols * tileW + (cols - 1) * gap;
  const prefix = (opts.prefix || "overview").replace(/[^a-zA-Z0-9_-]+/g, "-");
  const stamp = crypto.randomBytes(3).toString("hex");

  const sheetPaths: string[] = [];
  const tiles: Array<{
    commentId: string;
    number: number;
    sheetPath: string;
    beforeCropFilePath: string | null;
    afterCropFilePath: string | null;
  }> = [];

  if (opts.entries.length === 0) {
    return { sheetPaths, tiles };
  }

  const totalSheets = Math.ceil(opts.entries.length / perSheet);
  for (let s = 0; s < totalSheets; s++) {
    const slice = opts.entries.slice(s * perSheet, (s + 1) * perSheet);
    const rows = Math.ceil(slice.length / cols);
    const topBarH = 44;
    const sheetH = topBarH + pad + rows * tileH + Math.max(0, rows - 1) * gap + pad;
    const rgba = Buffer.alloc(sheetW * sheetH * 4);
    fillRectRgba(rgba, sheetW, sheetH, 0, 0, sheetW, sheetH, SHEET_BG);

    drawTextOnRgba(
      rgba,
      sheetW,
      sheetH,
      pad,
      16,
      `PINBOARD SHEET ${s + 1}/${totalSheets}`,
      DARK_TEXT,
      2
    );

    const sheetPath = path.join(opts.outDir, `${prefix}-sheet-${s + 1}-${stamp}.png`);

    for (let i = 0; i < slice.length; i++) {
      const entry = slice[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const tx = pad + col * (tileW + gap);
      const ty = topBarH + pad + row * (tileH + gap);

      fillRectRgba(rgba, sheetW, sheetH, tx, ty, tileW, tileH, CARD_BG);
      fillRectRgba(rgba, sheetW, sheetH, tx, ty, tileW, headerH, HEADER_BG);
      strokeRectRgba(rgba, sheetW, sheetH, tx, ty, tileW, tileH, 1, CARD_BORDER);

      const label = `#${entry.number} ${entry.title.slice(0, 32)}`;
      drawTextOnRgba(rgba, sheetW, sheetH, tx + 12, ty + 12, label, DARK_TEXT, 2);

      const contentX = tx + 10;
      const contentY = ty + headerH + 8;
      const contentW = tileW - 20;
      const contentH = imgH;

      const beforeDecoded =
        entry.beforeCropFilePath && fs.existsSync(entry.beforeCropFilePath)
          ? decodePngToRgba(fs.readFileSync(entry.beforeCropFilePath))
          : null;
      const afterDecoded =
        entry.afterCropFilePath && fs.existsSync(entry.afterCropFilePath)
          ? decodePngToRgba(fs.readFileSync(entry.afterCropFilePath))
          : null;

      if (beforeDecoded && afterDecoded) {
        const halfW = Math.floor((contentW - 10) / 2);
        drawTextOnRgba(rgba, sheetW, sheetH, contentX, contentY, "BEFORE", MUTED_TEXT, 1);
        blitScaledRgba(
          rgba,
          sheetW,
          sheetH,
          beforeDecoded.rgba,
          beforeDecoded.width,
          beforeDecoded.height,
          contentX,
          contentY + 12,
          halfW,
          contentH - 12
        );
        drawTextOnRgba(rgba, sheetW, sheetH, contentX + halfW + 10, contentY, "AFTER", MUTED_TEXT, 1);
        blitScaledRgba(
          rgba,
          sheetW,
          sheetH,
          afterDecoded.rgba,
          afterDecoded.width,
          afterDecoded.height,
          contentX + halfW + 10,
          contentY + 12,
          halfW,
          contentH - 12
        );
      } else if (beforeDecoded) {
        blitScaledRgba(
          rgba,
          sheetW,
          sheetH,
          beforeDecoded.rgba,
          beforeDecoded.width,
          beforeDecoded.height,
          contentX,
          contentY,
          contentW,
          contentH
        );
      } else if (afterDecoded) {
        blitScaledRgba(
          rgba,
          sheetW,
          sheetH,
          afterDecoded.rgba,
          afterDecoded.width,
          afterDecoded.height,
          contentX,
          contentY,
          contentW,
          contentH
        );
      } else {
        drawTextOnRgba(rgba, sheetW, sheetH, contentX + 16, contentY + 40, "NO RASTER CROP", MUTED_TEXT, 2);
      }

      tiles.push({
        commentId: entry.commentId,
        number: entry.number,
        sheetPath,
        beforeCropFilePath: entry.beforeCropFilePath,
        afterCropFilePath: entry.afterCropFilePath,
      });
    }

    const pngBuf = encodeRgbaToPng(rgba, sheetW, sheetH);
    fs.writeFileSync(sheetPath, pngBuf, { mode: 0o600 });
    sheetPaths.push(sheetPath);
  }

  return { sheetPaths, tiles };
}
