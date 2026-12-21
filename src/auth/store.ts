import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CliError } from "../util/errors.js";
import { xdgStateHome } from "../util/paths.js";

/** Tokens stored for one profile. */
export interface StoredCredentials {
  accessToken: string;
  refreshToken: string | null;
  /** ISO-8601 time the access token expires. */
  expiresAt: string;
  authBaseUrl: string;
  clientId: string;
}

type CredentialsFile = Record<string, StoredCredentials>;

/** `$XDG_STATE_HOME/albedo/credentials.json` (default `~/.local/state/albedo/credentials.json`). */
export function credentialsPath(): string {
  return join(xdgStateHome(), "albedo", "credentials.json");
}

function isCredentials(value: unknown): value is StoredCredentials {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.accessToken === "string" &&
    (typeof v.refreshToken === "string" || v.refreshToken === null) &&
    typeof v.expiresAt === "string" &&
    typeof v.authBaseUrl === "string" &&
    typeof v.clientId === "string"
  );
}

async function readAll(path = credentialsPath()): Promise<CredentialsFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new CliError(`Cannot read credentials ${path}: ${(error as Error).message}`, undefined, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A corrupt file is treated as empty; the next login rewrites it.
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const result: CredentialsFile = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (isCredentials(value)) result[name] = value;
  }
  return result;
}

async function writeAll(data: CredentialsFile, path = credentialsPath()): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmp = join(dir, `.credentials.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/** Credentials of one profile, or null when none are stored. */
export async function loadCredentials(profile: string): Promise<StoredCredentials | null> {
  const all = await readAll();
  return all[profile] ?? null;
}

/** Stores credentials for one profile, keeping the others. */
export async function saveCredentials(profile: string, credentials: StoredCredentials): Promise<void> {
  const all = await readAll();
  all[profile] = credentials;
  await writeAll(all);
}

/** Removes the credentials of one profile. Returns whether any were stored. */
export async function deleteCredentials(profile: string): Promise<boolean> {
  const all = await readAll();
  if (!(profile in all)) return false;
  delete all[profile];
  await writeAll(all);
  return true;
}
