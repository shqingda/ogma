import { randomUUID } from "node:crypto";
import { pluginResult } from "../../../packages/tui/src/plugin-execution.ts";
import type { ClientConnection } from "../../../packages/client-core/src/connection.ts";
import type { ClientFiles } from "../../../packages/host/src/client-files.ts";
import type { OgmaView } from "../../../packages/tui/src/index.ts";
import type {
  Session,
  ModelSelection,
  ModelSettings,
} from "../../../packages/core/src/types.ts";
import {
  rpcReadMethods,
  type DurableCommandReceipt,
  type RpcMethod,
} from "../../../packages/protocol/src/contracts.ts";
import { sessionCommand } from "../../../packages/tui/src/sessions.ts";
import { openModelPicker } from "../../../packages/tui/src/model-picker.ts";
import {
  openModelControl,
  openModelSettings,
} from "../../../packages/tui/src/model-settings.ts";
import { openGeneralSettings } from "../../../packages/tui/src/general-settings.ts";
import { openPermissions } from "../../../packages/tui/src/permissions.ts";
import {
  permissionModeSchema,
  type PermissionMode,
} from "../../../packages/runtime/src/permissions.ts";
import {
  parseTuiPreferences,
  type TuiPreferences,
} from "../../../packages/tui/src/preferences.ts";
import type {
  ProviderCatalog,
  ModelChoice,
} from "../../../packages/provider/src/catalog.ts";
import type { ResourceEntry } from "./rpc-configuration.ts";

