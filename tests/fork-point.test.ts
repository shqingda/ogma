import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../packages/runtime/src/index.ts";
import {
  chooseForkPoint,
  parseForkArgument,
} from "../packages/tui/src/fork-picker.ts";
import type { OgmaView } from "../packages/tui/src/index.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

it("branches before a chosen user message and lists user messages newest first", async () => {
  const home = await mkdtemp(join(tmpdir(), "ogma-fork-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const runtime = await Runtime.open({
    home,
    cwd: home,
    demo: true,
    approve: async () => false,
  });
  cleanup.unshift(() => runtime.close());
  const session = await runtime.session();
  const agent = await runtime.agent(session);
  await agent.prompt("first question");
  await agent.prompt("second question");
  const points = await runtime.forkPoints(session);
  expect(points.map((p) => p.text)).toEqual([
    "second question",
    "first question",
  ]);
  const branch = await runtime.fork(session, points[0]!.seq);
  const copied = await runtime.store.messages(branch.id);
  expect(copied.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(copied[0]!.text).toBe("first question");
  expect(branch.parentId).toBe(session.id);
  // Without a point the branch has every message, as before.
  const whole = await runtime.store.messages((await runtime.fork(session)).id);
  expect(whole.filter((m) => m.role === "user")).toHaveLength(2);
  await expect(runtime.fork(session, 0)).rejects.toThrow("branch point");
  // The original is unchanged.
  expect(
    (await runtime.store.messages(session.id)).filter((m) => m.role === "user"),
  ).toHaveLength(2);
});

function pickerView(answer: string) {
  const choose = vi.fn().mockResolvedValue({ value: answer });
  const view = {
    openModelPanel: () => ({
      panel: { choose },
      signal: new AbortController().signal,
      close() {},
    }),
    setError: vi.fn(),
  } as unknown as OgmaView;
  return { view, choose };
}

it("offers the whole conversation first, then each user message to retry", async () => {
  const points = [
    { seq: 9, text: "second\nline" },
    { seq: 3, text: "first" },
  ];
  const picked = pickerView("9");
  expect(await chooseForkPoint(picked.view, points)).toEqual({
    beforeSeq: 9,
    retry: "second\nline",
  });
  const items = picked.choose.mock.calls[0]![1];
  expect(items[0]).toMatchObject({ value: "all", label: "Whole conversation" });
  expect(items[1]).toMatchObject({ value: "9", label: "second line" });
  expect(await chooseForkPoint(pickerView("all").view, points)).toEqual({});
  expect(
    await chooseForkPoint(pickerView("cancel").view, points),
  ).toBeUndefined();
  // Nothing to choose: branch everything.
  expect(await chooseForkPoint(pickerView("x").view, [])).toEqual({});
  expect(parseForkArgument("")).toBe("pick");
  expect(parseForkArgument(" all ")).toBe("all");
  expect(() => parseForkArgument("3")).toThrow("/fork all");
});
