// GitHub Copilot subscription login, as pi-ai 1.5.2 does it: the GitHub
// device flow with VS Code Copilot Chat's client ID and editor headers, then a
// short-lived Copilot token from copilot_internal. GitHub opens Copilot to
// third-party clients only through partners, so this poses as VS Code and the
// account is at the user's own risk (the user chose to offer it, 2026-11-16).
//
// The stored credential keeps the GitHub token as `refresh` and the Copilot
// token as `access`; `availableModelIds` lists the models the account may use.
import type { OAuthMethod } from "../auth.ts";
import type { AuthInteraction, OAuthCredential } from "../types.ts";
import { abortableSleep, pollDeviceCodeFlow } from "./device-code.ts";

const CLIENT_ID = atob("SXYxLmI1MDdhMDhjODdlY2ZlOTg=");
export const COPILOT_HEADERS = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
} as const;
const COPILOT_API_VERSION = "2026-06-01";
const INDIVIDUAL_API = "https://api.individual.githubcopilot.com";

type Body = Record<string, unknown>;
const record = (value: unknown): Body | undefined =>
  value && typeof value === "object" ? (value as Body) : undefined;

export function normalizeDomain(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`)
      .hostname;
  } catch {
    return null;
  }
}

/**
 * The API a Copilot token is served by: its `proxy-ep`, with `proxy.` turned
 * into `api.`; otherwise the enterprise's or the individual endpoint.
 */
export function copilotBaseUrl(token?: string, enterpriseDomain?: string) {
  const proxy = token?.match(/proxy-ep=([^;]+)/)?.[1];
  if (proxy) return `https://${proxy.replace(/^proxy\./, "api.")}`;
  if (enterpriseDomain) return `https://copilot-api.${enterpriseDomain}`;
  return INDIVIDUAL_API;
}

const enterpriseOf = (credential: OAuthCredential) =>
  typeof credential.enterpriseUrl === "string" && credential.enterpriseUrl
    ? (normalizeDomain(credential.enterpriseUrl) ?? undefined)
    : undefined;

async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, init);
  if (!response.ok)
    throw new Error(
      `${response.status} ${response.statusText}: ${await response.text()}`,
    );
  return response.json();
}

/** Retries 429 within a time budget, as pi-ai does for the model calls. */
async function fetchWithRateLimitRetry(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  retries: { max: number; elapsedMs: number },
): Promise<Response> {
  const deadline = Date.now() + retries.elapsedMs;
  for (let retry = 0; ; retry++) {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (response.status !== 429 || retry >= retries.max) return response;
    const after = response.headers.get("retry-after");
    let delay = 500 * 2 ** retry;
    if (after) {
      const seconds = Number.parseFloat(after);
      delay = Number.isNaN(seconds)
        ? Date.parse(after) - Date.now()
        : seconds * 1000;
      if (!Number.isFinite(delay)) return response;
    }
    delay = Math.max(0, delay);
    if (delay >= deadline - Date.now()) return response;
    await response.body?.cancel();
    await abortableSleep(delay, signal);
  }
}

/** Which listed models the account may pick, and which need their policy enabled. */
export function parseCopilotModels(
  raw: unknown,
  allowPolicyFallback: boolean,
  known: ReadonlySet<string>,
) {
  const data = record(raw)?.data;
  if (!Array.isArray(data)) throw new Error("Invalid Copilot models response");
  const models = data.flatMap((value) => {
    const item = record(value);
    if (!item || typeof item.id !== "string") return [];
    const supports = record(record(item.capabilities)?.supports);
    if (supports?.tool_calls === false) return [];
    return [
      {
        id: item.id,
        picker: item.model_picker_enabled === true,
        policy: record(item.policy)?.state,
      },
    ];
  });
  const picker = models
    .filter((m) => m.picker && m.policy !== "disabled")
    .map((m) => m.id);
  // Some Individual accounts report every picker flag false despite enabled policies.
  const fallback = allowPolicyFallback && picker.length === 0;
  const availableModelIds = fallback
    ? models.filter((m) => m.policy === "enabled").map((m) => m.id)
    : picker;
  const policyModelIds = models
    .filter(
      (m) =>
        m.policy === "unconfigured" &&
        known.has(m.id) &&
        (m.picker || fallback),
    )
    .map((m) => m.id);
  return { availableModelIds, policyModelIds };
}

async function listModels(
  token: string,
  enterprise: string | undefined,
  known: ReadonlySet<string>,
  signal: AbortSignal,
  retries: { max: number; elapsedMs: number },
) {
  const base = copilotBaseUrl(token, enterprise);
  const response = await fetchWithRateLimitRetry(
    `${base}/models`,
    {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        ...COPILOT_HEADERS,
        "X-GitHub-Api-Version": COPILOT_API_VERSION,
      },
    },
    signal,
    retries,
  );
  if (!response.ok)
    throw new Error(
      `${response.status} ${response.statusText}: ${await response.text()}`,
    );
  return parseCopilotModels(
    await response.json(),
    base === INDIVIDUAL_API,
    known,
  );
}

/** Turns some models (Claude, Grok) on for the account; best effort. */
async function enableModels(
  token: string,
  ids: string[],
  enterprise: string | undefined,
  signal: AbortSignal,
) {
  const enabled: string[] = [];
  const base = copilotBaseUrl(token, enterprise);
  for (const id of ids) {
    let response: Response;
    try {
      response = await fetchWithRateLimitRetry(
        `${base}/models/${id}/policy`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            ...COPILOT_HEADERS,
            "openai-intent": "chat-policy",
            "x-interaction-type": "chat-policy",
          },
          body: JSON.stringify({ state: "enabled" }),
        },
        signal,
        { max: 2, elapsedMs: 5000 },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      continue;
    }
    // Rate limited even after retrying: stop asking.
    if (response.status === 429) break;
    if (response.ok) enabled.push(id);
  }
  return enabled;
}

