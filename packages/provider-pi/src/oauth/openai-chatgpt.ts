// Sign in with ChatGPT for the OpenAI Responses API: a public-client OAuth
// flow (PKCE, a loopback callback on 127.0.0.1:1455, no client secret) whose
// user access token is sent straight to api.openai.com. Requests match pi-ai
// 1.5.2 field for field, except that the agent name shown to the user is Ogma.
//
// Every login registers a new client: OpenAI returns its issued client id in
// the callback, and refreshes must send that id, so it is stored with the
// credential.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { LoginOptions, OAuthMethod } from "../auth.ts";
import type { AuthInteraction, OAuthCredential } from "../types.ts";

const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME = "Ogma";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`;
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
// Treat the token as expiring early so a request never starts with one about to expire.
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

type Body = Record<string, unknown>;
type Authorization = { code: string; clientId: string };

const randomValue = () => randomBytes(32).toString("base64url");

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomValue();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function fromCallback(url: URL, expectedState: string): Authorization {
  const code = url.searchParams.get("code");
  if (!code) throw new Error("Missing authorization code");
  const state = url.searchParams.get("state");
  if (!state) throw new Error("Missing OAuth state");
  if (state !== expectedState) throw new Error("OAuth state mismatch");
  const clientId = url.searchParams.get("client_id")?.trim();
  if (!clientId)
    throw new Error(
      "OpenAI OAuth registration callback did not contain an issued client ID",
    );
  return { code, clientId };
}

function fromPastedUrl(input: string, expectedState: string): Authorization {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Paste the full callback URL from the browser");
  }
  const expected = new URL(REDIRECT_URI);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname)
    throw new Error(`The pasted callback URL must start with ${REDIRECT_URI}`);
  const error = url.searchParams.get("error");
  if (error) throw new Error(`ChatGPT authorization failed: ${error}`);
  return fromCallback(url, expectedState);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The page the browser shows after the redirect. */
export function callbackPage(heading: string, detail?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ogma</title>
<style>
:root { color-scheme: light dark; --ink: #12131a; --paper: #f4f5f7; --accent: #2b5fa6; }
@media (prefers-color-scheme: dark) { :root { --ink: #f4f5f7; --paper: #12131a; --accent: #7aa8ea; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--paper); color: var(--ink);
  font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 32rem; padding: 2rem; border-left: 3px solid var(--accent); }
h1 { margin: 0 0 .5rem; font-size: 1.25rem; font-weight: 600; }
p { margin: 0; opacity: .75; }
</style>
</head>
<body><main><h1>${escapeHtml(heading)}</h1>${detail ? `<p>${escapeHtml(detail)}</p>` : ""}</main></body>
</html>`;
}

function sendHtml(response: ServerResponse, status: number, body: string) {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  response.end(body);
}

/** Listens for the browser's redirect; `result` settles with the first valid callback or an error redirect. */
function startCallbackServer(
  expectedState: string,
  host: string,
): Promise<{ server: Server; result: Promise<Authorization> }> {
  return new Promise((resolve, reject) => {
    let resolveResult!: (value: Authorization) => void;
    let rejectResult!: (error: Error) => void;
    const result = new Promise<Authorization>((res, rej) => {
      resolveResult = res;
      rejectResult = rej;
    });
    // Rejections are observed by the login's race; avoid an unhandled one if it already ended.
    result.catch(() => {});
    const server = createServer((request, response) => {
      try {
        const url = new URL(request.url || "", REDIRECT_URI);
        if (url.pathname !== CALLBACK_PATH) {
          sendHtml(response, 404, callbackPage("Callback route not found."));
          return;
        }
        const error = url.searchParams.get("error");
        if (error) {
          sendHtml(
            response,
            400,
            callbackPage("ChatGPT was not connected.", `Error: ${error}`),
          );
          rejectResult(new Error(`ChatGPT authorization failed: ${error}`));
          return;
        }
        let authorization: Authorization;
        try {
          authorization = fromCallback(url, expectedState);
        } catch (error) {
          sendHtml(
            response,
            400,
            callbackPage(
              error instanceof Error ? error.message : "Invalid callback",
            ),
          );
          return;
        }
        sendHtml(
          response,
          200,
          callbackPage(
            "ChatGPT is connected to Ogma.",
            "You can close this window and return to the terminal.",
          ),
        );
        resolveResult(authorization);
      } catch {
        sendHtml(
          response,
          500,
          callbackPage("Internal error while processing the callback."),
        );
      }
    });
    server.once("error", reject);
    server.listen(CALLBACK_PORT, host, () => {
      server.removeListener("error", reject);
      server.on("error", rejectResult);
      resolve({ server, result });
    });
  });
}

