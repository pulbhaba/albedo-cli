import { createHash, randomBytes } from "node:crypto";

export interface PkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

/** A `code_verifier`: base64url of 32 random bytes (43 characters). */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

/** The S256 `code_challenge` for a verifier. */
export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function generatePkce(): PkcePair {
  const verifier = generateCodeVerifier();
  return { verifier, challenge: codeChallengeS256(verifier), method: "S256" };
}

/** An opaque `state` value for the authorization request. */
export function generateState(): string {
  return randomBytes(16).toString("base64url");
}
