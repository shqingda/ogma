// The only module that imports pi-tui. Everything here is the rendering and
// input kernel Ogma relies on; components Ogma owns live in its own files
// or, for code copied from pi-tui, under ./vendor/pi-tui.
// Import the pinned leaf modules directly: the package root also initializes Markdown.
export { TuiAltScreen } from "@earendil-works/pi-tui/dist/tui-alt-screen.js";
export { ProcessTerminal } from "@earendil-works/pi-tui/dist/terminal.js";
export {
  Container,
  CURSOR_MARKER,
  FAKE_CURSOR_START,
  FAKE_CURSOR_END,
  renderFakeCursor,
} from "@earendil-works/pi-tui/dist/tui.js";
import { isKittyProtocolActive as piKittyProtocolActive } from "@earendil-works/pi-tui/dist/keys.js";
import { setKeybindings as setPiKeybindings } from "@earendil-works/pi-tui/dist/keybindings.js";
import * as piImage from "@earendil-works/pi-tui/dist/terminal-image.js";
// Ogma's own (D1); pi-tui's remaining modules still use their copies internally.
export {
  visibleWidth,
  truncateToWidth,
  sliceByColumn,
  isWhitespaceChar,
  getGraphemeSegmenter,
  getWordSegmenter,
  autocompleteBoundaryRegex,
  autocompleteSeparatorRegex,
  cjkBreakRegex,
  PUNCTUATION_REGEX,
} from "./text/width.ts";
export { fuzzyFilter } from "./text/fuzzy.ts";
export type {
  Component,
  Focusable,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui/dist/tui.js";
// Ogma's own components (D2). They import Container and the keybindings from
// this module, so these exports must stay after the pi-tui ones above: the
// re-exports resolve to pi-tui's modules, evaluated before these.
export { Text } from "./components/text.ts";
export { Input } from "./components/input.ts";
export { ScrollView } from "./components/scroll-view.ts";
export { VStack, HStack } from "./components/stack.ts";
export { SelectList } from "./components/select-list.ts";
// Ogma's own key bindings and completion (D3).
export {
  getKeybindings,
  getSelectPageIndex,
} from "./input/keybindings.ts";
export { CombinedAutocompleteProvider } from "./input/autocomplete.ts";
export type {
  AutocompleteProvider,
  AutocompleteSuggestions,
} from "./input/autocomplete.ts";
// Ogma's own key parsing (D6).
export {
  matchesKey,
  isKeyRelease,
  decodePrintableKey,
  decodeKittyPrintable,
} from "./input/keys.ts";
export type { KeyId } from "./input/keys.ts";
// Ogma's own terminal images and capabilities (D5).
export {
  allocateImageId,
  getCapabilities,
  getPngDimensions,
  renderImage,
} from "./terminal/image.ts";
// Ogma's own Markdown (D4); marked loads on the first render.
export type { MarkdownTheme } from "./text/markdown.ts";
export type {
  SelectItem,
  SelectListLayoutOptions,
  SelectListTheme,
} from "./components/select-list.ts";

// pi-tui's alternate screen and transcript search read its own global
// bindings; give them Ogma's manager, so a user rebinding applies there too.
import { getKeybindings as ownKeybindings } from "./input/keybindings.ts";
setPiKeybindings(ownKeybindings() as never);
// pi-tui's render loop measures the cell size, switches images off on the
// alternate screen and crops the Kitty images it knows: share its state.
import { linkImageKernel } from "./terminal/image.ts";
linkImageKernel(piImage);
// pi-tui's terminal negotiates the Kitty keyboard protocol; read its answer.
import { linkKeyKernel } from "./input/keys.ts";
linkKeyKernel(piKittyProtocolActive);
