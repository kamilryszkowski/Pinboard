import type { CanvasItem, Section, SectionOverflowItem, SectionOverflowReport } from "../shared/types.js";
import { computeDisplaySize } from "../shared/utils.js";
import type { PinboardDB } from "./db.js";

export const SECTION_PAD_X = 48;
export const SECTION_PAD_TOP = 88;
export const SECTION_PAD_BOTTOM = 48;
export const CARD_CHROME_HEIGHT = 76; // header + caption spacing above/below image
export const NON_IMAGE_CHROME_HEIGHT = 24;
export const GAP_X = 56;
export const GAP_Y = 72;
export const SECTION_GAP_X = 120;
export const SECTION_GAP_Y = 120;

export type LayoutMode = "column" | "row" | "grid" | "compare";

function getCardChromeHeight(item: CanvasItem): number {
  return item.kind === "image" ? CARD_CHROME_HEIGHT : NON_IMAGE_CHROME_HEIGHT;
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

/**
 * When a sectioned card is placed or grows taller without explicit coordinates (e.g. adding
 * a tall partner to an existing grouped row with autoLayout: false), shift any overlapping
 * cards on subsequent rows cleanly downward so sibling rows never overlap.
 */
export function shiftOverlappingRowsDown(
  db: PinboardDB,
  item: CanvasItem,
  actor = "System",
  actorType: "human" | "ai" = "ai"
): boolean {
  if (!item.sectionId) return false;
  const itemChrome = getCardChromeHeight(item);
  const siblings = db
    .listItems(item.pageId)
    .filter((other) => other.id !== item.id && other.sectionId === item.sectionId);
  const overlappingBelow = siblings.filter(
    (other) =>
      other.y > item.y &&
      rectsOverlap(
        item.x,
        item.y,
        item.width,
        item.height + itemChrome,
        other.x,
        other.y,
        other.width,
        other.height + getCardChromeHeight(other)
      )
  );
  if (overlappingBelow.length === 0) return false;
  const minOverlapY = Math.min(...overlappingBelow.map((o) => o.y));
  const requiredTop = item.y + item.height + itemChrome + GAP_Y;
  const dy = requiredTop - minOverlapY;
  if (dy <= 0) return false;
  for (const sib of siblings) {
    if (sib.y >= minOverlapY) {
      db.updateItem(sib.id, {
        y: sib.y + dy,
        actor,
        actorType,
        silentHistory: true,
      });
    }
  }
  return true;
}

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
  itemHeight: number,
  layout: LayoutMode = "column",
  pairGroup: string | null = null,
  excludeItemId?: string
): { x: number; y: number } {
  const items = db
    .listItems(pageId)
    .filter((i) => i.id !== excludeItemId && (i.sectionId ?? null) === (sectionId ?? null));
  const section = sectionId ? db.getSection(sectionId) : null;
  const pageSections = sectionId ? [] : db.listSections(pageId);

  const originX = section ? section.x + SECTION_PAD_X : 80;
  const originY = section ? section.y + SECTION_PAD_TOP : 80;

  const avoidRootSectionOverlap = (candidate: { x: number; y: number }): { x: number; y: number } => {
    if (sectionId || pageSections.length === 0) return candidate;
    const h = Math.max(1, itemHeight) + CARD_CHROME_HEIGHT;
    const overlaps = pageSections.some(
      (sec) =>
        candidate.x < sec.x + sec.width &&
        candidate.x + itemWidth > sec.x &&
        candidate.y < sec.y + sec.height &&
        candidate.y + h > sec.y
    );
    if (!overlaps) return candidate;
    let maxBottom = 80;
    for (const sec of pageSections) {
      maxBottom = Math.max(maxBottom, sec.y + sec.height);
    }
    for (const it of items) {
      maxBottom = Math.max(maxBottom, it.y + it.height + getCardChromeHeight(it));
    }
    return { x: originX, y: maxBottom + GAP_Y };
  };

  if (items.length === 0) {
    return avoidRootSectionOverlap({ x: originX, y: originY });
  }

  // If this item belongs to a horizontal group that already has items in this container,
  // place it immediately to the right of the rightmost item in that group, aligned on y.
  if (pairGroup) {
    const siblings = items.filter((i) => i.pairGroup === pairGroup);
    if (siblings.length > 0) {
      const maxRight = Math.max(...siblings.map((i) => i.x + i.width));
      const rowY = Math.min(...siblings.map((i) => i.y));
      return avoidRootSectionOverlap({ x: maxRight + GAP_X, y: rowY });
    }
  }

  if (layout === "row") {
    const maxRight = Math.max(...items.map((i) => i.x + i.width));
    return avoidRootSectionOverlap({ x: maxRight + GAP_X, y: originY });
  }

  if (layout === "grid") {
    const cols = itemWidth >= 560 ? 2 : 3;
    const maxRowWidth = originX + cols * (Math.max(itemWidth, 560) + GAP_X);
    const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
    const last = sorted[sorted.length - 1];
    const candidateX = last.x + last.width + GAP_X;
    if (candidateX + itemWidth <= maxRowWidth) {
      return avoidRootSectionOverlap({ x: candidateX, y: last.y });
    }
  }

  // Default ("column" and first item of a "compare"/group row): stack cleanly below existing items
  const maxBottom = Math.max(...items.map((i) => i.y + i.height + getCardChromeHeight(i)));
  return avoidRootSectionOverlap({ x: originX, y: maxBottom + GAP_Y });
}

