import type { CanvasItem, Section } from "../shared/types.js";
import { computeDisplaySize } from "../shared/utils.js";
import type { PinboardDB } from "./db.js";

const SECTION_PAD_X = 48;
const SECTION_PAD_TOP = 88;
const SECTION_PAD_BOTTOM = 48;
const CARD_CHROME_HEIGHT = 76; // header + caption spacing above/below image
const GAP_X = 56;
const GAP_Y = 72;
const SECTION_GAP_Y = 120;

export type LayoutMode = "column" | "row" | "grid" | "compare";

/**
 * Computes a clean next position for a newly added item on a page (inside a section or free canvas).
 *
 * Default behavior:
 * - Items sharing a `pairGroup` (e.g. Before/After or any related visuals grouped via `--group` / `group`)
 *   are placed horizontally side-by-side on the same row.
 * - Independent items stack vertically (one per row) so tall screens never wrap unpredictably.
 */
export function computeNextPlacement(
  db: PinboardDB,
  pageId: string,
  sectionId: string | null,
  itemWidth: number,
  _itemHeight: number,
  layout: LayoutMode = "column",
  pairGroup: string | null = null
): { x: number; y: number } {
  const items = db.listItems(pageId).filter((i) => (i.sectionId ?? null) === (sectionId ?? null));
  const section = sectionId ? db.getSection(sectionId) : null;

  const originX = section ? section.x + SECTION_PAD_X : 80;
  const originY = section ? section.y + SECTION_PAD_TOP : 80;

  if (items.length === 0) {
    return { x: originX, y: originY };
  }

  // If this item belongs to a horizontal group that already has items in this container,
  // place it immediately to the right of the rightmost item in that group, aligned on y.
  if (pairGroup) {
    const siblings = items.filter((i) => i.pairGroup === pairGroup);
    if (siblings.length > 0) {
      const maxRight = Math.max(...siblings.map((i) => i.x + i.width));
      const rowY = Math.min(...siblings.map((i) => i.y));
      return { x: maxRight + GAP_X, y: rowY };
    }
  }

  if (layout === "row") {
    const maxRight = Math.max(...items.map((i) => i.x + i.width));
    return { x: maxRight + GAP_X, y: originY };
  }

  if (layout === "grid") {
    const cols = itemWidth >= 560 ? 2 : 3;
    const maxRowWidth = originX + cols * (Math.max(itemWidth, 560) + GAP_X);
    const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
    const last = sorted[sorted.length - 1];
    const candidateX = last.x + last.width + GAP_X;
    if (candidateX + itemWidth <= maxRowWidth) {
      return { x: candidateX, y: last.y };
    }
  }

  // Default ("column" and first item of a "compare"/group row): stack cleanly below existing items
  const maxBottom = Math.max(...items.map((i) => i.y + i.height + CARD_CHROME_HEIGHT));
  return { x: originX, y: maxBottom + GAP_Y };
}

/**
 * Expands a section's bounding box to neatly enclose all of its child items.
 */
export function fitSectionBounds(db: PinboardDB, sectionId: string): Section | null {
  const section = db.getSection(sectionId);
  if (!section) return null;
  const items = db.listItems(section.pageId).filter((i) => i.sectionId === sectionId);
  if (items.length === 0) return section;

  const minX = Math.min(...items.map((i) => i.x));
  const minY = Math.min(...items.map((i) => i.y));
  const maxX = Math.max(...items.map((i) => i.x + i.width));
  const maxY = Math.max(...items.map((i) => i.y + i.height + CARD_CHROME_HEIGHT));

  const x = Math.min(section.x, minX - SECTION_PAD_X);
  const y = Math.min(section.y, minY - SECTION_PAD_TOP);
  const width = Math.max(480, maxX - x + SECTION_PAD_X);
  const height = Math.max(320, maxY - y + SECTION_PAD_BOTTOM);

  return db.updateSection(sectionId, {
    x,
    y,
    width,
    height,
    actor: "System",
    actorType: "ai",
  });
}

/**
 * Organizes a page vertically: unsectioned notes/items at the top, then each section stacked vertically.
 * Inside each container, unrelated items stack vertically (one per row), while items sharing a
 * `pairGroup` / `group` are placed side-by-side horizontally on a shared row.
 */
