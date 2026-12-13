import { isAbsolute } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { ModelSelection, Session } from "@ogma/core/types";
import { errorMessage } from "@ogma/core/util";
import type { Runtime } from "@ogma/runtime";
import type { SessionView } from "./acp-v2-session.ts";
import type { SessionSetup } from "./acp-v2-setup.ts";

/** A session the client created or resumed on this connection. */
export type TopSession = {
  view: SessionView;
  runtime: Runtime;
  session: Session;
  selection: ModelSelection;
  unsubscribe(): void;
  /** Whether `view.inserted` holds the keys of the stored history. */
  indexed: boolean;
  /** Steering messages whose fate the client has not heard. */
  steering: Set<string>;
  /** The client's system prompt, kept for a resume that omits it. */
  systemPrompt?: SessionSetup["systemPrompt"];
  /** Ends the connections to the client's MCP servers. */
  closeMcp?: () => Promise<void>;
};

export const invalid = (message: string) =>
  acp.RequestError.invalidParams(undefined, message);

export function absolute(cwd: unknown) {
  if (typeof cwd !== "string" || !isAbsolute(cwd))
    throw invalid("cwd must be an absolute path");
  return cwd;
}

/** 子会话所属的顶层会话。 */
export const topOf = (view: SessionView): SessionView =>
  view.parent ? topOf(view.parent) : view;

/**
 * 一条 ACP 连接：客户端是谁、打开了哪些会话、还有什么没发出去。
 *
 * 所有通知都从 `outbox` 这一条链发出，顺序就是产生的顺序。响应不走这条链，
 * 所以“通知必须先于响应”的地方，要在返回前等 `flush()`。
 */
export class Connection {
  client: acp.AgentContext | undefined;
  /** What the client advertised in its latest `initialize`. */
  capabilities: acp.ClientCapabilities | undefined;
  readonly tops = new Map<string, TopSession>();
  /** Every view on this connection, top sessions and children. */
  readonly views = new Map<string, SessionView>();
  private outbox: Promise<void> = Promise.resolve();

  constructor(readonly log: (text: string) => void) {}

  send = (sessionId: string, update: acp.SessionUpdate) => {
    const target = this.client;
    if (!target) return;
    this.outbox = this.outbox
      .then(() =>
        target.notify(acp.methods.client.session.update, { sessionId, update }),
      )
      .catch((error) =>
        this.log(`session/update failed: ${errorMessage(error)}`),
      );
  };

  /** An `_ogma/*` notification, in order with the session updates. */
  notifyOgma(method: string, params: Record<string, unknown>) {
    const target = this.client;
    if (!target) return;
    this.outbox = this.outbox
      .then(() => target.notify(method, params))
      .catch((error) => this.log(`${method} failed: ${errorMessage(error)}`));
  }

  /** Resolves once every queued update has been written. */
  flush() {
    return this.outbox;
  }

  /** 由哪个会话向用户提问。没有单独显示的子任务，由有审批权的父会话代问。 */
  asking(runtime: Runtime, sessionId: string) {
    return (
      this.views.get(sessionId) ??
      this.views.get(runtime.approvalAuthority(sessionId))
    );
  }

  /** 子会话只能取消，不能当作普通会话操作。 */
  refuseChild(sessionId: string) {
    if (this.views.get(sessionId)?.parent)
      throw invalid("This is a subagent session; it accepts only cancel");
  }

  /** A session the client may address; children are not addressable. */
  top(sessionId: string) {
    this.refuseChild(sessionId);
    const found = this.tops.get(sessionId);
    if (!found) throw acp.RequestError.sessionNotFound(sessionId);
    return found;
  }
}
