// Sign in with OpenRouter: its public OAuth PKCE flow, which trades the
// authorization code for a user-controlled API key that does not expire.
// The browser returns to a one-shot server on 127.0.0.1 at a random port and
// path (OpenRouter sends no `state`); the final redirect URL or the code can
// also be pasted when the browser runs on another machine. Same requests as
// pi-ai 1.5.2's openrouter OAuth.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { OAuthMethod } from "../auth.ts";
import type { AuthInteraction, OAuthCredential } from "../types.ts";
import { callbackPage } from "./openai-chatgpt.ts";

export const OPENROUTER_AUTHORIZE_URL = "https://openrouter.ai/auth";
export const OPENROUTER_KEYS_URL = "https://openrouter.ai/api/v1/auth/keys";
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const EXCHANGE_TIMEOUT_MS = 30_000;

type Body = Record<string, unknown>;

function errorDetail(body: Body): string | undefined {
  if (typeof body.error_description === "string") return body.error_description;
  if (typeof body.message === "string") return body.message;
  if (typeof body.error === "string") return body.error;
  const error = body.error as Body | undefined;
  if (error && typeof error === "object" && !Array.isArray(error))
    return typeof error.message === "string" ? error.message : undefined;
  return undefined;
}

/** The code in a pasted redirect URL, query string or bare code. */
export function pastedCode(input: string): string | undefined {
  const value = input.trim();
  if (!value) return undefined;
  try {
    return new URL(value).searchParams.get("code") ?? undefined;
  } catch {
    // not a URL
  }
  if (value.includes("code="))
    return new URLSearchParams(value).get("code") ?? undefined;
  return value;
}

async function exchange(
  code: string,
  verifier: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<OAuthCredential> {
  if (signal.aborted) throw new Error("Login cancelled");
  const timeout = AbortSignal.timeout(EXCHANGE_TIMEOUT_MS);
  let response: Response;
  let body: Body = {};
  try {
    response = await fetchImpl(OPENROUTER_KEYS_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        code,
        code_verifier: verifier,
        code_challenge_method: "S256",
      }),
      signal: AbortSignal.any([signal, timeout]),
    });
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        body = parsed;
    } catch {
      if (response.ok)
        throw new Error("OpenRouter OAuth returned invalid JSON");
    }
  } catch (error) {
    if (signal.aborted) throw new Error("Login cancelled");
    if (timeout.aborted)
      throw new Error("OpenRouter OAuth token exchange timed out");
    throw error;
  }
  if (!response.ok) {
    const detail = errorDetail(body);
    throw new Error(
      `OpenRouter OAuth key exchange failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
  if (typeof body.key !== "string" || body.key.length === 0)
    throw new Error('OpenRouter OAuth response carries no "key"');
  return {
    type: "oauth",
    access: body.key,
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
  };
}

function sendHtml(response: ServerResponse, status: number, body: string) {
  response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  response.end(body);
}

/** Signs in; `fetchImpl` is for tests. */
export async function loginOpenRouter(
  interaction: AuthInteraction & { signal: AbortSignal },
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthCredential> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const host = process.env.OGMA_OAUTH_CALLBACK_HOST?.trim() || "127.0.0.1";
  const path = `/oauth/callback/${randomUUID()}`;
  let settle!: {
    resolve: (credential: OAuthCredential) => void;
    reject: (error: Error) => void;
  };
  const fromBrowser = new Promise<OAuthCredential>((resolve, reject) => {
    settle = { resolve, reject };
  });
  fromBrowser.catch(() => {});
  let busy = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || "", "http://127.0.0.1");
    if (url.pathname !== path) {
      sendHtml(response, 404, callbackPage("Callback route not found."));
      return;
    }
    const code = url.searchParams.get("code");
    if (!code || busy) {
      sendHtml(response, 400, callbackPage("Missing authorization code."));
      return;
    }
    busy = true;
    try {
      const credential = await exchange(
        code,
        verifier,
        interaction.signal,
        fetchImpl,
      );
      sendHtml(
        response,
        200,
        callbackPage(
          "OpenRouter is connected to Ogma.",
          "You can close this window and return to the terminal.",
        ),
      );
      settle.resolve(credential);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendHtml(
        response,
        400,
        callbackPage("OpenRouter was not connected.", message),
      );
      settle.reject(error instanceof Error ? error : new Error(message));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const redirectUri = `http://${host.includes(":") ? `[${host}]` : host}:${port}${path}`;
  const manualAbort = new AbortController();
  const timeout = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
  try {
    const authorize = new URL(OPENROUTER_AUTHORIZE_URL);
    authorize.search = new URLSearchParams({
      callback_url: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    interaction.notify({
      type: "progress",
      message: `Listening for OpenRouter OAuth callback on ${redirectUri}`,
    });
    interaction.notify({
      type: "auth_url",
      url: authorize.toString(),
      instructions:
        "Complete sign-in in your browser. If the browser is on another machine, paste the final redirect URL here.",
    });
    const pasted = interaction
      .prompt({
        type: "manual_code",
        message:
          "Complete sign-in in your browser, or paste the authorization code / redirect URL here:",
        placeholder: redirectUri,
        signal: AbortSignal.any([manualAbort.signal, interaction.signal]),
      })
      .then(async (input) => {
        const code = pastedCode(input);
        if (!code) throw new Error("Missing authorization code");
        interaction.notify({
          type: "progress",
          message: "Exchanging authorization code for an API key...",
        });
        return exchange(code, verifier, interaction.signal, fetchImpl);
      });
    pasted.catch(() => {});
    const timedOut = new Promise<never>((_, reject) =>
      timeout.addEventListener("abort", () =>
        reject(new Error("OpenRouter sign-in timed out")),
      ),
    );
    timedOut.catch(() => {});
    return await Promise.race([fromBrowser, pasted, timedOut]);
  } catch (error) {
    if (interaction.signal.aborted) throw new Error("Login cancelled");
    throw error;
  } finally {
    manualAbort.abort();
    server.close();
    server.closeAllConnections();
  }
}

export const openRouterOAuth: OAuthMethod = {
  name: "OpenRouter OAuth",
  loginLabel: "Sign in with OpenRouter",
  isSubscription: false,
  login: (interaction) => loginOpenRouter(interaction),
  // The key OpenRouter issues does not expire.
  refresh: async (credential) => credential,
  apiKey: (credential) => credential.access,
};
