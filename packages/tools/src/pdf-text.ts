// PDF text through macOS PDFKit, run by the system's osascript. The bytes go
// in on stdin: the helper never reopens the file by name, so the protected read
// that authorized the path is the only one. Scanned pages have no text layer and
// come back empty; this does not do OCR.
import { spawn } from "node:child_process";
import { cleanProcessEnv } from "./process.ts";

const script = `ObjC.import("Foundation");
ObjC.import("PDFKit");
function run() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const doc = $.PDFDocument.alloc.initWithData(data);
  if (!doc || doc.isNil()) throw new Error("not a readable PDF");
  if (doc.isLocked) throw new Error("PDF is encrypted");
  const pages = [];
  for (let i = 0; i < doc.pageCount; i++) {
    const text = doc.pageAtIndex(i).string;
    pages.push(text.isNil() ? "" : text.js);
  }
  return JSON.stringify(pages);
}`;

export const isPdf = (bytes: Buffer) =>
  bytes.subarray(0, 5).toString("latin1") === "%PDF-";

const MAX_OUTPUT = 16 * 1024 * 1024;

/** The text of each page, in order. */
export function pdfPages(bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (process.platform !== "darwin")
    return Promise.reject(Error("Reading PDF text requires macOS"));
  return new Promise<string[]>((done, fail) => {
    const child = spawn(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: cleanProcessEnv(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      },
    );
    const out: Buffer[] = [];
    let size = 0;
    let error = "";
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) child.kill();
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (error.length < 4000) error += chunk.toString("utf8");
    });
    child.on("error", fail);
    child.on("close", (code) => {
      if (signal.aborted) return fail(signal.reason);
      if (size > MAX_OUTPUT) return fail(Error("PDF text exceeds 16 MiB"));
      if (code !== 0) {
        const reason = /Error: ([^\n(]+)/.exec(error)?.[1]?.trim();
        return fail(Error(`Cannot read PDF text: ${reason ?? `exit ${code}`}`));
      }
      try {
        const pages = JSON.parse(Buffer.concat(out).toString("utf8"));
        if (!Array.isArray(pages)) throw Error();
        done(pages.map(String));
      } catch {
        fail(Error("Cannot read PDF text: unexpected helper output"));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}
