import { afterEach, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import {
  CURSOR_MARKER,
  type TUI,
  type TuiMouseEvent,
} from "../packages/tui/src/primitives.ts";
import {
  ActivityEditor,
  editorChromeRows,
} from "../packages/tui/src/activity-editor.ts";
import {
  accent,
  bold,
  composerSurface,
  error,
  muted,
  selected,
  setColorScheme,
} from "../packages/tui/src/theme.ts";

const originalNoColor = process.env.NO_COLOR;
afterEach(() => {
  if (originalNoColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = originalNoColor;
  setColorScheme(false);
  vi.useRealTimers();
});

function fixture(rows = 24) {
  const render = vi.fn();
  const tui = { terminal: { rows }, requestRender: render } as unknown as TUI;
  const editor = new ActivityEditor(tui);
  editor.focused = true;
  return { editor, render };
}

it("keeps spacious surface padding, an independent hint and the native hardware cursor", () => {
  const { editor } = fixture();
  editor.setHint("Enter send · / commands · @ files");
  const empty = editor.render(60);
  expect(empty).toHaveLength(1 + editorChromeRows);
  expect(empty[0]).toBe("");
  expect(stripVTControlCharacters(empty[2]!)).toContain("Ask anything...");
  expect(empty[4]).toBe("");
  editor.setText("中文🙂");
  const lines = editor.render(60);
  // Blank activity row when idle, padded surface around the input, and a blank gap before the status line.
  expect(lines[0]).toBe("");
  expect(stripVTControlCharacters(lines[1]!)).toMatch(/^ {60}$/);
  expect(lines[2]).toContain(CURSOR_MARKER);
  expect(stripVTControlCharacters(lines[2]!)).toMatch(/^ › 中文🙂/);
  expect(stripVTControlCharacters(lines[3]!)).toMatch(/^ {60}$/);
  expect(lines[4]).toBe("");
  expect(lines).toHaveLength(1 + editorChromeRows);
  // The hint is handed to the status line instead.
  expect(editor.getHint()).toBe("Enter send · / commands · @ files");
});

it.each([
  [40, 6],
  [24, 6],
  [18, 4],
  [12, 2],
])(
  "keeps the cursor and mouse coordinates correct in a %i-row terminal",
  (rows, bodyRows) => {
    const { editor } = fixture(rows);
    editor.setText(
      Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n"),
    );
    const rendered = editor.render(40);
    expect(rendered).toHaveLength(bodyRows! + editorChromeRows);
    expect(rendered[bodyRows! + 1]).toContain(CURSOR_MARKER);
    expect(stripVTControlCharacters(rendered[bodyRows! + 1]!)).toContain(
      "line 19",
    );
    expect(rendered.join("\n")).not.toContain("\0");
    editor.handleMouse({
      type: "click",
      button: "left",
      x: 1,
      y: 2,
      width: 40,
      height: rendered.length,
      screenX: 1,
      screenY: 2,
      shift: false,
      alt: false,
      ctrl: false,
    });
    expect(editor.getCursor()).toEqual({ line: 20 - bodyRows!, col: 0 });
    expect(editor.render(40)[2]).toContain(CURSOR_MARKER);
    editor.focused = false;
    expect(editor.render(40).join("\n")).not.toContain(CURSOR_MARKER);
  },
);

it("preserves the cursor after an explicit one-row budget and a resize", () => {
  const { editor } = fixture(40);
  editor.setText("中文🙂".repeat(40));
  editor.setBodyRows(1);
  for (const width of [120, 80, 60, 40]) {
    const rendered = editor.render(width);
    expect(rendered).toHaveLength(1 + editorChromeRows);
    expect(rendered[2]).toContain(CURSOR_MARKER);
    expect(editor.getExpandedText()).toBe("中文🙂".repeat(40));
  }
});

it("maps completion clicks above the cropped input without submitting or moving the draft cursor", async () => {
  const { editor } = fixture(12);
  const submit = vi.fn();
  editor.onSubmit = submit;
  editor.setAutocompleteProvider({
    triggerCharacters: ["@"],
    async getSuggestions() {
      return {
        prefix: "@",
        items: Array.from({ length: 8 }, (_, index) => ({
          value: `file${index}`,
          label: `file${index}`,
        })),
      };
    },
    applyCompletion(lines, cursorLine, _cursorCol, item) {
      return {
        lines: [...lines.slice(0, cursorLine), item.value],
        cursorLine,
        cursorCol: item.value.length,
      };
    },
  });
  editor.setText("first\nsecond\nthird\nfourth\n");
  editor.handleInput("@");
  await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
  const before = editor.getCursor();
  const rendered = editor.render(40);
  expect(editor.getAutocompleteMaxVisible()).toBe(3);
  expect(
    rendered.findIndex((line) => line.includes(CURSOR_MARKER)),
  ).toBeGreaterThan(3);
  expect(stripVTControlCharacters(rendered[0]!)).toContain("file0");
  editor.focused = false;
  expect(editor.render(40).join("\n")).not.toContain(CURSOR_MARKER);
  expect(editor.focused).toBe(false);
  expect(editor.getCursor()).toEqual(before);
  expect(editor.render(40).join("\n")).not.toContain("file0");
  // A completion row can only be clicked once focus and its visible layout return.
  editor.focused = true;
  editor.render(40);
  editor.handleMouse({
    type: "click",
    button: "left",
    x: 4,
    y: 1,
    width: 40,
    height: rendered.length,
    screenX: 4,
    screenY: 1,
    shift: false,
    alt: false,
    ctrl: false,
  });
  expect(editor.getText()).toBe("first\nsecond\nthird\nfourth\nfile1");
  expect(submit).not.toHaveBeenCalled();
});

it("preserves editing coordinates, Unicode cursor placement, paste undo and completion limits", () => {
  const { editor } = fixture();
  editor.setText("中文🙂");
  editor.render(60);
  editor.handleMouse({
    type: "click",
    button: "left",
    // Past the margin and 中 (two columns): between 中 and 文.
    x: 5,
    y: 2,
    width: 60,
    height: 5,
    screenX: 5,
    screenY: 2,
    shift: false,
    alt: false,
    ctrl: false,
  } satisfies TuiMouseEvent);
  expect(editor.getCursor()).toEqual({ line: 0, col: 1 });
  editor.insertTextAtCursor("一\n二");
  expect(editor.getText()).toBe("中一\n二文🙂");
  editor.handleInput("\x1f");
  expect(editor.getText()).toBe("中文🙂");
  expect(editor.getAutocompleteMaxVisible()).toBe(5);
});

it("does not repaint an unchanged hint and animates only while work is active", () => {
  vi.useFakeTimers();
  delete process.env.NO_COLOR;
  const { editor, render } = fixture();
  editor.setHint("Enter send");
  render.mockClear();
  editor.setHint("Enter send");
  expect(render).not.toHaveBeenCalled();
  editor.setActivity("Working", true);
  const resting = stripVTControlCharacters(editor.render(40)[0]!);
  expect(resting).toContain("Working");
  expect(resting).not.toContain("Message");
  render.mockClear();
  vi.advanceTimersByTime(80);
  expect(render).toHaveBeenCalledOnce();
  expect(stripVTControlCharacters(editor.render(40)[0]!)).not.toBe(resting);
  editor.setActivity();
  expect(vi.getTimerCount()).toBe(0);
  expect(editor.render(40)[0]).toBe("");
  editor.dispose();
});

it("uses readable light emphasis and honors NO_COLOR for every presentation helper", () => {
  delete process.env.NO_COLOR;
  setColorScheme(false);
  const dark = muted("Ogma");
  setColorScheme(true);
  // The terracotta accent is shared by both schemes; secondary text adapts.
  expect(muted("Ogma")).not.toBe(dark);
  expect(stripVTControlCharacters(selected("Choice"))).toBe("Choice");
  process.env.NO_COLOR = "1";
  for (const format of [accent, bold, composerSurface, error, muted])
    expect(format("Readable")).toBe("Readable");
  // Focus stays visible without color: reverse video only, same width.
  expect(selected("Readable")).toBe("\x1b[7mReadable\x1b[27m");
});

it("falls back to the nearest 256-color entry without truecolor", async () => {
  const { rgb, setTrueColor } = await import("../packages/tui/src/theme.ts");
  expect(rgb("122;168;234")).toBe("38;2;122;168;234");
  setTrueColor(false);
  try {
    expect(rgb("122;168;234")).toBe("38;5;110");
    expect(rgb("43;95;166", "bg")).toBe("48;5;25");
    // Near-grays use the grayscale ramp, not the color cube.
    expect(rgb("167;167;156")).toBe("38;5;248");
    expect(rgb("255;255;255")).toBe("38;5;231");
  } finally {
    setTrueColor(true);
  }
});
