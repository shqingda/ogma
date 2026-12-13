import { Container, ScrollView, type Component } from "./primitives.ts";
import { muted } from "./theme.ts";

/** The transcript scroll view; it reports when the view leaves or returns to the latest line. */
export class TranscriptScroll extends ScrollView {
  atEnd = true;
  /** Content height before rows were inserted above the view; see keepPosition. */
  private anchor?: number;
  /** Rows removed above the view while rows were added below; see holdPosition. */
  private removedAbove?: number;
  private height = 0;
  /** Width of the last layout, to measure rows before they are removed. */
  width = 0;
  override getContentWidth(width: number): number {
    this.width = super.getContentWidth(width);
    return this.width;
  }
  /** Rows are added below and `removed` rows above: keep the same lines in view. */
  holdPosition(removed: number) {
    this.removedAbove = (this.removedAbove ?? 0) + removed;
  }
  constructor(
    content: Container,
    private readonly onEndChange: () => void,
    private readonly onReachTop: () => void = () => {},
  ) {
    super(content, { primary: true, follow: "end", scrollbar: "hidden" });
  }
  /** Rows are about to be added above the view: keep the same lines in view. */
  keepPosition() {
    this.anchor ??= this.height;
  }
  override updateLayout(
    contentHeight: number,
    viewportHeight: number,
    requestRender: () => void,
  ) {
    const anchor = this.anchor;
    this.anchor = undefined;
    const removed = this.removedAbove;
    this.removedAbove = undefined;
    const top = this.scrollTop;
    this.height = contentHeight;
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    if (removed !== undefined)
      // Following the end would skip the rows just added below.
      this.scrollTo(Math.max(0, top - removed), { disableFollow: true });
    else if (anchor !== undefined && !this.isFollowingEnd)
      this.scrollTo(this.scrollTop + contentHeight - anchor, {
        disableFollow: true,
      });
    else if (
      anchor === undefined &&
      this.scrollTop === 0 &&
      contentHeight > viewportHeight
    )
      this.onReachTop();
    if (this.isFollowingEnd === this.atEnd) return;
    this.atEnd = this.isFollowingEnd;
    this.onEndChange();
  }
}

/**
 * Its own row under the transcript, on the terminal background, while the view
 * is above the latest line (as in Grok Build). A click returns to the end.
 */
export class ScrollToEnd implements Component {
  constructor(private readonly scroll: ScrollView) {}
  invalidate() {}
  render(width: number) {
    const label = "↓ PageDown";
    return [
      " ".repeat(Math.max(0, Math.floor((width - label.length) / 2))) +
        muted(label),
    ];
  }
  handleMouse(event: { type: string }) {
    if (event.type === "click") this.scroll.scrollToEnd();
    return { handled: true };
  }
}
