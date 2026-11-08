import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SQLiteStore } from "../../storage/src/index.ts";
import { sanitize } from "../../tui/src/text.ts";

const oneLine = (text: string) =>
  sanitize(text.replace(/[\t\r\n\u2028\u2029]+/g, " "));

async function openSavedStore(home: string) {
  const database = join(home, "sessions.sqlite");
  try {
    await access(database);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  return SQLiteStore.open(database, { readOnly: true });
}

export async function listSavedSessions(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      home: { type: "string" },
      cwd: { type: "string" },
      offset: { type: "string", default: "0" },
      json: { type: "boolean" },
      all: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: hikaro sessions [QUERY] [--cwd PATH] [--home PATH] [--offset N] [--json] [--all]\nList 50 matching session IDs and titles in this workspace, newest first.\n--all searches every workspace in this data directory, ignoring --cwd, and includes each workspace path.\n--json returns items (id, title, createdAt; also cwd with --all) and nextOffset.",
    );
    return;
  }
  const offset = Number(values.offset);
  if (!/^\d+$/.test(values.offset) || !Number.isSafeInteger(offset))
    throw Error("--offset must be a non-negative integer");
  const query = positionals.join(" ");
  if (query.length > 512)
    throw Error("Session search must be at most 512 characters");
  const store = await openSavedStore(
    values.home ?? process.env.HIKARO_HOME ?? join(homedir(), ".hikaro"),
  );
  try {
    const rows =
      (await store?.sessions(
        offset,
        51,
        values.all ? undefined : resolve(values.cwd ?? process.cwd()),
        query,
      )) ?? [];
    if (values.json) {
      console.log(
        JSON.stringify({
          items: rows
            .slice(0, 50)
            .map(({ id, title, createdAt, cwd }) => ({
              id,
              title,
              createdAt,
              ...(values.all ? { cwd } : {}),
            })),
          nextOffset: rows.length > 50 ? offset + 50 : null,
        }),
      );
      return;
    }
    for (const row of rows.slice(0, 50))
      console.log(
        `${oneLine(row.id)}\t${values.all ? oneLine(row.cwd) + "\t" : ""}${oneLine(row.title)}`,
      );
    if (rows.length > 50)
      console.error(
        `More sessions available. Continue with --offset ${offset + 50}.`,
      );
  } finally {
    await store?.close();
  }
}

export async function exportSavedSession(options: {
  cwd: string;
  home?: string;
  sessionId?: string;
  signal: AbortSignal;
}) {
  const home = options.home ?? join(homedir(), ".hikaro");
  const cwd = resolve(options.cwd);
  const store = await openSavedStore(home);
  if (!store) throw Error("No saved sessions in this data directory");
  try {
    const session =
      options.sessionId === undefined
        ? await store.sessionToResume(cwd)
        : await store.session(options.sessionId);
    if (!session) throw Error("No saved session found for this workspace");
    if (session.cwd !== cwd)
      throw Error(
        `Session belongs to a different workspace: ${JSON.stringify(session.cwd)}. Select it with --cwd.`,
      );
    const { writeSessionExport } =
      await import("../../runtime/src/session-export.ts");
    return await writeSessionExport(
      store,
      home,
      session,
      false,
      options.signal,
    );
  } finally {
    await store.close();
  }
}
