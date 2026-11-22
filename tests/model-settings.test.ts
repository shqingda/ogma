import { it, expect, vi } from "vitest";
import {
  modelCapabilities,
  validateModelSettings,
} from "../packages/provider/src/settings.ts";
import { authenticationUrl } from "../packages/tui/src/auth-browser.ts";
import { MessageComponent } from "../packages/tui/src/index.ts";
import { accent } from "../packages/tui/src/theme.ts";
import type { ProviderModel } from "../packages/provider/src/types.ts";
import {
  openModelControl,
  parseModelControl,
} from "../packages/tui/src/model-settings.ts";
import type { OgmaView } from "../packages/tui/src/index.ts";
import type { ModelSelection } from "../packages/core/src/types.ts";

it.each(["active", "default"])(
  "applies direct model controls through the same %s source as the picker",
  async (scope) => {
    const view = {
      notice: vi.fn(),
      openModelPanel: vi.fn(),
    } as unknown as OgmaView;
    const catalog = { capabilities: vi.fn() };
    const apply = vi.fn().mockResolvedValue(undefined);
    const saveDefault = vi.fn().mockResolvedValue(undefined);
    const active: ModelSelection = {
      provider: "active-provider",
      model: "a",
      settings: { reasoning: "high" },
    };
    const defaults: ModelSelection = {
      provider: "default-provider",
      model: "b",
      settings: { reasoning: "low" },
    };
    await openModelControl(
      view,
      catalog,
      "context-window",
      active,
      defaults,
      apply,
      saveDefault,
      `128k ${scope}`,
    );
    if (scope === "active") {
      expect(apply).toHaveBeenCalledExactlyOnceWith({
        reasoning: "high",
        contextWindow: 128000,
      });
      expect(saveDefault).not.toHaveBeenCalled();
    } else {
      expect(saveDefault).toHaveBeenCalledExactlyOnceWith(
        {
          ...defaults,
          settings: { reasoning: "low", contextWindow: 128000 },
        },
        "default",
      );
      expect(apply).not.toHaveBeenCalled();
    }
    expect(view.openModelPanel).not.toHaveBeenCalled();
    expect(catalog.capabilities).not.toHaveBeenCalled();
    expect(view.notice).toHaveBeenCalledOnce();
  },
);
it("parses direct model controls consistently and rejects ambiguous or unsafe sizes", () => {
  expect(parseModelControl("context-window", "128k default")).toEqual({
    scope: "default",
    supplied: true,
    key: "contextWindow",
    value: 128000,
  });
  expect(parseModelControl("context-window", "1M").value).toBe(1000000);
  expect(parseModelControl("thinking", "high active").value).toBe("high");
  expect(parseModelControl("speed", "auto")).toMatchObject({
    supplied: true,
    value: undefined,
  });
  expect(parseModelControl("context-window", "default")).toMatchObject({
    scope: "default",
    supplied: false,
  });
  for (const value of [
    "0",
    "-1",
    "9007199254740992",
    "128k extra",
    "active default",
  ])
    expect(() => parseModelControl("context-window", value)).toThrow();
});
it("passes the complete endpoint selection and scope to the picker and labels unknown limits", async () => {
  const selection: ModelSelection = {
    provider: "openai",
    model: "same-id",
    baseUrl: "http://localhost:1234/v1",
    settings: {},
  };
  const choose = vi.fn().mockResolvedValue({ value: "auto" });
  const view = {
    openModelPanel: () => ({
      panel: { choose },
      signal: new AbortController().signal,
      close() {},
    }),
    notice() {},
    setError: vi.fn(),
  } as unknown as OgmaView;
  const capabilities = vi.fn().mockResolvedValue({
    contextWindow: 32768,
    reasoning: ["off"],
    speed: ["default"],
    source: "endpoint",
    unknown: ["contextWindow", "images"],
  });
  await openModelControl(
    view,
    { capabilities },
    "context-window",
    selection,
    selection,
    async () => {},
    async () => {},
  );
  expect(capabilities).toHaveBeenCalledExactlyOnceWith(selection, "active");
  expect(choose.mock.calls[0]?.[1][0].label).toContain("fallback");
  expect(choose.mock.calls[0]?.[2]).toContain(
    "Endpoint capabilities unknown: contextWindow, images",
  );
});
const model: ProviderModel = {
  id: "test",
  name: "test",
  provider: "xai",
  api: "openai-completions",
  baseUrl: "https://example.com",
  contextWindow: 128000,
  maxTokens: 8192,
  reasoning: true,
  thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: null },
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
it("only offers supported reasoning and speed options and rejects excessive context", () => {
  const cap = modelCapabilities(model);
  expect(cap.reasoning).not.toContain("off");
  expect(cap.reasoning).not.toContain("max");
  expect(cap.reasoning).toContain("xhigh");
  expect(cap.speed).toEqual(["default"]);
  expect(() =>
    validateModelSettings(model, { contextWindow: 200000 }),
  ).toThrow();
  expect(() => validateModelSettings(model, { speed: "priority" })).toThrow();
  expect(
    modelCapabilities({ ...model, provider: "openai", api: "openai-responses" })
      .speed,
  ).toEqual(["default"]);
});
it("filters service tiers by model and distinguishes API from subscription access", () => {
  const apiModel: ProviderModel = {
    ...model,
    id: "gpt-6.1-sol",
    provider: "openai",
    api: "openai-responses",
  };
  expect(modelCapabilities(apiModel).speed).toEqual([
    "default",
    "priority",
    "flex",
  ]);
  expect(
    modelCapabilities({ ...apiModel, id: "gpt-6.1-sol-2026-10-01" }).speed,
  ).toEqual(["default", "priority", "flex"]);
  expect(
    modelCapabilities({ ...apiModel, id: "gpt-6.1-sol-pro" }).speed,
  ).toEqual(["default"]);
  expect(
    modelCapabilities({ ...apiModel, id: "ft:gpt-6.1-sol:custom" }).speed,
  ).toEqual(["default"]);
  expect(modelCapabilities({ ...apiModel, id: "gpt-5.6-sol" }).speed).toEqual([
    "default",
    "priority",
  ]);
  expect(
    modelCapabilities({
      ...apiModel,
      provider: "openai-codex",
      api: "openai-codex-responses",
    }).speed,
  ).toEqual(["default", "priority"]);
  expect(() =>
    validateModelSettings({ ...apiModel, id: "unknown" }, { speed: "flex" }),
  ).toThrow("does not expose a speed tier");
});
it("recognizes the device-code URL used by xAI authorization", () => {
  expect(
    authenticationUrl({
      type: "device_code",
      userCode: "123",
      verificationUri: "https://auth.example.com/device",
    }),
  ).toBe("https://auth.example.com/device");
  expect(
    authenticationUrl({
      type: "auth_url",
      url: "https://auth.example.com/login",
    }),
  ).toBe("https://auth.example.com/login");
});
it("marks user turns in the margin without role headings", () => {
  const previous = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try {
    const user = new MessageComponent(
      1,
      "user",
      "hi @" + JSON.stringify("/tmp/shot.png"),
      false,
      {
        timestamp: Date.UTC(2026, 9, 31, 4, 2),
      },
    );
    const assistant = new MessageComponent(2, "assistant", "hello");
    const a = user.render(60).join("\n");
    const b = assistant.render(40).join("\n");
    expect(a).toContain("[Image #1]");
    expect(a).not.toContain("/tmp/shot.png");
    expect(a).not.toContain("YOU");
    expect(a).toContain(accent("›"));
    expect(a).not.toContain("\x1b[48;");
    expect(b).not.toContain("OGMA");
    expect(b).not.toContain("›");
  } finally {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  }
});
it("marks where each user turn starts so Alt+↑/↓ can jump to it", () => {
  const mark = "\x1b]133;A\x07";
  const user = new MessageComponent(1, "user", "first line\nsecond line");
  const assistant = new MessageComponent(2, "assistant", "reply");
  const marked = user.render(60).filter((line) => line.startsWith(mark));
  expect(marked).toHaveLength(1);
  expect(marked[0]).toContain("›");
  expect(marked[0]).toContain("first line");
  expect(assistant.render(60).join("\n")).not.toContain("\x1b]133;");
});

it("folds all history pages during compaction instead of dropping early goals", async () => {
  const { summarizeHistory } = await import("../packages/core/src/context.ts");
  let source = "";
  const provider = {
    id: "fixture",
    model: "fixture",
    contextWindow: 4000,
    async *stream(input: any) {
      source += input.messages[0].text;
      yield {
        type: "done" as const,
        message: {
          role: "assistant" as const,
          text: "Goal and decisions preserved.",
          timestamp: 1,
        },
        usage: { input: 1, output: 1, cost: 0 },
      };
    },
  };
  const rows = Array.from({ length: 100 }, (_, i) => ({
    seq: i + 1,
    message: {
      role: "user" as const,
      text:
        i === 0
          ? "EARLY_USER_GOAL"
          : i === 99
            ? "LAST_DECISION"
            : "message " + i,
      timestamp: i,
    },
  }));
  await summarizeHistory(
    provider,
    async (after) => rows.filter((r) => r.seq > after).slice(0, 20),
    new AbortController().signal,
  );
  expect(source).toContain("EARLY_USER_GOAL");
  expect(source).toContain("LAST_DECISION");
});