/**
 * Checks whether all active items in a section fit within its current bounds.
 * Does not mutate any state.
 */
export function checkSectionOverflow(db: PinboardDB, sectionId: string): SectionOverflowReport | null {
  const section = db.getSection(sectionId);
  if (!section) return null;
  const items = db.listItems(section.pageId).filter((i) => i.sectionId === sectionId);
  const currentBounds = {
    x: section.x,
    y: section.y,
    width: section.width,
    height: section.height,
  };
  if (items.length === 0) {
    return {
      sectionId: section.id,
      sectionTitle: section.title,
      overflows: false,
      items: [],
      currentBounds,
      requiredBounds: { ...currentBounds },
    };
  }

  const secRight = section.x + section.width;
  const secBottom = section.y + section.height;
  const overflowing: SectionOverflowItem[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const item of items) {
    const itemRight = item.x + item.width;
    const itemBottom = item.y + item.height + getCardChromeHeight(item);
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
    maxX = Math.max(maxX, itemRight);
    maxY = Math.max(maxY, itemBottom);

    const rawLeft = section.x - item.x;
    const rawTop = section.y - item.y;
    const rawRight = itemRight - secRight;
    const rawBottom = itemBottom - secBottom;

    if (rawLeft > 0 || rawTop > 0 || rawRight > 0 || rawBottom > 0) {
      overflowing.push({
        itemId: item.id,
        slotKey: item.slotKey,
        title: item.title,
        overflowLeft: rawLeft > 0 ? Math.ceil(rawLeft) : 0,
        overflowTop: rawTop > 0 ? Math.ceil(rawTop) : 0,
        overflowRight: rawRight > 0 ? Math.ceil(rawRight) : 0,
        overflowBottom: rawBottom > 0 ? Math.ceil(rawBottom) : 0,
      });
    }
  }

  const reqX = minX < section.x ? Math.min(section.x, minX - SECTION_PAD_X) : section.x;
  const reqY = minY < section.y ? Math.min(section.y, minY - SECTION_PAD_TOP) : section.y;
  const reqRight = maxX > secRight ? Math.max(secRight, maxX + SECTION_PAD_X) : secRight;
  const reqBottom = maxY > secBottom ? Math.max(secBottom, maxY + SECTION_PAD_BOTTOM) : secBottom;

  return {
    sectionId: section.id,
    sectionTitle: section.title,
    overflows: overflowing.length > 0,
    items: overflowing,
    currentBounds,
    requiredBounds: {
      x: reqX,
      y: reqY,
      width: Math.max(480, reqRight - reqX),
      height: Math.max(320, reqBottom - reqY),
    },
  };
}

