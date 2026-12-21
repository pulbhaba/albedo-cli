import { describe, expect, it } from "vitest";
import { ApiError, NovelsApi, listAllManuscripts, type Manuscript } from "../src/api/index.js";
import { ExitCode, NotLoggedInError, UsageError } from "../src/util/errors.js";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (call: Call) => Response | Promise<Response>;

function harness(handler: Handler, tokens = ["t1", "t2"]) {
  const calls: Call[] = [];
  const tokenRequests: (boolean | undefined)[] = [];
  let i = 0;
  const api = new NovelsApi({
    baseUrl: "http://api.test/",
    getToken: async (opts) => {
      tokenRequests.push(opts?.forceRefresh);
      return tokens[Math.min(i++, tokens.length - 1)]!;
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      let body: unknown = init?.body;
      if (typeof body === "string" && headers["content-type"] === "application/json") body = JSON.parse(body);
      const call = { url: String(input), method: init?.method ?? "GET", headers, body };
      calls.push(call);
      return handler(call);
    }) as typeof fetch,
  });
  return { api, calls, tokenRequests };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("NovelsApi", () => {
  it("sends bearer JSON requests to owner-scoped routes", async () => {
    const { api, calls } = harness(() => json({ id: "n1", title: "T" }, 201));
    await api.createManuscript({ title: "T", genres: ["fantasy"], completionStatus: "ongoing" });
    expect(calls[0]).toMatchObject({
      url: "http://api.test/manuscripts",
      method: "POST",
      headers: { authorization: "Bearer t1", "content-type": "application/json" },
      body: { title: "T", genres: ["fantasy"], completionStatus: "ongoing" },
    });
  });

  it("maps every method to its route", async () => {
    const { api, calls } = harness((call) => {
      if (call.method === "DELETE") return new Response(null, { status: 204 });
      return json({ items: [] });
    });
    await api.listManuscripts({ limit: 5, offset: 10 });
    await api.getManuscript("n/1");
    await api.updateManuscript("n1", { title: "New", isbn: null, synopsis: undefined });
    await api.deleteManuscript("n1");
    await api.listChapters("n1");
    await api.createChapter("n1", { title: "C" });
    await api.reorderChapters("n1", ["c2", "c1"]);
    await api.getDraft("n1", "c1");
    await api.saveDraft("n1", "c1", { body: "text", baseUpdatedAt: "2026-01-01T00:00:00Z" });
    await api.renameChapter("n1", "c1", "Renamed");
    await api.deleteChapter("n1", "c1");
    await api.listVersions("n1", "c1");
    await api.publishChapter("n1", "c1");
    await api.unpublishChapter("n1", "c1");
    await api.deleteCover("n1");
    await api.listGenres();
    expect(calls.map((c) => `${c.method} ${c.url.replace("http://api.test", "")}`)).toEqual([
      "GET /manuscripts?limit=5&offset=10",
      "GET /manuscripts/n%2F1",
      "PATCH /manuscripts/n1",
      "DELETE /manuscripts/n1",
      "GET /manuscripts/n1/chapters",
      "POST /manuscripts/n1/chapters",
      "PUT /manuscripts/n1/chapters/order",
      "GET /manuscripts/n1/chapters/c1",
      "PUT /manuscripts/n1/chapters/c1",
      "PATCH /manuscripts/n1/chapters/c1",
      "DELETE /manuscripts/n1/chapters/c1",
      "GET /manuscripts/n1/chapters/c1/versions",
      "POST /manuscripts/n1/chapters/c1/publish",
      "POST /manuscripts/n1/chapters/c1/unpublish",
      "DELETE /manuscripts/n1/cover",
      "GET /genres",
    ]);
    expect(calls[2]!.body).toEqual({ title: "New", isbn: null });
    expect(calls[6]!.body).toEqual({ chapterIds: ["c2", "c1"] });
    expect(calls[8]!.body).toEqual({ body: "text", baseUpdatedAt: "2026-01-01T00:00:00Z" });
    expect(calls[9]!.body).toEqual({ title: "Renamed" });
  });

  it("refuses an empty patch and never sends status", async () => {
    const { api, calls } = harness(() => json({}));
    await expect(api.updateManuscript("n1", {})).rejects.toThrow(UsageError);
    await api.updateManuscript("n1", { title: "x", status: "published" } as never);
    expect(calls[0]!.body).toEqual({ title: "x" });
  });

  it("maps error bodies to ApiError with exit codes", async () => {
    const { api } = harness(() => json({ error: "conflict", message: "Draft changed" }, 409));
    const error = await api.saveDraft("n1", "c1", { body: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: "conflict", exitCode: ExitCode.Conflict });

    const v = harness(() => json({ error: "validation_error", message: "Too long", field: "title" }, 400));
    await expect(v.api.createManuscript({ title: "x" })).rejects.toMatchObject({
      status: 400,
      code: "validation_error",
      field: "title",
    });

    const f = harness(() => new Response("", { status: 403 }));
    await expect(f.api.listManuscripts()).rejects.toThrow(/ROLE_EDITOR/);
  });

  it("refreshes once and retries after 401", async () => {
    let n = 0;
    const { api, calls, tokenRequests } = harness(() => (n++ === 0 ? json({ error: "unauthorized" }, 401) : json({ items: [] })));
    await api.listGenres();
    expect(tokenRequests).toEqual([undefined, true]);
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("gives up with NotLoggedInError after a second 401", async () => {
    const { api, calls } = harness(() => json({ error: "unauthorized" }, 401));
    await expect(api.listGenres()).rejects.toBeInstanceOf(NotLoggedInError);
    expect(calls).toHaveLength(2);
  });

  it("uploads and downloads covers as raw bytes", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 1, 2]);
    const { api, calls } = harness((call) => {
      if (call.method === "PUT") return json({ id: "n1", coverImageUrl: "/covers/n1/x.jpg" });
      return new Response(bytes, { status: 200, headers: { "content-type": "image/jpeg" } });
    });
    await api.setCover("n1", bytes, "image/jpeg");
    expect(calls[0]).toMatchObject({ method: "PUT", url: "http://api.test/manuscripts/n1/cover" });
    expect(calls[0]!.headers["content-type"]).toBe("image/jpeg");
    expect(calls[0]!.body).toBe(bytes);
    const cover = await api.getCover("n1");
    expect(cover?.contentType).toBe("image/jpeg");
    expect(Array.from(cover!.bytes)).toEqual(Array.from(bytes));
    await expect(api.setCover("n1", bytes, "image/gif")).rejects.toThrow(UsageError);
    await expect(api.setCover("n1", new Uint8Array(2 * 1024 * 1024 + 1), "image/png")).rejects.toThrow(/2 MiB/);
  });

  it("returns null for a missing cover", async () => {
    const { api } = harness(() => json({ error: "not_found", message: "No cover" }, 404));
    expect(await api.getCover("n1")).toBeNull();
  });

  it("lists every manuscript across pages", async () => {
    const all = Array.from({ length: 5 }, (_, i) => ({ id: `n${i}` }) as Manuscript);
    const { api, calls } = harness((call) => {
      const u = new URL(call.url);
      const limit = Number(u.searchParams.get("limit"));
      const offset = Number(u.searchParams.get("offset"));
      return json({ items: all.slice(offset, offset + limit), total: all.length, limit, offset });
    });
    const items = await listAllManuscripts(api, 2);
    expect(items.map((m) => m.id)).toEqual(["n0", "n1", "n2", "n3", "n4"]);
    expect(calls).toHaveLength(3);
  });
});
