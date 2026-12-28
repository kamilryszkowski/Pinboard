import type { CanvasItem, ItemRevision, Section } from "../../shared/types.js";

export const MIN_ZOOM = 0.08;
export const MAX_ZOOM = 6;
export const CARD_HEADER_OFFSET = 32;
export const COMPARE_GAP = 20;
export const COMPARE_SUBHEADER_OFFSET = 30;

export interface ItemDisplayGeom {
  x: number;
  y: number;
  width: number;
  height: number;
  isCompare: boolean;
  beforeH: number;
  afterH: number;
}

export interface SectionDisplayGeom {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayLayout {
  items: Map<string, ItemDisplayGeom>;
  sections: Map<string, SectionDisplayGeom>;
}

export interface ResolvedRevisions {
  latest: ItemRevision | undefined;
  beforeRev: ItemRevision | undefined;
  afterRev: ItemRevision | undefined;
  isCompare: boolean;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function formatKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getLatestRevision(item: CanvasItem): ItemRevision | undefined {
  return item.revisions[item.revisions.length - 1];
}

export function getRevisionHeight(
  itemWidth: number,
  rev: ItemRevision | undefined,
  fallbackHeight: number
): number {
  if (rev && rev.naturalWidth > 0 && rev.naturalHeight > 0) {
    return Math.max(1, Math.round(itemWidth * (rev.naturalHeight / rev.naturalWidth)));
  }
  return fallbackHeight;
}

export function formatRevisionOption(r: ItemRevision, item: CanvasItem): string {
  const len = item.revisions.length;
  const isLatest = r.id === item.revisions[len - 1]?.id;
  const isPrev = len > 1 && r.id === item.revisions[len - 2]?.id;
  const labelPart = r.label ? ` · ${r.label}` : "";
  const commitPart = r.commitSha ? ` (${r.commitSha.slice(0, 7)})` : "";
  if (isLatest) return `Latest · v${r.version}${labelPart}${commitPart}`;
  if (isPrev) return `Prev · v${r.version}${labelPart}${commitPart}`;
  return `v${r.version}${labelPart}${commitPart}`;
}

export function resolveItemRevisions(
  item: CanvasItem,
  compareMode: boolean,
  beforeRevisionOverrides: Record<string, string>,
  viewRevisionOverrides: Record<string, string>
): ResolvedRevisions {
  const latest = getLatestRevision(item);
  const viewId = viewRevisionOverrides[item.id];
  const afterRev = (viewId && item.revisions.find((r) => r.id === viewId)) || latest;
  const afterIdx = afterRev ? item.revisions.findIndex((r) => r.id === afterRev.id) : -1;
  const defaultBefore =
    item.revisions.length > 1 ? item.revisions[afterIdx > 0 ? afterIdx - 1 : 0] : undefined;
  const beforeId = beforeRevisionOverrides[item.id];
  const beforeRev = (beforeId && item.revisions.find((r) => r.id === beforeId)) || defaultBefore;
  const isCompare =
    compareMode && item.kind === "image" && item.revisions.length > 1 && !!beforeRev && !!afterRev;
  return { latest, beforeRev, afterRev, isCompare };
}

/**
 * Pure render-time display geometry:
 * 1. Horizontal: when side-by-side compare is ON, expanded multi-revision cards shift sibling
 *    cards to their right on the same row and widen enclosing sections cleanly.
 * 2. Vertical: when a card's displayed revision is shorter or taller than its stored height,
 *    pull up or push down subsequent rows and stacked sections without overlaps or DB mutation.
 */
export function computeDisplayLayout(
  items: CanvasItem[],
  sections: Section[],
  resolveRevisions: (item: CanvasItem) => ResolvedRevisions
): DisplayLayout {
  const CARD_CHROME_H = 76;
  const MIN_ROW_GAP = 44;
  const MIN_COL_GAP = 36;
  const SECTION_PAD_X = 48;
  const SECTION_PAD_BOTTOM = 48;
  const MIN_SECTION_GAP = 48;

  const itemGeom = new Map<string, ItemDisplayGeom>();
  const sectionGeom = new Map<string, SectionDisplayGeom>();

  const layoutBucket = (bucket: CanvasItem[], containerShiftX: number, containerShiftY: number) => {
    const sorted = [...bucket].sort((a, b) => a.y - b.y || a.x - b.x);
    const rows: CanvasItem[][] = [];
    for (const it of sorted) {
      const lastRow = rows[rows.length - 1];
      if (lastRow && Math.abs(it.y - lastRow[0].y) <= 80) {
        lastRow.push(it);
      } else {
        rows.push([it]);
      }
    }

    let rowShiftY = 0;
    let prevRowDisplayBottom: number | null = null;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;

    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      let shiftX = 0;
      let prevRight: number | null = null;
      let rowBaselineH = 0;
      let rowDisplayedH = 0;
      let thisRowDisplayBottom = -Infinity;

      let rowMinY = Infinity;
      for (const it of row) rowMinY = Math.min(rowMinY, it.y);
      let effectiveRowShiftY = rowShiftY;
      if (prevRowDisplayBottom !== null) {
        const minTop = prevRowDisplayBottom + MIN_ROW_GAP;
        const projectedTop = rowMinY + containerShiftY + effectiveRowShiftY;
        if (projectedTop < minTop) {
          effectiveRowShiftY += minTop - projectedTop;
        }
      }

      for (const it of row) {
        let displayX = it.x + containerShiftX + shiftX;
        const displayY = it.y + containerShiftY + effectiveRowShiftY;

        if (prevRight !== null && displayX < prevRight + MIN_COL_GAP) {
          const bumpX = prevRight + MIN_COL_GAP - displayX;
          shiftX += bumpX;
          displayX += bumpX;
        }

        if (it.kind !== "image") {
          itemGeom.set(it.id, {
            x: displayX,
            y: displayY,
            width: it.width,
            height: it.height,
            isCompare: false,
            beforeH: it.height,
            afterH: it.height,
          });
          rowBaselineH = Math.max(rowBaselineH, it.height);
          rowDisplayedH = Math.max(rowDisplayedH, it.height);
          prevRight = displayX + it.width;
          maxRight = Math.max(maxRight, prevRight);
          const cardBottom = displayY + it.height + 24;
          thisRowDisplayBottom = Math.max(thisRowDisplayBottom, cardBottom);
          maxBottom = Math.max(maxBottom, cardBottom);
          continue;
        }

        const { beforeRev, afterRev, isCompare } = resolveRevisions(it);
        const baselineH = it.height;
        const beforeH = getRevisionHeight(it.width, beforeRev, it.height);
        const afterH = getRevisionHeight(it.width, afterRev, it.height);
        const displayW = isCompare ? it.width * 2 + COMPARE_GAP : it.width;
        const displayH = isCompare
          ? Math.max(beforeH, afterH) + COMPARE_SUBHEADER_OFFSET
          : afterH;

        itemGeom.set(it.id, {
          x: displayX,
          y: displayY,
          width: displayW,
          height: displayH,
          isCompare,
          beforeH,
          afterH,
        });

        rowBaselineH = Math.max(rowBaselineH, baselineH);
        rowDisplayedH = Math.max(rowDisplayedH, displayH);
        prevRight = displayX + displayW;
        maxRight = Math.max(maxRight, prevRight);
        const cardBottom = displayY + displayH + CARD_CHROME_H;
        thisRowDisplayBottom = Math.max(thisRowDisplayBottom, cardBottom);
        maxBottom = Math.max(maxBottom, cardBottom);

        if (isCompare) {
          shiftX += it.width + COMPARE_GAP;
        }
      }

      prevRowDisplayBottom = thisRowDisplayBottom;
      rowShiftY += rowDisplayedH - rowBaselineH;
    }

    return { maxRight, maxBottom };
  };

