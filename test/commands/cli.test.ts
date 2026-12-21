import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ApiError, type Genre, type ManuscriptPage, type Version } from "../../src/api/index.js";
import type { CliApi } from "../../src/commands/context.js";
import { runCli } from "../../src/commands/program.js";
import { readBook } from "../../src/workspace/index.js";
import { useTempHome } from "../helpers/env.js";
import { FakeNovels } from "../workspace/fake-novels.js";

/** FakeNovels plus the routes only the command-line tool uses. */
class FakeApi extends FakeNovels implements CliApi {
  async listManuscripts(params: { limit?: number; offset?: number } = {}): Promise<ManuscriptPage> {
    const items = [...this.novels.values()].map((n) => structuredClone(n.manuscript));
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 20;
    return { items: items.slice(offset, offset + limit), total: items.length, limit, offset };
  }
  async deleteManuscript(id: string): Promise<void> {
    this.calls.push(`deleteManuscript ${id}`);
    if (!this.novels.delete(id)) throw new ApiError(404, "not_found", "Not found");
  }
  async listVersions(novelId: string, chapterId: string): Promise<Version[]> {
    const draft = await this.getDraft(novelId, chapterId);
    return [{ novelId, chapterId, version: 1, createdAt: draft.createdAt, updatedAt: draft.updatedAt, createdBy: "user-1" }];
  }
  async unpublishChapter(novelId: string, chapterId: string) {
    this.calls.push(`unpublish ${chapterId}`);
    const draft = await this.getDraft(novelId, chapterId);
    return { ...draft, status: "draft" as const };
  }
  async listGenres(): Promise<Genre[]> {
    return [{ slug: "fantasy", name: "Fantasy" }];
  }
}

const home = useTempHome();
let api: FakeApi;
let configFile = "";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(args: string[], options: { fake?: boolean } = {}): Promise<Run> {
  let stdout = "";
  let stderr = "";
  const io = { stdout: (t: string) => void (stdout += t), stderr: (t: string) => void (stderr += t) };
  const deps = options.fake === false ? {} : { createApi: () => api };
  const code = await runCli(["--config", configFile, ...args], io, deps);
  return { code, stdout, stderr };
}

beforeEach(async () => {
  api = new FakeApi();
  configFile = join(home.dir(), "albedo.toml");
  const init = await run(["config", "init"]);
  expect(init.code).toBe(0);
});

