import type { PendingQuestion } from "@ogma/protocol/contracts";
import type { PendingPrompt } from "@ogma/core/pending-prompts";
import type { PendingSteering } from "@ogma/core/steering-queue";
import type {
  DurableCommandReceipt,
  RpcMethod,
  MessageSearchPage,
  QuestionDraft,
  QuestionDraftSnapshot,
  QuestionDraftSaveResult,
} from "@ogma/protocol/contracts";
import type { Chunk } from "@ogma/tools/indexer";
import type { Job } from "@ogma/core/jobs";
import type {
  StorageMethod,
  WorkerReply,
  WorkerRequest,
} from "./worker-messages.ts";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  EventStore,
  Session,
  AgentEvent,
  Message,
  MessagePage,
  ModelSelection,
  SessionLease,
  ContextCheckpoint,
  ContextCheckpointInput,
  ContextHistory,
} from "@ogma/core/types";
type RunHistoryRecord = {
  id: string;
  /** Metadata is bounded for display; output remains in the session transcript. */
  start?: AgentEvent;
  end?: AgentEvent;
};
type ToolArtifactPage = {
  items: Array<{
    seq: number;
    name: string;
    callId: string;
    references: Array<{ path: string } | { invalid: true }>;
  }>;
  after: number;
  hasMore: boolean;
};
/**
 * 会话数据库在主线程的一侧。每个方法发一条消息给 Worker，等它回复。
 *
 * Worker 意外退出后不会重启：所有等待者立即失败，之后的调用也直接失败。
 * 写到一半的操作是否生效无法判断，重启继续写可能重复。
 */
