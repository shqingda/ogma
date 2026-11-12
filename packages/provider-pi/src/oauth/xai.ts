// xAI subscription login (SuperGrok or X Premium): the OAuth device-code
// flow and token refresh. Requests match pi-ai 1.5.2 field for field: the same
// registered client, scopes and referrer, so a credential saved by either
// works with the other.
import type { OAuthMethod } from "../auth.ts";
import type { AuthInteraction, OAuthCredential } from "../types.ts";
import { pollDeviceCodeFlow } from "./device-code.ts";

const CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const SCOPE = "openid profile email offline_access grok-cli:access api:access";
const DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
const TOKEN_URL = "https://auth.x.ai/oauth2/token";
// Treat the token as expiring early so it never dies mid-request.
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_LIFETIME_SECONDS = 3600;

type Body = Record<string, unknown>;

function requiredString(body: Body, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  return value;
}

function positiveNumber(body: Body, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw new Error(`Invalid xAI OAuth response field: ${field}`);
  return value;
}

// The verification URI is opened in a browser: only https may be opened.
function verificationUri(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Untrusted verification URI in xAI OAuth response");
  }
  if (url.protocol !== "https:")
    throw new Error("Untrusted verification URI in xAI OAuth response");
  return url.href;
}

async function postForm(
  url: string,
  fields: Record<string, string>,
  signal: AbortSignal,
): Promise<{ ok: boolean; status: number; body: Body }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw new Error("Login cancelled");
    throw error;
  }
  let body: Body;
  try {
    const parsed: unknown = await response.json();
    body =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Body)
        : {};
  } catch {
    if (signal.aborted) throw new Error("Login cancelled");
    throw new Error(
      `xAI OAuth returned invalid JSON (HTTP ${response.status})`,
    );
  }
  return { ok: response.ok, status: response.status, body };
}

function requestFailure(
  action: string,
  response: { status: number; body: Body },
): Error {
  const error =
    typeof response.body.error === "string" ? response.body.error : undefined;
  const description =
    typeof response.body.error_description === "string"
      ? response.body.error_description
      : undefined;
  const detail = [error, description].filter(Boolean).join(": ");
  return new Error(
    `xAI OAuth ${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
  );
}

function credentialFrom(body: Body, previousRefresh?: string): OAuthCredential {
  const access = requiredString(body, "access_token");
  // A refresh may leave the refresh token unchanged and omit it.
  const refresh =
    body.refresh_token === undefined && previousRefresh
      ? previousRefresh
      : requiredString(body, "refresh_token");
  const lifetime =
    body.expires_in === undefined
      ? DEFAULT_TOKEN_LIFETIME_SECONDS
      : positiveNumber(body, "expires_in");
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + lifetime * 1000 - REFRESH_SKEW_MS,
  };
}

async function login(
  interaction: AuthInteraction & { signal: AbortSignal },
): Promise<OAuthCredential> {
  const { signal } = interaction;
  const response = await postForm(
    DEVICE_CODE_URL,
    { client_id: CLIENT_ID, scope: SCOPE, referrer: "pi" },
    signal,
  );
  if (!response.ok) throw requestFailure("device authorization", response);
  const body = response.body;
  // RFC 8628 allows interval 0; fall back to the poller's default then.
  const interval =
    typeof body.interval === "number" &&
    Number.isFinite(body.interval) &&
    body.interval > 0
      ? body.interval
      : undefined;
  const complete =
    typeof body.verification_uri_complete === "string" &&
    body.verification_uri_complete.length > 0
      ? verificationUri(body.verification_uri_complete)
      : undefined;
  const deviceCode = requiredString(body, "device_code");
  const userCode = requiredString(body, "user_code");
  const uri = verificationUri(requiredString(body, "verification_uri"));
  const expiresIn = positiveNumber(body, "expires_in");
  interaction.notify({
    type: "device_code",
    userCode,
    verificationUri: complete ?? uri,
    intervalSeconds: interval,
    expiresInSeconds: expiresIn,
  });
  return pollDeviceCodeFlow<OAuthCredential>({
    intervalSeconds: interval,
    expiresInSeconds: expiresIn,
    waitBeforeFirstPoll: true,
    signal,
    poll: async () => {
      const result = await postForm(
        TOKEN_URL,
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: CLIENT_ID,
          device_code: deviceCode,
        },
        signal,
      );
      if (result.ok)
        return { status: "complete", value: credentialFrom(result.body) };
      const error = result.body.error;
      if (error === "authorization_pending") return { status: "pending" };
      if (error === "slow_down")
        return {
          status: "slow_down",
          intervalSeconds:
            typeof result.body.interval === "number"
              ? result.body.interval
              : undefined,
        };
      if (error === "access_denied" || error === "authorization_denied")
        return {
          status: "failed",
          message: "xAI device authorization was denied",
        };
      if (error === "expired_token")
        return { status: "failed", message: "xAI device code expired" };
      return {
        status: "failed",
        message: requestFailure("device token polling", result).message,
      };
    },
  });
}

async function refresh(
  credential: OAuthCredential,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const response = await postForm(
    TOKEN_URL,
    {
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: credential.refresh,
    },
    signal,
  );
  if (!response.ok) throw requestFailure("token refresh", response);
  return credentialFrom(response.body, credential.refresh);
}

export const xaiOAuth: OAuthMethod = {
  name: "xAI (Grok/X subscription)",
  isSubscription: true,
  loginLabel: "Sign in with SuperGrok or X Premium",
  login,
  refresh,
  apiKey: (credential) => credential.access,
};
