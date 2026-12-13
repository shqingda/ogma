/**
 * 把模型零碎的输出合并成较少的事件。
 *
 * 每个事件都要写数据库，并让界面重画一次，所以最多每 12 ms 写一次，
 * 给 TUI 的 16 ms 一帧留出时间。模型停顿时由定时器补写，文字不会滞留。
 * 写入串在一条链上，事件顺序与模型输出的顺序一致。
 */
export class DeltaBuffer {
  /** 本次回复已经收到的全部文字和思考。被插话打断时用它保留已说的内容。 */
  said = "";
  thought = "";
  private pendingText = "";
  private pendingThinking = "";
  private lastFlush = performance.now();
  private timer?: ReturnType<typeof setTimeout>;
  private emitted: Promise<void> = Promise.resolve();

  constructor(
    private readonly emit: (
      type: "thinking.delta" | "text.delta",
      text: string,
    ) => Promise<unknown>,
  ) {}

  async text(text: string) {
    // 思考在前，正文在后。
    if (this.pendingThinking) await this.flush();
    this.pendingText += text;
    this.said += text;
    await this.schedule();
  }

  async thinking(text: string) {
    if (this.pendingText) await this.flush();
    this.pendingThinking += text;
    this.thought += text;
    await this.schedule();
  }

  flush() {
    this.stopTimer();
    this.emitted = this.emitted.then(async () => {
      if (this.pendingThinking) {
        const text = this.pendingThinking;
        this.pendingThinking = "";
        await this.emit("thinking.delta", text);
      }
      if (this.pendingText) {
        const text = this.pendingText;
        this.pendingText = "";
        await this.emit("text.delta", text);
      }
      this.lastFlush = performance.now();
    });
    return this.emitted;
  }

  /** 停掉定时器，等正在进行的写入结束。之后才能写 `run.end`。 */
  async settle() {
    this.stopTimer();
    await this.emitted.catch(() => {});
  }

  private schedule() {
    const waited = performance.now() - this.lastFlush;
    if (waited >= 12) return this.flush();
    this.timer ??= setTimeout(
      () => void this.flush().catch(() => {}),
      12 - waited,
    );
    return this.emitted;
  }

  private stopTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
