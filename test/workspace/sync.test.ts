import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addChapter,
  cloneBook,
  initBook,
  pull,
  push,
  readBook,
  readState,
  status,
  updateBookSettings,
  writeChapterText,
  writeState,
} from "../../src/workspace/index.js";
import { FakeNovels } from "./fake-novels.js";

let root = "";
let dir = "";
let api: FakeNovels;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "albedo-sync-"));
  dir = join(root, "book");
  api = new FakeNovels();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A pushed book with two chapters. */
async function pushedBook(): Promise<{ novelId: string; ids: string[] }> {
  await initBook(dir, { title: "Novel", genres: ["Fantasy"], tags: ["Found  Family"] });
  await addChapter(dir, "One", { body: "first body\n" });
  await addChapter(dir, "Two", { body: "second body\n" });
  const result = await push(api, dir);
  expect(result.conflicts).toEqual([]);
  const settings = await readBook(dir);
  return { novelId: settings.novelId!, ids: settings.chapters.map((c) => c.id!) };
}

const statuses = async (withApi = true) =>
  Object.fromEntries((await status(withApi ? api : null, dir)).chapters.map((c) => [c.title, c.status]));

describe("push", () => {
  it("creates the novel and chapters and writes ids back", async () => {
    const { novelId, ids } = await pushedBook();
    expect(novelId).toBe("novel-1");
    expect(ids).toHaveLength(2);
    expect(api.bodies(novelId).map((c) => c.body)).toEqual(["first body\n", "second body\n"]);
    const manuscript = await api.getManuscript(novelId);
    expect(manuscript.genres).toEqual(["fantasy"]);
    expect(manuscript.tags).toEqual(["found family"]);
    const state = await readState(dir);
    expect(state.novelId).toBe(novelId);
    expect(Object.keys(state.chapters)).toEqual(ids);
    expect(state.order).toEqual(ids);
    expect(await statuses()).toEqual({ One: "unchanged", Two: "unchanged" });
    const report = await status(api, dir);
    expect(report).toMatchObject({ metadataChanged: false, remoteMetadataChanged: false, orderChanged: false, novelExists: true });

    // A second push does nothing.
    api.calls = [];
    const again = await push(api, dir);
    expect(again.actions).toEqual([]);
    expect(api.mutations()).toEqual([]);
  });

  it("saves modified chapters with baseUpdatedAt and patches only changed metadata", async () => {
    const { novelId, ids } = await pushedBook();
    await writeChapterText(dir, 1, "first body, revised\r\n");
    await updateBookSettings(dir, { synopsis: "A story.", chapterTitles: { "2": "Second" } });
    expect(await statuses(false)).toEqual({ One: "modified", Second: "modified" });
    api.calls = [];
    const result = await push(api, dir);
    expect(result.actions.map((a) => a.kind)).toEqual(["update-metadata", "save-chapter", "rename-chapter"]);
    expect(result.actions[0]!.fields).toEqual(["synopsis"]);
    expect(api.mutations()).toEqual(["updateManuscript synopsis", `saveDraft ${ids[0]} base`, `rename ${ids[1]} Second`]);
    expect(api.bodies(novelId)[0]!.body).toBe("first body, revised\n");
    expect(await statuses()).toEqual({ One: "unchanged", Second: "unchanged" });
  });

  it("reports a conflict when the remote changed, and overwrites with force", async () => {
    const { novelId, ids } = await pushedBook();
    api.remoteEdit(novelId, ids[0]!, "edited on the web");
    await writeChapterText(dir, 1, "edited locally");
    expect(await statuses()).toEqual({ One: "conflict", Two: "unchanged" });

    const result = await push(api, dir);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatchObject({ kind: "chapter", chapterId: ids[0] });
    expect(api.bodies(novelId)[0]!.body).toBe("edited on the web");

    const forced = await push(api, dir, { force: true });
    expect(forced.conflicts).toEqual([]);
    expect(api.bodies(novelId)[0]!.body).toBe("edited locally");
    expect(await statuses()).toEqual({ One: "unchanged", Two: "unchanged" });
  });

  it("turns a 409 from the server into a conflict", async () => {
    const { novelId, ids } = await pushedBook();
    await writeChapterText(dir, 2, "local");
    const original = api.listChapters.bind(api);
    // The remote changes between listing and saving.
    api.listChapters = async (id: string) => {
      const chapters = await original(id);
      api.remoteEdit(novelId, ids[1]!, "racing edit");
      return chapters;
    };
    const result = await push(api, dir);
    expect(result.conflicts.map((c) => c.chapterId)).toEqual([ids[1]]);
    expect(result.actions).toEqual([]);
    expect(api.bodies(novelId)[1]!.body).toBe("racing edit");
  });

  it("skips remote-only changes and leaves them for pull", async () => {
    const { novelId, ids } = await pushedBook();
    api.remoteEdit(novelId, ids[1]!, "remote text");
    expect(await statuses()).toEqual({ One: "unchanged", Two: "remote-changed" });
    const result = await push(api, dir);
    expect(result.actions).toEqual([]);
    expect(result.skipped.map((s) => s.chapterId)).toEqual([ids[1]]);
  });

  it("reorders to the book.toml order", async () => {
    const { novelId, ids } = await pushedBook();
    await updateBookSettings(dir, { chapterOrder: ["2", "1"] });
    expect((await status(api, dir)).orderChanged).toBe(true);
    const result = await push(api, dir);
    expect(result.actions.map((a) => a.kind)).toEqual(["reorder"]);
    expect(api.bodies(novelId).map((c) => c.id)).toEqual([ids[1], ids[0]]);
    expect((await readState(dir)).order).toEqual([ids[1], ids[0]]);
  });

  it("keeps remote-only chapters at the end when reordering, and deletes with prune", async () => {
    const { novelId, ids } = await pushedBook();
    const extra = api.remoteAdd(novelId, "Web chapter", "from the web");
    await addChapter(dir, "Three", { body: "third" });
    await updateBookSettings(dir, { chapterOrder: ["3", "1", "2"] });
    const result = await push(api, dir);
    const three = (await readBook(dir)).chapters[0]!.id!;
    expect(api.bodies(novelId).map((c) => c.id)).toEqual([three, ids[0], ids[1], extra]);
    expect(result.skipped.some((s) => s.chapterId === extra)).toBe(true);
    expect(await statuses()).toMatchObject({ "Web chapter": "remote-only" });

    // Remove "Two" locally; prune deletes it and the remote-only chapter.
    const settings = await readBook(dir);
    await updateBookSettings(dir, {});
    await writeFile(
      join(dir, "book.toml"),
      (await readFile(join(dir, "book.toml"), "utf8")).replace(/\n\[\[chapters\]\]\ntitle = "Two"[^[]*/, "\n"),
    );
    expect((await readBook(dir)).chapters).toHaveLength(settings.chapters.length - 1);
    expect(await statuses()).toMatchObject({ Two: "deleted-locally" });
    const kept = await push(api, dir);
    expect(kept.actions).toEqual([]);
    expect(api.bodies(novelId)).toHaveLength(4);

    const pruned = await push(api, dir, { prune: true });
    expect(pruned.actions.filter((a) => a.kind === "delete-chapter").map((a) => a.chapterId).sort()).toEqual(
      [ids[1], extra].sort(),
    );
    expect(api.bodies(novelId).map((c) => c.id)).toEqual([three, ids[0]]);
    expect((await readState(dir)).chapters[ids[1]!]).toBeUndefined();
  });

  it("publishes all chapters with content, or the requested ones", async () => {
    await initBook(dir, { title: "Novel" });
    await addChapter(dir, "One", { body: "text" });
    await addChapter(dir, "Empty", { body: "  \n" });
    await addChapter(dir, "Three", { body: "more" });
    const result = await push(api, dir, { publish: true });
    expect(result.actions.filter((a) => a.kind === "publish-chapter").map((a) => a.title)).toEqual(["One", "Three"]);
    const novelId = (await readBook(dir)).novelId!;
    expect(api.bodies(novelId).map((c) => c.status)).toEqual(["published", "draft", "published"]);
    expect(await statuses()).toEqual({ One: "unchanged", Empty: "unchanged", Three: "unchanged" });

    const again = await push(api, dir, { publish: ["chapters/001-one.txt"] });
    expect(again.actions).toEqual([]);
    expect(again.skipped[0]).toMatchObject({ kind: "publish-chapter", reason: "Already published." });

    await writeChapterText(dir, 1, "text, revised");
    const republish = await push(api, dir, { publish: [(await readBook(dir)).chapters[0]!.id!] });
    expect(republish.actions.map((a) => a.kind)).toEqual(["save-chapter", "publish-chapter"]);
    await expect(push(api, dir, { publish: ["unknown"] })).rejects.toThrow(/No chapter/);
  });

  it("plans without changing anything in a dry run", async () => {
    await initBook(dir, { title: "Novel" });
    await addChapter(dir, "One", { body: "text" });
    const before = await readFile(join(dir, "book.toml"), "utf8");
    const result = await push(api, dir, { dryRun: true, publish: true });
    expect(result.dryRun).toBe(true);
    expect(result.actions.map((a) => a.kind)).toEqual(["create-novel", "create-chapter", "publish-chapter"]);
    expect(api.calls).toEqual([]);
    expect(await readFile(join(dir, "book.toml"), "utf8")).toBe(before);

    await push(api, dir);
    await writeChapterText(dir, 1, "changed");
    api.calls = [];
    const planned = await push(api, dir, { dryRun: true });
    expect(planned.actions.map((a) => a.kind)).toEqual(["save-chapter"]);
    expect(api.mutations()).toEqual([]);
  });

  it("uploads a changed cover image", async () => {
    await initBook(dir, { title: "Novel" });
    await writeFile(join(dir, "cover.png"), new Uint8Array([1, 2, 3]));
    await updateBookSettings(dir, { coverImage: "cover.png" });
    let result = await push(api, dir);
    expect(api.calls).toContain("setCover image/png");
    expect(result.actions.map((a) => a.kind)).toContain("upload-cover");
    result = await push(api, dir);
    expect(result.actions).toEqual([]);
    await updateBookSettings(dir, { coverImage: null });
    result = await push(api, dir);
    expect(result.actions.map((a) => a.kind)).toEqual(["delete-cover"]);
  });
});

describe("push order", () => {
  it("keeps a remote reorder when chapters are only appended locally", async () => {
    const { novelId, ids } = await pushedBook();
    api.remoteReorder(novelId, [ids[1]!, ids[0]!]);
    await addChapter(dir, "Three", { body: "third" });
    const result = await push(api, dir);
    expect(result.actions.map((a) => a.kind)).toEqual(["create-chapter"]);
    expect(result.conflicts).toEqual([]);
    expect(result.skipped).toMatchObject([{ kind: "order" }]);
    const three = (await readBook(dir)).chapters[2]!.id!;
    expect(api.bodies(novelId).map((c) => c.id)).toEqual([ids[1], ids[0], three]);
    expect((await readState(dir)).order).toEqual(ids);

    // Pull then takes the remote order.
    await pull(api, dir);
    expect((await readBook(dir)).chapters.map((c) => c.id)).toEqual([ids[1], ids[0], three]);
    expect((await push(api, dir)).actions).toEqual([]);
  });

  it("reports an order conflict when both sides reordered, and pushes the local order with force", async () => {
    const { novelId, ids } = await pushedBook();
    await addChapter(dir, "Three", { body: "third" });
    await push(api, dir);
    const all = (await readBook(dir)).chapters.map((c) => c.id!);
    api.remoteReorder(novelId, [all[2]!, all[0]!, all[1]!]);
    await updateBookSettings(dir, { chapterOrder: ["2", "1", "3"] });
    const result = await push(api, dir);
    expect(result.conflicts).toMatchObject([{ kind: "order" }]);
    expect(api.bodies(novelId).map((c) => c.id)).toEqual([all[2], all[0], all[1]]);
    expect((await readState(dir)).order).toEqual(all);

    const forced = await push(api, dir, { force: true });
    expect(forced.conflicts).toEqual([]);
    expect(api.bodies(novelId).map((c) => c.id)).toEqual([ids[1], ids[0], all[2]]);
  });

  it("reports an order conflict when the last synced order is unknown and the orders differ", async () => {
    const { novelId, ids } = await pushedBook();
    const state = await readState(dir);
    delete state.order;
    await writeState(dir, state);
    api.remoteReorder(novelId, [ids[1]!, ids[0]!]);
    const result = await push(api, dir);
    expect(result.conflicts).toMatchObject([{ kind: "order" }]);
    expect(api.bodies(novelId).map((c) => c.id)).toEqual([ids[1], ids[0]]);
  });
});

describe("push publish", () => {
  it("does not publish chapters whose remote draft differs from the local file", async () => {
    const { novelId, ids } = await pushedBook();
    api.remoteEdit(novelId, ids[1]!, "web edit");
    await writeChapterText(dir, 1, "local edit");
    api.remoteEdit(novelId, ids[0]!, "web edit too");
    const result = await push(api, dir, { publish: true });
    expect(result.actions.filter((a) => a.kind === "publish-chapter")).toEqual([]);
    expect(result.conflicts.map((c) => c.chapterId)).toEqual([ids[0]]);
    const skipped = result.skipped.filter((s) => s.kind === "publish-chapter");
    expect(skipped.map((s) => s.chapterId)).toEqual([ids[0], ids[1]]);
    expect(skipped[1]!.reason).toMatch(/remote draft differs/);
    expect(api.bodies(novelId).map((c) => c.status)).toEqual(["draft", "draft"]);

    // Chapters unchanged on both sides are published.
    await pull(api, dir, { force: true });
    const again = await push(api, dir, { publish: true });
    expect(again.actions.filter((a) => a.kind === "publish-chapter").map((a) => a.chapterId)).toEqual(ids);
  });
});

describe("metadata without a last sync", () => {
  async function forgetMetadataBase() {
    const state = await readState(dir);
    state.metadataHash = null;
    await writeState(dir, state);
  }

  it("reports a conflict on push and pull when the settings differ, and resolves with force", async () => {
    const { novelId } = await pushedBook();
    await api.updateManuscript(novelId, { synopsis: "From the web" });
    await updateBookSettings(dir, { synopsis: "Local" });
    await forgetMetadataBase();
    api.calls = [];

    const pushed = await push(api, dir);
    expect(pushed.conflicts).toMatchObject([{ kind: "metadata" }]);
    expect(api.mutations()).toEqual([]);
    const pulled = await pull(api, dir);
    expect(pulled.conflicts).toMatchObject([{ kind: "metadata" }]);
    expect((await readBook(dir)).synopsis).toBe("Local");

    await pull(api, dir, { force: true });
    expect((await readBook(dir)).synopsis).toBe("From the web");
    expect((await readState(dir)).metadataHash).not.toBeNull();
  });

  it("pushes with force, and records the base when both sides match", async () => {
    const { novelId } = await pushedBook();
    await updateBookSettings(dir, { synopsis: "Local" });
    await forgetMetadataBase();
    const forced = await push(api, dir, { force: true });
    expect(forced.actions.map((a) => a.kind)).toEqual(["update-metadata"]);
    expect((await api.getManuscript(novelId)).synopsis).toBe("Local");

    await forgetMetadataBase();
    const same = await push(api, dir);
    expect(same.conflicts).toEqual([]);
    expect((await readState(dir)).metadataHash).not.toBeNull();
  });
});

describe("status", () => {
  it("reports a remote-only settings change as remote, not local", async () => {
    const { novelId } = await pushedBook();
    await api.updateManuscript(novelId, { synopsis: "From the web" });
    expect(await status(api, dir)).toMatchObject({ metadataChanged: false, remoteMetadataChanged: true });

    await updateBookSettings(dir, { synopsis: "Local edit" });
    expect(await status(api, dir)).toMatchObject({ metadataChanged: true, remoteMetadataChanged: true });
  });
});

describe("pull", () => {
  it("adds new remote chapters and applies remote edits, titles and metadata", async () => {
    const { novelId, ids } = await pushedBook();
    const added = api.remoteAdd(novelId, "Interlude", "between\r\nchapters");
    api.remoteEdit(novelId, ids[0]!, "remote first", "Chapter One");
    await api.updateManuscript(novelId, { synopsis: "From the web" });
    api.remoteReorder(novelId, [ids[0]!, added, ids[1]!]);

    const result = await pull(api, dir);
    expect(result.conflicts).toEqual([]);
    const settings = await readBook(dir);
    expect(settings.synopsis).toBe("From the web");
    expect(settings.chapters.map((c) => c.title)).toEqual(["Chapter One", "Interlude", "Two"]);
    expect(settings.chapters[1]!.file).toBe("chapters/003-interlude.txt");
    expect(await readFile(join(dir, settings.chapters[1]!.file), "utf8")).toBe("between\nchapters");
    expect(await readFile(join(dir, settings.chapters[0]!.file), "utf8")).toBe("remote first");
    expect(await statuses()).toEqual({ "Chapter One": "unchanged", Interlude: "unchanged", Two: "unchanged" });
    expect((await status(api, dir)).metadataChanged).toBe(false);

    // Nothing left to push.
    api.calls = [];
    expect((await push(api, dir)).actions).toEqual([]);
  });

  it("refuses to overwrite a locally modified chapter unless forced", async () => {
    const { novelId, ids } = await pushedBook();
    api.remoteEdit(novelId, ids[0]!, "remote");
    await writeChapterText(dir, 1, "local");
    const result = await pull(api, dir);
    expect(result.conflicts).toMatchObject([{ kind: "chapter", chapterId: ids[0] }]);
    expect((await readFile(join(dir, "chapters/001-one.txt"), "utf8"))).toBe("local");

    const forced = await pull(api, dir, { force: true });
    expect(forced.conflicts).toEqual([]);
    expect(await readFile(join(dir, "chapters/001-one.txt"), "utf8")).toBe("remote");
  });

  it("keeps local changes when the remote is unchanged", async () => {
    await pushedBook();
    await writeChapterText(dir, 2, "local only");
    const result = await pull(api, dir);
    expect(result.actions).toEqual([]);
    expect(await statuses()).toEqual({ One: "unchanged", Two: "modified" });
  });

  it("drops remotely deleted chapters from book.toml but keeps the file", async () => {
    const { novelId, ids } = await pushedBook();
    api.remoteDelete(novelId, ids[1]!);
    expect(await statuses()).toEqual({ One: "unchanged", Two: "remote-deleted" });
    const result = await pull(api, dir);
    expect(result.actions).toMatchObject([{ kind: "remove-chapter-entry", chapterId: ids[1] }]);
    expect((await readBook(dir)).chapters.map((c) => c.id)).toEqual([ids[0]]);
    expect(await readFile(join(dir, "chapters/002-two.txt"), "utf8")).toBe("second body\n");
  });
});

describe("clone", () => {
  it("creates a book directory from a remote novel", async () => {
    const created = await api.createManuscript({ title: "Remote", genres: ["sci-fi"], synopsis: "Hi" });
    const a = api.remoteAdd(created.id, "Arrival", "a");
    const b = api.remoteAdd(created.id, "Arrival", "b");
    await api.setCover(created.id, new Uint8Array([9, 9]), "image/webp");

    const result = await cloneBook(api, dir, created.id);
    expect(result.chapterCount).toBe(2);
    const settings = await readBook(dir);
    expect(settings).toMatchObject({ title: "Remote", genres: ["sci-fi"], synopsis: "Hi", coverImage: "cover.webp" });
    expect(settings.chapters).toEqual([
      { title: "Arrival", file: "chapters/001-arrival.txt", id: a },
      { title: "Arrival", file: "chapters/002-arrival.txt", id: b },
    ]);
    const report = await status(api, dir);
    expect(report.chapters.every((c) => c.status === "unchanged")).toBe(true);
    expect(report.coverChanged).toBe(false);
    expect(report.metadataChanged).toBe(false);
    await expect(cloneBook(api, dir, created.id)).rejects.toThrow(/already exists/);
  });

  it("reports a missing novel", async () => {
    await expect(cloneBook(api, dir, "nope")).rejects.toThrow(/not found/);
  });
});
