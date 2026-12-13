import type { Message, ProviderAdapter, Session } from "@ogma/core";
import type { PersistentSpendLedger } from "@ogma/core/spend";
import { abortableStream } from "@ogma/core/util";
import type { SQLiteStore } from "@ogma/storage";

/**
 * 会话之外的一次性模型调用：起标题、猜下一句、旁问。
 *
 * 它们只读会话历史，不带工具，也不写回历史，所以不需要会话租约，
 * 也不占用 Agent 的队列。花费照常记账，并受预算限制。
 */
export class Asides {
  constructor(
    private readonly host: {
      store: SQLiteStore;
      /** Runtime 关闭时中止。 */
      closing: AbortSignal;
      spend(): PersistentSpendLedger;
      /** `light` 优先用 `lightModel`，没有配置时用会话自己的模型。 */
      model(session: Session, light: boolean): Promise<ProviderAdapter>;
    },
  ) {}

  /**
   * The session's user and assistant text, the opening and the latest part
   * when it is longer than `limit` characters.
   */
  private async conversationText(session: Session, limit: number) {
    const lines: string[] = [];
    let after = 0;
    for (let page = 0; page < 20; page++) {
      const events = await this.host.store.events(session.id, after, 500);
      for (const event of events) {
        const message = (event.data as { message?: Message }).message;
        if (event.type !== "message" || !message?.text) continue;
        if (message.role === "user" || message.role === "assistant")
          lines.push(`${message.role}: ${message.text}`);
      }
      if (events.length < 500) break;
      after = events.at(-1)!.seq;
    }
    const text = lines.join("\n\n");
    return text.length > limit
      ? `${text.slice(0, limit / 2)}\n…\n${text.slice(-limit / 2)}`
      : text;
  }
  /**
   * One model call outside the session: no tools, nothing stored. `light`
   * uses `lightModel` when configured.
   */
  private async complete(
    session: Session,
    request: {
      system: string;
      prompt: string;
      light: boolean;
      /** Called with each piece of the reply as it arrives. */
      onText?: (text: string) => void | Promise<void>;
    },
    signal?: AbortSignal,
  ) {
    const adapter = await this.host.model(session, request.light);
    const limits = [this.host.closing, AbortSignal.timeout(120000)];
    const active = AbortSignal.any(signal ? [signal, ...limits] : limits);
    // These calls count toward the spend caps like any other.
    const ledger = this.host.spend();
    await ledger.check();
    let reply = "";
    const add = async (text: string) => {
      active.throwIfAborted();
      reply += text;
      if (text) await request.onText?.(text);
    };
    const stream = adapter.stream({
      system: request.system,
      messages: [{ role: "user", text: request.prompt, timestamp: Date.now() }],
      tools: [],
      signal: active,
      sessionId: session.id,
    });
    for await (const event of abortableStream(stream, active)) {
      if (event.type === "text") await add(event.text);
      else if (event.type === "done") {
        // A ledger failure must not lose a reply that was paid for.
        await ledger
          .record({
            sessionId: session.id,
            provider: adapter.id,
            model: adapter.model,
            usage: event.usage,
          })
          .catch(() => {});
        if (!reply) await add(event.message.text);
      }
    }
    return reply.trim();
  }
  /**
   * A short title for a session from its conversation, written by the light
   * model. Undefined when the conversation has no text yet or the model gave
   * none.
   */
  async title(session: Session, signal?: AbortSignal) {
    const text = await this.conversationText(session, 6000);
    if (!text) return undefined;
    const reply = await this.complete(
      session,
      {
        system:
          "You name conversations. Reply with the title only: at most eight words, in the conversation's language, no quotes and no full stop.",
        prompt: `Write a concise title for this conversation:\n\n${text}`,
        light: true,
      },
      signal,
    );
    return reply
      .split("\n")[0]!
      .replace(/^(?:title:\s*)/i, "")
      .replace(/^["'“”‘’「」]+|["'“”‘’「」.。]+$/g, "")
      .trim()
      .slice(0, 80);
  }
  /**
   * The prompt the user will most likely send next, by the light model, or
   * undefined when there is no obvious one.
   */
  async suggestNext(session: Session, signal?: AbortSignal) {
    const text = await this.conversationText(session, 8000);
    if (!text) return undefined;
    const reply = await this.complete(
      session,
      {
        system:
          "You suggest the next prompt in a coding session. Reply with the prompt text only: at most twelve words, in the user's language, no quotes or prefix; or NONE when nothing is obvious.",
        prompt: `The conversation so far:\n\n${text}\n\nWhat will the user most likely ask next?`,
        light: true,
      },
      signal,
    );
    const line = reply
      .split("\n")[0]!
      .replace(/^["'“”]+|["'“”]+$/g, "")
      .trim();
    return line && line.toUpperCase() !== "NONE"
      ? line.slice(0, 200)
      : undefined;
  }
  /**
   * Answers a question about the session aside, with the session's model:
   * the session's history stays as it was. `onText` gets the answer as it is
   * written.
   */
  async sideQuestion(
    session: Session,
    question: string,
    signal?: AbortSignal,
    onText?: (text: string) => void | Promise<void>,
  ) {
    const text = await this.conversationText(session, 24000);
    return this.complete(
      session,
      {
        system:
          "You answer a side question about a coding session the user is in. You have no tools; answer from the conversation below and what you know, briefly.",
        prompt: `${text ? `The conversation so far:\n\n${text}\n\n` : ""}Side question: ${question}`,
        light: false,
        onText,
      },
      signal,
    );
  }
}
