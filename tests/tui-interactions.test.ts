import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { FileAutocompleteProvider } from "../packages/tui/src/file-autocomplete.ts";
import { parseFileReferences } from "../packages/core/src/file-references.ts";
import { TuiAltScreen, type Terminal } from "../packages/tui/src/kernel.ts";
import { ModelPanel } from "../packages/tui/src/model-panel.ts";
import { openGeneralSettings } from "../packages/tui/src/general-settings.ts";
import {
  defaultTuiPreferences,
  type TuiPreferences,
} from "../packages/tui/src/preferences.ts";
import { OgmaView } from "../packages/tui/src/index.ts";
import { isLightScheme, setColorScheme } from "../packages/tui/src/theme.ts";
import { openModelPicker } from "../packages/tui/src/model-picker.ts";
import { openModelControl } from "../packages/tui/src/model-settings.ts";
import { openSessions } from "../packages/tui/src/sessions.ts";
import type { ProviderCatalog } from "../packages/provider/src/catalog.ts";
import type {
  AgentEvent,
  ModelSelection,
  Session,
} from "../packages/core/src/types.ts";

const terminalStub: Terminal = {
  rows: 18,
  columns: 36,
  kittyProtocolActive: false,
  start() {},
  stop() {},
  async drainInput() {},
  write() {},
  moveBy() {},
  hideCursor() {},
  showCursor() {},
  clearLine() {},
  clearFromCursor() {},
  clearScreen() {},
  setTitle() {},
  setProgress() {},
  setProgramStatus() {},
};

function shortcutFixture() {
  const abort = new AbortController();
  const watchers = new Set<() => void>();
  const panel = new ModelPanel(abort.signal, () => {
    for (const watch of watchers) watch();
  });
  const screen = () => stripVTControlCharacters(panel.render(100).join("\n"));
  const waitFor = (pattern: RegExp) =>
    new Promise<void>((done, reject) => {
      const check = () => {
        if (!pattern.test(screen())) return;
        clearTimeout(timer);
        watchers.delete(check);
        done();
      };
      const timer = setTimeout(() => {
        watchers.delete(check);
        reject(Error(`Picker did not update: ${pattern}\n${screen()}`));
      }, 1000);
      watchers.add(check);
      check();
    });
  const setError = vi.fn();
  const view = {
    openModelPanel: () => ({ panel, signal: abort.signal, close: () => {} }),
    notice: vi.fn(),
    setError,
  } as unknown as OgmaView;
  return { abort, panel, screen, waitFor, view, setError };
}

function interactionView(
  onPrompt: (text: string) => Promise<void> = async () => {},
  onDraftChange?: (text: string) => void,
  preparePrompt?: (
    text: string,
    signal: AbortSignal,
  ) => Promise<{ text: string }>,
  cwd = "/tmp",
  detachOnCtrlD = false,
  extra: Partial<ConstructorParameters<typeof OgmaView>[1]> = {},
) {
  const tui = new TuiAltScreen({ ...terminalStub });
  vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  let input!: (data: string) => unknown;
  vi.spyOn(tui, "addInputListener").mockImplementation((listener) => {
    input = listener;
    return () => {};
  });
  const focus = vi.spyOn(tui, "setFocus");
  const exit = vi.fn();
  const view = new OgmaView(tui, {
    cwd,
    detachOnCtrlD,
    model: "fixture",
    onPrompt,
    onDraftChange,
    preparePrompt,
    onCommand: async () => {},
    onExit: exit,
    ...extra,
  });
  const event = (type: string, data: Record<string, unknown> = {}) =>
    view.event({
      type,
      data,
      sessionId: "fixture",
      seq: 1,
      timestamp: 1,
    } satisfies AgentEvent);
  tui.setFocus(view.editor);
  return { view, input: (data: string) => input(data), focus, event, exit };
}

it.each([false, true])(
  "Ctrl+D respects panel shortcuts before exiting (attached=%s)",
  (attached) => {
    const prompt = vi.fn(async () => {});
    const { view, input, exit } = interactionView(
      prompt,
      undefined,
      undefined,
      "/tmp",
      attached,
    );
    try {
      const text = "未发送草稿 😀\n第二行";
      view.editor.setText(text);
      const panel = view.openModelPanel();
      expect(input("\x04")).toBeUndefined();
      expect(exit).not.toHaveBeenCalled();
      panel.close();
      // Before the end of a draft, Ctrl+D is the editor's delete-forward.
      view.editor.handleInput("\x1b[H");
      expect(input("\x04")).toBeUndefined();
      expect(exit).not.toHaveBeenCalled();
      // At the end it exits on a second press and keeps the draft.
      view.editor.handleInput("\x1b[F");
      view.editor.setText(text);
      expect(input("\x04")).toEqual({ consume: true });
      expect(exit).not.toHaveBeenCalled();
      expect(view.editor.getHint()).toContain("Draft is kept");
      expect(input("\x04")).toEqual({ consume: true });
      expect(exit).toHaveBeenCalledTimes(1);
      expect(view.editor.getExpandedText()).toBe(text);
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      view.dispose();
    }
  },
);

it("keeps attachment input and draft on preparation failure without dispatching", async () => {
  const prompt = vi.fn(async () => {});
  const saved = vi.fn();
  const { view } = interactionView(prompt, saved, async () => {
    throw Error("File does not exist");
  });
  try {
    view.editor.setText("Review @missing.ts");
    view.editor.handleInput("\r");
    await vi.waitFor(() =>
      expect(view.inputError.render(100).join("\n")).toContain(
        "File does not exist",
      ),
    );
    expect(view.editor.getExpandedText()).toBe("Review @missing.ts");
    expect(saved).toHaveBeenLastCalledWith("Review @missing.ts");
    expect(prompt).not.toHaveBeenCalled();
    expect(view.editor.disableSubmit).toBe(false);
  } finally {
    view.dispose();
  }
});

it("restores sendable image references after a rejected prompt", async () => {
  const send = vi.fn(async (_text: string) => {});
  send.mockRejectedValueOnce(Error("Prompt queue is full"));
  const saved = vi.fn();
  const { view } = interactionView(send, saved);
  try {
    const prompt = 'Review @"diagram.png"';
    view.editor.setText(prompt);
    view.editor.handleInput("\r");
    await vi.waitFor(() => expect(saved).toHaveBeenLastCalledWith(prompt));
    expect(view.editor.getExpandedText()).toBe("Review [Image #1]");
    view.editor.handleInput("\r");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([text]) => text)).toEqual([prompt, prompt]);
  } finally {
    view.dispose();
  }
});

it("cancels attachment preparation while retaining the input, even if the loader returns late", async () => {
  const prompt = vi.fn(async () => {});
  let release!: () => void;
  const { view, input } = interactionView(prompt, undefined, async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { text: "prepared" };
  });
  try {
    view.editor.setText("Review @large.ts");
    view.editor.handleInput("\r");
    expect(view.editor.getExpandedText()).toBe("Review @large.ts");
    expect(view.editor.disableSubmit).toBe(true);
    expect(input("x")).toEqual({ consume: true });
    input("\x03");
    release();
    await vi.waitFor(() => expect(view.editor.disableSubmit).toBe(false));
    expect(prompt).not.toHaveBeenCalled();
    expect(view.editor.getExpandedText()).toBe("Review @large.ts");
  } finally {
    view.dispose();
  }
});

