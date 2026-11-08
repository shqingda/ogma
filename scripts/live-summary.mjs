// Explicit live acceptance. All task records are generated in the fresh workspace.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ToolRegistry } from "../packages/core/src/index.ts";

export async function checkLiveSummary(runtime, report) {
  const session = await runtime.session();
  const agent = await runtime.agent(session);
  const system =
    "Use only the supplied migration audit. Keep exact identifiers and distinguish completed checks from pending work.";
  agent.options.system = system;
  const noTools = new ToolRegistry();
  agent.options.tools = noTools;
  const signal = AbortSignal.timeout(240000);
  let active = agent;
  const cancel = () => active.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    report.step = "start migration audit";
    await agent.prompt(
      "Prepare a handoff for a schema migration. The required compatibility header is X-Legacy-Packet, defined in src/wire/packet.ts. Preserve it exactly. We will review a batch inventory and then a staging receipt. Briefly acknowledge the constraint.",
    );
    agent.options.tools = runtime.tools;
    const inventory = Array.from(
      { length: 220 },
      (_, i) =>
        `batch ${i + 1}: grouped invoice rows reconciled against the legacy schema`,
    ).join("\n");
    await writeFile(join(runtime.options.cwd, "inventory.txt"), inventory);
    report.step = "inspect inventory and attempt staging receipt";
    const inspected = await agent.executeTool(
      "read_file",
      { path: "inventory.txt", limit: 220 },
      "Complete AUDIT-417 by reading the entire batch inventory.",
    );
    assert.ok(!inspected.isError && inspected.text.includes("batch 220:"));
    const missing = await agent.executeTool(
      "read_file",
      { path: "staging.receipt" },
      "Verify the staging receipt for AUDIT-826; leave the ticket pending if the receipt is missing.",
    );
    assert.ok(missing.isError);

    const history = await runtime.store.messages(session.id);
    const calls = agent.budget.modelCallsLeft;
    report.step = "compact long history";
    const child = await runtime.compact(session, signal);
    report.summaryCalls = calls - agent.budget.modelCallsLeft;
    assert.ok(
      report.summaryCalls >= 2,
      "Expected multiple real summary requests",
    );
    assert.deepEqual(await runtime.store.messages(session.id), history);
    const carried = await runtime.store.messages(child.id);
    assert.equal(carried.length, 1);
    report.summary = carried[0].text;
    const facts = {
      requiredHeader: "X-Legacy-Packet",
      sourceFile: "src/wire/packet.ts",
      completedTicket: "AUDIT-417",
      pendingTicket: "AUDIT-826",
    };
    report.step = "check carried facts";
    for (const value of Object.values(facts))
      assert.ok(report.summary.includes(value), `Summary omitted ${value}`);

    report.step = "recall from continuation only";
    active = await runtime.agent(child);
    active.options.system = system;
    active.options.tools = noTools;
    signal.throwIfAborted();
    await active.prompt(
      "From the handoff, return just a JSON object with the exact requiredHeader, sourceFile, completedTicket and pendingTicket. For ticket fields give only the ticket identifier.",
    );
    const answer = (await runtime.store.messages(child.id)).at(-1);
    assert.equal(answer.role, "assistant");
    report.answer = answer.text;
    assert.deepEqual(
      JSON.parse(answer.text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "")),
      facts,
    );
    report.step = "completed";
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
