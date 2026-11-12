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
export { Text } from "@earendil-works/pi-tui/dist/components/text.js";
export { Input } from "@earendil-works/pi-tui/dist/components/input.js";
export { ScrollView } from "@earendil-works/pi-tui/dist/components/scroll-view.js";
export { VStack } from "@earendil-works/pi-tui/dist/components/v-stack.js";
export { HStack } from "@earendil-works/pi-tui/dist/components/h-stack.js";
export { SelectList } from "@earendil-works/pi-tui/dist/components/select-list.js";
export {
  matchesKey,
  isKeyRelease,
  decodePrintableKey,
} from "@earendil-works/pi-tui/dist/keys.js";
export { getKeybindings } from "@earendil-works/pi-tui/dist/keybindings.js";
export {
  allocateImageId,
  getCapabilities,
  getPngDimensions,
  renderImage,
} from "@earendil-works/pi-tui/dist/terminal-image.js";
// Ogma's own (D1); pi-tui's components still use their copies internally.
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
  SelectItem,
  SelectListLayoutOptions,
  SelectListTheme,
} from "@earendil-works/pi-tui/dist/components/select-list.js";
export type {
  AutocompleteProvider,
  AutocompleteSuggestions,
} from "@earendil-works/pi-tui/dist/autocomplete.js";
export type { MarkdownTheme } from "@earendil-works/pi-tui";
