import { afterEach, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../packages/runtime/src/index.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function setup(hooks: unknown) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-hooks-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "work");
  await mkdir(home);
  await mkdir(cwd);
  await writeFile(join(home, "config.json"), JSON.stringify({ hooks }));
  return { root, home, cwd };
}

it("lets a tool.before hook block a tool, reports other failures and passes tool.after feedback", async () => {
  const { root, home, cwd } = await setup([]);
  // Reads the event from stdin; blocks writes to secret.txt with exit code 2.
  await writeFile(
    join(root, "guard.mjs"),
    `let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  const event = JSON.parse(input);
  if (event.arguments.path === "secret.txt") {
    process.stderr.write("secret.txt is protected");
    process.exit(2);
  }
});`,
  );
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      hooks: [
        {
          event: "tool.before",
          matcher: "write_file|edit_file",
          command: `"${process.execPath}" "${join(root, "guard.mjs")}"`,
        },
        { event: "tool.before", matcher: "list_files", command: "exit 1" },
        {
          event: "tool.after",
          matcher: "read_file",
          command:
            'cat >/dev/null; echo "remember the style guide" >&2; exit 2',
        },
      ],
    }),
  );
  const runtime = await Runtime.open({
    home,
    cwd,
    demo: true,
    permissionMode: "full",
    approve: async () => true,
  });
  cleanup.unshift(() => runtime.close());
  const agent = await runtime.agent(await runtime.session());
  const call = (name: string, args: Record<string, unknown>) =>
    agent.invoke(name, args, AbortSignal.timeout(15000));

  const blocked = await call("write_file", {
    path: "secret.txt",
    content: "x",
  });
  expect(blocked.isError).toBe(true);
  expect(blocked.text).toContain("secret.txt is protected");
  await expect(stat(join(cwd, "secret.txt"))).rejects.toThrow();

  const allowed = await call("write_file", {
    path: "notes.txt",
    content: "ok",
  });
  expect(allowed.isError).toBeFalsy();
  expect(await readFile(join(cwd, "notes.txt"), "utf8")).toBe("ok");

  const warned = await call("list_files", {});
  expect(warned.text).toContain("tool.before hook exit 1 exited with 1");

  const read = await call("read_file", { path: "notes.txt" });
  expect(read.text).toContain("1: ok");
  expect(read.text).toContain(
    'Feedback from a tool.after hook (cat >/dev/null; echo "remember the style guide" >&2; exit 2): remember the style guide',
  );
});

it("runs run.end hooks with the run's status, and rejects an invalid hook at startup", async () => {
  const { root, home, cwd } = await setup([]);
  const out = join(root, "run-end.json");
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      hooks: [{ event: "run.end", command: `cat > "${out}"` }],
    }),
  );
  const runtime = await Runtime.open({
    home,
    cwd,
    demo: true,
    approve: async () => false,
  });
  cleanup.unshift(() => runtime.close());
  const session = await runtime.session();
  await (await runtime.agent(session)).prompt("hello");
  await vi.waitFor(async () =>
    expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
      event: "run.end",
      sessionId: session.id,
      status: "completed",
    }),
  );

  const bad = await setup([
    { event: "tool.before", matcher: "(", command: "x" },
  ]);
  await expect(
    Runtime.open({
      home: bad.home,
      cwd: bad.cwd,
      demo: true,
      approve: async () => false,
    }),
  ).rejects.toThrow("matcher");
});