/**
 * Expands a section's bounding box to neatly enclose all of its active child items.
 * Never shrinks existing custom dimensions by default (`expandOnly: true`).
 * When `onlyIfOverflow: true`, preserves custom bounds untouched if all items already fit.
 */
export function fitSectionBounds(
  db: PinboardDB,
  sectionId: string,
  opts?: { expandOnly?: boolean; onlyIfOverflow?: boolean }
): Section | null {
  const section = db.getSection(sectionId);
  if (!section) return null;
  const items = db.listItems(section.pageId).filter((i) => i.sectionId === sectionId);
  if (items.length === 0) return section;

  const expandOnly = opts?.expandOnly !== false;
  if (opts?.onlyIfOverflow) {
    const report = checkSectionOverflow(db, sectionId);
    if (!report?.overflows) return section;
    const { x, y, width, height } = report.requiredBounds;
    if (x === section.x && y === section.y && width === section.width && height === section.height) {
      return section;
    }
    return db.updateSection(sectionId, {
      x,
      y,
      width,
      height,
      actor: "System",
      actorType: "ai",
    });
  }

  const minX = Math.min(...items.map((i) => i.x));
  const minY = Math.min(...items.map((i) => i.y));
  const maxX = Math.max(...items.map((i) => i.x + i.width));
  const maxY = Math.max(...items.map((i) => i.y + i.height + getCardChromeHeight(i)));

  const x = Math.min(section.x, minX - SECTION_PAD_X);
  const y = Math.min(section.y, minY - SECTION_PAD_TOP);
  const targetRight = expandOnly
    ? Math.max(section.x + section.width, maxX + SECTION_PAD_X)
    : maxX + SECTION_PAD_X;
  const targetBottom = expandOnly
    ? Math.max(section.y + section.height, maxY + SECTION_PAD_BOTTOM)
    : maxY + SECTION_PAD_BOTTOM;
  const width = Math.max(480, targetRight - x);
  const height = Math.max(320, targetBottom - y);

  if (x === section.x && y === section.y && width === section.width && height === section.height) {
    return section;
  }

  const updated = db.updateSection(sectionId, {
    x,
    y,
    width,
    height,
    actor: "System",
    actorType: "ai",
  });
  return updated;
}

/**
 * When a section grows in any direction (left, up, right, or down — e.g. after fitting
 * an overflow or restoring a card/pair), resolves overlaps against neighboring sections:
 * - Leftward/upward growth that collides with a left/upper neighbor shifts the expanded
 *   section (and its children) right/down clear of that neighbor, then propagates right/down.
 * - Rightward/downward growth shifts overlapping neighbors (and their children) right/down.
 */
