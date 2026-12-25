// Shared setup for the ACP tests: a home with an offline fixture model and an
// `ogma --acp` endpoint (v1 and v2 behind the protocol router) on in-memory
// streams.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { serveAcpRouter } from "../packages/cli/src/acp-serve.ts";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";

// Prompt markers choose what the model does:
//   "write TEXT"  write TEXT to out.txt
//   "[terminal]"  start `sleep 600` in a terminal
//   "[subagent]"  delegate "[slow] child task" to a subagent
//   "[slow]"      wait until cancelled (or 60 s) before replying
//   "[fail]"      the model call fails
//   "[ask]"       ask_user with a choice question and a free one
//   "[read PATH]" read_file PATH
//   "[call TOOL]" call TOOL with {"text":"hi"}
//   "[run CMD]"   run CMD in the shell tool ("[run! CMD]" unrestricted);
//                 "[pty CMD]" starts it with terminal_start
//   "[child CMD]" delegate "[run CMD]" to a subagent
//   "[batch A|B]" two shell calls, A then B, in one reply
//   "[system]"    reply with the system prompt
//   "[delegate]"  delegate "child task" to a subagent
// Title requests get "Fixture title", suggestion requests "run the tests",
// context summaries "Fixture summary of" and the prompts they cover, side
// questions "side: " and the request ("[hang]" stops after "side: "). The "light" provider answers
// "light: " and the last message ("Light title" for titles, NONE for
// suggestions). The "spent" provider always fails as
// an exhausted quota (HTTP 402), for fallback tests.
// Anything else is echoed.
export const fixtureModel = `
// The user prompts a summary request covers, shortened.
const prompts=(text)=>[...text.matchAll(/"role":"user","text":"([^"]*)"/g)].map((m)=>m[1].slice(0,20)).join(", ");
export default {id:"acp-fixture",apiVersion:1,setup(host){
  host.registerProvider("fixture",async()=>({id:"fixture",model:"m",contextWindow:32000,
    async *stream({system,messages,signal}){
      signal.throwIfAborted();
      const say=function*(text){yield {type:"text",text};yield {type:"done",message:{role:"assistant",text,timestamp:1},usage:{input:0,output:0,cost:0}};};
      if(system.startsWith("You name conversations")) return yield* say("Fixture title");
      if(system.startsWith("You suggest")) return yield* say("run the tests");
      if(system.startsWith("Create a faithful continuation summary")) return yield* say("Fixture summary of "+prompts(messages.at(-1).text));
      if(system.startsWith("You answer a side question")){
        const asked=messages.at(-1).text;
        yield {type:"text",text:"side: "};
        if(asked.includes("[hang]")) await new Promise((done,fail)=>signal.addEventListener("abort",()=>fail(signal.reason),{once:true}));
        yield {type:"text",text:asked};
        return yield {type:"done",message:{role:"assistant",text:"side: "+asked,timestamp:1},usage:{input:3,output:2,cost:0.5}};
      }
      const last=messages.at(-1);
      const usage={input:0,output:0,cost:0};
      const call=(name,args)=>({type:"done",message:{role:"assistant",text:"",timestamp:1,toolCalls:[{id:"call-"+messages.length,name,arguments:args}]},usage});
      if(last.role==="user"){
        const t=last.text;
        if(t.includes("[fail]")) throw Error("fixture failure");
        if(t==="[propose]") return yield call("submit_plan",{title:"Demo",steps:["Check the file"],validation:"Run tests"});
        if(t.includes("[ask]")) return yield call("ask_user",{questions:[{id:"color",question:"Pick a color",options:["red","blue"]},{id:"name",question:"Your name?"}]});
        const read=/\\[read (\\S+)\\]/.exec(t); if(read) return yield call("read_file",{path:read[1]});
        const tool=/\\[call (\\S+)\\]/.exec(t); if(tool) return yield call(tool[1],{text:"hi"});
        const run=/\\[(run!?|pty) ([^\\]]+)\\]/.exec(t); if(run) return yield call(run[1]==="pty"?"terminal_start":"shell",{command:run[2],...(run[1]==="run!"?{unrestricted:true}:{})});
        const child=/\\[child ([^\\]]+)\\]/.exec(t); if(child) return yield call("subagent",{task:"[run "+child[1]+"]"});
        const batch=/\\[batch ([^|\\]]+)\\|([^\\]]+)\\]/.exec(t); if(batch) return yield {type:"done",message:{role:"assistant",text:"",timestamp:1,toolCalls:[1,2].map((i)=>({id:"batch-"+i,name:"shell",arguments:{command:batch[i]}}))},usage};
        if(t.includes("[system]")){const text="system: "+system;yield {type:"text",text};return yield {type:"done",message:{role:"assistant",text,timestamp:1},usage};}
        if(t.includes("[terminal]")) return yield call("terminal_start",{command:"sleep 600"});
        if(t.includes("[subagent]")) return yield call("subagent",{task:"[slow] child task"});
        if(t.includes("[delegate]")) return yield call("subagent",{task:"child task"});
        if(t.includes("[slow]")) await new Promise((done,fail)=>{const timer=setTimeout(done,60000);signal.addEventListener("abort",()=>{clearTimeout(timer);fail(signal.reason)},{once:true})});
        if(t.startsWith("write ")) return yield call("write_file",{path:"out.txt",content:t.slice(6)});
      }
      const text=last.role==="tool"?"tool said: "+last.text.split("\\n")[0]:"echo: "+last.text;
      yield {type:"text",text};
      yield {type:"done",message:{role:"assistant",text,timestamp:1},usage};
    }}));
  host.registerProvider("light",async()=>({id:"light",model:"l",contextWindow:32000,
    async *stream({system,messages}){
      const text=system.startsWith("You name conversations")?"Light title":system.startsWith("You suggest")?"NONE":system.startsWith("Create a faithful continuation summary")?"Light summary of "+prompts(messages.at(-1).text):"light: "+messages.at(-1).text;
      yield {type:"text",text};
      yield {type:"done",message:{role:"assistant",text,timestamp:1},usage:{input:0,output:0,cost:0}};
    }}));
  host.registerProvider("spent",async()=>({id:"spent",model:"x",contextWindow:32000,
    async *stream(){throw Object.assign(Error("402 insufficient credits"),{unavailable:true});}}));
  let asked=0;
  host.registerProvider("flaky",async()=>({id:"flaky",model:"x",contextWindow:32000,
    async *stream(){
      if(!asked++) throw Object.assign(Error("503 <b>busy</b>"),{unavailable:true,retryable:true,retryAfterMs:5});
      yield {type:"text",text:"back"};
      yield {type:"done",message:{role:"assistant",text:"back",timestamp:1},usage:{input:0,output:0,cost:0}};
    }}));
}};`;

