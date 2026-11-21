// The full-screen TUI: draws on the alternate screen, owns scrolling, mouse
// selection and copy, transcript search, link clicks and Kitty image
// placement, and writes only the rows that changed. On exit it prints the
// last document to the main screen. Ported from pi-tui 1.5.2 (MIT, Copyright
// (c) 2025 Mario Zechner; see ../LICENSE.pi-tui); compared in
// tests/tui-kernel-parity.test.ts. Windows right-click paste is left out.
import { performance } from "node:perf_hooks";
import { ScrollView } from "../components/scroll-view.ts";
import { getKeybindings } from "../input/keybindings.ts";
import { isKeyRelease } from "../input/keys.ts";
import { compositeTuiLine } from "../text/ansi.ts";
import { getGraphemeCellRange, getOsc8LinkAtColumn, stripTerminalSequences } from "../text/terminal-text.ts";
import { extractAnsiCode, getWordSegmenter, sliceByColumn, truncateToWidth, visibleWidth } from "../text/width.ts";
import {
  deleteAllKittyImages,
  deleteAllKittyPlacements,
  deleteKittyImage,
  getCapabilities,
  getKittyImagePlacement,
  getKittyImagePlacementRows,
  type ImageProtocol,
  isImageLine,
  setCapabilities,
  type TerminalCapabilities,
} from "../terminal/image.ts";
import type { Terminal } from "../terminal/process-terminal.ts";
import {
  AltScreenSearchComponent,
  AltScreenSearchIndex,
  type AltScreenSearchMatch,
  getAltScreenSearchMatchKey,
} from "./alt-screen-search.ts";
import { AltScreenFlashContainer } from "./alt-screen-flash.ts";
import {
  type Component,
  Container,
  CURSOR_MARKER,
  dispatchMouseEvent,
  retargetMouseEvent,
  type TuiMouseDispatchResult,
  type TuiMouseDispatchTarget,
  type TuiMouseEvent,
  type TuiMouseEventType,
} from "./component.ts";
import {
  getLayoutBoxesAt,
  getLayoutNode,
  getScrollbarGeometry,
  getScrollViewBox,
  getScrollViewsAt,
  type LayoutFrame,
  OSC133_ZONE_PREFIX,
  renderLayoutFrame,
  type ScrollbarGeometry,
} from "./layout.ts";
import { type OverlayHandle, type TuiInputListenerResult, TuiBase, type TuiStopOptions } from "./tui-base.ts";
import { WheelScrollAccelerator, type WheelScrollLines } from "./wheel-scroll.ts";

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const DISABLE_AUTOWRAP = "\x1b[?7l";
const ENABLE_AUTOWRAP = "\x1b[?7h";
const ENABLE_BUTTON_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1004h\x1b[?1006h";
const ENABLE_ALL_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l";
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const BEGIN_SYNCHRONIZED_OUTPUT = "\x1b[?2026h";
const END_SYNCHRONIZED_OUTPUT = "\x1b[?2026l";
const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;
const SGR_MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const PAGE_SCROLL_OVERLAP = 4;
const ALT_WHEEL_SCROLL_MULTIPLIER = 5;
const MAX_CACHED_OFFSCREEN_KITTY_IMAGES = 16;
const MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES = 64 * 1024 * 1024;
const DOUBLE_CLICK_INTERVAL_MS = 500;
const COPY_ERROR_FLASH_DURATION_MS = 5000;
// The screen owns mouse selection, so double-click uses iTerm2's default
// "characters considered part of a word".
const WORD_SELECTION_JOINERS = new Set(["/", "-", "+", "\\", "~", "_", "."]);
const wordSegmenter = getWordSegmenter();

export interface TuiAltScreenOptions {
  /** Lines per wheel event, or "auto" to follow the scroll speed. */
  wheelScrollLines?: WheelScrollLines;
  /** Report the mouse: wheel, selection, clicks. Default true. */
  mouse?: boolean;
  searchMatchStyle?: (text: string) => string;
  searchCurrentMatchStyle?: (text: string) => string;
  searchNavigationButtonStyle?: (text: string, hovered: boolean) => string;
  /** A label at the bottom while scrolled up from following output; click it to return. */
  scrollToEndIndicator?: () => string;
  openUrl?: (url: string) => void;
  /** Copy a selection when the button is released. Default true. */
  copyOnSelect?: boolean;
  /** Copies text; true on success, or an error message. Default: OSC 52. */
  copySelection?: (text: string) => Promise<boolean | string>;
}

type SelectionPoint = { row: number; col: number; scrollView?: ScrollView; boundary?: boolean };
type SelectionRange = { start: SelectionPoint; end: SelectionPoint };
type RawMouseEvent = { button: number; x: number; y: number; release: boolean };
type WheelEvent = { direction: -1 | 1; x: number; y: number; button: number };
type CachedKittyImage = { transmissionGeneration: number; transmissionBytes: number; estimatedDecodedBytes: number };
type ActiveSearch = {
  component: AltScreenSearchComponent;
  index: AltScreenSearchIndex;
  overlay?: OverlayHandle;
  query: string;
  matches: AltScreenSearchMatch[];
  selectedIndex: number;
  selectedKey?: string;
  anchorRow: number;
  selectionMode: "query" | "next" | "previous" | "retain";
};

export class TuiAltScreen extends TuiBase {
  readonly mode = "fullscreen";
  private previousScreen: string[] = [];
  private previousScreenWidth = 0;
  private previousScreenHeight = 0;
  private layoutRoot: Component | undefined;
  private currentLayout: LayoutFrame | undefined;
  private readonly implicitScrollView: ScrollView;
  private readonly flashes: AltScreenFlashContainer;
  private altScreenActive = false;
  private imageProtocol: ImageProtocol = null;
  private savedCapabilities: TerminalCapabilities | undefined;
  private readonly uploadedKittyImages = new Map<number, CachedKittyImage>();
  private selectionAnchor: SelectionPoint | undefined;
  private selectionFocus: SelectionPoint | undefined;
  private selectionGranularity: "character" | "word" | "line" = "character";
  private selectionInitialRange: SelectionRange | undefined;
  private lastClick:
    | { timestamp: number; count: number; row: number; scrollView?: ScrollView; wordStart: number; wordEnd: number }
    | undefined;
  private selectionDragPointer: { x: number; y: number } | undefined;
  private selectionAutoScrollDirection: -1 | 0 | 1 = 0;
  private selectionAutoScrollTimer: ReturnType<typeof setInterval> | undefined;
  private selectionPressActive = false;
  private scrollbarDrag: { scrollView: ScrollView; grabOffset: number } | undefined;
  private scrollbarHover: ScrollView | undefined;
  private scrollToEndIndicatorRect: { row: number; column: number; width: number } | undefined;
  private activeSearch: ActiveSearch | undefined;
  private pressedUrl: string | undefined;
  private selectionDragged = false;
  private mouseCapture: TuiMouseDispatchTarget | undefined;
  private mousePressTarget: TuiMouseDispatchTarget | undefined;
  private mousePressPoint: { x: number; y: number } | undefined;
  private mousePressMoved = false;
  private lastComponentClick:
    | { timestamp: number; count: number; component: Component; x: number; y: number }
    | undefined;
  private readonly wheelScroll: WheelScrollAccelerator;
  private readonly mouseEnabled: boolean;
  private readonly searchMatchStyle: (text: string) => string;
  private readonly searchCurrentMatchStyle: (text: string) => string;
  private readonly searchNavigationButtonStyle: (text: string, hovered: boolean) => string;
  private readonly scrollToEndIndicator: (() => string) | undefined;
  private readonly openUrl: ((url: string) => void) | undefined;
  private copyOnSelect: boolean;
  private readonly copySelection: ((text: string) => Promise<boolean | string>) | undefined;

  constructor(terminal: Terminal, showHardwareCursor?: boolean, logDirectory?: string, options: TuiAltScreenOptions = {}) {
    super(terminal, showHardwareCursor, logDirectory);
    // Children added without a layout root scroll as one document.
    const implicitDocument: Component = {
      render: (width) => super.render(width),
      handleMouse: (event) => super.handleMouse(event),
      invalidate: () => {
        for (const child of this.children) child.invalidate();
      },
    };
    this.implicitScrollView = new ScrollView(implicitDocument, { follow: "end", primary: true });
    this.flashes = new AltScreenFlashContainer(() => this.requestRender());
    this.wheelScroll = new WheelScrollAccelerator(options.wheelScrollLines ?? 1);
    this.mouseEnabled = options.mouse ?? true;
    this.searchMatchStyle = options.searchMatchStyle ?? ((text) => `\x1b[4m${text}\x1b[24m`);
    this.searchCurrentMatchStyle = options.searchCurrentMatchStyle ?? ((text) => `\x1b[1;7m${text}\x1b[22;27m`);
    this.searchNavigationButtonStyle = options.searchNavigationButtonStyle ?? ((text) => text);
    this.scrollToEndIndicator = options.scrollToEndIndicator;
    this.openUrl = options.openUrl;
    this.copyOnSelect = options.copyOnSelect ?? true;
    this.copySelection = options.copySelection;
    this.addInputListener((data) => this.handleViewportInput(data));
  }

  get viewportTop() {
    return this.getPrimaryScrollView().scrollTop;
  }
  get isFollowingOutput() {
    return this.getPrimaryScrollView().isFollowingEnd;
  }
  setWheelScrollLines(lines: WheelScrollLines) {
    this.wheelScroll.setLines(lines);
  }
  getCopyOnSelect() {
    return this.copyOnSelect;
  }
  setCopyOnSelect(enabled: boolean) {
    this.copyOnSelect = enabled;
  }
  hasActiveSelection() {
    return this.getActiveSelectionText() !== undefined;
  }
  async copyActiveSelectionToClipboard() {
    const text = this.getActiveSelectionText();
    if (!text) return false;
    return this.copyTextToClipboard(text);
  }
  /** Drop the selection and click history, as before replacing the transcript. */
  resetTextSelection() {
    this.clearTextSelection();
    this.lastClick = undefined;
  }
  /** The last frame's rows as written to the terminal. */
  getScreenLines() {
    return [...this.previousScreen];
  }

  setLayoutRoot(component: Component | undefined) {
    if (this.layoutRoot === component) return;
    this.layoutRoot = component;
    this.currentLayout = undefined;
    this.requestRender();
  }

  override render(width: number): string[] {
    return this.layoutRoot?.render(width) ?? super.render(width);
  }

  protected override getMountedRoots(): readonly Component[] {
    return this.layoutRoot ? [this.layoutRoot] : this.children;
  }

  private getPrimaryScrollView() {
    return this.currentLayout?.primaryScrollView ?? this.implicitScrollView;
  }

  protected override beforeTerminalStart() {
    this.stopSelectionAutoScroll();
    this.selectionPressActive = false;
    this.stopScrollbarHover();
    this.stopScrollbarDrag();
    this.flashes.dispose();
    this.altScreenActive = true;
    const capabilities = getCapabilities();
    this.imageProtocol = capabilities.images;
    this.uploadedKittyImages.clear();
    // iTerm2 images scroll with the text, which the redraws break.
    if (capabilities.images === "iterm2") {
      this.savedCapabilities = capabilities;
      setCapabilities({ ...capabilities, images: null });
      this.invalidate();
    }
    this.selectionAnchor = undefined;
    this.selectionFocus = undefined;
    this.selectionGranularity = "character";
    this.selectionInitialRange = undefined;
    this.lastClick = undefined;
    this.pressedUrl = undefined;
    this.selectionDragged = false;
    this.clearComponentMouseGesture();
    this.lastComponentClick = undefined;
    this.resetRenderState();
    const term = process.env.TERM?.toLowerCase() ?? "";
    // Multiplexers lag when every pointer move is forwarded; button motion
    // keeps clicks, wheel, selection and scrollbar dragging.
    const multiplexer =
      process.env.TMUX !== undefined ||
      process.env.ZELLIJ !== undefined ||
      process.env.STY !== undefined ||
      term.startsWith("tmux") ||
      term.startsWith("screen");
    const mouse = this.mouseEnabled ? (multiplexer ? ENABLE_BUTTON_MOTION_MOUSE : ENABLE_ALL_MOTION_MOUSE) : "";
    this.terminal.write(`${ENTER_ALT_SCREEN}${DISABLE_AUTOWRAP}${mouse}\x1b[2J\x1b[H\x1b[?25l`);
  }

  protected override beforeTerminalStop(_options: TuiStopOptions) {
    this.closeSearch();
    this.stopSelectionAutoScroll();
    this.selectionPressActive = false;
    this.stopScrollbarHover();
    this.stopScrollbarDrag();
    this.clearComponentMouseGesture();
    this.flashes.dispose();
    if (!this.altScreenActive) return;
    this.terminal.write(
      `${BEGIN_SYNCHRONIZED_OUTPUT}${this.deleteKittyImages()}${this.mouseEnabled ? DISABLE_MOUSE : ""}${ENABLE_AUTOWRAP}${END_SYNCHRONIZED_OUTPUT}`,
    );
    this.uploadedKittyImages.clear();
  }

  protected override afterTerminalStop(options: TuiStopOptions) {
    if (!this.altScreenActive) return;
    this.altScreenActive = false;
    if (options.preserveScreen) {
      this.terminal.write(`${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`);
    } else {
      // Print the whole document on the main screen, where scrollback keeps it.
      const width = Math.max(1, this.terminal.columns);
      const documentLines = this.resolveFakeCursors(this.render(width)).map((line) =>
        line.replace(OSC133_ZONE_PREFIX, "").replaceAll(CURSOR_MARKER, ""),
      );
      const lastDocument = this.applyLineResets(documentLines).map((line) =>
        isImageLine(line) || visibleWidth(line) <= width ? line : sliceByColumn(line, 0, width, true),
      );
      let buffer = `${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}${DISABLE_AUTOWRAP}`;
      for (let row = 0; row < lastDocument.length; row++) {
        if (row > 0) buffer += "\r\n";
        buffer += `\r\x1b[2K${lastDocument[row]}`;
      }
      buffer += `\x1b[0m${ENABLE_AUTOWRAP}\r\n\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`;
      this.terminal.write(buffer);
    }
    if (this.savedCapabilities) {
      setCapabilities(this.savedCapabilities);
      this.savedCapabilities = undefined;
    }
  }

  protected override getExitRestorePrefix() {
    const prefix = super.getExitRestorePrefix();
    if (!this.altScreenActive) return prefix;
    return `${END_SYNCHRONIZED_OUTPUT}${this.mouseEnabled ? DISABLE_MOUSE : ""}${ENABLE_AUTOWRAP}${prefix}`;
  }

  protected override getExitRestoreSuffix() {
    // Kitty keyboard flags are per screen: the terminal pops them before leaving it.
    return `${super.getExitRestoreSuffix()}${this.altScreenActive ? `${EXIT_ALT_SCREEN}\x1b[?25h` : ""}`;
  }

  private deleteKittyImages() {
    return this.imageProtocol === "kitty" ? deleteAllKittyImages() : "";
  }

  /**
   * Re-place images the terminal already has instead of sending them again,
   * and evict the least recent offscreen ones past the cache limits.
   */
  private prepareKittyScreen(screen: string[]) {
    const visibleImageIds = new Set<number>();
    const lines = screen.map((line) => {
      const placement = getKittyImagePlacement(line);
      if (!placement) return line;
      visibleImageIds.add(placement.imageId);
      const cached = this.uploadedKittyImages.get(placement.imageId);
      if (cached) this.uploadedKittyImages.delete(placement.imageId);
      this.uploadedKittyImages.set(placement.imageId, {
        transmissionGeneration: placement.transmissionGeneration,
        transmissionBytes: placement.transmissionBytes,
        estimatedDecodedBytes: placement.estimatedDecodedBytes,
      });
      return cached?.transmissionGeneration === placement.transmissionGeneration ? placement.replacementLine : line;
    });
    let offscreenCount = 0;
    let offscreenTransmissionBytes = 0;
    let offscreenDecodedBytes = 0;
    for (const [imageId, cached] of this.uploadedKittyImages) {
      if (visibleImageIds.has(imageId)) continue;
      offscreenCount += 1;
      offscreenTransmissionBytes += cached.transmissionBytes;
      offscreenDecodedBytes += cached.estimatedDecodedBytes;
    }
    let evictedImageDeletion = "";
    for (const [imageId, cached] of this.uploadedKittyImages) {
      if (
        offscreenCount <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES &&
        offscreenTransmissionBytes <= MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES &&
        offscreenDecodedBytes <= MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES
      )
        break;
      if (visibleImageIds.has(imageId)) continue;
      evictedImageDeletion += deleteKittyImage(imageId);
      this.uploadedKittyImages.delete(imageId);
      offscreenCount -= 1;
      offscreenTransmissionBytes -= cached.transmissionBytes;
      offscreenDecodedBytes -= cached.estimatedDecodedBytes;
    }
    return { lines, evictedImageDeletion };
  }

  protected override resetRenderState() {
    this.previousScreen = [];
    this.previousScreenWidth = 0;
    this.previousScreenHeight = 0;
    this.currentLayout = undefined;
  }

  scrollBy(lines: number) {
    this.getPrimaryScrollView().scrollBy(lines);
    this.requestRender();
  }
  scrollToTop() {
    this.getPrimaryScrollView().scrollToStart();
    this.requestRender();
  }
  scrollToBottom() {
    this.getPrimaryScrollView().scrollToEnd();
    this.requestRender();
  }

  /** Scroll to the previous or next OSC 133 prompt mark. */
  private scrollToPrompt(direction: -1 | 1) {
    if (!this.currentLayout) return;
    const scrollView = this.getPrimaryScrollView();
    const lines = getScrollViewBox(this.currentLayout, scrollView)?.scrollContentLines;
    if (!lines) return;
    for (let row = scrollView.scrollTop + direction; row >= 0 && row < lines.length; row += direction) {
      if (!OSC133_PROMPT_START.test(lines[row] ?? "")) continue;
      scrollView.scrollTo(row);
      this.requestRender();
      return;
    }
  }

  /** Opens transcript search, as its key binding does; no-op when open. */
  openSearch() {
    if (!this.activeSearch) this.toggleSearch();
  }

  private toggleSearch() {
    if (this.activeSearch) {
      this.closeSearch();
      return;
    }
    const component = new AltScreenSearchComponent(
      (query) => this.updateSearchQuery(query),
      this.searchNavigationButtonStyle,
    );
    const search: ActiveSearch = {
      component,
      index: new AltScreenSearchIndex(),
      query: "",
      matches: [],
      selectedIndex: -1,
      anchorRow: this.getPrimaryScrollView().scrollTop,
      selectionMode: "query",
    };
    this.activeSearch = search;
    search.overlay = this.showOverlay(component, { anchor: "top-right", width: "40%", minWidth: 32, margin: 1 });
  }

  private closeSearch() {
    const search = this.activeSearch;
    if (!search) return;
    this.activeSearch = undefined;
    search.overlay?.hide();
    this.requestRender();
  }

  private updateSearchQuery(query: string) {
    const search = this.activeSearch;
    if (!search || query === search.query) return;
    const selected = search.matches[search.selectedIndex];
    search.anchorRow = selected?.segments[0]?.row ?? this.getPrimaryScrollView().scrollTop;
    search.query = query;
    search.selectionMode = "query";
    search.component.setResult(-1, 0);
    this.requestRender();
  }

  private navigateSearch(direction: -1 | 1) {
    const search = this.activeSearch;
    if (!search?.query) return;
    search.selectionMode = direction < 0 ? "previous" : "next";
    this.requestRender();
  }

  private getSearchNavigationDirectionAt(x: number, y: number) {
    const search = this.activeSearch;
    const bounds = search?.overlay?.getBounds();
    if (!search || !bounds) return undefined;
    if (x < bounds.col || x >= bounds.col + bounds.width || y < bounds.row || y >= bounds.row + bounds.height)
      return undefined;
    return search.component.getNavigationDirectionAt(y - bounds.row, x - bounds.col);
  }

  private handleSearchMouseEvent(event: RawMouseEvent) {
    const search = this.activeSearch;
    if (!search) return false;
    const direction = this.getSearchNavigationDirectionAt(event.x, event.y);
    if (search.component.setHoveredNavigationDirection(direction)) this.requestRender();
    if (direction === undefined || event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
    this.navigateSearch(direction);
    return true;
  }

  /** Update the matches; true when revealing the selected one scrolled, so the frame must be laid out again. */
  private refreshSearch(layout: LayoutFrame) {
    const search = this.activeSearch;
    if (!search) return false;
    const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
    const box = getScrollViewBox(layout, scrollView);
    const lines = box?.scrollContentLines;
    if (!lines || !search.query.trim()) {
      search.matches = [];
      search.selectedIndex = -1;
      search.selectedKey = undefined;
      search.selectionMode = "retain";
      search.component.setResult(-1, 0);
      return false;
    }
    const reveal = search.selectionMode !== "retain";
    const result = search.index.search(lines, search.query);
    const matches = result.matches;
    search.matches = matches;
    if (!result.changed && search.selectionMode === "retain") return false;
    const exactIndex = result.changed
      ? search.selectedKey
        ? matches.findIndex((match) => getAltScreenSearchMatchKey(match) === search.selectedKey)
        : -1
      : search.selectedIndex;
    let selectedIndex = -1;
    if (matches.length > 0) {
      if (search.selectionMode === "query") {
        // The first match at or after the anchor row.
        let low = 0;
        let high = matches.length;
        while (low < high) {
          const middle = low + Math.floor((high - low) / 2);
          if ((matches[middle]!.segments[0]?.row ?? 0) < search.anchorRow) low = middle + 1;
          else high = middle;
        }
        selectedIndex = low < matches.length ? low : 0;
      } else if (search.selectionMode === "next") {
        const base = exactIndex >= 0 ? exactIndex : Math.min(search.selectedIndex, matches.length - 1);
        selectedIndex = base < 0 ? 0 : (base + 1) % matches.length;
      } else if (search.selectionMode === "previous") {
        const base = exactIndex >= 0 ? exactIndex : Math.min(search.selectedIndex, matches.length - 1);
        selectedIndex = base < 0 ? matches.length - 1 : (base - 1 + matches.length) % matches.length;
      } else {
        selectedIndex = exactIndex >= 0 ? exactIndex : Math.min(Math.max(0, search.selectedIndex), matches.length - 1);
      }
    }
    search.selectedIndex = selectedIndex;
    search.selectedKey = selectedIndex >= 0 ? getAltScreenSearchMatchKey(matches[selectedIndex]!) : undefined;
    search.selectionMode = "retain";
    search.component.setResult(selectedIndex, matches.length);
    if (!reveal) return false;
    const selected = matches[selectedIndex];
    const first = selected?.segments[0];
    const last = selected?.segments[selected.segments.length - 1];
    if (!box || !first || !last || scrollView.viewportHeight <= 0) return false;
    const before = scrollView.scrollTop;
    const visibleBottom = before + scrollView.viewportHeight - 1;
    let target = before;
    if (first.row < before || last.row > visibleBottom) target = first.row - Math.floor(scrollView.viewportHeight / 3);
    scrollView.scrollTo(target, { disableFollow: true });
    return scrollView.scrollTop !== before;
  }

  /** Show a short message at the top right. */
  flash(message: string, durationMs?: number) {
    this.flashes.flash(message, durationMs);
  }

  /** Focused overlays (except search) and components that capture viewport input get the scroll keys. */
  private shouldDeferViewportInput() {
    if (this.getFocusedComponent()?.capturesViewportInput) return true;
    return this.isOverlayFocused() && this.activeSearch?.overlay?.isFocused() !== true;
  }

  private clearComponentMouseGesture() {
    this.mouseCapture = undefined;
    this.mousePressTarget = undefined;
    this.mousePressPoint = undefined;
    this.mousePressMoved = false;
  }

  private handleViewportInput(data: string): TuiInputListenerResult {
    if (data === FOCUS_OUT) {
      const hadActiveSelection = this.selectionPressActive;
      const hadNonEmptySelection = hadActiveSelection && this.getSelectionBounds() !== undefined;
      this.selectionPressActive = false;
      this.stopSelectionAutoScroll();
      this.stopScrollbarHover();
      if (this.activeSearch?.component.setHoveredNavigationDirection(undefined)) this.requestRender();
      this.stopScrollbarDrag();
      this.pressedUrl = undefined;
      this.selectionDragged = false;
      this.clearComponentMouseGesture();
      this.lastComponentClick = undefined;
      if (hadActiveSelection) {
        this.selectionAnchor = undefined;
        this.selectionFocus = undefined;
        this.selectionGranularity = "character";
        this.selectionInitialRange = undefined;
        if (hadNonEmptySelection) this.requestRender();
      }
      this.lastClick = undefined;
      return { consume: true };
    }
    if (data === FOCUS_IN) return { consume: true };
    const wheel = this.parseWheelEvent(data);
    if (wheel) {
      const lines = this.wheelScroll.next(wheel.direction, performance.now());
      // Bit 3 (8) of the button is Alt.
      const wheelDelta = wheel.direction * ((wheel.button & 8) !== 0 ? lines * ALT_WHEEL_SCROLL_MULTIPLIER : lines);
      const event = this.createMouseEvent("wheel", wheel.button, wheel.x, wheel.y, { wheelDelta });
      const overlay = this.dispatchMouseToOverlay(event);
      const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(event));
      if (result) {
        if (this.applyMouseDispatchResult(event, result)) this.requestRender();
        return { consume: true };
      }
      this.routeWheel(wheel, wheelDelta);
      return { consume: true };
    }
    const mouse = this.parseSgrMouseEvent(data);
    if (mouse) {
      this.handleMouseEvent(mouse);
      return { consume: true };
    }
    if (this.isMouseSequence(data)) return { consume: true };
    const keybindings = getKeybindings();
    const isRelease = isKeyRelease(data);
    const run = (action: () => void): TuiInputListenerResult => {
      if (!isRelease) action();
      return { consume: true };
    };
    if (keybindings.matches(data, "tui.altScreen.search")) return run(() => this.toggleSearch());
    if (this.activeSearch?.overlay?.isFocused()) {
      if (keybindings.matches(data, "tui.altScreen.searchNext")) return run(() => this.navigateSearch(1));
      if (keybindings.matches(data, "tui.altScreen.searchPrevious")) return run(() => this.navigateSearch(-1));
      if (keybindings.matches(data, "tui.altScreen.searchClose")) return run(() => this.closeSearch());
    }
    if (this.shouldDeferViewportInput()) return undefined;
    const viewportHeight = () => this.getPrimaryScrollView().viewportHeight;
    if (keybindings.matches(data, "tui.altScreen.pageUp"))
      return run(() => this.scrollBy(-Math.max(1, viewportHeight() - PAGE_SCROLL_OVERLAP)));
    if (keybindings.matches(data, "tui.altScreen.pageDown"))
      return run(() => this.scrollBy(Math.max(1, viewportHeight() - PAGE_SCROLL_OVERLAP)));
    if (keybindings.matches(data, "tui.altScreen.halfPageUp"))
      return run(() => this.scrollBy(-Math.max(1, Math.floor(viewportHeight() / 2))));
    if (keybindings.matches(data, "tui.altScreen.halfPageDown"))
      return run(() => this.scrollBy(Math.max(1, Math.floor(viewportHeight() / 2))));
    if (keybindings.matches(data, "tui.altScreen.lineUp")) return run(() => this.scrollBy(-1));
    if (keybindings.matches(data, "tui.altScreen.lineDown")) return run(() => this.scrollBy(1));
    if (keybindings.matches(data, "tui.altScreen.previousPrompt")) return run(() => this.scrollToPrompt(-1));
    if (keybindings.matches(data, "tui.altScreen.nextPrompt")) return run(() => this.scrollToPrompt(1));
    if (keybindings.matches(data, "tui.altScreen.top")) return run(() => this.scrollToTop());
    if (keybindings.matches(data, "tui.altScreen.bottom")) return run(() => this.scrollToBottom());
    return undefined;
  }

  private decodeMouseButton(button: number) {
    switch (button & 3) {
      case 0:
        return "left" as const;
      case 1:
        return "middle" as const;
      case 2:
        return "right" as const;
      default:
        return "none" as const;
    }
  }

  private createMouseEvent(
    type: TuiMouseEventType,
    button: number,
    x: number,
    y: number,
    extra: { wheelDelta?: number; clickCount?: number } = {},
  ): TuiMouseEvent {
    return {
      type,
      button: type === "wheel" ? "none" : this.decodeMouseButton(button),
      x,
      y,
      screenX: x,
      screenY: y,
      width: Math.max(1, this.terminal.columns),
      height: Math.max(1, this.terminal.rows),
      shift: (button & 4) !== 0,
      alt: (button & 8) !== 0,
      ctrl: (button & 16) !== 0,
      ...(extra.wheelDelta === undefined ? {} : { wheelDelta: extra.wheelDelta }),
      ...(extra.clickCount === undefined ? {} : { clickCount: extra.clickCount }),
    };
  }

  /** The deepest component under the pointer that handles the event. */
  private dispatchMouseToLayout(event: TuiMouseEvent) {
    if (!this.currentLayout) return undefined;
    const visited = new Set<Component>();
    for (const box of getLayoutBoxesAt(this.currentLayout, event.screenX, event.screenY)) {
      if (visited.has(box.component)) continue;
      // Layout containers that only forward by rows would hit the wrong child.
      if (getLayoutNode(box.component) && box.component.handleMouse === Container.prototype.handleMouse) continue;
      visited.add(box.component);
      const result = dispatchMouseEvent(box.component, {
        ...event,
        x: event.screenX - box.rect.x,
        y: event.screenY - box.rect.y,
        width: box.rect.width,
        height: box.rect.height,
      });
      if (result) return result;
    }
    return undefined;
  }

  /** Apply focus and capture; true when a render is due. */
  private applyMouseDispatchResult(event: TuiMouseEvent, result: TuiMouseDispatchResult) {
    const focusTarget = this.resolveMouseFocusTarget(result.focusTarget ?? result.target.component);
    const focusChanged = result.focus === true && this.getFocusedComponent() !== focusTarget;
    if (result.focus) this.setFocus(focusTarget);
    if (result.capture) this.mouseCapture = result.target;
    return (
      result.render ??
      (focusChanged || event.type === "press" || event.type === "click" || event.type === "drag" || event.type === "wheel")
    );
  }

  private dispatchMouseToTarget(event: TuiMouseEvent, target: TuiMouseDispatchTarget) {
    return dispatchMouseEvent(target.component, retargetMouseEvent(event, target));
  }

  private getComponentClickCount(target: TuiMouseDispatchTarget, x: number, y: number) {
    const now = Date.now();
    const previous = this.lastComponentClick;
    const count =
      previous &&
      now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
      previous.component === target.component &&
      previous.x === x &&
      previous.y === y
        ? (previous.count % 3) + 1
        : 1;
    this.lastComponentClick = { timestamp: now, count, component: target.component, x, y };
    return count;
  }

  private clearTextSelection() {
    this.stopSelectionAutoScroll();
    this.selectionPressActive = false;
    this.selectionAnchor = undefined;
    this.selectionFocus = undefined;
    this.selectionGranularity = "character";
    this.selectionInitialRange = undefined;
    this.pressedUrl = undefined;
    this.selectionDragged = false;
  }

  private handleMouseEvent(raw: RawMouseEvent) {
    const isMotion = (raw.button & 32) !== 0;
    const type: TuiMouseEventType = raw.release
      ? "release"
      : isMotion
        ? this.decodeMouseButton(raw.button) === "none"
          ? "move"
          : "drag"
        : "press";
    const event = this.createMouseEvent(type, raw.button, raw.x, raw.y);
    // A component holds this gesture: send it everything until release.
    const held = this.mouseCapture ?? this.mousePressTarget;
    if (held) {
      if (this.mousePressPoint && (raw.x !== this.mousePressPoint.x || raw.y !== this.mousePressPoint.y)) {
        this.mousePressMoved = true;
        this.lastComponentClick = undefined;
      }
      let render = false;
      const heldResult = this.dispatchMouseToTarget(event, held);
      if (heldResult) render = this.applyMouseDispatchResult(event, heldResult);
      if (raw.release) {
        if (!this.mousePressMoved && this.mousePressPoint?.x === raw.x && this.mousePressPoint.y === raw.y) {
          const clickEvent = this.createMouseEvent("click", raw.button, raw.x, raw.y, {
            clickCount: this.getComponentClickCount(held, raw.x, raw.y),
          });
          const clickResult = this.dispatchMouseToTarget(clickEvent, held);
          if (clickResult) render = this.applyMouseDispatchResult(clickEvent, clickResult) || render;
        }
        this.clearComponentMouseGesture();
      }
      if (render) this.requestRender();
      return;
    }
    if (this.handleSearchMouseEvent(raw)) return;
    const overlay = this.dispatchMouseToOverlay(event);
    if (!overlay.hit) {
      if (this.handleScrollToEndIndicatorMouseEvent(raw)) return;
      const scrollbarHandled = this.handleScrollbarMouseEvent(raw);
      if (!this.scrollbarDrag) this.updateScrollbarHover(raw.x, raw.y);
      if (scrollbarHandled) return;
    } else {
      this.stopScrollbarHover();
    }
    const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(event));
    if (result) {
      const render = this.applyMouseDispatchResult(event, result);
      if (type === "press") {
        this.clearTextSelection();
        this.mousePressTarget = result.target;
        this.mousePressPoint = { x: raw.x, y: raw.y };
        this.mousePressMoved = false;
      }
      if (render) this.requestRender();
      return;
    }
    this.handleSelectionMouseEvent(raw);
  }

  private parseWheelEvent(data: string): WheelEvent | undefined {
    const sgr = SGR_MOUSE.exec(data);
    let button: number;
    let x: number;
    let y: number;
    if (sgr) {
      button = Number.parseInt(sgr[1]!, 10);
      x = Number.parseInt(sgr[2]!, 10) - 1;
      y = Number.parseInt(sgr[3]!, 10) - 1;
    } else if (data.length === 6 && data.startsWith("\x1b[M")) {
      // X10: button and position as bytes offset by 32 (positions 1-based).
      button = data.charCodeAt(3) - 32;
      x = data.charCodeAt(4) - 33;
      y = data.charCodeAt(5) - 33;
    } else return undefined;
    if ((button & 64) === 0) return undefined;
    const direction = button & 3;
    if (direction !== 0 && direction !== 1) return undefined;
    return { direction: direction === 0 ? -1 : 1, x, y, button };
  }

  /** Scroll the scroll views under the pointer, innermost first, then the primary one. */
  private routeWheel(event: WheelEvent, delta: number) {
    let remaining = delta;
    const seen = new Set<ScrollView>();
    for (const scrollView of this.currentLayout ? getScrollViewsAt(this.currentLayout, event.x, event.y) : []) {
      seen.add(scrollView);
      remaining = scrollView.scrollBy(remaining);
      if (remaining === 0 || scrollView.overscroll === "contain") break;
    }
    const primary = this.getPrimaryScrollView();
    if (remaining !== 0 && !seen.has(primary)) primary.scrollBy(remaining);
    this.updateScrollbarHover(event.x, event.y);
    this.requestRender();
  }

  private parseSgrMouseEvent(data: string): RawMouseEvent | undefined {
    const match = SGR_MOUSE.exec(data);
    if (!match) return undefined;
    return {
      button: Number.parseInt(match[1]!, 10),
      x: Number.parseInt(match[2]!, 10) - 1,
      y: Number.parseInt(match[3]!, 10) - 1,
      release: match[4] === "m",
    };
  }

  private handleScrollToEndIndicatorMouseEvent(event: RawMouseEvent) {
    const rect = this.scrollToEndIndicatorRect;
    if (!rect || event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
    if (event.y !== rect.row || event.x < rect.column || event.x >= rect.column + rect.width) return false;
    this.scrollToBottom();
    return true;
  }

  private getScrollbarTargetAt(x: number, y: number, includeHiddenAuto = false) {
    if (this.hasOverlay() || !this.currentLayout) return undefined;
    for (const scrollView of getScrollViewsAt(this.currentLayout, x, y)) {
      const box = getScrollViewBox(this.currentLayout, scrollView);
      const geometry = box ? getScrollbarGeometry(box, includeHiddenAuto) : undefined;
      if (geometry && x === geometry.column && y >= geometry.trackTop && y < geometry.trackTop + geometry.trackHeight)
        return { scrollView, geometry };
    }
    return undefined;
  }

  private setScrollbarHover(scrollView: ScrollView | undefined) {
    if (scrollView === this.scrollbarHover) return;
    this.scrollbarHover?.setScrollbarActive(false);
    this.scrollbarHover = scrollView;
    this.scrollbarHover?.setScrollbarActive(true);
  }
  private updateScrollbarHover(x: number, y: number) {
    this.setScrollbarHover(this.getScrollbarTargetAt(x, y, true)?.scrollView);
  }
  private stopScrollbarHover() {
    this.setScrollbarHover(undefined);
  }

  private scrollScrollbarToPointer(scrollView: ScrollView, geometry: ScrollbarGeometry, pointerY: number, grabOffset: number) {
    const maxThumbOffset = geometry.trackHeight - geometry.thumbHeight;
    const thumbOffset = Math.max(0, Math.min(maxThumbOffset, pointerY - geometry.trackTop - grabOffset));
    scrollView.scrollTo(maxThumbOffset === 0 ? 0 : Math.round((thumbOffset / maxThumbOffset) * geometry.maxScrollTop));
  }

  private handleScrollbarMouseEvent(event: RawMouseEvent) {
    if (this.scrollbarDrag) {
      if (event.release) {
        this.stopScrollbarDrag();
        return true;
      }
      const box = this.currentLayout ? getScrollViewBox(this.currentLayout, this.scrollbarDrag.scrollView) : undefined;
      const geometry = box ? getScrollbarGeometry(box) : undefined;
      if (geometry)
        this.scrollScrollbarToPointer(this.scrollbarDrag.scrollView, geometry, event.y, this.scrollbarDrag.grabOffset);
      return true;
    }
    if (event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
    const target = this.getScrollbarTargetAt(event.x, event.y);
    if (!target) return false;
    this.stopSelectionAutoScroll();
    this.selectionPressActive = false;
    this.selectionAnchor = undefined;
    this.selectionFocus = undefined;
    this.selectionGranularity = "character";
    this.selectionInitialRange = undefined;
    this.lastClick = undefined;
    this.pressedUrl = undefined;
    this.selectionDragged = false;
    this.setScrollbarHover(target.scrollView);
    const { geometry } = target;
    const onThumb = event.y >= geometry.thumbTop && event.y < geometry.thumbTop + geometry.thumbHeight;
    // A click on the track centers the thumb under the pointer.
    const grabOffset = onThumb ? event.y - geometry.thumbTop : Math.floor(geometry.thumbHeight / 2);
    if (!onThumb) this.scrollScrollbarToPointer(target.scrollView, geometry, event.y, grabOffset);
    this.scrollbarDrag = { scrollView: target.scrollView, grabOffset };
    return true;
  }

  private stopScrollbarDrag() {
    this.scrollbarDrag = undefined;
  }

  /** The content cell under the pointer, clamped to the scroll view's visible rows. */
  private getScrollSelectionPoint(scrollView: ScrollView, x: number, y: number): SelectionPoint | undefined {
    if (!this.currentLayout) return undefined;
    const box = getScrollViewBox(this.currentLayout, scrollView);
    if (!box || box.rect.height <= 0 || box.clip.height <= 0) return undefined;
    const visibleTop = Math.max(0, box.rect.y, box.clip.y);
    const visibleBottom = Math.min(
      this.terminal.rows - 1,
      box.rect.y + box.rect.height - 1,
      box.clip.y + box.clip.height - 1,
    );
    if (visibleBottom < visibleTop) return undefined;
    const pointerRow = Math.max(visibleTop, Math.min(visibleBottom, y));
    const maxContentRow = Math.max(0, (box.scrollContentLines?.length ?? 1) - 1);
    return {
      row: Math.max(0, Math.min(maxContentRow, scrollView.scrollTop + pointerRow - box.rect.y)),
      col: Math.max(0, Math.min(box.rect.width - 1, x - box.rect.x)),
      scrollView,
    };
  }

  private getSelectionPoint(event: RawMouseEvent, scrollView: ScrollView | undefined): SelectionPoint {
    if (scrollView) {
      const point = this.getScrollSelectionPoint(scrollView, event.x, event.y);
      if (point) return point;
    }
    return {
      row: Math.max(0, Math.min(this.terminal.rows - 1, event.y)),
      col: Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
    };
  }

  private getSelectionSourceLine(point: SelectionPoint) {
    if (point.scrollView && this.currentLayout) {
      const lines = getScrollViewBox(this.currentLayout, point.scrollView)?.scrollContentLines;
      if (lines) return lines[point.row] ?? "";
    }
    return this.previousScreen[point.row] ?? "";
  }

  /** The word under a point; path and identifier punctuation joins words. */
  private getWordSelection(point: SelectionPoint): SelectionRange | undefined {
    const line = stripTerminalSequences(this.getSelectionSourceLine(point));
    const segments: { start: number; end: number; selectable: boolean; joiner: boolean }[] = [];
    let start = 0;
    for (const segment of wordSegmenter.segment(line)) {
      const end = start + visibleWidth(segment.segment);
      const joiner = WORD_SELECTION_JOINERS.has(segment.segment);
      segments.push({ start, end, selectable: segment.isWordLike === true || joiner, joiner });
      start = end;
    }
    const clicked = segments.findIndex((segment) => point.col >= segment.start && point.col < segment.end);
    if (clicked < 0) return undefined;
    const canJoin = (left: (typeof segments)[number], right: (typeof segments)[number]) =>
      left.selectable && right.selectable && (left.joiner || right.joiner);
    let selectionStart = segments[clicked]!.start;
    let selectionEnd = segments[clicked]!.end;
    for (let index = clicked; index > 0 && canJoin(segments[index - 1]!, segments[index]!); index--)
      selectionStart = segments[index - 1]!.start;
    for (let index = clicked; index < segments.length - 1 && canJoin(segments[index]!, segments[index + 1]!); index++)
      selectionEnd = segments[index + 1]!.end;
    return {
      start: { ...point, col: selectionStart },
      end: { ...point, col: selectionEnd, boundary: true },
    };
  }

  private getLineSelection(point: SelectionPoint): SelectionRange {
    return {
      start: { ...point, col: 0 },
      end: { ...point, col: visibleWidth(this.getSelectionSourceLine(point)), boundary: true },
    };
  }

  /** Move the selection's moving end; word and line selections extend by whole units. */
  private updateSelectionFocus(point: SelectionPoint) {
    if (this.selectionGranularity === "character" || !this.selectionInitialRange) {
      this.selectionFocus = point;
      return;
    }
    const range = this.selectionGranularity === "word" ? this.getWordSelection(point) : this.getLineSelection(point);
    if (!range) return;
    const initial = this.selectionInitialRange;
    const before =
      range.start.row < initial.start.row ||
      (range.start.row === initial.start.row && range.start.col < initial.start.col);
    if (before) {
      this.selectionAnchor = initial.end;
      this.selectionFocus = range.start;
    } else {
      this.selectionAnchor = initial.start;
      this.selectionFocus = range.end;
    }
  }

  /** 1, 2 or 3 for single, double and triple clicks on the same word. */
  private getClickCount(point: SelectionPoint, word: SelectionRange | undefined) {
    const now = Date.now();
    const previous = this.lastClick;
    const count =
      word &&
      previous &&
      now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
      previous.row === point.row &&
      previous.scrollView === point.scrollView &&
      previous.wordStart === word.start.col &&
      previous.wordEnd === word.end.col
        ? (previous.count % 3) + 1
        : 1;
    this.lastClick = word
      ? {
          timestamp: now,
          count,
          row: point.row,
          ...(point.scrollView ? { scrollView: point.scrollView } : {}),
          wordStart: word.start.col,
          wordEnd: word.end.col,
        }
      : undefined;
    return count;
  }

  /** Dragging a selection past a scroll view's edge keeps scrolling it. */
  private updateSelectionAutoScroll(event: RawMouseEvent) {
    const scrollView = this.selectionAnchor?.scrollView;
    if (!scrollView || !this.currentLayout) {
      this.stopSelectionAutoScroll();
      return;
    }
    const box = getScrollViewBox(this.currentLayout, scrollView);
    if (!box || box.rect.height <= 0 || box.clip.height <= 0) {
      this.stopSelectionAutoScroll();
      return;
    }
    const visibleTop = Math.max(0, box.rect.y, box.clip.y);
    const visibleBottom = Math.min(
      this.terminal.rows - 1,
      box.rect.y + box.rect.height - 1,
      box.clip.y + box.clip.height - 1,
    );
    this.selectionDragPointer = { x: event.x, y: event.y };
    this.selectionAutoScrollDirection = event.y <= visibleTop ? -1 : event.y >= visibleBottom ? 1 : 0;
    if (this.selectionAutoScrollDirection === 0) {
      this.stopSelectionAutoScroll();
      return;
    }
    if (this.selectionAutoScrollTimer) return;
    this.selectionAutoScrollTimer = setInterval(() => this.autoScrollSelection(), 50);
    this.selectionAutoScrollTimer.unref();
  }

  private autoScrollSelection() {
    const scrollView = this.selectionAnchor?.scrollView;
    const pointer = this.selectionDragPointer;
    const direction = this.selectionAutoScrollDirection;
    if (!scrollView || !pointer || direction === 0) {
      this.stopSelectionAutoScroll();
      return;
    }
    if (scrollView.scrollBy(direction) === direction) {
      this.stopSelectionAutoScroll();
      return;
    }
    const point = this.getScrollSelectionPoint(scrollView, pointer.x, pointer.y);
    if (point) this.updateSelectionFocus(point);
    this.requestRender();
  }

  private stopSelectionAutoScroll() {
    if (this.selectionAutoScrollTimer) {
      clearInterval(this.selectionAutoScrollTimer);
      this.selectionAutoScrollTimer = undefined;
    }
    this.selectionAutoScrollDirection = 0;
    this.selectionDragPointer = undefined;
  }

  private handleSelectionMouseEvent(event: RawMouseEvent) {
    const button = event.button & 3;
    if (button !== 0 && !(event.release && button === 3)) return;
    const point = this.getSelectionPoint(event, this.selectionAnchor?.scrollView);
    if (event.release) {
      if (!this.selectionPressActive) return;
      this.selectionPressActive = false;
      this.stopSelectionAutoScroll();
      if (!this.selectionAnchor) return;
      this.updateSelectionFocus(point);
      const isClick =
        !this.selectionDragged &&
        this.selectionAnchor.scrollView === point.scrollView &&
        this.selectionAnchor.row === point.row &&
        this.selectionAnchor.col === point.col;
      const clickedUrl = isClick ? this.pressedUrl : undefined;
      this.pressedUrl = undefined;
      if (clickedUrl && this.openUrl) {
        this.selectionAnchor = undefined;
        this.selectionFocus = undefined;
        try {
          this.openUrl(clickedUrl);
        } catch {
          // Opening a link is best-effort.
        }
        this.requestRender();
        return;
      }
      if (isClick) {
        const clickEvent = this.createMouseEvent("click", event.button, event.x, event.y, {
          clickCount: this.lastClick?.count ?? 1,
        });
        const overlay = this.dispatchMouseToOverlay(clickEvent);
        const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(clickEvent));
        if (result) {
          const render = this.applyMouseDispatchResult(clickEvent, result);
          this.clearTextSelection();
          if (render) this.requestRender();
          return;
        }
      }
      if (this.copyOnSelect) void this.copySelectionToClipboard();
      this.requestRender();
      return;
    }
    if ((event.button & 32) !== 0) {
      if (!this.selectionPressActive || !this.selectionAnchor) return;
      this.selectionDragged = true;
      this.lastClick = undefined;
      this.pressedUrl = undefined;
      this.updateSelectionFocus(point);
      this.updateSelectionAutoScroll(event);
      this.requestRender();
      return;
    }
    this.stopSelectionAutoScroll();
    this.selectionPressActive = true;
    const scrollView =
      !this.hasOverlay() && this.currentLayout ? getScrollViewsAt(this.currentLayout, event.x, event.y)[0] : undefined;
    const anchor = this.getSelectionPoint(event, scrollView);
    const word = this.getWordSelection(anchor);
    const clickCount = this.getClickCount(anchor, word);
    const range = clickCount === 2 ? word : clickCount === 3 ? this.getLineSelection(anchor) : undefined;
    this.selectionGranularity = range ? (clickCount === 2 ? "word" : "line") : "character";
    this.selectionInitialRange = range;
    this.selectionAnchor = range?.start ?? anchor;
    this.selectionFocus = range?.end ?? anchor;
    this.selectionDragged = false;
    this.pressedUrl = range
      ? undefined
      : getOsc8LinkAtColumn(
          this.previousScreen[Math.max(0, Math.min(this.terminal.rows - 1, event.y))] ?? "",
          Math.max(0, Math.min(this.terminal.columns - 1, event.x)),
        );
    this.requestRender();
  }

  /** The selection in reading order, or undefined when empty. */
  private getSelectionBounds(): SelectionRange | undefined {
    const anchor = this.selectionAnchor;
    const focus = this.selectionFocus;
    if (!anchor || !focus || anchor.scrollView !== focus.scrollView) return undefined;
    if (anchor.row === focus.row && anchor.col === focus.col) return undefined;
    const anchorFirst = anchor.row < focus.row || (anchor.row === focus.row && anchor.col < focus.col);
    return anchorFirst ? { start: anchor, end: focus } : { start: focus, end: anchor };
  }

  /** The selected columns of `line`, whole graphemes, within the bounds. */
  private getSelectionColumns(
    line: string,
    row: number,
    selection: SelectionRange,
    minColumn = 0,
    maxColumn = visibleWidth(line),
  ) {
    const lineWidth = visibleWidth(line);
    let start = Math.max(0, minColumn);
    let end = Math.min(lineWidth, maxColumn);
    if (row === selection.start.row)
      start = getGraphemeCellRange(line, selection.start.col)?.start ?? Math.min(selection.start.col, lineWidth);
    if (row === selection.end.row)
      end = selection.end.boundary
        ? Math.min(selection.end.col, lineWidth)
        : (getGraphemeCellRange(line, selection.end.col)?.end ?? Math.min(selection.end.col + 1, lineWidth));
    return { start: Math.max(minColumn, start), end: Math.min(maxColumn, end) };
  }

  private getActiveSelectionText() {
    const selection = this.getSelectionBounds();
    if (!selection) return undefined;
    let sourceLines = this.previousScreen;
    if (selection.start.scrollView) {
      if (!this.currentLayout) return undefined;
      const lines = getScrollViewBox(this.currentLayout, selection.start.scrollView)?.scrollContentLines;
      if (!lines) return undefined;
      sourceLines = lines;
    }
    const lines: string[] = [];
    for (let row = selection.start.row; row <= selection.end.row; row++) {
      const line = sourceLines[row] ?? "";
      const columns = this.getSelectionColumns(line, row, selection);
      lines.push(
        stripTerminalSequences(sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true)).trimEnd(),
      );
    }
    const text = lines.join("\n");
    return text.length === 0 ? undefined : text;
  }

  private async copySelectionToClipboard() {
    const text = this.getActiveSelectionText();
    if (!text) return false;
    return this.copyTextToClipboard(text);
  }

  private async copyTextToClipboard(text: string) {
    // An injected clipboard reports real success; a bare OSC 52 write can
    // "succeed" without reaching the system clipboard (Terminal.app, tmux).
    if (this.copySelection) {
      const result = await this.copySelection(text);
      const ok = result === true;
      this.flash(
        ok ? "Copied!" : typeof result === "string" ? result : "Copy failed",
        ok ? undefined : COPY_ERROR_FLASH_DURATION_MS,
      );
      return ok;
    }
    this.terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
    this.flash("Copied!");
    return true;
  }

  /** `text` styled as a match, its own escape sequences kept between the styled runs. */
  private applySearchTextHighlight(text: string, current: boolean) {
    const style = current ? this.searchCurrentMatchStyle : this.searchMatchStyle;
    let result = "";
    let plainStart = 0;
    let index = 0;
    while (index < text.length) {
      const ansi = extractAnsiCode(text, index);
      if (!ansi) {
        index += 1;
        continue;
      }
      if (index > plainStart) result += style(text.slice(plainStart, index));
      result += ansi.code;
      index += ansi.length;
      plainStart = index;
    }
    if (plainStart < text.length) result += style(text.slice(plainStart));
    return result;
  }

  private applySearchHighlights(screen: string[], layout: LayoutFrame) {
    const search = this.activeSearch;
    if (!search || search.selectedIndex < 0 || search.matches.length === 0) return screen;
    const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
    const box = getScrollViewBox(layout, scrollView);
    if (!box) return screen;
    const rangesByRow = new Map<number, { startCol: number; endCol: number; current: boolean }[]>();
    const scrollbarColumn = getScrollbarGeometry(box)?.column;
    const minRow = Math.max(0, box.rect.y, box.clip.y);
    const maxRow = Math.min(screen.length, box.rect.y + box.rect.height, box.clip.y + box.clip.height);
    const minColumn = Math.max(0, box.rect.x, box.clip.x);
    const maxColumn = Math.min(
      this.terminal.columns,
      box.rect.x + box.rect.width,
      box.clip.x + box.clip.width,
      scrollbarColumn ?? Number.POSITIVE_INFINITY,
    );
    const minContentRow = scrollView.scrollTop + minRow - box.rect.y;
    const maxContentRow = scrollView.scrollTop + maxRow - box.rect.y - 1;
    // The first match ending on a visible row.
    let low = 0;
    let high = search.matches.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      const match = search.matches[middle]!;
      if ((match.segments[match.segments.length - 1]?.row ?? -1) < minContentRow) low = middle + 1;
      else high = middle;
    }
    for (let matchIndex = low; matchIndex < search.matches.length; matchIndex++) {
      const match = search.matches[matchIndex]!;
      if ((match.segments[0]?.row ?? 0) > maxContentRow) break;
      for (const segment of match.segments) {
        const row = box.rect.y + segment.row - scrollView.scrollTop;
        if (row < minRow || row >= maxRow) continue;
        const startCol = Math.max(minColumn, box.rect.x + segment.startCol);
        const endCol = Math.min(maxColumn, box.rect.x + segment.endCol);
        if (endCol <= startCol) continue;
        const ranges = rangesByRow.get(row) ?? [];
        ranges.push({ startCol, endCol, current: matchIndex === search.selectedIndex });
        rangesByRow.set(row, ranges);
      }
    }
    const result = [...screen];
    for (const [row, ranges] of rangesByRow) {
      let line = result[row] ?? "";
      if (isImageLine(line)) continue;
      const lineWidth = visibleWidth(line);
      // Right to left, so earlier columns stay put.
      for (const range of ranges.sort((a, b) => b.startCol - a.startCol)) {
        const startCol = Math.min(range.startCol, lineWidth);
        const endCol = Math.min(range.endCol, lineWidth);
        if (endCol <= startCol) continue;
        const before = sliceByColumn(line, 0, startCol, true);
        const highlighted = sliceByColumn(line, startCol, endCol - startCol, true);
        const after = sliceByColumn(line, endCol, Math.max(0, lineWidth - endCol), true);
        line = `${before}${this.applySearchTextHighlight(highlighted, range.current)}${after}`;
      }
      result[row] = line;
    }
    return result;
  }

  /** Reverse video over `text`, restored after each SGR inside it. */
  private applySelectionHighlight(text: string) {
    let result = "\x1b[7m";
    let index = 0;
    while (index < text.length) {
      const ansi = extractAnsiCode(text, index);
      if (!ansi) {
        result += text[index];
        index += 1;
        continue;
      }
      result += ansi.code;
      if (ansi.code.endsWith("m")) result += "\x1b[7m";
      index += ansi.length;
    }
    return `${result}\x1b[27m`;
  }

  private applySelection(screen: string[], layout = this.currentLayout) {
    const selection = this.getSelectionBounds();
    if (!selection) return screen;
    let screenSelection = selection;
    let minRow = 0;
    let maxRow = screen.length - 1;
    let minColumn = 0;
    let maxColumn = this.terminal.columns;
    const scrollView = selection.start.scrollView;
    if (scrollView) {
      if (!layout) return screen;
      const box = getScrollViewBox(layout, scrollView);
      if (!box) return screen;
      minRow = Math.max(0, box.rect.y, box.clip.y);
      maxRow = Math.min(screen.length - 1, box.rect.y + box.rect.height - 1, box.clip.y + box.clip.height - 1);
      minColumn = Math.max(0, box.rect.x, box.clip.x);
      maxColumn = Math.min(this.terminal.columns, box.rect.x + box.rect.width, box.clip.x + box.clip.width);
      // Content rows and columns to screen ones.
      screenSelection = {
        start: {
          ...selection.start,
          row: box.rect.y + selection.start.row - scrollView.scrollTop,
          col: box.rect.x + selection.start.col,
        },
        end: {
          ...selection.end,
          row: box.rect.y + selection.end.row - scrollView.scrollTop,
          col: box.rect.x + selection.end.col,
        },
      };
    }
    return screen.map((line, row) => {
      if (
        row < minRow ||
        row > maxRow ||
        row < screenSelection.start.row ||
        row > screenSelection.end.row ||
        isImageLine(line)
      )
        return line;
      const lineWidth = visibleWidth(line);
      const columns = this.getSelectionColumns(line, row, screenSelection, minColumn, maxColumn);
      if (columns.end <= columns.start) return line;
      const before = sliceByColumn(line, 0, columns.start, true);
      const selected = sliceByColumn(line, columns.start, columns.end - columns.start, true);
      const after = sliceByColumn(line, columns.end, Math.max(0, lineWidth - columns.end), true);
      return `${before}${this.applySelectionHighlight(selected)}${after}`;
    });
  }

  private isMouseSequence(data: string) {
    return SGR_MOUSE.test(data) || (data.length === 6 && data.startsWith("\x1b[M"));
  }

  private compositeScrollToEndIndicator(screen: string[], layout: LayoutFrame, width: number) {
    this.scrollToEndIndicatorRect = undefined;
    const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
    if (!this.scrollToEndIndicator || !scrollView.followEnd || scrollView.isFollowingEnd) return screen;
    const box = getScrollViewBox(layout, scrollView);
    const clip = box?.clip;
    if (!box || !clip || clip.width <= 0 || clip.height <= 0) return screen;
    const row = clip.y + clip.height - 1;
    if (row >= screen.length || isImageLine(screen[row] ?? "")) return screen;
    const scrollbarColumn = getScrollbarGeometry(box)?.column;
    const label = truncateToWidth(this.scrollToEndIndicator(), clip.width, "");
    const column = clip.x + Math.floor((clip.width - visibleWidth(label)) / 2);
    const rightEdge = scrollbarColumn ?? clip.x + clip.width;
    const text = truncateToWidth(label, Math.max(0, rightEdge - column), "");
    const textWidth = visibleWidth(text);
    if (textWidth === 0) return screen;
    const result = [...screen];
    result[row] = compositeTuiLine(result[row] ?? "", text, column, textWidth, width);
    this.scrollToEndIndicatorRect = { row, column, width: textWidth };
    return result;
  }

  private compositeFlashes(screen: string[], width: number, height: number) {
    const flashLines = this.flashes.render(width).slice(-height);
    if (flashLines.length === 0) return screen;
    const result = [...screen];
    while (result.length < height) result.push("");
    for (let row = 0; row < flashLines.length; row++) {
      const line = flashLines[row]!;
      const flashWidth = visibleWidth(line);
      if (flashWidth === 0) continue;
      result[row] = compositeTuiLine(result[row] ?? "", line, width - flashWidth, flashWidth, width);
    }
    return result;
  }

  protected doRender() {
    if (this.stopped || !this.altScreenActive) return;
    const width = Math.max(1, this.terminal.columns);
    const height = Math.max(1, this.terminal.rows);
    const root = this.layoutRoot ?? this.implicitScrollView;
    let nextLayout = renderLayoutFrame(root, width, height, () => this.requestRender());
    if (this.refreshSearch(nextLayout)) nextLayout = renderLayoutFrame(root, width, height, () => this.requestRender());
    // Fake cursors first: highlighting and compositing only track SGR codes.
    let screen = this.resolveFakeCursors(nextLayout.lines.map((line) => line.replace(OSC133_ZONE_PREFIX, "")));
    screen = this.applySearchHighlights(screen, nextLayout);
    screen = this.compositeScrollToEndIndicator(screen, nextLayout, width);
    screen = this.compositeOverlays(screen, width, height);
    if (screen.length > height) screen = screen.slice(screen.length - height);
    screen = this.applySelection(screen, nextLayout);
    screen = this.compositeFlashes(screen, width, height);
    const cursorPos = this.extractCursorPosition(screen, height);
    screen = this.applyLineResets(screen).map((line) =>
      isImageLine(line) || visibleWidth(line) <= width ? line : sliceByColumn(line, 0, width, true),
    );
    const previous = this.previousScreen;
    const fullRedraw =
      previous.length === 0 || this.previousScreenWidth !== width || this.previousScreenHeight !== height;
    const changedRows = screen.map((line, row) => line !== previous[row]);
    const imageAnchorsNeedRedraw = screen.some(
      (line, row) => changedRows[row] && (isImageLine(line) || isImageLine(previous[row] ?? "")),
    );
    // A changed row under a Kitty placement erases that part of the image in
    // terminals that store images in cells.
    const imageCellsNeedRedraw =
      !imageAnchorsNeedRedraw &&
      this.imageProtocol === "kitty" &&
      changedRows.some(Boolean) &&
      screen.some((line, row) => {
        const placementRows = getKittyImagePlacementRows(line);
        if (placementRows === undefined) return false;
        for (let covered = row; covered < row + placementRows; covered++) if (changedRows[covered]) return true;
        return false;
      });
    const imagesNeedRedraw = imageAnchorsNeedRedraw || imageCellsNeedRedraw;
    const redrawImages = fullRedraw || imagesNeedRedraw;
    const hadUploadedKittyImages = this.uploadedKittyImages.size > 0;
    const prepared =
      redrawImages && this.imageProtocol === "kitty"
        ? this.prepareKittyScreen(screen)
        : { lines: screen, evictedImageDeletion: "" };
    let buffer = BEGIN_SYNCHRONIZED_OUTPUT;
    if (fullRedraw) {
      this.fullRedrawCount += 1;
      const clearImages =
        this.imageProtocol === "kitty" && hadUploadedKittyImages ? deleteAllKittyPlacements() : this.deleteKittyImages();
      buffer += `${clearImages}\x1b[2J`;
    } else if (imagesNeedRedraw) {
      if (this.imageProtocol === "iterm2") buffer += "\x1b[2J";
      else if (this.imageProtocol === "kitty") buffer += deleteAllKittyPlacements();
    }
    buffer += prepared.evictedImageDeletion;
    const rewrite = (row: number) => fullRedraw || imagesNeedRedraw || screen[row] !== previous[row];
    // Terminals that keep Kitty images in cells (WezTerm, xterm.js) lose the
    // covered part when a row is cleared or written, so placements go last;
    // text-only frames interleave.
    if (redrawImages && this.imageProtocol === "kitty" && screen.some(isImageLine)) {
      for (let row = 0; row < height; row++) if (rewrite(row)) buffer += `\x1b[${row + 1};1H\x1b[2K`;
      for (let row = 0; row < height; row++) {
        const line = prepared.lines[row] ?? "";
        if (rewrite(row) && !isImageLine(line)) buffer += `\x1b[${row + 1};1H${line}`;
      }
      for (let row = 0; row < height; row++) {
        const line = prepared.lines[row] ?? "";
        if (rewrite(row) && isImageLine(line)) buffer += `\x1b[${row + 1};1H${line}`;
      }
    } else {
      for (let row = 0; row < height; row++)
        if (rewrite(row)) buffer += `\x1b[${row + 1};1H\x1b[2K${prepared.lines[row] ?? ""}`;
    }
    if (cursorPos) {
      buffer += `\x1b[${cursorPos.row + 1};${Math.min(width, cursorPos.col) + 1}H`;
      buffer += this.getShowHardwareCursor() ? "\x1b[?25h" : "\x1b[?25l";
    } else buffer += "\x1b[?25l";
    buffer += END_SYNCHRONIZED_OUTPUT;
    this.terminal.write(buffer);
    this.previousScreen = screen;
    this.previousScreenWidth = width;
    this.previousScreenHeight = height;
    this.currentLayout = nextLayout;
  }
}
