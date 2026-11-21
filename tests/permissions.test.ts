import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../packages/runtime/src/index.ts";
import {
  canAutoApprove,
  sessionGrantKey,
  loadPermissionMode,
  savePermissionMode,
} from "../packages/runtime/src/permissions.ts";
import { OgmaView } from "../packages/tui/src/index.ts";
import { working } from "../packages/tui/src/theme.ts";
import { TuiAltScreen, type Terminal } from "../packages/tui/src/kernel.ts";
import type {
  AgentEvent,
  PermissionRequest,
} from "../packages/core/src/types.ts";

const runtimes: Runtime[] = [];
const folders: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const path of folders.splice(0))
    await rm(path, { recursive: true, force: true });
});
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "ogma-permissions-"));
  folders.push(home);
  const cwd = join(home, "workspace");
  await mkdir(cwd);
  return { home, cwd };
}
function request(
  tool: string,
  args: Record<string, unknown>,
): PermissionRequest {
  return {
    id: "test",
    sessionId: "test",
    tool,
    arguments: args,
    reason: "tool access",
  };
}

describe("permissions", () => {
  it("applies workspace and full access to an already-created agent", async () => {
    const { home, cwd } = await fixture();
    const approve = vi.fn(async () => false);
    const runtime = await Runtime.open({
      home,
      cwd,
      demo: true,
      permissionMode: "ask",
      approve,
    });
    runtimes.push(runtime);
    const agent = await runtime.agent(await runtime.session());
    const signal = new AbortController().signal;
    expect(
      (
        await agent.invoke(
          "write_file",
          { path: "inside.txt", content: "inside" },
          signal,
        )
      ).isError,
    ).not.toBe(true);
    expect(approve).not.toHaveBeenCalled();
    expect(
      (
        await agent.invoke(
          "write_file",
          { path: "../outside.txt", content: "outside" },
          signal,
        )
      ).isError,
    ).toBe(true);
    expect(approve).toHaveBeenCalledTimes(1);
    await runtime.setPermissionMode("full");
    expect(
      (
        await agent.invoke(
          "write_file",
          { path: "../outside.txt", content: "outside" },
          signal,
        )
      ).isError,
    ).not.toBe(true);
    expect(await readFile(join(home, "outside.txt"), "utf8")).toBe("outside");
    expect(approve).toHaveBeenCalledTimes(1);
    const work = agent.prompt("busy");
    await expect(runtime.setPermissionMode("ask")).rejects.toThrow(
      "Finish or cancel",
    );
    await work;
    await runtime.setPermissionMode("ask");
    expect(
      (await agent.invoke("read_file", { path: "../outside.txt" }, signal))
        .isError,
    ).toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
  });

  it("auto approves known workspace actions and asks about sensitive or unknown actions", async () => {
    const { home, cwd } = await fixture();
    const approve = vi.fn(async () => false);
    const runtime = await Runtime.open({
      home,
      cwd,
      demo: true,
      permissionMode: "auto",
      approve,
    });
    runtimes.push(runtime);
    const agent = await runtime.agent(await runtime.session());
    const signal = new AbortController().signal;
    await writeFile(join(cwd, "README.md"), "# Workspace readme");
    const readme = await agent.invoke(
      "read_file",
      { path: "README.md" },
      signal,
    );
    expect(readme.isError).not.toBe(true);
    expect(readme.text).toContain("# Workspace readme");
    expect(approve).not.toHaveBeenCalled();
    expect(
      (
        await agent.invoke(
          "write_file",
          { path: "source.ts", content: "export {};" },
          signal,
        )
      ).isError,
    ).not.toBe(true);
    expect(approve).not.toHaveBeenCalled();
    expect(
      (
        await agent.invoke(
          "write_file",
          { path: ".env", content: "private" },
          signal,
        )
      ).isError,
    ).toBe(true);
    expect(approve).toHaveBeenCalledTimes(1);
    await writeFile(join(cwd, ".env"), "private");
    expect(
      (await agent.invoke("read_file", { path: ".env" }, signal)).isError,
    ).toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(
      (await agent.invoke("read_file", { path: "source.ts" }, signal)).isError,
    ).not.toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
    await writeFile(join(home, "outside.txt"), "outside");
    await symlink(join(home, "outside.txt"), join(cwd, "link.txt"));
    expect(
      await canAutoApprove(request("read_file", { path: "link.txt" }), cwd),
    ).toBe(false);
    expect(
      await canAutoApprove(request("shell", { command: "pwd" }), cwd),
    ).toBe(true);
    for (const command of [
      "rm -rf .",
      "pwd; rm -rf .",
      "rg --pre node pattern",
      "cat .env",
    ])
      expect(await canAutoApprove(request("shell", { command }), cwd)).toBe(
        false,
      );
    expect(
      await canAutoApprove(
        request("shell", { command: "pwd", unrestricted: true }),
        cwd,
      ),
    ).toBe(false);
    expect(await canAutoApprove(request("mcp_custom_read", {}), cwd)).toBe(
      false,
    );
  });

  it("persists the selected mode per workspace without accepting invalid settings", async () => {
    const { home, cwd } = await fixture();
    const other = join(home, "other");
    await mkdir(other);
    expect(await loadPermissionMode(home, cwd)).toBe("ask");
    await savePermissionMode(home, cwd, "full");
    expect(await loadPermissionMode(home, cwd)).toBe("full");
    expect(await loadPermissionMode(home, other)).toBe("ask");
    await savePermissionMode(home, other, "auto");
    expect(await loadPermissionMode(home, cwd)).toBe("full");
    expect(await loadPermissionMode(home, other)).toBe("auto");
    await writeFile(join(home, "permissions.json"), '{"bad":"read-only"}');
    await expect(loadPermissionMode(home, cwd)).rejects.toThrow();
  });
});