const cleanup: Array<() => Promise<unknown>> = [];
export async function cleanupAcp() {
  for (const fn of cleanup.splice(0).reverse()) await fn();
}

/** A fresh home and workspace with the fixture model. */
export async function fixtureHome() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-acp-")));
  const home = join(root, "home");
  const cwd = join(root, "work");
  await mkdir(home);
  await mkdir(cwd);
  await writeFile(join(home, "fixture.mjs"), fixtureModel);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ plugins: [{ path: "fixture.mjs", trusted: true }] }),
  );
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return { root, home, cwd };
}

/** Serves `ogma --acp` for one connection on in-memory streams. */
export function serveInMemory(
  where: { home: string; cwd: string },
  options: { trusted?: boolean; provider?: string; model?: string } = {},
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  const stderr: string[] = [];
  error.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
  const served = serveAcpRouter(
    {
      cwd: where.cwd,
      home: where.home,
      provider: options.provider ?? "fixture",
      model: options.model ?? "m",
      trusted: options.trusted,
    },
    { input, output, error },
  );
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    input.end();
    await served;
  };
  cleanup.push(stop);
  return { input, output, error, stderr, served, stop };
}

/** An official SDK v2 client connected to an in-memory `ogma --acp`. */
export function sdkClient(
  served: { input: PassThrough; output: PassThrough },
  app: acp.ClientApp,
) {
  const stream = acp.ndJsonStream(
    Writable.toWeb(served.input) as WritableStream<Uint8Array>,
    Readable.toWeb(served.output) as ReadableStream<Uint8Array>,
  );
  return app.connect(stream);
}