it("autosaves expanded paste text", () => {
  const saved = vi.fn();
  const { view } = interactionView(async () => {}, saved);
  try {
    const draft = "line of pasted content\n".repeat(30);
    view.editor.handleInput("\x1b[200~" + draft + "\x1b[201~");
    expect(saved).toHaveBeenLastCalledWith(draft);
  } finally {
    view.dispose();
  }
});

describe("TUI immediate cancellation feedback", () => {
  it.each(["\x1b", "\x03"])(
    "restores input immediately when cancelling a loading panel with %j",
    (key) => {
      const fixture = interactionView();
      try {
        fixture.view.editor.setText("草稿🙂");
        const first = fixture.view.openModelPanel();
        first.panel.progress("Loading providers…");
        fixture.input(key);
        expect(first.signal.aborted).toBe(true);
        expect(fixture.focus).toHaveBeenLastCalledWith(fixture.view.editor);
        expect(fixture.view.modelSlot.children).toHaveLength(0);
        expect(fixture.view.editor.getText()).toBe("草稿🙂");
        const next = fixture.view.openModelPanel();
        next.panel.progress("New panel");
        first.close();
        expect(next.signal.aborted).toBe(false);
        expect(fixture.view.modelSlot.children).toHaveLength(1);
        next.close();
      } finally {
        fixture.view.dispose();
      }
    },
  );

  it("keeps cancellation quiet while showing actual prompt errors", async () => {
    for (const error of [
      new DOMException("Cancelled", "AbortError"),
      Error("Provider unavailable"),
    ]) {
      const fixture = interactionView(async () => {
        throw error;
      });
      try {
        fixture.view.editor.onSubmit?.("Task");
        await Promise.resolve();
        const screen = stripVTControlCharacters(
          fixture.view.inputError.render(36).join("\n"),
        ).trim();
        expect(screen).toBe(
          error.name === "AbortError" ? "" : "Error: Provider unavailable",
        );
      } finally {
        fixture.view.dispose();
      }
    }
  });
});

describe("TUI shortcut capabilities", () => {
  it("saves the chosen model as the default and ignores Ctrl+S", async () => {
    const fixture = shortcutFixture();
    const { panel, screen, waitFor, view } = fixture;
    const login = vi.fn(async () => {});
    const select = vi.fn(async () => {});
    const catalog = {
      providers: async () => [
        {
          id: "demo",
          name: "Demo",
          configured: login.mock.calls.length > 0,
          methods: [{ id: "api_key", label: "API key" }],
        },
      ],
      login,
      refresh: async () => undefined,
      available: async () => [
        { provider: "demo", id: "model", name: "Demo model" },
      ],
    } as unknown as ProviderCatalog;
    const work = openModelPicker(view, catalog, select, true);
    try {
      await waitFor(/Select provider to configure/);
      expect(screen()).not.toContain("Ctrl+S");
      panel.handleInput("\x13");
      await Promise.resolve();
      expect(screen()).toContain("Select provider to configure");
      panel.handleInput("\r");
      await waitFor(/Select authentication method/);
      expect(screen()).not.toContain("Ctrl+S");
      panel.handleInput("\x13");
      await Promise.resolve();
      expect(login).not.toHaveBeenCalled();
      expect(screen()).toContain("Select authentication method");
      panel.handleInput("\r");
      await waitFor(/Select model/);
      expect(login).toHaveBeenCalledOnce();
      // Enter on a model also saves it for new sessions; Ctrl+S does nothing.
      expect(screen()).not.toContain("Ctrl+S");
      expect(screen()).toContain("Select as default");
      panel.handleInput("\x13");
      await Promise.resolve();
      expect(select).not.toHaveBeenCalled();
      panel.handleInput("\r");
      await work;
      expect(select).toHaveBeenCalledExactlyOnceWith("demo", "model", true);
      expect(fixture.setError).not.toHaveBeenCalled();
    } finally {
      fixture.abort.abort();
      await work;
    }
  });

  it("enables active plus default saving only in the active model setting scope", async () => {
    const active: ModelSelection = {
      provider: "demo",
      model: "active",
      settings: { reasoning: "high" },
    };
    const defaults: ModelSelection = {
      provider: "demo",
      model: "default",
      settings: { reasoning: "high" },
    };
    const catalog = {
      capabilities: async () => ({ reasoning: ["low", "high"] }),
    } as unknown as ProviderCatalog;
    for (const scope of ["active", "default"] as const) {
      const fixture = shortcutFixture();
      const apply = vi.fn(async () => {});
      const save = vi.fn(async () => {});
      const work = openModelControl(
        fixture.view,
        catalog,
        "thinking",
        active,
        defaults,
        apply,
        save,
        scope,
      );
      try {
        await fixture.waitFor(new RegExp(`/thinking · ${scope}`));
        if (scope === "active") {
          for (let i = 0; i < 3; i++) fixture.panel.handleInput("\x1b[B");
          expect(fixture.screen()).not.toContain("Ctrl+S");
          expect(fixture.screen()).toContain("Switch scope ↵");
          fixture.panel.handleInput("\x13");
          await Promise.resolve();
          expect(apply).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
          for (let i = 0; i < 3; i++) fixture.panel.handleInput("\x1b[A");
        }
        fixture.panel.handleInput("\x1b[B");
        if (scope === "active") {
          expect(fixture.screen()).toContain("Save default Ctrl+S");
          fixture.panel.handleInput("\x13");
        } else {
          expect(fixture.screen()).not.toContain("Ctrl+S");
          fixture.panel.handleInput("\x13");
          await Promise.resolve();
          expect(apply).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
          fixture.panel.handleInput("\r");
        }
        await work;
        expect(save).toHaveBeenCalledExactlyOnceWith(
          {
            ...(scope === "active" ? active : defaults),
            settings: { reasoning: "low" },
          },
          scope,
        );
        if (scope === "active")
          expect(apply).toHaveBeenCalledExactlyOnceWith({ reasoning: "low" });
        else expect(apply).not.toHaveBeenCalled();
        expect(fixture.setError).not.toHaveBeenCalled();
      } finally {
        fixture.abort.abort();
        await work;
      }
    }
  });
});