it("status bar reflects execution and the composer animates only while work is running", async () => {
  vi.useFakeTimers();
  const previousColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  const terminal: Terminal = {
    rows: 24,
    columns: 80,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  const tui = new TuiAltScreen(terminal);
  const render = vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  const view = new OgmaView(tui, {
    cwd: "/tmp",
    model: "test",
    onPrompt: async () => {},
    onCommand: async () => {},
    onExit: () => {},
  });
  const event = (type: string, data: Record<string, unknown> = {}) =>
    view.event({
      type,
      data,
      sessionId: "test",
      seq: 1,
      timestamp: 1,
    } as AgentEvent);
  const status = () => view.footer.render(80).join("\n");
  try {
    expect(vi.getTimerCount()).toBe(0);
    event("run.start");
    const first = status();
    expect(first).toContain("Working");
    expect(view.editor.render(80)[0]).toContain("Working");
    expect(view.editor.render(80)[0]).toContain(working("·").split("·")[0]);
    render.mockClear();
    vi.advanceTimersByTime(800);
    expect(status()).toBe(first);
    expect(render).toHaveBeenCalled();
    // The spinner, and the once-a-second elapsed time.
    expect(vi.getTimerCount()).toBe(2);
    event("context.compacting");
    expect(status()).toContain("Compacting");
    event("context.checkpoint");
    expect(status()).toContain("Working");
    event("thinking.delta", { text: "hidden reasoning" });
    expect(status()).toContain("Thinking");
    event("tool.start", { name: "shell" });
    expect(status()).toContain("Running shell");
    const abort = new AbortController();
    const approval = view.approve(request("shell", {}), abort.signal);
    expect(status()).toContain("Waiting for approval");
    expect(vi.getTimerCount()).toBe(0);
    abort.abort();
    expect(await approval).toBe(false);
    expect(status()).toContain("Running shell");
    event("run.end", { status: "cancelled" });
    expect(status()).toContain("Stopped");
    expect(status()).not.toContain("Running");
    expect(vi.getTimerCount()).toBe(0);
    render.mockClear();
    vi.advanceTimersByTime(800);
    expect(render).not.toHaveBeenCalled();
    event("run.start", { operation: "compact" });
    expect(status()).toContain("Compacting");
    view.dispose();
    expect(vi.getTimerCount()).toBe(0);
    render.mockClear();
    vi.advanceTimersByTime(800);
    expect(render).not.toHaveBeenCalled();
  } finally {
    if (previousColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousColor;
    view.dispose();
  }
});

describe("session grants", () => {
  it("remembers one exact operation for the session and asks again after revoke", async () => {
    const { home, cwd } = await fixture();
    await writeFile(join(home, "outside.txt"), "outside");
    await writeFile(join(home, "other.txt"), "other");
    const seen: PermissionRequest[] = [];
    const approve = vi.fn(async (request: PermissionRequest) => {
      seen.push(request);
      return "session" as const;
    });
    const runtime = await Runtime.open({
      home,
      cwd,
      demo: true,
      permissionMode: "ask",
      approve,
    });
    runtimes.push(runtime);
    const session = await runtime.session();
    const agent = await runtime.agent(session);
    const signal = new AbortController().signal;
    const read = (path: string) =>
      agent.invoke("read_file", { path: join(home, path) }, signal);
    expect((await read("outside.txt")).isError).not.toBe(true);
    expect(seen[0]!.grantable).toBe(true);
    expect((await read("outside.txt")).isError).not.toBe(true);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(runtime.sessionGrants(session.id)).toHaveLength(1);
    expect(runtime.sessionGrants(session.id)[0]!.label).toContain(
      "outside.txt",
    );
    // A different file is a different operation.
    expect((await read("other.txt")).isError).not.toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
    const key = runtime.sessionGrants(session.id)[0]!.key;
    expect(runtime.revokeSessionGrants(session.id, key)).toBe(true);
    await read("outside.txt");
    expect(approve).toHaveBeenCalledTimes(3);
    runtime.revokeSessionGrants(session.id);
    expect(runtime.sessionGrants(session.id)).toEqual([]);
  });

  it("never offers a session grant for sensitive, outside writes or unsandboxed commands", async () => {
    const { home, cwd } = await fixture();
    const key = (tool: string, args: Record<string, unknown>) =>
      sessionGrantKey(request(tool, args), cwd);
    expect(await key("read_file", { path: ".env" })).toBeUndefined();
    expect(await key("read_file", { path: ".git/config" })).toBeUndefined();
    expect(
      await key("write_file", { path: join(home, "outside.txt") }),
    ).toBeUndefined();
    expect(
      await key("shell", { command: "npm test", unrestricted: true }),
    ).toBeUndefined();
    expect(await key("shell", { command: "cat .env" })).toBeUndefined();
    expect(await key("shell", { command: "npm test" })).toBe("shell:npm test");
    expect(await key("read_file", { path: join(home, "notes.txt") })).toContain(
      "read_file:read:",
    );
    // Arguments are compared exactly, in any key order.
    expect(await key("mcp_x_y", { b: 1, a: [2] })).toBe(
      await key("mcp_x_y", { a: [2], b: 1 }),
    );
    expect(await key("mcp_x_y", { a: 1 })).not.toBe(
      await key("mcp_x_y", { a: 2 }),
    );
  });
});
