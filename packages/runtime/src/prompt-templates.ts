// Prompt templates: Markdown files that become slash commands. `/NAME ARGS`
// sends the file's text as the user's message, with $ARGUMENTS and $1–$9
// replaced. User templates live in ~/.ogma/prompts; a project's
// .ogma/prompts overrides a user template of the same name. Built-in commands
// always win. A template is text the user sends; it runs nothing by itself.
import { readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolvePath } from "../../tools/src/workspace.ts";
import { readTextFile } from "../../tools/src/secure-files.ts";

export type PromptTemplate = {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  path: string;
  source: "user" | "project";
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_FILES = 200;
const MAX_BYTES = 64 * 1024;

/** Optional `---` front matter of `key: value` lines, and the text after it. */
export function frontMatter(text: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const fields: Record<string, string> = {};
  if (match)
    for (const line of match[1]!.split(/\r?\n/)) {
      const field = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
      if (field)
        fields[field[1]!.toLowerCase()] = field[2]!
          .trim()
          .replace(/^(["'])(.*)\1$/, "$2");
    }
  return { fields, body: (match ? text.slice(match[0].length) : text).trim() };
}

/** `description:` and `argument-hint:`; the first line describes it otherwise. */
export function parseTemplate(text: string) {
  const { fields, body } = frontMatter(text);
  const firstLine = body.split("\n")[0]?.replace(/^#+\s*/, "") ?? "";
  return {
    description: (fields.description ?? firstLine).slice(0, 200),
    ...(fields["argument-hint"]
      ? { argumentHint: fields["argument-hint"].slice(0, 100) }
      : {}),
    body,
  };
}

/** Shell-like words: quotes group words; backslash escapes the next character. */
export function splitArguments(text: string) {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\\" && i + 1 < text.length) {
      word = (word ?? "") + text[++i];
    } else if (quote) {
      if (char === quote) quote = undefined;
      else word = (word ?? "") + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? "") + char;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** Fill $ARGUMENTS and $1–$9; arguments with no placeholder are appended. */
export function expandTemplate(body: string, args: string) {
  const text = args.trim();
  const words = splitArguments(text);
  let used = false;
  const expanded = body.replace(/\$(ARGUMENTS|[1-9])\b/g, (_, key: string) => {
    used = true;
    return key === "ARGUMENTS" ? text : (words[Number(key) - 1] ?? "");
  });
  return used || !text ? expanded : `${expanded}\n\n${text}`;
}

export type MarkdownFile = {
  name: string;
  text: string;
  path: string;
  source: "user" | "project";
};

/** `NAME.md` files in one folder; a file that cannot be used is reported, not fatal. */
export async function readMarkdownFolder(
  directory: string,
  source: MarkdownFile["source"],
  reserved: ReadonlySet<string>,
  problems: string[],
) {
  let root: string;
  let names: string[];
  try {
    root = await realpath(directory);
    names = (await readdir(root)).filter((name) => name.endsWith(".md"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const found: MarkdownFile[] = [];
  for (const file of names.sort().slice(0, MAX_FILES)) {
    const name = basename(file, ".md");
    if (!NAME.test(name)) {
      problems.push(`${join(directory, file)}: use letters, digits, - and _`);
      continue;
    }
    if (reserved.has(name)) {
      problems.push(
        `${join(directory, file)}: /${name} is a built-in command; rename the file`,
      );
      continue;
    }
    try {
      // The file must stay inside its folder, even through a symbolic link.
      const target = await resolvePath(root, await realpath(join(root, file)));
      if (!target.inside) throw Error("outside its folder");
      const text = await readTextFile(
        target.path,
        AbortSignal.timeout(10_000),
        MAX_BYTES,
      );
      if (!text.trim()) throw Error("empty");
      found.push({ name, text, path: target.path, source });
    } catch (error) {
      problems.push(`${join(directory, file)}: ${(error as Error).message}`);
    }
  }
  if (names.length > MAX_FILES)
    problems.push(`${directory}: only the first ${MAX_FILES} files are read`);
  return found;
}

/** `~/.ogma/FOLDER` then `.ogma/FOLDER`: a project file replaces a user file of the same name. */
export async function loadMarkdownDefinitions(
  home: string,
  cwd: string,
  folder: string,
  reserved: ReadonlySet<string> = new Set(),
) {
  const problems: string[] = [];
  const byName = new Map<string, MarkdownFile>();
  for (const [directory, source] of [
    [join(home, folder), "user"],
    [join(cwd, ".ogma", folder), "project"],
  ] as const)
    for (const file of await readMarkdownFolder(
      directory,
      source,
      reserved,
      problems,
    ))
      byName.set(file.name, file);
  return {
    files: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    problems,
  };
}

export async function loadPromptTemplates(
  home: string,
  cwd: string,
  reserved: ReadonlySet<string>,
) {
  const { files, problems } = await loadMarkdownDefinitions(
    home,
    cwd,
    "prompts",
    reserved,
  );
  const templates: PromptTemplate[] = files.flatMap((file) => {
    const parsed = parseTemplate(file.text);
    if (!parsed.body) {
      problems.push(`${file.path}: empty`);
      return [];
    }
    return [
      { name: file.name, ...parsed, path: file.path, source: file.source },
    ];
  });
  return { templates, problems };
}
