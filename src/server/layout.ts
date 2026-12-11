import type { CanvasItem, Section } from "../shared/types.js";
import type { PinboardDB } from "./db.js";

const SECTION_PAD_X = 48;
const SECTION_PAD_TOP = 88;
const SECTION_PAD_BOTTOM = 48;
const CARD_CHROME_HEIGHT = 76; // header + caption spacing above/below image
const GAP_X = 56;
const GAP_Y = 72;
const SECTION_GAP_Y = 120;

export type LayoutMode = "grid" | "row" | "column" | "compare";

/**
 * Computes a clean next position for a newly added item on a page (inside a section or free canvas).
 */
export function computeNextPlacement(
  db: PinboardDB,
  pageId: string,
  sectionId: string | null,
  itemWidth: number,
  itemHeight: number,
  layout: LayoutMode = "grid"
): { x: number; y: number } {
  const items = db.listItems(pageId).filter((i) => (i.sectionId ?? null) === (sectionId ?? null));
  const section = sectionId ? db.getSection(sectionId) : null;

  const originX = section ? section.x + SECTION_PAD_X : 80;
  const originY = section ? section.y + SECTION_PAD_TOP : 80;

  if (items.length === 0) {
    return { x: originX, y: originY };
  }

  if (layout === "column") {
    const maxBottom = Math.max(...items.map((i) => i.y + i.height + CARD_CHROME_HEIGHT));
    return { x: originX, y: maxBottom + GAP_Y };
  }

  if (layout === "row") {
    const maxRight = Math.max(...items.map((i) => i.x + i.width));
    return { x: maxRight + GAP_X, y: originY };
  }

  // Default grid: 2 columns for wide items (>= 560px), 3 columns for smaller items
  const cols = layout === "compare" ? 2 : itemWidth >= 560 ? 2 : 3;
  const maxRowWidth = originX + cols * (Math.max(itemWidth, 560) + GAP_X);

  // Find last row items
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const last = sorted[sorted.length - 1];
  const candidateX = last.x + last.width + GAP_X;

  if (candidateX + itemWidth <= maxRowWidth) {
    return { x: candidateX, y: last.y };
  }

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
 * Tidy auto-layout for an entire page: lays out unsectioned notes/items at the top,
 * then stacks each section vertically with clean grid/compare rows inside.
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
  // Group paired items (e.g., Before + After) side-by-side on their own row!
  const pairGroups = new Map<string, CanvasItem[]>();
  const orderedBlocks: Array<{ type: "pair"; items: CanvasItem[] } | { type: "single"; item: CanvasItem }> = [];
  const emittedPairs = new Set<string>();

  for (const it of items) {
    if (it.pairGroup) {
      const list = pairGroups.get(it.pairGroup) || [];
      list.push(it);
      pairGroups.set(it.pairGroup, list);
    }
  }

  for (const it of items) {
    if (it.pairGroup) {
      if (!emittedPairs.has(it.pairGroup)) {
        emittedPairs.add(it.pairGroup);
        orderedBlocks.push({ type: "pair", items: pairGroups.get(it.pairGroup)! });
      }
    } else {
      orderedBlocks.push({ type: "single", item: it });
    }
  }

  let y = originY;
  let pendingSingles: CanvasItem[] = [];

  const flushSingles = () => {
    if (!pendingSingles.length) return;
    const avgWidth = pendingSingles.reduce((s, i) => s + i.width, 0) / pendingSingles.length;
    const cols = avgWidth >= 560 ? 2 : 3;
    for (let i = 0; i < pendingSingles.length; i += cols) {
      const row = pendingSingles.slice(i, i + cols);
      let x = originX;
      let rowH = 0;
      for (const item of row) {
        db.updateItem(item.id, { x, y, actor, actorType, silentHistory: true });
        x += item.width + GAP_X;
        rowH = Math.max(rowH, item.height + CARD_CHROME_HEIGHT);
      }
      y += rowH + GAP_Y;
    }
    pendingSingles = [];
  };

  for (const block of orderedBlocks) {
    if (block.type === "single") {
      pendingSingles.push(block.item);
    } else {
      flushSingles();
      let x = originX;
      let rowH = 0;
      for (const item of block.items) {
        db.updateItem(item.id, { x, y, actor, actorType, silentHistory: true });
        x += item.width + GAP_X;
        rowH = Math.max(rowH, item.height + CARD_CHROME_HEIGHT);
      }
      y += rowH + GAP_Y;
    }
  }
  flushSingles();

  return Math.max(originY, y - GAP_Y);
}
