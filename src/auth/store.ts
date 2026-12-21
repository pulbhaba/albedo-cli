import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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

/** A lock older than this is assumed to belong to a crashed process and is removed. */
export const LOCK_STALE_MS = 30_000;
/** Give up waiting for the lock after this long. */
export const LOCK_TIMEOUT_MS = 10_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` while holding an exclusive cross-process lock on the credentials file
 * (`credentials.json.lock`, created with O_EXCL). Used around token refresh so two processes never spend the same
 * rotating refresh token.
 */
export async function withCredentialsLock<T>(fn: () => Promise<T>): Promise<T> {
  const path = `${credentialsPath()}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let delay = 10;
  for (;;) {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      const info = await stat(path);
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await rm(path, { force: true });
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (Date.now() >= deadline) {
      throw new CliError(`Timed out waiting for the credentials lock ${path}; delete it if no other albedo process is running.`);
    }
    await sleep(delay + Math.floor(Math.random() * delay));
    delay = Math.min(delay * 2, 200);
  }
  try {
    return await fn();
  } finally {
    await rm(path, { force: true });
  }
}
