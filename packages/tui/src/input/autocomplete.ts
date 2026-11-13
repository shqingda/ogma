// Slash-command, argument and path completion for the editor. Ported from
// pi-tui 1.5.2 (MIT, Copyright (c) 2025 Mario Zechner; see
// ../vendor/pi-tui/LICENSE) and completes the same
// (tests/tui-input-parity.test.ts). pi-tui's fd-backed fuzzy search for
// "@" references is left out: Ogma never configured fd, so it always found
// nothing, and FileAutocompleteProvider searches "@" paths with ripgrep.
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fuzzyFilter } from "../text/fuzzy.ts";
import {
  autocompleteBoundaryRegex,
  autocompleteSeparatorRegex,
} from "../text/width.ts";

export interface AutocompleteItem {
  value: string;
  label: string;
  description?: string;
}

type Awaitable<T> = T | Promise<T>;

export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  getArgumentCompletions?(
    argumentPrefix: string,
  ): Awaitable<AutocompleteItem[] | null>;
}

export interface AutocompleteSuggestions {
  items: AutocompleteItem[];
  prefix: string;
}

export interface CompletionResult {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
}

export interface AutocompleteProvider {
  /** Characters that trigger this provider at token boundaries. */
  triggerCharacters?: string[];
  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null>;
  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): CompletionResult;
  shouldTriggerFileCompletion?(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean;
}

const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
const tokenStartRegex = new RegExp(`${autocompleteBoundaryRegex.source}$`, "u");
/** Opening wrappers that may precede a path in prose, and their closers. */
const PATH_WRAPPERS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
  "`": "`",
};

const toDisplayPath = (value: string) => value.replace(/\\/g, "/");

/** Index of the last path delimiter (by UTF-16 unit), or -1. */
function findLastDelimiter(text: string): number {
  let last = -1;
  let index = 0;
  for (const character of text) {
    index += character.length;
    if (
      PATH_DELIMITERS.has(character) ||
      autocompleteSeparatorRegex.test(character)
    )
      last = index - 1;
  }
  return last;
}

/**
 * Strips opening wrappers before a path ("(~/Dev" → "~/Dev"), keeping one the
 * token also closes ("app/[slug]/pa").
 */
function stripLeadingWrappers(token: string): string {
  let result = token;
  while (result.length > 0) {
    const closer = PATH_WRAPPERS[result[0]!];
    if (!closer || result.includes(closer, 1)) break;
    result = result.slice(1);
  }
  return result;
}

function findUnclosedQuoteStart(text: string): number | null {
  let inQuotes = false;
  let start = -1;
  for (let i = 0; i < text.length; i++)
    if (text[i] === '"') {
      inQuotes = !inQuotes;
      if (inQuotes) start = i;
    }
  return inQuotes ? start : null;
}

function isTokenStart(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && PATH_WRAPPERS[text[start - 1]!]) start--;
  return (
    PATH_DELIMITERS.has(text[start - 1] ?? "") ||
    tokenStartRegex.test(text.slice(0, start))
  );
}

function extractQuotedPrefix(text: string): string | null {
  const quote = findUnclosedQuoteStart(text);
  if (quote === null) return null;
  const start = quote > 0 && text[quote - 1] === "@" ? quote - 1 : quote;
  return isTokenStart(text, start) ? text.slice(start) : null;
}

function parsePathPrefix(prefix: string) {
  if (prefix.startsWith('@"'))
    return { rawPrefix: prefix.slice(2), isAtPrefix: true, isQuoted: true };
  if (prefix.startsWith('"'))
    return { rawPrefix: prefix.slice(1), isAtPrefix: false, isQuoted: true };
  if (prefix.startsWith("@"))
    return { rawPrefix: prefix.slice(1), isAtPrefix: true, isQuoted: false };
  return { rawPrefix: prefix, isAtPrefix: false, isQuoted: false };
}

function completionValue(
  path: string,
  isAtPrefix: boolean,
  isQuoted: boolean,
): string {
  const at = isAtPrefix ? "@" : "";
  return isQuoted || autocompleteSeparatorRegex.test(path)
    ? `${at}"${path}"`
    : `${at}${path}`;
}

