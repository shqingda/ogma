// Read-only provider figures. A billing ceiling is never inferred from
// token counts, a rate limit, or the amount currently available.
import { resolveApiKey } from "./auth.ts";
import { accountCredentials } from "./credentials.ts";
import { builtinProviders } from "./providers.ts";
import type { CredentialStore } from "./types.ts";
import * as z from "zod";

const money = z.number().finite();
const plans = z.object({
  plan_type: z.string().optional(),
  rate_limit: z.object({
    primary_window: z.object({
      used_percent: z.number().min(0).max(100),
      reset_at: z.number().positive().optional(),
      reset_after_seconds: z.number().nonnegative().optional(),
      limit_window_seconds: z.number().positive().optional(),
    }),
  }),
});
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
  if (provider === "openai") {
    const { plan_type, rate_limit } = plans.parse(body);
    const w = rate_limit.primary_window;
    const seconds = w.limit_window_seconds;
    const reset =
      w.reset_at ??
      (w.reset_after_seconds === undefined
        ? undefined
        : Date.now() / 1000 + w.reset_after_seconds);
    return {
      plan: plan_type,
      remainingPct: Math.round(100 - w.used_percent),
      resetAt:
        reset === undefined ? undefined : new Date(reset * 1000).toISOString(),
      window:
        seconds && seconds % 3600 === 0 ? seconds / 3600 + "h" : undefined,
    };
  }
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

function jwtAccountId(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const auth = payload["https://api.openai.com/auth"];
    if (auth && typeof auth === "object") {
      const id = (auth as Record<string, unknown>).chatgpt_account_id;
      if (typeof id === "string" && id) return id;
    }
  } catch {
    // not a JWT
  }
  return undefined;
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
  const url =
    provider === "openrouter"
      ? "https://openrouter.ai/api/v1/key"
      : provider === "deepseek"
        ? "https://api.deepseek.com/user/balance"
        : provider === "openai"
          ? "https://chatgpt.com/backend-api/wham/usage"
          : undefined;
  if (!url) return { status: "unsupported" };
  try {
    const scoped = accountCredentials(store, provider, account);
    const saved = await scoped.read(provider, { signal });
    if (account && !saved) return { status: "unavailable" };
    if (provider === "openai" && saved?.type !== "oauth")
      return { status: "unsupported" };
    const key = await resolveApiKey(builtinProviders[provider]!, scoped, {
      signal,
      env: account ? {} : process.env,
    });
    if (!key) return { status: "unavailable" };
    const headers: Record<string, string> = {
      Authorization: "Bearer " + key,
      Accept: "application/json",
    };
    if (provider === "openai") {
      headers["User-Agent"] = "codex-cli/1.0";
      const acctId = jwtAccountId(key);
      if (acctId) headers["ChatGPT-Account-Id"] = acctId;
    }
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
