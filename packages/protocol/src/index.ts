import * as z from "zod/mini";
import type { AgentEvent, Message, Session } from "../../core/src/types.ts";
import { rpcMethods } from "./contracts.ts";
export { protocolVersion } from "./contracts.ts";
export const isControlMethod = (method: string) =>
  [
    "hello",
    "command.receipt",
    "cancel",
    "run.cancel",
    "plugins.cancel",
    "tool.manual",
    "approval.respond",
    "questions.respond",
    "questions.draft.read",
    "questions.draft.save",
    "execution.history",
    "execution.history.detail",
    "client.detach",
    "session.current",
    "steer",
  ].includes(method);
export const Command = z.object({
  id: z.string().check(z.minLength(1), z.maxLength(128)),
  scope: z.optional(z.string().check(z.minLength(1), z.maxLength(80))),
  method: z.enum(rpcMethods),
  params: z._default(z.record(z.string(), z.unknown()), {}),
});
export type Command = z.infer<typeof Command>;
export function publicSession(session: Session): Session {
  const selection = session.modelSelection;
  return {
    ...session,
    modelSelection: selection
      ? {
          provider: selection.provider,
          model: selection.model,
          settings: selection.settings,
        }
      : undefined,
  };
}
/** Provider-native signatures and image bytes belong to storage/provider layers, not every UI frame. */
export function publicMessage(message: Message): Message & {
  imageCount?: number;
  fileCount?: number;
  textLength?: number;
  thinkingLength?: number;
  toolCallsTruncated?: boolean;
} {
  const { providerData, images, files, ...rest } = message;
  return {
    ...rest,
    text: rest.text.slice(0, 20000),
    ...(rest.thinking
      ? {
          thinking: rest.thinking.slice(0, 4000),
          thinkingLength: rest.thinking.length,
        }
      : {}),
    textLength: rest.text.length,
    toolCalls: rest.toolCalls?.slice(0, 32).map((call) => ({
      id: call.id.slice(0, 128),
      name: call.name.slice(0, 256),
      arguments: {},
    })),
    ...(rest.toolCalls?.length ? { toolCallsTruncated: true } : {}),
    ...(images?.length ? { imageCount: images.length } : {}),
    ...(files?.length ? { fileCount: files.length } : {}),
  };
}
export function publicEvent(event: AgentEvent): AgentEvent {
  if (event.type === "message")
    return {
      ...event,
      data: {
        ...event.data,
        message: publicMessage(event.data.message as Message),
      },
    };
  if (event.type === "tool.start" || event.type === "tool.changed") {
    const raw = JSON.stringify(event.data.arguments);
    if (raw.length > 12000)
      return {
        ...event,
        data: {
          ...event.data,
          arguments: { preview: raw.slice(0, 12000) },
          argumentsTruncated: true,
        },
      };
  }
  if (event.type === "tool.end") {
    const result = event.data.result as any;
    return {
      ...event,
      data: {
        ...event.data,
        result: {
          text: String(result.text ?? "").slice(0, 48000),
          isError: result.isError,
          data: result.data?.artifact
            ? { artifact: result.data.artifact }
            : undefined,
          imageCount: result.images?.length ?? 0,
        },
      },
    };
  }
  return event;
}
/** LF is the sole framing delimiter; U+2028 and U+2029 remain ordinary JSON characters. */
export class JsonLines {
  private buffer = "";
  private decoder = new TextDecoder("utf-8", { fatal: true });
  constructor(
    private receive: (message: unknown) => void,
    readonly maxBytes = 1_048_576,
  ) {}
  push(chunk: Uint8Array) {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (Buffer.byteLength(line) > this.maxBytes)
        throw Error("Protocol frame too large");
      if (line) this.receive(JSON.parse(line));
    }
    if (Buffer.byteLength(this.buffer) > this.maxBytes)
      throw Error("Protocol frame too large");
  }
}
