import type { OgmaView } from "../../tui/src/index.ts";
import type { WorkspaceSession } from "../../tui/src/workbench.ts";

export interface WorkspaceHandle {
  id: string;
  view: OgmaView;
  title(): string;
  state(): string;
  provider?(): string | undefined;
  attention?(): number;
  canClose(): boolean;
  prepareClose?(): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
  /** Show the latest messages again after the view released its transcript. */
  reload?(): Promise<void>;
  /**
   * Whether the rendered transcript may be released now. Looser than
   * canClose: background work may continue, since nothing is closed and the
   * transcript is read again on return. Defaults to canClose.
   */
  canReclaim?(): boolean;
}

/**
 * A hidden session idle this long releases its rendered transcript.
 * OGMA_SESSION_RECLAIM_MS overrides it (0 turns reclaiming off).
 */
export function reclaimDelayMs(env = process.env) {
  const value = Number(env.OGMA_SESSION_RECLAIM_MS);
  return env.OGMA_SESSION_RECLAIM_MS !== undefined &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : 5 * 60 * 1000;
}

/** Owns monitored sessions, independently of which terminal layout is visible. */
export class SessionWorkspace {
  private handles = new Map<string, WorkspaceHandle>();
  private unread = new Set<string>();
  private selected?: string;
  private operations: Promise<unknown> = Promise.resolve();
  private closed = false;
  private transitions = 0;
  /** When each hidden session was last left or changed. */
  private hiddenSince = new Map<string, number>();
  private reclaimTimer?: ReturnType<typeof setInterval>;
  constructor(
    private create: (id: string) => Promise<WorkspaceHandle>,
    private show: (view: OgmaView) => void,
    private select?: (id: string) => Promise<void>,
    readonly limit = 8,
    private readonly reclaimAfterMs = reclaimDelayMs(),
    private readonly now = Date.now,
  ) {
    if (reclaimAfterMs > 0 && Number.isFinite(reclaimAfterMs)) {
      this.reclaimTimer = setInterval(
        () => this.reclaim(),
        Math.min(60_000, reclaimAfterMs),
      );
      this.reclaimTimer.unref?.();
    }
  }
  /**
   * Release the rendered transcripts of hidden sessions that have been idle
   * for reclaimAfterMs. Sessions are not closed or deleted: their messages
   * stay in the store and are shown again when selected.
   */
  reclaim() {
    if (this.closed) return 0;
    const limit = this.now() - this.reclaimAfterMs;
    let released = 0;
    for (const handle of this.handles.values()) {
      if (handle.id === this.selected || !handle.reload) continue;
      const since = this.hiddenSince.get(handle.id);
      if (since === undefined || since > limit) continue;
      if (!(handle.canReclaim?.() ?? handle.canClose())) continue;
      if (handle.view.releaseTranscript()) released++;
    }
    return released;
  }
  get current() {
    return this.selected ? this.handles.get(this.selected) : undefined;
  }
  get switching() {
    return this.transitions > 0;
  }
  get(id: string) {
    return this.handles.get(id);
  }
  values() {
    return [...this.handles.values()];
  }
  assertCapacity() {
    if (this.closed) throw Error("Workspace is closing");
    if (this.handles.size >= this.limit)
      throw Error(
        `At most ${this.limit} sessions can be monitored. Use /close in an idle session before opening another.`,
      );
  }
  private serialized<T>(operation: () => Promise<T>) {
    const work = this.operations.then(operation);
    this.operations = work.catch(() => {});
    return work;
  }
  open(id: string, activate = true): Promise<WorkspaceHandle> {
    this.transitions++;
    return this.serialized(async () => {
      if (this.closed) throw Error("Workspace is closing");
      let handle = this.handles.get(id);
      if (!handle) {
        this.assertCapacity();
        handle = await this.create(id);
        if (this.closed) {
          await handle.close();
          throw Error("Workspace is closing");
        }
        this.handles.set(handle.id, handle);
      }
      if (!activate) {
        if (handle.id !== this.selected)
          this.hiddenSince.set(handle.id, this.now());
        this.refresh();
        return handle;
      }
      await this.activate(handle);
      return handle;
    }).finally(() => {
      this.transitions--;
    });
  }
  private async activate(handle: WorkspaceHandle) {
    await this.current?.flush();
    if (this.closed) throw Error("Workspace is closing");
    if (this.current !== handle) {
      this.current?.view.setActive(false);
      if (this.selected) this.hiddenSince.set(this.selected, this.now());
    }
    this.hiddenSince.delete(handle.id);
    this.selected = handle.id;
    this.unread.delete(handle.id);
    this.show(handle.view);
    handle.view.setActive(true);
    this.refresh();
    await this.select?.(handle.id);
    // Read the released transcript once the session is selected: an attached
    // client reads its session only after selection.
    if (handle.view.transcriptReleased && !this.closed) await handle.reload?.();
  }
  refresh(changed?: string) {
    if (this.closed) return;
    if (changed && changed !== this.selected) {
      this.unread.add(changed);
      if (this.hiddenSince.has(changed))
        this.hiddenSince.set(changed, this.now());
    }
    const sessions: WorkspaceSession[] = this.values().map((handle) => ({
      id: handle.id,
      title: handle.title(),
      state: handle.state(),
      current: handle.id === this.selected,
      unread: this.unread.has(handle.id),
      attention: handle.view.attentionCount + (handle.attention?.() ?? 0),
    }));
    for (const handle of this.handles.values())
      handle.view.setSessions(sessions);
  }
  close(id: string) {
    return this.serialized(async () => {
      const handle = this.handles.get(id);
      if (!handle) return;
      await handle.prepareClose?.();
      if (!handle.canClose()) {
        handle.view.notice(
          "This session remains monitored in the background until its work and approvals settle.",
        );
        const next = this.values().find((item) => item.id !== id);
        if (next) await this.activate(next);
        return;
      }
      if (this.handles.size === 1)
        throw Error("This is the last open session. Use /new or /quit.");
      await handle.flush();
      if (this.selected === id)
        await this.activate(this.values().find((item) => item.id !== id)!);
      this.handles.delete(id);
      this.unread.delete(id);
      this.hiddenSince.delete(id);
      await handle.close();
      this.refresh();
    });
  }
  /** Remove a session already deleted by the authoritative runtime. */
  forget(id: string) {
    return this.serialized(async () => {
      const handle = this.handles.get(id);
      if (!handle) return;
      if (this.selected === id) {
        handle.view.setActive(false);
        this.selected = undefined;
      }
      this.handles.delete(id);
      this.unread.delete(id);
      this.hiddenSince.delete(id);
      await handle.close();
      this.refresh();
    });
  }
  async dispose() {
    if (this.closed) return;
    this.closed = true;
    if (this.reclaimTimer) clearInterval(this.reclaimTimer);
    await this.operations;
    const results = await Promise.allSettled(
      this.values().map(async (handle) => {
        try {
          await handle.flush();
        } finally {
          await handle.close();
        }
      }),
    );
    this.handles.clear();
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  }
}
