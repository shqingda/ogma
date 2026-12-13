import type { Agent, Session } from "@ogma/core";
import { publicEvent } from "@ogma/protocol";
import type { Runtime } from "@ogma/runtime";
import type { SharedRpcOptions } from "./rpc-host.ts";

/** 一个客户端发起、可能比它的连接活得更久的工作。 */
export type ScopeWork = {
  activeAgents: Map<Agent, number>;
  operations: Set<AbortController>;
};
/** 一个已连接的客户端：选中的会话、排队的命令和它的工作。 */
export type ScopeState = {
  /** 共享主机上的角色。单客户端时没有。 */
  role?: "owner" | "view" | "control";
  /** 每发一条通知加一，客户端据此发现漏收。 */
  revision: number;
  controlQueued: number;
  controlBytes: number;
  session?: Session;
  agent?: Agent;
  unsubscribe?: () => void;
  /** 普通命令依次接在这条链上执行。 */
  chain: Promise<void>;
  queued: number;
  bytes: number;
  /** 每次取消加一。排队时记下的数字对不上，说明命令已被取消。 */
  generation: number;
  work: ScopeWork;
};

/**
 * 连接到这个主机的客户端，每个占一个 scope。
 *
 * `live` 是仍连接着的客户端，`owned` 是它们发起的工作。两者分开，是因为客户端
 * 断开后工作可以继续，而撤销它的权限时仍要能找到并停下这些工作。
 */
export class RpcScopes {
  readonly live = new Map<string, ScopeState>();
  readonly owned = new Map<string, ScopeWork>();

  constructor(
    private readonly host: {
      runtime: Runtime;
      shared: SharedRpcOptions | undefined;
      closing(): boolean;
      send(message: Record<string, unknown>): void;
    },
  ) {}

  send(message: { type: string; scope: string; [key: string]: unknown }) {
    const state = this.live.get(message.scope);
    // Detached views have no delivery revision; a later snapshot restores any
    // still-pending approval when that scope attaches again.
    if (!state) return;
    this.host.send({ ...message, revision: ++state.revision });
  }

  requireLive(scope: string, state: ScopeState) {
    if (this.host.closing() || this.live.get(scope) !== state)
      throw Error("Client scope detached");
  }

  open(scope: string) {
    let state = this.live.get(scope);
    if (!state) {
      if (this.live.size >= 32) throw Error("Client scope limit reached");
      let work = this.owned.get(scope);
      if (!work) {
        if (this.owned.size >= 32) throw Error("Client scope limit reached");
        work = { activeAgents: new Map(), operations: new Set() };
        this.owned.set(scope, work);
      }
      state = {
        revision: 0,
        controlQueued: 0,
        controlBytes: 0,
        chain: Promise.resolve(),
        queued: 0,
        bytes: 0,
        generation: 0,
        work,
      };
      this.live.set(scope, state);
    }
    return state;
  }

  /**
   * 让客户端改看另一个会话。
   *
   * 中途有几次等待，用户可能又切走了。`expected` 用于后台完成的切换（例如压缩
   * 之后打开新会话）：只有仍停在原会话时才切，不会抢走用户刚选的。
   */
  async bind(
    scope: string,
    state: ScopeState,
    next: Session,
    expected?: { sessionId: string; signal: AbortSignal },
  ) {
    const { shared } = this.host;
    const selectionChanged = () =>
      expected &&
      (this.host.closing() ||
        this.live.get(scope) !== state ||
        state.session?.id !== expected.sessionId);
    if (expected?.signal.aborted || selectionChanged()) return next;
    this.requireLive(scope, state);
    if (state.session?.id === next.id && state.agent) {
      state.session = next;
      return next;
    }
    const agent = await this.host.runtime.agent(next);
    if (expected?.signal.aborted || selectionChanged()) return next;
    const role = shared
      ? await this.host.runtime.store.attachView(
          this.host.runtime.options.cwd,
          scope,
          next.id,
          shared.localScope(scope),
          expected,
        )
      : null;
    // Once the view commit wins, keep the live selection in sync with it.
    if (role === "stale" || selectionChanged()) return next;
    this.requireLive(scope, state);
    state.unsubscribe?.();
    state.session = next;
    state.role = role ?? undefined;
    state.agent = agent;
    state.unsubscribe = state.agent.subscribe((event) =>
      this.send({ type: "event", scope, event: publicEvent(event) }),
    );
    return next;
  }

  cancel(
    state: ScopeState,
    includeSelected = true,
    revokedScope?: string,
    preserveRecovered = false,
  ) {
    state.generation++;
    for (const operation of state.work.operations) operation.abort();
    for (const agent of state.work.activeAgents.keys()) {
      if (this.host.shared && revokedScope) agent.cancelScope(revokedScope);
      else agent.cancel(preserveRecovered);
    }
    if (includeSelected) state.agent?.cancel(preserveRecovered);
  }

  own(work: ScopeWork, agent: Agent) {
    work.activeAgents.set(agent, (work.activeAgents.get(agent) ?? 0) + 1);
  }

  release(scope: string, work: ScopeWork, agent?: Agent) {
    if (agent) {
      const remaining = (work.activeAgents.get(agent) ?? 1) - 1;
      if (remaining) work.activeAgents.set(agent, remaining);
      else work.activeAgents.delete(agent);
    }
    if (
      !work.activeAgents.size &&
      !work.operations.size &&
      this.live.get(scope)?.work !== work
    )
      this.owned.delete(scope);
  }
}
