import type { ResolvedProfile } from "../config/config.js";
import { CliError } from "../util/errors.js";
import { tokenClaims } from "./jwt.js";
import type { StoredCredentials } from "./store.js";

/** An error answered by the token endpoint (`{error, error_description}`). */
export class OAuthError extends CliError {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, description?: string) {
    super(`Authorization server rejected the request: ${code}${description ? ` (${description})` : ""}`);
    this.name = "OAuthError";
    this.status = status;
    this.code = code;
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

/** POSTs a form to `{auth}/oauth2/token` and returns stored credentials. */
export async function requestToken(
  profile: Pick<ResolvedProfile, "authBaseUrl" | "clientId">,
  form: Record<string, string>,
  previousRefreshToken: string | null = null,
): Promise<StoredCredentials> {
  let response: Response;
  try {
    response = await fetch(`${profile.authBaseUrl}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...form, client_id: profile.clientId }).toString(),
    });
  } catch (error) {
    throw new CliError(`Cannot reach the authorization server at ${profile.authBaseUrl}: ${(error as Error).message}`, undefined, {
      cause: error,
    });
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const b = (body ?? {}) as Record<string, unknown>;
    throw new OAuthError(
      response.status,
      typeof b.error === "string" ? b.error : `http_${response.status}`,
      typeof b.error_description === "string" ? b.error_description : undefined,
    );
  }
  const token = body as TokenResponse | null;
  if (!token || typeof token.access_token !== "string") {
    throw new CliError("The authorization server returned no access token.");
  }
  return toCredentials(profile, token, previousRefreshToken);
}

function toCredentials(
  profile: Pick<ResolvedProfile, "authBaseUrl" | "clientId">,
  token: TokenResponse,
  previousRefreshToken: string | null,
): StoredCredentials {
  let expiresAtMs: number;
  if (typeof token.expires_in === "number" && token.expires_in > 0) {
    expiresAtMs = Date.now() + token.expires_in * 1000;
  } else {
    const exp = tokenClaims(token.access_token).exp;
    expiresAtMs = exp ? exp * 1000 : Date.now() + 5 * 60 * 1000;
  }
  return {
    accessToken: token.access_token,
    refreshToken: typeof token.refresh_token === "string" ? token.refresh_token : previousRefreshToken,
    expiresAt: new Date(expiresAtMs).toISOString(),
    authBaseUrl: profile.authBaseUrl,
    clientId: profile.clientId,
  };
}
