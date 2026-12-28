import path from "node:path";

interface ImageDimensions {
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
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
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

const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "mp71",
  "avc1",
  "hev1",
  "hvc1",
  "av01",
  "M4V ",
  "M4VH",
  "M4VP",
  "f4v ",
  "dash",
  "msdh",
  "msix",
  "cmfc",
  "3gp4",
  "3gp5",
  "3gp6",
  "3gp7",
]);

interface IsoBox {
  type: string;
  bodyStart: number;
  boxEnd: number;
}

function readIsoBox(buffer: Buffer, offset: number, end: number): IsoBox | null {
  if (offset + 8 > end) return null;
  const rawSize = buffer.readUInt32BE(offset);
  const type = buffer.toString("ascii", offset + 4, offset + 8);
  let headerSize = 8;
  let size = rawSize;

  if (rawSize === 1) {
    if (offset + 16 > end) return null;
    const big = buffer.readBigUInt64BE(offset + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(big);
    headerSize = 16;
  } else if (rawSize === 0) {
    size = end - offset;
  }

  if (size < headerSize || offset + size > end) return null;
  return { type, bodyStart: offset + headerSize, boxEnd: offset + size };
}

function isAvifBuffer(buffer: Buffer): boolean {
  if (buffer.length < 16) return false;
  const first = readIsoBox(buffer, 0, buffer.length);
  if (first?.type !== "ftyp" || first.boxEnd - first.bodyStart < 8) return false;
  const brands = buffer.toString("ascii", first.bodyStart, first.boxEnd);
  return brands.includes("avif") || brands.includes("avis");
}

function isMp4Buffer(buffer: Buffer): boolean {
  if (buffer.length < 16) return false;
  const first = readIsoBox(buffer, 0, buffer.length);
  if (first?.type !== "ftyp" || first.boxEnd - first.bodyStart < 8) return false;
  const majorBrand = buffer.toString("ascii", first.bodyStart, first.bodyStart + 4);
  if (MP4_BRANDS.has(majorBrand)) return true;
  for (let pos = first.bodyStart + 8; pos + 4 <= first.boxEnd; pos += 4) {
    const compat = buffer.toString("ascii", pos, pos + 4);
    if (MP4_BRANDS.has(compat)) return true;
  }
  return false;
}

function parseStsdVisualDimensions(
  buffer: Buffer,
  start: number,
  end: number
): { width: number; height: number } | null {
  if (end - start < 8) return null;
  const entryCount = buffer.readUInt32BE(start + 4);
  let offset = start + 8;
  for (let i = 0; i < entryCount && offset + 8 <= end; i++) {
    const entry = readIsoBox(buffer, offset, end);
    if (!entry) break;
    // VisualSampleEntry: 6 reserved + 2 data_ref_idx + 16 pre_defined/reserved + 2 width + 2 height
    if (entry.boxEnd - entry.bodyStart >= 28) {
      const width = buffer.readUInt16BE(entry.bodyStart + 24);
      const height = buffer.readUInt16BE(entry.bodyStart + 26);
      if (width > 0 && height > 0) {
        return { width, height };
      }
    }
    offset = entry.boxEnd;
  }
  return null;
}

function parseTrakVideoDimensions(
  buffer: Buffer,
  start: number,
  end: number
): { width: number; height: number; isExplicitVideo: boolean } | null {
  let handlerType: string | null = null;
  let tkhdDims: { width: number; height: number } | null = null;
  let stsdDims: { width: number; height: number } | null = null;
  let isRotated90 = false;

  let offset = start;
  while (offset + 8 <= end) {
    const box = readIsoBox(buffer, offset, end);
    if (!box) break;

    if (box.type === "tkhd" && box.boxEnd - box.bodyStart >= 4) {
      const version = buffer[box.bodyStart];
      const matrixOff = version === 1 ? box.bodyStart + 52 : box.bodyStart + 40;
      const widthOff = version === 1 ? box.bodyStart + 88 : box.bodyStart + 76;
      const heightOff = widthOff + 4;
      if ((version === 0 || version === 1) && heightOff + 4 <= box.boxEnd) {
        const a = buffer.readInt32BE(matrixOff);
        const b = buffer.readInt32BE(matrixOff + 4);
        const c = buffer.readInt32BE(matrixOff + 12);
        const d = buffer.readInt32BE(matrixOff + 16);
        isRotated90 = Math.abs(b) > Math.abs(a) && Math.abs(c) > Math.abs(d);

        const width = Math.round(buffer.readUInt32BE(widthOff) / 65536);
        const height = Math.round(buffer.readUInt32BE(heightOff) / 65536);
        if (width > 0 && height > 0) {
          tkhdDims = { width, height };
        }
      }
    } else if (box.type === "mdia") {
      let mOff = box.bodyStart;
      while (mOff + 8 <= box.boxEnd) {
        const mBox = readIsoBox(buffer, mOff, box.boxEnd);
        if (!mBox) break;
        if (mBox.type === "hdlr" && mBox.boxEnd - mBox.bodyStart >= 12) {
          handlerType = buffer.toString("ascii", mBox.bodyStart + 8, mBox.bodyStart + 12);
        } else if (mBox.type === "minf") {
          let minfOff = mBox.bodyStart;
          while (minfOff + 8 <= mBox.boxEnd) {
            const minfBox = readIsoBox(buffer, minfOff, mBox.boxEnd);
            if (!minfBox) break;
            if (minfBox.type === "stbl") {
              let stblOff = minfBox.bodyStart;
              while (stblOff + 8 <= minfBox.boxEnd) {
                const stblBox = readIsoBox(buffer, stblOff, minfBox.boxEnd);
                if (!stblBox) break;
                if (stblBox.type === "stsd") {
                  stsdDims = parseStsdVisualDimensions(buffer, stblBox.bodyStart, stblBox.boxEnd);
                }
                stblOff = stblBox.boxEnd;
              }
            }
            minfOff = minfBox.boxEnd;
          }
        }
        mOff = mBox.boxEnd;
      }
    }

    offset = box.boxEnd;
  }

  if (handlerType !== null && handlerType !== "vide") {
    return null;
  }

  const rawDims = tkhdDims ?? stsdDims;
  if (!rawDims) return null;
  const width = isRotated90 ? rawDims.height : rawDims.width;
  const height = isRotated90 ? rawDims.width : rawDims.height;
  if (width < 1 || height < 1 || width > 65535 || height > 65535) {
    return null;
  }
  return { width, height, isExplicitVideo: handlerType === "vide" };
}

function parseMp4Dimensions(buffer: Buffer): { width: number; height: number } | null {
  let offset = 0;
  let fallbackDims: { width: number; height: number } | null = null;

  while (offset + 8 <= buffer.length) {
    const box = readIsoBox(buffer, offset, buffer.length);
    if (!box) break;

    if (box.type === "moov") {
      let childOff = box.bodyStart;
      while (childOff + 8 <= box.boxEnd) {
        const child = readIsoBox(buffer, childOff, box.boxEnd);
        if (!child) break;
        if (child.type === "trak") {
          const trakDims = parseTrakVideoDimensions(buffer, child.bodyStart, child.boxEnd);
          if (trakDims) {
            if (trakDims.isExplicitVideo) {
              return { width: trakDims.width, height: trakDims.height };
            }
            if (!fallbackDims) {
              fallbackDims = { width: trakDims.width, height: trakDims.height };
            }
          }
        }
        childOff = child.boxEnd;
      }
    }

    offset = box.boxEnd;
  }

  return fallbackDims;
}

function readEbmlId(buffer: Buffer, offset: number, end: number): { id: number; length: number } | null {
  if (offset >= end) return null;
  const first = buffer[offset];
  if (first < 0x10) return null; // EBML element IDs are 1..4 bytes
  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && length < 4) {
    mask >>= 1;
    length++;
  }
  if (offset + length > end) return null;
  let id = 0;
  for (let i = 0; i < length; i++) {
    id = id * 256 + buffer[offset + i];
  }
  return { id, length };
}

