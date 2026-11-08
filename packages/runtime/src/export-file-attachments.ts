import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { SQLiteStore } from "../../storage/src/index.ts";
import type { FileHandle } from "node:fs/promises";
import { validateFileInputs } from "./attachments.ts";

const imageExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

function attachmentReader(
  store: SQLiteStore,
  sessionId: string,
  seq: number,
  kind: "image" | "file",
  index: number,
  signal: AbortSignal,
) {
  return async (offset: number) => {
    signal.throwIfAborted();
    try {
      const page = await store.messageContent(
        sessionId,
        seq,
        kind,
        offset,
        65536,
        index,
      );
      signal.throwIfAborted();
      return page;
    } catch (error) {
      signal.throwIfAborted();
      // The worker serializes errors as strings. Only this error identifies a missing slot.
      if (
        error instanceof Error &&
        error.message === "Error: Message content not found"
      )
        return undefined;
      throw error;
    }
  };
}

export async function exportImageAttachment(
  store: SQLiteStore,
  sessionId: string,
  seq: number,
  index: number,
  assets: string,
  file: FileHandle,
  signal: AbortSignal,
) {
  const unavailable = (reason: string) =>
    file.writeFile(`[Image ${index + 1} unavailable: ${reason}]\n\n`);
  const read = attachmentReader(store, sessionId, seq, "image", index, signal);
  const first = await read(0);
  if (!first) {
    await unavailable("missing image data");
    return;
  }
  const extension = imageExtensions.get(first.mimeType ?? "");
  if (!extension) {
    await unavailable("unsupported media type");
    return;
  }
  const name = `${seq}-${index + 1}.${extension}`;
  const target = join(assets, name);
  await mkdir(assets, { recursive: true, mode: 0o700 });
  const image = await open(target, "wx", 0o600);
  let complete = false;
  try {
    let offset = 0;
    let part: Awaited<ReturnType<typeof read>> = first;
    while (part) {
      signal.throwIfAborted();
      const end = offset + part.data.length;
      const bytes = Buffer.from(part.data, "base64");
      if (
        !bytes.length ||
        bytes.toString("base64") !== part.data ||
        part.encoding !== "base64" ||
        part.total !== first.total ||
        part.mimeType !== first.mimeType ||
        end > first.total
      )
        break;
      await image.writeFile(bytes);
      if (part.nextOffset === null) {
        complete = end === first.total;
        break;
      }
      if (
        part.nextOffset !== end ||
        end === first.total ||
        part.data.includes("=")
      )
        break;
      offset = end;
      part = await read(offset);
    }
  } finally {
    await image.close();
  }
  signal.throwIfAborted();
  if (!complete) {
    await rm(target);
    await unavailable("missing or invalid image data");
    return;
  }
  await file.writeFile(
    `![Image ${index + 1}](${basename(assets)}/${name})\n\n`,
  );
}

async function readFileAttachment(read: ReturnType<typeof attachmentReader>) {
  const first = await read(0);
  if (
    !first ||
    !Number.isSafeInteger(first.total) ||
    first.total < 0 ||
    first.total > Math.ceil((4 * 1024 * 1024) / 3) * 4
  )
    return;
  let data = "";
  let part: Awaited<ReturnType<typeof read>> = first;
  for (;;) {
    if (
      !part ||
      part.encoding !== "base64" ||
      part.total !== first.total ||
      part.name !== first.name ||
      part.sha256 !== first.sha256 ||
      part.mimeType !== first.mimeType ||
      data.length + part.data.length > first.total
    )
      return;
    data += part.data;
    if (part.nextOffset === null) {
      if (data.length !== first.total) return;
      break;
    }
    if (!part.data.length || part.nextOffset !== data.length) return;
    part = await read(data.length);
  }
  try {
    return validateFileInputs([
      {
        name: first.name!,
        mimeType: first.mimeType as "application/octet-stream",
        sha256: first.sha256!,
        data,
      },
    ])?.[0];
  } catch {
    return undefined;
  }
}

/** Read only the selected message's structured file slots, never transcript paths. */
export async function exportFileAttachments(
  store: SQLiteStore,
  sessionId: string,
  seq: number,
  count: number,
  assets: string,
  file: FileHandle,
  signal: AbortSignal,
) {
  for (let index = 0; index < Math.min(count, 8); index++) {
    const read = attachmentReader(store, sessionId, seq, "file", index, signal);
    const saved = await readFileAttachment(read);
    if (!saved) {
      await file.writeFile(
        `[File ${index + 1} unavailable: missing, invalid or too large; no file was packaged.]\n\n`,
      );
      continue;
    }
    await mkdir(assets, { recursive: true, mode: 0o700 });
    const extension = extname(saved.name).toLowerCase();
    const name = `${seq}-file-${index + 1}${/^\.[a-z0-9]{1,8}$/.test(extension) ? extension : ".bin"}`;
    await writeFile(join(assets, name), Buffer.from(saved.data, "base64"), {
      mode: 0o600,
      flag: "wx",
    });
    const label = saved.name.replace(/[\\`*_{}[\]()#+.!|<>]/g, "\\$&");
    await file.writeFile(
      `[${label}](${basename(assets)}/${name}) — ${saved.mimeType}; SHA-256 ${saved.sha256}. Saved for export; binary content was not sent to the model.\n\n`,
    );
  }
  if (count > 8)
    await file.writeFile(
      "[Additional file slots unavailable: exceeds the 8 attachment limit.]\n\n",
    );
}