  // 1. Root (unsectioned) items
  const rootItems = items.filter((it) => !it.sectionId);
  if (rootItems.length > 0) {
    layoutBucket(rootItems, 0, 0);
  }

  // 2. Phase 1: Vertical placement & per-section content sizing (top-to-bottom)
  //    Compute every section's final displayY, displayW, and displayH first so
  //    compare-mode width expansions in lower sections (e.g., [[A, B], [C]] where C is tall
  //    and B expands) are fully known before positioning columns to their right.
  const topDownSections = [...sections].sort((a, b) => a.y - b.y || a.x - b.x);
  const vPlaced: Array<{
    sec: Section;
    secItems: CanvasItem[];
    storedX: number;
    storedY: number;
    storedRight: number;
    storedBottom: number;
    displayY: number;
    displayW: number;
    displayH: number;
    displayBottom: number;
  }> = [];

  for (const sec of topDownSections) {
    let secDisplayY = sec.y;

    for (const rootIt of rootItems) {
      const rg = itemGeom.get(rootIt.id);
      if (!rg) continue;
      const horizOverlap = rg.x < sec.x + sec.width - 10 && rg.x + rg.width > sec.x + 10;
      if (horizOverlap && rootIt.y < sec.y) {
        const rootBottom = rg.y + rg.height + (rootIt.kind === "image" ? CARD_CHROME_H : 24);
        secDisplayY = Math.max(secDisplayY, rootBottom + MIN_SECTION_GAP);
      }
    }

    let pulledY: number | null = null;
    let minFloorY = -Infinity;
    for (const p of vPlaced) {
      const horizOverlap = sec.x < p.storedRight - 10 && sec.x + sec.width > p.storedX + 10;
      if (horizOverlap && sec.y >= p.storedY) {
        const origGap = sec.y - p.storedBottom;
        if (origGap >= -20) {
          const candidate = p.displayBottom + Math.max(MIN_SECTION_GAP, origGap);
          pulledY = pulledY === null ? candidate : Math.max(pulledY, candidate);
        }
        minFloorY = Math.max(minFloorY, p.displayBottom + MIN_SECTION_GAP);
      }
    }
    if (pulledY !== null) {
      secDisplayY = Math.max(pulledY, minFloorY);
    } else if (minFloorY > secDisplayY) {
      secDisplayY = minFloorY;
    }

    const secShiftY = secDisplayY - sec.y;
    const secItems = items.filter((it) => it.sectionId === sec.id);

    let displayW = sec.width;
    let displayH = sec.height;
    if (secItems.length > 0) {
      const { maxRight, maxBottom } = layoutBucket(secItems, 0, secShiftY);
      const needsWidthExpand = maxRight > sec.x + sec.width;
      const needsHeightExpand = maxBottom > secDisplayY + sec.height;
      displayW = needsWidthExpand
        ? Math.max(sec.width, maxRight - sec.x + SECTION_PAD_X)
        : sec.width;
      displayH = needsHeightExpand
        ? Math.max(sec.height, maxBottom - secDisplayY + SECTION_PAD_BOTTOM)
        : sec.height;
    }

    vPlaced.push({
      sec,
      secItems,
      storedX: sec.x,
      storedY: sec.y,
      storedRight: sec.x + sec.width,
      storedBottom: sec.y + sec.height,
      displayY: secDisplayY,
      displayW,
      displayH,
      displayBottom: secDisplayY + displayH,
    });
  }