describe("TUI interaction fixes", () => {
  it("finishes a cancelled picker when model loading completes", async () => {
    const fixture = shortcutFixture();
    let finishLoading!: (
      models: Array<{ provider: string; id: string; name: string }>,
    ) => void;
    const loading = new Promise<
      Array<{ provider: string; id: string; name: string }>
    >((resolve) => {
      finishLoading = resolve;
    });
    const close = vi.fn();
    fixture.view.openModelPanel = () => ({
      panel: fixture.panel,
      signal: fixture.abort.signal,
      close,
    });
    const catalog = {
      available: () => loading,
      providers: async () => [
        { id: "demo", name: "Demo", configured: true, methods: [] },
      ],
    } as unknown as ProviderCatalog;
    const select = vi.fn();
    const work = openModelPicker(fixture.view, catalog, select);
    fixture.abort.abort();
    finishLoading([{ provider: "demo", id: "offline", name: "Offline" }]);
    await work;
    expect(close).toHaveBeenCalledOnce();
    expect(select).not.toHaveBeenCalled();
    expect(fixture.setError).not.toHaveBeenCalled();
  });

  it("refuses selection and text prompts after cancellation", () => {
    const fixture = shortcutFixture();
    fixture.abort.abort();
    expect(() => fixture.panel.choose("Closed", [])).toThrow();
    expect(() => fixture.panel.prompt("Closed")).toThrow();
  });

  it("ignores destructive shortcuts on session pagination rows", async () => {
    const fixture = shortcutFixture();
    const rows = Array.from({ length: 51 }, (_, i) => ({
      id: String(i),
      title: `Session ${i}`,
      cwd: "/tmp",
      createdAt: i,
    })) satisfies Session[];
    const list = vi.fn(async (offset: number) => (offset ? [rows[50]!] : rows));
    const remove = vi.fn(async () => undefined);
    const rename = vi.fn(async () => {});
    const resume = vi.fn(async () => {});
    const work = openSessions(
      fixture.view,
      () => "0",
      list,
      resume,
      remove,
      rename,
    );
    try {
      await fixture.waitFor(/Sessions · page 1/);
      for (let index = 0; index < 50; index++)
        fixture.panel.handleInput("\x1b[B");
      expect(fixture.screen()).toContain("Next page ↵");
      expect(fixture.screen()).not.toMatch(/delete|rename/i);
      fixture.panel.handleInput("\x04");
      fixture.panel.handleInput("\x12");
      await Promise.resolve();
      expect(list).toHaveBeenCalledTimes(1);
      fixture.panel.handleInput("\r");
      await fixture.waitFor(/Sessions · page 2/);
      expect(fixture.screen()).toContain("Resume ↵");
      expect(fixture.screen()).toMatch(/delete/i);
      expect(fixture.screen()).toMatch(/rename/i);
      fixture.panel.handleInput("\r");
      await work;
      expect(resume).toHaveBeenCalledWith("50");
      expect(remove).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
    } finally {
      fixture.abort.abort();
      await work;
    }
  });

  it("finds visible names and descriptions without changing the returned ID", async () => {
    for (const query of ["数据库", "INVESTIGATION", "opaque-b"]) {
      const panel = new ModelPanel(new AbortController().signal, () => {});
      const choice = panel.choose(
        "Sessions",
        [
          { value: "opaque-a", label: "Other task", description: "Finished" },
          {
            value: "opaque-b",
            label: "数据库调查",
            description: "Investigation",
          },
        ],
        "",
        undefined,
        { search: true, emptyMessage: "No matching sessions" },
      );
      panel.handleInput(query);
      expect(stripVTControlCharacters(panel.render(100).join("\n"))).toContain(
        "→ 数据库调查",
      );
      panel.handleInput("\r");
      expect((await choice).value).toBe("opaque-b");
    }
    const abort = new AbortController();
    const panel = new ModelPanel(abort.signal, () => {});
    const choice = panel.choose(
      "Sessions",
      [{ value: "id", label: "Task" }],
      "",
      undefined,
      { search: true, emptyMessage: "No matching sessions" },
    );
    const cancelled = choice.catch(() => {});
    panel.handleInput("missing");
    expect(panel.render(100).join("\n")).toContain("No matching sessions");
    panel.handleInput("\x15");
    panel.handleInput("\r");
    expect((await choice).value).toBe("id");
    abort.abort();
    await cancelled;
  });

  it("keeps the setting selected for consecutive toggles in a menu without search", async () => {
    const abort = new AbortController();
    const watchers = new Set<() => void>();
    const panel = new ModelPanel(abort.signal, () => {
      for (const watch of watchers) watch();
    });
    const waitFor = (pattern: RegExp) =>
      new Promise<void>((done, reject) => {
        const check = () => {
          if (
            !pattern.test(
              stripVTControlCharacters(panel.render(100).join("\n")),
            )
          )
            return;
          clearTimeout(timer);
          watchers.delete(check);
          done();
        };
        const timer = setTimeout(() => {
          watchers.delete(check);
          reject(Error(`Settings did not update: ${pattern}`));
        }, 1000);
        watchers.add(check);
        check();
      });
    const saved: TuiPreferences[] = [];
    const view = {
      openModelPanel: () => ({ panel, signal: abort.signal, close: () => {} }),
      setError: (text: string) => {
        throw Error(text);
      },
    } as unknown as OgmaView;
    const work = openGeneralSettings(
      view,
      defaultTuiPreferences,
      async (next) => {
        saved.push(next);
      },
    );
    try {
      expect(panel.render(100).join("\n")).not.toContain("Search…");
      for (let i = 0; i < 3; i++) panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      await waitFor(/→ Attention bell[^\n]*On/);
      panel.handleInput("\r");
      await waitFor(/→ Attention bell[^\n]*Off/);
      expect(saved.map((next) => next.completionBell)).toEqual([true, false]);
      expect(saved.every((next) => !next.showToolDetails)).toBe(true);
    } finally {
      abort.abort();
      await work;
    }
  });

  it("keeps the current permission mode visible when usage is hidden", () => {
    const tui = new TuiAltScreen({
      ...terminalStub,
      rows: 24,
      columns: 80,
    });
    vi.spyOn(tui, "requestRender").mockImplementation(() => {});
    const view = new OgmaView(tui, {
      cwd: "/tmp",
      model: "test",
      onPrompt: async () => {},
      onCommand: async () => {},
      onExit: () => {},
    });
    try {
      view.setStatus({ usage: { input: 12345, output: 6789, cost: 9 } });
      view.setPermissionLabel("Full Access");
      view.setPreferences({ ...defaultTuiPreferences, showUsage: false });
      const screen = stripVTControlCharacters(
        view.layout.render(80).join("\n"),
      );
      expect(screen).toContain("Full Access");
      expect(screen).not.toContain("↑12345");
      view.setPermissionLabel("Confirm actions");
      const updated = stripVTControlCharacters(
        view.layout.render(80).join("\n"),
      );
      expect(updated).toContain("Confirm");
      expect(updated).not.toContain("Full Access");
    } finally {
      view.dispose();
    }
  });
});

