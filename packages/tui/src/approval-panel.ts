import { surfaceBounds, renderSurface } from "./surface.ts";
import {
  Text,
  matchesKey,
  isKeyRelease,
  type Component,
} from "./primitives.ts";
import type {
  ApprovalAnswer,
  PermissionRequest,
} from "../../core/src/types.ts";
import { sanitize } from "./text.ts";

import { bold, muted, neutralSelected as selected } from "./theme.ts";

/** A pending operation owns focus; typing never changes the saved composer. */
export class ApprovalPanel implements Component {
  focused = false;
  /** PgUp/PgDn scroll the details here, not the conversation behind. */
  readonly capturesViewportInput = true;
  private readonly choices: Array<{
    answer: ApprovalAnswer;
    label: string;
    key: string;
  }>;
  private selected: number;
  private offset = 0;
  private pageSize = 1;
  private detailRows = 0;
  private readable = false;
  private readyAt = Date.now() + 500;
  private navigated = false;
  private details: string;

  constructor(
    request: PermissionRequest,
    cwd: string,
    private answer: (answer: ApprovalAnswer) => void,
    private refresh: () => void,
    private maxRows: (width: number) => number,
  ) {
    const file = request.capability;
    const args = request.arguments;
    const target = file
      ? `${file.write ? "Write" : "Read"}: ${JSON.stringify(file.path)}`
      : typeof args.command === "string"
        ? `Command: ${args.command}\nWorkspace: ${cwd}`
        : `Arguments: ${JSON.stringify(args, null, 2)}`;
    this.details = sanitize(
      `Tool: ${request.tool}\n${target}\nReason: ${request.reason}`,
    );
    this.choices = [
      // The session grant sits farthest from the default, so one ↑ from Deny
      // is still Allow once, as before session grants existed.
      ...(request.grantable
        ? [
            {
              answer: "session" as const,
              label: "Allow for this session",
              key: "a",
            },
          ]
        : []),
      { answer: true, label: "Allow once", key: "y" },
      { answer: false, label: "Deny", key: "n" },
    ];
    this.selected = this.choices.length - 1;
  }

  /** Keys arriving in the first 500 ms were meant for what was there before. */
  private get settled() {
    return this.navigated || Date.now() >= this.readyAt;
  }

  private choose(answer: ApprovalAnswer) {
    if (!this.settled) return;
    if (answer !== false && !this.readable) return;
    this.answer(answer);
  }

  handleInput(data: string) {
    if (isKeyRelease(data)) return;
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, "ctrl+c") ||
      data === "n" ||
      data === "N"
    ) {
      this.choose(false);
      return;
    }
    if (data === "y" || data === "Y") return this.choose(true);
    if ((data === "a" || data === "A") && this.choices.length === 3)
      return this.choose("session");
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      const step = matchesKey(data, "up") ? -1 : 1;
      this.selected = Math.min(
        this.choices.length - 1,
        Math.max(0, this.selected + step),
      );
      this.navigated = true;
    } else if (matchesKey(data, "pageUp"))
      this.offset = Math.max(0, this.offset - this.pageSize);
    else if (matchesKey(data, "pageDown"))
      this.offset = Math.min(
        Math.max(0, this.detailRows - this.pageSize),
        this.offset + this.pageSize,
      );
    else if (matchesKey(data, "enter")) {
      // Ignore Enter already in flight when the operation took focus.
      this.choose(this.choices[this.selected]!.answer);
      return;
    }
    this.refresh();
  }

  render(width: number): string[] {
    return renderSurface(
      this.renderContent(surfaceBounds(width).content),
      width,
    );
  }
  private renderContent(width: number): string[] {
    const budget = Math.max(1, Math.floor(this.maxRows(width)) - 2);
    const text = (value: string) => new Text(value, 1, 0).render(width);
    const title = text(bold("Permission required"));
    const choices = this.choices.flatMap((choice, index) =>
      text(
        index === this.selected
          ? selected(`→ ${choice.label}`) + muted(` ${choice.key}`)
          : `  ${choice.label}${muted(` ${choice.key}`)}`,
      ),
    );
    const help = text(muted("↑↓ choose · Enter confirm · Esc deny"));
    const rows = text(this.details);
    this.detailRows = rows.length;
    const room = budget - title.length - choices.length - help.length;
    this.readable = room >= 2;
    if (!this.readable)
      return text("Resize to review · Esc denies").slice(0, budget);
    this.pageSize = Math.max(1, room - 1);
    this.offset = Math.min(
      this.offset,
      Math.max(0, rows.length - this.pageSize),
    );
    const visible = rows.slice(this.offset, this.offset + this.pageSize);
    const hint =
      rows.length > this.pageSize
        ? text(
            muted(
              `Details ${this.offset + 1}–${this.offset + visible.length}/${rows.length} · PgUp/PgDn`,
            ),
          )
        : [""];
    return [...title, ...visible, ...hint.slice(0, 1), ...choices, ...help];
  }

  invalidate() {}
}