export function pushOverlappingSections(
  db: PinboardDB,
  expandedSectionId: string,
  prevBounds: { x: number; y: number; width: number; height: number },
  actor = "System",
  actorType: "human" | "ai" = "ai"
): void {
  const expanded = db.getSection(expandedSectionId);
  if (!expanded) return;
  const grewLeft = expanded.x < prevBounds.x;
  const grewUp = expanded.y < prevBounds.y;
  let grewRight = expanded.x + expanded.width > prevBounds.x + prevBounds.width;
  let grewDown = expanded.y + expanded.height > prevBounds.y + prevBounds.height;
  if (!grewLeft && !grewUp && !grewRight && !grewDown) return;

  const sections = db.listSections(expanded.pageId);
  if (sections.length === 0) return;
  const byId = new Map(sections.map((s) => [s.id, { ...s }]));
  const curExpanded = byId.get(expandedSectionId)!;

  if (sections.length >= 2) {
    // If the section expanded leftward into an existing left-hand neighbor, shift the expanded
    // section (and its children) rightward clear of that neighbor instead of pushing neighbors negative.
    if (grewLeft) {
      const leftBlockers = Array.from(byId.values()).filter(
        (other) =>
          other.id !== curExpanded.id &&
          other.x + other.width <= prevBounds.x + 1 &&
          other.y < curExpanded.y + curExpanded.height &&
          other.y + other.height > curExpanded.y &&
          other.x + other.width + SECTION_GAP_X > curExpanded.x
      );
      if (leftBlockers.length > 0) {
        const minX = Math.max(...leftBlockers.map((b) => b.x + b.width)) + SECTION_GAP_X;
        const dx = minX - curExpanded.x;
        if (dx > 0) {
          db.updateSection(curExpanded.id, {
            x: minX,
            moveChildrenBy: { dx, dy: 0 },
            actor,
            actorType,
            silentHistory: true,
          });
          curExpanded.x = minX;
          grewRight = true;
        }
      }
    }

    // Similarly, if the section expanded upward into an existing upper neighbor, shift it downward clear.
    if (grewUp) {
      const topBlockers = Array.from(byId.values()).filter(
        (other) =>
          other.id !== curExpanded.id &&
          other.y + other.height <= prevBounds.y + 1 &&
          other.x < curExpanded.x + curExpanded.width &&
          other.x + other.width > curExpanded.x &&
          other.y + other.height + SECTION_GAP_Y > curExpanded.y
      );
      if (topBlockers.length > 0) {
        const minY = Math.max(...topBlockers.map((b) => b.y + b.height)) + SECTION_GAP_Y;
        const dy = minY - curExpanded.y;
        if (dy > 0) {
          db.updateSection(curExpanded.id, {
            y: minY,
            moveChildrenBy: { dx: 0, dy },
            actor,
            actorType,
            silentHistory: true,
          });
          curExpanded.y = minY;
          grewDown = true;
        }
      }
    }

    if (grewRight || grewDown) {
      interface PushStep {
        id: string;
        axis: "right" | "down" | "both";
        prevRight: number;
        prevBottom: number;
      }
      const queue: PushStep[] = [
        {
          id: expandedSectionId,
          axis: grewRight && grewDown ? "both" : grewRight ? "right" : "down",
          prevRight: prevBounds.x + prevBounds.width,
          prevBottom: prevBounds.y + prevBounds.height,
        },
      ];

      while (queue.length > 0) {
        const step = queue.shift()!;
        const cur = byId.get(step.id);
        if (!cur) continue;
        const curRight = cur.x + cur.width;
        const curBottom = cur.y + cur.height;

        if (step.axis === "right" || step.axis === "both") {
          const rightCandidates = Array.from(byId.values())
            .filter(
              (other) =>
                other.id !== cur.id &&
                other.x >= cur.x &&
                other.y < curBottom &&
                other.y + other.height > cur.y &&
                (step.axis === "both"
                  ? other.x >= step.prevRight - 1 || (other.x > cur.x && other.y < step.prevBottom)
                  : true)
            )
            .sort((a, b) => a.x - b.x);

          for (const other of rightCandidates) {
            const minX = curRight + SECTION_GAP_X;
            if (other.x < minX) {
              const dx = minX - other.x;
              const prevRight = other.x + other.width;
              const prevBottom = other.y + other.height;
              db.updateSection(other.id, {
                x: minX,
                moveChildrenBy: { dx, dy: 0 },
                actor,
                actorType,
                silentHistory: true,
              });
              other.x = minX;
              queue.push({ id: other.id, axis: "right", prevRight, prevBottom });
            }
          }
        }

        if (step.axis === "down" || step.axis === "both") {
          const downCandidates = Array.from(byId.values())
            .filter(
              (other) =>
                other.id !== cur.id &&
                other.x < curRight &&
                other.x + other.width > cur.x &&
                other.y >= cur.y &&
                (step.axis === "both" ? other.y >= step.prevBottom - 1 || other.x < step.prevRight : true)
            )
            .sort((a, b) => a.y - b.y);

          for (const other of downCandidates) {
            const minY = curBottom + SECTION_GAP_Y;
            if (other.y < minY) {
              const dy = minY - other.y;
              const prevRight = other.x + other.width;
              const prevBottom = other.y + other.height;
              db.updateSection(other.id, {
                y: minY,
                moveChildrenBy: { dx: 0, dy },
                actor,
                actorType,
                silentHistory: true,
              });
              other.y = minY;
              queue.push({ id: other.id, axis: "down", prevRight, prevBottom });
            }
          }
        }
      }
    }
  }

  // Push any active unsectioned (root) cards that now overlap an expanded/shifted section cleanly downward
  const rootItems = db
    .listItems(expanded.pageId)
    .filter((it) => !it.sectionId)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (rootItems.length > 0) {
    const finalSections = Array.from(byId.values());
    const rootState = rootItems.map((it) => ({
      item: it,
      x: it.x,
      y: it.y,
      w: it.width,
      h: it.height + getCardChromeHeight(it),
    }));
    for (let i = 0; i < rootState.length; i++) {
      const cur = rootState[i];
      let targetY = cur.y;
      let changed = true;
      while (changed) {
        changed = false;
        for (const sec of finalSections) {
          if (rectsOverlap(cur.x, targetY, cur.w, cur.h, sec.x, sec.y, sec.width, sec.height)) {
            const nextY = sec.y + sec.height + GAP_Y;
            if (nextY > targetY) {
              targetY = nextY;
              changed = true;
            }
          }
        }
        for (let j = 0; j < i; j++) {
          const prev = rootState[j];
          if (rectsOverlap(cur.x, targetY, cur.w, cur.h, prev.x, prev.y, prev.w, prev.h)) {
            const nextY = prev.y + prev.h + GAP_Y;
            if (nextY > targetY) {
              targetY = nextY;
              changed = true;
            }
          }
        }
      }
      if (targetY !== cur.y) {
        db.updateItem(cur.item.id, {
          y: targetY,
          actor,
          actorType,
          silentHistory: true,
        });
        cur.y = targetY;
      }
    }
  }
}

