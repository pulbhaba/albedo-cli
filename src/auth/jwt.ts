/** Claims the CLI reads from an access token. */
export interface TokenClaims {
  sub: string | undefined;
  name: string | undefined;
  roles: string[];
  /** Expiry in seconds since the epoch. */
  exp: number | undefined;
}

/** Decodes a JWT payload without verifying it. Returns null for a non-JWT value. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload: unknown = JSON.parse(json);
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toRoles(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((r): r is string => typeof r === "string");
  if (typeof value === "string") return value.split(/[\s,]+/).filter(Boolean);
  return [];
}

/** Reads `sub`, `name`, `roles` and `exp` from an access token. */
export function tokenClaims(token: string): TokenClaims {
  const payload = decodeJwtPayload(token) ?? {};
  return {
    sub: typeof payload.sub === "string" ? payload.sub : undefined,
    name: typeof payload.name === "string" ? payload.name : undefined,
    roles: toRoles(payload.roles),
    exp: typeof payload.exp === "number" ? payload.exp : undefined,
  };
}

export const EDITOR_ROLE = "ROLE_EDITOR";

export function hasEditorRole(claims: Pick<TokenClaims, "roles">): boolean {
  return claims.roles.includes(EDITOR_ROLE);
}
