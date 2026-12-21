import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UsageError } from "../../src/util/index.js";
import {
  addChapter,
  initBook,
  normaliseText,
  parseBook,
  readBook,
  readChapterText,
  readState,
  serializeBook,
  slugify,
  status,
  updateBookSettings,
  writeBook,
  writeChapterText,
  type BookSettings,
} from "../../src/workspace/index.js";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "albedo-book-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sample = (): BookSettings => ({
  title: 'My "Novel"',
  synopsis: "Line one\nLine two with \\ backslash and \"\"\" quotes",
  isbn: null,
  genres: ["fantasy"],
  tags: ["magic", "found family"],
  completionStatus: "ongoing",
  coverUrl: null,
  coverImage: "cover.jpg",
  novelId: "n-1",
  profile: null,
  chapters: [
    { title: "The Beginning", file: "chapters/001-the-beginning.txt", id: "c-1" },
    { title: "Unsent", file: "chapters/002-unsent.txt", id: null },
  ],
});

describe("book.toml", () => {
  it("round-trips settings", async () => {
    const written = await writeBook(dir, sample());
    const text = await readFile(join(dir, "book.toml"), "utf8");
    expect(text.indexOf("\ntitle =")).toBeLessThan(text.indexOf("\n[[chapters]]\n"));
    expect(text).toContain('novel_id = "n-1"');
    expect(text).toContain('isbn = ""');
    expect(await readBook(dir)).toEqual(written);
    expect(written).toEqual(sample());
    expect(serializeBook(written)).toBe(text);
  });

  it("treats empty strings as none and defaults missing fields", () => {
    const settings = parseBook('title = "T"\nisbn = ""\nnovel_id = ""\n', dir);
    expect(settings).toMatchObject({
      title: "T",
      isbn: null,
      novelId: null,
      synopsis: "",
      genres: [],
      tags: [],
      completionStatus: "ongoing",
      chapters: [],
    });
  });

  it.each([
    ['synopsis = "x"', /title is required/],
    ['title = "T"\ncompletion_status = "done"', /completion_status/],
    ['title = "T"\ngenres = ["a", "b", "c", "d"]', /at most 3 genres/],
    [`title = "T"\ntags = [${Array.from({ length: 11 }, (_, i) => `"t${i}"`).join(",")}]`, /at most 10 tags/],
    ['title = "T"\n[[chapters]]\ntitle = "A"\nfile = "/etc/passwd"', /relative path/],
    ['title = "T"\n[[chapters]]\ntitle = "A"\nfile = "../outside.txt"', /relative path/],
    ['title = "T"\n[[chapters]]\ntitle = "A"\nfile = "a.txt"\n[[chapters]]\ntitle = "B"\nfile = "a.txt"', /more than once/],
    [
      'title = "T"\n[[chapters]]\ntitle = "A"\nfile = "a.txt"\nid = "x"\n[[chapters]]\ntitle = "B"\nfile = "b.txt"\nid = "x"',
      /id x is listed more than once/,
    ],
    ['title = "T"\ncompletionStatus = "ongoing"', /unknown key/],
    ['title = "T"\ncover_image = "cover.gif"', /cover_image/],
    ['title = "T', /not valid TOML/],
  ])("rejects invalid book.toml %#", (text, message) => {
    expect(() => parseBook(text, dir)).toThrow(UsageError);
    expect(() => parseBook(text, dir)).toThrow(message);
  });

  it("reports a missing book.toml", async () => {
    await expect(readBook(dir)).rejects.toThrow(/No book.toml/);
  });
});

describe("text helpers", () => {
  it("normalises line endings only", () => {
    expect(normaliseText("\uFEFF  a\r\nb\r\n\n  ")).toBe("  a\nb\n\n  ");
  });

  it("slugifies titles", () => {
    expect(slugify("The Beginning!")).toBe("the-beginning");
    expect(slugify("Café Noël")).toBe("cafe-noel");
    expect(slugify("第一章")).toBe("chapter");
  });
});

describe("local book operations", () => {
  it("initialises a book and refuses to overwrite it", async () => {
    const settings = await initBook(dir, { title: "First" });
    expect(settings.title).toBe("First");
    expect(await readState(dir)).toEqual({ novelId: null, metadataHash: null, coverHash: null, chapters: {} });
    await expect(initBook(dir, { title: "Again" })).rejects.toThrow(/already exists/);
  });

  it("adds chapters with numbered unique files", async () => {
    await initBook(dir, { title: "First" });
    const one = await addChapter(dir, "The Beginning", { body: "Once\r\nupon" });
    const two = await addChapter(dir, "The Beginning");
    expect(one.entry.file).toBe("chapters/001-the-beginning.txt");
    expect(two.entry.file).toBe("chapters/002-the-beginning.txt");
    expect(two.index).toBe(2);
    expect(await readFile(join(dir, one.entry.file), "utf8")).toBe("Once\nupon");
    expect((await readBook(dir)).chapters.map((c) => c.title)).toEqual(["The Beginning", "The Beginning"]);
  });

  it("reads and writes chapter text by file or position", async () => {
    await initBook(dir, { title: "First" });
    const { entry } = await addChapter(dir, "One", { body: "hello" });
    expect((await readChapterText(dir, 1)).text).toBe("hello");
    await writeChapterText(dir, entry.file, "bye\r\n");
    expect((await readChapterText(dir, "1")).text).toBe("bye\n");
    await expect(readChapterText(dir, 5)).rejects.toThrow(/No chapter at position/);
    await expect(readChapterText(dir, "nope")).rejects.toThrow(UsageError);
  });

  it("updates settings, titles and order", async () => {
    await initBook(dir, { title: "First" });
    await addChapter(dir, "One");
    await addChapter(dir, "Two");
    const updated = await updateBookSettings(dir, {
      synopsis: "New",
      chapterTitles: { "2": "Second" },
      chapterOrder: ["2", "1"],
    });
    expect(updated.synopsis).toBe("New");
    expect(updated.chapters.map((c) => c.title)).toEqual(["Second", "One"]);
    await expect(updateBookSettings(dir, { chapterOrder: ["1"] })).rejects.toThrow(/every chapter/);
  });

  it("reports local status without the server", async () => {
    await initBook(dir, { title: "First" });
    await addChapter(dir, "One");
    await writeFile(join(dir, "book.toml"), (await readFile(join(dir, "book.toml"), "utf8")) + '\n[[chapters]]\ntitle = "Gone"\nfile = "chapters/gone.txt"\n');
    const report = await status(null, dir);
    expect(report.remoteChecked).toBe(false);
    expect(report.chapters.map((c) => c.status)).toEqual(["new", "missing"]);
    expect(report.metadataChanged).toBe(true);
  });
});