export interface AutoLayoutOptions {
  /** Optional ordered list of section titles/slugs per column (left-to-right). */
  columns?: string[][];
  /** Optional preferred item ID ordering for deterministic placement within sections. */
  itemOrder?: string[];
  /** When true, preserve explicit stored image widths/heights instead of resetting to computeDisplaySize. */
  preserveItemSizes?: boolean;
}

/**
 * Organizes a page cleanly: unsectioned notes/items at the top, then sections in either
 * a single vertical column (default) or parallel columns (when `columns` is provided or
 * persisted on sections). Inside each section, items sharing a `pairGroup` sit side-by-side
 * on one row sized by its tallest card, and unrelated items stack vertically.
 */
export function autoLayoutPage(
  db: PinboardDB,
  pageId: string,
  actor = "You",
  actorType: "human" | "ai" = "human",
  opts?: AutoLayoutOptions
): void {
  // Apply explicit column ordering onto matching sections if provided
  if (opts?.columns && opts.columns.length > 0) {
    for (let colIdx = 0; colIdx < opts.columns.length; colIdx++) {
      const colNames = opts.columns[colIdx];
      for (let ord = 0; ord < colNames.length; ord++) {
        const sec = db.findSectionByNameOrSlug(pageId, colNames[ord]);
        if (sec) {
          db.updateSection(sec.id, {
            columnIndex: colIdx,
            columnOrder: ord,
            actor,
            actorType,
            silentHistory: true,
          });
        }
      }
    }
  }

  const sections = db.listSections(pageId);
  const allItems = db.listItems(pageId); // active items only (archived items stay out of active layout)

  const itemOrderMap = new Map<string, number>();
  if (opts?.itemOrder) {
    opts.itemOrder.forEach((id, idx) => {
      if (!itemOrderMap.has(id)) itemOrderMap.set(id, idx);
    });
  }

  const orderItems = (list: CanvasItem[]): CanvasItem[] => {
    if (list.length <= 1) return list;
    // Apply manifest ordering ONLY when all active items in this container are included
    // (full container publish). On partial revisions, preserve existing visual/pair ordering
    // by (y, x) so revising a single card never resets a previously published visual order
    // or reverses a desktop+phone pair!
    if (itemOrderMap.size > 0 && list.every((it) => itemOrderMap.has(it.id))) {
      return [...list].sort((a, b) => (itemOrderMap.get(a.id) ?? 0) - (itemOrderMap.get(b.id) ?? 0));
    }
    return [...list].sort((a, b) => a.y - b.y || a.x - b.x || a.createdAt.localeCompare(b.createdAt));
  };

  let cursorY = 80;
  const startX = 80;

  // 1. Unsectioned notes first, then unsectioned images/references
  const unsectioned = orderItems(allItems.filter((i) => !i.sectionId));
  if (unsectioned.length > 0) {
    const notes = unsectioned.filter((i) => i.kind === "note");
    const nonNotes = unsectioned.filter((i) => i.kind !== "note");

    if (notes.length > 0) {
      let nx = startX;
      let rowMaxH = 0;
      for (const note of notes) {
        db.updateItem(note.id, { x: nx, y: cursorY, actor, actorType, silentHistory: true });
        nx += note.width + GAP_X;
        rowMaxH = Math.max(rowMaxH, note.height + NON_IMAGE_CHROME_HEIGHT);
      }
      cursorY += rowMaxH + GAP_Y;
    }

    if (nonNotes.length > 0) {
      const placed = planItemRows(nonNotes, opts?.preserveItemSizes);
      applyPlannedItems(db, placed, startX, cursorY, actor, actorType);
      cursorY += placed.totalHeight + SECTION_GAP_Y;
    }
  }

  if (sections.length === 0) return;

  // 2. Partition sections into columns (if any section has columnIndex set) or single column
  const hasColumns = sections.some((s) => s.columnIndex != null);
  const columns: Section[][] = [];

  if (!hasColumns) {
    columns.push(sections);
  } else {
    const byCol = new Map<number, Section[]>();
    const unassigned: Section[] = [];
    for (const sec of sections) {
      if (sec.columnIndex != null) {
        const list = byCol.get(sec.columnIndex) || [];
        list.push(sec);
        byCol.set(sec.columnIndex, list);
      } else {
        unassigned.push(sec);
      }
    }
    const sortedColIndices = Array.from(byCol.keys()).sort((a, b) => a - b);
    for (const colIdx of sortedColIndices) {
      const colSecs = byCol.get(colIdx)!;
      colSecs.sort(
        (a, b) =>
          (a.columnOrder ?? Number.MAX_SAFE_INTEGER) - (b.columnOrder ?? Number.MAX_SAFE_INTEGER) ||
          a.createdAt.localeCompare(b.createdAt)
      );
      columns.push(colSecs);
    }
    if (unassigned.length > 0) {
      columns.push(unassigned);
    }
  }

  // 3. Plan each column so all sections in a column share a crisp aligned width
  let colX = startX;
  for (const colSecs of columns) {
    const plannedSecs = colSecs.map((sec) => {
      const secItems = orderItems(allItems.filter((i) => i.sectionId === sec.id));
      if (secItems.length === 0) {
        return {
          sec,
          plan: null as PlannedRows | null,
          reqWidth: 960,
          reqHeight: 420,
        };
      }
      const plan = planItemRows(secItems, opts?.preserveItemSizes);
      const reqWidth = Math.max(720, plan.maxWidth + SECTION_PAD_X * 2);
      const reqHeight = Math.max(320, plan.totalHeight + SECTION_PAD_TOP + SECTION_PAD_BOTTOM);
      return { sec, plan, reqWidth, reqHeight };
    });

    const colWidth = Math.max(...plannedSecs.map((p) => p.reqWidth));
    let secY = cursorY;

    for (const { sec, plan, reqHeight } of plannedSecs) {
      if (plan) {
        applyPlannedItems(db, plan, colX + SECTION_PAD_X, secY + SECTION_PAD_TOP, actor, actorType);
      }
      db.updateSection(sec.id, {
        x: colX,
        y: secY,
        width: colWidth,
        height: reqHeight,
        actor,
        actorType,
      });
      secY += reqHeight + SECTION_GAP_Y;
    }

    colX += colWidth + SECTION_GAP_X;
  }
}