it("searches @ files fuzzily and accepts keyboard selection without submitting", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "ogma-complete-"));
  await writeFile(join(cwd, ".gitignore"), "ignored.txt\n");
  await writeFile(join(cwd, "ignored.txt"), "hidden");
  await writeFile(join(cwd, "alpha.txt"), "a");
  await writeFile(join(cwd, "beta.txt"), "b");
  await writeFile(join(cwd, "'report.txt"), "quoted filename");
  await writeFile(join(cwd, "@memo.txt"), "at-prefixed filename");
  await mkdir(join(cwd, "docs"));
  await writeFile(join(cwd, "docs", "read me.md"), "hello");
  const specialDirectory = 'quoted "docs"\\archive';
  const specialFile = `${specialDirectory}/read "me"\\notes.md`;
  await mkdir(join(cwd, specialDirectory));
  await writeFile(join(cwd, specialFile), "special path");
  const rgConfig = join(cwd, ".rgconfig");
  await writeFile(rgConfig, "--glob\n!alpha.txt\n--glob\n!docs/**\n");
  vi.stubEnv("RIPGREP_CONFIG_PATH", rgConfig);
  const prompt = vi.fn(async () => {});
  const { view } = interactionView(prompt, undefined, undefined, cwd);
  const screen = () =>
    stripVTControlCharacters(view.editor.render(100).join("\n"));
  try {
    const provider = new FileAutocompleteProvider([], cwd);
    const memo = await provider.getSuggestions(["@memo"], 0, 5, {
      signal: new AbortController().signal,
    });
    expect(parseFileReferences(memo!.items[0]!.value)).toEqual(["@memo.txt"]);
    expect(
      await provider.getSuggestions(["@ignored"], 0, 8, {
        signal: new AbortController().signal,
      }),
    ).toBeNull();
    view.editor.handleInput("@");
    await vi.waitFor(() => expect(screen()).toContain("alpha.txt"));
    view.editor.handleInput("\x1b[B");
    view.editor.handleInput("\t");
    expect(view.editor.getText()).not.toBe("@");
    expect(prompt).not.toHaveBeenCalled();
    view.editor.setText("");
    view.editor.handleInput("@docs/rdme");
    await vi.waitFor(() => expect(screen()).toContain("read me.md"));
    view.editor.handleInput("\r");
    expect(view.editor.getText()).toBe('@"docs/read me.md" ');
    expect(prompt).not.toHaveBeenCalled();
    view.editor.setText("");
    view.editor.handleInput("@report");
    await vi.waitFor(() => expect(screen()).toContain("'report.txt"));
    view.editor.handleInput("\r");
    expect(view.editor.getText()).toBe(`@"'report.txt" `);
    expect(prompt).not.toHaveBeenCalled();
    view.editor.setText("");
    view.editor.handleInput("@quoted");
    await vi.waitFor(() => expect(screen()).toContain(specialDirectory));
    view.editor.handleInput("\t");
    expect(view.editor.getText()).toBe(
      `@${JSON.stringify(specialDirectory + "/")}`,
    );
    view.editor.handleInput("rdme");
    view.editor.handleInput("\t");
    await vi.waitFor(() =>
      expect(view.editor.getText()).toBe(`@${JSON.stringify(specialFile)} `),
    );
    expect(prompt).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    view.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

it("yields execution management to a real approval without denying it or losing the draft", async () => {
  const { view, input } = interactionView();
  try {
    view.editor.setText("saved draft");
    const manager = view.openModelPanel({ yieldToApproval: true });
    const waiting = manager.panel
      .choose("Execution manager", [{ value: "close", label: "Close" }])
      .catch((error) => error.name);
    let decided = false;
    const approval = view
      .approve(
        {
          id: "approval",
          sessionId: "fixture",
          tool: "shell",
          reason: "Run a command",
          arguments: { command: "true" },
        },
        new AbortController().signal,
      )
      .then((value) => {
        decided = true;
        return value;
      });
    expect(manager.signal.aborted).toBe(true);
    expect(await waiting).toBe("AbortError");
    expect(decided).toBe(false);
    expect(view.editor.getText()).toBe("saved draft");
    // Esc in the first 500 ms is ignored unless the user has navigated.
    input("\x1b[B");
    input("\x1b");
    expect(await approval).toBe(false);
  } finally {
    view.dispose();
  }
});

it("lets structured questions replace execution management and preserves the editor draft", async () => {
  const { view } = interactionView();
  try {
    view.editor.setText("draft question");
    const manager = view.openModelPanel({ yieldToApproval: true });
    const questions = view.openModelPanel({ interruptYielding: true });
    expect(manager.signal.aborted).toBe(true);
    expect(questions.signal.aborted).toBe(false);
    questions.close();
    expect(view.editor.getText()).toBe("draft question");
  } finally {
    view.dispose();
  }
});

it("does not redraw an unchanged shared-host status during idle polling", () => {
  const tui = new TuiAltScreen(terminalStub);
  const render = vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  const view = new OgmaView(tui, {
    cwd: "/tmp",
    model: "shared host",
    onPrompt: async () => {},
    onCommand: async () => {},
    onExit: () => {},
  });
  try {
    view.setStatus({ connection: "connected", model: "shared host" });
    render.mockClear();
    for (let poll = 0; poll < 100; poll++)
      view.setStatus({ connection: "connected", model: "shared host" });
    expect(render).not.toHaveBeenCalled();
    view.setStatus({ connection: "disconnected" });
    expect(render).toHaveBeenCalledOnce();
    expect(
      stripVTControlCharacters(view.layout.render(100).join("\n")),
    ).toContain("Disconnected");
  } finally {
    view.dispose();
  }
});

it("clears the new-messages notice once the transcript is back at the end", () => {
  const { view, event } = interactionView();
  const layout = () => view.scroll.updateLayout(40, 10, () => {});
  const hint = () =>
    stripVTControlCharacters(view.historyHint.render(80)[0] ?? "");
  try {
    layout();
    view.scroll.scrollBy(-4);
    layout();
    event("text.delta", { text: "more" });
    expect(hint()).toContain("New messages available");
    view.scroll.scrollToEnd();
    layout();
    expect(hint()).toBe("");
  } finally {
    view.dispose();
  }
});

it.runIf(process.platform === "darwin")(
  "previews relative images from the session workspace",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ogma-preview-workspace-"));
    const { view } = interactionView(undefined, undefined, undefined, cwd);
    try {
      await writeFile(
        join(cwd, "shot.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      view.previewImage({ label: "Image #1", path: "shot.png" });
      await vi.waitFor(() => {
        const rendered = view.previewSlot.render(100).join("\n");
        const screen = stripVTControlCharacters(rendered);
        expect(screen).toContain("PNG · 1×1");
        expect(screen).toContain("Path: shot.png");
        expect(rendered).toMatch(/▀|\x1b_G/);
      });
    } finally {
      view.dispose();
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

it("keeps pasted images inline, deletes them whole and restores them with Ctrl+Z", () => {
  const drafts: string[] = [];
  const { view } = interactionView(undefined, (text) => drafts.push(text));
  const preview = vi.spyOn(view, "previewImage").mockImplementation(() => {});
  try {
    view.editor.handleInput("\x1b[200~look /tmp/a.png /tmp/b.png\x1b[201~");
    expect(view.editor.getText()).toBe("look [Image #1] [Image #2]");
    expect(drafts.at(-1)).toBe('look @"/tmp/a.png" @"/tmp/b.png"');
    // The composer has no separate chip row: the tokens sit on the text line.
    const rows = view.editor
      .render(60)
      .map((line) => stripVTControlCharacters(line));
    expect(rows.filter((line) => line.includes("[Image #")).length).toBe(1);
    view.editor.handleInput("\x7f");
    expect(view.editor.getText()).toBe("look [Image #1] ");
    expect(drafts.at(-1)).not.toContain("b.png");
    view.editor.handleInput("\x1a");
    expect(view.editor.getText()).toBe("look [Image #1] [Image #2]");
    expect(drafts.at(-1)).toContain("b.png");
    const row = view.editor
      .render(60)
      .findIndex((line) =>
        stripVTControlCharacters(line).includes("[Image #1]"),
      );
    const column = stripVTControlCharacters(
      view.editor.render(60)[row]!,
    ).indexOf("[Image #1]");
    view.editor.handleMouse({
      type: "click",
      button: "left",
      x: column + 2,
      y: row,
      width: 60,
      height: 10,
    } as never);
    expect(preview).toHaveBeenCalledWith({
      label: "Image #1",
      path: "/tmp/a.png",
    });
    view.editor.addToHistory("older prompt");
    view.editor.addToHistory('compare @"/tmp/b.png"');
    view.editor.setText("");
    view.editor.handleInput("\x1b[A");
    expect(view.editor.getText()).toBe('compare @"/tmp/b.png"');
    view.editor.handleInput("\x1b[A");
    expect(view.editor.getText()).toBe("older prompt");
    view.editor.handleInput("\x1b[B");
    expect(view.canonicalDraft()).toBe('compare @"/tmp/b.png"');
    view.editor.handleInput("\x1b[B");
    expect(view.editor.getText()).toBe("");
  } finally {
    view.dispose();
  }
});

it("follows terminal appearance changes and re-reads colors on focus", async () => {
  const { view, input } = interactionView();
  const raw = Object.getOwnPropertyDescriptor(process.stdin, "isRaw");
  Object.defineProperty(process.stdin, "isRaw", {
    value: true,
    configurable: true,
  });
  let report!: (scheme: "light" | "dark") => void;
  vi.spyOn(view.tui, "onTerminalColorSchemeChange").mockImplementation(
    (listener) => {
      report = listener;
      return () => {};
    },
  );
  const notify = vi
    .spyOn(view.tui, "setTerminalColorSchemeNotifications")
    .mockImplementation(() => {});
  const query = vi
    .spyOn(view.tui, "queryTerminalColors")
    .mockResolvedValue({ background: { r: 250, g: 250, b: 250 } } as never);
  const invalidate = vi.spyOn(view.content, "invalidate");
  try {
    view.startTheme();
    expect(notify).toHaveBeenCalledWith(true);
    await vi.waitFor(() => expect(isLightScheme()).toBe(true));
    invalidate.mockClear();
    report("dark");
    expect(isLightScheme()).toBe(false);
    expect(invalidate).toHaveBeenCalledOnce();
    input("\x1b[I");
    expect(query).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(isLightScheme()).toBe(true));
  } finally {
    if (raw) Object.defineProperty(process.stdin, "isRaw", raw);
    else delete (process.stdin as { isRaw?: boolean }).isRaw;
    setColorScheme(false);
    view.dispose();
  }
});

it("shows a return-to-end action while scrolled up and handles its click", () => {
  const { view } = interactionView();
  const layout = () => view.scroll.updateLayout(40, 10, () => {});
  try {
    layout();
    expect(view.scroll.isFollowingEnd).toBe(true);
    view.scroll.scrollBy(-4);
    layout();
    const row = view.scrollToEnd.render(36)[0]!;
    expect(stripVTControlCharacters(row).trim()).toBe("↓ PageDown");
    view.scrollToEnd.handleMouse({ type: "click" });
    expect(view.scroll.isFollowingEnd).toBe(true);
  } finally {
    view.dispose();
  }
});

it("reads earlier messages in place when the transcript reaches the top", async () => {
  const tui = new TuiAltScreen(terminalStub);
  vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  const message = (n: number) => ({
    role: "user" as const,
    text: `message ${n}`,
    timestamp: n,
  });
  const pages = [
    { messages: [21, 22].map(message), hasOlder: true, hasNewer: false },
    {
      messages: Array.from({ length: 20 }, (_, i) => message(i + 1)),
      hasOlder: false,
      hasNewer: false,
    },
  ];
  const onHistory = vi.fn(async () => pages[1]!);
  const view = new OgmaView(tui, {
    cwd: "/tmp",
    model: "test",
    onPrompt: async () => {},
    onCommand: async () => {},
    onExit: () => {},
    onHistory,
  });
  const text = () =>
    stripVTControlCharacters(view.content.render(80).join("\n"));
  try {
    view.showMessages(pages[0]!.messages, pages[0]!);
    view.scroll.updateLayout(30, 10, () => {});
    view.scroll.scrollToStart();
    view.scroll.updateLayout(30, 10, () => {});
    await vi.waitFor(() => expect(onHistory).toHaveBeenCalledWith("older"));
    await vi.waitFor(() => expect(text()).toMatch(/message 1 /));
    // Older lines go above; the newest are still loaded and in order.
    expect(text().indexOf("message 20")).toBeLessThan(
      text().indexOf("message 21"),
    );
    // The view keeps the same lines: it moves down by the added height.
    view.scroll.updateLayout(130, 10, () => {});
    expect(view.scroll.scrollTop).toBe(100);
    // No older page left: reaching the top again reads nothing.
    view.scroll.scrollToStart();
    view.scroll.updateLayout(130, 10, () => {});
    await new Promise((done) => setTimeout(done, 10));
    expect(onHistory).toHaveBeenCalledOnce();
  } finally {
    view.dispose();
  }
});

it("reads the page after an earlier page when the transcript reaches its end", async () => {
  const tui = new TuiAltScreen(terminalStub);
  vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  // A stored session of 60 messages, paged 20 at a time like messagePage.
  const stored = Array.from({ length: 60 }, (_, i) => ({
    seq: i + 1,
    message: { role: "user" as const, text: `message ${i + 1}`, timestamp: i },
  }));
  const page = (rows: typeof stored) => ({
    messages: rows.map((r) => r.message),
    seqs: rows.map((r) => r.seq),
    hasOlder: rows[0]!.seq > 1,
    hasNewer: rows.at(-1)!.seq < 60,
  });
  const onHistory = vi.fn(async (direction: string, anchor?: number) =>
    direction === "older"
      ? page(stored.filter((r) => r.seq < anchor!).slice(-20))
      : direction === "newer"
        ? page(stored.filter((r) => r.seq > anchor!).slice(0, 20))
        : page(stored.slice(-20)),
  );
  const view = new OgmaView(tui, {
    cwd: "/tmp",
    model: "test",
    onPrompt: async () => {},
    onCommand: async () => {},
    onExit: () => {},
    onHistory,
  });
  const numbers = () =>
    [
      ...stripVTControlCharacters(view.content.render(80).join("\n")).matchAll(
        /message (\d+)\b/g,
      ),
    ].map((m) => Number(m[1]));
  const height = () => view.content.render(80).length;
  const layout = () => {
    view.scroll.getContentWidth(80);
    view.scroll.updateLayout(height(), 10, () => {});
  };
  try {
    view.showMessages(
      page(stored.slice(-20)).messages,
      page(stored.slice(-20)),
    );
    layout();
    for (const before of [41, 21]) {
      view.scroll.scrollToStart();
      layout();
      await vi.waitFor(() =>
        expect(onHistory).toHaveBeenCalledWith("older", before),
      );
      await vi.waitFor(() => expect(numbers()[0]).toBe(before - 20));
      layout();
    }
    // Forty stay loaded: the newest were dropped, so there is a newer page.
    expect(numbers()).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    view.scroll.scrollToEnd();
    layout();
    await vi.waitFor(() => expect(onHistory).toHaveBeenCalledWith("newer", 40));
    await vi.waitFor(() => expect(numbers().at(-1)).toBe(60));
    // No message twice, in order; the oldest were dropped instead.
    expect(numbers()).toEqual(Array.from({ length: 40 }, (_, i) => i + 21));
    // The lines that were at the end stay in view instead of jumping to the new end.
    layout();
    expect(view.scroll.isFollowingEnd).toBe(false);
    const top = view.scroll.scrollTop;
    const lines = stripVTControlCharacters(
      view.content
        .render(80)
        .slice(top, top + 10)
        .join("\n"),
    );
    expect(lines).toContain("message 40");
    // At the latest page, reaching the end reads nothing more.
    view.scroll.scrollToEnd();
    layout();
    await new Promise((done) => setTimeout(done, 10));
    expect(onHistory).toHaveBeenCalledTimes(3);
  } finally {
    view.dispose();
  }
});

it("releases a hidden transcript but keeps the draft", () => {
  const tui = new TuiAltScreen(terminalStub);
  vi.spyOn(tui, "requestRender").mockImplementation(() => {});
  const view = new OgmaView(tui, {
    cwd: "/tmp",
    model: "test",
    onPrompt: async () => {},
    onCommand: async () => {},
    onExit: () => {},
  });
  const text = () =>
    stripVTControlCharacters(view.content.render(80).join("\n"));
  try {
    view.showMessages([{ role: "user", text: "kept in store", timestamp: 1 }]);
    view.editor.setText("unsent draft");
    view.setActive(true);
    expect(view.releaseTranscript()).toBe(false);
    view.setActive(false);
    expect(view.releaseTranscript()).toBe(true);
    expect(view.transcriptReleased).toBe(true);
    expect(text()).not.toContain("kept in store");
    expect(view.editor.getText()).toBe("unsent draft");
    view.showMessages([{ role: "user", text: "kept in store", timestamp: 1 }]);
    expect(view.transcriptReleased).toBe(false);
    expect(text()).toContain("kept in store");
  } finally {
    view.dispose();
  }
});

describe("exit and stop guards", () => {
  it("clears a draft on Ctrl+C, then exits only on a second press", () => {
    vi.useFakeTimers();
    const { view, input, exit } = interactionView();
    try {
      view.editor.setText("keep me");
      expect(input("\x03")).toEqual({ consume: true });
      expect(view.editor.getText()).toBe("");
      expect(exit).not.toHaveBeenCalled();
      // The clear is undoable.
      view.editor.handleInput("\x1a");
      expect(view.editor.getText()).toBe("keep me");
      view.editor.setText("");
      input("\x03");
      expect(exit).not.toHaveBeenCalled();
      expect(view.editor.getHint()).toContain("Ctrl+C again to exit");
      input("\x03");
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      view.dispose();
    }
  });

  it("forgets the first Ctrl+C after two seconds or another key", () => {
    vi.useFakeTimers();
    const { view, input, exit } = interactionView();
    try {
      input("\x03");
      vi.advanceTimersByTime(2100);
      expect(view.editor.getHint()).not.toContain("again to exit");
      input("\x03");
      input("x");
      input("\x03");
      expect(exit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      view.dispose();
    }
  });

  it("asks for a second Ctrl+D when an exit warning applies", () => {
    vi.useFakeTimers();
    const { view, input, exit } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      { exitWarning: () => "2 tasks keep running on the host" },
    );
    try {
      input("\x04");
      expect(exit).not.toHaveBeenCalled();
      expect(view.editor.getHint()).toContain(
        "2 tasks keep running on the host",
      );
      input("\x04");
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      view.dispose();
    }
  });

  it("adds a note to the second-press hint without asking for another press", () => {
    vi.useFakeTimers();
    const { view, input, exit } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      { exitNote: () => "1 task keeps running on the host" },
    );
    try {
      input("\x03");
      expect(view.editor.getHint()).toContain(
        "Ctrl+C again to exit · 1 task keeps running on the host",
      );
      input("\x03");
      expect(exit).toHaveBeenCalledTimes(1);
      // Ctrl+D on an empty composer still leaves at once.
      input("\x04");
      expect(exit).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      view.dispose();
    }
  });

  it("confirms in a panel before exiting would stop running tasks", async () => {
    type Panel = {
      render(w: number): string[];
      handleInput(data: string): void;
    };
    const { view, input, exit } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      { exitConfirmation: () => "Exiting stops 2 running tasks" },
    );
    const panel = () => (view as unknown as { modelPanel?: Panel }).modelPanel;
    const screen = () =>
      stripVTControlCharacters(panel()?.render(100).join("\n") ?? "");
    try {
      input("\x04");
      await vi.waitFor(() =>
        expect(screen()).toContain("Exiting stops 2 running tasks"),
      );
      // Esc keeps the tasks; nothing exits. Keys reach the view first.
      input("\x1b");
      await vi.waitFor(() => expect(panel()).toBeUndefined());
      expect(exit).not.toHaveBeenCalled();
      // Ctrl+C on an empty composer asks the same; Enter stops and exits.
      input("\x03");
      await vi.waitFor(() => expect(screen()).toContain("Stop and exit"));
      panel()!.handleInput("\r");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1));
    } finally {
      view.dispose();
    }
  });

  it("stops the run on Esc in the conversation", async () => {
    const cancel = vi.fn(async () => {});
    const { view, input, event } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      { onCancelRun: cancel },
    );
    try {
      event("run.start", { runId: "run-1" });
      expect(input("\x1b")).toEqual({ consume: true });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith("run-1"));
    } finally {
      view.dispose();
    }
  });
});

