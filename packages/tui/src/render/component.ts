// What every component implements, the Container that stacks children, the
// cursor markers components emit, and mouse dispatch into nested children.
// A leaf module: components import it directly, so it loads before anything
// that extends Container. Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025
// Mario Zechner; see ../vendor/pi-tui/LICENSE); compared in
// tests/tui-kernel-parity.test.ts.

export type TuiMouseEventType = "press" | "release" | "move" | "drag" | "click" | "wheel";
export type TuiMouseButton = "left" | "middle" | "right" | "none";

export interface TuiMouseEvent {
  type: TuiMouseEventType;
  button: TuiMouseButton;
  /** Column and row inside the receiving component. */
  x: number;
  y: number;
  /** Column and row on the screen. */
  screenX: number;
  screenY: number;
  /** The receiving component's size. */
  width: number;
  height: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  wheelDelta?: number;
  clickCount?: number;
}

export interface TuiMouseEventResult {
  handled?: boolean;
  /** Keep sending this gesture's events here until release. */
  capture?: boolean;
  focus?: boolean;
  render?: boolean;
}

export interface TuiMouseDispatchTarget {
  component: Component;
  originX: number;
  originY: number;
  width: number;
  height: number;
}

export interface TuiMouseDispatchResult extends TuiMouseEventResult {
  handled: true;
  target: TuiMouseDispatchTarget;
  focusTarget?: Component;
}

export interface Component {
  render(width: number): string[];
  handleInput?(data: string): void;
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | TuiMouseDispatchResult | undefined;
  /** Receive key release events too. */
  wantsKeyRelease?: boolean;
  /** Take the viewport's scroll keys while focused. */
  capturesViewportInput?: boolean;
  invalidate(): void;
}

export interface Focusable {
  focused: boolean;
}

export function isFocusable(component: Component | null): component is Component & Focusable {
  return component !== null && "focused" in component;
}

/**
 * Where a focused component's cursor is: a zero-width APC sequence the
 * renderer strips, moving the hardware cursor there.
 */
export const CURSOR_MARKER = "\x1b_pi:c\x07";
/** Zero-width markers around the text drawn as a fake (reverse-video) cursor. */
export const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
export const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";

export function renderFakeCursor(text: string) {
  return `${FAKE_CURSOR_START}${text}${FAKE_CURSOR_END}`;
}

/** Send an event to a component, keeping the exact target and its offset. */
export function dispatchMouseEvent(
  component: Component,
  event: TuiMouseEvent,
): TuiMouseDispatchResult | undefined {
  const result = component.handleMouse?.(event);
  if (!result) return undefined;
  if ("target" in result) {
    // Forwarded to a hosted child: the host routes keys to it and keeps
    // focus, so a removed child (a closed submenu) never holds it.
    const forwarded = result as TuiMouseDispatchResult;
    return forwarded.focus && component.handleInput ? { ...forwarded, focusTarget: component } : forwarded;
  }
  if (!result.handled && !result.capture && !result.focus) return undefined;
  return {
    ...result,
    handled: true,
    ...(result.focus ? { focusTarget: component } : {}),
    target: {
      component,
      originX: event.screenX - event.x,
      originY: event.screenY - event.y,
      width: event.width,
      height: event.height,
    },
  };
}

/** The event in a previously dispatched target's coordinates. */
export function retargetMouseEvent(event: TuiMouseEvent, target: TuiMouseDispatchTarget): TuiMouseEvent {
  return {
    ...event,
    x: event.screenX - target.originX,
    y: event.screenY - target.originY,
    width: target.width,
    height: target.height,
  };
}

type MouseChild = { component: Component; height: number };

/** Children rendered one after another. */
export class Container implements Component {
  children: Component[] = [];
  private mouseLayout?: { width: number; children: MouseChild[] };

  addChild(component: Component) {
    this.children.push(component);
  }

  removeChild(component: Component) {
    const index = this.children.indexOf(component);
    if (index !== -1) this.children.splice(index, 1);
  }

  clear() {
    this.children = [];
  }

  invalidate() {
    for (const child of this.children) child.invalidate?.();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
    if (event.y < 0 || event.y >= event.height) return undefined;
    // Row heights from the last render at this width.
    const mouseChildren =
      this.mouseLayout?.width === event.width
        ? this.mouseLayout.children
        : this.children.map((component) => ({ component, height: component.render(event.width).length }));
    let childY = 0;
    for (const { component: child, height } of mouseChildren) {
      if (event.y >= childY && event.y < childY + height) {
        const result = dispatchMouseEvent(child, { ...event, y: event.y - childY, height });
        if (result?.focus && (this as Component).handleInput) return { ...result, focusTarget: this };
        return result;
      }
      childY += height;
    }
    return undefined;
  }

  render(width: number): string[] {
    const lines: string[] = [];
    const mouseChildren: MouseChild[] = [];
    for (const child of this.children) {
      const childLines = child.render(width);
      mouseChildren.push({ component: child, height: childLines.length });
      for (const line of childLines) lines.push(line);
    }
    this.mouseLayout = { width, children: mouseChildren };
    return lines;
  }
}
