// `ogma --acp` as a real process: the official SDK's v2 client drives a whole
// session over stdio against the built CLI.
import { afterEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { cleanupAcp, fixtureHome } from "./acp-fixture.ts";
import { cliBin } from "./helpers/cli.ts";

afterEach(cleanupAcp);

function launch(home: string, cwd: string) {
  const child = spawn(
    process.execPath,
    [
      cliBin(),
      "--acp",
      "--home",
      home,
      "--cwd",
      cwd,
      "--provider",
      "fixture",
      "--model",
      "m",
    ],
    { cwd, stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const updates: Array<{ sessionId: string; update: any }> = [];
  const app = acp
    .client({ name: "ogma-cli-test" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params as never);
    })
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => ({
      outcome: {
        outcome: "selected" as const,
        optionId: params.options.find((o) => o.kind === "allow_once")!.optionId,
      },
    }));
  const connection = app.connect(
    acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  const exited = new Promise<number | null>((done) => child.once("exit", done));
  const waitFor = async (check: () => boolean, what: string) => {
    const until = Date.now() + 20_000;
    while (!check()) {
      if (Date.now() > until)
        throw Error(`timed out waiting for ${what}; stderr: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const stop = async () => {
    child.stdin.end();
    return exited;
  };
  return {
    child,
    agent: connection.agent,
    updates,
    waitFor,
    stop,
    stderr: () => stderr,
  };
}

it("runs a full v2 session against the built CLI", async () => {
  const { home, cwd } = await fixtureHome();
  const first = launch(home, cwd);
  const init = await first.agent.request(acp.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "cli-test", version: "1" },
    capabilities: {},
  });
  expect(init.protocolVersion).toBe(2);
  const { sessionId } = await first.agent.request(
    acp.methods.agent.session.new,
    { cwd },
  );
  const idleCount = () =>
    first.updates.filter(
      (u) =>
        u.sessionId === sessionId &&
        u.update.sessionUpdate === "state_update" &&
        u.update.state === "idle",
    ).length;
  const { messageId } = await first.agent.request(
    acp.methods.agent.session.prompt,
    {
      sessionId,
      prompt: [{ type: "text", text: "write from the cli" }],
    },
  );
  await first.waitFor(() => idleCount() === 1, "idle");
  expect(await readFile(join(cwd, "out.txt"), "utf8")).toBe("from the cli");
  await first.agent.request(acp.methods.agent.session.close, { sessionId });
  expect(await first.stop()).toBe(0);
  // Stdout carried only protocol messages, or the client would have failed.

  const second = launch(home, cwd);
  await second.agent.request(acp.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "cli-test", version: "1" },
    capabilities: {},
  });
  await second.agent.request(acp.methods.agent.session.resume, {
    sessionId,
    cwd,
    replayFrom: { type: "start" },
  });
  const kinds = second.updates.map((u) => u.update.sessionUpdate);
  expect(kinds).toContain("replay_complete");
  expect(
    second.updates.find((u) => u.update.sessionUpdate === "user_message")
      ?.update.messageId,
  ).toBe(messageId);
  expect(await second.stop()).toBe(0);
}, 60_000);

it("takes over a session at once after its process was killed", async () => {
  const { home, cwd } = await fixtureHome();
  const start = async () => {
    const client = launch(home, cwd);
    await client.agent.request(acp.methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: "cli-test", version: "1" },
      capabilities: {},
    });
    return client;
  };
  const prompt = (client: ReturnType<typeof launch>, text: string) =>
    client.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
  const first = await start();
  const { sessionId } = await first.agent.request(
    acp.methods.agent.session.new,
    { cwd },
  );
  await prompt(first, "[slow] never finishes");

  const second = await start();
  await second.agent.request(acp.methods.agent.session.resume, {
    sessionId,
    cwd,
  });
  // The first process still runs it.
  await expect(prompt(second, "intrude")).rejects.toThrow(/elsewhere/);

  const exited = new Promise((done) => first.child.once("exit", done));
  first.child.kill("SIGKILL");
  await exited;
  const killed = Date.now();
  await prompt(second, "carry on");
  // The lease itself lasts 30 seconds.
  expect(Date.now() - killed).toBeLessThan(5_000);
  await second.waitFor(
    () =>
      second.updates.some(
        ({ update }) =>
          update.sessionUpdate === "agent_message" &&
          update.content[0].text === "echo: carry on",
      ),
    "the reply",
  );
  expect(await second.stop()).toBe(0);
}, 60_000);
