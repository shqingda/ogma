import type { ApprovalAnswer, PermissionRequest } from "@ogma/core/types";
import type { Runtime } from "@ogma/runtime";
import type { SharedRpcOptions } from "./rpc-host.ts";
import type { RpcScopes, ScopeState } from "./rpc-scopes.ts";

type PendingApproval = {
  request: PermissionRequest;
  scope: string;
  finish: (allow: boolean, remember?: "session") => void;
};

/**
 * 等待用户决定的审批。
 *
 * 单客户端时，谁发起就由谁回答。共享主机上，正在看这个会话且有控制权的客户端
 * 都会收到，先回答的生效，其余客户端收到 `approval.resolved` 后撤下卡片。
 * 本轮取消、客户端断开和主机关闭都按拒绝处理。
 */
export class RpcApprovals {
  readonly pending = new Map<string, PendingApproval>();
  /** 每个会话最近由哪个客户端发起工作。审批没有写明来源时交给它。 */
  readonly owners = new Map<string, string>();

  constructor(
    private readonly scopes: RpcScopes,
    private readonly shared: SharedRpcOptions | undefined,
  ) {}

  private controls(scope: string, state: ScopeState, sessionId: string) {
    return (
      state.session?.id === sessionId &&
      (!this.shared ||
        this.shared.localScope(scope) ||
        state.role === "owner" ||
        state.role === "control")
    );
  }

  recipients(sessionId: string, origin: string) {
    return [...this.scopes.live].filter(([scope, state]) =>
      this.shared ? this.controls(scope, state, sessionId) : scope === origin,
    );
  }

  request(runtime: Runtime, request: PermissionRequest, signal: AbortSignal) {
    return new Promise<ApprovalAnswer>((resolve) => {
      if (signal.aborted) {
        resolve(false);
        return;
      }
      if (this.shared)
        request = {
          ...request,
          authoritySessionId: runtime.approvalAuthority(request.sessionId),
        };
      const scope =
        request.scope ?? this.owners.get(request.sessionId) ?? "default";
      const abort = () => finish(false);
      const finish = (allow: boolean, remember?: "session") => {
        signal.removeEventListener("abort", abort);
        this.pending.delete(request.id);
        for (const [recipient] of this.recipients(
          request.authoritySessionId ?? request.sessionId,
          scope,
        ))
          this.scopes.send({
            type: "approval.resolved",
            scope: recipient,
            id: request.id,
            allow,
          });
        resolve(allow && remember === "session" ? "session" : allow);
      };
      this.pending.set(request.id, { request, scope, finish });
      signal.addEventListener("abort", abort, { once: true });
      for (const [recipient] of this.recipients(
        request.authoritySessionId ?? request.sessionId,
        scope,
      ))
        this.scopes.send({ type: "approval", scope: recipient, request });
    });
  }

  /** 这个客户端现在应该看到的审批，用于重新连接后的快照。 */
  visible(scope: string, state: ScopeState) {
    return [...this.pending.values()]
      .filter((a) =>
        this.shared
          ? this.controls(
              scope,
              state,
              a.request.authoritySessionId ?? a.request.sessionId,
            )
          : a.scope === scope,
      )
      .map((a) => a.request);
  }

  async respond(
    runtime: Runtime,
    id: string,
    scope: string,
    state: ScopeState,
    answer: () => { allow: boolean; remember: "session" | undefined },
  ) {
    const approval = this.pending.get(id);
    if (!approval) throw Error("Approval expired or belongs to another client");
    if (this.shared) {
      const role = await runtime.store.sessionRole(
        runtime.options.cwd,
        approval.request.authoritySessionId ?? approval.request.sessionId,
        scope,
      );
      // 查询角色时让出过执行权，所以重新确认会话没换、审批没被别人回答。
      if (
        (!this.shared.localScope(scope) &&
          role !== "owner" &&
          role !== "control") ||
        state.session?.id !==
          (approval.request.authoritySessionId ?? approval.request.sessionId) ||
        this.pending.get(approval.request.id) !== approval
      )
        throw Error("Approval expired or session control denied");
    } else if (approval.scope !== scope)
      throw Error("Approval expired or belongs to another client");
    const { allow, remember } = answer();
    approval.finish(allow, remember);
  }
}
