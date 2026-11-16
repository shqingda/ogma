// Kimi Code subscription login for Kimi For Coding: the RFC 8628 device flow
// against auth.kimi.com, as pi-ai 1.5.2 does it. The client ID is the one
// Kimi's own clients use; Kimi documents account sign-in for its official
// clients only, so the account is at the user's own risk (the user chose to
// offer it, 2026-11-16). The access token is sent as a bearer token to
// api.kimi.com/coding.
import type { OAuthMethod } from "../auth.ts";
import type { AuthInteraction, OAuthCredential } from "../types.ts";
import { abortableSleep, pollDeviceCodeFlow } from "./device-code.ts";

const CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const DEFAULT_OAUTH_HOST = "https://auth.kimi.com";
const DEVICE_CODE_TIMEOUT_SECONDS = 15 * 60;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const REFRESH_MAX_RETRIES = 3;

type Body = Record<string, unknown>;

/** OGMA_KIMI_OAUTH_HOST points the flow at another host, as pi-ai's override does. */
function oauthHost(env = process.env) {
  const override =
    env.OGMA_KIMI_OAUTH_HOST?.trim() || env.KIMI_CODE_OAUTH_HOST?.trim();
  return (override || DEFAULT_OAUTH_HOST).replace(/\/+$/, "");
}

const requestSignal = (signal: AbortSignal) =>
  AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), signal]);

function postForm(
  path: string,
  fields: Record<string, string>,
  signal: AbortSignal,
) {
  return fetch(`${oauthHost()}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(fields).toString(),
    signal: requestSignal(signal),
  });
}

async function readJson(response: Response): Promise<Body | null> {
  try {
    const json: unknown = await response.json();
    return json && typeof json === "object" ? (json as Body) : null;
  } catch {
    return null;
  }
}

/** Only an http(s) URL may be shown and opened. */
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

const positive = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;

function tokenFrom(json: Body | null, operation: string): OAuthCredential {
  const access = json?.access_token;
  const refresh = json?.refresh_token;
  const expiresIn = json?.expires_in;
  if (
    typeof access !== "string" ||
    !access ||
    typeof refresh !== "string" ||
    !refresh ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  )
    throw new Error(
      `Kimi Code token ${operation} response missing fields: ${JSON.stringify(json)}`,
    );
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000,
  };
}

async function login(
  interaction: AuthInteraction & { signal: AbortSignal },
): Promise<OAuthCredential> {
  const { signal } = interaction;
  const response = await postForm(
    "/api/oauth/device_authorization",
    { client_id: CLIENT_ID },
    signal,
  );
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `Kimi Code device authorization failed with status ${response.status}${text ? `: ${text}` : ""}`,
    );
  }
  const json = await readJson(response);
  const deviceCode = json?.device_code;
  const userCode = json?.user_code;
  const uri = trustedUrl(json?.verification_uri);
  const complete = trustedUrl(json?.verification_uri_complete);
  if (
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    !uri ||
    !complete
  )
    throw new Error(
      `Invalid Kimi Code device authorization response: ${JSON.stringify(json)}`,
    );
  const intervalSeconds = positive(
    json?.interval,
    DEFAULT_POLL_INTERVAL_SECONDS,
  );
  const expiresInSeconds = positive(
    json?.expires_in,
    DEVICE_CODE_TIMEOUT_SECONDS,
  );
  interaction.notify({
    type: "device_code",
    userCode,
    verificationUri: complete,
    intervalSeconds,
    expiresInSeconds,
  });
  return pollDeviceCodeFlow<OAuthCredential>({
    intervalSeconds,
    expiresInSeconds,
    waitBeforeFirstPoll: true,
    signal,
    poll: async () => {
      const result = await postForm(
        "/api/oauth/token",
        {
          client_id: CLIENT_ID,
          device_code: deviceCode,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        },
        signal,
      );
      if (result.status >= 500) {
        const text = await result.text().catch(() => "");
        return {
          status: "failed",
          message: `Kimi Code device token request failed with status ${result.status}${text ? `: ${text}` : ""}`,
        };
      }
      const body = await readJson(result);
      if (result.ok && typeof body?.access_token === "string") {
        try {
          return { status: "complete", value: tokenFrom(body, "poll") };
        } catch (error) {
          return { status: "failed", message: (error as Error).message };
        }
      }
      const error = body?.error;
      if (error === "authorization_pending") return { status: "pending" };
      if (error === "slow_down")
        return {
          status: "slow_down",
          intervalSeconds:
            typeof body?.interval === "number" && body.interval > 0
              ? body.interval
              : undefined,
        };
      if (error === "expired_token")
        return {
          status: "failed",
          message:
            "Kimi Code device authorization expired. Please restart login.",
        };
      if (error === "access_denied")
        return { status: "failed", message: "Kimi Code login was denied." };
      const description =
        typeof body?.error_description === "string"
          ? `: ${body.error_description}`
          : "";
      return {
        status: "failed",
        message: `Kimi Code device token request failed (status ${result.status})${typeof error === "string" ? `: ${error}${description}` : ""}`,
      };
    },
  });
}

async function refresh(
  credential: OAuthCredential,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= REFRESH_MAX_RETRIES; attempt++) {
    if (attempt > 0)
      await abortableSleep(
        1000 * 2 ** (attempt - 1),
        signal,
        "Kimi Code token refresh aborted",
      );
    let response: Response;
    try {
      response = await postForm(
        "/api/oauth/token",
        {
          client_id: CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: credential.refresh,
        },
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw new Error("Kimi Code token refresh aborted");
      lastError = error instanceof Error ? error : new Error(String(error));
      continue;
    }
    const json = await readJson(response);
    if (response.ok) return tokenFrom(json, "refresh");
    // The stored sign-in is dead: say so, so the user signs in again.
    if (
      response.status === 401 ||
      response.status === 403 ||
      json?.error === "invalid_grant"
    ) {
      const description =
        typeof json?.error_description === "string"
          ? `: ${json.error_description}`
          : "";
      throw new Error(
        `Kimi Code token refresh unauthorized (status ${response.status})${description}`,
      );
    }
    if (
      (response.status === 429 || response.status >= 500) &&
      attempt < REFRESH_MAX_RETRIES
    ) {
      lastError = new Error(
        `Kimi Code token refresh failed with status ${response.status}`,
      );
      continue;
    }
    throw new Error(
      `Kimi Code token refresh failed with status ${response.status}: ${JSON.stringify(json)}`,
    );
  }
  throw lastError ?? new Error("Kimi Code token refresh failed");
}

export const kimiOAuth: OAuthMethod = {
  name: "Kimi Code (subscription)",
  isSubscription: true,
  loginLabel: "Sign in with Kimi Code",
  login,
  refresh,
  apiKey: (credential) => credential.access,
};
