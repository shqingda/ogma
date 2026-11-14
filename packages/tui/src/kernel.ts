// The rendering and input kernel the rest of the TUI imports. All of it is
// Ogma's own now (D1-D7); much is ported from pi-tui 1.5.2 (MIT, see
// ./vendor/pi-tui/LICENSE) and compared with it in tests/tui-*-parity.test.ts.
// Ogma's own render loop, alternate screen and component base (D7b).
export { TuiAltScreen } from "./render/alt-screen.ts";
export type { TuiAltScreenOptions } from "./render/alt-screen.ts";
export {
  Container,
  CURSOR_MARKER,
  FAKE_CURSOR_START,
  FAKE_CURSOR_END,
  renderFakeCursor,
} from "./render/component.ts";
export type {
  Component,
  Focusable,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "./render/component.ts";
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
/** The running TUI as components see it. */
export type { TuiAltScreen as TUI } from "./render/alt-screen.ts";
// Ogma's own components (D2).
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
// Ogma's own terminal (D7a).
export { ProcessTerminal } from "./terminal/process-terminal.ts";
export type { Terminal } from "./terminal/process-terminal.ts";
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

