// An offline model for ACP conformance runs (scripts/acp-tck.mjs). It never
// calls a network. Markers in the user's prompt choose what it does:
//   [terminal]  start `sleep 600` in a terminal, which outlives the turn
//   [subagent]  delegate a task to a subagent
//   [subagent-slow]  delegate a slow task to a subagent
//   [slow]      wait up to two minutes (or until cancelled) before replying
//   write TEXT  write TEXT to out.txt
// Anything else is echoed back.
const wait = (ms, signal) =>
  new Promise((done, fail) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        fail(signal.reason);
      },
      { once: true },
    );
  });

export default {
  id: "acp-tck-fixture",
  apiVersion: 1,
  setup(host) {
    host.registerProvider("fixture", async () => ({
      id: "fixture",
      model: "m",
      contextWindow: 32000,
      supportsImages: true,
      async *stream({ messages, signal }) {
        signal.throwIfAborted();
        const last = messages.at(-1);
        const usage = { input: 0, output: 0, cost: 0 };
        const call = (name, args) => ({
          type: "done",
          message: {
            role: "assistant",
            text: "",
            timestamp: Date.now(),
            toolCalls: [
              { id: `call-${messages.length}`, name, arguments: args },
            ],
          },
          usage,
        });
        if (last.role === "user") {
          const text = last.text;
          if (text.includes("[terminal]"))
            return yield call("terminal_start", { command: "sleep 600" });
          if (text.includes("[subagent-slow]"))
            return yield call("subagent", { task: "[slow] child task" });
          if (text.includes("[subagent]"))
            return yield call("subagent", { task: "child task" });
          if (text.includes("[slow]")) await wait(120_000, signal);
          if (text.startsWith("write "))
            return yield call("write_file", {
              path: "out.txt",
              content: text.slice(6),
            });
        }
        const reply =
          last.role === "tool"
            ? `tool said: ${last.text.split("\n")[0]}`
            : `echo: ${last.text}`;
        yield { type: "text", text: reply };
        yield {
          type: "done",
          message: { role: "assistant", text: reply, timestamp: Date.now() },
          usage,
        };
      },
    }));
  },
};
