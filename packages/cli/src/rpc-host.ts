import type { SQLiteStore } from "@ogma/storage";
import type { Runtime } from "@ogma/runtime";
import type { RpcApprovals } from "./rpc-approvals.ts";
import type { RpcScopes } from "./rpc-scopes.ts";
import type { RpcWorkflows } from "./rpc-workflows.ts";

/** 共享主机模式：多个客户端连同一个进程。 */
export type SharedRpcOptions = {
  instanceId: string;
  store: SQLiteStore;
  /** 客户端是否在本机并通过了验证。 */
  localScope(scope: string): boolean;
  beforeClose?(): Promise<void>;
};

/** 命令处理函数共用的东西，由 `serveRpc` 创建一次。 */
export type RpcHost = {
  readonly instanceId: string;
  readonly runtime: Runtime;
  readonly workflows: RpcWorkflows;
  readonly shared: SharedRpcOptions | undefined;
  readonly scopes: RpcScopes;
  readonly approvals: RpcApprovals;
  closing(): boolean;
  send(message: Record<string, unknown>): void;
  /** 登记后台工作，关闭前等它写完结果。 */
  track(task: Promise<unknown>): void;
  /** 写给运行主机的人看，不发给客户端。 */
  warn(text: string): void;
};
