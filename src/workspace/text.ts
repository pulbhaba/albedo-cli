import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sha256 } from "../util/index.js";

/** Normalises chapter text: drops a leading byte-order mark and turns CRLF into LF. Nothing is trimmed. */
export function normaliseText(text: string): string {
  return (text.startsWith("\uFEFF") ? text.slice(1) : text).replace(/\r\n/g, "\n");
}

/** sha256 of the normalised text. */
export function hashText(text: string): string {
  return sha256(normaliseText(text));
}

/** ASCII, lower-case, hyphen-separated slug; "chapter" when nothing is left. */
export function slugify(title: string, maxLength = 50): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return slug || "chapter";
}

/** Reads a UTF-8 text file and normalises it. */
export async function readTextFile(path: string): Promise<string> {
  return normaliseText(await readFile(path, "utf8"));
}

/** Writes a file through a temporary file and rename, creating parent directories. */
export async function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Writes normalised UTF-8 text atomically. */
export function writeTextFile(path: string, text: string): Promise<void> {
  return writeFileAtomic(path, normaliseText(text));
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
