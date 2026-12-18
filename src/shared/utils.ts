export function slugify(input: string): string {
  const s = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "untitled";
}

export function computeDisplaySize(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth = 720
): { width: number; height: number } {
  const nw = Math.max(1, naturalWidth || 800);
  const nh = Math.max(1, naturalHeight || 600);
  // Scale by width so tall full-page screenshots keep their true viewport width
  // rather than shrinking into narrow strips just because the page is long.
  let scale = Math.min(1, maxWidth / nw);
  // Keep very small icons legible without distorting panoramic/wide aspect ratios
  if (nw * scale < 180 && nh * scale < 120) {
    scale = Math.max(scale, Math.min(180 / nw, 120 / nh));
  }
  return {
    width: Math.max(1, Math.round(nw * scale)),
    height: Math.max(1, Math.round(nh * scale)),
  };
}

export function buildPagePath(projectSlug: string, pagePath?: string | null): string {
  const base = `/p/${encodeURIComponent(projectSlug)}`;
  if (!pagePath) return base;
  const encodedSegments = pagePath
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  return encodedSegments ? `${base}/${encodedSegments}` : base;
}
