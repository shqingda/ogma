import { planEvidence } from "./plan-evidence.ts";
import { ChangeReview } from "./change-review.ts";
import { ChangeObservations } from "@ogma/tools/change-observations";
import {
  installedSkillDirectories,
  installLocalResource,
  readResourceConfigText,
} from "./resources.ts";
import {
  PluginExecutions,
  type PluginInvocation,
} from "./plugin-executions.ts";
import { Asides } from "./asides.ts";
import { ChildTasks } from "./child-tasks.ts";
import { Delegations, subagentTool, taskGraphTool } from "./delegation.ts";
import { systemInstructions } from "./instructions.ts";
import { listJobsTool, scheduleTaskTool } from "./job-tools.ts";
import {
  BudgetConfig,
  FallbackConfig,
  ModelRoleConfig,
  modelName,
  namedModel,
  sameModel,
  withSavedModel,
} from "./models.ts";
import {
  askUserTool,
  submitPlanTool,
  updatePlanStepTool,
} from "./plan-tools.ts";
import { toolSearchTool } from "./tool-search.ts";
import {
  executionHistory,
  executionHistoryPage,
  executionHistoryDetail,
  type ExecutionHistoryCursor,
} from "./execution-history.ts";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { mkdir, writeFile, rm } from "node:fs/promises";
import {
  Agent,
  ToolRegistry,
  PluginHost,
  type PermissionRequest,
  type ApprovalAnswer,
  type DetailedAnswer,
  type ProviderAdapter,
  type Session,
  type RunBudget,
  type ModelSelection,
} from "@ogma/core";
import { Planning, type Questions } from "./planning.ts";
import type {
  AgentEvent,
  Tool,
  ToolContext,
  ToolResult,
  EndpointCapabilities,
} from "@ogma/core/types";
import {
  isBuiltinDemo,
  validateCapabilitySettings,
} from "@ogma/provider/settings";
import { TerminalManager } from "@ogma/tools/terminal";
import { ChangeJournal } from "@ogma/tools/changes";
import { SQLiteStore } from "@ogma/storage";
import {
  codingPlugin,
  findRepositoryRoot,
  loadInstructions,
  readGitBranch,
  type ClientSkills,
  type Resources,
} from "@ogma/tools";
import {
  accountCredentials,
  accountKey,
  FileCredentials,
} from "@ogma/provider/credentials";
import type { ModelSettings } from "@ogma/provider/settings";
import { ProviderCatalog, readModelDefault } from "@ogma/provider/catalog";
import { CodemodeConfig, codemodePlugin } from "@ogma/tools/codemode";
import {
  resolveSandboxPolicy,
  type SandboxPolicy,
} from "@ogma/tools/sandbox-policy";
import { withFallback } from "@ogma/core/fallback";
import { withRetry } from "@ogma/core/retry";
import { PersistentSpendLedger, type SpendCaps } from "@ogma/core/spend";
import { JobScheduler } from "@ogma/core/jobs";
import { randomUUID } from "node:crypto";
import {
  canAutoApprove,
  sessionGrantKey,
  permissionModeSchema,
  savePermissionMode,
  type PermissionMode,
} from "./permissions.ts";
import { sha256Hex, sleep } from "@ogma/core/util";
export {
  BudgetConfig,
  FallbackConfig,
  ModelRoleConfig,
  modelName,
  namedModel,
} from "./models.ts";
export type RuntimeOptions = {
  cwd: string;
  home?: string;
  trusted?: boolean;
  permissionMode?: PermissionMode;
  demo?: boolean;
  provider?: string;
  model?: string;
  baseUrl?: string;
  endpointCapabilities?: EndpointCapabilities;
  reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh";
  settings?: ModelSettings;
  askUser?: (
    questions: Questions,
    signal: AbortSignal,
    sessionId: string,
    scope?: string,
  ) => Promise<Record<string, string> | undefined>;
  approve: (
    r: PermissionRequest,
    signal: AbortSignal,
  ) => Promise<ApprovalAnswer>;
  /** 客户端自己的 hooks，和 config.json 里的一起生效。 */
  clientHooks?: ClientHooks;
  /** When true, caller owns the passed SQLiteStore and Runtime.close() will not close it. */
  sharedStore?: boolean;
  /** Shared credentials and provider catalog for multiple workspaces using the same home. */
  sharedCatalog?: {
    credentials: FileCredentials;
    catalog: ProviderCatalog;
  };
};
/**
 * 由客户端执行的 hooks。`before` 返回文字表示阻止这次调用，文字就是原因；
 * `after` 返回的文字附在工具结果后面给模型看。
 */
export type ClientHooks = {
  before(
    tool: string,
    args: unknown,
    context: ToolContext,
  ): Promise<string | undefined>;
  after(
    tool: string,
    args: unknown,
    result: ToolResult,
    context: ToolContext,
  ): Promise<string | undefined>;
};
/**
 * What a client (an ACP editor) set for one of its sessions. Subagents of the
 * session share it. It is not stored: the client sends it again on resume.
 */
export type ClientSetup = {
  /** Extra workspace roots, as real absolute paths. */
  additionalDirectories?: readonly string[];
  /** `append` adds to Ogma's instructions; `override` replaces its default
   * opening (workspace, environment and AGENTS.md context stay). */
  systemPrompt?: { mode: "append" | "override"; text: string };
  /** Tools only this session and its subagents see, such as the client's
   * MCP servers. Names must not collide with other tools. */
  tools?: readonly Tool[];
};
/** A one-line description of a remembered operation for /permissions. */
function grantLabel(request: PermissionRequest) {
  const args = request.arguments;
  const target =
    request.capability?.path ??
    (typeof args.command === "string"
      ? args.command
      : typeof args.path === "string"
        ? args.path
        : typeof args.url === "string"
          ? args.url
          : "");
  return (target ? `${request.tool}: ${target}` : request.tool).slice(0, 300);
}
/** Branch name for the system prompt; undefined outside a repository. */
async function repositoryBranch(cwd: string) {
  const root = await findRepositoryRoot(cwd);
  return root ? readGitBranch(root) : undefined;
}

/**
 * 一个工作区的运行环境，是各个前端（TUI、RPC、ACP）共用的门面。
 *
 * 它拥有工作区级的东西：工具、插件、数据库、权限模式、计划和后台终端，
 * 并为每个会话创建一个 `Agent`。会话自己的运行状态归 `Agent` 管。
 *
 * 会改动会话的操作先确认空闲，再取得会话租约；其他进程正在用同一会话时拒绝。
 */
/** What one prompt may use, its subagents included, before it stops and says so. */
const maxRunCalls = 1000;
const maxRunCost = 10;
/** The model calls of one subagent. */
const maxTaskCalls = 200;

