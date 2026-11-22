// Lays out a frame of the alternate screen: stacks split their space, scroll
// views show a window of their child, everything else renders as lines. Then
// it paints the boxes, scrollbars and partly scrolled-away Kitty images onto
// the screen rows, and answers which boxes and scroll views are at a cell.
// Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../LICENSE.pi-tui); compared in tests/tui-kernel-parity.test.ts.
import { LAYOUT_NODE, type LayoutViewport } from "../components/layout-node.ts";
import type { ScrollView } from "../components/scroll-view.ts";
import { allocateStackSizes, type StackEntry, visibleStackEntries } from "../components/stack.ts";
import { compositeTuiLine } from "../text/ansi.ts";
import { getActiveBackgroundAnsi, getGraphemeCellRange } from "../text/terminal-text.ts";
import { extractAnsiCode, sliceByColumn, visibleWidth } from "../text/width.ts";
import { cropKittyImageLine, getKittyImageMetadata, getMaxKittyImageRows, isImageLine } from "../terminal/image.ts";
import { type Component, CURSOR_MARKER } from "./component.ts";

export const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
/** Marks a line as a prompt start for Alt+↑/↓; layout strips it before painting. */
export const OSC133_PROMPT_START_MARK = "\x1b]133;A\x07";

type LayoutNode =
  | { type: "scroll"; component: Component; state: ScrollView }
  | { type: "vstack" | "hstack"; entries: StackEntry[]; gap: number; align: "start" | "center" | "end" | "stretch" };

/** How a container lays out its children, or undefined for a plain component. */
export function getLayoutNode(component: Component): LayoutNode | undefined {
  const describe = (component as { [LAYOUT_NODE]?: () => LayoutNode })[LAYOUT_NODE];
  return typeof describe === "function" ? describe.call(component) : undefined;
}

export type LayoutRect = { x: number; y: number; width: number; height: number };
export interface LayoutBox {
  component: Component;
  rect: LayoutRect;
  /** The visible part: the rect cut by every ancestor. */
  clip: LayoutRect;
  children: LayoutBox[];
  parent?: LayoutBox;
  /** A plain component's lines, from `lineOffset`. */
  lines?: string[];
  lineOffset?: number;
  scrollView?: ScrollView;
  /** All of a scroll view's content, scrolled away or not. */
  scrollContentLines?: string[];
  layer: number;
}
export interface LayoutFrame {
  root: LayoutBox;
  width: number;
  height: number;
  lines: string[];
  primaryScrollView?: ScrollView;
}
export type ScrollbarGeometry = {
  column: number;
  trackTop: number;
  trackHeight: number;
  thumbTop: number;
  thumbHeight: number;
  maxScrollTop: number;
};

type LayoutContext = {
  viewport: LayoutViewport;
  renderCache: Map<Component, Map<number, string[]>>;
  requestRender: () => void;
  primaryScrollView: ScrollView | undefined;
};

function intersect(a: LayoutRect, b: LayoutRect): LayoutRect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

/** Each component renders once per width per frame. */
function renderCached(context: LayoutContext, component: Component, width: number) {
  const safeWidth = Math.max(1, Math.floor(width));
  let widths = context.renderCache.get(component);
  if (!widths) {
    widths = new Map();
    context.renderCache.set(component, widths);
  }
  let lines = widths.get(safeWidth);
  if (!lines) {
    lines = component.render(safeWidth);
    widths.set(safeWidth, lines);
  }
  return lines;
}

function measureWidth(context: LayoutContext, component: Component, width: number) {
  let max = 0;
  for (const line of renderCached(context, component, width)) max = Math.max(max, visibleWidth(line));
  return max;
}

function withParent(box: LayoutBox, parent: LayoutBox) {
  box.parent = parent;
  return box;
}

function translateBox(box: LayoutBox, deltaY: number) {
  box.rect.y += deltaY;
  for (const child of box.children) translateBox(child, deltaY);
}

function updateClips(box: LayoutBox, parentClip: LayoutRect) {
  box.clip = intersect(parentClip, box.rect);
  for (const child of box.children) updateClips(child, box.clip);
}

