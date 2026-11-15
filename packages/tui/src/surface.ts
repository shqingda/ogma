import { visibleWidth } from "./primitives.ts";
import { muted } from "./theme.ts";

/**
 * Shared bounds for task-focused menus, readers and permission review: the
 * column after `left` is where content starts, so a line's own leading space
 * lands its text on the transcript margin.
 */
export function surfaceBounds(width: number) {
  return { content: Math.max(1, Math.min(76, width - 4)), left: 1 };
}

/**
 * A panel in the composer's style: a horizon rule above, no box, and a blank
 * row below before the status line. Always two rows of chrome, as mouse hit
 * testing assumes.
 */
export function renderSurface(lines: string[], width: number) {
  const { content, left } = surfaceBounds(width);
  const pad = " ".repeat(left + 1);
  return [
    muted("─".repeat(Math.max(1, width))),
    ...lines.map(
      (line) =>
        pad + line + " ".repeat(Math.max(0, content - visibleWidth(line))),
    ),
    "",
  ];
}
