#!/usr/bin/env node
import { parseArgs } from "node:util";
import { errorMessage } from "../../core/src/util.ts";
const cliArgs = process.argv.slice(2);
if (cliArgs[0] === "update") {
  try {
    const { values } = parseArgs({
      args: cliArgs.slice(1),
      options: {
        check: { type: "boolean" },
        "previous-path": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(
        "Usage: hikaro update [--check | --previous-path]\n  --check          Show installed and available versions without installing\n  --previous-path  Print the previous release's executable path for use with --home",
      );
    } else {
      if (values.check && values["previous-path"])
        throw Error("Choose either --check or --previous-path");
      const { checkUpdate, previousReleasePath, selfUpdate } =
        await import("./self-update.ts");
      if (values.check) console.log(await checkUpdate());
      else if (values["previous-path"])
        console.log(await previousReleasePath());
      else await selfUpdate();
    }
    process.exit(0);
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }
}
const cliOptions = {
  host: { type: "boolean" },
  attach: { type: "boolean" },
  "client-id": { type: "string" },
  help: { type: "boolean", short: "h" },
  demo: { type: "boolean" },
  rpc: { type: "boolean" },
  models: { type: "boolean" },
  export: { type: "boolean" },
  trust: { type: "boolean" },
  provider: { type: "string" },
  model: { type: "string" },
  "base-url": { type: "string" },
  "endpoint-key-env": { type: "string" },
  "endpoint-capabilities": { type: "string" },
  cwd: { type: "string" },
  home: { type: "string" },
  session: { type: "string" },
  continue: { type: "boolean", short: "c" },
  new: { type: "boolean" },
  prompt: { type: "string", short: "p" },
  "prompt-file": { type: "string" },
} as const;
async function withInterrupt(run: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    controller.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await run(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    console.error("hikaro: Interrupted");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
async function main() {
  if (cliArgs[0] === "sessions") {
    const { listSavedSessions } = await import("./saved-sessions.ts");
    return listSavedSessions(cliArgs.slice(1));
  }
  const { values } = parseArgs({ args: cliArgs, options: cliOptions });
  if (values.help) {
    console.log(
      `hikaro — independent coding agent\n\nUsage: hikaro [--demo] [--provider anthropic --model MODEL]\n       hikaro sessions [QUERY] [--cwd PATH] [--offset N] [--all] [--json]\n       hikaro update [--check | --previous-path] | --version (-v)   (hk is the same command)\n  --trust             Allow file edits inside this workspace\n  --prompt, -p TEXT   Run once and print the response\n  --prompt-file FILE  Read a UTF-8 workspace prompt (use - for stdin)\n  --host              Run a persistent shared task host\n  --attach            Attach this TUI to the shared host\n  --client-id ID      Stable attached TUI identity (default: main)\n  --rpc               JSONL protocol over stdin/stdout\n  --models            List provider/model identifiers\n  --export            Export the last opened session or --session ID and print its Markdown path\n  --session ID        Resume a saved session\n  --continue, -c      Resume last opened session (default in TUI)\n  --new               Start a new interactive session\n  --base-url URL      OpenAI-compatible endpoint\n  --endpoint-key-env NAME  Save this environment key for the exact --base-url\n  --endpoint-capabilities JSON  Declare contextWindow, maxOutputTokens, images, reasoning\n  --cwd PATH          Workspace (defaults to current directory)\n  --home PATH         Data directory (defaults to ~/.hikaro)\n\nAPI keys use provider environment variables. Interactive /permissions controls workspace approval mode.\nUse --demo to try the UI without credentials.`,
    );
    return;
  }
  const promptFile = values["prompt-file"];
  const oneShot = values.prompt !== undefined || promptFile !== undefined;
  if (values.prompt !== undefined && promptFile !== undefined)
    throw Error("Choose either --prompt or --prompt-file");
  const modes = [
    values.host,
    values.attach,
    values.rpc,
    values.models,
    oneShot,
  ];
  if (modes.filter(Boolean).length > 1)
    throw Error(
      "Choose one mode: --host, --attach, --rpc, --models, or a one-shot prompt",
    );
  if (values.session !== undefined && !values.session.trim())
    throw Error("--session requires a non-empty session ID");
  if (
    [values.session !== undefined, values.continue, values.new].filter(Boolean)
      .length > 1
  )
    throw Error("Choose one of --session, --continue, or --new");
  if (values.export) {
    const incompatible = Object.keys(values).find(
      (name) =>
        !["export", "cwd", "home", "session", "continue"].includes(name),
    );
    if (incompatible)
      throw Error(`--export cannot be combined with --${incompatible}`);
    const { exportSavedSession } = await import("./saved-sessions.ts");
    return withInterrupt(async (signal) => {
      console.log(
        await exportSavedSession({
          cwd: values.cwd ?? process.cwd(),
          home: values.home ?? process.env.HIKARO_HOME,
          sessionId: values.session,
          signal,
        }),
      );
    });
  }
  const endpointOptions =
    values["base-url"] !== undefined ||
    values["endpoint-key-env"] !== undefined ||
    values["endpoint-capabilities"] !== undefined;
  if (values.demo && endpointOptions)
    throw Error("--demo uses the offline model; omit custom endpoint options");
  if (values.models) {
    const { listModels } =
      await import("../../../packages/provider-pi/src/index.ts");
    for (const m of await listModels())
      console.log(`${m.provider}/${m.id}\t${m.context}`);
    return;
  }
  const hostSettings =
    values.demo ||
    values.provider !== undefined ||
    values.model !== undefined ||
    endpointOptions ||
    values.trust;
  if (values.attach && hostSettings)
    throw Error(
      "Configure --demo, provider, model, endpoint and trust on --host; clients attach to its existing configuration",
    );
  if (
    !oneShot &&
    !values.rpc &&
    !values.host &&
    (!process.stdin.isTTY || !process.stdout.isTTY)
  ) {
    if (values.attach) throw Error("--attach requires a terminal");
    throw Error(
      "Interactive mode requires a terminal. Use --prompt TEXT, --prompt-file FILE or --rpc.",
    );
  }
  let endpointCapabilities:
    | import("../../../packages/core/src/types.ts").EndpointCapabilities
    | undefined;
  if (values["endpoint-capabilities"] !== undefined) {
    if (!values["base-url"])
      throw Error("--endpoint-capabilities requires an explicit --base-url");
    const { endpointCapabilitiesSchema } =
      await import("../../../packages/provider-pi/src/settings.ts");
    endpointCapabilities = endpointCapabilitiesSchema.parse(
      JSON.parse(values["endpoint-capabilities"]),
    );
  }
  const options = {
    cwd: values.cwd ?? process.cwd(),
    home: values.home ?? process.env.HIKARO_HOME,
    trusted: values.trust,
    demo: values.demo,
    provider: values.provider,
    model: values.model,
    baseUrl: values["base-url"],
    endpointCapabilities,
  };
  let prompt = values.prompt;
  if (promptFile !== undefined) {
    const { readPromptFile } = await import("./prompt-file.ts");
    prompt = await readPromptFile(promptFile, options.cwd);
  } else if (prompt !== undefined && !prompt.trim()) {
    throw Error("Prompt is empty");
  }
  if (values["endpoint-key-env"] !== undefined) {
    if (!options.baseUrl)
      throw Error("--endpoint-key-env requires an explicit --base-url");
    const apiKey = process.env[values["endpoint-key-env"]];
    if (!apiKey?.trim())
      throw Error("Endpoint API key environment variable is empty or unset");
    const { KeychainCredentials } =
      await import("../../../packages/provider-pi/src/credentials.ts");
    const { saveEndpointApiKey } =
      await import("../../../packages/provider-pi/src/endpoint.ts");
    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    await saveEndpointApiKey(
      new KeychainCredentials(options.home ?? join(homedir(), ".hikaro")),
      options.baseUrl,
      apiKey,
    );
  }
  if (values.host) {
    const { serveSharedHost } = await import("./shared-host.ts");
    const host = await serveSharedHost(options);
    console.error(`Hikaro shared host ready: ${host.endpoint.cwd}`);
    return;
  }
  if (values.attach) {
    const { attachTui } = await import("./attached-tui.ts");
    await attachTui({
      ...options,
      session: values.session,
      newSession: values.new,
      clientId: values["client-id"],
    });
    return;
  }
  if (values.rpc) {
    await (await import("./rpc.ts")).serveRpc(options);
    return;
  }
  const { Runtime } = await import("../../../packages/runtime/src/index.ts");
  if (prompt !== undefined) {
    const runtime = await Runtime.open({
      ...options,
      approve: async () => false,
    });
    return withInterrupt(async (signal) => {
      const { selectInitialSession } = await import("./startup.ts");
      const session = await selectInitialSession(runtime, {
        ...values,
        baseUrl: options.baseUrl,
        endpointCapabilities,
      });
      const agent = await runtime.agent(session);
      agent.subscribe((e) => {
        if (e.type === "text.delta") process.stdout.write(String(e.data.text));
        if (e.type === "tool.end" && (e.data.result as any)?.isError)
          process.stderr.write(`${(e.data.result as any).text}\n`);
      });
      const prepared = await runtime.preparePrompt(session, prompt, signal);
      await runtime.store.rememberSession(session.id);
      signal.throwIfAborted();
      signal.addEventListener("abort", () => agent.cancel(true), {
        once: true,
      });
      await agent.prompt(
        prepared.text,
        prepared.images,
        undefined,
        prepared.files,
      );
      process.stdout.write("\n");
    }).finally(() => runtime.close());
  }
  const { nativeTui } = await import("./native-tui.ts");
  await nativeTui(options, values, endpointCapabilities);
}
main().catch((error) => {
  console.error(`hikaro: ${errorMessage(error)}`);
  process.exitCode = 1;
});