export class AttachedNavigation {
  private epoch = 0;
  disconnected() {
    this.epoch++;
  }
  constructor(
    private client: ClientConnection,
    private view: OgmaView,
    private files: ClientFiles,
    private preferences: TuiPreferences,
    private catalog: () => Promise<ProviderCatalog>,
    private flush: () => Promise<void>,
    private synchronize: () => Promise<void>,
    private sessions?: {
      open(id: string): Promise<Session>;
      mutateSession?(
        id: string,
        method: "session.delete" | "session.rename",
        params: Record<string, unknown>,
      ): Promise<any>;
      create(): Promise<Session>;
      removed?(id: string): Promise<void>;
      prepareRemoval?(id: string): Promise<boolean>;
      affected?(provider: string): string[];
      credentialBlocked?(provider: string): string | undefined;
      credentialsChanged?(): void;
      preferences?(): TuiPreferences;
      preferencesChanged?(value: TuiPreferences): void;
    },
  ) {}
  private async request<T>(
    method: RpcMethod,
    p: Record<string, unknown> = {},
  ): Promise<T> {
    if (method === "session.resume" && this.sessions)
      return (await this.sessions.open(String(p.sessionId))) as T;
    if (method === "session.create" && this.sessions)
      return (await this.sessions.create()) as T;
    const epoch = this.epoch;
    if (!this.client.state.canAct)
      throw Error("Host disconnected or synchronizing; reopen the menu");
    const result = await this.client.request(method, p);
    if (epoch !== this.epoch || !this.client.state.canAct)
      throw Error(
        "Connection changed; reopen the menu. No command was replayed.",
      );
    if (result && typeof result === "object" && "duplicate" in result)
      throw Error(
        "Command already received. Inspect current state before retrying.",
      );
    if (
      [
        "session.resume",
        "session.create",
        "session.rename",
        "session.delete",
        "model.set",
      ].includes(method)
    )
      await this.synchronize();
    return result as T;
  }
  private selected(id: string) {
    if (this.client.state.session?.id !== id || !this.client.state.canAct)
      throw Error("Session changed; reopen the menu");
  }
  private idle() {
    if (this.client.state.busy)
      throw Error(
        "Finish or cancel the active run before changing model or permissions",
      );
  }
  async command(command: string, arg = "") {
    const id = this.client.state.session?.id;
    if (command === "/recovery") {
      const { panel, signal, close } = this.view.openModelPanel();
      try {
        for (;;) {
          panel.progress("Checking operation receipts…");
          await this.client.reconcile();
          signal.throwIfAborted();
          const receipts = this.client.receipts
            .filter((r) => !rpcReadMethods.has(r.method))
            .sort(
              (a, b) =>
                Number(["completed", "failed"].includes(a.status)) -
                Number(["completed", "failed"].includes(b.status)),
            );
          const picked = await panel.choose(
            "Recovery · operation receipts",
            [
              ...receipts.map((r) => ({
                value: r.id,
                label: `${r.method} · ${r.status}`,
                description: r.id,
              })),
              { value: "refresh", label: "Refresh receipts" },
            ],
            "Unknown does not mean safe to retry. No operation is replayed here. Completed means handled; inspect the actual result.",
            undefined,
            { search: true },
          );
          if (picked.value === "refresh") continue;
          panel.progress("Reading operation outcome…");
          const { receipt } = await this.request<{
            receipt: DurableCommandReceipt | null;
          }>("command.receipt", { commandId: picked.value });
          signal.throwIfAborted();
          const choice = await panel.readDocument(
            "Operation outcome",
            receipt
              ? `Method: ${receipt.method}\nStatus: ${receipt.status}\nCommand: ${receipt.id}\nSession: ${receipt.sessionId ?? "unavailable"}\n${receipt.error ?? ""}\n\nUnknown/failed operations may have side effects. Inspect session history and files before deciding what to do. This panel never retries execution.`
              : "No durable receipt found. Outcome remains unknown; the request may not have reached this host. Inspect files before any new attempt. This panel never retries execution.",
            receipt?.sessionId
              ? [{ value: "session", label: "Open original session" }]
              : [],
          );
          if (choice.value === "session" && receipt?.sessionId) {
            await this.flush();
            await this.request("session.resume", {
              sessionId: receipt.sessionId,
            });
            this.view.notice(
              "Original session opened. Inspect history; no operation was replayed.",
            );
            return;
          }
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        close();
      }
      return;
    }
    if (
      command === "/sessions" ||
      command === "/resume" ||
      command === "/delete"
    ) {
      let replacementPrepared = false;
      await sessionCommand(
        this.view,
        command.slice(1) as "sessions" | "resume" | "delete",
        arg,
        {
          current: () => this.client.state.session?.id ?? "",
          ...(this.client.supportsAllProjectSessions
            ? {
                listAll: (offset: number, limit: number, query?: string) =>
                  this.request<Session[]>("session.list", {
                    offset,
                    limit,
                    query,
                    allProjects: true,
                  }),
              }
            : {}),
          list: (offset, limit, query) =>
            this.request<Session[]>("session.list", { offset, limit, query }),
          flush: this.flush,
          open: async (sessionId) => {
            const opened = await this.request<Session>("session.resume", {
              sessionId,
            });
            this.view.notice(`Session opened: ${opened.title}.`);
          },
          create: async () => {
            if (!replacementPrepared) await this.request("session.create");
          },
          remove: async (sessionId) => {
            replacementPrepared =
              (await this.sessions?.prepareRemoval?.(sessionId)) ?? false;
            const result = this.sessions?.mutateSession
              ? await this.sessions.mutateSession(
                  sessionId,
                  "session.delete",
                  {},
                )
              : await this.request<{ cleanupError?: string }>(
                  "session.delete",
                  { sessionId },
                );
            await this.sessions?.removed?.(sessionId);
            return result.cleanupError;
          },
          rename: async (sessionId, title) => {
            if (this.sessions?.mutateSession)
              await this.sessions.mutateSession(sessionId, "session.rename", {
                title,
              });
            else await this.request("session.rename", { sessionId, title });
          },
        },
      );
      return;
    }
    if (command === "/settings") {
      if (arg)
        throw Error(
          "Use /context-window, /thinking, /speed or /permissions for host settings",
        );
      await openGeneralSettings(
        this.view,
        this.sessions?.preferences?.() ?? this.preferences,
        async (next) => {
          const saved = parseTuiPreferences(next);
          await this.files.savePreferences(saved);
          this.preferences = saved;
          this.view.setPreferences(saved);
          this.sessions?.preferencesChanged?.(saved);
          this.view.notice("Display preferences saved for this attached view.");
        },
      );
      return;
    }
    if (command === "/market") {
      const { marketCommand } =
        await import("../../../packages/tui/src/resources.ts");
      this.view.notice(
        await marketCommand(arg, (request) =>
          this.request("resources.market", request),
        ),
      );
      return;
    }
    if (command === "/resources") {
      const { resourceCommand } =
        await import("../../../packages/tui/src/resources.ts");
      const result = await resourceCommand(arg, {
        reload: () => this.request("resources.reload"),
        install: (request) => this.request("resources.install", request),
      });
      if (result) this.view.notice(result);
      else await this.resources(arg);
      return;
    }
    if (!id) throw Error("No session selected");
    if (command === "/export") {
      const result = await this.request<{ path: string }>(
        "session.export.file",
        {
          sessionId: id,
          includeThinking: (this.sessions?.preferences?.() ?? this.preferences)
            .showThinking,
        },
      );
      this.view.notice(
        `Exported: ${result.path}\nIf an .assets folder is present beside the Markdown, copy it together with the file.`,
      );
      return;
    }
    if (command === "/plugins") {
      let invocationId: string | undefined;
      const { panel, signal, close } = this.view.openModelPanel({
        onCancel: () => {
          if (!invocationId || !this.client.supports("plugins.cancel")) return;
          panel.progress(
            "Cancellation requested; waiting for plugin to settle…",
          );
          void this.request("plugins.cancel", {
            sessionId: id,
            invocationId,
          }).catch((error) => {
            if (!signal.aborted) this.view.setError(String(error));
          });
        },
      });
      try {
        panel.progress("Loading host plugins…");
        const { items } = await this.request<{
          items: Array<{ name: string; kind: "command" | "view" }>;
        }>("plugins.list");
        signal.throwIfAborted();
        for (;;) {
          const selected = await panel.choose(
            "Host plugins",
            items.map((item, i) => ({
              value: String(i),
              label: item.name,
              description: item.kind,
            })),
            "Trusted host plugins. Commands may change files. Plan mode refuses execution.",
            undefined,
            { search: true },
          );
          const item = items[Number(selected.value)];
          if (!item) continue;
          const args =
            item.kind === "command"
              ? await panel.prompt("Plugin arguments (optional)")
              : "";
          const confirmation = await panel.choose(
            `Run ${item.name}?`,
            [
              { value: "cancel", label: "Cancel" },
              { value: "run", label: "Run plugin" },
            ],
            "Runs trusted code on the host.",
          );
          if (confirmation.value !== "run") continue;
          this.selected(id);
          invocationId = randomUUID();
          this.view.notice(
            `Plugin ${invocationId}. Stop with /plugin-stop ${invocationId}.`,
          );
          panel.progress(
            "Running host plugin… Ctrl+C requests cancellation; Esc closes the view.",
          );
          const result = await pluginResult(
            this.request<{ text: string }>("plugins.invoke", {
              sessionId: id,
              ...item,
              args,
              invocationId,
            }),
            signal,
          );
          invocationId = undefined;
          signal.throwIfAborted();
          await this.synchronize();
          await panel.readDocument(
            `Plugin result · ${item.name}`,
            result.text,
            [],
          );
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        close();
      }
      return;
    }
    if (!["/model", "/login", "/logout"].includes(command)) this.idle();
    if (command === "/permissions") {
      const state = await this.request<{ permissionMode: PermissionMode }>(
        "workspace.current",
      );
      this.selected(id);
      const apply = async (mode: PermissionMode) => {
        this.selected(id);
        await this.request("permissions.set", { mode });
        this.view.notice(`Host workspace permissions saved: ${mode}.`);
      };
      if (arg) await apply(permissionModeSchema.parse(arg));
      else
        await openPermissions(
          this.view,
          state.permissionMode,
          apply,
          this.client.supports("permissions.grants")
            ? {
                list: async () =>
                  (
                    await this.request<{
                      items: Array<{ key: string; label: string }>;
                    }>("permissions.grants", { sessionId: id })
                  ).items,
                revoke: async (key) => {
                  await this.request("permissions.revoke", {
                    sessionId: id,
                    ...(key === undefined ? {} : { key }),
                  });
                },
              }
            : undefined,
        );
      return;
    }
    if (command === "/model" || command === "/login" || command === "/logout") {
      const select = async (
        provider: string,
        model: string,
        makeDefault: boolean,
      ) => {
        this.selected(id);
        await this.request("model.set", { sessionId: id, provider, model });
        this.view.notice(`Active model: ${provider}/${model}.`);
        if (makeDefault) {
          this.selected(id);
          await this.request("model.default", { sessionId: id });
          this.view.notice("Model saved for new sessions.");
        }
      };
      if (command === "/model" && arg) {
        const slash = arg.indexOf("/");
        if (slash < 1) throw Error("Use /model provider/model");
        // Typing a model applies it here only, like Enter in /model.
        await select(arg.slice(0, slash), arg.slice(slash + 1), false);
        this.view.notice("Ctrl+S in /model also saves it as the default.");
        return;
      }
      const local = await this.catalog();
      this.selected(id);
      await openModelPicker(
        this.view,
        {
          providers: () => local.providers(),
          logout: (provider, signal) => local.logout(provider, signal),
          readPreferences: () => local.readPreferences(),
          setFavorite: (model, favorite) => local.setFavorite(model, favorite),
          recordRecent: (model) => local.recordRecent(model),
          available: async (provider) => {
            const all: ModelChoice[] = [];
            for (let offset = 0; ;) {
              const page = await this.request<{
                items: ModelChoice[];
                hasMore: boolean;
              }>("models.list", {
                ...(provider ? { provider } : {}),
                offset,
                limit: 100,
              });
              all.push(...page.items);
              if (!page.hasMore) break;
              if (!page.items.length) throw Error("Incomplete model catalog");
              offset += page.items.length;
            }
            return all;
          },
          login: async (provider, type, interaction) => {
            this.selected(id);
            await local.login(provider, type, interaction);
            this.view.notice("Sign-in saved in the local credential store.");
            this.selected(id);
          },
          refresh: async (provider, signal, online) => {
            const warning = await local.refresh(provider, signal, online);
            signal.throwIfAborted();
            await this.request("providers.reload");
            return warning;
          },
        },
        select,
        {
          mode:
            command === "/model"
              ? "models"
              : command === "/login"
                ? "login"
                : "logout",
          ...(arg && command !== "/model" ? { provider: arg.trim() } : {}),
          current: this.client.state.session?.modelSelection,
          ownerLabel: "Local Keychain · shared Ogma host home",
          switchBlockedReason: () =>
            !this.client.state.canAct
              ? "Host is disconnected or synchronizing."
              : this.client.state.busy
                ? "Finish or cancel this session's run before switching models."
                : undefined,
          credentialChangeBlockedReason: (provider) =>
            !this.client.state.canAct
              ? "Host is disconnected or synchronizing."
              : this.sessions?.credentialBlocked?.(provider),
          affectedSessions: (provider) =>
            this.sessions?.affected?.(provider) ?? [],
          onCredentialsChanged: async () => {
            this.selected(id);
            await this.request("providers.reload");
            this.sessions?.credentialsChanged?.();
          },
        },
        () => this.openModelSettingsFor(id),
      );
      return;
    }
    if (
      command === "/context-window" ||
      command === "/thinking" ||
      command === "/speed"
    ) {
      const field = command.slice(1) as "context-window" | "thinking" | "speed";
      await this.openModelControlFor(id, field, arg);
      return;
    }
    throw Error("Unknown configuration command");
  }
  private modelControlDeps(id: string) {
    const read = async () => {
      const state = await this.request<{
        current: ModelSelection;
        default: ModelSelection;
      }>("model.read", { sessionId: id });
      this.selected(id);
      return state;
    };
    const catalog = {
      capabilities: (selection: ModelSelection, scope: "active" | "default") =>
        this.request<
          Awaited<
            ReturnType<
              import("../../../packages/provider/src/catalog.ts").ProviderCatalog["capabilities"]
            >
          >
        >("model.capabilities", {
          sessionId: id,
          provider: selection.provider,
          model: selection.model,
          scope,
        }),
    };
    const apply = async (settings: ModelSettings) => {
      const state = await read();
      await this.request("model.set", {
        sessionId: id,
        provider: state.current.provider,
        model: state.current.model,
        settings,
      });
    };
    const saveDefault = async (
      selection: ModelSelection,
      scope?: "active" | "default",
    ) => {
      this.selected(id);
      await this.request("model.default", {
        sessionId: id,
        provider: selection.provider,
        model: selection.model,
        settings: selection.settings,
        scope,
      });
    };
    return { read, catalog, apply, saveDefault };
  }
  private async openModelControlFor(
    id: string,
    field: "context-window" | "thinking" | "speed",
    arg: string,
  ) {
    const { read, catalog, apply, saveDefault } = this.modelControlDeps(id);
    const state = await read();
    await openModelControl(
      this.view,
      catalog,
      field,
      state.current,
      state.default,
      apply,
      saveDefault,
      arg,
    );
  }
  private async openModelSettingsFor(id: string) {
    const { read, catalog, apply, saveDefault } = this.modelControlDeps(id);
    await openModelSettings(
      this.view,
      catalog,
      async () => {
        const state = await read();
        return { active: state.current, defaults: state.default };
      },
      apply,
      saveDefault,
    );
  }
  private async resources(initialQuery: string) {
    const { panel, signal, close } = this.view.openModelPanel();
    let offset = 0,
      query = initialQuery;
    const previous: number[] = [];
    const load = () =>
      this.request<{ items: ResourceEntry[]; hasMore: boolean }>(
        "resources.list",
        { offset, query },
      );
    try {
      for (;;) {
        panel.progress("Loading host resources…");
        let page = await load();
        signal.throwIfAborted();
        const choices = () => [
          ...page.items.map((r, index) => ({
            value: String(index),
            label: r.name,
            description: r.kind,
          })),
          ...(offset ? [{ value: "prev", label: "Previous page" }] : []),
          ...(page.hasMore ? [{ value: "next", label: "Next page" }] : []),
        ];
        const picked = await panel.choose(
          "Host resources · search loaded entries",
          choices(),
          "Use /resources reload to refresh skills/instructions, or /resources install skill|plugin PATH --trusted to register a local source. Plugin code requires a host restart.",
          undefined,
          {
            search: true,
            searchQuery: query,
            loadItems: async (text) => {
              const next = await this.request<{
                items: ResourceEntry[];
                hasMore: boolean;
              }>("resources.list", { offset: 0, query: text });
              if (signal.aborted || text !== panel.searchQuery) return [];
              query = text;
              offset = 0;
              previous.length = 0;
              page = next;
              return choices();
            },
            enterAction: "inspect",
          },
        );
        if (picked.value === "prev") {
          offset = previous.pop() ?? 0;
          continue;
        }
        if (picked.value === "next") {
          previous.push(offset);
          offset += page.items.length;
          continue;
        }
        const item = page.items[Number(picked.value)];
        if (!item) continue;
        await panel.readDocument(
          `${item.kind} · ${item.name}`,
          [
            item.description,
            item.path ? `Path: ${item.path}` : "",
            item.kind === "Skill"
              ? "Ask the agent to use this skill. Listing a skill does not execute it."
              : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          [],
        );
      }
    } catch (error) {
      if (!signal.aborted) this.view.setError(String(error));
    } finally {
      close();
    }
  }
}
