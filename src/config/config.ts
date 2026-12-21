import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { ConfigError } from "../util/errors.js";
import { xdgConfigHome } from "../util/paths.js";

export const DEFAULT_CLIENT_ID = "albedo-cli";
export const DEFAULT_SCOPES = "read write";
export const DEFAULT_CALLBACK_PORT = 0;
export const DEFAULT_PROFILE_NAME = "default";

/** One `[profiles.<name>]` table as written in the file (snake_case keys). */
export interface ProfileConfig {
  authBaseUrl: string;
  apiBaseUrl: string;
  clientId: string;
  scopes: string;
  callbackPort: number;
}

/** The whole parsed configuration file. */
export interface AlbedoConfig {
  defaultProfile: string;
  profiles: Record<string, ProfileConfig>;
}

/** A selected profile with defaults applied, ready for the auth and API clients. */
export interface ResolvedProfile {
  name: string;
  authBaseUrl: string;
  apiBaseUrl: string;
  clientId: string;
  scopes: string;
  callbackPort: number;
  configPath: string;
}

export interface ConfigPathOptions {
  /** Value of `--config`. */
  config?: string | undefined;
}

export interface ResolveProfileOptions extends ConfigPathOptions {
  /** Value of `--profile`. */
  profile?: string | undefined;
}

/** `--config`, else `$ALBEDO_CONFIG`, else `$XDG_CONFIG_HOME/albedo/config.toml`. */
export function configPath(opts: ConfigPathOptions = {}): string {
  if (opts.config) return resolve(opts.config);
  const env = process.env.ALBEDO_CONFIG;
  if (env) return resolve(env);
  return join(xdgConfigHome(), "albedo", "config.toml");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates an absolute http(s) URL and trims trailing slashes. */
export function normalizeBaseUrl(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`${where} is required and must be a URL such as "https://auth.example.com".`);
  }
  const text = value.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConfigError(`${where} is not a valid URL: "${text}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`${where} must use http or https: "${text}".`);
  }
  if (url.search || url.hash) {
    throw new ConfigError(`${where} must not contain a query or fragment: "${text}".`);
  }
  return text.replace(/\/+$/, "");
}

function parseProfile(name: string, raw: unknown, file: string): ProfileConfig {
  const where = `[profiles.${name}] in ${file}`;
  if (!isRecord(raw)) throw new ConfigError(`${where} must be a table.`);
  const known = new Set(["auth_base_url", "api_base_url", "client_id", "scopes", "callback_port"]);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new ConfigError(`Unknown key "${key}" in ${where}.`);
  }
  const authBaseUrl = normalizeBaseUrl(raw.auth_base_url, `auth_base_url of ${where}`);
  const apiBaseUrl = normalizeBaseUrl(raw.api_base_url, `api_base_url of ${where}`);

  let clientId = DEFAULT_CLIENT_ID;
  if (raw.client_id !== undefined) {
    if (typeof raw.client_id !== "string" || raw.client_id.trim() === "") {
      throw new ConfigError(`client_id of ${where} must be a non-empty string.`);
    }
    clientId = raw.client_id.trim();
  }

  let scopes = DEFAULT_SCOPES;
  if (raw.scopes !== undefined) {
    if (Array.isArray(raw.scopes) && raw.scopes.every((s) => typeof s === "string")) {
      scopes = (raw.scopes as string[]).join(" ");
    } else if (typeof raw.scopes === "string") {
      scopes = raw.scopes;
    } else {
      throw new ConfigError(`scopes of ${where} must be a string such as "read write".`);
    }
    scopes = scopes.split(/[\s,]+/).filter(Boolean).join(" ");
    if (!scopes) throw new ConfigError(`scopes of ${where} must not be empty.`);
  }

  let callbackPort = DEFAULT_CALLBACK_PORT;
  if (raw.callback_port !== undefined) {
    const port = typeof raw.callback_port === "bigint" ? Number(raw.callback_port) : raw.callback_port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new ConfigError(`callback_port of ${where} must be an integer from 0 to 65535 (0 = random).`);
    }
    callbackPort = port;
  }

  return { authBaseUrl, apiBaseUrl, clientId, scopes, callbackPort };
}

/** Parses configuration text. `file` is only used in error messages. */
export function parseConfig(text: string, file = "config.toml"): AlbedoConfig {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(text) as Record<string, unknown>;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot parse ${file}: ${detail}`, { cause: error });
  }
  for (const key of Object.keys(doc)) {
    if (key !== "default_profile" && key !== "profiles") {
      throw new ConfigError(`Unknown top-level key "${key}" in ${file}.`);
    }
  }
  let defaultProfile = DEFAULT_PROFILE_NAME;
  if (doc.default_profile !== undefined) {
    if (typeof doc.default_profile !== "string" || doc.default_profile.trim() === "") {
      throw new ConfigError(`default_profile in ${file} must be a non-empty string.`);
    }
    defaultProfile = doc.default_profile.trim();
  }
  const profiles: Record<string, ProfileConfig> = {};
  if (doc.profiles !== undefined) {
    if (!isRecord(doc.profiles)) throw new ConfigError(`profiles in ${file} must be a table.`);
    for (const [name, raw] of Object.entries(doc.profiles)) {
      profiles[name] = parseProfile(name, raw, file);
    }
  }
  return { defaultProfile, profiles };
}

/** Reads and parses the configuration file. */
export async function loadConfig(opts: ConfigPathOptions = {}): Promise<{ path: string; config: AlbedoConfig }> {
  const path = configPath(opts);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError(
        `Config file not found: ${path}. Run \`albedo config init\` to create one, or pass --config <file>.`,
        { cause: error },
      );
    }
    throw new ConfigError(`Cannot read config file ${path}: ${(error as Error).message}`, { cause: error });
  }
  return { path, config: parseConfig(text, path) };
}

/** Picks a profile from parsed configuration: explicit name, else `$ALBEDO_PROFILE`, else `default_profile`. */
export function selectProfile(config: AlbedoConfig, path: string, name?: string): ResolvedProfile {
  const selected = name || process.env.ALBEDO_PROFILE || config.defaultProfile;
  const profile = config.profiles[selected];
  if (!profile) {
    const available = Object.keys(config.profiles);
    const list = available.length ? available.join(", ") : "none";
    throw new ConfigError(`Profile "${selected}" not found in ${path} (available: ${list}).`);
  }
  return { name: selected, ...profile, configPath: path };
}

/** Loads the configuration file and returns the selected profile. */
export async function resolveProfile(opts: ResolveProfileOptions = {}): Promise<ResolvedProfile> {
  const { path, config } = await loadConfig(opts);
  return selectProfile(config, path, opts.profile);
}

/** Commented template written by `albedo config init`. */
export function configTemplate(): string {
  return `# albedo-cli configuration
#
# Select a profile with --profile <name> or the ALBEDO_PROFILE environment
# variable; otherwise default_profile is used ("default" when absent).
default_profile = "local"

# Local development stack.
[profiles.local]
# Auth server origin (serves /oauth2/authorize, /oauth2/token, /user/me).
auth_base_url = "http://localhost:8080"
# Novels API root, without a trailing slash.
api_base_url = "http://localhost:8000"
# OAuth client registered for the command-line tool (optional).
client_id = "albedo-cli"
# Requested scopes, space separated (optional).
scopes = "read write"
# Loopback port for the login callback; 0 picks a free port (optional).
callback_port = 0

# Example production profile: replace the hosts with your deployment.
# [profiles.production]
# auth_base_url = "https://auth.example.com"
# api_base_url = "https://api.example.com"
`;
}