async function copilotToken(
  githubToken: string,
  enterprise: string | undefined,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const raw = record(
    await fetchJson(
      `https://api.${enterprise || "github.com"}/copilot_internal/v2/token`,
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${githubToken}`,
          ...COPILOT_HEADERS,
        },
        signal,
      },
    ),
  );
  if (typeof raw?.token !== "string" || typeof raw.expires_at !== "number")
    throw new Error("Invalid Copilot token response fields");
  return {
    type: "oauth",
    refresh: githubToken,
    access: raw.token,
    expires: raw.expires_at * 1000 - 5 * 60 * 1000,
    ...(enterprise ? { enterpriseUrl: enterprise } : {}),
  };
}

function trustedHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

/** The GitHub Copilot sign-in; `known` names the models Ogma's table has. */
export function githubCopilotOAuth(
  known: () => ReadonlySet<string>,
): OAuthMethod {
  return {
    name: "GitHub Copilot",
    isSubscription: true,
    loginLabel: "Sign in with GitHub Copilot",
    async login(interaction: AuthInteraction & { signal: AbortSignal }) {
      const { signal } = interaction;
      const input = await interaction.prompt({
        type: "text",
        message: "GitHub Enterprise URL/domain (blank for github.com)",
        placeholder: "company.ghe.com",
        signal,
      });
      signal.throwIfAborted();
      const enterprise = normalizeDomain(input) ?? undefined;
      if (input.trim() && !enterprise)
        throw new Error("Invalid GitHub Enterprise URL/domain");
      const domain = enterprise || "github.com";
      const form = {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": COPILOT_HEADERS["User-Agent"],
      };
      const device = record(
        await fetchJson(`https://${domain}/login/device/code`, {
          method: "POST",
          headers: form,
          body: new URLSearchParams({
            client_id: CLIENT_ID,
            scope: "read:user",
          }),
          signal,
        }),
      );
      if (
        typeof device?.device_code !== "string" ||
        typeof device.user_code !== "string" ||
        typeof device.verification_uri !== "string" ||
        (device.interval !== undefined &&
          typeof device.interval !== "number") ||
        typeof device.expires_in !== "number"
      )
        throw new Error("Invalid device code response fields");
      const verificationUri = trustedHttpUrl(device.verification_uri);
      if (!verificationUri)
        throw new Error("Untrusted verification_uri in device code response");
      const deviceCode = device.device_code;
      interaction.notify({
        type: "device_code",
        userCode: device.user_code,
        verificationUri,
        intervalSeconds: device.interval as number | undefined,
        expiresInSeconds: device.expires_in,
      });
      const githubToken = await pollDeviceCodeFlow<string>({
        intervalSeconds: device.interval as number | undefined,
        expiresInSeconds: device.expires_in,
        waitBeforeFirstPoll: true,
        signal,
        poll: async () => {
          const raw = record(
            await fetchJson(`https://${domain}/login/oauth/access_token`, {
              method: "POST",
              headers: form,
              body: new URLSearchParams({
                client_id: CLIENT_ID,
                device_code: deviceCode,
                grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              }),
              signal,
            }),
          );
          if (typeof raw?.access_token === "string")
            return { status: "complete", value: raw.access_token };
          if (typeof raw?.error === "string") {
            if (raw.error === "authorization_pending")
              return { status: "pending" };
            if (raw.error === "slow_down")
              return {
                status: "slow_down",
                intervalSeconds:
                  typeof raw.interval === "number" ? raw.interval : undefined,
              };
            const description = raw.error_description
              ? `: ${raw.error_description}`
              : "";
            return {
              status: "failed",
              message: `Device flow failed: ${raw.error}${description}`,
            };
          }
          return { status: "failed", message: "Invalid device token response" };
        },
      });
      const credential = await copilotToken(githubToken, enterprise, signal);
      const models = await listModels(
        credential.access,
        enterprise,
        known(),
        signal,
        { max: 2, elapsedMs: 5000 },
      );
      let enabled: string[] = [];
      if (models.policyModelIds.length > 0) {
        interaction.notify({ type: "progress", message: "Enabling models..." });
        enabled = await enableModels(
          credential.access,
          models.policyModelIds,
          enterprise,
          signal,
        );
      }
      return {
        ...credential,
        availableModelIds: [
          ...new Set([...models.availableModelIds, ...enabled]),
        ],
      };
    },
    async refresh(credential, signal) {
      const enterprise = enterpriseOf(credential);
      const refreshed = await copilotToken(
        credential.refresh,
        enterprise,
        signal,
      );
      const { availableModelIds } = await listModels(
        refreshed.access,
        enterprise,
        known(),
        signal,
        { max: 0, elapsedMs: 0 },
      );
      return { ...refreshed, availableModelIds };
    },
    apiKey: (credential) => credential.access,
  };
}

/**
 * Copilot's per-request headers: whether the user or the agent started the
 * request, and whether it carries images.
 */
export function copilotDynamicHeaders(
  messages: readonly { role: string; content?: unknown }[],
): Record<string, string> {
  const last = messages.at(-1);
  const headers: Record<string, string> = {
    "X-Initiator": last && last.role !== "user" ? "agent" : "user",
    "Openai-Intent": "conversation-edits",
  };
  const images = messages.some(
    (message) =>
      (message.role === "user" || message.role === "toolResult") &&
      Array.isArray(message.content) &&
      message.content.some(
        (part) => (part as { type?: string })?.type === "image",
      ),
  );
  if (images) headers["Copilot-Vision-Request"] = "true";
  return headers;
}
