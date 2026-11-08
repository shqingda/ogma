import { expect, it } from "vitest";
import {
  commandCompletions,
  commandHelp,
  parseCommand,
} from "../packages/tui/src/commands.ts";

it("keeps completion and help on the same per-mode list", () => {
  for (const mode of ["native", "attached", "pi"] as const) {
    const help = commandHelp(mode);
    for (const { name } of commandCompletions(mode))
      expect(help).toContain(`/${name}`);
  }
  expect(commandHelp("native")).toContain("/questions");
  expect(commandHelp("attached")).not.toContain("/questions");
  expect(commandHelp("attached")).toContain("/delete");
  expect(commandHelp("pi")).not.toContain("/sessions");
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
});
