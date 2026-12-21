import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError, type Chapter, type Genre, type ManuscriptPage, type Version } from "../../src/api/index.js";
import { createMcpServer, defaultDeps, packageVersion, type McpApi, type McpServerDeps } from "../../src/mcp/index.js";
import { NotLoggedInError } from "../../src/util/index.js";
import { readBook } from "../../src/workspace/index.js";
import { useTempHome } from "../helpers/env.js";
import { FakeNovels } from "../workspace/fake-novels.js";

/** FakeNovels plus the remote-only operations the MCP tools use. */
class FakeMcpApi extends FakeNovels implements McpApi {
  async listManuscripts(params: { limit?: number; offset?: number } = {}): Promise<ManuscriptPage> {
    const all = [...this.novels.values()].map((n) => structuredClone(n.manuscript));
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 20;
    return { items: all.slice(offset, offset + limit), total: all.length, limit, offset };
  }

  async deleteManuscript(id: string): Promise<void> {
    this.calls.push(`deleteManuscript ${id}`);
    if (!this.novels.delete(id)) throw new ApiError(404, "not_found", "Not found");
  }

  async listVersions(novelId: string, chapterId: string): Promise<Version[]> {
    const draft = await this.getDraft(novelId, chapterId);
    return [{ novelId, chapterId, version: draft.version, createdAt: draft.createdAt, updatedAt: draft.updatedAt, createdBy: "user-1" }];
  }

  async unpublishChapter(novelId: string, chapterId: string): Promise<Chapter> {
    const draft = await this.getDraft(novelId, chapterId);
    const { body: _body, version: _version, ...chapter } = draft;
    return { ...chapter, status: "draft" };
  }

  async listGenres(): Promise<Genre[]> {
    return [{ slug: "fantasy", name: "Fantasy" }];
  }
}

let root = "";
let api: FakeMcpApi;
let client: Client;

