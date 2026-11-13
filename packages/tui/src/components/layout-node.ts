// The key under which containers describe their layout to the alternate-screen
// renderer. It is pi-tui's global symbol, so pi-tui's layout still recognizes
// Ogma's stacks and scroll views until the kernel is Ogma's own (D7). Kept in
// a module without imports so it is defined whatever order modules load in.
export const LAYOUT_NODE: unique symbol = Symbol.for(
  "@earendil-works/pi-tui/layout-node",
) as never;

export interface LayoutViewport {
  width: number;
  height: number;
}