function readEbmlSize(
  buffer: Buffer,
  offset: number,
  end: number
): { size: number | null; unknown: boolean; length: number } | null {
  if (offset >= end) return null;
  const first = buffer[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && length < 8) {
    mask >>= 1;
    length++;
  }
  if ((first & mask) === 0 || offset + length > end) return null;
  const firstData = first & (mask - 1);
  let allOnes = firstData === mask - 1;
  let val = BigInt(firstData);
  for (let i = 1; i < length; i++) {
    const b = buffer[offset + i];
    if (b !== 0xff) allOnes = false;
    val = (val << 8n) | BigInt(b);
  }
  if (allOnes) {
    return { size: null, unknown: true, length };
  }
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { size: Number(val), unknown: false, length };
}

function readEbmlUint(buffer: Buffer, start: number, end: number): number | null {
  const len = end - start;
  if (len < 1 || len > 8 || end > buffer.length) return null;
  let val = 0n;
  for (let i = start; i < end; i++) {
    val = (val << 8n) | BigInt(buffer[i]);
  }
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(val);
}

function isEbmlBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  );
}

function parseWebmVideoElement(
  buffer: Buffer,
  start: number,
  end: number
): { width: number; height: number } | null {
  let pixelWidth = 0;
  let pixelHeight = 0;
  let offset = start;

  while (offset < end) {
    const idInfo = readEbmlId(buffer, offset, end);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(buffer, offset + idInfo.length, end);
    if (!sizeInfo || sizeInfo.unknown || sizeInfo.size === null) break;
    const dataStart = offset + idInfo.length + sizeInfo.length;
    const dataEnd = dataStart + sizeInfo.size;
    if (dataEnd > end) break;

    if (idInfo.id === 0xb0) {
      const w = readEbmlUint(buffer, dataStart, dataEnd);
      if (w !== null) pixelWidth = w;
    } else if (idInfo.id === 0xba) {
      const h = readEbmlUint(buffer, dataStart, dataEnd);
      if (h !== null) pixelHeight = h;
    }

    offset = dataEnd;
  }

  if (pixelWidth > 0 && pixelHeight > 0 && pixelWidth <= 65535 && pixelHeight <= 65535) {
    return { width: pixelWidth, height: pixelHeight };
  }
  return null;
}

function parseWebmDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (!isEbmlBuffer(buffer)) return null;

  // Validate EBML header element (0x1A45DFA3) and optional DocType (0x4282)
  const ebmlSize = readEbmlSize(buffer, 4, buffer.length);
  if (!ebmlSize || ebmlSize.unknown || ebmlSize.size === null) return null;
  const ebmlDataStart = 4 + ebmlSize.length;
  const ebmlEnd = ebmlDataStart + ebmlSize.size;
  if (ebmlEnd > buffer.length) return null;

  let hdrOff = ebmlDataStart;
  while (hdrOff < ebmlEnd) {
    const idInfo = readEbmlId(buffer, hdrOff, ebmlEnd);
    if (!idInfo) return null;
    const sizeInfo = readEbmlSize(buffer, hdrOff + idInfo.length, ebmlEnd);
    if (!sizeInfo || sizeInfo.unknown || sizeInfo.size === null) return null;
    const dataStart = hdrOff + idInfo.length + sizeInfo.length;
    const dataEnd = dataStart + sizeInfo.size;
    if (dataEnd > ebmlEnd) return null;

    if (idInfo.id === 0x4282) {
      const docType = buffer.toString("ascii", dataStart, dataEnd).replace(/\0+$/, "").toLowerCase();
      if (docType !== "webm") return null;
    }
    hdrOff = dataEnd;
  }

  // Scan top-level elements for Segment (0x18538067) -> Tracks (0x1654AE6B) -> TrackEntry (0xAE) -> Video (0xE0)
  let topOff = ebmlEnd;
  while (topOff < buffer.length) {
    const idInfo = readEbmlId(buffer, topOff, buffer.length);
    if (!idInfo) break;
    const sizeInfo = readEbmlSize(buffer, topOff + idInfo.length, buffer.length);
    if (!sizeInfo) break;
    const dataStart = topOff + idInfo.length + sizeInfo.length;
    const dataEnd = sizeInfo.unknown ? buffer.length : dataStart + (sizeInfo.size ?? 0);
    if (dataEnd > buffer.length) break;

    if (idInfo.id === 0x18538067) {
      let segOff = dataStart;
      while (segOff < dataEnd) {
        const segChildId = readEbmlId(buffer, segOff, dataEnd);
        if (!segChildId) break;
        const segChildSize = readEbmlSize(buffer, segOff + segChildId.length, dataEnd);
        if (!segChildSize) break;
        const childStart = segOff + segChildId.length + segChildSize.length;
        const childEnd = segChildSize.unknown ? dataEnd : childStart + (segChildSize.size ?? 0);
        if (childEnd > dataEnd) break;

        if (segChildId.id === 0x1654ae6b) {
          let trkOff = childStart;
          while (trkOff < childEnd) {
            const trkId = readEbmlId(buffer, trkOff, childEnd);
            if (!trkId) break;
            const trkSize = readEbmlSize(buffer, trkOff + trkId.length, childEnd);
            if (!trkSize || trkSize.unknown || trkSize.size === null) break;
            const entryStart = trkOff + trkId.length + trkSize.length;
            const entryEnd = entryStart + trkSize.size;
            if (entryEnd > childEnd) break;

            if (trkId.id === 0xae) {
              let trackType: number | null = null;
              let videoRange: { start: number; end: number } | null = null;
              let eOff = entryStart;
              while (eOff < entryEnd) {
                const fId = readEbmlId(buffer, eOff, entryEnd);
                if (!fId) break;
                const fSize = readEbmlSize(buffer, eOff + fId.length, entryEnd);
                if (!fSize || fSize.unknown || fSize.size === null) break;
                const fStart = eOff + fId.length + fSize.length;
                const fEnd = fStart + fSize.size;
                if (fEnd > entryEnd) break;

                if (fId.id === 0x83) {
                  trackType = readEbmlUint(buffer, fStart, fEnd);
                } else if (fId.id === 0xe0) {
                  videoRange = { start: fStart, end: fEnd };
                }
                eOff = fEnd;
              }

              if (videoRange && (trackType === null || trackType === 1)) {
                const dims = parseWebmVideoElement(buffer, videoRange.start, videoRange.end);
                if (dims) return dims;
              }
            }
            trkOff = entryEnd;
          }
        }

        if (segChildSize.unknown) break;
        segOff = childEnd;
      }
    }

    if (sizeInfo.unknown) break;
    topOff = dataEnd;
  }

  return null;
}

