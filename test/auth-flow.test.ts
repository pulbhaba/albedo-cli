import { existsSync } from "node:fs";
import { utimes, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  credentialsPath,
  getAccessToken,
  loadCredentials,
  login,
  logout,
  saveCredentials,
  whoami,
} from "../src/auth/index.js";
import type { ResolvedProfile } from "../src/config/index.js";
import { NotLoggedInError } from "../src/util/errors.js";
import { useTempHome } from "./helpers/env.js";
import { startFakeAuth, type FakeAuthOptions, type FakeAuthServer } from "./helpers/fake-auth.js";

useTempHome();

let auth: FakeAuthServer;
let profile: ResolvedProfile;

async function setup(options: FakeAuthOptions = {}) {
  auth = await startFakeAuth(options);
  profile = {
    name: "local",
    authBaseUrl: auth.url,
    apiBaseUrl: "http://127.0.0.1:1",
    clientId: "albedo-cli",
    scopes: "read write",
    callbackPort: 0,
    configPath: "/dev/null",
  };
}

/** Plays the browser: follows the authorization redirect to the loopback callback. */
async function browser(url: string): Promise<boolean> {
  void fetch(url).then((r) => r.text()).catch(() => undefined);
  return true;
}

afterEach(async () => {
  await auth?.close();
});

