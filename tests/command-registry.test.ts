import { expect, it } from "vitest";
import {
  commandCompletions,
  commandHelp,
  commandNames,
  parseCommand,
} from "../packages/tui/src/commands.ts";

it("keeps completion and help on the same per-mode list", () => {
  for (const mode of ["native", "attached"] as const) {
    const help = commandHelp(mode);
    for (const { name } of commandCompletions(mode))
      expect(help).toContain(`/${name}`);
    expect(help).not.toContain("/follow");
    expect(commandNames(mode)).not.toContain("follow");
    expect(commandCompletions(mode).map((c) => c.name)).not.toContain(
      "follow",
    );
    expect(commandCompletions(mode).map((c) => c.name)).not.toContain(
      "steer",
    );
    expect(commandNames(mode)).toContain("steer");
    expect(help).toContain("/steer");
  }
  expect(commandHelp("native")).toContain("/questions");
  expect(commandNames("native")).toContain("questions");
  expect(commandCompletions("native").map((c) => c.name)).not.toContain(
    "questions",
  );
  expect(commandHelp("attached")).not.toContain("/questions");
  expect(commandHelp("attached")).toContain("/delete");
  expect(commandCompletions("native").map((c) => c.name)).not.toContain(
    "login",
  );
});

it("parses names and arguments without the slash", () => {
  expect(parseCommand("/model  demo/fast ")).toEqual({
    name: "model",
    arg: "demo/fast",
  });
  expect(parseCommand("/help")).toEqual({ name: "help", arg: "" });
  expect(parseCommand("/clear")).toEqual({ name: "new", arg: "" });
});
