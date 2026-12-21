import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fakeJwt } from "./jwt.js";

export interface FakeAuthOptions {
  clientId?: string;
  roles?: string[];
  expiresIn?: number;
  /** Answer the authorization request with this OAuth error instead of a code. */
  authorizeError?: string;
  /** Fail /user/logout with this status. */
  logoutStatus?: number;
}

interface PendingCode {
  challenge: string;
  redirectUri: string;
  clientId: string;
}

export interface FakeAuthServer {
  url: string;
  options: FakeAuthOptions;
  validRefreshTokens: Set<string>;
  revokedRefreshTokens: string[];
  requests: { method: string; path: string; body: string; headers: IncomingMessage["headers"] }[];
  lastAuthorizeParams: URLSearchParams | null;
  tokenCount: number;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** A minimal authorization server: authorize (auto-approve), token with PKCE and refresh rotation, user/me, logout, revoke. */
export async function startFakeAuth(options: FakeAuthOptions = {}): Promise<FakeAuthServer> {
  const clientId = options.clientId ?? "albedo-cli";
  const codes = new Map<string, PendingCode>();
  const state: FakeAuthServer = {
    url: "",
    options,
    validRefreshTokens: new Set(),
    revokedRefreshTokens: [],
    requests: [],
    lastAuthorizeParams: null,
    tokenCount: 0,
    close: async () => undefined,
  };

  const issue = () => {
    state.tokenCount += 1;
    const expiresIn = options.expiresIn ?? 300;
    const access = fakeJwt({
      sub: "writer1",
      name: "Pen Name",
      roles: options.roles ?? ["ROLE_USER", "ROLE_EDITOR"],
      aud: clientId,
      exp: Math.floor(Date.now() / 1000) + expiresIn,
      n: state.tokenCount,
    });
    const refresh = `rt-${state.tokenCount}-${randomBytes(4).toString("hex")}`;
    state.validRefreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: expiresIn, scope: "read write" };
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = await readBody(req);
    state.requests.push({ method: req.method ?? "GET", path: url.pathname, body, headers: req.headers });
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };

    if (url.pathname === "/oauth2/authorize") {
      const q = url.searchParams;
      state.lastAuthorizeParams = q;
      const redirect = new URL(q.get("redirect_uri") ?? "");
      if (options.authorizeError) {
        redirect.searchParams.set("error", options.authorizeError);
        redirect.searchParams.set("error_description", "denied by test");
      } else {
        const code = randomBytes(8).toString("hex");
        codes.set(code, {
          challenge: q.get("code_challenge") ?? "",
          redirectUri: q.get("redirect_uri") ?? "",
          clientId: q.get("client_id") ?? "",
        });
        redirect.searchParams.set("code", code);
      }
      redirect.searchParams.set("state", q.get("state") ?? "");
      res.writeHead(302, { location: redirect.toString() });
      res.end();
      return;
    }

    if (url.pathname === "/oauth2/token" && req.method === "POST") {
      const form = new URLSearchParams(body);
      if (form.get("client_id") !== clientId) return json(401, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        const pending = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!pending || pending.challenge !== challenge || pending.redirectUri !== form.get("redirect_uri")) {
          return json(400, { error: "invalid_grant" });
        }
        return json(200, issue());
      }
      if (form.get("grant_type") === "refresh_token") {
        const token = form.get("refresh_token") ?? "";
        if (!state.validRefreshTokens.has(token)) return json(400, { error: "invalid_grant" });
        state.validRefreshTokens.delete(token);
        return json(200, issue());
      }
      return json(400, { error: "unsupported_grant_type" });
    }

    if (url.pathname === "/oauth2/revoke" && req.method === "POST") {
      const token = new URLSearchParams(body).get("token") ?? "";
      state.validRefreshTokens.delete(token);
      state.revokedRefreshTokens.push(token);
      res.writeHead(200);
      res.end();
      return;
    }

    if (url.pathname === "/user/me") {
      if (!req.headers.authorization?.startsWith("Bearer ")) return json(401, { error: "unauthorized" });
      return json(200, {
        id: 1,
        username: "writer1",
        displayName: "Pen Name",
        emailAddress: "writer@example.com",
        roles: options.roles ?? ["ROLE_USER", "ROLE_EDITOR"],
      });
    }

    if (url.pathname === "/user/logout" && req.method === "POST") {
      if (options.logoutStatus) return json(options.logoutStatus, { error: "failed" });
      const parsed = JSON.parse(body || "{}") as { refreshToken?: string };
      if (parsed.refreshToken) {
        state.validRefreshTokens.delete(parsed.refreshToken);
        state.revokedRefreshTokens.push(parsed.refreshToken);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    json(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}
