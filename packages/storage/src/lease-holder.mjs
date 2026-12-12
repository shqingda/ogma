// Which process holds a session lease, and whether that process is gone.
//
// A lease normally ends when it is released or when its holder stops renewing
// it. A process that crashed does neither, so a lease also names its process:
// when that process is provably gone, the session is free at once. Anything
// short of proof keeps the lease until it expires.
import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";

const read = (get) => {
  try {
    return get();
  } catch {
    return "";
  }
};

/** Where a process ID means anything: this machine, boot and PID namespace. */
let place;
const host = () =>
  (place ??= [
    process.platform,
    hostname(),
    ...(process.platform === "linux"
      ? [
          read(() =>
            readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
          ),
          read(() => readlinkSync("/proc/self/ns/pid")),
        ]
      : []),
  ].join("|"));

/**
 * When a process started, which tells it from a later one with the same ID,
 * and whether it already ended (a zombie). Undefined when that is unknown.
 */
export function inspectProcess(pid) {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command name before ")" may hold spaces and parentheses.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return { started: fields[19], ended: "ZX".includes(fields[0]) };
    }
    if (process.platform === "win32") return undefined;
    // A fixed locale and time zone keep the text the same for every reader.
    const line = execFileSync(
      "/bin/ps",
      ["-o", "stat=,lstart=", "-p", String(pid)],
      {
        encoding: "utf8",
        env: { LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
      },
    ).trim();
    const [, state, started] = /^(\S+)\s+(.+)$/.exec(line) ?? [];
    return started ? { started, ended: state.startsWith("Z") } : undefined;
  } catch {
    return undefined;
  }
}

let self;
/** The record to store with a lease this process acquires. */
export function leaseHolder(owner) {
  self ??= {
    pid: process.pid,
    started: inspectProcess(process.pid)?.started,
    host: host(),
  };
  return JSON.stringify({ owner, ...self });
}

/** Whether the process that took this lease is provably gone. */
export function holderGone(lease) {
  let holder;
  try {
    holder = JSON.parse(lease.holder ?? "null");
  } catch {
    return false;
  }
  // An older Ogma replaces the owner and leaves this record behind.
  if (!holder || holder.owner !== lease.owner || holder.host !== host())
    return false;
  if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0) return false;
  try {
    process.kill(holder.pid, 0);
  } catch (error) {
    // Any other error, such as EPERM, means the process exists.
    if (error.code === "ESRCH") return true;
  }
  if (!holder.started) return false;
  const current = inspectProcess(holder.pid);
  if (!current?.started) return false;
  return current.ended || current.started !== holder.started;
}
