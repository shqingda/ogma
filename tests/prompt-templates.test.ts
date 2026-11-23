import { afterEach, expect, it } from "vitest";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  expandTemplate,
  parseTemplate,
  splitArguments,
} from "../packages/runtime/src/prompt-templates.ts";
import {
  expandPromptCommand,
  promptCompletions,
} from "../packages/cli/src/prompt-commands.ts";

const cleanup: string[] = [];
afterEach(async () => {
  for (const path of cleanup.splice(0))
    await rm(path, { recursive: true, force: true });
});

it("fills $ARGUMENTS and $1–$9, and appends arguments a template does not use", () => {
  expect(splitArguments(`fix "the login" page\\ two 'a b'`)).toEqual([
    "fix",
    "the login",
    "page two",
    "a b",
  ]);
  expect(expandTemplate("Review $1 against $2.", "src/a.ts main")).toBe(
    "Review src/a.ts against main.",
  );
  expect(expandTemplate("All: $ARGUMENTS; first $1; none $3", "x y")).toBe(
    "All: x y; first x; none ",
  );
  expect(expandTemplate("Explain the code.", "carefully")).toBe(
    "Explain the code.\n\ncarefully",
  );
  expect(expandTemplate("Price is $10", "")).toBe("Price is $10");
  expect(
    parseTemplate(
      '---\ndescription: "Write tests"\nargument-hint: FILE\n---\nWrite tests for $1.\n',
    ),
  ).toEqual({
    description: "Write tests",
    argumentHint: "FILE",
    body: "Write tests for $1.",
  });
  expect(parseTemplate("# Summarize\nSummarize the diff.").description).toBe(
    "Summarize",
  );
});

it("loads user and project templates, lets the project override, and never shadows built-ins", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ogma-prompts-")));
  cleanup.push(root);
  const home = join(root, "home");
  const cwd = join(root, "work");
  await mkdir(join(home, "prompts"), { recursive: true });
  await mkdir(join(cwd, ".ogma", "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "tests.md"), "User tests for $1");
  await writeFile(join(home, "prompts", "only-user.md"), "Only user");
  await writeFile(
    join(cwd, ".ogma", "prompts", "tests.md"),
    "---\ndescription: Project tests\n---\nProject tests for $ARGUMENTS",
  );
  await writeFile(join(cwd, ".ogma", "prompts", "model.md"), "Shadow");
  await writeFile(join(cwd, ".ogma", "prompts", "bad name.md"), "Bad");
  await writeFile(join(root, "secret.md"), "outside");
  await symlink(
    join(root, "secret.md"),
    join(cwd, ".ogma", "prompts", "escape.md"),
  );
  expect(await expandPromptCommand(home, cwd, "tests", "a.ts b.ts")).toBe(
    "Project tests for a.ts b.ts",
  );
  expect(await expandPromptCommand(home, cwd, "only-user", "")).toBe(
    "Only user",
  );
  for (const name of ["model", "escape", "missing"])
    expect(await expandPromptCommand(home, cwd, name, "")).toBeUndefined();
  const { commands, notice } = await promptCompletions(home, cwd);
  expect(commands.map((c) => c.name)).toEqual(["only-user", "tests"]);
  expect(commands.find((c) => c.name === "tests")?.description).toBe(
    "Project tests",
  );
  expect(notice).toContain("/model is a built-in command");
  expect(notice).toContain("bad name.md");
  expect(notice).toContain("escape.md");
  // No folders at all is not a problem.
  expect(
    await promptCompletions(join(root, "none"), join(root, "none")),
  ).toEqual({ commands: [], notice: undefined });
});
