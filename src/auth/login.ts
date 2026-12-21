import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ResolvedProfile } from "../config/config.js";
import { openBrowser as systemOpenBrowser } from "../util/browser.js";
import { CliError } from "../util/errors.js";
import { hasEditorRole, tokenClaims, type TokenClaims } from "./jwt.js";
import { requestToken } from "./oauth.js";
import { generatePkce, generateState } from "./pkce.js";
import { saveCredentials, type StoredCredentials } from "./store.js";

export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export interface LoginOptions {
  /** Open the URL in the browser (default true), or a custom opener resolving to whether it worked. */
  openBrowser?: boolean | ((url: string) => Promise<boolean>);
  /** Add `prompt=login` so the user can sign in as someone else. */
  forceLogin?: boolean;
  /** How long to wait for the browser callback (default 5 minutes). */
  timeoutMs?: number;
  /** Called with the authorization URL and whether the browser was opened. */
  onUrl?: (url: string, browserOpened: boolean) => void;
}

export interface LoginResult {
  profile: string;
  credentials: StoredCredentials;
  claims: TokenClaims;
  /** True when the token lacks ROLE_EDITOR, so writer operations will fail with 403. */
  missingEditorRole: boolean;
}

/** Builds the `/oauth2/authorize` URL. */
export function authorizationUrl(
  profile: Pick<ResolvedProfile, "authBaseUrl" | "clientId" | "scopes">,
  params: { redirectUri: string; codeChallenge: string; state: string; forceLogin?: boolean },
): string {
  const url = new URL(`${profile.authBaseUrl}/oauth2/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", profile.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", profile.scopes);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  if (params.forceLogin) url.searchParams.set("prompt", "login");
  return url.toString();
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}h1{font-size:1.4rem}</style>
</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>
`;
}

function respond(res: ServerResponse, status: number, title: string, message: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
  });
  res.end(page(title, message));
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      reject(
        new CliError(
          error.code === "EADDRINUSE"
            ? `Callback port ${port} is already in use; set callback_port = 0 or pick another port.`
            : `Cannot start the login callback listener: ${error.message}`,
          undefined,
          { cause: error },
        ),
      );
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/**
 * Signs in with Authorization Code + PKCE through a loopback redirect on
 * 127.0.0.1, stores the credentials under the profile name and returns them.
 */
export async function login(profile: ResolvedProfile, options: LoginOptions = {}): Promise<LoginResult> {
  const pkce = generatePkce();
  const state = generateState();
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;

  let settle!: { resolve: (c: StoredCredentials) => void; reject: (e: Error) => void };
  const done = new Promise<StoredCredentials>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // Avoid an unhandled rejection when the flow fails before it is awaited.
  done.catch(() => undefined);
  let finished = false;
  let redirectUri = "";

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/callback") {
      respond(res, 404, "Not found", "This address only receives the Albedo sign-in callback.");
      return;
    }
    if (finished) {
      respond(res, 409, "Already handled", "This sign-in has already finished. You can close this tab.");
      return;
    }
    const q = url.searchParams;
    if (q.get("state") !== state) {
      finished = true;
      respond(res, 400, "Sign-in failed", "The sign-in response did not match this request. Run `albedo login` again.");
      settle.reject(new CliError("Login failed: state mismatch in the authorization response."));
      return;
    }
    const error = q.get("error");
    if (error) {
      finished = true;
      const description = q.get("error_description");
      respond(res, 400, "Sign-in failed", `The authorization server answered: ${error}${description ? ` (${description})` : ""}.`);
      settle.reject(new CliError(`Login failed: ${error}${description ? ` (${description})` : ""}`));
      return;
    }
    const code = q.get("code");
    if (!code) {
      finished = true;
      respond(res, 400, "Sign-in failed", "The authorization response carried no code.");
      settle.reject(new CliError("Login failed: the authorization response carried no code."));
      return;
    }
    finished = true;
    try {
      const credentials = await requestToken(profile, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.verifier,
      });
      respond(res, 200, "Signed in to Albedo", "You are signed in. You can close this tab and return to the terminal.");
      settle.resolve(credentials);
    } catch (e) {
      respond(res, 502, "Sign-in failed", "The code could not be exchanged for a token. See the terminal for details.");
      settle.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) respond(res, 500, "Sign-in failed", "Unexpected error.");
      settle.reject(e instanceof Error ? e : new Error(String(e)));
    });
  });

  let timer: NodeJS.Timeout | undefined;
  try {
    const port = await listen(server, profile.callbackPort);
    redirectUri = `http://127.0.0.1:${port}/callback`;
    const url = authorizationUrl(profile, {
      redirectUri,
      codeChallenge: pkce.challenge,
      state,
      forceLogin: options.forceLogin ?? false,
    });

    timer = setTimeout(() => {
      finished = true;
      settle.reject(new CliError(`Login timed out after ${Math.round(timeoutMs / 1000)} s without a browser callback.`));
    }, timeoutMs);

    let opened = false;
    const opener = options.openBrowser ?? true;
    if (opener === true) opened = await systemOpenBrowser(url);
    else if (typeof opener === "function") opened = await opener(url);
    options.onUrl?.(url, opened);

    const credentials = await done;
    await saveCredentials(profile.name, credentials);
    const claims = tokenClaims(credentials.accessToken);
    return { profile: profile.name, credentials, claims, missingEditorRole: !hasEditorRole(claims) };
  } finally {
    if (timer) clearTimeout(timer);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    // Drop connections a browser keeps open without a request.
    const force = setTimeout(() => server.closeAllConnections(), 1000);
    force.unref();
    await closed;
    clearTimeout(force);
  }
}
