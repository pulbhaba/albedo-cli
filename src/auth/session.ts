import type { ResolvedProfile } from "../config/config.js";
import { NotLoggedInError } from "../util/errors.js";
import { EDITOR_ROLE, tokenClaims, type TokenClaims } from "./jwt.js";
import { OAuthError, requestToken } from "./oauth.js";
import { deleteCredentials, loadCredentials, saveCredentials, withCredentialsLock, type StoredCredentials } from "./store.js";

/** Refresh the access token when it expires within this many milliseconds. */
export const REFRESH_MARGIN_MS = 60 * 1000;

type SessionProfile = Pick<ResolvedProfile, "name" | "authBaseUrl" | "clientId">;

function notLoggedIn(profile: SessionProfile, reason?: string): NotLoggedInError {
  const flag = profile.name === "default" ? "" : ` --profile ${profile.name}`;
  return new NotLoggedInError(
    `${reason ? `${reason} ` : ""}Not logged in for profile "${profile.name}". Run \`albedo login${flag}\` first.`,
  );
}

/** Stored credentials that belong to this profile's auth server and client, or null. */
export async function storedCredentials(profile: SessionProfile): Promise<StoredCredentials | null> {
  const credentials = await loadCredentials(profile.name);
  if (!credentials) return null;
  if (credentials.authBaseUrl !== profile.authBaseUrl || credentials.clientId !== profile.clientId) return null;
  return credentials;
}

const inFlight = new Map<string, Promise<StoredCredentials>>();

async function doRefresh(profile: SessionProfile, current: StoredCredentials): Promise<StoredCredentials> {
  if (!current.refreshToken) throw notLoggedIn(profile, "The session has expired.");
  try {
    const next = await requestToken(
      profile,
      { grant_type: "refresh_token", refresh_token: current.refreshToken },
      current.refreshToken,
    );
    await saveCredentials(profile.name, next);
    return next;
  } catch (error) {
    if (error instanceof OAuthError && (error.status === 400 || error.status === 401)) {
      // Another process may have rotated the refresh token meanwhile.
      const latest = await storedCredentials(profile);
      if (latest && latest.refreshToken !== current.refreshToken && !expiresSoon(latest)) return latest;
      throw notLoggedIn(profile, "The session has expired or was revoked.");
    }
    throw error;
  }
}

export interface RefreshOptions {
  /**
   * Refresh even when the stored access token is not about to expire (default true). When false, a stored token
   * that is still fresh is returned as is.
   */
  force?: boolean;
  /**
   * The access token the caller found stale or rejected. When the stored token differs from it and is fresh,
   * another process has refreshed meanwhile and the stored token is returned without refreshing.
   */
  previousAccessToken?: string;
}

/**
 * Exchanges the stored refresh token for new tokens and stores them (refresh tokens rotate). Runs under a
 * cross-process lock and re-reads the stored credentials inside it, so concurrent processes refresh only once.
 */
