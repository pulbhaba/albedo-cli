import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

function xdgDir(variable: string, fallback: string[]): string {
  const value = process.env[variable];
  if (value && isAbsolute(value)) return value;
  return join(homedir(), ...fallback);
}

/** `$XDG_CONFIG_HOME`, else `~/.config`. */
export function xdgConfigHome(): string {
  return xdgDir("XDG_CONFIG_HOME", [".config"]);
}

/** `$XDG_STATE_HOME`, else `~/.local/state`. */
export function xdgStateHome(): string {
  return xdgDir("XDG_STATE_HOME", [".local", "state"]);
}
