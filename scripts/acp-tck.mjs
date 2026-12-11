// Runs the ACP Test Compatibility Kit against the built `ogma --acp`, with
// the offline fixture model in scripts/acp-tck-fixture. Needs uv (uvx).
//   node scripts/acp-tck.mjs --protocol-version 2 --report-json report.json
// Other arguments go to acp-tck unchanged.
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TCK_REF = "v0.5.0";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = join(root, "scripts", "acp-tck-fixture");

const scratch = await realpath(await mkdtemp(join(tmpdir(), "ogma-acp-tck-")));
const home = join(scratch, "home");
const work = join(scratch, "work");
await mkdir(home);
await mkdir(work);
for (const file of ["fixture.mjs", "config.json"])
  await copyFile(join(fixture, file), join(home, file));

const args = [
  "--from",
  `git+https://github.com/agentclientprotocol/acp-tck@${TCK_REF}`,
  "acp-tck",
  "--agent-cwd",
  work,
  "--cancel-prompt",
  "[terminal] start a long-running command",
  "--subagent-prompt",
  "[subagent] delegate a task",
  "--subagent-cancel-prompt",
  "[subagent-slow] delegate a slow task",
  ...process.argv.slice(2),
  "--",
  process.execPath,
  join(root, "dist", "ogma.mjs"),
  "--acp",
  "--home",
  home,
  "--provider",
  "fixture",
  "--model",
  "m",
];
const code = await new Promise((done) => {
  const child = spawn("uvx", args, { stdio: "inherit" });
  child.once("exit", (status) => done(status ?? 1));
  child.once("error", (error) => {
    console.error(error.message);
    done(1);
  });
});
await rm(scratch, { recursive: true, force: true });
process.exitCode = code;