/**
 * Pure-JS strict media validator & dimension parser for PNG, JPEG, GIF, WebP, AVIF, SVG, MP4, and WebM.
 * Rejects plain text or unrecognized/corrupt binary formats instead of falling back silently.
 */
export function parseImageMetadata(buffer: Buffer, filename?: string): ImageDimensions {
  if (!buffer || buffer.length < 4) {
    throw new Error(`Invalid or empty media file${filename ? `: ${filename}` : ""}`);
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

  // MP4: ISOBMFF ftyp + moov -> trak -> tkhd/stsd video dimensions
  if (isMp4Buffer(buffer)) {
    const dims = parseMp4Dimensions(buffer);
    if (dims) {
      return { width: dims.width, height: dims.height, mimeType: "video/mp4", ext: ".mp4" };
    }
    throw new Error(`Could not determine MP4 video dimensions${filename ? ` for ${filename}` : ""}`);
  }

  // WebM: EBML header (0x1A45DFA3) + Segment -> Tracks -> Video PixelWidth/PixelHeight
  if (isEbmlBuffer(buffer)) {
    const dims = parseWebmDimensions(buffer);
    if (dims) {
      return { width: dims.width, height: dims.height, mimeType: "video/webm", ext: ".webm" };
    }
    throw new Error(`Invalid or unsupported WebM video file${filename ? `: ${filename}` : ""}`);
  }

  // JPEG: SOI + scan APP1 EXIF orientation & SOF markers
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let orientation = 1;
    let width = 0;
    let height = 0;
    let offset = 2;
    while (offset + 2 <= buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buffer.length && buffer[offset] === 0xff) offset++;
      if (offset >= buffer.length) break;
      const marker = buffer[offset++];
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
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
        const h = buffer.readUInt16BE(offset + 3);
        const w = buffer.readUInt16BE(offset + 5);
        if (w > 0 && h > 0) {
          width = w;
          height = h;
          break;
        }
      }
      if (segLen < 2 || offset + segLen > buffer.length) break;

      if (marker === 0xe1 && segLen >= 16) {
        // APP1 EXIF Orientation tag (0x0112)
        const exifStart = offset + 2;
        if (buffer.toString("ascii", exifStart, exifStart + 6) === "Exif\0\0") {
          const tiffStart = exifStart + 6;
          const segEnd = offset + segLen;
          if (tiffStart + 8 <= segEnd) {
            const byteOrder = buffer.toString("ascii", tiffStart, tiffStart + 2);
            const le = byteOrder === "II";
            const be = byteOrder === "MM";
            if (le || be) {
              const readU16 = (pos: number) => (le ? buffer.readUInt16LE(pos) : buffer.readUInt16BE(pos));
              const readU32 = (pos: number) => (le ? buffer.readUInt32LE(pos) : buffer.readUInt32BE(pos));
              const ifdOffset = readU32(tiffStart + 4);
              const ifdPos = tiffStart + ifdOffset;
              if (ifdPos >= tiffStart && ifdPos + 2 <= segEnd) {
                const entryCount = readU16(ifdPos);
                for (let i = 0; i < entryCount; i++) {
                  const ePos = ifdPos + 2 + i * 12;
                  if (ePos + 12 > segEnd) break;
                  if (readU16(ePos) === 0x0112 && readU16(ePos + 2) === 3) {
                    const val = readU16(ePos + 8);
                    if (val >= 1 && val <= 8) orientation = val;
                    break;
                  }
                }
              }
            }
          }
        }
      }
      offset += segLen;
    }
    if (width > 0 && height > 0) {
      const swap = orientation >= 5 && orientation <= 8;
      return {
        width: swap ? height : width,
        height: swap ? width : height,
        mimeType: "image/jpeg",
        ext: ".jpg",
      };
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
    `Unsupported or invalid image/video file${filename ? ` "${filename}"` : ""}. Supported formats: PNG, JPEG, GIF, WebP, AVIF, SVG, MP4, WebM.`
  );
}
