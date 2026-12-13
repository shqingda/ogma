import type { ApprovalAnswer, PermissionRequest } from "@ogma/core/types";
import type { ApprovalPanel } from "./approval-panel.ts";

/** 审批队列需要视图做的事。 */
type ApprovalHost = {
  disposed(): boolean;
  /** 视图在后台，或有面板要先让出位置。 */
  mustWait(): boolean;
  /** 轮到下一个时，屏幕上是否有位置。 */
  canPresent(): boolean;
  /** 有请求开始排队。 */
  waiting(): void;
  createPanel(request: PermissionRequest): ApprovalPanel;
  opened(panel: ApprovalPanel): void;
  closed(panel: ApprovalPanel): void;
  /** 排队的数量变了。 */
  changed(): void;
  answered(): void;
};

/**
 * 一次显示一个审批，其余排队。
 *
 * 请求被取消、视图关闭都按拒绝处理，等待的一方总能得到回答，不会一直挂着。
 */
export class ApprovalQueue {
  current?: {
    resolve: (value: ApprovalAnswer) => void;
    cleanup: () => void;
    panel: ApprovalPanel;
  };
  private waiting: Array<{
    request: PermissionRequest;
    signal: AbortSignal;
    resolve: (value: ApprovalAnswer) => void;
  }> = [];

  constructor(private readonly host: ApprovalHost) {}

  get size() {
    return this.waiting.length + (this.current ? 1 : 0);
  }

  open(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer> {
    if (signal.aborted || this.host.disposed()) return Promise.resolve(false);
    if (this.current || this.host.mustWait()) return this.wait(request, signal);
    return new Promise((resolve) => {
      const abort = () => this.answer(false);
      signal.addEventListener("abort", abort, { once: true });
      const panel = this.host.createPanel(request);
      this.current = {
        resolve,
        cleanup: () => signal.removeEventListener("abort", abort),
        panel,
      };
      this.host.opened(panel);
    });
  }

  private wait(request: PermissionRequest, signal: AbortSignal) {
    return new Promise<ApprovalAnswer>((resolve) => {
      const pending = { request, signal, resolve };
      this.waiting.push(pending);
      signal.addEventListener(
        "abort",
        () => {
          const index = this.waiting.indexOf(pending);
          if (index >= 0) {
            this.waiting.splice(index, 1);
            resolve(false);
            this.host.changed();
          }
        },
        { once: true },
      );
      this.host.waiting();
    });
  }

  presentNext() {
    if (this.current || !this.host.canPresent()) return;
    const pending = this.waiting.shift();
    if (pending)
      void this.open(pending.request, pending.signal).then(pending.resolve);
  }

  answer(value: ApprovalAnswer) {
    const approval = this.current;
    this.current = undefined;
    if (approval) {
      this.host.closed(approval.panel);
      approval.cleanup();
      approval.resolve(value);
    }
    this.presentNext();
    this.host.answered();
  }

  rejectWaiting() {
    for (const pending of this.waiting.splice(0)) pending.resolve(false);
  }
}
