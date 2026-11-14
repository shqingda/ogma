// The render loop shared by the screens: focus, overlays and their focus
// restore, input routing, render throttling, terminal color queries, the
// cell-size reply and the exit restore. The alternate screen (alt-screen.ts)
// draws the frames. Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario
// Zechner; see ../vendor/pi-tui/LICENSE); compared in
// tests/tui-kernel-parity.test.ts.
import { performance } from "node:perf_hooks";
import { isKeyRelease, matchesKey } from "../input/keys.ts";
import { compositeTuiLine } from "../text/ansi.ts";
import { normalizeTerminalOutput } from "../text/terminal-text.ts";
import { sliceByColumn, visibleWidth } from "../text/width.ts";
import { getCapabilities, isImageLine, setCellDimensions } from "../terminal/image.ts";
import type { Terminal } from "../terminal/process-terminal.ts";
import {
  type Component,
  Container,
  CURSOR_MARKER,
  dispatchMouseEvent,
  FAKE_CURSOR_END,
  FAKE_CURSOR_START,
  isFocusable,
  type TuiMouseDispatchResult,
  type TuiMouseEvent,
} from "./component.ts";
import {
  parseOscColorResponse,
  parseTerminalColorSchemeReport,
  type RgbColor,
  type TerminalColorScheme,
  type TerminalColors,
} from "./terminal-colors.ts";

export type TuiInputListenerResult = { consume?: boolean; data?: string } | undefined;
export type TuiInputListener = (data: string) => TuiInputListenerResult;

export type OverlayAnchor =
  | "center"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "top-center"
  | "bottom-center"
  | "left-center"
  | "right-center";
export type OverlayMargin = { top?: number; right?: number; bottom?: number; left?: number };
export type SizeValue = number | `${number}%`;
export interface OverlayOptions {
  width?: SizeValue;
  minWidth?: number;
  maxHeight?: SizeValue;
  anchor?: OverlayAnchor;
  offsetX?: number;
  offsetY?: number;
  row?: SizeValue;
  col?: SizeValue;
  margin?: OverlayMargin | number;
  /** Shown only while this returns true for the terminal size. */
  visible?: (termWidth: number, termHeight: number) => boolean;
  /** Shown without taking focus. */
  nonCapturing?: boolean;
}
export type OverlayBounds = { row: number; col: number; width: number; height: number };
export interface OverlayHandle {
  hide(): void;
  setHidden(hidden: boolean): void;
  isHidden(): boolean;
  focus(): void;
  unfocus(options?: { target: Component | null }): void;
  isFocused(): boolean;
  getBounds(): OverlayBounds | undefined;
}
export type TuiStopOptions = { preserveScreen?: boolean };

type OverlayEntry = {
  component: Component;
  options?: OverlayOptions;
  preFocus: Component | null;
  hidden: boolean;
  focusOrder: number;
  bounds?: OverlayBounds;
};
type RenderedOverlay = { entry: OverlayEntry; row: number; col: number; width: number; height: number };
// Whether focus goes back to an overlay after the user moved it elsewhere:
// "eligible" while the overlay holds it, "blocked" while another component
// does, resuming at the overlay or at a target named by unfocus().
type OverlayFocusRestore =
  | { status: "inactive" }
  | { status: "eligible"; overlay: OverlayEntry }
  | {
      status: "blocked";
      overlay: OverlayEntry;
      blockedBy: Component | null;
      resume: { status: "restore-overlay" } | { status: "focus-target"; target: Component | null };
    };