describe("unknown slash commands", () => {
  it("keeps the draft, suggests a command and sends it on a second Enter", async () => {
    const prompt = vi.fn(async (_text: string) => {});
    const command = vi.fn(async () => {});
    const { view } = interactionView(
      prompt,
      undefined,
      undefined,
      "/tmp",
      false,
      {
        onCommand: command,
      },
    );
    try {
      const notice = vi.spyOn(view, "notice");
      view.editor.onSubmit?.("/modle");
      expect(command).not.toHaveBeenCalled();
      expect(view.editor.getText()).toBe("/modle");
      expect(notice.mock.calls.at(-1)?.[0]).toContain("did you mean /model?");
      const path = "/Users/me/a.ts what is this";
      view.editor.setText(path);
      view.editor.onSubmit?.(path);
      expect(view.editor.getText()).toBe(path);
      view.editor.onSubmit?.(path);
      await vi.waitFor(() => expect(prompt).toHaveBeenCalled());
      expect(prompt.mock.calls[0]![0]).toBe(path);
      expect(command).not.toHaveBeenCalled();
    } finally {
      view.dispose();
    }
  });

  it("shows a usage hint plainly and gives the command back", async () => {
    const { view } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      {
        onCommand: async () => {
          throw Error("Use /rename TITLE");
        },
      },
    );
    try {
      const notice = vi.spyOn(view, "notice");
      view.editor.onSubmit?.("/rename");
      await vi.waitFor(() => expect(view.editor.getText()).toBe("/rename"));
      expect(notice).toHaveBeenCalledWith("Use /rename TITLE");
      expect(view.editor.getHint()).not.toContain("Failed");
    } finally {
      view.dispose();
    }
  });
});