function layoutComponent(
  context: LayoutContext,
  component: Component,
  x: number,
  y: number,
  width: number,
  height: number | undefined,
  clip: LayoutRect,
): LayoutBox {
  const safeWidth = Math.max(1, Math.floor(width));
  const node = getLayoutNode(component);
  if (!node) {
    const lines = renderCached(context, component, safeWidth);
    const allocatedHeight = height === undefined ? lines.length : Math.max(0, Math.floor(height));
    // Too tall: keep the cursor's line in view.
    let lineOffset = 0;
    if (lines.length > allocatedHeight && allocatedHeight > 0) {
      const cursorLine = lines.findIndex((line) => line.includes(CURSOR_MARKER));
      if (cursorLine >= allocatedHeight) lineOffset = cursorLine - allocatedHeight + 1;
    }
    const rect = { x, y, width: safeWidth, height: allocatedHeight };
    return { component, rect, clip: intersect(clip, rect), children: [], lines, lineOffset, layer: 0 };
  }
  if (node.type === "scroll") {
    const scrollView = node.state;
    const previousScrollTop = scrollView.scrollTop;
    const contentWidth = scrollView.getContentWidth(safeWidth);
    const childBox = layoutComponent(context, node.component, x, y - previousScrollTop, contentWidth, undefined, clip);
    const contentHeight = childBox.rect.height;
    const viewportHeight = height === undefined ? contentHeight : Math.max(0, Math.floor(height));
    scrollView.updateLayout(contentHeight, viewportHeight, context.requestRender);
    translateBox(childBox, previousScrollTop - scrollView.scrollTop);
    if (scrollView.primary || !context.primaryScrollView) context.primaryScrollView = scrollView;
    const rect = { x, y, width: safeWidth, height: viewportHeight };
    const childClip = intersect(clip, rect);
    const box: LayoutBox = {
      component,
      rect,
      clip: childClip,
      children: [childBox],
      scrollView,
      scrollContentLines: renderCached(context, node.component, contentWidth),
      layer: 0,
    };
    childBox.parent = box;
    updateClips(childBox, childClip);
    return box;
  }
  const entries = visibleStackEntries(node.entries, context.viewport);
  if (node.type === "vstack") {
    const intrinsicHeights = entries.map((entry) =>
      typeof entry.basis === "number" ? entry.basis : renderCached(context, entry.component, safeWidth).length,
    );
    const sizes = allocateStackSizes(entries, intrinsicHeights, height, node.gap);
    let naturalHeight = Math.max(0, entries.length - 1) * node.gap;
    for (const size of sizes) naturalHeight += size;
    const rect = { x, y, width: safeWidth, height: height === undefined ? naturalHeight : Math.max(0, Math.floor(height)) };
    const box: LayoutBox = { component, rect, clip: intersect(clip, rect), children: [], layer: 0 };
    let childY = y;
    for (let index = 0; index < entries.length; index++) {
      box.children.push(
        withParent(layoutComponent(context, entries[index]!.component, x, childY, safeWidth, sizes[index], box.clip), box),
      );
      childY += sizes[index]! + node.gap;
    }
    return box;
  }
  const intrinsicWidths = entries.map((entry) =>
    typeof entry.basis === "number" ? entry.basis : measureWidth(context, entry.component, safeWidth),
  );
  const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, node.gap);
  const intrinsicHeights = entries.map(
    (entry, index) => renderCached(context, entry.component, Math.max(1, widths[index]!)).length,
  );
  let allocatedHeight = 0;
  if (height === undefined) for (const childHeight of intrinsicHeights) allocatedHeight = Math.max(allocatedHeight, childHeight);
  else allocatedHeight = Math.max(0, height);
  const rect = { x, y, width: safeWidth, height: allocatedHeight };
  const box: LayoutBox = { component, rect, clip: intersect(clip, rect), children: [], layer: 0 };
  let childX = x;
  for (let index = 0; index < entries.length; index++) {
    const childHeight = node.align === "stretch" ? allocatedHeight : Math.min(allocatedHeight, intrinsicHeights[index]!);
    let childY = y;
    if (node.align === "center") childY += Math.floor((allocatedHeight - childHeight) / 2);
    else if (node.align === "end") childY += allocatedHeight - childHeight;
    const childWidth = widths[index]!;
    const child = entries[index]!.component;
    if (childWidth === 0)
      box.children.push({
        component: child,
        rect: { x: childX, y: childY, width: 0, height: childHeight },
        clip: { x: childX, y: childY, width: 0, height: 0 },
        children: [],
        parent: box,
        layer: 0,
      });
    else
      box.children.push(
        withParent(layoutComponent(context, child, childX, childY, childWidth, childHeight, box.clip), box),
      );
    childX += childWidth + node.gap;
  }
  return box;
}

