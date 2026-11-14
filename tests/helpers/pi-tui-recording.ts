// pi-tui 1.5.2's side of the parity tests, recorded once and replayed since
// pi-tui was removed (D8). `piTui(path)` stands in for a pi-tui module: when
// recording it is the real module behind a proxy that logs every value pi-tui
// hands back to the test (results, property reads, constructed objects); on
// replay the same proxy hands those values back in the same order, without
// pi-tui. Values the test builds itself from pi-tui's state (logs a callback
// filled, a snapshot) go through `recorded(compute)`.
//
// The recordings were made with pi-tui installed:
//   OGMA_PI_TUI_RECORD=1 pnpm exec vitest run <parity test files>
// pi-tui is gone now, so they cannot be made again; a change to a recorded
// case is a change of behaviour against pi-tui and needs its own justification.
import { afterAll, expect } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";

const RECORD = process.env.OGMA_PI_TUI_RECORD === "1";
const DIRECTORY = join("tests", "fixtures", "pi-tui");
/** The package name, kept out of import statements so only recording loads it. */
export const PI_TUI = ["@earendil-works", "pi-tui"].join("/");

/**
 * [0, value] | [1, class name] (an object) | [2] (a function) | [3, message]
 * (thrown) | [4, value] / [5, message] (a promise) | [6, key] (Symbol.for).
 */
type Entry = [number, unknown?];
type Shape = {
  /** Per module, each export: a function, or a plain value. */
  modules: Record<string, Record<string, Entry>>;
  /** Per class, the properties that hold methods: read without a tape entry. */
  methods: Record<string, string[]>;
};
type Recording = { shape: Shape; tapes: Record<string, Entry[]> };

let path: string | undefined;
let recording: Recording = { shape: { modules: {}, methods: {} }, tapes: {} };
let test: string | undefined;
let position = 0;
/** Inside a real pi-tui call or `recorded`: nothing is taped. */
let inside = 0;

function file() {
  const { testPath } = expect.getState();
  if (!testPath) throw Error("pi-tui recordings belong to a test file");
  const next = join(DIRECTORY, basename(testPath) + ".v8.br");
  if (path !== next) {
    path = next;
    recording =
      !RECORD && existsSync(next)
        ? (deserialize(brotliDecompressSync(readFileSync(next))) as Recording)
        : { shape: { modules: {}, methods: {} }, tapes: {} };
  }
  return recording;
}

function tape(): Entry[] {
  const { tapes } = file();
  const name = expect.getState().currentTestName ?? "";
  if (test !== name) {
    test = name;
    position = 0;
    if (RECORD) tapes[name] = [];
  }
  const entries = tapes[name];
  if (!entries) throw Error(`no pi-tui recording for "${name}"`);
  return entries;
}

function push(entry: Entry) {
  tape().push(entry);
  position++;
  return entry;
}

function next(): Entry {
  const entries = tape();
  const entry = entries[position++];
  if (!entry)
    throw Error(`pi-tui recording for "${test}" ends at ${position - 1}`);
  return entry;
}

if (RECORD)
  afterAll(() => {
    if (!path) return;
    mkdirSync(DIRECTORY, { recursive: true });
    writeFileSync(
      path,
      brotliCompressSync(serialize(recording), {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 11,
          [constants.BROTLI_PARAM_LGWIN]: 24,
        },
      }),
    );
  });

// Recording: proxies stand for pi-tui's objects, so what they are handed is
// unwrapped and what they return is wrapped.
const realOf = new WeakMap<object, object>();
const proxyOf = new WeakMap<object, object>();
/** Objects and functions the test handed to pi-tui: returned as they are. */
const foreign = new WeakSet<object>();

function isPlain(value: unknown, seen = new Set<unknown>()): boolean {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  )
    return typeof value !== "symbol";
  if (typeof value === "function" || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof RegExp || value instanceof Date) return true;
  if (Array.isArray(value)) return value.every((item) => isPlain(item, seen));
  if (value instanceof Map)
    return [...value].every(([k, v]) => isPlain(k, seen) && isPlain(v, seen));
  if (value instanceof Set)
    return [...value].every((item) => isPlain(item, seen));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every((item) => isPlain(item, seen));
}

function unwrap(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  )
    return value;
  const real = realOf.get(value);
  if (real) return real;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    seen.set(value, value);
    const items = value.map((item) => unwrap(item, seen));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    seen.set(value, value);
    const entries = Object.entries(value).map(
      ([key, item]) => [key, unwrap(item, seen)] as const,
    );
    return entries.some(
      ([key, item]) => item !== (value as Record<string, unknown>)[key],
    )
      ? Object.fromEntries(entries)
      : value;
  }
  foreign.add(value);
  return value;
}

const className = (value: object) =>
  (typeof value === "function" ? "function" : value.constructor?.name) ||
  "Object";

/** A pi-tui value for the test, with its tape entry when one is kept. */
function wrap(value: unknown, top: boolean): { value: unknown; entry: Entry } {
  if (isPlain(value)) return { value, entry: [0, value] };
  const object = value as object;
  const known = proxyOf.get(object);
  if (known) return { value: known, entry: [1, className(object)] };
  if (foreign.has(object)) {
    if (top)
      throw Error(
        "pi-tui returned a test object: compare it inside recorded()",
      );
    return { value: object, entry: [0] };
  }
  if (object instanceof Promise) {
    // Listened to on the side, so the test's own callbacks run when they would.
    const entry: Entry = [4];
    object.then(
      (result) => {
        if (!isPlain(result)) throw Error("pi-tui resolved to an object");
        entry[1] = result;
      },
      (error) => {
        entry[0] = 5;
        entry[1] = String(error?.message ?? error);
      },
    );
    return { value: object, entry };
  }
  const proxy = recordingProxy(object);
  return {
    value: proxy,
    entry: typeof object === "function" ? [2] : [1, className(object)],
  };
}

