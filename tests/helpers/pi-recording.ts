// pi-ai 1.5.2's side of the parity tests, recorded once and replayed since
// pi-ai was removed (C8b). Each `asPi` call stores what pi-ai returned and the
// requests it sent to the test's servers; replay hands back the value and
// puts the requests where the live ones would have been, so the tests still
// compare Ogma with pi-ai field by field.
//
// The recordings were made with pi-ai installed:
//   OGMA_PI_RECORD=1 pnpm exec vitest run <parity test files>
// pi-ai is gone now, so they cannot be made again; a change to a recorded
// case is a change of behaviour against pi-ai and needs its own justification.
import { afterAll, expect } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { IncomingHttpHeaders } from "node:http";

type Request = { url: string; headers: IncomingHttpHeaders; body: any };
type Entry = {
  value?: unknown;
  error?: string;
  sent: { server: number; request: Request }[];
  /** What pi-ai appended to the `observed` lists, such as mocked fetch calls. */
  observed?: unknown[][];
};

const RECORD = process.env.OGMA_PI_RECORD === "1";
const DIRECTORY = join("tests", "fixtures", "pi-ai");

let path: string | undefined;
let entries: Record<string, Entry> = {};
let test: string | undefined;
let calls = 0;
let servers: Request[][] = [];

function current() {
  const { testPath, currentTestName } = expect.getState();
  if (!testPath || !currentTestName) throw Error("asPi runs inside a test");
  const file = join(DIRECTORY, basename(testPath) + ".json.gz");
  if (path !== file) {
    path = file;
    entries =
      !RECORD && existsSync(file)
        ? JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"))
        : {};
  }
  if (test !== currentTestName) {
    test = currentTestName;
    calls = 0;
    servers = [];
  }
  return currentTestName;
}

/** Makes a test server's requests visible to recording and replay. */
export function trackServer(captured: Request[]) {
  current();
  servers.push(captured);
}

const plain = <T>(value: T): T =>
  value === undefined ? value : JSON.parse(JSON.stringify(value));

/**
 * pi-ai's result: computed and stored when recording, read back otherwise.
 * Entries pi-ai's run adds to the `observed` lists are replayed into them.
 */
export async function asPi<T>(
  compute: () => Promise<T>,
  ...observed: unknown[][]
): Promise<T> {
  const key = `${current()} #${calls++}`;
  if (RECORD) {
    const before = servers.map((captured) => captured.length);
    const lengths = observed.map((list) => list.length);
    const entry: Entry = { sent: [] };
    let failure: unknown;
    try {
      entry.value = plain(await compute());
    } catch (error) {
      failure = error;
      entry.error = error instanceof Error ? error.message : String(error);
    }
    servers.forEach((captured, server) => {
      for (const request of captured.slice(before[server])) {
        const { host: _, ...headers } = request.headers;
        entry.sent.push({ server, request: { ...request, headers } });
      }
    });
    entry.observed = observed.map((list, i) => plain(list.slice(lengths[i])));
    entries[key] = entry;
    if (failure !== undefined) throw failure;
    return entry.value as T;
  }
  const entry = entries[key];
  if (!entry) throw Error(`pi-ai was not recorded for "${key}"`);
  for (const { server, request } of entry.sent) {
    const captured = servers[server];
    if (!captured) throw Error(`"${key}" sent to a server the test lacks`);
    captured.push(plain(request));
  }
  observed.forEach((list, i) => list.push(...plain(entry.observed?.[i] ?? [])));
  if (entry.error !== undefined) throw Error(entry.error);
  return plain(entry.value) as T;
}

afterAll(() => {
  if (!RECORD || !path) return;
  mkdirSync(DIRECTORY, { recursive: true });
  writeFileSync(path, gzipSync(JSON.stringify(entries, null, 1), { level: 9 }));
});

/** A pi-ai 1.5.2 module, loaded only while recording. */
export const piAi = (entry: string): Promise<any> =>
  import(`@earendil-works/pi-ai/${entry}`);

/**
 * A saved credential with its expiry as time left, so a recording replays the
 * same lifetime whenever it runs; `absolute` turns it back.
 */
export function relative<T extends object>(credential: T | undefined) {
  if (!credential) return null;
  const { expires } = credential as { expires?: unknown };
  return typeof expires === "number" && expires < Number.MAX_SAFE_INTEGER
    ? { ...credential, expires: expires - Date.now() }
    : credential;
}

export function absolute<T extends object>(credential: T): T {
  const { expires } = credential as { expires?: unknown };
  return typeof expires === "number" && expires < Number.MAX_SAFE_INTEGER
    ? { ...credential, expires: expires + Date.now() }
    : credential;
}