describe("keys a Mac keyboard can reach", () => {
  it("adds Shift+PgUp/PgDn, Shift+↑/↓ and Alt+↑/↓ unless the user rebound them", async () => {
    const { getKeybindings } =
      await import("../packages/tui/src/input/keybindings.ts");
    const { view } = interactionView();
    try {
      const keys = getKeybindings();
      expect(keys.matches("\x1b[5;2~", "tui.altScreen.pageUp")).toBe(true);
      expect(keys.matches("\x1b[6;2~", "tui.altScreen.pageDown")).toBe(true);
      expect(keys.matches("\x1b[1;2A", "tui.altScreen.lineUp")).toBe(true);
      expect(keys.matches("\x1b[1;3A", "tui.altScreen.previousPrompt")).toBe(
        true,
      );
      expect(keys.matches("\x1b[5~", "tui.altScreen.pageUp")).toBe(true);
    } finally {
      view.dispose();
    }
  });

  it("searches the conversation with Ctrl+F only when the composer is empty", () => {
    const { view, input } = interactionView();
    try {
      const search = vi
        .spyOn(view.tui, "openSearch")
        .mockImplementation(() => {});
      view.editor.setText("text");
      expect(input("\x06")).toBeUndefined();
      expect(search).not.toHaveBeenCalled();
      view.editor.setText("");
      expect(input("\x06")).toEqual({ consume: true });
      expect(search).toHaveBeenCalledTimes(1);
    } finally {
      view.dispose();
    }
  });

  it("moves focus with Ctrl+T like F6", () => {
    const { view, input, focus } = interactionView();
    try {
      expect(input("\x14")).toEqual({ consume: true });
      expect(focus).toHaveBeenLastCalledWith(view.frame.tabBar);
    } finally {
      view.dispose();
    }
  });

  it("picks an earlier prompt with Ctrl+R and puts it in the composer", async () => {
    const { view, input } = interactionView();
    try {
      view.editor.addToHistory("first prompt");
      view.editor.addToHistory("second prompt");
      input("\x12");
      await vi.waitFor(() =>
        expect(
          stripVTControlCharacters(view.approvalSlot.render(80).join("\n")) +
            stripVTControlCharacters(
              (
                view as unknown as {
                  modelPanel: { render(w: number): string[] };
                }
              ).modelPanel
                .render(80)
                .join("\n"),
            ),
        ).toContain("first prompt"),
      );
      // The test's input hook stands in for the app; the open panel gets keys.
      const panel = (
        view as unknown as { modelPanel: { handleInput(data: string): void } }
      ).modelPanel;
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      await vi.waitFor(() =>
        expect(view.editor.getText()).toBe("first prompt"),
      );
    } finally {
      view.dispose();
    }
  });

  it("switches between Ask and Approve for me with Shift+Tab, never into Full Access", async () => {
    const command = vi.fn(async (_text: string) => {});
    const { view, input } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      {
        onCommand: command,
      },
    );
    try {
      view.setPermissionLabel("Ask for approval");
      input("\x1b[Z");
      await vi.waitFor(() =>
        expect(command).toHaveBeenLastCalledWith("/permissions auto"),
      );
      view.setPermissionLabel("Approve for me");
      input("\x1b[Z");
      await vi.waitFor(() =>
        expect(command).toHaveBeenLastCalledWith("/permissions ask"),
      );
      view.setPermissionLabel("Full Access");
      input("\x1b[Z");
      await Promise.resolve();
      expect(command).toHaveBeenCalledTimes(2);
    } finally {
      view.dispose();
    }
  });
});

