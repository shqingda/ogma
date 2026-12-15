// GitHub Copilot subscription login: GitHub's RFC 8628 device flow gives a
// GitHub OAuth token (stored as refresh), which buys short-lived Copilot API
// bearer tokens from /copilot_internal/v2/token.
import type { OAuthMethod } from "../auth.ts";
import type { AuthInteraction, OAuthCredential } from "../types.ts";
import { pollDeviceCodeFlow } from "./device-code.ts";

const CLIENT_ID = "Iv1.b507a08c87ecfe98";
const DEFAULT_GITHUB_HOST = "https://github.com";
const DEFAULT_API_HOST = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30 * 1000;

type Body = Record<string, unknown>;

function githubHost(env = process.env) {
  return (env.OGMA_COPILOT_GITHUB_HOST?.trim() || DEFAULT_GITHUB_HOST).replace(
    /\/+$/,
    "",
  );
}

function apiHost(env = process.env) {
  return (env.OGMA_COPILOT_API_HOST?.trim() || DEFAULT_API_HOST).replace(
    /\/+$/,
    "",
  );
}

const requestSignal = (signal: AbortSignal) =>
  AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]);

async function readJson(response: Response): Promise<Body | null> {
  try {
    const json: unknown = await response.json();
    return json && typeof json === "object" ? (json as Body) : null;
  } catch {
    return null;
  }
}

function trustedUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

async function exchangeCopilotToken(
  githubToken: string,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const response = await fetch(`${apiHost()}/copilot_internal/v2/token`, {
    method: "GET",
    headers: {
      Authorization: `token ${githubToken}`,
      Accept: "application/json",
      "Editor-Version": "vscode/1.96.0",
      "Editor-Plugin-Version": "copilot-chat/0.24.0",
      "User-Agent": "GitHubCopilotChat/0.24.0",
    },
    signal: requestSignal(signal),
  });
  const json = await readJson(response);
  if (!response.ok) {
    throw new Error(
      `GitHub Copilot token exchange failed with status ${response.status}`,
    );
  }
  const token = json?.token;
  const expiresAt = json?.expires_at;
  if (typeof token !== "string" || !token) {
    throw new Error("GitHub Copilot token exchange response missing token");
  }
  const expires =
    typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0
      ? expiresAt * 1000
      : Date.now() + 25 * 60 * 1000;
  const apiBase = copilotApiBase(json?.endpoints);
  return {
    type: "oauth",
    access: token,
    refresh: githubToken,
    expires,
    ...(apiBase ? { apiBase } : {}),
  };
}

/**
 * The API host the token exchange names for this account (individual,
 * business and enterprise plans are served at different hosts). Only an
 * https host under githubcopilot.com is taken, since the token is sent there.
 */
export function copilotApiBase(endpoints: unknown): string | undefined {
  const api =
    endpoints && typeof endpoints === "object"
      ? (endpoints as Body).api
      : undefined;
  if (typeof api !== "string") return undefined;
  try {
    const url = new URL(api);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !(host === "githubcopilot.com" || host.endsWith(".githubcopilot.com"))
    )
      return undefined;
    return url.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

async function login(
  interaction: AuthInteraction & { signal: AbortSignal },
): Promise<OAuthCredential> {
  const { signal } = interaction;
  const response = await fetch(`${githubHost()}/login/device/code`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      scope: "read:user",
    }).toString(),
    signal: requestSignal(signal),
  });
  if (!response.ok) {
    throw new Error(
      `GitHub Copilot device authorization failed with status ${response.status}`,
    );
  }
  const json = await readJson(response);
  const deviceCode = json?.device_code;
  const userCode = json?.user_code;
  const uri = trustedUrl(json?.verification_uri);
  if (typeof deviceCode !== "string" || typeof userCode !== "string" || !uri) {
    throw new Error("GitHub Copilot device code response missing required fields");
  }
  const intervalSeconds =
    typeof json?.interval === "number" && json.interval > 0 ? json.interval : 5;
  const expiresInSeconds =
    typeof json?.expires_in === "number" && json.expires_in > 0
      ? json.expires_in
      : 900;

  interaction.notify({
    type: "device_code",
    userCode,
    verificationUri: uri,
    intervalSeconds,
    expiresInSeconds,
  });

  const githubToken = await pollDeviceCodeFlow<string>({
    signal,
    intervalSeconds,
    expiresInSeconds,
    waitBeforeFirstPoll: true,
    poll: async () => {
      const res = await fetch(`${githubHost()}/login/oauth/access_token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: CLIENT_ID,
          device_code: deviceCode,
        }).toString(),
        signal: requestSignal(signal),
      });
      const body = await readJson(res);
      if (typeof body?.access_token === "string" && body.access_token) {
        return { status: "complete", value: body.access_token };
      }
      const err = typeof body?.error === "string" ? body.error : "";
      if (err === "authorization_pending") return { status: "pending" };
      if (err === "slow_down") return { status: "slow_down" };
      return {
        status: "failed",
        message: `GitHub Copilot login failed${err ? `: ${err}` : ` (status ${res.status})`}`,
      };
    },
  });

  return exchangeCopilotToken(githubToken, signal);
}

async function refresh(
  credential: OAuthCredential,
  signal: AbortSignal = new AbortController().signal,
): Promise<OAuthCredential> {
  if (!credential.refresh) {
    throw new Error("GitHub Copilot credential missing GitHub refresh token");
  }
  return exchangeCopilotToken(credential.refresh, signal);
}

export const githubCopilotOAuth: OAuthMethod = {
  name: "GitHub Copilot (subscription)",
  isSubscription: true,
  loginLabel: "Sign in with GitHub Copilot",
  login,
  refresh,
  apiKey: (credential) => credential.access,
  baseUrl: (credential) =>
    typeof credential.apiBase === "string"
      ? copilotApiBase({ api: credential.apiBase })
      : undefined,
};