describe("config", () => {
  it("init refuses to overwrite without --force", async () => {
    const again = await run(["config", "init"]);
    expect(again.code).toBe(2);
    expect(again.stderr).toMatch(/already exists/);
    expect((await run(["config", "init", "--force"])).code).toBe(0);
  });

  it("show prints the resolved profile without secrets", async () => {
    const shown = await run(["config", "show", "--json"]);
    expect(shown.code).toBe(0);
    const profile = JSON.parse(shown.stdout);
    expect(profile).toMatchObject({
      name: "local",
      authBaseUrl: "http://localhost:8080",
      apiBaseUrl: "http://localhost:8000",
      clientId: "albedo-cli",
      loggedIn: false,
    });
    const text = await run(["config", "show"]);
    expect(text.stdout).toMatch(/api_base_url\s+http:\/\/localhost:8000/);
    expect((await run(["config", "path"])).stdout.trim()).toBe(configFile);
  });

  it("reports an unknown profile", async () => {
    const result = await run(["--profile", "nope", "config", "show"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: Profile "nope" not found/);
  });
});

describe("novels", () => {
  it("creates, lists, updates and deletes with the --yes guard", async () => {
    const created = await run([
      "novels", "create", "--title", "Night Train", "--genre", "fantasy", "--tag", "magic,trains", "--status", "hiatus", "--json",
    ]);
    expect(created.code).toBe(0);
    const novel = JSON.parse(created.stdout);
    expect(novel).toMatchObject({ title: "Night Train", genres: ["fantasy"], tags: ["magic", "trains"], completionStatus: "hiatus" });

    const listed = await run(["novels", "list"]);
    expect(listed.stdout).toMatch(/Night Train/);
    expect(JSON.parse((await run(["novels", "list", "--json", "--all"])).stdout)).toHaveLength(1);

    const updated = await run(["novels", "update", novel.id, "--title", "Day Train", "--clear-isbn"]);
    expect(updated.code).toBe(0);
    expect(api.calls).toContain("updateManuscript isbn,title");
    expect((await run(["novels", "update", novel.id])).code).toBe(2);
    expect((await run(["novels", "create", "--title", "x", "--status", "nope"])).code).toBe(2);

    const refused = await run(["novels", "delete", novel.id]);
    expect(refused.code).toBe(2);
    expect(api.novels.size).toBe(1);
    expect((await run(["novels", "delete", novel.id, "--yes"])).code).toBe(0);
    expect(api.novels.size).toBe(0);
  });

  it("maps a missing required option to a usage error", async () => {
    const result = await run(["novels", "create"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/--title/);
  });
});

describe("chapters", () => {
  it("creates a chapter from a file and saves a new body with baseUpdatedAt", async () => {
    const novel = await api.createManuscript({ title: "Book" });
    const first = join(home.dir(), "first.txt");
    await writeFile(first, "Once upon a time.\r\n");
    const created = await run(["chapters", "create", novel.id, "--title", "One", "--file", first, "--json"]);
    expect(created.code).toBe(0);
    const chapter = JSON.parse(created.stdout);

    const second = join(home.dir(), "second.txt");
    await writeFile(second, "Twice upon a time.\n");
    const base = (await api.getDraft(novel.id, chapter.chapterId)).updatedAt;
    const saved = await run(["chapters", "save", novel.id, chapter.chapterId, "--file", second, "--base-updated-at", base]);
    expect(saved.code).toBe(0);
    expect(api.calls).toContain(`saveDraft ${chapter.chapterId} base`);
    const shown = await run(["chapters", "show", novel.id, chapter.chapterId]);
    expect(shown.stdout).toBe("Twice upon a time.\n");

    await run(["chapters", "save", novel.id, chapter.chapterId, "--file", first, "--force"]);
    expect(api.calls).toContain(`saveDraft ${chapter.chapterId}`);
    expect(api.bodies(novel.id)[0]!.body).toBe("Once upon a time.\n");

    const out = join(home.dir(), "out.txt");
    expect((await run(["chapters", "show", novel.id, chapter.chapterId, "--out", out])).code).toBe(0);
    expect(await readFile(out, "utf8")).toBe("Once upon a time.\n");

    expect((await run(["chapters", "list", novel.id])).stdout).toMatch(/One/);
    expect((await run(["chapters", "delete", novel.id, chapter.chapterId])).code).toBe(2);
  });

  it("returns 4 on a 409 conflict", async () => {
    const novel = await api.createManuscript({ title: "Book" });
    const chapter = await api.createChapter(novel.id, { title: "One" });
    api.saveDraft = async () => {
      throw new ApiError(409, "conflict", "Changed elsewhere");
    };
    const file = join(home.dir(), "c.txt");
    await writeFile(file, "x");
    const result = await run(["chapters", "save", novel.id, chapter.chapterId, "--file", file, "--base-updated-at", "x"]);
    expect(result.code).toBe(4);
    expect(result.stderr).toMatch(/^error: Changed elsewhere/);
  });
});

describe("chapters save base", () => {
  it("requires --base-updated-at or --force, and detects an edit made after show", async () => {
    const novel = await api.createManuscript({ title: "Book" });
    const chapter = await api.createChapter(novel.id, { title: "One", body: "Draft." });
    const out = join(home.dir(), "one.txt");
    const shown = await run(["chapters", "show", novel.id, chapter.chapterId, "--out", out]);
    expect(shown.code).toBe(0);
    const updatedAt = (await api.getDraft(novel.id, chapter.chapterId)).updatedAt;
    expect(shown.stderr).toContain(`updatedAt ${updatedAt}`);
    const hint = `albedo chapters save ${novel.id} ${chapter.chapterId} --file ${out} --base-updated-at ${updatedAt}`;
    expect(shown.stderr).toContain(hint);

    await writeFile(out, "My edit.");
    const bare = await run(["chapters", "save", novel.id, chapter.chapterId, "--file", out]);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toMatch(/--base-updated-at.*--force/s);
    const both = await run(["chapters", "save", novel.id, chapter.chapterId, "--file", out, "--force", "--base-updated-at", updatedAt]);
    expect(both.code).toBe(2);

    // Someone edits the chapter on the web after show: the save is a conflict, not an overwrite.
    api.remoteEdit(novel.id, chapter.chapterId, "Web edit.");
    const args = hint.split(" ").slice(1);
    const stale = await run(args);
    expect(stale.code).toBe(4);
    expect(api.bodies(novel.id)[0]!.body).toBe("Web edit.");

    const forced = await run(["chapters", "save", novel.id, chapter.chapterId, "--file", out, "--force"]);
    expect(forced.code).toBe(0);
    expect(api.bodies(novel.id)[0]!.body).toBe("My edit.");
  });
});

describe("authentication", () => {
  it("returns 3 when not logged in", async () => {
    const result = await run(["novels", "list"], { fake: false });
    expect(result.code).toBe(3);
    expect(result.stderr).toMatch(/Not logged in/);
  });
});

describe("book", () => {
  it("inits, adds a chapter, pushes and reports status", async () => {
    const dir = join(home.dir(), "my-novel");
    expect((await run(["book", "init", dir, "--title", "My Novel", "--genre", "fantasy"])).code).toBe(0);
    const body = join(home.dir(), "body.txt");
    await writeFile(body, "It begins.\n");
    const added = await run(["book", "add-chapter", "The Beginning", "--dir", dir, "--file", body]);
    expect(added.code).toBe(0);
    expect(added.stdout).toMatch(/chapters\/001-the-beginning\.txt/);

    const dry = await run(["book", "push", dir, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toMatch(/would create-novel/);
    expect(api.novels.size).toBe(0);

    const pushed = await run(["book", "push", dir, "--publish"]);
    expect(pushed.code).toBe(0);
    expect(pushed.stdout).toMatch(/create-chapter/);
    expect(pushed.stdout).toMatch(/publish-chapter/);
    const settings = await readBook(dir);
    expect(settings.novelId).toBeTruthy();
    const novelId = settings.novelId!;
    expect(api.bodies(novelId)).toEqual([
      { id: settings.chapters[0]!.id, title: "The Beginning", body: "It begins.\n", status: "published" },
    ]);

    const report = JSON.parse((await run(["book", "status", dir, "--json"])).stdout);
    expect(report.chapters.map((c: { status: string }) => c.status)).toEqual(["unchanged"]);

    // A remote edit plus a local edit is a conflict: exit 4.
    const chapterFile = join(dir, settings.chapters[0]!.file);
    await writeFile(chapterFile, "Local change.\n");
    api.remoteEdit(novelId, settings.chapters[0]!.id!, "Remote change.\n");
    const offline = await run(["book", "status", dir, "--offline"]);
    expect(offline.stdout).toMatch(/modified/);
    const conflicted = await run(["book", "push", dir]);
    expect(conflicted.code).toBe(4);
    expect(conflicted.stderr).toMatch(/conflict/);
    expect((await run(["book", "pull", dir])).code).toBe(4);
    expect((await run(["book", "push", dir, "--force"])).code).toBe(0);
    expect(api.bodies(novelId)[0]!.body).toBe("Local change.\n");
  });

  it("clones a remote novel into a slug directory", async () => {
    const novel = await api.createManuscript({ title: "Remote Tale" });
    await api.createChapter(novel.id, { title: "First", body: "Hello.\n" });
    await mkdir(join(home.dir(), "work"));
    const target = join(home.dir(), "work", "tale");
    const cloned = await run(["book", "clone", novel.id, target]);
    expect(cloned.code).toBe(0);
    const settings = await readBook(target);
    expect(settings.title).toBe("Remote Tale");
    expect(await readFile(join(target, settings.chapters[0]!.file), "utf8")).toBe("Hello.\n");
  });
});

describe("program", () => {
  it("prints the version and help", async () => {
    const version = await run(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const help = await run(["book", "push", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/--prune/);
  });

  it("treats unknown commands as usage errors", async () => {
    expect((await run(["frobnicate"])).code).toBe(2);
  });
});