describe("selection copy", () => {
  it("copies through pbcopy on a local Mac so a failed copy is reported", async () => {
    const { createTerminal } = await import("../packages/tui/src/index.ts");
    const ssh = {
      tty: process.env.SSH_TTY,
      connection: process.env.SSH_CONNECTION,
    };
    delete process.env.SSH_TTY;
    delete process.env.SSH_CONNECTION;
    try {
      const local = createTerminal() as unknown as {
        copySelection?: (text: string) => Promise<boolean | string>;
      };
      expect(!!local.copySelection).toBe(process.platform === "darwin");
      process.env.SSH_TTY = "/dev/ttys001";
      const remote = createTerminal() as unknown as { copySelection?: unknown };
      expect(remote.copySelection).toBeUndefined();
    } finally {
      if (ssh.tty === undefined) delete process.env.SSH_TTY;
      else process.env.SSH_TTY = ssh.tty;
      if (ssh.connection !== undefined)
        process.env.SSH_CONNECTION = ssh.connection;
    }
  });
});

describe("feedback while working", () => {
  it("says Sending… without attachments and counts seconds while working", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const { view, event } = interactionView(
      () => new Promise<void>((done) => (finish = done)),
    );
    try {
      view.editor.onSubmit?.("hello");
      expect(view.editor.render(80).join("\n")).toContain("Sending…");
      await vi.advanceTimersByTimeAsync(0);
      event("run.start", { runId: "r" });
      expect(view.editor.render(80)[0]).not.toMatch(/\d+s/);
      vi.advanceTimersByTime(3100);
      expect(stripVTControlCharacters(view.editor.render(80)[0]!)).toContain(
        "Working · 3s",
      );
      event("run.end", { status: "completed" });
      finish();
      expect(view.editor.render(80)[0]).not.toContain("3s");
    } finally {
      vi.useRealTimers();
      view.dispose();
    }
  });
});

it("tells the user what to do after a failed run", async () => {
  const { withNextStep } = await import("../packages/tui/src/index.ts");
  expect(withNextStep("Provider error (401): invalid api key")).toContain(
    "/model → Providers to sign in again",
  );
  expect(withNextStep("Provider error (529): overloaded")).toContain(
    "↑ then Enter retries",
  );
});

describe("work while a run is going", () => {
  const user = (text: string) => ({
    role: "user" as const,
    text,
    timestamp: 1,
  });
  const reply = (text: string) => ({
    role: "assistant" as const,
    text,
    timestamp: 1,
  });
  const shown = (view: OgmaView) =>
    stripVTControlCharacters(view.content.render(100).join("\n"));

  it("keeps the recent prompts in reach however many tool rows follow", () => {
    const { view, event } = interactionView();
    try {
      view.showMessages([user("prompt-one"), reply("a"), user("prompt-two")]);
      event("run.start", { runId: "r" });
      for (let i = 0; i < 120; i++) {
        event("tool.start", { callId: `t${i}`, name: "shell" });
        event("tool.end", { callId: `t${i}`, name: "shell" });
        event("message", { message: reply(`step-${i}`) });
      }
      const text = shown(view);
      expect(text).toContain("prompt-one");
      expect(text).toContain("prompt-two");
      expect(text).toContain("step-119");
      // The oldest rows went; the transcript stays bounded.
      expect(text).not.toMatch(/step-0\b/);
      expect(view.content.children.length).toBeLessThanOrEqual(43);
    } finally {
      view.dispose();
    }
  });

  it("reads earlier history while a run is going, dropping nothing newer", async () => {
    const onHistory = vi.fn(async () => ({
      messages: [user("earlier-prompt"), reply("earlier-reply")],
      hasOlder: false,
      hasNewer: false,
    }));
    const { view, event } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      { onHistory },
    );
    try {
      view.showMessages([user("now")], { hasOlder: true });
      event("run.start", { runId: "r" });
      event("text.delta", { text: "streaming" });
      await (
        view as unknown as { loadOlderAbove(): Promise<void> }
      ).loadOlderAbove();
      expect(onHistory).toHaveBeenCalledWith("older");
      const text = shown(view);
      expect(text).toContain("earlier-prompt");
      expect(text).toContain("now");
    } finally {
      view.dispose();
    }
  });

  it("shows a not-while-running block as a notice and keeps the command", async () => {
    const { view } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      {
        onCommand: async () => {
          throw Error("Finish or cancel the run before reviewing changes.");
        },
      },
    );
    try {
      const notice = vi.spyOn(view, "notice");
      const setError = vi.spyOn(view, "setError");
      view.editor.onSubmit?.("/changes");
      await vi.waitFor(() => expect(notice).toHaveBeenCalled());
      // Submitting clears an earlier error; no new one is shown.
      expect(setError.mock.calls.filter(([text]) => text)).toEqual([]);
      expect(view.editor.getText()).toBe("/changes");
    } finally {
      view.dispose();
    }
  });
});

