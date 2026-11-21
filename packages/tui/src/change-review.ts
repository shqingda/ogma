import type { ReviewEntry } from "../../runtime/src/change-review.ts";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import type { FileChange } from "../../tools/src/changes.ts";
import type { OgmaView } from "./index.ts";

import { changeDiff } from "../../core/src/change-diff.ts";
import { errorMessage } from "../../core/src/util.ts";
export type DisplayChange = FileChange | ReviewEntry;
export { changeDiff } from "../../core/src/change-diff.ts";
/**
 * Committed changes from the newest through `id`, newest first. Rolling them
 * back in this order lets each step pass the single-change conflict check.
 */
export function batchRollbackTargets(entries: FileChange[], id: string) {
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0 || entries[index]!.state !== "committed") return [];
  const range = entries.slice(0, index + 1);
  if (range.some((e) => e.state === "prepared" || e.state === "reverting"))
    throw Error(
      "A newer edit or rollback is unfinished; review it before rolling back several changes.",
    );
  const targets = range.filter((entry) => entry.state === "committed");
  return targets.length > 1 ? targets : [];
}

/** Committed edits from the same model run as `id`, newest first. */
export function runRollbackTargets(entries: FileChange[], id: string) {
  const chosen = entries.find((entry) => entry.id === id);
  if (!chosen?.runId || chosen.state !== "committed") return [];
  const run = entries.filter((entry) => entry.runId === chosen.runId);
  if (run.some((e) => e.state === "prepared" || e.state === "reverting"))
    return [];
  const targets = run.filter((entry) => entry.state === "committed");
  return targets.length > 1 ? targets : [];
}

