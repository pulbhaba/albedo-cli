import { readFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseToml, TomlError } from "smol-toml";
import { COMPLETION_STATUSES, type CompletionStatus, type Manuscript, type ManuscriptPatch } from "../api/index.js";
import { sha256, UsageError } from "../util/index.js";
import { normaliseText, writeFileAtomic } from "./text.js";
import type { BookSettings, ChapterEntry } from "./types.js";

export const BOOK_FILE = "book.toml";
export const STATE_DIR = ".albedo";
export const STATE_FILE = ".albedo/state.json";
export const CHAPTERS_DIR = "chapters";

export const MAX_TITLE_LENGTH = 255;
export const MAX_GENRES = 3;
export const MAX_TAGS = 10;
export const MAX_TAG_LENGTH = 30;

const COVER_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const TOP_LEVEL_KEYS = [
  "title",
  "synopsis",
  "isbn",
  "genres",
  "tags",
  "completion_status",
  "cover_url",
  "cover_image",
  "novel_id",
  "profile",
  "chapters",
] as const;
const CHAPTER_KEYS = ["title", "file", "id"] as const;

export function bookFilePath(dir: string): string {
  return join(dir, BOOK_FILE);
}

/** Content type of a cover image file from its extension, or null when unsupported. */
export function coverContentType(file: string): string | null {
  return COVER_TYPES[extname(file).toLowerCase()] ?? null;
}

/** File extension (with dot) for a cover content type. */
export function coverExtension(contentType: string): string {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  if (type === "image/png") return ".png";
  if (type === "image/webp") return ".webp";
  return ".jpg";
}

/**
 * Checks that a path from book.toml is relative and stays inside the book directory.
 * Returns it with forward slashes and without "./" segments.
 */
export function checkBookPath(dir: string, file: string, what: string): string {
  const cleaned = file.replace(/\\/g, "/");
  if (!cleaned.trim() || isAbsolute(file) || isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) {
    throw new UsageError(`book.toml: ${what} must be a relative path inside the book directory: ${JSON.stringify(file)}`);
  }
  const root = resolve(dir);
  const rel = relative(root, resolve(root, cleaned));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new UsageError(`book.toml: ${what} must be a relative path inside the book directory: ${JSON.stringify(file)}`);
  }
  return rel.split(sep).join("/");
}

/** Absolute path of a book-relative file. */
export function bookPath(dir: string, file: string): string {
  return resolve(dir, file);
}

// Metadata normalisation, matching the novels API.

export function normaliseGenres(genres: readonly string[]): string[] {
  return dedupe(genres.map((genre) => genre.trim().toLowerCase())).filter(Boolean);
}

export function normaliseTags(tags: readonly string[]): string[] {
  return dedupe(tags.map((tag) => tag.split(/\s+/).filter(Boolean).join(" ").toLowerCase())).filter(Boolean);
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

const emptyToNull = (value: string | null | undefined): string | null => {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
};

/** Novel metadata compared between book.toml and the server. */
export interface Metadata {
  title: string;
  synopsis: string;
  isbn: string | null;
  genres: string[];
  tags: string[];
  completionStatus: CompletionStatus;
  coverUrl: string | null;
}

export const METADATA_FIELDS = [
  "title",
  "synopsis",
  "isbn",
  "genres",
  "tags",
  "completionStatus",
  "coverUrl",
] as const satisfies readonly (keyof Metadata)[];

export function localMetadata(settings: BookSettings): Metadata {
  return {
    title: settings.title,
    synopsis: normaliseText(settings.synopsis).trim(),
    isbn: emptyToNull(settings.isbn),
    genres: normaliseGenres(settings.genres),
    tags: normaliseTags(settings.tags),
    completionStatus: settings.completionStatus,
    coverUrl: emptyToNull(settings.coverUrl),
  };
}

export function remoteMetadata(manuscript: Manuscript): Metadata {
  return {
    title: manuscript.title,
    synopsis: normaliseText(manuscript.synopsis ?? "").trim(),
    isbn: emptyToNull(manuscript.isbn),
    genres: normaliseGenres(manuscript.genres ?? []),
    tags: normaliseTags(manuscript.tags ?? []),
    completionStatus: manuscript.completionStatus,
    coverUrl: emptyToNull(manuscript.coverUrl),
  };
}

export function metadataHash(metadata: Metadata): string {
  return sha256(JSON.stringify(METADATA_FIELDS.map((field) => metadata[field])));
}

/** Fields whose values differ. */
export function metadataDiff(a: Metadata, b: Metadata): (keyof Metadata)[] {
  return METADATA_FIELDS.filter((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]));
}