async function connect(deps: McpServerDeps): Promise<Client> {
  const server = createMcpServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const c = new Client({ name: "test", version: "0.0.0" });
  await c.connect(clientTransport);
  return c;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function json(result: CallToolResult): any {
  const first = result.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return JSON.parse(first.text);
}

async function ok(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await call(name, args);
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(json(result))}`);
  return json(result);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "albedo-mcp-"));
  api = new FakeMcpApi();
  client = await connect({
    api: async () => api,
    whoami: async () => ({ username: "writer", roles: ["ROLE_EDITOR"] }),
    defaultBook: join(root, "book"),
  });
});

afterEach(async () => {
  await client.close();
  await rm(root, { recursive: true, force: true });
});

describe("mcp server", () => {
  it("reports its name, version and instructions", () => {
    expect(client.getServerVersion()).toEqual({ name: "albedo", version: packageVersion() });
    expect(packageVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(client.getInstructions()).toContain("book_push");
  });

  it("lists every tool with annotations", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "whoami",
        "list_genres",
        "list_novels",
        "get_novel",
        "create_novel",
        "update_novel",
        "delete_novel",
        "list_chapters",
        "read_chapter",
        "create_chapter",
        "save_chapter",
        "rename_chapter",
        "delete_chapter",
        "publish_chapter",
        "unpublish_chapter",
        "reorder_chapters",
        "list_chapter_versions",
        "book_init",
        "book_status",
        "book_pull",
        "book_push",
        "book_add_chapter",
        "book_read_chapter",
        "book_write_chapter",
        "book_read_settings",
        "book_update_settings",
      ].sort(),
    );
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("list_novels")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("save_chapter")?.description).toMatch(/without baseUpdatedAt.*last writer wins/);
    expect(byName.get("save_chapter")?.inputSchema.required).not.toContain("baseUpdatedAt");
    expect(byName.get("delete_novel")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("delete_novel")?.inputSchema.required).toEqual(expect.arrayContaining(["novelId", "confirm"]));
  });

  it("creates, lists and updates novels and chapters remotely", async () => {
    const novel = await ok("create_novel", { title: "Remote Novel", synopsis: "A tale.", genres: ["fantasy"] });
    expect(novel).toMatchObject({ title: "Remote Novel", synopsis: "A tale.", genres: ["fantasy"] });
    const page = await ok("list_novels", {});
    expect(page.items.map((n: { id: string }) => n.id)).toEqual([novel.id]);

    const chapter = await ok("create_chapter", { novelId: novel.id, title: "One", body: "Hello" });
    const draft = await ok("read_chapter", { novelId: novel.id, chapterId: chapter.chapterId });
    expect(draft.body).toBe("Hello");
    await ok("save_chapter", {
      novelId: novel.id,
      chapterId: chapter.chapterId,
      body: "Hello again",
      baseUpdatedAt: draft.updatedAt,
    });
    expect(api.bodies(novel.id)[0]?.body).toBe("Hello again");
    const published = await ok("publish_chapter", { novelId: novel.id, chapterId: chapter.chapterId });
    expect(published.status).toBe("published");
    expect(await ok("list_genres")).toEqual([{ slug: "fantasy", name: "Fantasy" }]);
    expect(await ok("whoami")).toMatchObject({ username: "writer" });
  });

  it("rejects deletion without confirm and deletes with confirm", async () => {
    const novel = await ok("create_novel", { title: "Doomed" });
    let rejected: CallToolResult | undefined;
    try {
      rejected = await call("delete_novel", { novelId: novel.id });
    } catch {
      rejected = { isError: true, content: [] };
    }
    expect(rejected.isError).toBe(true);
    try {
      rejected = await call("delete_novel", { novelId: novel.id, confirm: false });
    } catch {
      rejected = { isError: true, content: [] };
    }
    expect(rejected.isError).toBe(true);
    expect(api.novels.has(novel.id)).toBe(true);

    expect(await ok("delete_novel", { novelId: novel.id, confirm: true })).toEqual({ deleted: true, novelId: novel.id });
    expect(api.novels.has(novel.id)).toBe(false);
  });

  it("returns API errors with code and field", async () => {
    const result = await call("get_novel", { novelId: "missing" });
    expect(result.isError).toBe(true);
    expect(json(result).error).toMatchObject({ code: "not_found", status: 404 });
  });

  it("writes a local book and pushes it", async () => {
    const dir = join(root, "book");
    const init = await ok("book_init", { title: "Local Novel", synopsis: "Plain text." });
    expect(init.dir).toBe(dir);

    const added = await ok("book_add_chapter", { title: "The Beginning" });
    expect(added.index).toBe(1);
    expect(added.chapter.file).toMatch(/^chapters\/001-the-beginning\.txt$/);
    await ok("book_write_chapter", { chapter: 1, text: "It began.\r\nThen it went on.\n" });
    expect(await readFile(join(dir, added.chapter.file), "utf8")).toBe("It began.\nThen it went on.\n");
    expect((await ok("book_read_chapter", { chapter: added.chapter.file })).text).toBe("It began.\nThen it went on.\n");

    const before = await ok("book_status", { offline: true });
    expect(before.chapters).toEqual([expect.objectContaining({ status: "new", title: "The Beginning" })]);

    const dry = await ok("book_push", { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(api.novels.size).toBe(0);

    const pushed = await ok("book_push", { publish: true });
    expect(pushed.conflicts).toEqual([]);
    const settings = await readBook(dir);
    expect(settings.novelId).toBe(pushed.novelId);
    expect(api.bodies(pushed.novelId)).toEqual([
      expect.objectContaining({ title: "The Beginning", body: "It began.\nThen it went on.\n", status: "published" }),
    ]);

    const after = await ok("book_status", {});
    expect(after.remoteChecked).toBe(true);
    expect(after.chapters.map((c: { status: string }) => c.status)).toEqual(["unchanged"]);

    const updated = await ok("book_update_settings", { chapterTitles: { "1": "A Beginning" }, isbn: "" });
    expect(updated.chapters[0].title).toBe("A Beginning");
    expect(updated.isbn).toBeNull();
    expect((await ok("book_read_settings")).title).toBe("Local Novel");
  });

  it("accepts an explicit book directory", async () => {
    const other = join(root, "other");
    await ok("book_init", { book: other, title: "Other" });
    expect((await ok("book_read_settings", { book: other })).title).toBe("Other");
    const missing = await call("book_read_settings");
    expect(missing.isError).toBe(true);
  });

  it("reports local usage errors", async () => {
    await ok("book_init", { title: "Novel" });
    const result = await call("book_read_chapter", { chapter: 3 });
    expect(result.isError).toBe(true);
    expect(json(result).error.code).toBe("invalid_input");
  });
});

describe("mcp server without login", () => {
  const home = useTempHome();

  it("returns a not-logged-in error instead of crashing", async () => {
    const notLoggedIn = await connect({
      api: async () => {
        throw new NotLoggedInError('Not logged in for profile "default". Run `albedo login` first.');
      },
      whoami: async () => {
        throw new NotLoggedInError('Not logged in for profile "default". Run `albedo login` first.');
      },
    });
    const result = (await notLoggedIn.callTool({ name: "list_novels", arguments: {} })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(json(result).error).toMatchObject({ code: "not_logged_in" });
    await notLoggedIn.close();
  });

  it("resolves the real config lazily and reports the missing login", async () => {
    const configFile = join(home.dir(), "config.toml");
    await mkdir(home.dir(), { recursive: true });
    await writeFile(
      configFile,
      '[profiles.default]\nauth_base_url = "http://127.0.0.1:9"\napi_base_url = "http://127.0.0.1:9"\n',
    );
    const real = await connect(defaultDeps({ config: configFile }));
    for (const name of ["list_novels", "whoami"]) {
      const result = (await real.callTool({ name, arguments: {} })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(json(result).error.code).toBe("not_logged_in");
      expect(json(result).error.message).toContain("albedo login");
    }
    await real.close();
  });

  it("reports a missing config file as a config error", async () => {
    const real = await connect(defaultDeps({ config: join(home.dir(), "absent.toml") }));
    const result = (await real.callTool({ name: "list_genres", arguments: {} })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(json(result).error.code).toBe("config_error");
    await real.close();
  });
});
