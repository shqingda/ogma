import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { flowingInput } from "../packages/cli/src/acp-serve.ts";

const source = () => new Readable({ read() {} });

it("never pauses its source, and loses nothing while nobody reads", async () => {
  const input = source();
  const pause = vi.spyOn(input, "pause");
  const reader = flowingInput(input).getReader();
  for (let i = 0; i < 50; i++) {
    input.push(`${i}\n`);
    await new Promise((done) => setImmediate(done));
  }
  input.push(null);
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString();
  }
  expect(text).toBe(Array.from({ length: 50 }, (_, i) => `${i}\n`).join(""));
  expect(pause).not.toHaveBeenCalled();
});

it("passes on an error of its source", async () => {
  const input = source();
  const reader = flowingInput(input).getReader();
  input.destroy(new Error("gone"));
  await expect(reader.read()).rejects.toThrow("gone");
});

it("ends when its source closes without an end", async () => {
  const input = source();
  const reader = flowingInput(input).getReader();
  input.destroy();
  expect((await reader.read()).done).toBe(true);
});

it("closes its source when cancelled", async () => {
  const input = source();
  await flowingInput(input).cancel();
  expect(input.destroyed).toBe(true);
});