/** A PATCH body setting the given fields to the local values. */
export function metadataPatch(metadata: Metadata, fields: readonly (keyof Metadata)[]): ManuscriptPatch {
  const patch: ManuscriptPatch = {};
  for (const field of fields) {
    if (field === "synopsis") patch.synopsis = metadata.synopsis;
    else (patch as Record<string, unknown>)[field] = metadata[field];
  }
  return patch;
}

/** Applies remote metadata to the settings (in place). */
export function applyMetadata(settings: BookSettings, metadata: Metadata): void {
  settings.title = metadata.title;
  settings.synopsis = metadata.synopsis;
  settings.isbn = metadata.isbn;
  settings.genres = [...metadata.genres];
  settings.tags = [...metadata.tags];
  settings.completionStatus = metadata.completionStatus;
  settings.coverUrl = metadata.coverUrl;
}

// Parsing and validation

/** Reads and validates `book.toml` in a book directory. */
export async function readBook(dir: string): Promise<BookSettings> {
  let text: string;
  try {
    text = await readFile(bookFilePath(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new UsageError(`No ${BOOK_FILE} in ${resolve(dir)}. Run \`albedo book init\` or \`albedo book clone\` first.`);
    }
    throw error;
  }
  return parseBook(text, dir);
}

/** Parses and validates the text of a `book.toml`; `dir` is used to check paths. */
export function parseBook(text: string, dir: string): BookSettings {
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(normaliseText(text)) as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof TomlError ? error.message : String(error);
    throw new UsageError(`book.toml is not valid TOML: ${message}`);
  }
  return validateBook(raw, dir);
}

function optionalString(raw: Record<string, unknown>, key: string, where = "book.toml"): string {
  const value = raw[key];
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new UsageError(`${where}: ${key} must be a string.`);
  return value;
}

function stringList(raw: Record<string, unknown>, key: string): string[] {
  const value = raw[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new UsageError(`book.toml: ${key} must be a list of strings.`);
  }
  return value as string[];
}

