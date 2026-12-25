import type { ProviderAdapter } from "./types.ts";

/**
 * Tries `alternates` in order when `primary` fails before saying anything
 * with an error another model might not hit (overload, rate limit, outage).
 * Alternates with a smaller context window are skipped: the request was
 * fitted to the primary's.
 */
export function withFallback(
  primary: ProviderAdapter,
  alternates: Array<() => Promise<ProviderAdapter>>,
): ProviderAdapter {
  if (!alternates.length) return primary;
  return {
    ...primary,
    async *stream(input) {
      const failures: string[] = [];
      for (let index = -1; index < alternates.length; index++) {
        let adapter = primary;
        if (index >= 0) {
          try {
            adapter = await alternates[index]!();
          } catch (error) {
            failures.push(`fallback ${index + 1}: ${(error as Error).message}`);
            continue;
          }
          if (adapter.contextWindow < primary.contextWindow) {
            failures.push(
              `${adapter.id}/${adapter.model}: context window ${adapter.contextWindow} is smaller than ${primary.contextWindow}`,
            );
            continue;
          }
        }
        let spoke = false;
        try {
          for await (const event of adapter.stream(input)) {
            if (event.type !== "retry") spoke = true;
            yield index >= 0 && event.type === "done"
              ? {
                  ...event,
                  answeredBy: adapter.label ?? `${adapter.id}/${adapter.model}`,
                }
              : event;
          }
          return;
        } catch (error) {
          input.signal.throwIfAborted();
          if (
            spoke ||
            (error as { unavailable?: boolean }).unavailable !== true
          )
            throw error;
          failures.push(
            `${adapter.id}/${adapter.model}: ${(error as Error).message}`,
          );
        }
      }
      throw Error(`Every configured model failed:\n${failures.join("\n")}`);
    },
  };
}