export async function refresh(profile: SessionProfile, options: RefreshOptions = {}): Promise<StoredCredentials> {
  const key = `${profile.name}\u0000${profile.authBaseUrl}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const force = options.force ?? true;
  const run = withCredentialsLock(async () => {
    const current = await storedCredentials(profile);
    if (!current) throw notLoggedIn(profile);
    const refreshedElsewhere =
      options.previousAccessToken !== undefined && current.accessToken !== options.previousAccessToken;
    if (!expiresSoon(current) && (!force || refreshedElsewhere)) return current;
    return doRefresh(profile, current);
  });
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    inFlight.delete(key);
  }
}

function expiresSoon(credentials: StoredCredentials, marginMs = REFRESH_MARGIN_MS): boolean {
  const expiresAt = Date.parse(credentials.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt - Date.now() <= marginMs;
}

export interface GetAccessTokenOptions {
  /** Refresh even when the stored token looks valid (used after a 401). */
  forceRefresh?: boolean;
}

/**
 * A valid access token for the profile, refreshed automatically when it
 * expires within 60 s. Throws NotLoggedInError when there are no credentials
 * or the refresh is rejected.
 */
export async function getAccessToken(profile: SessionProfile, options: GetAccessTokenOptions = {}): Promise<string> {
  const credentials = await storedCredentials(profile);
  if (!credentials) throw notLoggedIn(profile);
  if (!options.forceRefresh && !expiresSoon(credentials)) return credentials.accessToken;
  const refreshed = await refresh(profile, {
    force: options.forceRefresh ?? false,
    previousAccessToken: credentials.accessToken,
  });
  return refreshed.accessToken;
}

/** A token provider bound to a profile, in the shape the API client expects. */
export function tokenProvider(profile: SessionProfile): (options?: GetAccessTokenOptions) => Promise<string> {
  return (options) => getAccessToken(profile, options);
}

export interface LogoutResult {
  /** Whether credentials were stored before logout. */
  wasLoggedIn: boolean;
  /** Whether the server confirmed the revocation (user/logout or oauth2/revoke). */
  revoked: boolean;
}

/**
 * Revokes the session with `POST {auth}/user/logout`, falling back to
 * `POST {auth}/oauth2/revoke` for the refresh token, and always deletes the
 * stored credentials.
 */
export async function logout(profile: SessionProfile): Promise<LogoutResult> {
  const credentials = await loadCredentials(profile.name);
  if (!credentials) return { wasLoggedIn: false, revoked: false };
  const authBaseUrl = credentials.authBaseUrl;
  let revoked = false;
  try {
    try {
      const response = await fetch(`${authBaseUrl}/user/logout`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credentials.accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ refreshToken: credentials.refreshToken }),
      });
      revoked = response.ok;
    } catch {
      revoked = false;
    }
    if (!revoked && credentials.refreshToken) {
      try {
        const response = await fetch(`${authBaseUrl}/oauth2/revoke`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            token: credentials.refreshToken,
            token_type_hint: "refresh_token",
            client_id: credentials.clientId,
          }).toString(),
        });
        revoked = response.ok;
      } catch {
        revoked = false;
      }
    }
  } finally {
    await deleteCredentials(profile.name);
  }
  return { wasLoggedIn: true, revoked };
}

export interface WhoAmI {
  profile: string;
  subject: string | undefined;
  username: string | undefined;
  displayName: string | undefined;
  email: string | undefined;
  roles: string[];
  isEditor: boolean;
  /** ISO-8601 expiry of the current access token. */
  tokenExpiresAt: string;
  /** `server` when read from GET /user/me, `token` when only the token claims were available. */
  source: "server" | "token";
  claims: TokenClaims;
}

/** The signed-in account, from `GET {auth}/user/me`, falling back to the access token claims. */
export async function whoami(profile: SessionProfile): Promise<WhoAmI> {
  let accessToken = await getAccessToken(profile);
  const fetchMe = async (token: string): Promise<Response | null> => {
    try {
      return await fetch(`${profile.authBaseUrl}/user/me`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      });
    } catch {
      return null;
    }
  };
  let response = await fetchMe(accessToken);
  if (response?.status === 401) {
    accessToken = await getAccessToken(profile, { forceRefresh: true });
    response = await fetchMe(accessToken);
    if (response?.status === 401) throw notLoggedIn(profile, "The session was rejected.");
  }
  const credentials = await storedCredentials(profile);
  const claims = tokenClaims(accessToken);
  const base: WhoAmI = {
    profile: profile.name,
    subject: claims.sub,
    username: claims.sub,
    displayName: claims.name,
    email: undefined,
    roles: claims.roles,
    isEditor: claims.roles.includes(EDITOR_ROLE),
    tokenExpiresAt: credentials?.expiresAt ?? "",
    source: "token",
    claims,
  };
  if (!response?.ok) return base;
  let me: Record<string, unknown>;
  try {
    me = (await response.json()) as Record<string, unknown>;
  } catch {
    return base;
  }
  const roles = Array.isArray(me.roles) ? me.roles.filter((r): r is string => typeof r === "string") : base.roles;
  return {
    ...base,
    username: typeof me.username === "string" ? me.username : base.username,
    displayName: typeof me.displayName === "string" ? me.displayName : base.displayName,
    email: typeof me.emailAddress === "string" ? me.emailAddress : undefined,
    roles,
    isEditor: roles.includes(EDITOR_ROLE),
    source: "server",
  };
}
