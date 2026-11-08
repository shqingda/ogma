import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { FileAutocompleteProvider } from "../packages/tui/src/file-autocomplete.ts";
import { parseFileReferences } from "../packages/core/src/file-references.ts";
import { TuiAltScreen, type Terminal } from "@earendil-works/pi-tui";
import { ModelPanel } from "../packages/tui/src/model-panel.ts";
import { openGeneralSettings } from "../packages/tui/src/general-settings.ts";
import {
  defaultTuiPreferences,
  type TuiPreferences,
} from "../packages/tui/src/preferences.ts";
import { HikaroView } from "../packages/tui/src/index.ts";
import { isLightScheme, setColorScheme } from "../packages/tui/src/theme.ts";
import { openModelPicker } from "../packages/tui/src/model-picker.ts";
import { openModelControl } from "../packages/tui/src/model-settings.ts";
import { openSessions } from "../packages/tui/src/sessions.ts";
import type { ProviderCatalog } from "../packages/provider-pi/src/catalog.ts";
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
  } as unknown as HikaroView;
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
  const view = new HikaroView(tui, {
    cwd,
    detachOnCtrlD,
    model: "fixture",
    onPrompt,
    onDraftChange,
    preparePrompt,
    onCommand: async () => {},
    onExit: exit,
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

it("autosaves expanded paste text but excludes transient dialog answers", () => {
  const saved = vi.fn();
  const { view, event } = interactionView(async () => {}, saved);
  try {
    const draft = "line of pasted content\n".repeat(30);
    view.editor.handleInput("\x1b[200~" + draft + "\x1b[201~");
    expect(saved).toHaveBeenLastCalledWith(draft);
    view.editor.handleInput("\x01");
    const cursor = view.editor.getCursor();
    const displayed = view.editor.getText();
    view.editor.addToHistory("Earlier conversation prompt");
    event("ui.request", {
      id: "private",
      method: "input",
      title: "Input",
      prefill: "private-prefill",
    });
    view.editor.handleInput("\x1b[A");
    view.editor.handleInput("\x1b[A");
    expect(view.editor.getExpandedText()).toBe("private-prefill");
    view.editor.handleInput("private-answer");
    view.editor.handleInput("\x1a");
    view.editor.handleInput("\x1a");
    expect(view.editor.getExpandedText()).toBe("private-prefill");
    view.editor.handleInput("private-answer");
    expect(saved.mock.calls.every(([text]) => !text.includes("private"))).toBe(
      true,
    );
    view.editor.handleInput("\x05");
    view.editor.handleInput("\x15");
    event("ui.request", {
      id: "second",
      method: "input",
      prefill: "private-second",
    });
    event("ui.closed", { id: "private" });
    expect(view.editor.getExpandedText()).toBe("private-second");
    view.editor.handleInput("\x19");
    view.editor.handleInput("\x1a");
    expect(view.editor.getExpandedText()).toBe("private-second");
    event("ui.closed", { id: "second" });
    expect(view.editor.getExpandedText()).toBe(draft);
    expect(view.editor.getText()).toBe(displayed);
    expect(view.editor.getCursor()).toEqual(cursor);
    view.editor.handleInput("\x1a");
    expect(view.editor.getExpandedText()).toBe("");
    view.editor.handleInput("\x19");
    expect(view.editor.getExpandedText()).toBe("");
    view.editor.handleInput("\x1b[A");
    expect(view.editor.getExpandedText()).toBe("Earlier conversation prompt");
    expect(saved.mock.calls.every(([text]) => !text.includes("private"))).toBe(
      true,
    );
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

  it("refreshes status before a cancelled dialog response completes", async () => {
    const fixture = interactionView();
    let finish!: () => void;
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const respondToUI = vi.fn(() => response);
    const backend = {
      prompt: async () => {},
      cancel: () => {},
      steer: () => {},
      subscribe: () => () => {},
      respondToUI,
    };
    fixture.view.bind(backend);
    try {
      fixture.event("run.start");
      fixture.view.editor.setText("Saved draft");
      fixture.event("ui.request", {
        id: "dialog",
        method: "input",
        title: "Extension input",
      });
      expect(fixture.view.footer.render(36).join("\n")).toContain(
        "Waiting for input",
      );
      fixture.input("\x1b");
      expect(fixture.view.editor.getText()).toBe("Saved draft");
      expect(fixture.view.footer.render(36).join("\n")).toContain("Working");
      expect(fixture.view.editor.render(36).join("\n")).toContain(
        "Ctrl+C stop",
      );
      expect(respondToUI).toHaveBeenCalledWith("dialog", { cancelled: true });
    } finally {
      finish();
      await response;
      fixture.view.dispose();
    }
  });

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
          expect(fixture.screen()).toContain("Ctrl+S save default");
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
    const catalog = { available: () => loading } as unknown as ProviderCatalog;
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
    } as unknown as HikaroView;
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
      await waitFor(/→ Completion bell[^\n]*On/);
      panel.handleInput("\r");
      await waitFor(/→ Completion bell[^\n]*Off/);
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
    const view = new HikaroView(tui, {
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
      expect(screen).toContain("Permissions: Full Access");
      expect(screen).not.toContain("↑12345");
      view.setPermissionLabel("Ask for approval");
      const updated = stripVTControlCharacters(
        view.layout.render(80).join("\n"),
      );
      expect(updated).toContain("Permissions: Ask for approval");
      expect(updated).not.toContain("Full Access");
    } finally {
      view.dispose();
    }
  });
});

it("searches @ files fuzzily and accepts keyboard selection without submitting", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hikaro-complete-"));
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
  const view = new HikaroView(tui, {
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

it.runIf(process.platform === "darwin")("previews relative images from the session workspace", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hikaro-preview-workspace-"));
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
});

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