/** Runs a real pi-tui operation, taping its outcome outside nested calls. */
function run(operation: () => unknown) {
  const top = inside === 0;
  inside++;
  let outcome: { value: unknown; entry: Entry };
  try {
    outcome = wrap(operation(), top);
  } catch (error) {
    inside--;
    if (top) push([3, String((error as Error)?.message ?? error)]);
    throw error;
  }
  inside--;
  if (top) push(outcome.entry);
  return outcome.value;
}

function recordingProxy(real: object, name = className(real)): object {
  const proxy = new Proxy(typeof real === "function" ? function () {} : {}, {
    get(_, property) {
      const value = Reflect.get(real, property);
      if (
        typeof value === "function" &&
        !foreign.has(value) &&
        !proxyOf.has(value) &&
        typeof real !== "function"
      ) {
        const methods = (file().shape.methods[name] ??= []);
        const key = String(property);
        if (!methods.includes(key)) methods.push(key);
        return method(value);
      }
      return run(() => value);
    },
    set(_, property, value) {
      return Reflect.set(real, property, unwrap(value));
    },
    has(_, property) {
      return run(() => Reflect.has(real, property)) as boolean;
    },
    ownKeys() {
      return run(() =>
        Reflect.ownKeys(real).filter((key) => typeof key === "string"),
      ) as string[];
    },
    getOwnPropertyDescriptor() {
      return {
        configurable: true,
        enumerable: true,
        writable: true,
        value: undefined,
      };
    },
    apply(_, self, args) {
      return run(() =>
        Reflect.apply(
          real as never,
          unwrap(self),
          args.map((arg) => unwrap(arg)),
        ),
      );
    },
    construct(_, args) {
      return run(() =>
        Reflect.construct(
          real as never,
          args.map((arg) => unwrap(arg)),
        ),
      ) as object;
    },
  });
  realOf.set(proxy, real);
  proxyOf.set(real, proxy);
  return proxy;
}

const methodProxies = new WeakMap<object, object>();
function method(real: (...args: unknown[]) => unknown) {
  let proxy = methodProxies.get(real);
  if (!proxy) {
    proxy = new Proxy(function () {}, {
      apply: (_, self, args) =>
        run(() =>
          Reflect.apply(
            real,
            unwrap(self),
            args.map((arg) => unwrap(arg)),
          ),
        ),
    });
    realOf.set(proxy, real);
    methodProxies.set(real, proxy);
  }
  return proxy;
}

// Replay: proxies read the tape.
function replayed(entry: Entry): unknown {
  switch (entry[0]) {
    case 0:
      return entry[1];
    case 1:
      return replayProxy(entry[1] as string, false);
    case 2:
      return replayProxy("function");
    case 3:
      throw Error(entry[1] as string);
    case 4:
      return Promise.resolve(entry[1]);
    case 5:
      return Promise.reject(Error(entry[1] as string));
  }
  throw Error(`unknown pi-tui recording entry ${entry[0]}`);
}

const read = () => replayed(next());

function replayProxy(name: string, callable = true): object {
  return new Proxy(callable ? function () {} : {}, {
    get(_, property) {
      if (file().shape.methods[name]?.includes(String(property)))
        return replayProxy("function");
      return read();
    },
    set: () => true,
    has: () => read() as boolean,
    ownKeys: () => read() as string[],
    getOwnPropertyDescriptor: () => ({
      configurable: true,
      enumerable: true,
      writable: true,
      value: undefined,
    }),
    apply: read,
    construct: () => read() as object,
  });
}

/**
 * pi-tui's module at `subpath` (such as "dist/utils.js"), recorded or
 * replayed. Call it at the top of a test file.
 */
export async function piTui(subpath: string): Promise<any> {
  const shape = file().shape;
  if (RECORD) {
    const module = await import(`${PI_TUI}/${subpath}`);
    const exports: Record<string, Entry> = (shape.modules[subpath] = {});
    const facade: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(module)) {
      if (typeof value === "function") {
        exports[key] = [2];
        facade[key] = recordingProxy(value);
      } else if (isPlain(value)) {
        exports[key] = [0, value];
        facade[key] = value;
      } else if (
        typeof value === "symbol" &&
        Symbol.keyFor(value) !== undefined
      ) {
        exports[key] = [6, Symbol.keyFor(value)];
        facade[key] = value;
      } else if (typeof value === "object" && value !== null) {
        exports[key] = [1, `${subpath}#${key}`];
        facade[key] = recordingProxy(value, `${subpath}#${key}`);
      } else throw Error(`pi-tui export ${key} cannot be recorded`);
    }
    return facade;
  }
  const exports = shape.modules[subpath];
  if (!exports) throw Error(`no pi-tui recording of ${subpath}`);
  return Object.fromEntries(
    Object.entries(exports).map(([key, [kind, value]]) => [
      key,
      kind === 2
        ? replayProxy("function")
        : kind === 1
          ? replayProxy(value as string, false)
          : kind === 6
            ? Symbol.for(value as string)
            : value,
    ]),
  );
}

/** A value the test derives from pi-tui's side: computed when recording, read back otherwise. */
export function recorded<T>(compute: () => T): T {
  if (!RECORD) return next()[1] as T;
  inside++;
  let value: T;
  try {
    value = compute();
  } finally {
    inside--;
  }
  if (!isPlain(value)) throw Error("recorded() takes plain data");
  push([0, value]);
  return value;
}

export const recordingPiTui = RECORD;