function expandHomePath(path: string): string {
  if (path === "~") return homedir();
  if (!path.startsWith("~/")) return path;
  const expanded = join(homedir(), path.slice(2));
  // Keep a trailing slash.
  return path.endsWith("/") && !expanded.endsWith("/")
    ? `${expanded}/`
    : expanded;
}

/** Completes slash commands, their arguments and file paths. */
export class CombinedAutocompleteProvider implements AutocompleteProvider {
  constructor(
    private commands: (SlashCommand | AutocompleteItem)[] = [],
    private basePath: string,
  ) {}

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const before = (lines[cursorLine] || "").slice(0, cursorCol);
    // "@" references are searched by FileAutocompleteProvider.
    if (this.extractAtPrefix(before)) return null;
    const commandText = before.trimStart();
    if (!options.force && commandText.startsWith("/")) {
      const space = commandText.indexOf(" ");
      if (space === -1) return this.commandSuggestions(commandText);
      const name = commandText.slice(1, space);
      const argument = commandText.slice(space + 1);
      const command = this.commands.find(
        (cmd) => ("name" in cmd ? cmd.name : cmd.value) === name,
      );
      if (!command || !("getArgumentCompletions" in command)) return null;
      const items = await command.getArgumentCompletions?.(argument);
      return Array.isArray(items) && items.length > 0
        ? { items, prefix: argument }
        : null;
    }
    const pathPrefix = this.extractPathPrefix(before, options.force ?? false);
    if (pathPrefix === null) return null;
    const items = this.getFileSuggestions(pathPrefix);
    return items.length > 0 ? { items, prefix: pathPrefix } : null;
  }

  private commandSuggestions(
    commandText: string,
  ): AutocompleteSuggestions | null {
    const query = commandText.slice(1);
    const items = this.commands.map((cmd) => {
      const hint =
        "argumentHint" in cmd && cmd.argumentHint ? cmd.argumentHint : "";
      const desc = cmd.description ?? "";
      const name = "name" in cmd ? cmd.name : cmd.value;
      return {
        name,
        description: (hint ? (desc ? `${hint} — ${desc}` : hint) : desc) || undefined,
      };
    });
    // Skills match by their bare name first, then by "skill:name".
    const bare = fuzzyFilter(items, query, (item) =>
      item.name.startsWith("skill:") ? item.name.slice(6) : item.name,
    );
    const matched = new Set(bare);
    const fullOnly = fuzzyFilter(
      items.filter(
        (item) => item.name.startsWith("skill:") && !matched.has(item),
      ),
      query,
      (item) => item.name,
    );
    const filtered = [...bare, ...fullOnly].map((item) => ({
      value: item.name,
      label: item.name,
      ...(item.description && { description: item.description }),
    }));
    return filtered.length > 0
      ? { items: filtered, prefix: commandText }
      : null;
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): CompletionResult {
    const line = lines[cursorLine] || "";
    const beforePrefix = line.slice(0, cursorCol - prefix.length);
    let after = line.slice(cursorCol);
    // A completed quoted value closes the quote already after the cursor.
    if (
      (prefix.startsWith('"') || prefix.startsWith('@"')) &&
      item.value.endsWith('"') &&
      after.startsWith('"')
    )
      after = after.slice(1);
    let text: string;
    let cursor: number;
    if (
      prefix.startsWith("/") &&
      beforePrefix.trim() === "" &&
      !prefix.slice(1).includes("/")
    ) {
      // A command name at the start of the line, not a path.
      text = `${beforePrefix}/${item.value} ${after}`;
      cursor = beforePrefix.length + item.value.length + 2;
    } else {
      const isDirectory = item.label.endsWith("/");
      // Inside a directory's closing quote, so completion can continue.
      const offset =
        isDirectory && item.value.endsWith('"')
          ? item.value.length - 1
          : item.value.length;
      // Attachments get a space after files, none after directories.
      const suffix = prefix.startsWith("@") && !isDirectory ? " " : "";
      text = beforePrefix + item.value + suffix + after;
      cursor = beforePrefix.length + offset + suffix.length;
    }
    const next = lines.slice();
    next[cursorLine] = text;
    return { lines: next, cursorLine, cursorCol: cursor };
  }

  private extractAtPrefix(text: string): string | null {
    const quoted = extractQuotedPrefix(text);
    if (quoted?.startsWith('@"')) return quoted;
    const token = this.lastToken(text);
    return token.startsWith("@") ? token : null;
  }

  private lastToken(text: string): string {
    const delimiter = findLastDelimiter(text);
    return stripLeadingWrappers(
      delimiter === -1 ? text : text.slice(delimiter + 1),
    );
  }

  private extractPathPrefix(text: string, force: boolean): string | null {
    const quoted = extractQuotedPrefix(text);
    if (quoted) return quoted;
    const prefix = this.lastToken(text);
    // Tab always completes; typing only where a path is evident.
    if (force) return prefix;
    if (prefix.includes("/") || prefix.startsWith(".") || prefix.startsWith("~/"))
      return prefix;
    // An empty prefix after whitespace or CJK punctuation, not on empty text.
    return prefix === "" && text !== "" && tokenStartRegex.test(text)
      ? prefix
      : null;
  }

  /** Entries of the directory the prefix names, directories first. */
  private getFileSuggestions(prefix: string): AutocompleteItem[] {
    try {
      const { rawPrefix, isAtPrefix, isQuoted } = parsePathPrefix(prefix);
      const expanded = rawPrefix.startsWith("~")
        ? expandHomePath(rawPrefix)
        : rawPrefix;
      const absolute = rawPrefix.startsWith("~") || expanded.startsWith("/");
      const whole =
        rawPrefix === "" ||
        rawPrefix === "./" ||
        rawPrefix === "../" ||
        rawPrefix === "~" ||
        rawPrefix === "~/" ||
        rawPrefix === "/" ||
        rawPrefix.endsWith("/");
      const dir = whole ? expanded : dirname(expanded);
      const searchDir = absolute ? dir : join(this.basePath, dir);
      const searchPrefix = whole ? "" : basename(expanded).toLowerCase();
      const suggestions: AutocompleteItem[] = [];
      for (const entry of readdirSync(searchDir, { withFileTypes: true })) {
        const name = entry.name;
        if (!name.toLowerCase().startsWith(searchPrefix)) continue;
        let isDirectory = entry.isDirectory();
        if (!isDirectory && entry.isSymbolicLink())
          try {
            isDirectory = statSync(join(searchDir, name)).isDirectory();
          } catch {
            // A broken link or unreadable target counts as a file.
          }
        const path = toDisplayPath(this.displayPath(rawPrefix, name));
        suggestions.push({
          value: completionValue(
            isDirectory ? `${path}/` : path,
            isAtPrefix,
            isQuoted,
          ),
          label: name + (isDirectory ? "/" : ""),
        });
      }
      return suggestions.sort((a, b) => {
        const aDir = a.label.endsWith("/");
        const bDir = b.label.endsWith("/");
        return aDir === bDir ? a.label.localeCompare(b.label) : aDir ? -1 : 1;
      });
    } catch {
      // The directory is missing or unreadable.
      return [];
    }
  }

  /** The path to insert for `name`, keeping the prefix's form (~/, ./, /). */
  private displayPath(prefix: string, name: string): string {
    if (prefix.endsWith("/")) return prefix + name;
    if (!prefix.includes("/") && !prefix.includes("\\"))
      return prefix.startsWith("~") ? `~/${name}` : name;
    if (prefix.startsWith("~/")) {
      const dir = dirname(prefix.slice(2));
      return `~/${dir === "." ? name : join(dir, name)}`;
    }
    if (prefix.startsWith("/")) {
      const dir = dirname(prefix);
      return dir === "/" ? `/${name}` : `${dir}/${name}`;
    }
    const path = join(dirname(prefix), name);
    // join drops a leading ./
    return prefix.startsWith("./") && !path.startsWith("./")
      ? `./${path}`
      : path;
  }

  shouldTriggerFileCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
  ): boolean {
    // Not while typing a slash command name.
    const before = (lines[cursorLine] || "").slice(0, cursorCol).trim();
    return !(before.startsWith("/") && !before.includes(" "));
  }
}
