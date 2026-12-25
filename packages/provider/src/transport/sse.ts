// Server-sent events over a fetch response body.
//
// Follows the event-stream format: lines end in \n, \r\n or \r; `data:` lines
// of one event are joined with \n; an empty line dispatches the event; lines
// starting with ':' are comments. As in the OpenAI SDK, an event left without
// its closing blank line when the stream ends is dropped.
//
// 导读：各 Provider 共用。网络分块的边界是任意的，一行或一个汉字都可能被切开，
// 所以先凑成完整的行，再凑成完整的事件。

import { ProviderError, errorText, watchedReader } from "./http.ts";

export type ServerSentEvent = {
  event: string | null;
  data: string;
  /** The event's lines as received, comments included; only with `keepRaw`. */
  raw?: string[];
};

/** Splits a byte stream into server-sent events. */
export async function* readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  options: { flushTrailing?: boolean; keepRaw?: boolean } = {},
): AsyncGenerator<ServerSentEvent> {
  const decoder = new TextDecoder();
  const parser = new SseParser(options.keepRaw);
  const reader = watchedReader(body);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const events = parser.push(decoder.decode(value, { stream: true }));
      for (let i = 0; i < events.length; i++) yield events[i]!;
    }
    const events = [
      ...parser.push(decoder.decode()),
      ...parser.end(options.flushTrailing),
    ];
    for (let i = 0; i < events.length; i++) yield events[i]!;
  } finally {
    // Stop the body when the consumer leaves early (a break, an abort or an error).
    await reader.cancel().catch(() => {});
  }
}

/** Incremental parser: push decoded text, receive the events it completes. */
export class SseParser {
  private buffer = "";
  private event: string | null = null;
  private data: string[] = [];
  private raw: string[] | undefined;

  /** With `keepRaw`, each event also carries its lines as received. */
  constructor(keepRaw = false) {
    if (keepRaw) this.raw = [];
  }

  push(text: string): ServerSentEvent[] {
    const out: ServerSentEvent[] = [];
    const kept = this.buffer.length;
    const buffer = kept === 0 ? text : this.buffer + text;
    const length = buffer.length;
    let start = 0;
    // The kept tail holds no line ending except possibly a final \r, so the
    // search resumes there instead of rescanning a long partial line. Each
    // index is searched again only once `start` has passed it, which keeps a
    // chunk with many lines linear.
    const from = kept === 0 ? 0 : kept - 1;
    let lf = buffer.indexOf("\n", from);
    let cr = buffer.indexOf("\r", from);
    for (;;) {
      if (lf !== -1 && lf < start) lf = buffer.indexOf("\n", start);
      if (cr !== -1 && cr < start) cr = buffer.indexOf("\r", start);
      let end = lf;
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        // A \r at the very end may be the first half of \r\n.
        if (cr === length - 1) break;
        end = cr;
      }
      if (end === -1) break;
      this.line(buffer.slice(start, end), out);
      start =
        buffer.charCodeAt(end) === 13 && buffer.charCodeAt(end + 1) === 10
          ? end + 2
          : end + 1;
    }
    this.buffer = start === 0 ? buffer : buffer.slice(start);
    return out;
  }

  /**
   * Ends the stream: a final \r held back as a possible \r\n is a line ending.
   * With `flush` (as the Anthropic SDK reads), an unterminated last line and
   * an event left without its closing blank line are dispatched too.
   */
  end(flush = false): ServerSentEvent[] {
    const out = this.buffer.endsWith("\r") ? this.push("\n") : [];
    if (!flush) return out;
    if (this.buffer.length > 0) {
      this.line(this.buffer, out);
      this.buffer = "";
    }
    this.line("", out);
    return out;
  }

  private line(line: string, out: ServerSentEvent[]) {
    if (line.length === 0) {
      if (this.event !== null || this.data.length > 0) {
        const event: ServerSentEvent = {
          event: this.event,
          data: this.data.join("\n"),
        };
        // Lines before an event, such as comments, stay with the next one.
        if (this.raw) {
          event.raw = this.raw;
          this.raw = [];
        }
        out.push(event);
      }
      this.event = null;
      this.data = [];
      return;
    }
    this.raw?.push(line);
    if (line.charCodeAt(0) === 58) return; // ':' comment
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.charCodeAt(0) === 32) value = value.slice(1);
    if (field === "data") this.data.push(value);
    else if (field === "event") this.event = value;
  }
}

/**
 * The JSON events of an OpenAI-style stream, ending at `[DONE]`, read the way
 * the OpenAI SDK reads them: `thread.*` events are skipped, malformed JSON
 * fails the stream, and an `error` event or an object with an `error` field
 * becomes a ProviderError.
 */
export async function* readJsonEvents(
  response: Response,
): AsyncGenerator<Record<string, any>> {
  if (!response.body) return;
  for await (const sse of readServerSentEvents(response.body)) {
    if (sse.data === "[DONE]") return;
    if (sse.event !== null && sse.event.startsWith("thread.")) continue;
    let data: any;
    try {
      data = JSON.parse(sse.data);
    } catch {
      throw new SyntaxError(
        "Error reading response: malformed server-sent event JSON.",
      );
    }
    if (sse.event === "error") {
      const error = data?.error ?? data;
      throw new ProviderError(
        errorText(error) ?? "(no status code or body)",
        undefined,
        response.headers,
        error,
      );
    }
    if (data && data.error)
      throw new ProviderError(
        errorText(data.error)!,
        undefined,
        response.headers,
        data.error,
      );
    yield data;
  }
}
