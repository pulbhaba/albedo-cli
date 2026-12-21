import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

const KEYS = ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "ALBEDO_CONFIG", "ALBEDO_PROFILE"] as const;

/** Points the XDG directories at a fresh temporary directory for each test. */
export function useTempHome(): { dir: () => string } {
  let dir = "";
  const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "albedo-cli-test-"));
    for (const key of KEYS) saved[key] = process.env[key];
    process.env.XDG_STATE_HOME = join(dir, "state");
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    delete process.env.ALBEDO_CONFIG;
    delete process.env.ALBEDO_PROFILE;
  });
  afterEach(async () => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { dir: () => dir };
}
