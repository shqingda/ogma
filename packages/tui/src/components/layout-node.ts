// The key under which containers describe their layout to the alternate-screen
// renderer (render/layout.ts). Kept in a module without imports so it is
// defined whatever order modules load in. The global symbol is pi-tui's, so
// the parity tests can lay out Ogma's components with pi-tui's renderer.
export const LAYOUT_NODE: unique symbol = Symbol.for(
  "@earendil-works/pi-tui/layout-node",
) as never;

export interface LayoutViewport {
  width: number;
  height: number;
}