/** `line` with the cell at `column` (its whole grapheme) replaced. */
function replaceScrollbarCell(
  line: string,
  column: number,
  totalWidth: number,
  replacement: string,
  preserveTargetBackground: boolean,
) {
  if (isImageLine(line)) return line;
  const range = getGraphemeCellRange(line, column);
  const start = range?.start ?? column;
  const end = range?.end ?? column + 1;
  const before = sliceByColumn(line, 0, start, true);
  const target = sliceByColumn(line, start, end - start, true);
  const after = sliceByColumn(line, end, Math.max(0, totalWidth - end), true);
  let targetPrefix = "";
  let targetIndex = 0;
  while (targetIndex < target.length) {
    const ansi = extractAnsiCode(target, targetIndex);
    if (!ansi) break;
    targetPrefix += ansi.code;
    targetIndex += ansi.length;
  }
  const beforePadding = " ".repeat(Math.max(0, start - visibleWidth(before)));
  const cellPaddingBefore = " ".repeat(Math.max(0, column - start));
  const cellPaddingAfter = " ".repeat(Math.max(0, end - column - 1));
  const targetStyle = `\x1b[0m\x1b]8;;\x07${preserveTargetBackground ? getActiveBackgroundAnsi(targetPrefix) : ""}`;
  return `${before}${beforePadding}${targetStyle}${cellPaddingBefore}${replacement}${cellPaddingAfter}${after}`;
}

/**
 * Where a scroll view's scrollbar is drawn; `includeHiddenAuto` also gives
 * an "auto" bar that is hidden now but would show.
 */
export function getScrollbarGeometry(box: LayoutBox, includeHiddenAuto = false): ScrollbarGeometry | undefined {
  const scrollView = box.scrollView;
  if (!scrollView || box.rect.width <= 0 || box.rect.height <= 0) return undefined;
  const contentHeight = box.children[0]?.rect.height ?? box.scrollContentLines?.length ?? 0;
  const trackHeight = box.rect.height;
  const canRevealHiddenAuto = includeHiddenAuto && scrollView.scrollbar === "auto" && contentHeight > trackHeight;
  if (!scrollView.isScrollbarVisible && !canRevealHiddenAuto) return undefined;
  const thumbHeight = Math.max(
    Math.min(2, trackHeight),
    Math.min(trackHeight, Math.round((trackHeight * trackHeight) / contentHeight)),
  );
  const maxScrollTop = Math.max(0, contentHeight - trackHeight);
  const thumbOffset = maxScrollTop === 0 ? 0 : Math.round((scrollView.scrollTop / maxScrollTop) * (trackHeight - thumbHeight));
  const column = box.rect.x + box.rect.width - 1;
  if (column < box.clip.x || column >= box.clip.x + box.clip.width) return undefined;
  return { column, trackTop: box.rect.y, trackHeight, thumbTop: box.rect.y + thumbOffset, thumbHeight, maxScrollTop };
}

function paintScrollbar(box: LayoutBox, screen: string[], totalWidth: number) {
  const geometry = getScrollbarGeometry(box);
  const scrollView = box.scrollView;
  if (!geometry || !scrollView) return;
  for (let offset = 0; offset < geometry.trackHeight; offset++) {
    const row = geometry.trackTop + offset;
    if (row < box.clip.y || row >= box.clip.y + box.clip.height || row < 0 || row >= screen.length) continue;
    const isThumb = row >= geometry.thumbTop && row < geometry.thumbTop + geometry.thumbHeight;
    const replacement = isThumb
      ? scrollView.scrollbarThumbStyle(scrollView.isScrollbarActive ? "█" : "┃")
      : scrollView.scrollbarTrackStyle("│");
    screen[row] = replaceScrollbarCell(
      screen[row] ?? "",
      geometry.column,
      totalWidth,
      replacement,
      scrollView.scrollbar !== "always",
    );
  }
}