export class SQLiteStore implements EventStore {
  private pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void }
  >();
  private next = 0;
  private failure?: Error;
  private closed = false;
  private inline?: Record<string, (args: Record<string, unknown>) => unknown>;
  private constructor(
    private worker?: Worker,
    inline?: Record<string, (args: Record<string, unknown>) => unknown>,
  ) {
    this.inline = inline;
    if (!worker) return;
    worker.on("message", ({ id, result, error }: WorkerReply) => {
      if (id === undefined) return;
      const p = this.pending.get(id);
      this.pending.delete(id);
      if (error) p?.reject(new Error(error));
      else p?.resolve(result);
    });
    const fail = (e: Error) => {
      this.failure ??= e;
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    };
    worker.on("error", fail);
    worker.on("exit", (code) => {
      if (!this.closed && !this.failure)
        fail(new Error(`Storage worker exited (${code})`));
    });
  }
  static async open(path: string, { readOnly = false } = {}) {
    if (readOnly) path = resolve(path);
    else if (path !== ":memory:")
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (process.env.OGMA_INLINE_STORAGE === "1") {
      const workerUrl = new URL("./worker.mjs", import.meta.url).href;
      const mod = (await import(workerUrl)) as {
        openInlineHandlers: (opts: {
          path: string;
          readOnly: boolean;
        }) => Promise<Record<string, (args: Record<string, unknown>) => unknown>>;
      };
      const handlers = await mod.openInlineHandlers({ path, readOnly });
      return new SQLiteStore(undefined, handlers);
    }
    const store = new SQLiteStore(
      new Worker(new URL("./worker.mjs", import.meta.url), {
        workerData: { path, readOnly },
      }),
    );
    if (readOnly) await once(store.worker!, "message");
    return store;
  }
  private request<T>(
    method: StorageMethod,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(Error("Storage is closed"));
    if (this.inline) {
      const handlers = this.inline;
      return Promise.resolve().then(() => {
        if (!Object.hasOwn(handlers, method))
          throw Error("Unknown storage operation");
        return handlers[method]!(args) as T;
      });
    }
    if (this.pending.size >= 1024)
      return Promise.reject(Error("Storage queue capacity exceeded"));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ id, method, args } satisfies WorkerRequest);
    });
  }
  /** Appends one model call to the spend ledger kept across restarts. */
  recordSpend(entry: {
    at: number;
    sessionId: string;
    provider: string;
    model: string;
    cost: number;
    input: number;
    output: number;
  }) {
    return this.request<void>("recordSpend", entry);
  }
  /** Spend of every session since `since` (ms). */
  spendSince(since: number) {
    return this.request<{ cost: number; input: number; output: number }>(
      "spendSince",
      { since },
    );
  }
  saveQuestion(question: PendingQuestion) {
    return this.request<void>("saveQuestion", { question });
  }
  pendingQuestions(sessionId: string, scope: string) {
    return this.request<PendingQuestion[]>("pendingQuestions", {
      sessionId,
      scope,
    });
  }
  questionDraft(input: {
    id: string;
    sessionId: string;
    scope: string;
    workspace?: string;
  }) {
    return this.request<QuestionDraftSnapshot>("questionDraft", input);
  }
  saveQuestionDraft(input: {
    id: string;
    sessionId: string;
    scope: string;
    workspace?: string;
    expectedRevision: number;
    draft: QuestionDraft;
  }) {
    return this.request<QuestionDraftSaveResult>("saveQuestionDraft", input);
  }
  settleQuestion(input: {
    id: string;
    sessionId: string;
    scope: string;
    hostInstanceId: string;
    answers?: Record<string, string>;
    workspace?: string;
    draftRevision?: number;
    /** Trusted lifecycle state: the original waiter ended after cancellation could not be saved. */
    recover?: boolean;
  }) {
    return this.request<{ recovered: boolean }>("settleQuestion", input);
  }
  pendingPrompts(sessionId: string) {
    return this.request<PendingPrompt[]>("pendingPrompts", { sessionId });
  }
  saveChildTask(record: {
    id: string;
    parentId: string;
    task: string;
    state: string;
    output: string;
  }) {
    return this.request<void>("saveChildTask", record);
  }
  saveTerminalRecord(record: {
    id: string;
    owner: string;
    command: string;
    state: string;
    exitCode?: number;
    output: string;
    processNote?: string;
  }) {
    return this.request<void>("saveTerminalRecord", record);
  }
  terminalRecords(owner: string) {
    return this.request<
      Array<{
        id: string;
        owner: string;
        command: string;
        state: string;
        exitCode?: number;
        output: string;
        processNote?: string;
        createdAt: number;
      }>
    >("terminalRecords", { owner });
  }
  childTaskTree(parentId: string) {
    return this.request<
      Array<{
        id: string;
        parentId: string;
        task: string;
        state: string;
        output: string;
        createdAt: number;
      }>
    >("childTaskTree", { parentId });
  }
  pendingSteering(sessionId: string) {
    return this.request<PendingSteering[]>("pendingSteering", { sessionId });
  }
  insertPendingSteering(sessionId: string, item: PendingSteering) {
    return this.request<void>("insertPendingSteering", { sessionId, item });
  }
  updatePendingSteering(sessionId: string, id: string, text: string) {
    return this.request<void>("updatePendingSteering", { sessionId, id, text });
  }
  prioritizePendingSteering(sessionId: string, id: string) {
    return this.request<void>("prioritizePendingSteering", { sessionId, id });
  }
  takePendingSteering(sessionId: string, id: string) {
    return this.request<boolean>("takePendingSteering", { sessionId, id });
  }
  consumePendingSteering(sessionId: string, id: string, lease: SessionLease) {
    return this.request<AgentEvent | undefined>("consumePendingSteering", {
      sessionId,
      id,
      lease,
    });
  }
  insertPendingPrompt(sessionId: string, item: PendingPrompt) {
    return this.request<void>("insertPendingPrompt", { sessionId, item });
  }
  updatePendingPrompt(sessionId: string, id: string, text: string) {
    return this.request<void>("updatePendingPrompt", { sessionId, id, text });
  }
  prioritizePendingPrompt(sessionId: string, id: string) {
    return this.request<void>("prioritizePendingPrompt", { sessionId, id });
  }
  takePendingPrompt(sessionId: string, id: string) {
    return this.request<boolean>("takePendingPrompt", { sessionId, id });
  }
  createSession(
    cwd: string,
    title?: string,
    parentId?: string,
    modelSelection?: ModelSelection,
  ) {
    return this.request<Session>("createSession", {
      cwd,
      title,
      parentId,
      modelSelection,
    });
  }
  setSessionModel(sessionId: string, modelSelection: ModelSelection) {
    return this.request<Session>("setSessionModel", {
      sessionId,
      modelSelection,
    });
  }
  sessions(
    offset = 0,
    limit = 100,
    cwd?: string,
    query?: string,
    scope?: string,
  ) {
    return this.request<Session[]>("sessions", {
      offset,
      limit,
      cwd,
      query,
      scope,
    });
  }
  claimHost(workspace: string, instanceId: string) {
    return this.request<boolean>("claimHost", { workspace, instanceId });
  }
  releaseHost(workspace: string, instanceId: string) {
    return this.request<void>("releaseHost", { workspace, instanceId });
  }
  setSessionAccess(
    workspace: string,
    sessionId: string,
    scope: string,
    role: "owner" | "view" | "control" | null,
  ) {
    return this.request<void>("setSessionAccess", {
      workspace,
      sessionId,
      scope,
      role,
    });
  }
  sessionRole(workspace: string, sessionId: string, scope: string) {
    return this.request<"owner" | "view" | "control" | null>("sessionRole", {
      workspace,
      sessionId,
      scope,
    });
  }
  attachView(
    workspace: string,
    scope: string,
    sessionId: string,
    local: boolean,
    expected?: { sessionId: string; signal?: AbortSignal },
  ) {
    return this.cancellableWrite<"owner" | "view" | "control" | "stale" | null>(
      "attachView",
      {
        workspace,
        scope,
        sessionId,
        local,
        expectedSessionId: expected?.sessionId,
      },
      expected?.signal,
    ).catch((error) => {
      if (expected?.signal?.aborted) return "stale" as const;
      throw error;
    });
  }
  saveClientView(workspace: string, scope: string, sessionId: string) {
    return this.request<void>("saveClientView", {
      workspace,
      scope,
      sessionId,
    });
  }
  clientView(workspace: string, scope: string) {
    return this.request<string | null>("clientView", { workspace, scope });
  }
  revokeScope(workspace: string, scope: string) {
    return this.request<void>("revokeScope", { workspace, scope });
  }
  /**
   * A branch with every message, or only those before `beforeSeq`; in another
   * folder when `cwd` names one.
   */
  forkSession(id: string, childId?: string, beforeSeq?: number, cwd?: string) {
    return this.request<Session>("deriveSession", {
      id,
      childId,
      beforeSeq,
      cwd,
    });
  }
  /** User messages, newest first, for choosing where a branch starts. */
  userPrompts(sessionId: string, limit = 200) {
    return this.request<
      Array<{ seq: number; text: string; timestamp?: number }>
    >("userPrompts", { sessionId, limit });
  }
  continueSession(id: string, childId: string, summary: string) {
    return this.request<Session>("deriveSession", { id, childId, summary });
  }
  publishContinuation(
    parentId: string,
    childId: string,
    summary: string,
    runEnd: Record<string, unknown>,
    lease: SessionLease,
    signal: AbortSignal,
    /** Keeps the messages before this one, with the summary after them. */
    beforeSeq?: number,
  ) {
    return this.cancellableWrite<{ session: Session; event: AgentEvent }>(
      "deriveSession",
      {
        id: parentId,
        childId,
        summary,
        publication: { runEnd, lease },
        beforeSeq,
      },
      signal,
    );
  }
  session(id: string) {
    return this.request<Session | undefined>("session", { id });
  }
  deleteSession(id: string) {
    return this.request<void>("deleteSession", { id });
  }
  rememberSession(id: string) {
    return this.request<void>("rememberSession", { id });
  }
  lastSession(cwd: string) {
    return this.request<Session | undefined>("lastSession", { cwd });
  }
  async sessionToResume(cwd: string) {
    return (await this.lastSession(cwd)) ?? (await this.sessions(0, 1, cwd))[0];
  }
  renameSession(id: string, title: string) {
    return this.request<Session>("renameSession", { id, title });
  }
  draft(id: string) {
    return this.request<string>("draft", { id });
  }
  saveDraft(id: string, text: string) {
    return this.request<void>("saveDraft", { id, text });
  }
  messagePage(
    sessionId: string,
    options: {
      before?: number;
      after?: number;
      limit?: number;
      bounded?: boolean;
    } = {},
  ) {
    return this.request<MessagePage>("messagePage", { sessionId, ...options });
  }
  searchMessages(
    sessionId: string,
    query: string,
    before?: number,
    limit = 20,
  ) {
    return this.request<MessageSearchPage>("searchMessages", {
      sessionId,
      query,
      before,
      limit,
    });
  }
  messageContent(
    sessionId: string,
    seq: number,
    field: "text" | "thinking" | "image" | "file" | "artifact" | "toolCalls",
    offset: number,
    limit: number,
    image = 0,
  ) {
    return this.request<{
      data: string;
      total: number;
      nextOffset: number | null;
      encoding: string;
      mimeType?: string;
      name?: string;
      sha256?: string;
    }>("messageContent", { sessionId, seq, field, offset, limit, image });
  }
  toolArtifactPage(
    sessionId: string,
    options: { after: number; through: number; limit?: number },
  ) {
    return this.request<ToolArtifactPage>("toolArtifactPage", {
      sessionId,
      ...options,
    });
  }
  latestSeq(sessionId: string) {
    return this.request<number>("latestSeq", { sessionId });
  }
  append(
    sessionId: string,
    type: string,
    data: Record<string, unknown>,
    lease?: SessionLease,
  ) {
    return this.request<AgentEvent>("append", { sessionId, type, data, lease });
  }
  events(sessionId: string, after = 0, limit = 200) {
    return this.request<AgentEvent[]>("events", { sessionId, after, limit });
  }
  planEvidence(sessionId: string, root: string, planId: string) {
    return this.request<{
      items: import("@ogma/core/change-evidence").ToolEvidence[];
      more: boolean;
    }>("planEvidence", { sessionId, root, planId });
  }
  planEvidenceContent(
    sessionId: string,
    root: string,
    planId: string,
    seq: number,
    offset = 0,
    limit = 8192,
  ) {
    return this.request<{
      data: string;
      total: number;
      encoding: "utf16";
      nextOffset: number | null;
      truncated: boolean;
    }>("planEvidenceContent", { sessionId, root, planId, seq, offset, limit });
  }
  messages(sessionId: string, limit = 200) {
    return this.request<Message[]>("messages", { sessionId, limit });
  }
  contextCheckpoint(sessionId: string) {
    return this.request<ContextCheckpoint | null>("contextCheckpoint", {
      sessionId,
    });
  }
  contextHistory(
    sessionId: string,
    options: NonNullable<Parameters<EventStore["contextHistory"]>[1]> = {},
  ) {
    return this.request<ContextHistory>("contextHistory", {
      sessionId,
      ...options,
    });
  }
  contextSourcePage(
    sessionId: string,
    options: { after: number; through: number; limit?: number },
  ) {
    return this.request<Array<{ seq: number; message: Message }>>(
      "contextSourcePage",
      { sessionId, ...options },
    );
  }
  commitContextCheckpoint(
    sessionId: string,
    checkpoint: ContextCheckpointInput,
    lease: SessionLease,
    signal?: AbortSignal,
  ) {
    return this.cancellableWrite<ContextCheckpoint>(
      "commitContextCheckpoint",
      { sessionId, ...checkpoint, lease },
      signal,
    );
  }
  private async cancellableWrite<T>(
    method: StorageMethod,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    // The worker may be blocked on SQLite's writer lock. A shared flag lets
    // cancellation win without waiting for the worker's message queue.
    const cancellation = signal
      ? new Int32Array(new SharedArrayBuffer(4))
      : undefined;
    const abort = () => {
      if (cancellation) Atomics.compareExchange(cancellation, 0, 0, 1);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await this.request<T>(method, {
        ...args,
        cancellation: cancellation?.buffer,
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  indexReplace(workspace: string, path: string, chunks: Chunk[]) {
    return this.request<void>("indexReplace", { workspace, path, chunks });
  }
  indexFiles(workspace: string) {
    return this.request<Array<{ path: string; hash: string }>>("indexFiles", {
      workspace,
    });
  }
  indexPrune(workspace: string, paths: string[]) {
    return this.request<void>("indexPrune", { workspace, paths });
  }
  indexSearch(
    workspace: string,
    query: string,
    vector?: number[],
    model?: string,
  ) {
    return this.request<Chunk[]>("indexSearch", {
      workspace,
      query,
      vector,
      model,
    });
  }
  putJob(job: Job) {
    return this.request<void>("putJob", job);
  }
  jobs() {
    return this.request<Job[]>("jobs");
  }
  claimJob(owner: string, cwd?: string) {
    return this.request<Job | undefined>("claimJob", { owner, cwd });
  }
  finishJob(id: string, owner: string, state: Job["state"], error?: string) {
    return this.request<void>("finishJob", { id, owner, state, error });
  }
  renewJob(id: string, owner: string) {
    return this.request<boolean>("renewJob", { id, owner });
  }
  acquireLease(sessionId: string, owner: string) {
    return this.request<SessionLease | undefined>("acquireLease", {
      sessionId,
      owner,
    });
  }
  renewLease(sessionId: string, lease: SessionLease) {
    return this.request<boolean>("renewLease", { sessionId, lease });
  }
  assertLease(sessionId: string, lease?: SessionLease) {
    return this.request<void>("assertLease", { sessionId, lease });
  }
  releaseLease(sessionId: string, lease: SessionLease) {
    return this.request<void>("releaseLease", { sessionId, lease });
  }
  recentRunEvents(sessionId: string) {
    return this.request<AgentEvent[]>("recentRunEvents", { sessionId });
  }
  runHistoryPage(
    sessionId: string,
    cursor: { snapshot?: number; before?: number } = {},
  ) {
    return this.request<{
      items: RunHistoryRecord[];
      snapshot: number;
      nextBefore: number | null;
    }>("runHistoryPage", { sessionId, ...cursor });
  }
  runHistoryDetail(sessionId: string, id: string, snapshot?: number) {
    return this.request<RunHistoryRecord | null>("runHistoryDetail", {
      sessionId,
      id,
      snapshot,
    });
  }
  latestRunEvent(sessionId: string) {
    return this.request<AgentEvent | undefined>("latestRunEvent", {
      sessionId,
    });
  }
  acceptCommand(args: {
    workspace: string;
    scope: string;
    id: string;
    method: RpcMethod;
    digest: string;
    hostInstanceId: string;
    sessionId: string | null;
    operationId?: string;
  }) {
    return this.request<{ inserted: boolean; receipt: DurableCommandReceipt }>(
      "acceptCommand",
      args,
    );
  }
  commandReceipt(args: {
    workspace: string;
    scope: string;
    id: string;
    hostInstanceId: string;
  }) {
    return this.request<DurableCommandReceipt | null>("commandReceipt", args);
  }
  finishCommand(args: {
    workspace: string;
    scope: string;
    id: string;
    hostInstanceId: string;
    status: "completed" | "failed";
    sessionId?: string;
    runId?: string;
    operationId?: string;
    error?: string;
  }) {
    return this.request<void>("finishCommand", args);
  }
  async close() {
    if (this.closed) return;
    await this.request("close");
    this.closed = true;
    if (this.worker) await this.worker.terminate();
  }
}
