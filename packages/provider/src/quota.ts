// Read-only provider figures. A billing ceiling is never inferred from
// token counts, a rate limit, or the amount currently available.
import { resolveApiKey } from "./auth.ts";
import { accountCredentials } from "./credentials.ts";
import { builtinProviders } from "./providers.ts";
import type { CredentialStore } from "./types.ts";
import * as z from "zod";

const money = z.number().finite();
const keyLimit = z.object({
  data: z.object({ limit: money.nonnegative(), limit_remaining: money }),
});
const balances = z.object({
  balance_infos: z.array(
    z.object({
      currency: z.enum(["USD", "CNY"]),
      total_balance: z
        .string()
        .regex(/^-?\d+(\.\d+)?$/)
        .transform(Number)
        .pipe(money),
    }),
  ),
});

export function quotaFigures(provider: string, body: unknown) {
  if (provider === "openrouter") {
    const parsed = keyLimit.safeParse(body);
    if (!parsed.success) return { status: "unavailable" };
    return {
      remainingPct: -1,
      currency: "USD",
      remaining: parsed.data.data.limit_remaining,
      total: parsed.data.data.limit,
    };
  }
  if (provider === "deepseek") {
    const b = balances.parse(body).balance_infos[0];
    if (b)
      return {
        remainingPct: -1,
        currency: b.currency,
        remaining: b.total_balance,
      };
  }
  return { status: "unavailable" };
}

export async function accountQuota(
  store: CredentialStore,
  provider: string,
  account: string | undefined,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  // Only built-in providers and their own endpoints. Never follow redirects
  // or return request headers, provider error bodies or credentials to ACP.
  // ChatGPT direct OAuth documents usage-limit errors and a settings link,
  // but no remaining-quota endpoint. Never send that token to backend-api.
  const url =
    provider === "openrouter"
      ? "https://openrouter.ai/api/v1/key"
      : provider === "deepseek"
        ? "https://api.deepseek.com/user/balance"
        : undefined;
  if (!url) return { status: "unsupported" };
  try {
    const scoped = accountCredentials(store, provider, account);
    const saved = await scoped.read(provider, { signal });
    if (account && !saved) return { status: "unavailable" };
    const key = await resolveApiKey(builtinProviders[provider]!, scoped, {
      signal,
      env: account ? {} : process.env,
    });
    if (!key) return { status: "unavailable" };
    const headers: Record<string, string> = {
      Authorization: "Bearer " + key,
      Accept: "application/json",
    };
    const response = await request(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      redirect: "error",
      headers,
    });
    if (!response.ok) return { status: "unavailable" };
    return {
      ...quotaFigures(provider, await response.json()),
      updatedAt: new Date().toISOString(),
    };
  } catch {
    signal.throwIfAborted();
    return { status: "unavailable" };
  }
}
