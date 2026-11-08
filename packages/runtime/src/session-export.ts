import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Session } from "../../core/src/types.ts";
import type { SQLiteStore } from "../../storage/src/index.ts";
import {
  exportFileAttachments,
  exportImageAttachment,
} from "./export-file-attachments.ts";
import { exportToolArtifacts } from "./export-tool-artifacts.ts";

export async function writeSessionExport(
  store: SQLiteStore,
  home: string,
  session: Session,
  includeThinking: boolean,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { id } = session;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error("Invalid stored session ID");
  const folder = resolve(home, "exports");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${id}-${Date.now()}-${randomUUID()}.md`);
  const temp = path + ".tmp";
  const assets = path + ".assets";
  const file = await open(temp, "wx", 0o600);
  try {
    await file.writeFile(
      `# ${session.title.replace(/[\r\n]/g, " ")}\n\nSession: ${id}\nWorkspace: ${session.cwd}\n\n`,
    );
    const end = await store.latestSeq(id);
    let after = 0;
    for (;;) {
      signal.throwIfAborted();
      const page = await store.messagePage(id, { after, limit: 100 });
      const rows = page.items.filter((row) => row.seq <= end);
      if (!rows.length) break;
      for (const row of rows) {
        const m = row.message;
        await file.writeFile(
          `## ${m.role}${m.name ? " · " + m.name : ""}\n\n${includeThinking && m.thinking ? "### Thinking\n\n" + m.thinking + "\n\n" : ""}${m.text}\n\n`,
        );
        if (m.fileCount)
          await exportFileAttachments(
            store,
            id,
            row.seq,
            m.fileCount,
            assets,
            file,
            signal,
          );
        for (let index = 0; index < (m.imageCount ?? 0); index++) {
          await exportImageAttachment(
            store,
            id,
            row.seq,
            index,
            assets,
            file,
            signal,
          );
        }
      }
      after = rows.at(-1)!.seq;
      if (after >= end || !page.hasNewer) break;
    }
    await exportToolArtifacts({
      store,
      home,
      sessionId: id,
      through: end,
      assets,
      file,
      signal,
    });
    await file.close();
    signal.throwIfAborted();
    await rename(temp, path);
    return path;
  } catch (error) {
    await file.close().catch(() => {});
    await rm(temp, { force: true });
    await rm(assets, { recursive: true, force: true });
    throw error;
  }
}