interface PlannedItemPlacement {
  item: CanvasItem;
  relX: number;
  relY: number;
  width: number;
  height: number;
}

interface PlannedRows {
  placements: PlannedItemPlacement[];
  maxWidth: number;
  totalHeight: number;
}

function resolveItemTargetSize(
  item: CanvasItem,
  preserveItemSizes = false
): { width: number; height: number } {
  let width = item.width;
  let height = item.height;
  if (preserveItemSizes && width > 0 && height > 0) {
    return { width, height };
  }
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
  return { width, height };
}

function planItemRows(items: CanvasItem[], preserveItemSizes = false): PlannedRows {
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

  const placements: PlannedItemPlacement[] = [];
  let relY = 0;
  let maxWidth = 0;

  for (const row of rows) {
    let relX = 0;
    let rowH = 0;
    for (const item of row) {
      const { width, height } = resolveItemTargetSize(item, preserveItemSizes);
      placements.push({ item, relX, relY, width, height });
      relX += width + GAP_X;
      rowH = Math.max(rowH, height + getCardChromeHeight(item));
    }
    maxWidth = Math.max(maxWidth, Math.max(0, relX - GAP_X));
    relY += rowH + GAP_Y;
  }

  return {
    placements,
    maxWidth,
    totalHeight: Math.max(0, relY - GAP_Y),
  };
}