export function autoLayoutPage(db: PinboardDB, pageId: string, actor = "You", actorType: "human" | "ai" = "human"): void {
  const sections = db.listSections(pageId);
  const allItems = db.listItems(pageId);

  let cursorY = 80;
  const startX = 80;

  // 1. Unsectioned notes first, then unsectioned images
  const unsectioned = allItems.filter((i) => !i.sectionId);
  if (unsectioned.length > 0) {
    const notes = unsectioned.filter((i) => i.kind === "note");
    const images = unsectioned.filter((i) => i.kind !== "note");

    if (notes.length > 0) {
      let nx = startX;
      let rowMaxH = 0;
      for (const note of notes) {
        db.updateItem(note.id, { x: nx, y: cursorY, actor, actorType, silentHistory: true });
        nx += note.width + GAP_X;
        rowMaxH = Math.max(rowMaxH, note.height + 24);
      }
      cursorY += rowMaxH + GAP_Y;
    }

    if (images.length > 0) {
      cursorY = layoutItemGroup(db, images, startX, cursorY, actor, actorType) + SECTION_GAP_Y;
    }
  }

  // 2. Each section stacked vertically
  for (const sec of sections) {
    const secItems = allItems.filter((i) => i.sectionId === sec.id);
    const innerX = startX + SECTION_PAD_X;
    const innerY = cursorY + SECTION_PAD_TOP;

    if (secItems.length === 0) {
      db.updateSection(sec.id, {
        x: startX,
        y: cursorY,
        width: 960,
        height: 420,
        actor,
        actorType,
      });
      cursorY += 420 + SECTION_GAP_Y;
      continue;
    }

    const bottomY = layoutItemGroup(db, secItems, innerX, innerY, actor, actorType);
    const updatedItems = db.listItems(pageId).filter((i) => i.sectionId === sec.id);
    const maxRight = Math.max(...updatedItems.map((i) => i.x + i.width));
    const secWidth = Math.max(720, maxRight - startX + SECTION_PAD_X);
    const secHeight = Math.max(320, bottomY - cursorY + SECTION_PAD_BOTTOM);

    db.updateSection(sec.id, {
      x: startX,
      y: cursorY,
      width: secWidth,
      height: secHeight,
      actor,
      actorType,
    });

    cursorY += secHeight + SECTION_GAP_Y;
  }
}

function layoutItemGroup(
  db: PinboardDB,
  items: CanvasItem[],
  originX: number,
  originY: number,
  actor: string,
  actorType: "human" | "ai"
): number {
  // Group related items sharing a `pairGroup` side-by-side horizontally on one row;
  // stack every ungrouped item vertically on its own row.
  const groups = new Map<string, CanvasItem[]>();
  const rows: CanvasItem[][] = [];
  const emittedGroups = new Set<string>();

  for (const it of items) {
    if (it.pairGroup) {
      const list = groups.get(it.pairGroup) || [];
      list.push(it);
      groups.set(it.pairGroup, list);
    }
  }

  for (const it of items) {
    if (it.pairGroup) {
      if (!emittedGroups.has(it.pairGroup)) {
        emittedGroups.add(it.pairGroup);
        rows.push(groups.get(it.pairGroup)!);
      }
    } else {
      rows.push([it]);
    }
  }

  let y = originY;
  for (const row of rows) {
    let x = originX;
    let rowH = 0;
    for (const item of row) {
      let width = item.width;
      let height = item.height;
      if (item.kind === "image" && item.revisions.length > 0) {
        const curRev =
          item.revisions.find((r) => r.id === item.currentRevisionId) ||
          item.revisions[item.revisions.length - 1];
        if (curRev && curRev.naturalWidth > 0 && curRev.naturalHeight > 0) {
          const next = computeDisplaySize(curRev.naturalWidth, curRev.naturalHeight);
          width = next.width;
          height = next.height;
        }
      }
      db.updateItem(item.id, { x, y, width, height, actor, actorType, silentHistory: true });
      x += width + GAP_X;
      rowH = Math.max(rowH, height + CARD_CHROME_HEIGHT);
    }
    y += rowH + GAP_Y;
  }

  return Math.max(originY, y - GAP_Y);
}
