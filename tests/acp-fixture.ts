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
//   "[system]"    reply with the system prompt
// Anything else is echoed.
export const fixtureModel = `export default {id:"acp-fixture",apiVersion:1,setup(host){
  host.registerProvider("fixture",async()=>({id:"fixture",model:"m",contextWindow:32000,
    async *stream({system,messages,signal}){
      signal.throwIfAborted();
      const last=messages.at(-1);
      const usage={input:0,output:0,cost:0};
      const call=(name,args)=>({type:"done",message:{role:"assistant",text:"",timestamp:1,toolCalls:[{id:"call-"+messages.length,name,arguments:args}]},usage});
      if(last.role==="user"){
        const t=last.text;
        if(t.includes("[fail]")) throw Error("fixture failure");
        if(t.includes("[ask]")) return yield call("ask_user",{questions:[{id:"color",question:"Pick a color",options:["red","blue"]},{id:"name",question:"Your name?"}]});
        const read=/\\[read (\\S+)\\]/.exec(t); if(read) return yield call("read_file",{path:read[1]});
        const tool=/\\[call (\\S+)\\]/.exec(t); if(tool) return yield call(tool[1],{text:"hi"});
        if(t.includes("[system]")){const text="system: "+system;yield {type:"text",text};return yield {type:"done",message:{role:"assistant",text,timestamp:1},usage};}
        if(t.includes("[terminal]")) return yield call("terminal_start",{command:"sleep 600"});
        if(t.includes("[subagent]")) return yield call("subagent",{task:"[slow] child task"});
        if(t.includes("[slow]")) await new Promise((done,fail)=>{const timer=setTimeout(done,60000);signal.addEventListener("abort",()=>{clearTimeout(timer);fail(signal.reason)},{once:true})});
        if(t.startsWith("write ")) return yield call("write_file",{path:"out.txt",content:t.slice(6)});
      }
      const text=last.role==="tool"?"tool said: "+last.text.split("\\n")[0]:"echo: "+last.text;
      yield {type:"text",text};
      yield {type:"done",message:{role:"assistant",text,timestamp:1},usage};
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
  options: { trusted?: boolean } = {},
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
      provider: "fixture",
      model: "m",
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
