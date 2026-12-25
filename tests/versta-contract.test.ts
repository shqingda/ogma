// What Versta reads from Ogma, as Ogma really sends it. The file is copied to
// Versta (ogma/testdata/contract.json), whose tests parse it: a change here
// needs the same file there. `vitest run -u` writes it again.
import { afterEach, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { cleanupAcp, connectV2 } from "./acp-fixture.ts";

afterEach(cleanupAcp);

it("sends Versta what its tests expect", async () => {
  const contract: Record<string, unknown> = {};
  const start = async (provider?: string) => {
    const c = await connectV2(provider ? { provider, model: "x" } : {});
    const { sessionId } = await c.agent.request(acp.methods.agent.session.new, {
      cwd: c.cwd,
    });
    /** The same on every run: no ids, folders or token counts. */
    const plain = (value: unknown) => {
      let n = 0;
      const text = JSON.stringify(value)
        .replaceAll(sessionId, "session")
        .replaceAll(c.cwd, "/work")
        .replace(
          /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(_[\w-]+)?/g,
          "other",
        );
      return JSON.parse(text, (key, v) =>
        /^(used|system|tools|messages|images)$/.test(key) &&
        typeof v === "number"
          ? ++n
          : v,
      ) as unknown;
    };
    return { c, sessionId, plain };
  };

  const { c, sessionId, plain } = await start();
  const ask = async (name: string, prompt: string) => {
    c.permissions.length = 0;
    const reply = c.turn(sessionId, prompt);
    const asked = await c.until(() => c.permissions.at(-1), "permission");
    const { toolCall } = (asked.params.subject ?? {}) as {
      toolCall?: { toolCallId: string };
    };
    const call =
      toolCall?.toolCallId ??
      (asked.params.subject as { toolCallId?: string }).toolCallId;
    contract[name] = plain({
      call: c
        .of(sessionId, "tool_call_update")
        .find((u) => u.toolCallId === call && u.rawInput),
      request: asked.params,
    });
    asked.answer({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    await reply;
  };
  await ask("permissionCommand", "[run! echo hi]");
  await ask("permissionWrite", "write hi");
  const { usage } = await c.agent.request<{ usage: Record<string, number> }>(
    "_ogma/context/usage",
    { sessionId },
  );
  // Only what Versta reads: the rest may change freely.
  contract.contextUsage = plain({
    usage: Object.fromEntries(
      [
        "contextWindow",
        "used",
        "system",
        "tools",
        "messages",
        "images",
        "compactAt",
      ].map((key) => [key, usage[key]]),
    ),
  });
  contract.compact = plain(
    await c.agent.request("_ogma/session/compact", { sessionId }),
  );

  const flaky = await start("flaky");
  await flaky.c.turn(flaky.sessionId, "hi");
  await flaky.c.until(() => flaky.c.extensions.length > 0, "retry");
  contract.retry = flaky.plain(flaky.c.extensions[0]);

  await expect(JSON.stringify(contract, null, 2) + "\n").toMatchFileSnapshot(
    "contract/versta.json",
  );
}, 40_000);
