// 从数据库里的历史恢复会话。
//
// 回放复用 `SessionView` 的翻译，所以客户端重新打开会话时看到的内容与当时
// 一致。回放期间产生的实时更新由调用方用 `view.hold()` 暂存，回放完再放行，
// 已经回放过的部分不会重复。
import type { Runtime } from "@ogma/runtime";
import type { Connection, TopSession } from "./acp-v2-connection.ts";
import { SessionView, type ViewContext } from "./acp-v2-session.ts";

const EVENT_PAGE = 500;

/** Learns which idempotency keys the stored history already inserted. */
export async function indexKeys(entry: TopSession) {
  if (entry.indexed) return;
  let after = 0;
  let lastUser: number | undefined;
  for (;;) {
    const page = await entry.runtime.store.events(
      entry.view.id,
      after,
      EVENT_PAGE,
    );
    for (const event of page) {
      if (
        event.type === "message" &&
        (event.data.message as { role?: string })?.role === "user"
      )
        lastUser = event.seq;
      if (
        event.type === "run.start" &&
        typeof event.data.commandId === "string" &&
        !event.data.operation &&
        lastUser !== undefined &&
        !entry.view.inserted.has(event.data.commandId)
      )
        entry.view.inserted.set(event.data.commandId, String(lastUser));
    }
    if (page.length < EVENT_PAGE) break;
    after = page.at(-1)!.seq;
  }
  entry.indexed = true;
}

/** Replays a session's stored history through a replay view. */
export async function replay(
  connection: Connection,
  runtime: Runtime,
  view: SessionView,
  cwd: string,
): Promise<number> {
  const replayContext: ViewContext = {
    runtime,
    send: connection.send,
    async replayChild(parent, childId) {
      const stored = await runtime.store
        .session(childId)
        .catch(() => undefined);
      parent.send({
        sessionUpdate: "subagent_update",
        sessionId: childId,
        ...(stored ? { title: stored.title } : {}),
        cwd,
        state: { state: "idle" },
      });
      const child = new SessionView(replayContext, childId, cwd, {
        parent,
        replay: true,
      });
      parent.children.set(childId, child);
      await feed(child);
      child.send({ sessionUpdate: "replay_complete" });
    },
  };
  const feed = async (target: SessionView) => {
    let after = 0;
    for (;;) {
      const page = await runtime.store.events(target.id, after, EVENT_PAGE);
      for (const event of page) await target.handle(event);
      if (page.length) after = page.at(-1)!.seq;
      if (page.length < EVENT_PAGE) return after;
    }
  };
  const history = new SessionView(replayContext, view.id, cwd, {
    replay: true,
  });
  const upTo = await feed(history);
  for (const [commandId, messageId] of history.inserted)
    view.inserted.set(commandId, messageId);
  history.send({ sessionUpdate: "replay_complete" });
  return upTo;
}