  // 3. Phase 2: Horizontal column-shift resolution (left-to-right)
  //    Shift right-hand sections (and their child items) clear of ANY left-hand section
  //    whose expanded width overlaps their final vertical span.
  const leftRightSections = [...vPlaced].sort((a, b) => a.storedX - b.storedX || a.displayY - b.displayY);
  const hPlaced: Array<{
    storedRight: number;
    displayY: number;
    displayBottom: number;
    displayRight: number;
  }> = [];

  for (const entry of leftRightSections) {
    let secDisplayX = entry.storedX;
    for (const p of hPlaced) {
      const vertOverlap =
        entry.displayY < p.displayBottom - 10 && entry.displayBottom > p.displayY + 10;
      if (vertOverlap && entry.storedX >= p.storedRight - 20) {
        const origGapX = Math.max(MIN_SECTION_GAP, entry.storedX - p.storedRight);
        secDisplayX = Math.max(secDisplayX, p.displayRight + origGapX);
      }
    }

    const deltaX = secDisplayX - entry.storedX;
    if (deltaX !== 0) {
      for (const it of entry.secItems) {
        const ig = itemGeom.get(it.id);
        if (ig) ig.x += deltaX;
      }
    }

    sectionGeom.set(entry.sec.id, {
      x: secDisplayX,
      y: entry.displayY,
      width: entry.displayW,
      height: entry.displayH,
    });
    hPlaced.push({
      storedRight: entry.storedRight,
      displayY: entry.displayY,
      displayBottom: entry.displayBottom,
      displayRight: secDisplayX + entry.displayW,
    });
  }

  return { items: itemGeom, sections: sectionGeom };
}
