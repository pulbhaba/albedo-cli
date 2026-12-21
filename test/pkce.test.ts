import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  authorizationUrl,
  codeChallengeS256,
  generatePkce,
  generateState,
  hasEditorRole,
  tokenClaims,
} from "../src/auth/index.js";
import { fakeJwt } from "./helpers/jwt.js";

describe("pkce", () => {
  it("creates a 43-character verifier and its S256 challenge", () => {
    const pair = generatePkce();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).toBe(createHash("sha256").update(pair.verifier).digest("base64url"));
    expect(pair.method).toBe("S256");
    expect(generatePkce().verifier).not.toBe(pair.verifier);
  });

  it("matches the RFC 7636 example", () => {
    expect(codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("creates distinct state values", () => {
    expect(generateState()).not.toBe(generateState());
  });

  it("builds the authorization URL", () => {
    const url = new URL(
      authorizationUrl(
        { authBaseUrl: "https://auth.example.com", clientId: "albedo-cli", scopes: "read write" },
        { redirectUri: "http://127.0.0.1:5000/callback", codeChallenge: "abc", state: "xyz", forceLogin: true },
      ),
    );
    expect(url.origin + url.pathname).toBe("https://auth.example.com/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: "albedo-cli",
      redirect_uri: "http://127.0.0.1:5000/callback",
      scope: "read write",
      code_challenge: "abc",
      code_challenge_method: "S256",
      state: "xyz",
      prompt: "login",
    });
  });
});

describe("jwt", () => {
  it("decodes claims without verification", () => {
    const claims = tokenClaims(fakeJwt({ sub: "u1", name: "N", roles: ["ROLE_USER", "ROLE_EDITOR"], exp: 123 }));
    expect(claims).toEqual({ sub: "u1", name: "N", roles: ["ROLE_USER", "ROLE_EDITOR"], exp: 123 });
    expect(hasEditorRole(claims)).toBe(true);
  });

  it("tolerates opaque tokens", () => {
    expect(tokenClaims("opaque")).toEqual({ sub: undefined, name: undefined, roles: [], exp: undefined });
  });
});