export type Update = { sessionId: string; update: Record<string, any> };
type Asked<P, R> = {
  params: P;
  answer(response: R): void;
  signal: AbortSignal;
};

/** An official SDK v2 client over `serveInMemory`, recording what it gets. */
export async function connectV2(
  options: {
    where?: { root: string; home: string; cwd: string };
    elicitation?: boolean;
    /** Answers `_ogma/hooks/run`; the client offers hooks when set. */
    hooks?: (params: any) => unknown;
    provider?: string;
    model?: string;
  } = {},
) {
  const place = options.where ?? (await fixtureHome());
  const served = serveInMemory(place, {
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
  });
  const updates: Update[] = [];
  const permissions: Asked<
    acp.RequestPermissionRequest,
    acp.RequestPermissionResponse
  >[] = [];
  const elicitations: Asked<
    acp.CreateElicitationRequest,
    acp.CreateElicitationResponse
  >[] = [];
  /** `_ogma/*` notifications, in order. */
  const extensions: Array<{ method: string; params: unknown }> = [];
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((listener) => listener());
  const pending = <P, R>(list: Asked<P, R>[], cancelled: R) =>
    (({ params, signal }: { params: P; signal: AbortSignal }) =>
      new Promise<R>((answer) => {
        list.push({ params, answer, signal });
        signal.addEventListener("abort", () => answer(cancelled), {
          once: true,
        });
        changed();
      })) as never;
  const app = acp
    .client({ name: "ogma-setup-test" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params as Update);
      changed();
    })
    .onRequest(
      acp.methods.client.session.requestPermission,
      pending(permissions, { outcome: { outcome: "cancelled" } }),
    )
    .onRequest(
      acp.methods.client.elicitation.create,
      pending(elicitations, { action: "cancel" }),
    );
  for (const method of [
    "_ogma/session/side_question_chunk",
    "_ogma/session/fallback",
    "_ogma/session/retry",
    "_ogma/session/steered",
  ])
    app.onNotification(
      method,
      { parse: (params: unknown) => params },
      ({ params }) => {
        extensions.push({ method, params });
        changed();
      },
    );
  if (options.hooks)
    app.onRequest(
      "_ogma/hooks/run",
      { parse: (params: unknown) => params },
      ({ params }) => options.hooks!(params) as never,
    );
  const agent = sdkClient(served, app).agent;
  const init = await agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    info: { name: "ogma-setup-test", version: "1" },
    capabilities: {
      ...(options.elicitation ? { elicitation: { form: {} } } : {}),
      ...(options.hooks
        ? { _meta: { "dev.ogma/extensions": { hooks: true } } }
        : {}),
    },
  });
  const until = <T>(check: () => T | undefined | false, what: string) =>
    new Promise<T>((done, fail) => {
      const timer = setTimeout(() => {
        listeners.delete(test);
        fail(
          Error(
            `timed out waiting for ${what}; stderr: ${served.stderr.join("")}`,
          ),
        );
      }, 15_000);
      const test = () => {
        const value = check();
        if (value === undefined || value === false) return;
        clearTimeout(timer);
        listeners.delete(test);
        done(value);
      };
      listeners.add(test);
      test();
    });
  const of = (sessionId: string, kind: string) =>
    updates
      .filter(
        (u) => u.sessionId === sessionId && u.update.sessionUpdate === kind,
      )
      .map((u) => u.update);
  /** The agent's last whole message once the session is idle again. */
  const turn = async (sessionId: string, text: string) => {
    const from = updates.length;
    await agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    await until(
      () =>
        updates
          .slice(from)
          .some(
            (u) =>
              u.sessionId === sessionId &&
              u.update.sessionUpdate === "state_update" &&
              u.update.state === "idle",
          ),
      `idle after ${text}`,
    );
    return updates
      .slice(from)
      .filter(
        (u) =>
          u.sessionId === sessionId &&
          u.update.sessionUpdate === "agent_message",
      )
      .at(-1)?.update.content[0].text as string | undefined;
  };
  return {
    ...place,
    served,
    agent,
    init,
    updates,
    permissions,
    elicitations,
    extensions,
    until,
    of,
    turn,
  };
}
