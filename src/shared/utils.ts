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
  maxWidth = 720,
  maxHeight = 4800
): { width: number; height: number } {
  const nw = Math.max(1, naturalWidth || 800);
  const nh = Math.max(1, naturalHeight || 600);
  // Scale by width with a generous vertical cap so long full-page screenshots keep
  // their real viewport proportions across desktop, tablet, and mobile resolutions.
  let scale = Math.min(1, maxWidth / nw, maxHeight / nh);
  // Never crush tall scrolling pages (e.g. 390x6500 mobile articles) into unreadable slivers.
  const minTallWidth = Math.min(nw, 320);
  if (nh > nw * 2 && nw * scale < minTallWidth) {
    scale = minTallWidth / nw;
  }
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
