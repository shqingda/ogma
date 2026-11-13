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
export {
  matchesKey,
  isKeyRelease,
  decodePrintableKey,
  decodeKittyPrintable,
} from "@earendil-works/pi-tui/dist/keys.js";
export {
  getKeybindings,
  getSelectPageIndex,
} from "@earendil-works/pi-tui/dist/keybindings.js";
export {
  allocateImageId,
  getCapabilities,
  getPngDimensions,
  renderImage,
} from "@earendil-works/pi-tui/dist/terminal-image.js";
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
export { CombinedAutocompleteProvider } from "@earendil-works/pi-tui/dist/autocomplete.js";
export { fuzzyFilter } from "./text/fuzzy.ts";
export type {
  Component,
  Focusable,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui/dist/tui.js";
export type {
  AutocompleteProvider,
  AutocompleteSuggestions,
} from "@earendil-works/pi-tui/dist/autocomplete.js";
export type { MarkdownTheme } from "@earendil-works/pi-tui";
// Ogma's own components (D2). They import Container and the keybindings from
// this module, so these exports must stay after the pi-tui ones above: the
// re-exports resolve to pi-tui's modules, evaluated before these.
export { Text } from "./components/text.ts";
export { Input } from "./components/input.ts";
export { ScrollView } from "./components/scroll-view.ts";
export { VStack, HStack } from "./components/stack.ts";
export { SelectList } from "./components/select-list.ts";
export type {
  SelectItem,
  SelectListLayoutOptions,
  SelectListTheme,
} from "./components/select-list.ts";