describe("login", () => {
  beforeEach(() => setup());

  it("completes the PKCE flow through the loopback callback and stores credentials", async () => {
    let shownUrl = "";
    const result = await login(profile, {
      openBrowser: browser,
      forceLogin: true,
      onUrl: (url) => {
        shownUrl = url;
      },
    });
    expect(result.claims).toMatchObject({ sub: "writer1", name: "Pen Name" });
    expect(result.missingEditorRole).toBe(false);
    const params = auth.lastAuthorizeParams!;
    expect(params.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("prompt")).toBe("login");
    expect(params.get("scope")).toBe("read write");
    expect(shownUrl).toContain("/oauth2/authorize?");
    const stored = await loadCredentials("local");
    expect(stored).toMatchObject({ authBaseUrl: auth.url, clientId: "albedo-cli" });
    expect(stored?.refreshToken).toBeTruthy();
    expect(await getAccessToken(profile)).toBe(stored?.accessToken);
  });

  it("shows a friendly page in the browser", async () => {
    let page = "";
    await login(profile, {
      openBrowser: async (url) => {
        void fetch(url)
          .then((r) => r.text())
          .then((t) => (page = t));
        return true;
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(page).toContain("You can close this tab");
  });

  it("answers 400 to callbacks with a missing or wrong state and keeps waiting for the matching one", async () => {
    const statuses: number[] = [];
    const result = await login(profile, {
      openBrowser: async (url) => {
        const redirect = new URL(new URL(url).searchParams.get("redirect_uri")!);
        const forged = (params: Record<string, string>) => {
          const u = new URL(redirect);
          for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
          return fetch(u).then((r) => statuses.push(r.status));
        };
        await forged({ code: "x", state: "forged" });
        await forged({ code: "x" });
        await forged({ error: "access_denied", state: "forged" });
        await forged({ error: "access_denied" });
        void fetch(url).catch(() => undefined);
        return true;
      },
    });
    expect(statuses).toEqual([400, 400, 400, 400]);
    expect(result.claims).toMatchObject({ sub: "writer1" });
    expect(await loadCredentials("local")).not.toBeNull();
  });

  it("times out when only callbacks with the wrong state arrive", async () => {
    await expect(
      login(profile, {
        timeoutMs: 300,
        openBrowser: async (url) => {
          const redirect = new URL(new URL(url).searchParams.get("redirect_uri")!);
          redirect.searchParams.set("code", "x");
          redirect.searchParams.set("state", "forged");
          void fetch(redirect).catch(() => undefined);
          return true;
        },
      }),
    ).rejects.toThrow(/timed out/);
    expect(await loadCredentials("local")).toBeNull();
  });

  it("times out without a callback", async () => {
    await expect(login(profile, { openBrowser: false, timeoutMs: 100 })).rejects.toThrow(/timed out/);
  });

  it("prints the URL without opening a browser", async () => {
    let opened: boolean | undefined;
    await expect(
      login(profile, {
        openBrowser: false,
        timeoutMs: 100,
        onUrl: (_url, browserOpened) => {
          opened = browserOpened;
        },
      }),
    ).rejects.toThrow();
    expect(opened).toBe(false);
  });
});

describe("login errors", () => {
  it("reports an error answered by the authorization server", async () => {
    await setup({ authorizeError: "access_denied" });
    await expect(login(profile, { openBrowser: browser })).rejects.toThrow(/access_denied/);
  });

  it("warns when the editor role is missing", async () => {
    await setup({ roles: ["ROLE_USER"] });
    const result = await login(profile, { openBrowser: browser });
    expect(result.missingEditorRole).toBe(true);
  });
});

describe("session", () => {
  beforeEach(() => setup());

  it("throws NotLoggedInError without credentials", async () => {
    await expect(getAccessToken(profile)).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it("refreshes a token close to expiry and stores the rotated refresh token", async () => {
    await login(profile, { openBrowser: browser });
    const first = (await loadCredentials("local"))!;
    await saveCredentials("local", { ...first, expiresAt: new Date(Date.now() + 30_000).toISOString() });

    const token = await getAccessToken(profile);
    const second = (await loadCredentials("local"))!;
    expect(token).not.toBe(first.accessToken);
    expect(second.accessToken).toBe(token);
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(auth.validRefreshTokens.has(first.refreshToken!)).toBe(false);

    // A token far from expiry is used as is.
    expect(await getAccessToken(profile)).toBe(token);
    expect(auth.tokenCount).toBe(2);
  });

  it("deduplicates concurrent refreshes", async () => {
    await login(profile, { openBrowser: browser });
    const first = (await loadCredentials("local"))!;
    await saveCredentials("local", { ...first, expiresAt: new Date(0).toISOString() });
    const [a, b] = await Promise.all([getAccessToken(profile), getAccessToken(profile)]);
    expect(a).toBe(b);
    expect(auth.tokenCount).toBe(2);
  });

  it("refreshes once when two processes need a new token at the same time", async () => {
    await login(profile, { openBrowser: browser });
    const first = (await loadCredentials("local"))!;
    await saveCredentials("local", { ...first, expiresAt: new Date(0).toISOString() });
    // Two module instances do not share the in-process deduplication, like two separate processes.
    vi.resetModules();
    const a = (await import("../src/auth/session.js")) as typeof import("../src/auth/session.js");
    vi.resetModules();
    const b = (await import("../src/auth/session.js")) as typeof import("../src/auth/session.js");
    expect(a.getAccessToken).not.toBe(b.getAccessToken);
    const [tokenA, tokenB] = await Promise.all([a.getAccessToken(profile), b.getAccessToken(profile)]);
    expect(tokenA).toBe(tokenB);
    const refreshes = auth.requests.filter(
      (r) => r.path === "/oauth2/token" && new URLSearchParams(r.body).get("grant_type") === "refresh_token",
    );
    expect(refreshes).toHaveLength(1);
    expect((await loadCredentials("local"))!.accessToken).toBe(tokenA);
    expect(existsSync(`${credentialsPath()}.lock`)).toBe(false);
  });

  it("takes over a stale credentials lock", async () => {
    await login(profile, { openBrowser: browser });
    const first = (await loadCredentials("local"))!;
    await saveCredentials("local", { ...first, expiresAt: new Date(0).toISOString() });
    const lock = `${credentialsPath()}.lock`;
    await writeFile(lock, "12345\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    expect(await getAccessToken(profile)).not.toBe(first.accessToken);
  });

  it("throws NotLoggedInError when the refresh token is rejected", async () => {
    await login(profile, { openBrowser: browser });
    const first = (await loadCredentials("local"))!;
    auth.validRefreshTokens.clear();
    await saveCredentials("local", { ...first, expiresAt: new Date(0).toISOString() });
    await expect(getAccessToken(profile)).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it("ignores credentials stored for another auth server", async () => {
    await login(profile, { openBrowser: browser });
    await expect(getAccessToken({ ...profile, authBaseUrl: "http://other" })).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it("reads whoami from the server", async () => {
    await login(profile, { openBrowser: browser });
    const me = await whoami(profile);
    expect(me).toMatchObject({
      source: "server",
      username: "writer1",
      displayName: "Pen Name",
      email: "writer@example.com",
      isEditor: true,
    });
  });

  it("falls back to token claims when user/me is unavailable", async () => {
    await login(profile, { openBrowser: browser });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/user/me")) throw new Error("down");
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const me = await whoami(profile);
      expect(me).toMatchObject({ source: "token", subject: "writer1", displayName: "Pen Name", isEditor: true });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("logs out through user/logout and deletes credentials", async () => {
    await login(profile, { openBrowser: browser });
    const stored = (await loadCredentials("local"))!;
    const result = await logout(profile);
    expect(result).toEqual({ wasLoggedIn: true, revoked: true });
    const call = auth.requests.find((r) => r.path === "/user/logout")!;
    expect(call.headers.authorization).toBe(`Bearer ${stored.accessToken}`);
    expect(JSON.parse(call.body)).toEqual({ refreshToken: stored.refreshToken });
    expect(auth.requests.some((r) => r.path === "/oauth2/revoke")).toBe(false);
    expect(await loadCredentials("local")).toBeNull();
    expect(await logout(profile)).toEqual({ wasLoggedIn: false, revoked: false });
  });
});

describe("logout fallback", () => {
  it("revokes the refresh token when user/logout fails", async () => {
    await setup({ logoutStatus: 500 });
    await login(profile, { openBrowser: browser });
    const stored = (await loadCredentials("local"))!;
    const result = await logout(profile);
    expect(result.revoked).toBe(true);
    const revoke = auth.requests.find((r) => r.path === "/oauth2/revoke")!;
    expect(Object.fromEntries(new URLSearchParams(revoke.body))).toEqual({
      token: stored.refreshToken,
      token_type_hint: "refresh_token",
      client_id: "albedo-cli",
    });
    expect(await loadCredentials("local")).toBeNull();
  });
});
