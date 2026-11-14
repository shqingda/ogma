// A vertical viewport over one child. The alternate-screen layout measures the
// child, calls updateLayout and draws the visible rows and scrollbar; this
// class keeps the scroll position, end-following and scrollbar visibility.
// Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE); behaves the same
// (tests/tui-components-parity.test.ts).
import { type Component, Container } from "../render/component.ts";
import { LAYOUT_NODE } from "./layout-node.ts";

export type ScrollViewScrollbar = "hidden" | "auto" | "always";

export interface ScrollViewOptions {
  axis?: "vertical";
  follow?: "none" | "end";
  primary?: boolean;
  overscroll?: "chain" | "contain";
  scrollbar?: ScrollViewScrollbar;
  scrollbarTrackStyle?: (text: string) => string;
  scrollbarThumbStyle?: (text: string) => string;
  scrollbarHideDelayMs?: number;
}

export interface ScrollViewScrollToOptions {
  /** Keep follow-end disabled even when the target is the content end. */
  disableFollow?: boolean;
}

export class ScrollView extends Container {
  readonly followEnd: boolean;
  readonly primary: boolean;
  readonly overscroll: "chain" | "contain";
  readonly scrollbarTrackStyle: (text: string) => string;
  readonly scrollbarThumbStyle: (text: string) => string;
  private currentScrollbar: ScrollViewScrollbar;
  private readonly scrollbarHideDelayMs: number;
  private currentScrollTop = 0;
  private contentHeight = 0;
  private currentViewportHeight = 0;
  private followingEnd: boolean;
  private followSuppressedAtEnd = false;
  private requestRenderCallback: (() => void) | undefined;
  private transientScrollbarVisible = false;
  private scrollbarActive = false;
  private scrollbarHideTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly child: Component,
    options: ScrollViewOptions = {},
  ) {
    super();
    if (options.axis !== undefined && options.axis !== "vertical")
      throw new Error(`Unsupported ScrollView axis: ${options.axis}`);
    this.children.push(child);
    this.followEnd = (options.follow ?? "none") === "end";
    this.followingEnd = this.followEnd;
    this.primary = options.primary ?? false;
    this.overscroll = options.overscroll ?? "chain";
    this.currentScrollbar = options.scrollbar ?? "hidden";
    this.scrollbarTrackStyle =
      options.scrollbarTrackStyle ?? ((text) => `\x1b[90m${text}\x1b[39m`);
    this.scrollbarThumbStyle =
      options.scrollbarThumbStyle ?? ((text) => `\x1b[37m${text}\x1b[39m`);
    this.scrollbarHideDelayMs = Math.max(
      0,
      Math.floor(options.scrollbarHideDelayMs ?? 1000),
    );
  }

  get scrollTop(): number {
    return this.currentScrollTop;
  }

  get isFollowingEnd(): boolean {
    return this.followingEnd;
  }

  get viewportHeight(): number {
    return this.currentViewportHeight;
  }

  get scrollbar(): ScrollViewScrollbar {
    return this.currentScrollbar;
  }

  get isScrollbarVisible(): boolean {
    if (this.scrollbar === "always") return this.currentViewportHeight > 0;
    return (
      this.scrollbar === "auto" &&
      this.contentHeight > this.currentViewportHeight &&
      this.transientScrollbarVisible
    );
  }

  get isScrollbarActive(): boolean {
    return this.scrollbarActive;
  }

  setScrollbar(scrollbar: ScrollViewScrollbar): void {
    if (scrollbar === this.currentScrollbar) return;
    this.currentScrollbar = scrollbar;
    if (scrollbar !== "auto") this.hideTransientScrollbar();
    else if (this.scrollbarActive) this.markScrollbarActivity();
    this.requestRenderCallback?.();
  }

  getContentWidth(width: number): number {
    return this.scrollbar === "always" && width > 1 ? width - 1 : width;
  }

  /** Shows an "auto" scrollbar, hiding it again after a quiet delay. */
  private markScrollbarActivity(): void {
    if (
      this.scrollbar !== "auto" ||
      this.contentHeight <= this.currentViewportHeight
    )
      return;
    this.transientScrollbarVisible = true;
    if (this.scrollbarHideTimer) {
      clearTimeout(this.scrollbarHideTimer);
      this.scrollbarHideTimer = undefined;
    }
    if (this.scrollbarActive) return;
    this.scrollbarHideTimer = setTimeout(() => {
      this.scrollbarHideTimer = undefined;
      this.transientScrollbarVisible = false;
      this.requestRenderCallback?.();
    }, this.scrollbarHideDelayMs);
    this.scrollbarHideTimer.unref?.();
  }

  private hideTransientScrollbar(): void {
    this.transientScrollbarVisible = false;
    if (!this.scrollbarHideTimer) return;
    clearTimeout(this.scrollbarHideTimer);
    this.scrollbarHideTimer = undefined;
  }

  setScrollbarActive(active: boolean): void {
    if (active === this.scrollbarActive) return;
    this.scrollbarActive = active;
    this.markScrollbarActivity();
    this.requestRenderCallback?.();
  }

  private get maxScrollTop(): number {
    return Math.max(0, this.contentHeight - this.currentViewportHeight);
  }

  scrollTo(scrollTop: number, options: ScrollViewScrollToOptions = {}): void {
    const requested = Number.isFinite(scrollTop)
      ? Math.trunc(scrollTop)
      : this.currentScrollTop;
    const max = this.maxScrollTop;
    const next = Math.max(0, Math.min(max, requested));
    const suppressed = options.disableFollow === true && next === max;
    const following = !suppressed && this.followEnd && next === max;
    if (
      next === this.currentScrollTop &&
      following === this.followingEnd &&
      suppressed === this.followSuppressedAtEnd
    )
      return;
    const moved = next !== this.currentScrollTop;
    this.currentScrollTop = next;
    this.followingEnd = following;
    this.followSuppressedAtEnd = suppressed;
    if (moved) this.markScrollbarActivity();
    this.requestRenderCallback?.();
  }

  /** Scrolls by `lines`; returns the part that could not be scrolled. */
  scrollBy(lines: number): number {
    const requested = Number.isFinite(lines) ? Math.trunc(lines) : 0;
    if (requested === 0) return 0;
    const max = this.maxScrollTop;
    const start = this.followingEnd ? max : this.currentScrollTop;
    const next = Math.max(0, Math.min(max, start + requested));
    const moved = next - start;
    const wasFollowing = this.followingEnd;
    this.currentScrollTop = next;
    this.followingEnd = this.followEnd && next === max;
    this.followSuppressedAtEnd = false;
    if (moved !== 0) this.markScrollbarActivity();
    if (moved !== 0 || this.followingEnd !== wasFollowing)
      this.requestRenderCallback?.();
    return requested - moved;
  }

  scrollToStart(): void {
    const following =
      this.followEnd && this.contentHeight <= this.currentViewportHeight;
    const changed =
      this.currentScrollTop !== 0 || this.followingEnd !== following;
    this.currentScrollTop = 0;
    this.followingEnd = following;
    this.followSuppressedAtEnd = false;
    if (changed) {
      this.markScrollbarActivity();
      this.requestRenderCallback?.();
    }
  }

  scrollToEnd(): void {
    const next = this.maxScrollTop;
    const changed =
      this.currentScrollTop !== next || this.followingEnd !== this.followEnd;
    this.currentScrollTop = next;
    this.followingEnd = this.followEnd;
    this.followSuppressedAtEnd = false;
    if (changed) {
      this.markScrollbarActivity();
      this.requestRenderCallback?.();
    }
  }

  updateLayout(
    contentHeight: number,
    viewportHeight: number,
    requestRender: () => void,
  ): void {
    this.contentHeight = Math.max(0, Math.floor(contentHeight));
    this.currentViewportHeight = Math.max(0, Math.floor(viewportHeight));
    this.requestRenderCallback = requestRender;
    const max = this.maxScrollTop;
    this.currentScrollTop = this.followingEnd
      ? max
      : Math.max(0, Math.min(this.currentScrollTop, max));
    if (this.currentScrollTop < max) this.followSuppressedAtEnd = false;
    if (
      this.followEnd &&
      this.currentScrollTop === max &&
      !this.followSuppressedAtEnd
    )
      this.followingEnd = true;
    if (this.contentHeight <= this.currentViewportHeight)
      this.hideTransientScrollbar();
  }

  override addChild(_component: Component): void {
    throw new Error("ScrollView has exactly one child");
  }

  override removeChild(_component: Component): void {
    throw new Error("ScrollView child cannot be removed");
  }

  override clear(): void {
    throw new Error("ScrollView child cannot be cleared");
  }

  override render(width: number): string[] {
    const contentWidth = this.getContentWidth(width);
    const lines = this.child.render(contentWidth);
    return contentWidth === width ? lines : lines.map((line) => `${line} `);
  }

  [LAYOUT_NODE]() {
    return { type: "scroll" as const, component: this.child, state: this };
  }
}
