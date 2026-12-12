// A session whose process crashed is free at once; one whose process might
// still be running is not.
import { afterEach, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLiteStore } from "../packages/storage/src/index.ts";
// @ts-expect-error The storage worker's modules are plain JavaScript.
import * as holders from "../packages/storage/src/lease-holder.mjs";

const inspectProcess = holders.inspectProcess as (
  pid: number,
) => { started: string; ended: boolean } | undefined;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function otherProcess() {
  const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  cleanup.push(() => child.kill("SIGKILL"));
  await once(child, "spawn");
  return child;
}
const kill = async (child: ChildProcess) => {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
};

/** A session leased by this process, whose holder record tests rewrite. */
async function leased() {
  const directory = await mkdtemp(join(tmpdir(), "ogma-takeover-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "sessions.sqlite");
  const store = await SQLiteStore.open(path);
  cleanup.push(() => store.close());
  const session = await store.createSession(directory);
  const lease = (await store.acquireLease(session.id, "first"))!;
  const db = new DatabaseSync(path);
  cleanup.push(() => db.close());
  const held = () =>
    JSON.parse(
      (
        db
          .prepare("SELECT holder FROM leases WHERE sessionId=?")
          .get(session.id) as { holder: string }
      ).holder,
    );
  const holder = (change: Record<string, unknown>) =>
    db
      .prepare("UPDATE leases SET holder=? WHERE sessionId=?")
      .run(JSON.stringify({ ...held(), ...change }), session.id);
  return { store, session, lease, holder, held, db };
}

it("keeps out everyone else while the holding process runs", async () => {
  const { store, session, lease, holder, held } = await leased();
  expect(held()).toMatchObject({ pid: process.pid, owner: "first" });
  // Another runtime in this very process.
  expect(await store.acquireLease(session.id, "second")).toBeUndefined();
  const child = await otherProcess();
  const { started } = inspectProcess(child.pid!)!;
  holder({ pid: child.pid, started });
  expect(await store.acquireLease(session.id, "second")).toBeUndefined();
  await expect(store.deleteSession(session.id)).rejects.toThrow(/active run/);
  await expect(
    store.append(session.id, "message", { text: "intruder" }),
  ).rejects.toThrow(/lease required/);

  // Killed without releasing the lease: free now, not in 30 seconds.
  await kill(child);
  const next = (await store.acquireLease(session.id, "second"))!;
  expect(next).toMatchObject({ owner: "second", epoch: lease.epoch + 1 });
  expect(held()).toMatchObject({ pid: process.pid, owner: "second" });
  // The old lease no longer writes.
  await expect(
    store.append(session.id, "message", { text: "late" }, lease),
  ).rejects.toThrow(/lease lost/);
});

it("is not misled by a process ID that was used again", async () => {
  const { store, session, holder } = await leased();
  const child = await otherProcess();
  holder({ pid: child.pid, started: "Thu Jan  1 00:00:00 1970" });
  expect(await store.acquireLease(session.id, "second")).toMatchObject({
    owner: "second",
  });
});

it("waits for expiry whenever the holder's end cannot be proven", async () => {
  const { store, session, holder, db } = await leased();
  const gone = await otherProcess();
  const { started } = inspectProcess(gone.pid!)!;
  await kill(gone);
  const running = await otherProcess();
  for (const unsure of [
    // Another machine or container: the ID means nothing here.
    { pid: gone.pid, started, host: "elsewhere" },
    // An older Ogma took the lease and left this record behind.
    { pid: gone.pid, started, owner: "someone before" },
    // Running, with no start time to compare.
    { pid: running.pid, started: undefined },
    { pid: 0, started },
    { pid: "1", started },
  ]) {
    const { host, owner } = JSON.parse(
      (
        db
          .prepare("SELECT holder FROM leases WHERE sessionId=?")
          .get(session.id) as { holder: string }
      ).holder,
    );
    holder(unsure);
    expect(
      await store.acquireLease(session.id, "second"),
      JSON.stringify(unsure),
    ).toBeUndefined();
    holder({ host, owner });
  }
  for (const record of [null, "not json"]) {
    db.prepare("UPDATE leases SET holder=? WHERE sessionId=?").run(
      record,
      session.id,
    );
    expect(await store.acquireLease(session.id, "second")).toBeUndefined();
  }
});

it("lets a crashed session be deleted or changed at once", async () => {
  const { store, session, holder } = await leased();
  const child = await otherProcess();
  holder({ pid: child.pid, started: inspectProcess(child.pid!)!.started });
  await kill(child);
  await store.append(session.id, "message", {
    message: { role: "user", text: "after", timestamp: 1 },
  });
  await store.deleteSession(session.id);
  expect(await store.session(session.id)).toBeUndefined();
});