type ColorQuery = {
  palette: (RgbColor | undefined)[];
  replied: Set<string>;
  foreground?: RgbColor;
  background?: RgbColor;
  deliver: ((colors: TerminalColors) => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const PALETTE_SIZE = 16;
/** OSC 10 and 11, and OSC 4 for each palette color. */
const COLOR_REPLY_COUNT = 2 + PALETTE_SIZE;
// Colors, palette 0-15 and a trailing DA1 request: every terminal answers DA1
// and in order, so its reply ends the color replies, even where unanswered.
const COLOR_QUERY = `\x1b]10;?\x07\x1b]11;?\x07${Array.from({ length: PALETTE_SIZE }, (_, index) => `\x1b]4;${index};?\x07`).join("")}\x1b[c`;
const DEVICE_ATTRIBUTES_REPLY = /^\x1b\[\?[\d;]*c$/;
const CELL_SIZE_REPLY = /^\x1b\[6;(\d+);(\d+)t$/;
const PERCENT = /^(\d+(?:\.\d+)?)%$/;
// CURSOR_MARKER, FAKE_CURSOR_START, the text, FAKE_CURSOR_END; truncation right after the cursor drops the end.
const FOCUSED_FAKE_CURSOR = /(\x1b_pi:c\x07)\x1b_pi:fc\x07(.*?)(?:\x1b_pi:\/fc\x07|$)/s;
export const SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";
const MIN_RENDER_INTERVAL_MS = 16;

function parseSizeValue(value: SizeValue | undefined, reference: number) {
  if (value === undefined) return undefined;
  if (typeof value === "number") return value;
  const match = PERCENT.exec(value);
  return match ? Math.floor((reference * Number.parseFloat(match[1]!)) / 100) : undefined;
}

function anchorRow(anchor: OverlayAnchor, height: number, availHeight: number, marginTop: number) {
  switch (anchor) {
    case "top-left":
    case "top-center":
    case "top-right":
      return marginTop;
    case "bottom-left":
    case "bottom-center":
    case "bottom-right":
      return marginTop + availHeight - height;
    default:
      return marginTop + Math.floor((availHeight - height) / 2);
  }
}

function anchorCol(anchor: OverlayAnchor, width: number, availWidth: number, marginLeft: number) {
  switch (anchor) {
    case "top-left":
    case "left-center":
    case "bottom-left":
      return marginLeft;
    case "top-right":
    case "right-center":
    case "bottom-right":
      return marginLeft + availWidth - width;
    default:
      return marginLeft + Math.floor((availWidth - width) / 2);
  }
}

/** Where an overlay goes: its width, row, column and height limit. */
export function resolveOverlayLayout(
  options: OverlayOptions | undefined,
  overlayHeight: number,
  termWidth: number,
  termHeight: number,
) {
  const opt = options ?? {};
  const margin =
    typeof opt.margin === "number"
      ? { top: opt.margin, right: opt.margin, bottom: opt.margin, left: opt.margin }
      : (opt.margin ?? {});
  const marginTop = Math.max(0, margin.top ?? 0);
  const marginRight = Math.max(0, margin.right ?? 0);
  const marginBottom = Math.max(0, margin.bottom ?? 0);
  const marginLeft = Math.max(0, margin.left ?? 0);
  const availWidth = Math.max(1, termWidth - marginLeft - marginRight);
  const availHeight = Math.max(1, termHeight - marginTop - marginBottom);
  let width = parseSizeValue(opt.width, termWidth) ?? Math.min(80, availWidth);
  if (opt.minWidth !== undefined) width = Math.max(width, opt.minWidth);
  width = Math.max(1, Math.min(width, availWidth));
  let maxHeight = parseSizeValue(opt.maxHeight, termHeight);
  if (maxHeight !== undefined) maxHeight = Math.max(1, Math.min(maxHeight, availHeight));
  const height = maxHeight !== undefined ? Math.min(overlayHeight, maxHeight) : overlayHeight;
  const anchor = opt.anchor ?? "center";
  let row: number;
  if (opt.row === undefined) row = anchorRow(anchor, height, availHeight, marginTop);
  else if (typeof opt.row === "number") row = opt.row;
  else {
    // 0% is the top, 100% the bottom, inside the bounds.
    const match = PERCENT.exec(opt.row);
    row = match
      ? marginTop + Math.floor(Math.max(0, availHeight - height) * (Number.parseFloat(match[1]!) / 100))
      : anchorRow("center", height, availHeight, marginTop);
  }
  let col: number;
  if (opt.col === undefined) col = anchorCol(anchor, width, availWidth, marginLeft);
  else if (typeof opt.col === "number") col = opt.col;
  else {
    const match = PERCENT.exec(opt.col);
    col = match
      ? marginLeft + Math.floor(Math.max(0, availWidth - width) * (Number.parseFloat(match[1]!) / 100))
      : anchorCol("center", width, availWidth, marginLeft);
  }
  if (opt.offsetY !== undefined) row += opt.offsetY;
  if (opt.offsetX !== undefined) col += opt.offsetX;
  row = Math.max(marginTop, Math.min(row, termHeight - marginBottom - height));
  col = Math.max(marginLeft, Math.min(col, termWidth - marginRight - width));
  return { width, row, col, maxHeight };
}

export abstract class TuiBase extends Container {
  abstract readonly mode: "regular" | "fullscreen";
  terminal: Terminal;
  /** Called on Shift+Ctrl+D before input reaches the focused component. */
  onDebug?: () => void;
  protected fullRedrawCount = 0;
  protected stopped = false;
  protected readonly logDirectory: string | undefined;
  private focusedComponent: Component | null = null;
  private readonly inputListeners = new Set<TuiInputListener>();
  private renderRequested = false;
  private immediateRenderScheduled = false;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
  private lastRenderAt = 0;
  private showHardwareCursor = false;
  private clearOnShrink = false;
  // Color queries awaiting their DA1 reply, oldest first; replies belong to
  // the oldest. They stay after a timeout to collect late replies.
  private readonly pendingColorQueries: ColorQuery[] = [];
  private readonly colorSchemeListeners = new Set<(scheme: TerminalColorScheme) => void>();
  private colorSchemeNotifications = false;
  private focusOrderCounter = 0;
  private readonly overlayStack: OverlayEntry[] = [];
  private renderedOverlayLayouts: RenderedOverlay[] = [];
  private overlayFocusRestore: OverlayFocusRestore = { status: "inactive" };

  constructor(terminal: Terminal, showHardwareCursor?: boolean, logDirectory?: string) {
    super();
    this.terminal = terminal;
    this.logDirectory = logDirectory;
    if (showHardwareCursor !== undefined) this.showHardwareCursor = showHardwareCursor;
  }

  get hasOverlayEntries() {
    return this.overlayStack.length > 0;
  }

  protected abstract doRender(): void;
  protected resetRenderState() {}
  protected beforeTerminalStart() {}
  protected afterTerminalStart() {}
  protected beforeTerminalStop(_options: TuiStopOptions) {}
  protected afterTerminalStop(_options: TuiStopOptions) {}

  /** Resets written before the terminal's own when the process exits without stop(). */
  protected getExitRestorePrefix() {
    return `${this.colorSchemeNotifications ? "\x1b[?2031l" : ""}\x1b[?25h`;
  }
  /** Resets written after the terminal's own when the process exits without stop(). */
  protected getExitRestoreSuffix() {
    return "";
  }
  // For exits that skip stop(), such as process.exit(); hard kills run no JavaScript.
  private readonly exitRestoreHandler = () => {
    if (this.stopped) return;
    try {
      this.terminal.restoreOnExit?.(this.getExitRestorePrefix(), this.getExitRestoreSuffix());
    } catch {
      // Never throw from an exit handler.
    }
  };

  get fullRedraws() {
    return this.fullRedrawCount;
  }

  getShowHardwareCursor() {
    return this.showHardwareCursor;
  }
  setShowHardwareCursor(enabled: boolean) {
    if (this.showHardwareCursor === enabled) return;
    this.showHardwareCursor = enabled;
    if (!enabled) this.hideTerminalCursor();
    this.requestRender();
  }
  getClearOnShrink() {
    return this.clearOnShrink;
  }
  setClearOnShrink(enabled: boolean) {
    this.clearOnShrink = enabled;
  }

  getFocusedComponent() {
    return this.focusedComponent;
  }
  setFocus(component: Component | null) {
    this.setFocusInternal(component, "clear");
  }

  private setFocusInternal(component: Component | null, overlayFocusRestore: "clear" | "preserve") {
    const previousFocus = this.focusedComponent;
    let nextFocus = component;
    const previousFocusedOverlay = previousFocus
      ? this.overlayStack.find((entry) => entry.component === previousFocus && this.isOverlayVisible(entry))
      : undefined;
    const nextFocusIsOverlay = nextFocus ? this.overlayStack.some((entry) => entry.component === nextFocus) : false;
    const restore = this.getVisibleOverlayFocusRestore();
    if (nextFocus && !nextFocusIsOverlay) {
      if (restore.status === "blocked" && restore.blockedBy === previousFocus) {
        if (restore.resume.status === "focus-target" || !this.isComponentMounted(restore.blockedBy))
          nextFocus = this.resolveBlockedOverlayFocusResume(restore);
        else
          this.overlayFocusRestore = {
            status: "blocked",
            overlay: restore.overlay,
            blockedBy: nextFocus,
            resume: restore.resume,
          };
      } else if (
        previousFocusedOverlay &&
        restore.status !== "inactive" &&
        restore.overlay === previousFocusedOverlay &&
        !this.isOverlayFocusAncestor(previousFocusedOverlay, nextFocus)
      ) {
        this.overlayFocusRestore = {
          status: "blocked",
          overlay: previousFocusedOverlay,
          blockedBy: nextFocus,
          resume: { status: "restore-overlay" },
        };
      }
    } else if (nextFocus === null) {
      if (restore.status === "blocked" && restore.blockedBy === previousFocus)
        nextFocus = this.resolveBlockedOverlayFocusResume(restore);
      else if (overlayFocusRestore === "clear") this.clearOverlayFocusRestore();
    }
    if (isFocusable(this.focusedComponent)) this.focusedComponent.focused = false;
    this.focusedComponent = nextFocus;
    if (isFocusable(nextFocus)) nextFocus.focused = true;
    const focusedOverlay = nextFocus
      ? this.overlayStack.find((entry) => entry.component === nextFocus && this.isOverlayVisible(entry))
      : undefined;
    if (focusedOverlay) this.overlayFocusRestore = { status: "eligible", overlay: focusedOverlay };
  }

  private clearOverlayFocusRestore() {
    this.overlayFocusRestore = { status: "inactive" };
  }
  private clearOverlayFocusRestoreFor(overlay: OverlayEntry) {
    if (this.overlayFocusRestore.status !== "inactive" && this.overlayFocusRestore.overlay === overlay)
      this.clearOverlayFocusRestore();
  }
  private resolveBlockedOverlayFocusResume(restore: Extract<OverlayFocusRestore, { status: "blocked" }>) {
    if (restore.resume.status === "restore-overlay") return restore.overlay.component;
    this.clearOverlayFocusRestore();
    return restore.resume.target;
  }
  private getVisibleOverlayFocusRestore(): OverlayFocusRestore {
    const restore = this.overlayFocusRestore;
    if (restore.status === "inactive") return restore;
    if (!this.overlayStack.includes(restore.overlay) || !this.isOverlayVisible(restore.overlay))
      return { status: "inactive" };
    return restore;
  }
  private isOverlayFocusAncestor(entry: OverlayEntry, component: Component | null) {
    const visited = new Set<Component>();
    let current = entry.preFocus;
    while (current && !visited.has(current)) {
      visited.add(current);
      if (current === component) return true;
      const from = current;
      current = this.overlayStack.find((overlay) => overlay.component === from)?.preFocus ?? null;
    }
    return false;
  }
  private retargetOverlayPreFocus(removed: OverlayEntry) {
    for (const overlay of this.overlayStack)
      if (overlay !== removed && overlay.preFocus === removed.component) overlay.preFocus = removed.preFocus;
  }

  protected getMountedRoots(): readonly Component[] {
    return this.children;
  }
  private isComponentMounted(component: Component | null) {
    return this.getMountedRoots().some((child) => this.containsComponent(child, component));
  }
  private containsComponent(root: Component, target: Component | null): boolean {
    if (root === target) return true;
    if (!(root instanceof Container)) return false;
    return root.children.some((child) => this.containsComponent(child, target));
  }

  /** Show a component on top of the content; the handle hides, refocuses or measures it. */
  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
    const entry: OverlayEntry = {
      component,
      ...(options === undefined ? {} : { options }),
      preFocus: this.focusedComponent,
      hidden: false,
      focusOrder: ++this.focusOrderCounter,
    };
    this.overlayStack.push(entry);
    if (!options?.nonCapturing && this.isOverlayVisible(entry)) this.setFocus(component);
    this.hideTerminalCursor();
    this.requestRender();
    const refocusAfter = () => {
      const top = this.getTopmostVisibleOverlay();
      this.setFocus(top?.component ?? entry.preFocus);
    };
    return {
      hide: () => {
        const index = this.overlayStack.indexOf(entry);
        if (index === -1) return;
        this.clearOverlayFocusRestoreFor(entry);
        this.retargetOverlayPreFocus(entry);
        this.overlayStack.splice(index, 1);
        if (this.focusedComponent === component) refocusAfter();
        if (this.overlayStack.length === 0) this.hideTerminalCursor();
        this.requestRender();
      },
      setHidden: (hidden) => {
        if (entry.hidden === hidden) return;
        entry.hidden = hidden;
        if (hidden) {
          this.clearOverlayFocusRestoreFor(entry);
          if (this.focusedComponent === component) refocusAfter();
        } else if (!options?.nonCapturing && this.isOverlayVisible(entry)) {
          entry.focusOrder = ++this.focusOrderCounter;
          this.setFocus(component);
        }
        this.requestRender();
      },
      isHidden: () => entry.hidden,
      focus: () => {
        if (!this.overlayStack.includes(entry) || !this.isOverlayVisible(entry)) return;
        entry.focusOrder = ++this.focusOrderCounter;
        this.setFocus(component);
        this.requestRender();
      },
      unfocus: (unfocusOptions) => {
        const isFocused = this.focusedComponent === component;
        const restore = this.overlayFocusRestore;
        const pendingRestore = restore.status !== "inactive" && restore.overlay === entry;
        if (!isFocused && !pendingRestore) return;
        if (restore.status === "blocked" && restore.overlay === entry && this.focusedComponent === restore.blockedBy) {
          if (unfocusOptions)
            this.overlayFocusRestore = {
              status: "blocked",
              overlay: entry,
              blockedBy: restore.blockedBy,
              resume: { status: "focus-target", target: unfocusOptions.target },
            };
          else this.clearOverlayFocusRestore();
          this.requestRender();
          return;
        }
        this.clearOverlayFocusRestoreFor(entry);
        if (isFocused || unfocusOptions) {
          const top = this.getTopmostVisibleOverlay();
          const fallback = top && top !== entry ? top.component : entry.preFocus;
          this.setFocus(unfocusOptions ? unfocusOptions.target : fallback);
        }
        this.requestRender();
      },
      isFocused: () => this.focusedComponent === component,
      getBounds: () =>
        this.overlayStack.includes(entry) && this.isOverlayVisible(entry) && entry.bounds
          ? { ...entry.bounds }
          : undefined,
    };
  }

  /** Hide the topmost overlay and give focus back. */
  hideOverlay() {
    const overlay = this.overlayStack[this.overlayStack.length - 1];
    if (!overlay) return;
    this.clearOverlayFocusRestoreFor(overlay);
    this.retargetOverlayPreFocus(overlay);
    this.overlayStack.pop();
    if (this.focusedComponent === overlay.component) {
      const top = this.getTopmostVisibleOverlay();
      this.setFocus(top?.component ?? overlay.preFocus);
    }
    if (this.overlayStack.length === 0) this.hideTerminalCursor();
    this.requestRender();
  }

  /** Hidden while running; after stop() the shell owns the cursor. */
  private hideTerminalCursor() {
    if (!this.stopped) this.terminal.hideCursor();
  }

  hasOverlay() {
    return this.overlayStack.some((overlay) => this.isOverlayVisible(overlay));
  }
  protected isOverlayFocused() {
    return this.overlayStack.some(
      (entry) => entry.component === this.focusedComponent && this.isOverlayVisible(entry),
    );
  }
  /** A clicked control inside an overlay leaves the overlay owning keyboard focus. */
  protected resolveMouseFocusTarget(component: Component) {
    for (let index = this.overlayStack.length - 1; index >= 0; index--) {
      const overlay = this.overlayStack[index]!;
      if (this.isOverlayVisible(overlay) && this.containsComponent(overlay.component, component))
        return overlay.component;
    }
    return component;
  }
  /** Dispatch to the topmost overlay under the pointer. */
  protected dispatchMouseToOverlay(event: TuiMouseEvent): { hit: boolean; result?: TuiMouseDispatchResult } {
    for (let index = this.renderedOverlayLayouts.length - 1; index >= 0; index--) {
      const layout = this.renderedOverlayLayouts[index]!;
      if (
        event.screenX < layout.col ||
        event.screenX >= layout.col + layout.width ||
        event.screenY < layout.row ||
        event.screenY >= layout.row + layout.height
      )
        continue;
      const result = dispatchMouseEvent(layout.entry.component, {
        ...event,
        x: event.screenX - layout.col,
        y: event.screenY - layout.row,
        width: layout.width,
        height: layout.height,
      });
      return result
        ? { hit: true, result: result.focus ? { ...result, focusTarget: layout.entry.component } : result }
        : { hit: true };
    }
    return { hit: false };
  }
  private isOverlayVisible(entry: OverlayEntry) {
    if (entry.hidden) return false;
    return entry.options?.visible ? entry.options.visible(this.terminal.columns, this.terminal.rows) : true;
  }
  /** The frontmost visible overlay that takes focus. */
  private getTopmostVisibleOverlay() {
    let topmost: OverlayEntry | undefined;
    for (const overlay of this.overlayStack) {
      if (overlay.options?.nonCapturing || !this.isOverlayVisible(overlay)) continue;
      if (!topmost || overlay.focusOrder > topmost.focusOrder) topmost = overlay;
    }
    return topmost;
  }

  override invalidate() {
    for (const root of this.getMountedRoots()) root.invalidate();
    for (const overlay of this.overlayStack) overlay.component.invalidate();
  }

  start() {
    this.stopped = false;
    process.off("exit", this.exitRestoreHandler);
    process.on("exit", this.exitRestoreHandler);
    this.beforeTerminalStart();
    this.terminal.start(
      (data) => this.handleTerminalInput(data),
      () => this.requestRender(),
    );
    this.afterTerminalStart();
    this.terminal.hideCursor();
    if (this.colorSchemeNotifications) this.terminal.write("\x1b[?2031h");
    // The cell size in pixels (CSI 16 t) only matters for images.
    if (getCapabilities().images) this.terminal.write("\x1b[16t");
    this.requestRender();
  }

  addInputListener(listener: TuiInputListener) {
    this.inputListeners.add(listener);
    return () => {
      this.inputListeners.delete(listener);
    };
  }
  removeInputListener(listener: TuiInputListener) {
    this.inputListeners.delete(listener);
  }

  onTerminalColorSchemeChange(listener: (scheme: TerminalColorScheme) => void) {
    this.colorSchemeListeners.add(listener);
    return () => {
      this.colorSchemeListeners.delete(listener);
    };
  }
  setTerminalColorSchemeNotifications(enabled: boolean) {
    if (this.colorSchemeNotifications === enabled) return;
    this.colorSchemeNotifications = enabled;
    if (!this.stopped) this.terminal.write(enabled ? "\x1b[?2031h" : "\x1b[?2031l");
  }

  stop(options: TuiStopOptions = {}) {
    this.stopped = true;
    process.off("exit", this.exitRestoreHandler);
    this.cancelRenderTimer();
    if (this.colorSchemeNotifications) this.terminal.write("\x1b[?2031l");
    this.beforeTerminalStop(options);
    this.terminal.showCursor();
    this.terminal.stop();
    this.afterTerminalStop(options);
  }

  renderNow(force = false) {
    if (force) this.resetRenderState();
    this.renderRequested = false;
    this.cancelRenderTimer();
    this.lastRenderAt = performance.now();
    this.doRender();
  }

  /** Render on the next tick, at most once per 16 ms; `force` redraws everything now. */
  requestRender(force = false) {
    if (force) {
      this.resetRenderState();
      this.requestImmediateRender();
      return;
    }
    if (this.renderRequested) return;
    this.renderRequested = true;
    process.nextTick(() => this.scheduleRender());
  }

  private requestImmediateRender() {
    this.cancelRenderTimer();
    this.renderRequested = true;
    if (this.immediateRenderScheduled) return;
    this.immediateRenderScheduled = true;
    process.nextTick(() => {
      this.immediateRenderScheduled = false;
      if (this.stopped || !this.renderRequested) return;
      // A throttled frame queued before this tick must not delay input.
      this.cancelRenderTimer();
      this.renderRequested = false;
      this.lastRenderAt = performance.now();
      this.doRender();
    });
  }

  private cancelRenderTimer() {
    if (!this.renderTimer) return;
    clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
  }

  private scheduleRender() {
    if (this.stopped || this.renderTimer || !this.renderRequested) return;
    const delay = Math.max(0, MIN_RENDER_INTERVAL_MS - (performance.now() - this.lastRenderAt));
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (this.stopped || !this.renderRequested) return;
      this.renderRequested = false;
      this.lastRenderAt = performance.now();
      this.doRender();
      if (this.renderRequested) this.scheduleRender();
    }, delay);
  }

  private handleTerminalInput(input: string) {
    if (this.consumeColorReply(input) || this.consumeColorSchemeReport(input)) return;
    let data = input;
    if (this.inputListeners.size > 0) {
      for (const listener of this.inputListeners) {
        const result = listener(data);
        if (result?.consume) return;
        if (result?.data !== undefined) data = result.data;
      }
      if (data.length === 0) return;
    }
    if (this.consumeCellSizeReply(data)) return;
    if (this.onDebug && matchesKey(data, "shift+ctrl+d")) {
      this.onDebug();
      return;
    }
    // A focused overlay may have become invisible (resize, visible()).
    const focusedOverlay = this.overlayStack.find((overlay) => overlay.component === this.focusedComponent);
    if (focusedOverlay && !this.isOverlayVisible(focusedOverlay)) {
      const top = this.getTopmostVisibleOverlay();
      if (top) this.setFocus(top.component);
      else this.setFocusInternal(focusedOverlay.preFocus, "preserve");
    }
    if (!this.overlayStack.some((overlay) => overlay.component === this.focusedComponent)) {
      const restore = this.getVisibleOverlayFocusRestore();
      if (restore.status === "eligible") this.setFocus(restore.overlay.component);
      else if (restore.status === "blocked" && restore.blockedBy !== this.focusedComponent) {
        if (restore.resume.status === "restore-overlay") this.setFocus(restore.overlay.component);
        else {
          this.clearOverlayFocusRestore();
          this.setFocus(restore.resume.target);
        }
      }
    }
    // The focused component gets everything, Ctrl+C included.
    const focused = this.focusedComponent;
    if (focused?.handleInput) {
      if (isKeyRelease(data) && !focused.wantsKeyRelease) return;
      focused.handleInput(data);
      // Input is latency-sensitive: skip the throttled timer.
      this.requestImmediateRender();
    }
  }

  private consumeColorReply(data: string) {
    const query = this.pendingColorQueries[0];
    if (!query) return false;
    if (DEVICE_ATTRIBUTES_REPLY.test(data)) {
      this.pendingColorQueries.shift();
      this.completeColorQuery(query);
      return true;
    }
    const reply = parseOscColorResponse(data);
    if (!reply) return false;
    const { target, rgb } = reply;
    const key = String(target);
    if (!query.deliver || query.replied.has(key)) return true;
    query.replied.add(key);
    if (target === "foreground") query.foreground = rgb;
    else if (target === "background") query.background = rgb;
    else if (target < PALETTE_SIZE) query.palette[target] = rgb;
    if (query.replied.size === COLOR_REPLY_COUNT) this.completeColorQuery(query);
    return true;
  }

  private colorQueryResult(query: ColorQuery): TerminalColors {
    const palette = query.palette.every((color) => color !== undefined) ? (query.palette as RgbColor[]) : undefined;
    return { foreground: query.foreground, background: query.background, palette };
  }

  private completeColorQuery(query: ColorQuery) {
    const deliver = query.deliver;
    query.deliver = undefined;
    clearTimeout(query.timer);
    deliver?.(this.colorQueryResult(query));
  }

  private consumeColorSchemeReport(data: string) {
    const scheme = parseTerminalColorSchemeReport(data);
    if (!scheme) return false;
    for (const listener of this.colorSchemeListeners) listener(scheme);
    return true;
  }

  // CSI 6 ; height ; width t
  private consumeCellSizeReply(data: string) {
    const match = CELL_SIZE_REPLY.exec(data);
    if (!match) return false;
    const heightPx = Number.parseInt(match[1]!, 10);
    const widthPx = Number.parseInt(match[2]!, 10);
    if (heightPx <= 0 || widthPx <= 0) return true;
    setCellDimensions({ widthPx, heightPx });
    // Images re-render at the measured size.
    this.invalidate();
    this.requestRender();
    return true;
  }

  /** Overlays drawn over `lines`, lowest focus order first. */
  protected compositeOverlays(lines: string[], termWidth: number, termHeight: number) {
    if (this.overlayStack.length === 0) {
      this.renderedOverlayLayouts = [];
      return lines;
    }
    const result = [...lines];
    for (const entry of this.overlayStack) entry.bounds = undefined;
    const rendered: { entry: OverlayEntry; overlayLines: string[]; row: number; col: number; width: number }[] = [];
    let minLinesNeeded = result.length;
    const visible = this.overlayStack.filter((entry) => this.isOverlayVisible(entry));
    visible.sort((a, b) => a.focusOrder - b.focusOrder);
    for (const entry of visible) {
      // Width and height limit do not depend on the overlay's height.
      const { width, maxHeight } = resolveOverlayLayout(entry.options, 0, termWidth, termHeight);
      let overlayLines = this.resolveFakeCursors(entry.component.render(width));
      if (maxHeight !== undefined && overlayLines.length > maxHeight) overlayLines = overlayLines.slice(0, maxHeight);
      const { row, col } = resolveOverlayLayout(entry.options, overlayLines.length, termWidth, termHeight);
      entry.bounds = { row, col, width, height: overlayLines.length };
      rendered.push({ entry, overlayLines, row, col, width });
      minLinesNeeded = Math.max(minLinesNeeded, row + overlayLines.length);
    }
    this.renderedOverlayLayouts = rendered.map(({ entry, row, col, width, overlayLines }) => ({
      entry,
      row,
      col,
      width,
      height: overlayLines.length,
    }));
    // At least the terminal height, so overlay rows are screen rows.
    const workingHeight = Math.max(result.length, termHeight, minLinesNeeded);
    while (result.length < workingHeight) result.push("");
    const viewportStart = Math.max(0, workingHeight - termHeight);
    for (const { overlayLines, row, col, width } of rendered) {
      for (let i = 0; i < overlayLines.length; i++) {
        const index = viewportStart + row + i;
        if (index < 0 || index >= result.length) continue;
        const line = overlayLines[i]!;
        const clipped = visibleWidth(line) > width ? sliceByColumn(line, 0, width, true) : line;
        result[index] = compositeTuiLine(result[index]!, clipped, col, width, termWidth);
      }
    }
    return result;
  }

  /** Each text line normalized, cursor markers dropped, and every style reset at its end. */
  protected applyLineResets(lines: string[]) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!isImageLine(line)) lines[i] = normalizeTerminalOutput(line.replaceAll(CURSOR_MARKER, "")) + SEGMENT_RESET;
    }
    return lines;
  }

  /**
   * The cursor marker's position within the bottom `height` lines, removed
   * from that line; the first marker from the bottom wins.
   */
  protected extractCursorPosition(lines: string[], height: number) {
    const top = Math.max(0, lines.length - height);
    for (let row = lines.length - 1; row >= top; row--) {
      const line = lines[row]!;
      const index = line.indexOf(CURSOR_MARKER);
      if (index === -1) continue;
      const col = visibleWidth(line.slice(0, index));
      lines[row] = line.replaceAll(CURSOR_MARKER, "");
      return { row, col };
    }
    return null;
  }

  /**
   * Fake cursors as reverse video. With the hardware cursor shown, the one
   * right after the cursor marker goes: the terminal draws it there.
   */
  protected resolveFakeCursors(lines: string[]) {
    return lines.map((line) => {
      if (!line.includes(FAKE_CURSOR_START)) return line;
      const resolved = this.showHardwareCursor ? line.replace(FOCUSED_FAKE_CURSOR, "$1$2") : line;
      return resolved.replaceAll(FAKE_CURSOR_START, "\x1b[7m").replaceAll(FAKE_CURSOR_END, "\x1b[27m");
    });
  }

  /**
   * The terminal's default colors and palette 0-15. Resolves on the DA1
   * reply, when every color replied, or at the timeout with what arrived;
   * `onLateReply` gets the replies completed after it.
   */
  queryTerminalColors({
    timeoutMs,
    onLateReply,
  }: {
    timeoutMs: number;
    onLateReply?: (colors: TerminalColors) => void;
  }) {
    return new Promise<TerminalColors>((resolve) => {
      const query: ColorQuery = {
        palette: Array.from({ length: PALETTE_SIZE }, () => undefined),
        replied: new Set(),
        deliver: resolve,
        timer: undefined,
      };
      query.timer = setTimeout(() => {
        query.deliver = onLateReply;
        resolve(this.colorQueryResult(query));
      }, timeoutMs);
      this.pendingColorQueries.push(query);
      this.terminal.write(COLOR_QUERY);
    });
  }
}
