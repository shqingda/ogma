import { afterEach, expect, it, vi } from "vitest";
import { DraftSaver } from "../packages/tui/src/drafts.ts";
afterEach(() => vi.useRealTimers());

it("drains newer edits when another flush waits for a pending save", async () => {
  const persisted = new Map([["a", "Earlier saved draft"]]);
  let release!: () => void;
  let first = true;
  const saver = new DraftSaver(async (id, text) => {
    if (first) {
      first = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    persisted.set(id, text);
  }, vi.fn());
  saver.update("a", "Editing before model change");
  const writing = saver.flush();
  const flushed = saver.flush();
  const editor = "New typing while the model is changing";
  saver.update("a", editor);
  release();
  await flushed;
  await writing;
  expect(persisted.get("a")).toBe(editor);
});

it("autosaves continuous typing within a bounded interval", async () => {
  vi.useFakeTimers();
  const save = vi.fn(async () => {});
  const saver = new DraftSaver(save, vi.fn());
  saver.update("a", "草");
  await vi.advanceTimersByTimeAsync(200);
  expect(save).not.toHaveBeenCalled();
  saver.update("a", "草稿🙂");
  await vi.advanceTimersByTimeAsync(100);
  expect(save).toHaveBeenCalledExactlyOnceWith("a", "草稿🙂");
});

it("serializes clears after in-flight writes and keeps session drafts separate", async () => {
  vi.useFakeTimers();
  const saved = new Map<string, string>();
  let release!: () => void;
  let first = true;
  const saver = new DraftSaver(async (id, text) => {
    if (first) {
      first = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    saved.set(id, text);
  }, vi.fn());
  saver.update("a", "old draft");
  await vi.advanceTimersByTimeAsync(300);
  saver.update("a", "");
  saver.update("b", "new session draft");
  const flushed = saver.flush();
  release();
  await flushed;
  expect([...saved]).toEqual([
    ["a", ""],
    ["b", "new session draft"],
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

it("reports persistence failures and retries the latest text on the next edit", async () => {
  vi.useFakeTimers();
  let fail = true;
  let saved = "";
  const error = vi.fn();
  const saver = new DraftSaver(async (_id, text) => {
    if (fail) throw Error("Disk full");
    saved = text;
  }, error);
  saver.update("a", "first");
  await vi.advanceTimersByTimeAsync(300);
  expect(error).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  fail = false;
  saver.update("a", "latest");
  await vi.advanceTimersByTimeAsync(300);
  expect(saved).toBe("latest");
  expect(vi.getTimerCount()).toBe(0);
});
