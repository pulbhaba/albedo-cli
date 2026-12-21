import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  credentialsPath,
  deleteCredentials,
  loadCredentials,
  saveCredentials,
  type StoredCredentials,
} from "../src/auth/index.js";
import { useTempHome } from "./helpers/env.js";

const home = useTempHome();

const creds = (n: number): StoredCredentials => ({
  accessToken: `at-${n}`,
  refreshToken: `rt-${n}`,
  expiresAt: "2030-01-01T00:00:00.000Z",
  authBaseUrl: "http://localhost:8080",
  clientId: "albedo-cli",
});

describe("credential store", () => {
  it("writes under XDG_STATE_HOME with private permissions", async () => {
    await saveCredentials("local", creds(1));
    const path = credentialsPath();
    expect(path).toBe(join(home.dir(), "state", "albedo", "credentials.json"));
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    }
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ local: creds(1) });
  });

  it("keys credentials by profile and deletes one profile", async () => {
    await saveCredentials("local", creds(1));
    await saveCredentials("prod", creds(2));
    expect(await loadCredentials("prod")).toEqual(creds(2));
    expect(await deleteCredentials("local")).toBe(true);
    expect(await deleteCredentials("local")).toBe(false);
    expect(await loadCredentials("local")).toBeNull();
    expect(await loadCredentials("prod")).toEqual(creds(2));
  });

  it("returns null when nothing is stored", async () => {
    expect(await loadCredentials("none")).toBeNull();
  });
});