function paintBox(box: LayoutBox, screen: string[], totalWidth: number) {
  if (box.lines) {
    const offset = box.lineOffset ?? 0;
    const firstRow = Math.max(box.rect.y, box.clip.y, 0);
    const lastRow = Math.min(box.rect.y + box.rect.height, box.clip.y + box.clip.height, screen.length);
    for (let row = firstRow; row < lastRow; row++) {
      const source = box.lines[offset + row - box.rect.y];
      if (source === undefined) continue;
      let line = source.replace(OSC133_ZONE_PREFIX, "");
      const image = getKittyImageMetadata(line);
      if (image) {
        const visibleRows = Math.min(image.rows, Math.min(screen.length, box.clip.y + box.clip.height) - row);
        if (visibleRows < image.rows) line = cropKittyImageLine(line, 0, visibleRows);
      }
      // A full-width box on an empty row keeps the line as is: rows are
      // written after erase-line and clamped to the width at the end.
      if (box.rect.x === 0 && box.rect.width >= totalWidth && (isImageLine(line) || !screen[row])) screen[row] = line;
      else screen[row] = compositeTuiLine(screen[row] ?? "", line, box.rect.x, box.rect.width, totalWidth);
    }
  }
  for (const child of box.children) paintBox(child, screen, totalWidth);
  const scrollView = box.scrollView;
  if (scrollView && box.scrollContentLines && scrollView.scrollTop > 0 && box.rect.height > 0) {
    // An image starting above the viewport still covers its top rows. Rows
    // under an image line may hold anything, so look back as far as the
    // tallest registered image instead of by content.
    const scrollTop = scrollView.scrollTop;
    const minRow = Math.max(0, scrollTop - getMaxKittyImageRows());
    for (let imageRow = scrollTop - 1; imageRow >= minRow; imageRow--) {
      const imageLine = box.scrollContentLines[imageRow] ?? "";
      if (!isImageLine(imageLine)) continue;
      const metadata = getKittyImageMetadata(imageLine);
      if (!metadata) continue;
      const hiddenRows = scrollTop - imageRow;
      if (hiddenRows < metadata.rows) {
        const visibleRows = Math.min(box.rect.height, metadata.rows - hiddenRows);
        const cropped = cropKittyImageLine(imageLine, hiddenRows, visibleRows);
        if (box.rect.x === 0 && box.rect.width >= totalWidth) screen[box.rect.y] = cropped;
      }
      break;
    }
  }
  paintScrollbar(box, screen, totalWidth);
}

/** Lay out and paint `root` on a `width` × `height` screen. */
export function renderLayoutFrame(root: Component, width: number, height: number, requestRender: () => void): LayoutFrame {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const context: LayoutContext = {
    viewport: { width: safeWidth, height: safeHeight },
    renderCache: new Map(),
    requestRender,
    primaryScrollView: undefined,
  };
  const rootBox = layoutComponent(context, root, 0, 0, safeWidth, safeHeight, {
    x: 0,
    y: 0,
    width: safeWidth,
    height: safeHeight,
  });
  const lines = Array.from({ length: safeHeight }, () => "");
  paintBox(rootBox, lines, safeWidth);
  return {
    root: rootBox,
    width: safeWidth,
    height: safeHeight,
    lines,
    ...(context.primaryScrollView === undefined ? {} : { primaryScrollView: context.primaryScrollView }),
  };
}

const containsPoint = (rect: LayoutRect, x: number, y: number) =>
  x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;

/** The boxes under a cell, deepest first. */
export function getLayoutBoxesAt(frame: LayoutFrame, x: number, y: number) {
  const result: { box: LayoutBox; depth: number }[] = [];
  const visit = (box: LayoutBox, depth: number) => {
    if (!containsPoint(box.clip, x, y)) return;
    result.push({ box, depth });
    for (const child of box.children) visit(child, depth + 1);
  };
  visit(frame.root, 0);
  result.sort((a, b) => b.box.layer - a.box.layer || b.depth - a.depth);
  return result.map(({ box }) => box);
}

export function getScrollViewBox(frame: LayoutFrame, scrollView: ScrollView) {
  const visit = (box: LayoutBox): LayoutBox | undefined => {
    if (box.scrollView === scrollView) return box;
    for (const child of box.children) {
      const match = visit(child);
      if (match) return match;
    }
    return undefined;
  };
  return visit(frame.root);
}

/** The scroll views under a cell, innermost first. */
export function getScrollViewsAt(frame: LayoutFrame, x: number, y: number) {
  const result: { scrollView: ScrollView; depth: number }[] = [];
  const visit = (box: LayoutBox, depth: number) => {
    if (!containsPoint(box.clip, x, y)) return;
    if (box.scrollView && containsPoint(box.rect, x, y)) result.push({ scrollView: box.scrollView, depth });
    for (const child of box.children) visit(child, depth + 1);
  };
  visit(frame.root, 0);
  result.sort((a, b) => b.depth - a.depth);
  return result.map((entry) => entry.scrollView);
}