export class Runtime {
  readonly tools = new ToolRegistry();
  readonly plugins = new PluginHost(this.tools);
  private agents = new Map<string, Agent>();
  private initializingAgents = new Map<string, Promise<Agent>>();
  private readonly delegations = new Delegations();
  /** Only live runtime delegation inherits its parent's approval authority. */
  approvalAuthority(sessionId: string): string {
    return this.delegations.authority(sessionId);
  }
  private lifecycle = new AbortController();
  private closing?: Promise<void>;
  private instructions = "";
  private clientSetups = new Map<string, ClientSetup>();
  /** Session that owns each client-supplied tool. */
  private clientTools = new Map<string, string>();
  private observers = new Set<(event: AgentEvent) => void>();
  /**
   * Every session event this runtime's agents emit, including sessions in
   * Plan mode, which plugins do not see. For Ogma's own front ends.
   */
  observe(listener: (event: AgentEvent) => void) {
    this.observers.add(listener);
    return () => void this.observers.delete(listener);
  }
  /** Sets or (with undefined) clears a client's setup for a session. */
  setClientSetup(sessionId: string, setup: ClientSetup | undefined) {
    const previous = this.clientSetups.get(sessionId);
    for (const tool of previous?.tools ?? []) {
      if (this.tools.get(tool.name) === tool) this.tools.remove(tool.name);
      this.clientTools.delete(tool.name);
    }
    if (setup) {
      this.tools.registerAll([...(setup.tools ?? [])]);
      for (const tool of setup.tools ?? [])
        this.clientTools.set(tool.name, sessionId);
      this.clientSetups.set(sessionId, setup);
    } else this.clientSetups.delete(sessionId);
    const agent = this.agents.get(sessionId);
    if (agent)
      agent.options.system = this.systemInstructions(agent.options.session);
  }
  /** 客户端带来的工具只给它自己的会话和子任务用，其他工具不受限制。 */
  private clientToolVisible(tool: string, sessionId: string) {
    const authority = this.approvalAuthority(sessionId);
    return (this.clientTools.get(tool) ?? authority) === authority;
  }
  private clientSetup(sessionId: string) {
    return this.clientSetups.get(this.approvalAuthority(sessionId));
  }
  readonly resources: Resources = { skills: [], instructions: [] };
  private resourcesIdle() {
    this.lifecycle.signal.throwIfAborted();
    if (
      this.pluginExecution?.busy ||
      this.delegations.pending > 0 ||
      this.initializingAgents.size > 0 ||
      [...this.agents.values()].some(
        (agent) => agent.busy || agent.pendingPrompts().length > 0,
      )
    )
      throw Error(
        "Finish or cancel running tasks and queued messages before changing resources.",
      );
  }
  installResource(request: unknown) {
    this.resourcesIdle();
    return installLocalResource(
      this.options.home!,
      this.options.cwd,
      request,
      AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(10000)]),
      () => this.resourcesIdle(),
    );
  }
  /** Skills and MCP servers from the market indexes in config.json. */
  async market(request: unknown) {
    const { Market } = await import("./market.ts");
    const command = request as { action?: string };
    if (command?.action === "install" || command?.action === "remove")
      this.resourcesIdle();
    return new Market(this.options.home!, () =>
      AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(180_000)]),
    ).request(request as import("./market.ts").MarketRequest);
  }
  /** 客户端上次给的技能设置。没给过时只加载 Ogma 自己找到的技能。 */
  private clientSkills?: ClientSkills;
  async reloadResources(clientSkills = this.clientSkills) {
    this.resourcesIdle();
    const config = JSON.parse(
      await readResourceConfigText(this.options.home!, this.lifecycle.signal),
    );
    let resources!: Resources;
    const instructions = await loadInstructions(
      this.options.cwd,
      (next) => {
        resources = next;
      },
      installedSkillDirectories(this.options.home!, config),
      this.options.home,
      clientSkills,
    );
    const branch = await repositoryBranch(this.options.cwd);
    this.resourcesIdle();
    this.clientSkills = clientSkills;
    this.instructions = instructions;
    this.gitBranch = branch;
    this.resources.skills = resources.skills;
    this.resources.instructions = resources.instructions;
    for (const agent of this.agents.values()) {
      agent.options.system = this.systemInstructions(agent.options.session);
      agent.options.readonlyResources = resources.skills.map(
        (skill) => skill.path,
      );
    }
    return {
      skills: resources.skills.length,
      instructions: resources.instructions.length,
    };
  }
  /** Branch read when instructions last loaded; undefined outside a repository. */
  private gitBranch?: string;
  private systemInstructions(session: Session) {
    const base = systemInstructions({
      session,
      workspace: this.instructions,
      gitBranch: this.gitBranch,
      sandbox:
        this.sandboxPolicy ??
        resolveSandboxPolicy({}, { ogmaHome: this.options.home! }),
      role: this.delegations.roles.get(session.id),
      client: this.clientSetup(session.id),
    });
    if (!this.goals.get(session.id)) return base;
    return (
      base +
      "\n\n## Goal mode\nKeep working autonomously step by step until every requirement is implemented, tested, and verified. Do not stop early unless blocked or awaiting user approval."
    );
  }
  private readonly goals = new Map<string, boolean>();
  isGoal(sessionId: string): boolean {
    return this.goals.get(sessionId) === true;
  }
  setGoal(session: Session, active: boolean) {
    if (active) this.goals.set(session.id, true);
    else this.goals.delete(session.id);
    this.agents.delete(session.id);
  }
  private scheduler?: JobScheduler;
  private catalog?: ProviderCatalog;
  private credentials?: FileCredentials;
  /** `codemode.engine` in config.json: whose code execution runs codemode. */
  codemodeEngine: "auto" | "native" | "local" = "auto";
  /** `budget` in config.json: daily and monthly spend caps across sessions. */
  spendCaps: SpendCaps = {};
  /** `sandbox` in config.json, resolved; read when each command starts. */
  sandboxPolicy?: SandboxPolicy;
  /** `fallback` in config.json: `provider/model` names tried when the model is unavailable. */
  fallbackModels: string[] = [];
  /** `subagentModel` in config.json: for subagents whose role names none. */
  subagentModel?: string;
  /**
   * `lightModel` in config.json: a cheaper model for titles, suggested
   * prompts and context summaries; the session's own model when absent.
   */
  lightModel?: string;
  get spend() {
    return new PersistentSpendLedger(this.store, this.spendCaps);
  }
  reloadProviderCatalog() {
    this.catalog = undefined;
  }
  providerCatalog() {
    this.credentials ??= new FileCredentials(this.options.home!);
    return (this.catalog ??= new ProviderCatalog(
      this.options.home!,
      this.credentials,
    ));
  }
  private readonly ownsStore: boolean;
  private constructor(
    readonly options: RuntimeOptions,
    readonly store: SQLiteStore,
    ownsStore = true,
  ) {
    this.ownsStore = ownsStore;
    if (options.sharedCatalog) {
      this.credentials = options.sharedCatalog.credentials;
      this.catalog = options.sharedCatalog.catalog;
    }
    this.childRecords = new ChildTasks(store);
    this.asides = new Asides({
      store,
      closing: this.lifecycle.signal,
      spend: () => this.spend,
      model: (session, light) =>
        this.provider(
          light && this.lightModel
            ? namedModel(this.lightModel)
            : (session.modelSelection ?? this.defaultSelection()),
        ),
    });
  }
  private planningState?: Planning;
  get planning() {
    return (this.planningState ??= new Planning(this.options.home!));
  }
  private planTools = new Set<Tool>();
  /** `hooks` in config.json: commands run on tool and run events. */
  private hooks?: import("./hooks.ts").Hooks;
  /** Configured language servers; edits report their diagnostics. */
  private languageServers?: import("@ogma/tools/lsp").LanguageServers;
  private async planningIdle(session: Session) {
    await this.session(session.id);
    if (
      this.agents.get(session.id)?.busy ||
      this.agents.get(session.id)?.pendingPrompts().length ||
      this.initializingAgents.has(session.id)
    )
      throw Error(
        "Finish or cancel the run and queued messages before changing Plan mode",
      );
    if (
      this.terminals.list(session.id).some((t) => t.state !== "exited") ||
      this.childTasks(session.id).some((t) =>
        ["starting", "running", "stopping"].includes(t.state),
      )
    )
      throw Error(
        "Stop background terminals and child tasks before changing Plan mode",
      );
    await this.planning.load(session.id);
  }
  private async changePlanning<T>(session: Session, change: () => Promise<T>) {
    await this.planningIdle(session);
    const lease = await this.store.acquireLease(session.id, randomUUID());
    if (!lease)
      throw Error("Session is running elsewhere; Plan change refused");
    try {
      await this.planning.load(session.id, true);
      return await change();
    } finally {
      await this.store.releaseLease(session.id, lease);
    }
  }
  async setPlanning(session: Session, active: boolean) {
    return this.changePlanning(session, () =>
      this.planning.setActive(session.id, active),
    );
  }
  /** Reported plan progress plus the edits actually recorded since approval. */
  async planProgress(sessionId: string) {
    const progress = this.planning.progress(sessionId);
    if (!progress || progress.approvedAt === undefined) return progress;
    const since = progress.approvedAt;
    const recordedEdits = (await this.changes.list(sessionId)).filter(
      (entry) => entry.timestamp >= since,
    ).length;
    return {
      ...(await planEvidence(sessionId, progress, this.review, this.store)),
      recordedEdits,
    };
  }
  async approvePlan(session: Session, id: string) {
    return this.changePlanning(session, () =>
      this.planning.approve(session.id, id),
    );
  }
  executionHistory(sessionId: string) {
    return executionHistory(this.store, sessionId);
  }
  executionHistoryPage(sessionId: string, cursor: ExecutionHistoryCursor = {}) {
    return executionHistoryPage(this.store, sessionId, cursor);
  }
  executionHistoryDetail(sessionId: string, id: string, snapshot?: number) {
    return executionHistoryDetail(this.store, sessionId, id, snapshot);
  }
  readonly terminals = new TerminalManager();
  private restoredTerminals = new Map<
    string,
    {
      id: string;
      owner: string;
      command: string;
      state: string;
      exitCode?: number;
      output: string;
      processNote?: string;
    }
  >();
  private persistTerminal(id: string) {
    const record = this.terminals.records.get(id);
    if (!record) return;
    const detail = this.terminals.detail(record.owner, id);
    // Best effort: a lost history row must not affect the live terminal.
    void this.store
      .saveTerminalRecord({
        id,
        owner: record.owner,
        command: detail.command,
        state: detail.state,
        exitCode: detail.exitCode,
        output: detail.output,
        processNote: detail.processNote,
      })
      .catch(() => {});
  }
  async loadTerminals(owner: string) {
    const rows = await this.store.terminalRecords(owner);
    for (const [id, row] of this.restoredTerminals)
      if (row.owner === owner) this.restoredTerminals.delete(id);
    for (const row of rows) this.restoredTerminals.set(row.id, row);
  }
  /** Live terminals plus saved ones from earlier hosts, which are read-only. */
  terminalList(owner: string) {
    const live = this.terminals.list(owner);
    const ids = new Set(live.map((t) => t.id));
    const restored = [...this.restoredTerminals.values()]
      .filter((row) => row.owner === owner && !ids.has(row.id))
      .map((row) => ({
        id: row.id,
        command: row.command,
        output: row.output,
        dropped: 0,
        exitCode: row.exitCode,
        exitSignal: undefined as number | undefined,
        cleanup: "not requested",
        stopError: undefined as string | undefined,
        processNote: row.processNote
          ? `Historical observation: ${row.processNote}`
          : undefined,
        // Without an observed exit, the process outcome is unknown.
        state: row.state === "exited" ? "exited" : "unknown after host restart",
        restored: true,
      }));
    return [...restored, ...live.map((t) => ({ ...t, restored: false }))];
  }
  private childRecords: ChildTasks;
  loadChildTasks(parent: string) {
    return this.childRecords.load(parent);
  }
  childTasks(parent: string) {
    return this.childRecords.list(parent);
  }
  stopChild(parent: string, id: string) {
    this.childRecords.stop(parent, id);
  }
  private changeReview?: ChangeReview;
  get review() {
    return (this.changeReview ??= new ChangeReview(
      this.store,
      this.changes,
      new ChangeObservations(this.options.home!),
    ));
  }
  private changeJournal?: ChangeJournal;
  get changes() {
    return (this.changeJournal ??= new ChangeJournal(this.options.home!));
  }
  async rollbackChange(session: Session, id: string, signal: AbortSignal) {
    return this.applyRecordedChange(session, id, signal, "rollback");
  }
  async redoChange(session: Session, id: string, signal: AbortSignal) {
    return this.applyRecordedChange(session, id, signal, "redo");
  }
  /** Replaces the file content a recorded change left with `text`. */
  async amendChange(
    session: Session,
    id: string,
    text: string,
    signal: AbortSignal,
  ) {
    return this.applyRecordedChange(session, id, signal, "amend", text);
  }
  private async applyRecordedChange(
    session: Session,
    id: string,
    signal: AbortSignal,
    action: "rollback" | "redo" | "amend",
    text = "",
  ) {
    await this.session(session.id);
    await this.planning.load(session.id, true);
    if (this.planning.get(session.id).active)
      throw Error(`Plan mode is read-only; ${action} is unavailable`);
    if ([...this.agents.values()].some((agent) => agent.busy))
      throw Error(`Finish or cancel running tasks before ${action}.`);
    const active = AbortSignal.any([
      signal,
      this.lifecycle.signal,
      AbortSignal.timeout(15000),
    ]);
    const lease = await this.store.acquireLease(session.id, randomUUID());
    if (!lease) throw Error(`Session is running elsewhere; ${action} refused.`);
    const note = (text: string) =>
      this.store.append(
        session.id,
        "message",
        { message: { role: "user", text, timestamp: Date.now() } },
        lease,
      );
    try {
      const { entry } = await this.changes.detail(session.id, id);
      active.throwIfAborted();
      await note(
        `The user requested ${action} of file change ${id} at ${entry.path}. If no result follows, inspect the file before continuing; the outcome is unknown.`,
      );
      try {
        const checkpoint = async () => {
          active.throwIfAborted();
          await this.store.assertLease(session.id, lease);
        };
        if (action === "amend")
          await this.changes.amend(session.id, id, text, active, checkpoint);
        else await this.changes[action](session.id, id, active, checkpoint);
        await note(
          `File ${action} completed: ${entry.path}. ${action === "redo" ? "The recorded edit was reapplied." : action === "amend" ? "The user replaced the contents this edit left." : entry.before === null ? "The newly created file was removed." : "The contents before this edit were restored."} Read the file again before further changes.`,
        );
      } catch (error) {
        await note(
          `File ${action} did not complete cleanly: ${String(error)}. Inspect the file and change record before retrying.`,
        );
        throw error;
      }
    } finally {
      await this.store.releaseLease(session.id, lease);
    }
  }
  get permissionMode(): PermissionMode {
    return this.options.permissionMode ?? "ask";
  }
  /** Modes set for one session, by session. In memory only. */
  private readonly sessionModes = new Map<string, PermissionMode>();
  /**
   * The mode that governs a session: its own, else the workspace's. A
   * subagent follows the session that started it. Undefined when neither was
   * chosen, which asks like "ask" and also before workspace changes.
   */
  private modeOf(sessionId: string): PermissionMode | undefined {
    return (
      this.sessionModes.get(this.approvalAuthority(sessionId)) ??
      this.options.permissionMode
    );
  }
  sessionPermissionMode(sessionId: string): PermissionMode {
    return this.modeOf(sessionId) ?? "ask";
  }
  /**
   * Sets (or with undefined clears) the mode of one session. Unlike
   * `setPermissionMode` it is not saved, leaves the workspace's other sessions
   * alone and may change during a run: the next tool call uses it, while
   * commands already running and questions already asked stay as they are.
   */
  setSessionPermissionMode(
    sessionId: string,
    mode: PermissionMode | undefined,
  ) {
    if (mode === undefined) this.sessionModes.delete(sessionId);
    else this.sessionModes.set(sessionId, permissionModeSchema.parse(mode));
  }
  private workspaceTrusted(sessionId: string) {
    const mode = this.modeOf(sessionId);
    return mode === undefined
      ? (this.options.trusted ?? false)
      : mode !== "auto";
  }
  /** Operations allowed for the rest of a session, by approval authority. In memory only. */
  private readonly grants = new Map<string, Map<string, string>>();
  /** What "Allow for this session" has allowed in a session, newest last. */
  sessionGrants(sessionId: string) {
    const grants = this.grants.get(this.approvalAuthority(sessionId));
    return [...(grants ?? [])].map(([key, label]) => ({ key, label }));
  }
  /** Forget one remembered operation, or all of a session's when `key` is omitted. */
  revokeSessionGrants(sessionId: string, key?: string) {
    const authority = this.approvalAuthority(sessionId);
    if (key === undefined) return this.grants.delete(authority);
    return this.grants.get(authority)?.delete(key) ?? false;
  }
  /** Append the language server's diagnostics to a successful edit. */
  private async withDiagnostics(result: ToolResult, context: ToolContext) {
    const path = (result.data as { path?: unknown } | undefined)?.path;
    if (!this.languageServers || result.isError || typeof path !== "string")
      return result;
    const report = await this.languageServers
      .afterWrite(path, {
        cwd: context.cwd,
        sessionId: context.sessionId,
        signal: context.signal,
        // Its own request, so neither auto mode nor a session grant for the
        // edit can start a server.
        approve: (reason) =>
          this.approve(
            {
              id: randomUUID(),
              sessionId: context.sessionId,
              scope: context.scope,
              tool: "lsp_start",
              reason,
              arguments: { path },
            },
            context.signal,
          ).then((answer) => answer === true),
      })
      .catch((error) => {
        context.signal.throwIfAborted();
        return `LSP diagnostics unavailable: ${(error as Error).message}`;
      });
    return report ? { ...result, text: `${result.text}\n\n${report}` } : result;
  }
  private async approve(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<boolean | DetailedAnswer> {
    signal.throwIfAborted();
    const mode = this.modeOf(request.sessionId);
    if (mode === "full") return true;
    if (mode === "auto") {
      const allowed = await canAutoApprove(request, this.options.cwd).catch(
        () => false,
      );
      signal.throwIfAborted();
      if (allowed) return true;
    }
    const key = await sessionGrantKey(request, this.options.cwd).catch(
      () => undefined,
    );
    signal.throwIfAborted();
    const authority = this.approvalAuthority(request.sessionId);
    const grants = this.grants.get(authority);
    if (key && grants?.has(key)) return true;
    const answer = await this.options.approve(
      key ? { ...request, grantable: true } : request,
      signal,
    );
    const remember = (grant: string, granted: PermissionRequest) => {
      const next = this.grants.get(authority) ?? new Map<string, string>();
      next.set(grant, grantLabel(granted));
      this.grants.set(authority, next);
    };
    if (typeof answer === "object") {
      if (answer.allow && answer.session) {
        // What was allowed is the new command; it may need asking every time.
        const changed = {
          ...request,
          arguments: { ...request.arguments, command: answer.command },
        };
        const grant = await sessionGrantKey(changed, this.options.cwd).catch(
          () => undefined,
        );
        signal.throwIfAborted();
        if (grant) remember(grant, changed);
      }
      return answer;
    }
    if (answer === "session" && key) remember(key, request);
    return answer === true || answer === "session";
  }
  async preparePrompt(session: Session, text: string, signal?: AbortSignal) {
    const activeSignal = signal
      ? AbortSignal.any([signal, this.lifecycle.signal])
      : this.lifecycle.signal;
    activeSignal.throwIfAborted();
    const agent = await this.agent(session);
    const { preparePrompt } = await import("./attachments.ts");
    return preparePrompt(text, {
      cwd: session.cwd,
      signal: activeSignal,
      supportsImages: agent.options.provider.supportsImages,
      approve: (file) => {
        const request: PermissionRequest = {
          id: randomUUID(),
          sessionId: session.id,
          tool: "attach_file",
          arguments: { path: file.path, reference: file.reference },
          capability: { kind: "file", path: file.path, write: false },
          reason: `Attach ${file.path}${file.outside ? " outside the workspace" : ""}${file.sensitive ? " (sensitive path)" : ""}. Its contents will be sent to the selected model.`,
        };
        // A harmless canonical target does not erase a sensitive user-facing
        // alias (for example .env -> config). Auto approval must review it.
        return file.sensitive && this.modeOf(session.id) !== "full"
          ? this.options
              .approve(request, activeSignal)
              .then((answer) => answer === true || answer === "session")
          : this.approve(request, activeSignal).then(
              (answer) => answer === true,
            );
      },
    });
  }
  async setPermissionMode(mode: PermissionMode) {
    const next = permissionModeSchema.parse(mode);
    if (
      this.pluginExecution?.busy ||
      this.delegations.pending > 0 ||
      this.initializingAgents.size > 0 ||
      [...this.agents.values()].some((agent) => agent.busy)
    )
      throw Error("Finish or cancel the run before changing permissions.");
    const previous = this.options.permissionMode;
    this.options.permissionMode = next;
    try {
      await savePermissionMode(this.options.home!, this.options.cwd, next);
    } catch (error) {
      this.options.permissionMode = previous;
      throw error;
    }
    return next;
  }
  static async open(options: RuntimeOptions, store?: SQLiteStore) {
    const home = options.home ?? join(homedir(), ".ogma");
    await mkdir(home, { recursive: true, mode: 0o700 });
    options = withSavedModel(options, await readModelDefault(home));
    const ownsStore = !options.sharedStore;
    const runtime = new Runtime(
      { ...options, home, cwd: resolve(options.cwd) },
      store ?? (await SQLiteStore.open(join(home, "sessions.sqlite"))),
      ownsStore,
    );
    try {
      // 步骤的顺序就是工具发给模型的顺序，不要调换。
      await runtime.loadWorkspaceTools();
      runtime.registerPlanTools();
      await runtime.loadTerminalAndWeb();
      const installedSkills = await runtime.loadConfig();
      await runtime.loadResources(installedSkills);
      runtime.registerDelegationTools();
      return runtime;
    } catch (error) {
      await runtime.close();
      throw error;
    }
  }
  /** 读写文件、搜索、命令和 Git。只读的几个在计划模式下也能用。 */
  private async loadWorkspaceTools() {
    await this.plugins.load(
      codingPlugin({
        changes: this.changes,
        trusted: (id) => this.workspaceTrusted(id),
        fullAccess: (id) => this.modeOf(id) === "full",
        reviewReads: (id) => this.modeOf(id) === "auto",
        sandbox: () => this.sandboxPolicy,
      }),
    );
    for (const name of ["read_file", "list_files", "search"])
      this.planTools.add(this.tools.get(name)!);
  }
  private registerPlanTools() {
    this.tools.register(askUserTool(() => this.options.askUser));
    this.tools.register(submitPlanTool(this.planning));
    this.tools.register(updatePlanStepTool(this.planning));
    for (const name of ["ask_user", "submit_plan"])
      this.planTools.add(this.tools.get(name)!);
  }
  private async loadTerminalAndWeb() {
    this.terminals.onChange = (id) => this.persistTerminal(id);
    const { terminalPlugin } = await import("@ogma/tools/terminal");
    await this.plugins.load(
      terminalPlugin(
        (id) => this.workspaceTrusted(id),
        (id) => this.modeOf(id) === "full",
        this.terminals,
        () => this.sandboxPolicy,
      ),
    );
    const { webFetchPlugin } = await import("@ogma/tools/web-fetch");
    await this.plugins.load(webFetchPlugin());
    // Reading a page changes nothing locally; it still asks before each fetch.
    this.planTools.add(this.tools.get("web_fetch")!);
    const { webSearchPlugin } = await import("@ogma/tools/web-search");
    await this.plugins.load(webSearchPlugin());
    this.planTools.add(this.tools.get("web_search")!);
  }
  /**
   * 读取 config.json，按固定顺序加载可选能力，返回配置里的技能目录。
   *
   * 大部分模块在启用后才导入，不拖慢默认启动。配置有错就让启动失败，
   * 不会带着一半的配置运行；只有“文件不存在”按没有配置处理。
   */
  private async loadConfig() {
    const home = this.options.home!;
    let installedSkills: string[] = [];
    try {
      const config = JSON.parse(
        await readResourceConfigText(home, this.lifecycle.signal),
      );
      installedSkills = installedSkillDirectories(home, config);
      const { engine, ...limits } = CodemodeConfig.parse(config.codemode ?? {});
      this.codemodeEngine = engine ?? "auto";
      this.spendCaps = BudgetConfig.parse(config.budget ?? {});
      this.sandboxPolicy = resolveSandboxPolicy(config.sandbox, {
        ogmaHome: home,
      });
      this.fallbackModels = FallbackConfig.parse(config.fallback ?? []);
      this.subagentModel = ModelRoleConfig.parse(config.subagentModel);
      this.lightModel = ModelRoleConfig.parse(config.lightModel);
      if (config.hooks !== undefined) {
        const { Hooks, HooksConfig } = await import("./hooks.ts");
        this.hooks = new Hooks(HooksConfig.parse(config.hooks));
      }
      await this.plugins.load(codemodePlugin(limits));
      for (const entry of config.plugins ?? []) {
        if (entry.trusted !== true || typeof entry.path !== "string")
          throw Error("Plugin entries require a path and trusted:true");
        const module = await import(
          pathToFileURL(resolve(home, entry.path)).href
        );
        await this.plugins.load(module.default, true);
      }
      if (config.browser?.enabled) {
        const { browserPlugin } = await import("@ogma/tools/browser");
        await this.plugins.load(browserPlugin());
      }
      if (config.index?.enabled) {
        const { indexPlugin, EmbeddingConfig } =
          await import("@ogma/tools/indexer");
        await this.plugins.load(
          indexPlugin(
            this.store,
            config.index.embedding
              ? EmbeddingConfig.parse(config.index.embedding)
              : undefined,
          ),
        );
      }
      if (Object.keys(config.lspServers ?? {}).length) {
        const { lspPlugin, LspServers, LanguageServers } =
          await import("@ogma/tools/lsp");
        this.languageServers = new LanguageServers(
          LspServers.parse(config.lspServers),
        );
        await this.plugins.load(lspPlugin(this.languageServers));
      }
      if (Object.keys(config.mcpServers ?? {}).length) {
        const { mcpPlugin, MCPConfig } = await import("@ogma/tools/mcp");
        await this.plugins.load(
          mcpPlugin(MCPConfig.parse(config.mcpServers)),
          true,
        );
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return installedSkills;
  }
  private async loadResources(installedSkills: string[]) {
    this.gitBranch = await repositoryBranch(this.options.cwd);
    this.instructions = await loadInstructions(
      this.options.cwd,
      (resources) => {
        this.resources.skills = resources.skills;
        this.resources.instructions = resources.instructions;
      },
      installedSkills,
      this.options.home,
    );
  }
  private registerDelegationTools() {
    this.tools.register(
      subagentTool(
        {
          home: this.options.home!,
          store: this.store,
          tools: this.tools,
          children: this.childRecords,
          defaultModel: () => this.subagentModel,
          busyAgents: () =>
            [...this.agents.values()].filter((a) => a.busy).length,
          checkModel: (selection) => this.provider(selection),
          agent: (session, depth, budget) => this.agent(session, depth, budget),
          forgetAgent: (id) => this.agents.delete(id),
          withCancellation: (agent, signal, execute) =>
            this.withCancellation(agent, signal, execute),
        },
        this.delegations,
      ),
    );
    this.tools.register(taskGraphTool());
    this.tools.register(
      toolSearchTool(this.tools, (tool, sessionId) =>
        this.clientToolVisible(tool, sessionId),
      ),
    );
    this.tools.register(scheduleTaskTool(this.store));
    this.tools.register(listJobsTool(this.store));
  }
  defaultSelection(): ModelSelection {
    if (this.options.demo)
      return {
        provider: "demo",
        model: "offline",
        settings: isBuiltinDemo(this.options)
          ? { ...this.options.settings }
          : {},
      };
    return {
      provider: this.options.provider ?? "anthropic",
      model: this.options.model ?? "claude-sonnet-4-6",
      settings: {
        ...this.options.settings,
        ...(this.options.reasoning && !this.options.settings?.reasoning
          ? { reasoning: this.options.reasoning }
          : {}),
      },
      ...(this.options.baseUrl ? { baseUrl: this.options.baseUrl } : {}),
      ...(this.options.endpointCapabilities
        ? { endpointCapabilities: this.options.endpointCapabilities }
        : {}),
    };
  }
  async provider(
    selection = this.defaultSelection(),
  ): Promise<ProviderAdapter> {
    if (isBuiltinDemo(selection)) {
      const { demoProvider } = await import("@ogma/provider");
      validateCapabilitySettings(
        await this.providerCatalog().capabilities(selection),
        selection.settings,
      );
      return {
        ...demoProvider(),
        contextWindow: selection.settings.contextWindow ?? 32000,
      };
    }
    const custom =
      !selection.baseUrl &&
      !selection.account &&
      this.plugins.providers.get(selection.provider);
    if (custom) return custom();
    const { createProvider } = await import("@ogma/provider");
    // Models found by an earlier /model refresh resolve like table ones.
    await this.providerCatalog().loadDiscovered();
    const credentials = (this.credentials ??= new FileCredentials(
      this.options.home!,
    ));
    // Another account has only its saved credential, never the environment's.
    if (
      selection.account !== undefined &&
      !(await credentials.read(
        accountKey(selection.provider, selection.account),
      ))
    )
      throw Error(`${modelName(selection)} is not signed in`);
    return await createProvider({
      ...selection,
      codemode: this.codemodeEngine,
      credentials: accountCredentials(
        credentials,
        selection.provider,
        selection.account,
      ),
    });
  }
  async setModel(
    session: Session,
    provider: string,
    model: string,
    settings?: ModelSettings,
    baseUrl?: string,
    endpointCapabilities?: EndpointCapabilities,
    /** Another account of the provider; null for its default account. */
    account?: string | null,
  ) {
    const agent = this.agents.get(session.id);
    if (
      agent?.busy ||
      this.pluginExecution?.current(session.id) ||
      this.initializingAgents.has(session.id)
    )
      throw Error("Stop active runs before changing model");
    const saved = await this.session(session.id);
    const previous = saved.modelSelection ?? this.defaultSelection();
    const endpoint =
      baseUrl ??
      (previous.provider === provider ? previous.baseUrl : undefined);
    const defaults =
      (await readModelDefault(this.options.home!)) ?? this.defaultSelection();
    const chosen =
      account === undefined
        ? previous.provider === provider
          ? previous.account
          : undefined
        : (account ?? undefined);
    const target = { provider, model, baseUrl: endpoint, account: chosen };
    const inherited = sameModel(previous, target)
      ? previous
      : sameModel(defaults, target)
        ? defaults
        : undefined;
    const selection: ModelSelection = {
      provider,
      model,
      ...(chosen ? { account: chosen } : {}),
      settings: {
        ...(settings ?? inherited?.settings),
      },
      ...(endpoint ? { baseUrl: endpoint } : {}),
      ...((endpointCapabilities ?? inherited?.endpointCapabilities)
        ? {
            endpointCapabilities:
              endpointCapabilities ?? inherited?.endpointCapabilities,
          }
        : {}),
    };
    const next = await this.provider(selection);
    const updated = await this.store.setSessionModel(session.id, selection);
    if (agent) {
      agent.options.provider = next;
      agent.options.session = updated;
    }
    if (!isBuiltinDemo(selection)) this.options.demo = false;
    return updated;
  }
  async saveDefaultSelection(selection: ModelSelection) {
    await this.provider(selection); // Validate before replacing the saved defaults.
    await this.providerCatalog().saveDefault(selection);
    this.options.demo = isBuiltinDemo(selection);
    this.options.provider = selection.provider;
    this.options.model = selection.model;
    this.options.settings = { ...selection.settings };
    this.options.reasoning = undefined;
    this.options.baseUrl = selection.baseUrl;
    this.options.endpointCapabilities = selection.endpointCapabilities;
  }
  async agent(session: Session, depth = 0, budget?: RunBudget) {
    this.lifecycle.signal.throwIfAborted();
    const existing = this.agents.get(session.id);
    if (existing) return existing;
    const pending = this.initializingAgents.get(session.id);
    if (pending) return pending;
    const initialization = this.createAgent(session, depth, budget);
    this.initializingAgents.set(session.id, initialization);
    try {
      return await initialization;
    } finally {
      this.initializingAgents.delete(session.id);
    }
  }
  private async createAgent(
    session: Session,
    depth: number,
    budget?: RunBudget,
  ) {
    if (!session.modelSelection) {
      session = await this.store.setSessionModel(
        session.id,
        this.defaultSelection(),
      );
      this.lifecycle.signal.throwIfAborted();
    }
    const outputDirectory = join(this.options.home!, "outputs", session.id);
    await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
    this.lifecycle.signal.throwIfAborted();
    const primary = withRetry(await this.provider(session.modelSelection));
    const provider = withFallback(
      primary,
      this.fallbackModels
        .filter(
          (name) =>
            name !==
            modelName(session.modelSelection ?? this.defaultSelection()),
        )
        .map((name) => async () => ({
          ...(await this.provider(namedModel(name))),
          label: name,
        })),
    );
    this.lifecycle.signal.throwIfAborted();
    const [cursor, lastRunEvent] = await Promise.all([
      this.store.latestSeq(session.id),
      this.store.latestRunEvent(session.id),
    ]);
    this.lifecycle.signal.throwIfAborted();
    await this.planning.load(session.id);
    const agent = new Agent({
      capturePlan: () =>
        this.planning.reference(session.id) ??
        this.delegations.plans.get(session.id),
      executeTool: (tool, args, context) => {
        const run = async () => {
          await context.checkpoint?.();
          const before = await this.hooks?.before(tool.name, args, context);
          if (before?.blocked) return { text: before.blocked, isError: true };
          const refused = await this.options.clientHooks?.before(
            tool.name,
            args,
            context,
          );
          if (refused) return { text: refused, isError: true };
          let result = await tool.execute(args, context);
          if (tool.name === "write_file" || tool.name === "edit_file")
            result = await this.withDiagnostics(result, context);
          const notes = [
            ...(before?.warnings ?? []),
            ...((await this.hooks?.after(tool.name, args, result, context)) ??
              []),
          ];
          const note = await this.options.clientHooks?.after(
            tool.name,
            args,
            result,
            context,
          );
          if (note) notes.push(note);
          return notes.length
            ? { ...result, text: `${result.text}\n\n${notes.join("\n")}` }
            : result;
        };
        return tool.name === "shell" || this.plugins.observedTools.has(tool)
          ? this.review.observations.capture(
              context.sessionId,
              context.cwd,
              {
                source: tool.name === "shell" ? "shell" : "plugin",
                callId: context.callId,
                ...(context.parentCallId
                  ? { parentCallId: context.parentCallId }
                  : {}),
                tool: tool.name,
                runId: context.runId,
                ...(context.plan ? { plan: context.plan } : {}),
              },
              run,
            )
          : run();
      },
      toolPolicy: {
        refresh: () => this.planning.load(session.id, true),
        allowed: (tool) =>
          // A subagent started with a tool list sees only those tools.
          (this.delegations.tools.get(session.id)?.has(tool.name) ?? true) &&
          this.clientToolVisible(tool.name, session.id) &&
          // Progress reporting is only meaningful while an approved plan runs.
          (tool.name === "update_plan_step"
            ? this.planning.progress(session.id) !== null
            : !this.planning.get(session.id).active ||
              this.planTools.has(tool)),
        refusal: (tool) =>
          this.clientToolVisible(tool.name, session.id)
            ? undefined
            : `Unknown tool: ${tool.name}`,
        instructions: () =>
          this.planning.get(session.id).active
            ? "\nPLAN MODE: Read-only exploration only. Use read_file, list_files, search, web_fetch, web_search. Ask clarifying questions with ask_user. Submit an actionable plan including verification with submit_plan, then end your turn. Do not edit, run commands, delegate, or claim approval. The user must review and confirm the current plan before execution."
            : "",
      },
      outputDirectory,
      readonlyResources: this.resources.skills.map((s) => s.path),
      roots: () => this.clientSetup(session.id)?.additionalDirectories ?? [],
      session,
      store: this.store,
      pendingStore: this.store,
      steeringStore: this.store,
      provider,
      summaryModel: async () =>
        this.lightModel
          ? this.provider(namedModel(this.lightModel))
          : undefined,
      tools: this.tools,
      approve: (request, signal) => this.approve(request, signal),
      depth,
      maxTurns: depth ? maxTaskCalls : maxRunCalls,
      budget: budget ?? {
        usage: { input: 0, output: 0, cost: 0 },
        maxCost: maxRunCost,
        modelCallsLeft: maxRunCalls,
        perRun: { modelCalls: maxRunCalls, cost: maxRunCost },
        ledger: this.spend,
      },
      saveArtifact: async (callId, result) => {
        const folder = join(this.options.home!, "artifacts", session.id);
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const path = join(folder, sha256Hex(callId) + ".json");
        await writeFile(path, JSON.stringify(result), { mode: 0o600 });
        return path;
      },
      system: this.systemInstructions(session),
    });
    await agent.restorePending();
    if (this.hooks?.size)
      agent.subscribe((event) => {
        if (event.type === "run.end")
          void this.hooks
            ?.runEnd({
              sessionId: session.id,
              cwd: session.cwd,
              runId: event.data.runId,
              status: event.data.status,
            })
            .catch(() => {});
      });
    this.lifecycle.signal.throwIfAborted();
    agent.initializeCursor(cursor, lastRunEvent);
    agent.subscribe((event) => {
      for (const observer of this.observers)
        try {
          observer(event);
        } catch (error) {
          console.error(
            `Event observer failed on ${event.type}: ${String(error)}`,
          );
        }
      if (!this.planning.get(session.id).active) this.plugins.dispatch(event);
    });
    this.agents.set(session.id, agent);
    return agent;
  }
  private async withCancellation<T>(
    agent: Agent,
    signal: AbortSignal | undefined,
    execute: () => Promise<T>,
  ) {
    signal = signal
      ? AbortSignal.any([signal, this.lifecycle.signal])
      : this.lifecycle.signal;
    const cancel = () => agent.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      const result = await execute();
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  async session(id?: string, continueLatest = false) {
    if (id) {
      const found = await this.store.session(id);
      if (!found) throw Error("Session not found");
      if (found.cwd !== this.options.cwd)
        throw Error(
          `Session belongs to a different workspace: ${JSON.stringify(found.cwd)}. Select it with --cwd.`,
        );
      return found;
    }
    if (continueLatest) {
      const latest = await this.store.sessionToResume(this.options.cwd);
      if (latest) return latest;
    }
    return this.store.createSession(
      this.options.cwd,
      undefined,
      undefined,
      this.defaultSelection(),
    );
  }
  private async deriveSession<T>(
    parent: Session,
    publish: (childId: string) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const childId = randomUUID();
    try {
      // Prepare read-only state before SQLite makes the child discoverable.
      await this.planning.load(parent.id, true);
      const state = this.planning.get(parent.id);
      await this.planning.load(childId);
      if (state.active) {
        await this.planning.setActive(childId, true);
        if (state.plan) await this.planning.propose(childId, state.plan);
      }
      signal?.throwIfAborted();
      this.lifecycle.signal.throwIfAborted();
      return await publish(childId);
    } catch (error) {
      try {
        // An interrupted worker reply may hide a committed child. Only remove
        // its Plan files when the store confirms it was never published.
        if (!(await this.store.session(childId)))
          await this.planning.removeSession(childId);
      } catch {
        // Keep the prepared state if publication or cleanup is uncertain.
      }
      throw error;
    }
  }
  /** 会话之外的一次性模型调用：起标题、猜下一句、旁问。 */
  private readonly asides: Asides;
  /** 用轻量模型起标题并改名。会话还没有文字，或模型没给出标题时返回 undefined。 */
  async generateTitle(session: Session, signal?: AbortSignal) {
    const title = await this.asides.title(session, signal);
    return title ? this.renameSession(session.id, title) : undefined;
  }
  suggestNext(session: Session, signal?: AbortSignal) {
    return this.asides.suggestNext(session, signal);
  }
  sideQuestion(
    session: Session,
    question: string,
    signal?: AbortSignal,
    onText?: (text: string) => void | Promise<void>,
  ) {
    return this.asides.sideQuestion(session, question, signal, onText);
  }
  /**
   * Rolls back the file edits of every run from `fromSeq` on, newest first.
   * Not a transaction: it stops at the first conflict and reports it.
   */
  async rewindCode(session: Session, fromSeq: number, signal: AbortSignal) {
    const runs = new Set<string>();
    let after = fromSeq - 1;
    for (;;) {
      const events = await this.store.events(session.id, after, 500);
      for (const event of events)
        if (event.type === "run.start" && typeof event.data.runId === "string")
          runs.add(event.data.runId);
      if (events.length < 500) break;
      after = events.at(-1)!.seq;
    }
    const targets = (await this.changes.list(session.id))
      .filter(
        (change) =>
          change.state === "committed" &&
          change.runId &&
          runs.has(change.runId),
      )
      .sort((a, b) => b.timestamp - a.timestamp);
    const rolledBack: string[] = [];
    for (const change of targets) {
      try {
        await this.rollbackChange(session, change.id, signal);
      } catch (error) {
        return {
          rolledBack,
          conflict: {
            changeId: change.id,
            path: change.path,
            message: (error as Error).message,
          },
        };
      }
      rolledBack.push(change.id);
    }
    return { rolledBack };
  }
  /**
   * Branch the session; with `beforeSeq`, the branch ends just before that
   * message. With `cwd` the branch belongs to that workspace, not this one.
   */
  async fork(session: Session, beforeSeq?: number, cwd?: string) {
    await this.session(session.id);
    return this.deriveSession(session, (childId) =>
      this.store.forkSession(session.id, childId, beforeSeq, cwd),
    );
  }
  /** The user's messages in a session, newest first, as branch points. */
  async forkPoints(session: Session) {
    await this.session(session.id);
    return this.store.userPrompts(session.id);
  }
  async renameSession(id: string, title: string) {
    await this.session(id);
    const updated = await this.store.renameSession(id, title);
    const agent = this.agents.get(id);
    if (agent) agent.options.session = updated;
    return updated;
  }
  private pluginExecution?: PluginExecutions;
  get pluginRuns() {
    return (this.pluginExecution ??= new PluginExecutions(
      this.store,
      this.plugins,
      this.planning,
      (session) => this.planningIdle(session),
      this.review.observations,
    ));
  }
  invokePlugin(
    session: Session,
    name: string,
    kind: "command" | "view",
    args: string,
    origin?: PluginInvocation,
  ) {
    return this.pluginRuns.invoke(session, name, kind, args, origin);
  }
  async exportSession(id: string, includeThinking = false) {
    const session = await this.session(id);
    const { writeSessionExport } = await import("./session-export.ts");
    return writeSessionExport(
      this.store,
      this.options.home!,
      session,
      includeThinking,
      this.lifecycle.signal,
    );
  }
  async previewCleanup(id: string) {
    const session = await this.session(id);
    const { previewStorageCleanup } = await import("./storage-cleanup.ts");
    return (await previewStorageCleanup(this.options.home!, session.id))
      .preview;
  }
  async cleanupStorage(id: string, token: string) {
    if (!/^[a-f0-9]{64}$/.test(token))
      throw Error("A confirmed cleanup preview is required");
    const session = await this.session(id);
    const idle = async () => {
      const agent = this.agents.get(id);
      if (
        agent?.busy ||
        agent?.pendingPrompts().length ||
        this.initializingAgents.has(id) ||
        this.pluginExecution?.current(id) ||
        this.terminals.list(id).some((t) => t.state !== "exited") ||
        this.childTasks(id).some((t) =>
          ["starting", "running", "stopping"].includes(t.state),
        )
      )
        throw Error(
          "Stop active work and queued messages before cleaning storage",
        );
    };
    await idle();
    const lease = await this.store.acquireLease(id, randomUUID());
    if (!lease) throw Error("Session is running elsewhere; cleanup refused");
    try {
      const { cleanStorageSnapshots } = await import("./storage-cleanup.ts");
      return await cleanStorageSnapshots(
        this.options.home!,
        session.id,
        token,
        AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(25000)]),
        async () => {
          await idle();
          await this.store.assertLease(id, lease);
        },
      );
    } finally {
      await this.store.releaseLease(id, lease);
    }
  }
  async deleteSession(id: string) {
    const session = await this.session(id);
    if (
      this.agents.get(id)?.busy ||
      this.pluginExecution?.current(id) ||
      this.initializingAgents.has(id)
    )
      throw Error("Stop the active run before deleting this session");
    await this.store.deleteSession(id);
    this.agents.delete(id);
    let cleanupError: string | undefined;
    if (/^[a-f0-9-]{36}$/i.test(session.id)) {
      try {
        await Promise.all([
          this.changes.removeSession(session.id),
          this.review.observations.removeSession(session.id),
          this.planning.removeSession(session.id),
          ...["outputs", "artifacts"].map((folder) =>
            rm(join(this.options.home!, folder, session.id), {
              recursive: true,
              force: true,
            }),
          ),
        ]);
      } catch (e) {
        cleanupError = `Session deleted; could not remove all saved outputs, changes or plans: ${String(e)}`;
      }
    }
    return { id, cleanupError };
  }
  startJobs() {
    this.lifecycle.signal.throwIfAborted();
    if (this.scheduler) return;
    this.scheduler = new JobScheduler(
      this.store,
      async (job, signal) => {
        signal.throwIfAborted();
        const session = await this.session(job.sessionId);
        signal.throwIfAborted();
        const agent = await this.agent(session);
        await this.withCancellation(agent, signal, () =>
          agent.prompt(job.task),
        );
      },
      this.options.cwd,
    );
    this.scheduler.start();
  }
  async compact(
    session: Session,
    signal?: AbortSignal,
    options?: {
      scope?: string;
      commandId?: string;
      focus?: string;
      /**
       * Keep the messages before this prompt and summarize from it on. Files
       * are left as they are.
       */
      fromSeq?: number;
      onSummary?: (summary: string) => void;
    },
  ) {
    signal?.throwIfAborted();
    const agent = await this.agent(session);
    if (agent.busy) throw Error("Stop the active run first");
    const cancellation = signal
      ? AbortSignal.any([signal, this.lifecycle.signal])
      : this.lifecycle.signal;
    const { onSummary, ...compactOptions } = options ?? {};
    return agent.compact(
      { ...compactOptions, signal: cancellation },
      (summary, runEnd, lease, activeSignal) => {
        onSummary?.(summary);
        return this.deriveSession(
          session,
          (childId) =>
            this.store.publishContinuation(
              session.id,
              childId,
              summary,
              runEnd,
              lease,
              activeSignal,
              options?.fromSeq,
            ),
          activeSignal,
        );
      },
    );
  }
  /**
   * Releases in-memory state (Agent, client setup, grants, plan cache) for an
   * idle closed session while preserving all persisted data on disk.
   */
  releaseSession(sessionId: string): boolean {
    const agent = this.agents.get(sessionId);
    if (
      agent?.busy ||
      agent?.pendingPrompts().length ||
      this.initializingAgents.has(sessionId) ||
      this.pluginExecution?.current(sessionId)
    ) {
      return false;
    }
    if (
      this.terminals.list(sessionId).some((t) => t.state !== "exited") ||
      this.childTasks(sessionId).some((t) =>
        ["starting", "running", "stopping"].includes(t.state),
      )
    ) {
      return false;
    }
    this.setClientSetup(sessionId, undefined);
    this.sessionModes.delete(sessionId);
    this.grants.delete(sessionId);
    this.goals.delete(sessionId);
    this.planningState?.evict(sessionId);
    this.agents.delete(sessionId);
    return true;
  }
  /** True when this workspace runtime holds no active sessions, agents, terminals or jobs. */
  isIdle(): boolean {
    if (
      this.closing ||
      this.pluginExecution?.busy ||
      this.delegations.pending > 0 ||
      this.initializingAgents.size > 0 ||
      this.agents.size > 0 ||
      this.scheduler
    ) {
      return false;
    }
    for (const record of this.terminals.records.values()) {
      if (record.exitCode === undefined && record.exitSignal === undefined)
        return false;
    }
    return true;
  }
  close(beforeStoreClose?: () => Promise<void>) {
    return (this.closing ??= this.shutdown(beforeStoreClose));
  }
  private async shutdown(beforeStoreClose?: () => Promise<void>) {
    this.lifecycle.abort(Error("Runtime is closing"));
    this.pluginExecution?.close();
    await this.scheduler?.stop();
    for (const agent of this.agents.values()) agent.cancel(true);
    await Promise.all(
      [...this.agents.values()].map((agent) => agent.queueSettled()),
    );
    const deadline = Date.now() + 5000;
    while (
      (this.initializingAgents.size > 0 ||
        this.pluginExecution?.busy ||
        this.delegations.pending > 0 ||
        [...this.agents.values()].some((a) => a.busy)) &&
      Date.now() < deadline
    )
      await sleep(10);
    await this.plugins.close();
    // RPC owners flush command outcomes after runs stop, while SQLite is live.
    try {
      await beforeStoreClose?.();
    } finally {
      if (this.ownsStore) await this.store.close();
    }
  }
}