async function requestToken(
  body: URLSearchParams,
  signal: AbortSignal,
): Promise<Body> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
    signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `OpenAI OAuth token request failed (${response.status}): ${text || response.statusText}`,
    );
  }
  const data: unknown = await response.json();
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new Error("OpenAI OAuth token response must be an object");
  return data as Body;
}

function tokenString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new Error(`OpenAI OAuth token response has invalid ${field}`);
  return value;
}

function credentialFrom(token: Body, clientId: string): OAuthCredential {
  const access = tokenString(token.access_token, "access_token");
  const refresh = tokenString(token.refresh_token, "refresh_token");
  const scope = tokenString(token.scope, "scope");
  const expiresIn = token.expires_in;
  if (
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  )
    throw new Error("OpenAI OAuth token response has invalid expires_in");
  const scopes = scope.trim().split(/\s+/).filter(Boolean);
  if (!scopes.includes(DIRECT_TOKEN_SCOPE))
    throw new Error(`OpenAI OAuth grant did not include ${DIRECT_TOKEN_SCOPE}`);
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - EXPIRY_MARGIN_MS,
    clientId,
    scopes,
  };
}

async function exchangeCode(
  authorization: Authorization,
  verifier: string,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const token = await requestToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: authorization.clientId,
      code: authorization.code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      resource: RESOURCE,
    }),
    signal,
  );
  // The ID token is not used, but its presence is part of the response contract.
  if (typeof token.id_token !== "string" || token.id_token.trim().length === 0)
    throw new Error("OpenAI OAuth token response did not contain an ID token");
  return credentialFrom(token, authorization.clientId);
}

async function refresh(
  credential: OAuthCredential,
  signal: AbortSignal,
): Promise<OAuthCredential> {
  const clientId = credential.clientId;
  if (typeof clientId !== "string" || clientId.trim().length === 0)
    throw new Error(
      "Stored OpenAI OAuth credential does not contain an issued client ID; reconnect ChatGPT",
    );
  const token = await requestToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: credential.refresh,
      resource: RESOURCE,
    }),
    signal,
  );
  return credentialFrom(token, clientId);
}

/** OpenAI identifies each installation ("agent host") by a stable `urn:uuid:` URI. */
function agentHostId(deviceId: string | undefined): string {
  if (!deviceId || !UUID_PATTERN.test(deviceId))
    throw new Error(
      "Sign in with ChatGPT requires a device ID (UUID) for this installation",
    );
  return `urn:uuid:${deviceId.toLowerCase()}`;
}

async function login(
  interaction: AuthInteraction & { signal: AbortSignal },
  options?: LoginOptions,
): Promise<OAuthCredential> {
  const hostId = agentHostId(options?.deviceId);
  const { verifier, challenge } = pkce();
  const state = randomValue();
  const nonce = randomValue();
  const host = process.env.OGMA_OAUTH_CALLBACK_HOST?.trim() || "127.0.0.1";
  // Without this server the redirect would reach whatever else holds the port
  // (another login or the Codex CLI) and fail there as a state mismatch.
  const callback = await startCallbackServer(state, host).catch((error) => {
    if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw error;
    throw new Error(
      `Port ${CALLBACK_PORT} is in use, probably by an unfinished login in another Ogma session or by the Codex CLI. Cancel that login and try again.`,
    );
  });
  const authorizationUrl = new URL(AUTHORIZE_URL);
  authorizationUrl.search = new URLSearchParams({
    client_id: DYNAMIC_CLIENT_ID,
    agent_name_hint: AGENT_NAME,
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
  }).toString();
  interaction.notify({
    type: "auth_url",
    url: authorizationUrl.toString(),
    instructions:
      "Complete sign-in in your browser. If the callback does not complete, paste the final redirect URL here.",
  });
  const manualAbort = new AbortController();
  const pasted = interaction
    .prompt({
      type: "manual_code",
      message:
        "Complete login in your browser, or paste the final redirect URL here:",
      placeholder: REDIRECT_URI,
      signal: AbortSignal.any([manualAbort.signal, interaction.signal]),
    })
    .then((input) => fromPastedUrl(input, state));
  pasted.catch(() => {});
  try {
    const authorization = await Promise.race([callback.result, pasted]);
    interaction.notify({
      type: "progress",
      message: "Exchanging authorization code for tokens...",
    });
    return await exchangeCode(authorization, verifier, interaction.signal);
  } catch (error) {
    if (interaction.signal.aborted) throw new Error("Login cancelled");
    throw error;
  } finally {
    manualAbort.abort();
    callback.server.close();
    // close() keeps idle keep-alive connections the browser opened ahead of
    // time; a later login's callback could arrive on one and be rejected here.
    callback.server.closeAllConnections();
  }
}

export const openaiChatGPTOAuth: OAuthMethod = {
  name: "OpenAI (ChatGPT subscription)",
  isSubscription: true,
  loginLabel: "Sign in with ChatGPT",
  login,
  refresh,
  apiKey: (credential) => credential.access,
};
