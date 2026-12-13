/**
 * 主线程和 SQLite Worker 之间的消息。
 *
 * `node:sqlite` 是同步的，放在主线程会卡住界面，所以数据库只在 Worker 里打开。
 * Worker 一次处理一条请求，请求之间不会交错；每个方法自己决定事务范围。
 *
 * `worker.mjs` 用纯 JavaScript 写成，原样复制进发布包，所以类型只能在这里说明。
 * 参数和返回值的类型写在 `SQLiteStore` 的各个方法上。
 */
export type WorkerRequest = {
  /** 递增编号，用来把回复对应到等待者。 */
  id: number;
  method: StorageMethod;
  /**
   * 经结构化克隆传递，只能放普通数据。可取消的写入另带一块共享内存
   * `cancellation`，Worker 正忙时也能看到取消。
   */
  args: Record<string, unknown>;
};

export type WorkerReply =
  | { id: number; result: unknown; error?: undefined }
  /** 只传错误文字，主线程重新包成 `Error`。 */
  | { id: number; error: string; result?: undefined }
  /** 只读方式打开成功。没有编号，因为它不回答任何请求。 */
  | { ready: true; id?: undefined; result?: undefined; error?: undefined };

/**
 * Worker 提供的操作，与 `worker.mjs` 里 `handlers` 的键对应。
 * 其中一部分来自旁边的模块，例如 `pending-steering.mjs`。
 */
export type StorageMethod =
  | "acceptCommand"
  | "acquireLease"
  | "append"
  | "assertLease"
  | "attachView"
  | "childTaskTree"
  | "claimHost"
  | "claimJob"
  | "clientView"
  | "close"
  | "commandReceipt"
  | "commitContextCheckpoint"
  | "consumePendingSteering"
  | "contextCheckpoint"
  | "contextHistory"
  | "contextSourcePage"
  | "createSession"
  | "deleteSession"
  | "deriveSession"
  | "draft"
  | "events"
  | "finishCommand"
  | "finishJob"
  | "indexFiles"
  | "indexPrune"
  | "indexReplace"
  | "indexSearch"
  | "insertPendingPrompt"
  | "insertPendingSteering"
  | "jobs"
  | "lastSession"
  | "latestRunEvent"
  | "latestSeq"
  | "messageContent"
  | "messagePage"
  | "messages"
  | "pendingPrompts"
  | "pendingQuestions"
  | "pendingSteering"
  | "planEvidence"
  | "planEvidenceContent"
  | "prioritizePendingPrompt"
  | "prioritizePendingSteering"
  | "putJob"
  | "questionDraft"
  | "recentRunEvents"
  | "recordSpend"
  | "releaseHost"
  | "releaseLease"
  | "rememberSession"
  | "renameSession"
  | "renewJob"
  | "renewLease"
  | "revokeScope"
  | "runHistoryDetail"
  | "runHistoryPage"
  | "saveChildTask"
  | "saveClientView"
  | "saveDraft"
  | "saveQuestion"
  | "saveQuestionDraft"
  | "saveTerminalRecord"
  | "searchMessages"
  | "session"
  | "sessionRole"
  | "sessions"
  | "setSessionAccess"
  | "setSessionModel"
  | "settleQuestion"
  | "spendSince"
  | "takePendingPrompt"
  | "takePendingSteering"
  | "terminalRecords"
  | "toolArtifactPage"
  | "updatePendingPrompt"
  | "updatePendingSteering"
  | "userPrompts";
