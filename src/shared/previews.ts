import type { ItemRevision } from "./types.js";

// Allow extra height for full-page captures while bounding encoder and GPU memory.
export const PREVIEW_WIDTHS = [192, 480, 960];
export const PREVIEW_HEIGHT_RATIO = 6;

export function canvasImageUrl(rev: ItemRevision, width: number, height: number, pixelScale: number) {
  if (rev.mimeType !== "image/png" && rev.mimeType !== "image/jpeg") return rev.assetUrl;
  const source = Math.max(rev.naturalWidth, rev.naturalHeight / PREVIEW_HEIGHT_RATIO);
  const fit = Math.min(width / rev.naturalWidth, height / rev.naturalHeight);
  const required = source * fit * pixelScale;
  const tier = PREVIEW_WIDTHS.find((size) => size >= required);
  return tier && tier < source && rev.byteSize > 24 * 1024
    ? `${rev.assetUrl}?preview=${tier}`
    : rev.assetUrl;
}
