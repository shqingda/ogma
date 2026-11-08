import { resolve } from "node:path";
import { isFileTooLarge, readFileBytes } from "../../tools/src/secure-files.ts";
import { resolvePath, sensitivePath } from "../../tools/src/workspace.ts";

const maxBytes = 128 * 1024;
const tooLarge = () => Error("Prompt input exceeds 128 KiB.");

export async function readPromptFile(
  source: string,
  cwd: string,
): Promise<string> {
  let bytes: Buffer;
  if (source === "-") {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks, length);
  } else {
    if (!source) throw Error("--prompt-file requires a file path or -");
    const target = await resolvePath(cwd, source);
    if (
      !target.inside ||
      sensitivePath.test(resolve(cwd, source)) ||
      sensitivePath.test(target.path)
    )
      throw Error(
        "Prompt file must be a non-sensitive file inside the workspace.",
      );
    try {
      bytes = await readFileBytes(
        target.path,
        AbortSignal.timeout(30000),
        maxBytes,
      );
    } catch (error) {
      if (isFileTooLarge(error)) throw tooLarge();
      throw error;
    }
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw Error("Prompt input must be UTF-8 text.");
  }
  if (text.includes("\0")) throw Error("Prompt input contains a NUL byte.");
  if (!text.trim()) throw Error("Prompt input is empty.");
  return text;
}
