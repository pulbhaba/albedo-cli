import { mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { UsageError } from "../util/index.js";
import { bookFilePath, bookPath, CHAPTERS_DIR, readBook, validateSettings, writeBook } from "./book.js";
import { emptyState, writeState } from "./state.js";
import { fileExists, normaliseText, readTextFile, slugify, writeTextFile } from "./text.js";
import type { BookSettings, ChapterEntry } from "./types.js";

export interface InitBookOptions {
  title: string;
  synopsis?: string;
  genres?: string[];
  tags?: string[];
  profile?: string | null;
}

/** Creates a new book directory: book.toml, chapters/ and .albedo/state.json. */
export async function initBook(dir: string, options: InitBookOptions): Promise<BookSettings> {
  const existing = await readFile(bookFilePath(dir), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing !== null && existing.trim()) {
    throw new UsageError(`${bookFilePath(dir)} already exists.`);
  }
  const settings: BookSettings = {
    title: options.title,
    synopsis: options.synopsis ?? "",
    isbn: null,
    genres: options.genres ?? [],
    tags: options.tags ?? [],
    completionStatus: "ongoing",
    coverUrl: null,
    coverImage: null,
    novelId: null,
    profile: options.profile ?? null,
    chapters: [],
  };
  validateSettings(settings, dir);
  await mkdir(join(dir, CHAPTERS_DIR), { recursive: true });
  const written = await writeBook(dir, settings);
  await writeState(dir, emptyState());
  return written;
}

/** The leading number of a chapter file name such as `chapters/012-title.txt`, or 0. */
function fileNumber(file: string): number {
  const match = /^(\d+)/.exec(basename(file));
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

/** The next chapter number: one more than the highest numbered file or the chapter count. */
export function nextChapterNumber(chapters: readonly ChapterEntry[]): number {
  return Math.max(chapters.length, ...chapters.map((chapter) => fileNumber(chapter.file))) + 1;
}

/** A new, unused chapter file path `chapters/NNN-<slug>.txt`. */
export async function newChapterFile(
  dir: string,
  number: number,
  title: string,
  taken: Iterable<string> = [],
): Promise<string> {
  const used = new Set(taken);
  const stem = `${CHAPTERS_DIR}/${String(number).padStart(3, "0")}-${slugify(title)}`;
  for (let n = 1; ; n++) {
    const file = n === 1 ? `${stem}.txt` : `${stem}-${n}.txt`;
    if (!used.has(file) && !(await fileExists(bookPath(dir, file)))) return file;
  }
}

export interface AddChapterResult {
  entry: ChapterEntry;
  /** 1-based position in the reading order. */
  index: number;
  settings: BookSettings;
}

/** Adds a local chapter: a new numbered text file and a `[[chapters]]` entry at the end. */
export async function addChapter(dir: string, title: string, options: { body?: string } = {}): Promise<AddChapterResult> {
  if (!title.trim()) throw new UsageError("A chapter title is required.");
  const settings = await readBook(dir);
  const file = await newChapterFile(
    dir,
    nextChapterNumber(settings.chapters),
    title,
    settings.chapters.map((chapter) => chapter.file),
  );
  const entry: ChapterEntry = { title, file, id: null };
  const next = { ...settings, chapters: [...settings.chapters, entry] };
  validateSettings(next, dir);
  await writeTextFile(bookPath(dir, file), options.body ?? "");
  const written = await writeBook(dir, next);
  return { entry, index: written.chapters.length, settings: written };
}

/**
 * Finds a chapter by id, file path, or 1-based position (a number or a string of digits).
 * Throws UsageError when nothing matches.
 */
export function findChapter(settings: BookSettings, ref: string | number): { entry: ChapterEntry; index: number } {
  const chapters = settings.chapters;
  if (typeof ref === "string") {
    const value = ref.trim();
    const byId = chapters.findIndex((chapter) => chapter.id !== null && chapter.id === value);
    if (byId >= 0) return { entry: chapters[byId]!, index: byId + 1 };
    const cleaned = value.replace(/\\/g, "/").replace(/^\.\//, "");
    const byFile = chapters.findIndex((chapter) => chapter.file === cleaned);
    if (byFile >= 0) return { entry: chapters[byFile]!, index: byFile + 1 };
    if (!/^\d+$/.test(value)) throw new UsageError(`No chapter with id or file ${JSON.stringify(ref)} in book.toml.`);
    ref = Number.parseInt(value, 10);
  }
  if (!Number.isInteger(ref) || ref < 1 || ref > chapters.length) {
    throw new UsageError(`No chapter at position ${ref}; the book has ${chapters.length} chapter(s).`);
  }
  return { entry: chapters[ref - 1]!, index: ref };
}

export interface ChapterText {
  entry: ChapterEntry;
  index: number;
  text: string;
}

/** Reads a chapter's text (normalised) by id, file or 1-based position. */
export async function readChapterText(dir: string, ref: string | number): Promise<ChapterText> {
  const settings = await readBook(dir);
  const { entry, index } = findChapter(settings, ref);
  try {
    return { entry, index, text: await readTextFile(bookPath(dir, entry.file)) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new UsageError(`Chapter file ${entry.file} does not exist.`);
    }
    throw error;
  }
}

/** Replaces a chapter's text (normalised) by id, file or 1-based position. */
export async function writeChapterText(dir: string, ref: string | number, text: string): Promise<ChapterText> {
  const settings = await readBook(dir);
  const { entry, index } = findChapter(settings, ref);
  const normalised = normaliseText(text);
  await writeTextFile(bookPath(dir, entry.file), normalised);
  return { entry, index, text: normalised };
}

/** Settings fields that can be changed with updateBookSettings. */
export type BookSettingsPatch = Partial<
  Pick<
    BookSettings,
    "title" | "synopsis" | "isbn" | "genres" | "tags" | "completionStatus" | "coverUrl" | "coverImage" | "profile"
  >
> & {
  /** Chapter titles by id, file or 1-based position. */
  chapterTitles?: Record<string, string>;
  /** New reading order: every chapter once, by id, file or 1-based position. */
  chapterOrder?: string[];
};

/** Applies a patch to book.toml (validated) and returns the new settings. */
export async function updateBookSettings(dir: string, patch: BookSettingsPatch): Promise<BookSettings> {
  const settings = await readBook(dir);
  const { chapterTitles, chapterOrder, ...fields } = patch;
  const next: BookSettings = { ...settings, chapters: settings.chapters.map((chapter) => ({ ...chapter })) };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value;
  }
  if (chapterTitles) {
    for (const [ref, title] of Object.entries(chapterTitles)) {
      next.chapters[findChapter(settings, ref).index - 1]!.title = title;
    }
  }
  if (chapterOrder) {
    const positions = chapterOrder.map((ref) => findChapter(settings, ref).index - 1);
    if (positions.length !== settings.chapters.length || new Set(positions).size !== positions.length) {
      throw new UsageError("chapterOrder must list every chapter exactly once.");
    }
    next.chapters = positions.map((position) => next.chapters[position]!);
  }
  return writeBook(dir, next);
}
