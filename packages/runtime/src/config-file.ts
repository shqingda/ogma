// Read-modify-write of ~/.ogma/config.json through the protected file updater,
// so a command never truncates the file or follows a swapped symbolic link.
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { replaceTextFile } from "../../tools/src/secure-files.ts";
import { readResourceConfigText } from "./resources.ts";

type Config = Record<string, unknown>;

const asObject = (value: unknown, what: string): Config => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error(`${what} must be a JSON object`);
  return value as Config;
};

export async function readConfigFile(home: string, signal: AbortSignal) {
  return asObject(
    JSON.parse(await readResourceConfigText(home, signal)),
    "config.json",
  );
}

export async function updateConfigFile(
  home: string,
  signal: AbortSignal,
  change: (config: Config) => void,
) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = join(await realpath(home), "config.json");
  await replaceTextFile(path, signal, (text) => {
    if (text !== undefined && Buffer.byteLength(text) > 262144)
      throw Error("Configuration exceeds 256 KiB");
    const config = asObject(JSON.parse(text ?? "{}"), "config.json");
    change(config);
    return JSON.stringify(config, null, 2) + "\n";
  });
  return path;
}

/** A nested object in the configuration, created when absent. */
export function section(config: Config, key: string) {
  const value = config[key] ?? {};
  config[key] = asObject(value, key);
  return config[key] as Config;
}
