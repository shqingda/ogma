// Program Status Protocol (OSC 7501): the program tells the terminal whether
// it is idle, working, blocked on the user, done or failed. Root record only.
// Spec: https://www.superlogical.com/rex/docs/build/program-status
// Ported from pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE).

export type ProgramStatusState = "clear" | "idle" | "working" | "blocked" | "done" | "error";
export type ProgramStatus = {
  state: ProgramStatusState;
  /** Short program identifier, [A-Za-z0-9_.+-]{1,32}. */
  app?: string;
  /** What a blocked program waits for; omitted for other states. */
  kind?: "permission" | "question" | "auth";
  message?: string;
};

/** Feature query; a supporting terminal replies with the same body. */
export const PROGRAM_STATUS_QUERY = "\x1b]7501;?\x1b\\";

const REPLY = /^\x1b\]7501;\?[^\x07\x1b]*(?:\x07|\x1b\\)$/;
/** The reply to the query; later revisions may add pairs after the "?". */
export const isProgramStatusReply = (sequence: string) => REPLY.test(sequence);

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;
/** Each run of C0 and C1 control characters (ESC, BEL, newlines) as one space. */
export const replaceControlCharacters = (text: string) => text.replace(CONTROL_CHARACTERS, " ");

const APP = /^[A-Za-z0-9_.+-]{1,32}$/;
// Decoded message limit; its base64 stays under the 2732-byte encoded limit.
const MAX_MESSAGE_BYTES = 2048;

function truncateUtf8(text: string, maxBytes: number) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/** A status report; terminals drop text with control characters, so they become spaces. */
export function formatProgramStatus(status: ProgramStatus) {
  const pairs = [`state=${status.state}`];
  if (status.app !== undefined && APP.test(status.app)) pairs.push(`app=${status.app}`);
  if (status.state === "blocked" && status.kind) pairs.push(`kind=${status.kind}`);
  const message = truncateUtf8(replaceControlCharacters(status.message ?? "").trim(), MAX_MESSAGE_BYTES);
  if (message) pairs.push(`msg=${Buffer.from(message, "utf8").toString("base64")}`);
  return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}
