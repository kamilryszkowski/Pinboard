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

export function isVideoMimeType(mimeType?: string | null): boolean {
  if (!mimeType) return false;
  const clean = mimeType.split(";")[0].trim().toLowerCase();
  return clean === "video/mp4" || clean === "video/webm" || clean.startsWith("video/");
}

export function formatVideoTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function formatVideoTimestampPrefix(seconds: number): string {
  return `[${formatVideoTime(seconds)}] `;
}

export function parseByteRange(
  rangeHeader: string,
  totalSize: number
): { kind: "ok"; start: number; end: number } | { kind: "unsatisfiable" } {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || totalSize <= 0) {
    return { kind: "unsatisfiable" };
  }
  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") {
    return { kind: "unsatisfiable" };
  }

  if (startStr === "") {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { kind: "unsatisfiable" };
    }
    return {
      kind: "ok",
      start: Math.max(0, totalSize - suffix),
      end: totalSize - 1,
    };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: "unsatisfiable" };
  }

  if (endStr === "") {
    return { kind: "ok", start, end: totalSize - 1 };
  }

  const parsedEnd = Number(endStr);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: "unsatisfiable" };
  }

  return {
    kind: "ok",
    start,
    end: Math.min(parsedEnd, totalSize - 1),
  };
}

export function validatePublicUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Public URL cannot be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid public URL "${raw}": must be a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid public URL "${raw}": protocol must be http: or https:`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid public URL "${raw}": query parameters and hash fragments are not allowed`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid public URL "${raw}": embedded credentials are not allowed`);
  }
  // Strip trailing slash(es) from pathname while keeping non-root base paths intact
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}