describe("finding commands", () => {
  type Panel = { render(w: number): string[]; handleInput(data: string): void };
  const panelOf = (view: OgmaView) =>
    (view as unknown as { modelPanel?: Panel }).modelPanel;

  it("lists slash commands in Ctrl+P and puts one that needs an argument in the composer", async () => {
    const onCommand = vi.fn(async () => {});
    const { view } = interactionView(
      undefined,
      undefined,
      undefined,
      "/tmp",
      false,
      { onCommand },
    );
    try {
      void view.openActions();
      await vi.waitFor(() => expect(panelOf(view)).toBeDefined());
      for (const key of "/rename") panelOf(view)!.handleInput(key);
      await vi.waitFor(() =>
        expect(
          stripVTControlCharacters(panelOf(view)!.render(100).join("\n")),
        ).toContain("/rename"),
      );
      panelOf(view)!.handleInput("\r");
      await vi.waitFor(() => expect(view.editor.getText()).toBe("/rename "));
      expect(onCommand).not.toHaveBeenCalled();
    } finally {
      view.dispose();
    }
  });

  it("completes everyday commands that were hidden and groups /help keys", async () => {
    const { commandCompletions, commandHelp } =
      await import("../packages/tui/src/commands.ts");
    const names = commandCompletions("native").map((entry) => entry.name);
    for (const name of [
      "resume",
      "rename",
      "attach",
      "paste-image",
      "thinking",
    ])
      expect(names).toContain(name);
    for (const name of ["exit", "login", "logout", "steer", "questions"])
      expect(names).not.toContain(name);
    for (const mode of ["native", "attached"] as const) {
      const keys = commandHelp(mode).split("Keys\n")[1]!;
      for (const group of ["Conversation", "Composer", "Menus", "Approvals"])
        expect(keys).toMatch(new RegExp(`^${group}$`, "m"));
      expect(keys).toContain("Shift+Enter adds a line");
    }
    expect(commandHelp("attached")).toContain("Ctrl+D detaches");
  });
});

it("shows the active run Enter mode in the footer status bar", () => {
  const { view } = interactionView(
    undefined,
    undefined,
    undefined,
    "/tmp",
    false,
    { onSteer: async () => {} },
  );
  try {
    expect(view.footer.render(120).join("\n")).toContain("Enter: steer");
    view.setPreferences({
      version: 2,
      showToolDetails: false,
      showThinking: false,
      showUsage: true,
      completionBell: false,
      resumeOnStart: true,
      followUp: true,
      reducedMotion: false,
    });
    expect(view.footer.render(120).join("\n")).toContain("Enter: queue");
  } finally {
    view.dispose();
  }
});

it("shows a failed run's error again when history is read back", () => {
  const { view } = interactionView();
  try {
    view.showMessages([
      { role: "user", text: "do it", timestamp: 1 },
      {
        role: "user",
        text: "again",
        timestamp: 2,
        runError: "Provider error (529): overloaded",
      } as Parameters<OgmaView["showMessages"]>[0][number],
    ]);
    const text = stripVTControlCharacters(view.content.render(80).join("\n"));
    expect(text).toMatch(/again[\s\S]*✗ Provider error \(529\): overloaded/);
  } finally {
    view.dispose();
  }
});

it("reviews changes read-only while a run is going, then offers rollback", async () => {
  const { openChangeReview } =
    await import("../packages/tui/src/change-review.ts");
  const { view } = interactionView();
  type Panel = { render(w: number): string[]; handleInput(data: string): void };
  const panel = () => (view as unknown as { modelPanel?: Panel }).modelPanel;
  const screen = () =>
    stripVTControlCharacters(panel()?.render(100).join("\n") ?? "");
  let busy = true;
  const entry = {
    id: "00000000-0000-4000-8000-000000000001",
    path: "/tmp/notes.txt",
    timestamp: 1,
    before: "a".repeat(64),
    after: "b".repeat(64),
    state: "committed" as const,
  };
  const rollback = vi.fn(async () => {});
  try {
    const review = openChangeReview(view, {
      cwd: "/tmp",
      list: async () => [entry],
      detail: async () => ({ entry, before: "old\n", after: "new\n" }),
      rollback,
      locked: () => (busy ? "Read-only while this run is going" : undefined),
    });
    await vi.waitFor(() => expect(screen()).toContain("notes.txt"));
    expect(screen()).toContain("Read-only while this run is going");
    panel()!.handleInput("\r");
    await vi.waitFor(() => expect(screen()).toContain("new"));
    expect(screen()).not.toContain("Roll back this edit");
    // The run ends: the same review offers rollback on the next open.
    busy = false;
    panel()!.handleInput("\x1b");
    await vi.waitFor(() => expect(screen()).toContain("notes.txt"));
    expect(screen()).not.toContain("Read-only while this run is going");
    panel()!.handleInput("\r");
    await vi.waitFor(() => expect(screen()).toContain("Roll back this edit"));
    expect(rollback).not.toHaveBeenCalled();
    view.closeModelPanel();
    await review.catch(() => {});
  } finally {
    view.dispose();
  }
});

describe("attention bell", () => {
  const request = (id: string) => ({
    id,
    sessionId: "fixture",
    tool: "shell",
    reason: `Run unrestricted host command ${id}`,
    arguments: { command: "true" },
  });
  const bells = (write: { mock: { calls: unknown[][] } }) =>
    write.mock.calls.filter(([data]) => data === "\x07").length;

  it("rings once for a finished or failed run, a new approval and a question, never for a cancel", async () => {
    const { view, event } = interactionView();
    const write = vi.spyOn(view.tui.terminal, "write");
    try {
      view.setPreferences({ ...defaultTuiPreferences, completionBell: true });
      event("run.start", { runId: "a" });
      event("run.end", { status: "completed" });
      expect(bells(write)).toBe(1);
      event("run.start", { runId: "b" });
      event("run.end", { status: "failed", error: "boom" });
      expect(bells(write)).toBe(2);
      event("run.start", { runId: "c" });
      event("run.end", { status: "cancelled" });
      expect(bells(write)).toBe(2);
      const first = new AbortController(),
        second = new AbortController();
      const answered = view.approve(request("one"), first.signal);
      expect(bells(write)).toBe(3);
      // A second request waits behind the open panel and rings on arrival.
      const waiting = view.approve(request("two"), second.signal);
      expect(bells(write)).toBe(4);
      first.abort();
      await expect(answered).resolves.toBe(false);
      // Presenting the waiting request does not ring again.
      expect(bells(write)).toBe(4);
      second.abort();
      await expect(waiting).resolves.toBe(false);
      const question = view.openQuestionPanel();
      expect(bells(write)).toBe(5);
      question.close();
    } finally {
      view.dispose();
    }
  });

  it("stays silent when the setting is off", async () => {
    const { view, event } = interactionView();
    const write = vi.spyOn(view.tui.terminal, "write");
    try {
      event("run.start", { runId: "a" });
      event("run.end", { status: "failed", error: "boom" });
      const abort = new AbortController();
      const answered = view.approve(request("one"), abort.signal);
      abort.abort();
      await answered;
      view.openQuestionPanel().close();
      expect(bells(write)).toBe(0);
    } finally {
      view.dispose();
    }
  });
});
