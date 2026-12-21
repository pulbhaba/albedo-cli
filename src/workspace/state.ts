import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "../util/index.js";
import { STATE_FILE } from "./book.js";
import { writeFileAtomic } from "./text.js";
import type { ChapterSyncState, SyncState } from "./types.js";

export function emptyState(novelId: string | null = null): SyncState {
  return { novelId, metadataHash: null, coverHash: null, chapters: {} };
}

export function statePath(dir: string): string {
  return join(dir, STATE_FILE);
}

const isString = (value: unknown): value is string => typeof value === "string";
const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";

/** Reads `.albedo/state.json`; an empty state when the file does not exist. */
export async function readState(dir: string): Promise<SyncState> {
  let text: string;
  try {
    text = await readFile(statePath(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CliError(`${STATE_FILE} is not valid JSON. Delete it and run \`albedo book pull\` to rebuild it.`);
  }
  const bad = (): never => {
    throw new CliError(`${STATE_FILE} has an unexpected shape. Delete it and run \`albedo book pull\` to rebuild it.`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad();
  const obj = raw as Record<string, unknown>;
  const novelId = obj.novelId ?? null;
  const metadataHash = obj.metadataHash ?? null;
  const coverHash = obj.coverHash ?? null;
  if (!isStringOrNull(novelId) || !isStringOrNull(metadataHash) || !isStringOrNull(coverHash)) return bad();
  const chapters: Record<string, ChapterSyncState> = {};
  const rawChapters = obj.chapters ?? {};
  if (!rawChapters || typeof rawChapters !== "object" || Array.isArray(rawChapters)) return bad();
  for (const [id, value] of Object.entries(rawChapters as Record<string, unknown>)) {
    const entry = value as Record<string, unknown> | null;
    if (!entry || !isString(entry.file) || !isString(entry.bodyHash) || !isString(entry.title) || !isString(entry.updatedAt)) {
      return bad();
    }
    chapters[id] = { file: entry.file, bodyHash: entry.bodyHash, title: entry.title, updatedAt: entry.updatedAt };
  }
  const state: SyncState = { novelId, metadataHash, coverHash, chapters };
  if (obj.order !== undefined) {
    if (!Array.isArray(obj.order) || !obj.order.every(isString)) return bad();
    state.order = [...obj.order];
  }
  return state;
}

/** Writes `.albedo/state.json` atomically. */
export async function writeState(dir: string, state: SyncState): Promise<void> {
  await writeFileAtomic(statePath(dir), `${JSON.stringify(state, null, 2)}\n`);
}