/** Validates a decoded book.toml table (snake_case keys) into settings. */
export function validateBook(raw: Record<string, unknown>, dir: string): BookSettings {
  const unknown = Object.keys(raw).filter((key) => !(TOP_LEVEL_KEYS as readonly string[]).includes(key));
  if (unknown.length) {
    throw new UsageError(`book.toml: unknown key ${unknown.join(", ")}. Allowed: ${TOP_LEVEL_KEYS.join(", ")}.`);
  }

  const title = optionalString(raw, "title");
  const status = optionalString(raw, "completion_status") || "ongoing";
  const settings: BookSettings = {
    title,
    synopsis: normaliseText(optionalString(raw, "synopsis")).trim(),
    isbn: emptyToNull(optionalString(raw, "isbn")),
    genres: stringList(raw, "genres"),
    tags: stringList(raw, "tags"),
    completionStatus: status as CompletionStatus,
    coverUrl: emptyToNull(optionalString(raw, "cover_url")),
    coverImage: emptyToNull(optionalString(raw, "cover_image")),
    novelId: emptyToNull(optionalString(raw, "novel_id")),
    profile: emptyToNull(optionalString(raw, "profile")),
    chapters: [],
  };

  const chapters = raw.chapters ?? [];
  if (!Array.isArray(chapters)) throw new UsageError("book.toml: chapters must be an array of tables ([[chapters]]).");
  chapters.forEach((item, index) => {
    const where = `book.toml chapters[${index + 1}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new UsageError(`${where} must be a table.`);
    }
    const table = item as Record<string, unknown>;
    const extra = Object.keys(table).filter((key) => !(CHAPTER_KEYS as readonly string[]).includes(key));
    if (extra.length) throw new UsageError(`${where}: unknown key ${extra.join(", ")}. Allowed: ${CHAPTER_KEYS.join(", ")}.`);
    settings.chapters.push({
      title: optionalString(table, "title", where),
      file: optionalString(table, "file", where),
      id: emptyToNull(optionalString(table, "id", where)),
    });
  });

  return validateSettings(settings, dir);
}

/** Validates settings; returns a copy with chapter and cover paths cleaned. Throws UsageError. */
export function validateSettings(settings: BookSettings, dir: string): BookSettings {
  if (!settings.title.trim()) throw new UsageError("book.toml: title is required.");
  if (settings.title.length > MAX_TITLE_LENGTH) {
    throw new UsageError(`book.toml: title must be ${MAX_TITLE_LENGTH} characters or fewer.`);
  }
  if (!(COMPLETION_STATUSES as readonly string[]).includes(settings.completionStatus)) {
    throw new UsageError(`book.toml: completion_status must be one of ${COMPLETION_STATUSES.join(", ")}.`);
  }
  const genres = normaliseGenres(settings.genres);
  if (genres.length > MAX_GENRES) throw new UsageError(`book.toml: at most ${MAX_GENRES} genres are allowed.`);
  const tags = normaliseTags(settings.tags);
  if (tags.length > MAX_TAGS) throw new UsageError(`book.toml: at most ${MAX_TAGS} tags are allowed.`);
  const long = tags.find((tag) => tag.length > MAX_TAG_LENGTH);
  if (long) throw new UsageError(`book.toml: tag "${long}" is longer than ${MAX_TAG_LENGTH} characters.`);

  let coverImage = settings.coverImage;
  if (coverImage) {
    coverImage = checkBookPath(dir, coverImage, "cover_image");
    if (!coverContentType(coverImage)) {
      throw new UsageError("book.toml: cover_image must be a .jpg, .jpeg, .png or .webp file.");
    }
  }

  const files = new Set<string>();
  const ids = new Set<string>();
  const chapters: ChapterEntry[] = settings.chapters.map((chapter, index) => {
    const where = `chapters[${index + 1}]`;
    if (!chapter.title.trim()) throw new UsageError(`book.toml ${where}: title is required.`);
    if (chapter.title.length > MAX_TITLE_LENGTH) {
      throw new UsageError(`book.toml ${where}: title must be ${MAX_TITLE_LENGTH} characters or fewer.`);
    }
    if (!chapter.file) throw new UsageError(`book.toml ${where}: file is required.`);
    const file = checkBookPath(dir, chapter.file, `${where}.file`);
    if (file === BOOK_FILE || file === STATE_DIR || file.startsWith(`${STATE_DIR}/`)) {
      throw new UsageError(`book.toml ${where}: file must not be ${file}.`);
    }
    if (files.has(file)) throw new UsageError(`book.toml: chapter file ${file} is listed more than once.`);
    files.add(file);
    const id = chapter.id && chapter.id.trim() ? chapter.id.trim() : null;
    if (id) {
      if (ids.has(id)) throw new UsageError(`book.toml: chapter id ${id} is listed more than once.`);
      ids.add(id);
    }
    return { title: chapter.title, file, id };
  });

  return {
    ...settings,
    synopsis: settings.synopsis,
    isbn: emptyToNull(settings.isbn),
    coverUrl: emptyToNull(settings.coverUrl),
    coverImage,
    novelId: emptyToNull(settings.novelId),
    profile: emptyToNull(settings.profile),
    genres: [...settings.genres],
    tags: [...settings.tags],
    chapters,
  };
}

// Serialisation

function basicString(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === "\\") out += "\\\\";
    else if (char === '"') out += '\\"';
    else if (char === "\n") out += "\\n";
    else if (char === "\t") out += "\\t";
    else if (char === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += char;
  }
  return `${out}"`;
}

function multilineString(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === "\\") out += "\\\\";
    else if (char === '"') out += '\\"';
    else if (char === "\n" || char === "\t") out += char;
    else if (char === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += char;
  }
  return `"""\n${out}\n"""`;
}

function stringArray(values: readonly string[]): string {
  return `[${values.map(basicString).join(", ")}]`;
}

/** Serialises settings as a stable, readable book.toml. */
export function serializeBook(settings: BookSettings): string {
  const synopsis = normaliseText(settings.synopsis).trim();
  const lines = [
    "# Albedo book settings. Empty strings mean \"none\".",
    "# The [[chapters]] order is the reading order; chapter files are plain UTF-8 text.",
    "",
    `title = ${basicString(settings.title)}`,
    `synopsis = ${synopsis.includes("\n") ? multilineString(synopsis) : basicString(synopsis)}`,
    `isbn = ${basicString(settings.isbn ?? "")}`,
    `genres = ${stringArray(settings.genres)}`,
    `tags = ${stringArray(settings.tags)}`,
    `completion_status = ${basicString(settings.completionStatus)}`,
    `cover_url = ${basicString(settings.coverUrl ?? "")}`,
    `cover_image = ${basicString(settings.coverImage ?? "")}`,
    `novel_id = ${basicString(settings.novelId ?? "")}`,
    `profile = ${basicString(settings.profile ?? "")}`,
  ];
  for (const chapter of settings.chapters) {
    lines.push(
      "",
      "[[chapters]]",
      `title = ${basicString(chapter.title)}`,
      `file = ${basicString(chapter.file)}`,
      `id = ${basicString(chapter.id ?? "")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Validates and writes `book.toml`; returns the validated settings. */
export async function writeBook(dir: string, settings: BookSettings): Promise<BookSettings> {
  const valid = validateSettings(settings, dir);
  await writeFileAtomic(bookFilePath(dir), serializeBook(valid));
  return valid;
}
