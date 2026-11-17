import { spawn as spawnProcess } from "node:child_process";
import { spawn } from "node-pty";
import { expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { SQLiteStore } from "../packages/storage/src/index.ts";

// A real terminal: scrolling to the top reads earlier messages (lazy loading),
// and a hidden idle session releases its transcript, then shows it again.
it.each([false, true])(
  "loads earlier messages at the top and reclaims a hidden session (attached=%s)",
  async (attached) => {
    const home = await realpath(
      await mkdtemp(join(tmpdir(), "ogma-lazy-reclaim-pty-")),
    );
    const cwd = join(home, "workspace");
    await mkdir(cwd);
    const store = await SQLiteStore.open(join(home, "sessions.sqlite"));
    const releases = join(home, "releases.txt");
    const probe = join(home, "observe-release.mjs");
    await writeFile(releases, "");
    await writeFile(
      probe,
      `
import { appendFileSync } from "node:fs";
import { OgmaView } from ${JSON.stringify(pathToFileURL(resolve("packages/tui/src/index.ts")).href)};
const original = OgmaView.prototype.releaseTranscript;
OgmaView.prototype.releaseTranscript = function (...args) {
  const released = Reflect.apply(original, this, args);
  if (released) appendFileSync(${JSON.stringify(releases)}, "released\\n");
  return released;
};
`,
    );
    const args = [
      "--import",
      "tsx",
      resolve("packages/cli/src/index.ts"),
      "--home",
      home,
      "--cwd",
      cwd,
    ];
    let host: ReturnType<typeof spawnProcess> | undefined;
    let hostExit: Promise<unknown> | undefined;
    let terminal: ReturnType<typeof spawn> | undefined;
    let terminalExit: Promise<number> | undefined;
    let output = "";
    const model = { provider: "demo", model: "offline", settings: {} };
    try {
      const long = await store.createSession(cwd, "Long", undefined, model);
      for (let n = 1; n <= 60; n++)
        await store.append(long.id, "message", {
          message: {
            role: n % 2 ? "user" : "assistant",
            text: `LAZY-${n}`,
            timestamp: n,
          },
        });
      const other = await store.createSession(cwd, "Other", undefined, model);
      await store.append(other.id, "message", {
        message: { role: "user", text: "OTHER-SESSION", timestamp: 1 },
      });
      await store.close();
      if (attached) {
        host = spawnProcess(process.execPath, [...args, "--host", "--demo"]);
        hostExit = new Promise((done) => host!.once("exit", done));
        let hostOutput = "";
        host.stdout!.on("data", (data) => (hostOutput += data));
        host.stderr!.on("data", (data) => (hostOutput += data));
        await vi.waitFor(
          () => expect(hostOutput).toContain("shared host ready"),
          { timeout: 15000 },
        );
      }
      terminal = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--import",
          probe,
          ...args.slice(2),
          "--session",
          long.id,
          ...(attached ? ["--attach"] : ["--demo"]),
        ],
        {
          cols: 100,
          rows: 30,
          env: {
            ...process.env,
            TERM: "xterm-256color",
            OGMA_SESSION_RECLAIM_MS: "300",
          },
        },
      );
      terminal.onData((data) => (output += data));
      terminalExit = new Promise((done) =>
        terminal!.onExit(({ exitCode }) => done(exitCode)),
      );
      const seen = (text: string, offset = 0) =>
        stripVTControlCharacters(output.slice(offset)).includes(text);
      const wait = (text: string, offset = 0) =>
        vi.waitFor(() => expect(seen(text, offset)).toBe(true), {
          timeout: 15000,
        });
      const send = (text: string) => {
        const offset = output.length;
        terminal!.write(text);
        return offset;
      };
      const releaseCount = async () =>
        (await readFile(releases, "utf8")).split("released").length - 1;
      await wait("Enter send");
      await wait("LAZY-60");
      // Only the latest page is loaded at first.
      expect(seen("LAZY-30")).toBe(false);
      // Page up to the top: the earlier page appears without Ctrl+P.
      const top = output.length;
      await vi.waitFor(
        () => {
          if (!seen("LAZY-30", top)) send("\x1b[5~");
          expect(seen("LAZY-30", top)).toBe(true);
        },
        { timeout: 15000, interval: 200 },
      );

      // Hide the long session. Attached startup also monitors the session it
      // created before --session, so wait for a release after this hide, not
      // for any earlier one. Returning reads the latest messages again.
      await wait("OTHER-SESSION", send(`/resume ${other.id}\r`));
      const shownAt = Date.now();
      const hidden = await releaseCount();
      // Reclaim waits out the idle delay, and attached mode may already have
      // released the startup session. The next release after that delay is
      // the one just hidden.
      await vi.waitFor(
        async () => {
          expect(Date.now() - shownAt).toBeGreaterThan(700);
          expect(await releaseCount()).toBeGreaterThan(hidden);
        },
        { timeout: 10000 },
      );
      await wait("LAZY-60", send(`/resume ${long.id}\r`));
      send("\x04");
      expect(await terminalExit).toBe(0);
    } finally {
      terminal?.kill();
      await terminalExit;
      host?.kill("SIGTERM");
      await hostExit;
      await rm(home, { recursive: true, force: true });
    }
  },
  60000,
);