/** Not a transaction: stops at the first failure and leaves the rest untouched. */
export async function runBatchRollback(
  targets: FileChange[],
  rollback: (id: string, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<{
  completed: number;
  total: number;
  failed?: { entry: FileChange; error: unknown };
}> {
  let completed = 0;
  for (const entry of targets) {
    try {
      signal.throwIfAborted();
      await rollback(entry.id, signal);
    } catch (error) {
      return { completed, total: targets.length, failed: { entry, error } };
    }
    completed++;
  }
  return { completed, total: targets.length };
}

export async function openChangeReview(
  view: OgmaView,
  source: {
    cwd: string;
    list(): Promise<DisplayChange[]>;
    warnings?(): string[];
    detail(id: string): Promise<{
      entry: DisplayChange;
      diff?: string;
      before: string | undefined;
      after: string | undefined;
    }>;
    rollback(id: string, signal: AbortSignal): Promise<void>;
    redo?(id: string, signal: AbortSignal): Promise<void>;
    /** A reason the review is read-only right now, such as a running task. */
    locked?(): string | undefined;
  },
) {
  const cwd = await realpath(source.cwd);
  const { panel, signal, close } = view.openModelPanel();
  const confirmBatchRollback = async (
    batch: FileChange[],
    scope: "here" | "this run",
  ) => {
    const files = [
      ...new Set(batch.map((entry) => relative(cwd, entry.path) || entry.path)),
    ];
    const created = batch.filter((entry) => entry.before === null).length;
    const confirmed = await panel.choose(
      `Confirm rollback ${scope === "here" ? "to here" : "of this run"}`,
      [
        { value: "cancel", label: "Keep these changes" },
        { value: "confirm", label: `Roll back ${batch.length} changes` },
      ],
      `${scope === "this run" ? `Run ${batch[0]!.runId!.slice(0, 8)} · ` : ""}${batch.length} changes across ${files.length} files, newest first:\n${files.join("\n")}\n${created ? `${created} created files will be removed. ` : ""}Stops at the first conflict; changes already rolled back stay rolled back.`,
      undefined,
      {
        search: false,
        cancelValue: "cancel",
        selectedValue: "cancel",
        enterAction: "confirm",
        requireNoticeVisible: true,
      },
    );
    if (confirmed.value !== "confirm") return "";
    panel.progress(`Rolling back ${batch.length} changes…`);
    const result = await runBatchRollback(batch, source.rollback, signal);
    if (!result.failed) {
      const text = `Rolled back ${result.total} changes across ${files.length} files.`;
      view.notice(text);
      return text;
    }
    if (signal.aborted) throw result.failed.error;
    const failedPath =
      relative(cwd, result.failed.entry.path) || result.failed.entry.path;
    const reason =
      result.failed.error instanceof Error
        ? result.failed.error.message
        : String(result.failed.error);
    const text = `Rolled back ${result.completed}/${result.total} changes, then stopped at ${failedPath}: ${reason} Remaining changes were kept.`;
    view.setError(text);
    return text;
  };
  let page = 0,
    selected: string | undefined,
    message = "";
  let sourceFilter = "all",
    ownerFilter = "",
    runFilter = "";
  try {
    for (;;) {
      const allEntries = await source.list();
      const reliable = allEntries.filter(
        (entry): entry is FileChange =>
          entry.state !== "observed" &&
          !("readOnly" in entry && entry.readOnly),
      );
      const entries = allEntries.filter(
        (entry) =>
          (sourceFilter === "all" ||
            ("source" in entry ? entry.source : "file") === sourceFilter) &&
          (!ownerFilter ||
            ("sessionId" in entry && entry.sessionId === ownerFilter)) &&
          (!runFilter || entry.runId === runFilter),
      );
      signal.throwIfAborted();
      page = Math.min(page, Math.max(0, Math.ceil(entries.length / 20) - 1));
      const items = entries.slice(page * 20, (page + 1) * 20).map((entry) => ({
        value: entry.id,
        label: relative(cwd, entry.path) || entry.path,
        description: `${entry.after === null ? "Deleted" : entry.before === null ? "Created" : "Edited"} · ${entry.state} · ${new Date(entry.timestamp).toLocaleTimeString()}${entry.runId ? ` · run ${entry.runId.slice(0, 8)}` : ""}${"source" in entry ? ` · ${entry.source}${entry.depth ? ` · child ${entry.sessionId.slice(0, 8)}` : ""}` : ""}`,
      }));
      if (page)
        items.push({
          value: "previous",
          label: "Previous page",
          description: "Newer changes",
        });
      if ((page + 1) * 20 < entries.length)
        items.push({
          value: "next",
          label: "Next page",
          description: "Older changes",
        });
      if (allEntries.some((entry) => "source" in entry))
        items.push({
          value: "filter",
          label: "Filter by source, task or run…",
          description: `${sourceFilter} · ${ownerFilter || "all tasks"} · ${runFilter || "all runs"}`,
        });
      items.push({
        value: "close",
        label: "Close",
        description: "Return to conversation",
      });
      const lock = source.locked?.();
      const choice = await panel.choose(
        `File changes · page ${page + 1}`,
        items,
        // The lock reason leads: it explains why no rollback is offered.
        [
          lock,
          message ||
            (source.warnings
              ? [
                  `${allEntries.filter((e) => e.state !== "observed").length} reliable records · ${allEntries.filter((e) => e.state === "observed").length} observations. File-tool records can be undone in their own task. Child records are read-only. Shell/plugin differences were observed during execution; they do not prove authorship or complete coverage.`,
                  ...source.warnings(),
                ].join("\n")
              : entries.length
                ? "Recorded file-tool edits only. Shell, plugins and other sessions are not covered. Undo newest edits first."
                : "No recorded file edits in this session. Shell/plugin changes and edits from before this version are not captured."),
        ]
          .filter(Boolean)
          .join("\n"),
        undefined,
        { search: false, selectedValue: selected, enterAction: "open" },
      );
      if (choice.value === "close") return;
      if (choice.value === "filter") {
        const filter = await panel.choose(
          "Change source",
          ["all", "file", "shell", "plugin"].map((value) => ({
            value,
            label: value,
          })),
          "Choose a source; leave task/run empty for all.",
          undefined,
          { search: false },
        );
        sourceFilter = filter.value;
        ownerFilter =
          (await panel.prompt("Task ID (empty for all)"))?.trim() ?? "";
        runFilter =
          (await panel.prompt("Run ID (empty for all)"))?.trim() ?? "";
        page = 0;
        continue;
      }
      if (choice.value === "next") {
        page++;
        continue;
      }
      if (choice.value === "previous") {
        page--;
        continue;
      }
      selected = choice.value;
      try {
        const { entry, before, after, diff } = await source.detail(selected);
        signal.throwIfAborted();
        const path = relative(cwd, entry.path) || entry.path;
        let batch: FileChange[] = [];
        try {
          batch = batchRollbackTargets(reliable, entry.id);
        } catch {
          // Unfinished newer work only hides the batch action; single rollback still checks it.
        }
        const run = runRollbackTargets(reliable, entry.id);
        const action = await panel.readDocument(
          `${path} · ${entry.state}`,
          diff ?? changeDiff(path, before, after),
          source.locked?.() || ("readOnly" in entry && entry.readOnly)
            ? []
            : entry.state === "reverted" && source.redo
              ? [{ value: "redo", label: "Reapply this edit…" }]
              : batch.length || run.length
                ? [
                    { value: "rollback", label: "Roll back this edit…" },
                    ...(run.length
                      ? [
                          {
                            value: "run",
                            label: `Roll back this run (${run.length} changes)…`,
                          },
                        ]
                      : []),
                    ...(batch.length
                      ? [
                          {
                            value: "batch",
                            label: `Roll back to here (${batch.length} changes)…`,
                          },
                        ]
                      : []),
                  ]
                : entry.state === "committed",
        );
        if (action.value === "batch" || action.value === "run") {
          message = await confirmBatchRollback(
            action.value === "run" ? run : batch,
            action.value === "run" ? "this run" : "here",
          );
          continue;
        }
        if (action.value !== "rollback" && action.value !== "redo") continue;
        const redo = action.value === "redo";
        const confirmed = await panel.choose(
          redo ? "Confirm reapply edit" : "Confirm file rollback",
          [
            {
              value: "cancel",
              label: redo ? "Keep current file" : "Keep this change",
            },
            {
              value: "confirm",
              label: redo
                ? "Reapply recorded contents"
                : before === undefined
                  ? "Delete created file"
                  : "Restore previous contents",
            },
          ],
          `${entry.path}\n${redo ? "Reapplies the recorded edit as a new change." : before === undefined ? "Removes this newly created file." : "Restores contents from before this edit."} Later edits cause a conflict and are preserved.`,
          undefined,
          {
            search: false,
            cancelValue: "cancel",
            selectedValue: "cancel",
            enterAction: "confirm",
            requireNoticeVisible: true,
          },
        );
        if (confirmed.value !== "confirm") continue;
        panel.progress(redo ? "Reapplying…" : "Rolling back…");
        if (redo) await source.redo!(selected, signal);
        else await source.rollback(selected, signal);
        message = redo
          ? `Reapplied ${path}. A new change was recorded.`
          : `Rolled back ${path}. ${before === undefined ? "Created file removed." : "Previous contents restored."}`;
        view.notice(message);
      } catch (error) {
        if (signal.aborted) throw error;
        message = errorMessage(error);
        view.setError(message);
      }
    }
  } catch (error) {
    if (!signal.aborted) view.setError(errorMessage(error));
  } finally {
    close();
  }
}