export function findCollisionFreePlacement(
  db: PinboardDB,
  item: CanvasItem
): { x: number; y: number; repositioned: boolean } {
  const allActive = db.listItems(item.pageId).filter((other) => other.id !== item.id);
  const itemChrome = getCardChromeHeight(item);

  const rectsOverlap = (
    ax: number,
    ay: number,
    aw: number,
    ah: number,
    bx: number,
    by: number,
    bw: number,
    bh: number
  ) => ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;

  const sections = db.listSections(item.pageId);

  if (item.sectionId) {
    const ownSec = sections.find((s) => s.id === item.sectionId);
    const outOfOwnSection = Boolean(
      ownSec &&
        (item.x < ownSec.x ||
          item.y < ownSec.y ||
          item.x >= ownSec.x + ownSec.width ||
          item.y >= ownSec.y + ownSec.height)
    );
    const overlapsAnyItem = allActive.some((other) =>
      rectsOverlap(
        item.x,
        item.y,
        item.width,
        item.height + itemChrome,
        other.x,
        other.y,
        other.width,
        other.height + getCardChromeHeight(other)
      )
    );
    const overlapsOtherSection = sections.some(
      (otherSec) =>
        otherSec.id !== item.sectionId &&
        rectsOverlap(
          item.x,
          item.y,
          item.width,
          item.height + itemChrome,
          otherSec.x,
          otherSec.y,
          otherSec.width,
          otherSec.height
        )
    );
    if (!outOfOwnSection && !overlapsAnyItem && !overlapsOtherSection) {
      return { x: item.x, y: item.y, repositioned: false };
    }
    const next = computeNextPlacement(
      db,
      item.pageId,
      item.sectionId,
      item.width,
      item.height,
      "column",
      item.pairGroup,
      item.id
    );
    // Re-check the candidate position against siblings in the same section: e.g., when restoring
    // the taller member of a pair next to its shorter partner, subsequent rows below may now overlap.
    const siblings = allActive.filter((other) => other.sectionId === item.sectionId);
    const overlappingSiblings = siblings.filter((other) =>
      rectsOverlap(
        next.x,
        next.y,
        item.width,
        item.height + itemChrome,
        other.x,
        other.y,
        other.width,
        other.height + getCardChromeHeight(other)
      )
    );
    if (overlappingSiblings.length > 0) {
      const overlapsSameOrAbove = overlappingSiblings.some((other) => other.y <= next.y);
      if (!overlapsSameOrAbove) {
        // Shift all rows starting at or below the earliest overlapping sibling downward cleanly
        const minOverlapY = Math.min(...overlappingSiblings.map((o) => o.y));
        const requiredTop = next.y + item.height + itemChrome + GAP_Y;
        const dy = requiredTop - minOverlapY;
        if (dy > 0) {
          for (const sib of siblings) {
            if (sib.y >= minOverlapY) {
              db.updateItem(sib.id, {
                y: sib.y + dy,
                actor: "System",
                actorType: "ai",
                silentHistory: true,
              });
            }
          }
        }
        return { x: next.x, y: next.y, repositioned: true };
      }
      // Fallback: place cleanly below every sibling in the section
      const originX = ownSec ? ownSec.x + SECTION_PAD_X : 80;
      const maxBottom = Math.max(...siblings.map((o) => o.y + o.height + getCardChromeHeight(o)));
      return { x: originX, y: maxBottom + GAP_Y, repositioned: true };
    }
    return { x: next.x, y: next.y, repositioned: true };
  }

  // Unsectioned item: check collisions against ALL active items AND ALL sections on the page
  const collidesOnCanvas = (cx: number, cy: number): boolean => {
    for (const other of allActive) {
      if (
        rectsOverlap(
          cx,
          cy,
          item.width,
          item.height + itemChrome,
          other.x,
          other.y,
          other.width,
          other.height + getCardChromeHeight(other)
        )
      ) {
        return true;
      }
    }
    for (const sec of sections) {
      if (rectsOverlap(cx, cy, item.width, item.height + itemChrome, sec.x, sec.y, sec.width, sec.height)) {
        return true;
      }
    }
    return false;
  };

  if (!collidesOnCanvas(item.x, item.y)) {
    return { x: item.x, y: item.y, repositioned: false };
  }

  const candidate = computeNextPlacement(
    db,
    item.pageId,
    null,
    item.width,
    item.height,
    item.kind === "note" ? "row" : "column",
    item.pairGroup,
    item.id
  );
  if (!collidesOnCanvas(candidate.x, candidate.y)) {
    return { x: candidate.x, y: candidate.y, repositioned: true };
  }

  // Place cleanly below every existing active item and section on the canvas
  let maxBottom = 80;
  for (const other of allActive) {
    maxBottom = Math.max(maxBottom, other.y + other.height + getCardChromeHeight(other));
  }
  for (const sec of sections) {
    maxBottom = Math.max(maxBottom, sec.y + sec.height);
  }
  return { x: 80, y: maxBottom + GAP_Y, repositioned: true };
}

function applyPlannedItems(
  db: PinboardDB,
  plan: PlannedRows,
  originX: number,
  originY: number,
  actor: string,
  actorType: "human" | "ai"
): void {
  for (const p of plan.placements) {
    db.updateItem(p.item.id, {
      x: originX + p.relX,
      y: originY + p.relY,
      width: p.width,
      height: p.height,
      actor,
      actorType,
      silentHistory: true,
    });
  }
}
