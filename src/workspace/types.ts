import type { CompletionStatus, NovelsApi } from "../api/index.js";

/** One `[[chapters]]` entry of `book.toml`; the array order is the reading order. */
export interface ChapterEntry {
  title: string;
  /** Path of the chapter text file, relative to the book directory (forward slashes). */
  file: string;
  /** Remote chapter id; null until the chapter is first pushed. */
  id: string | null;
}

/** The parsed `book.toml`. Empty strings in the file are null here. */
export interface BookSettings {
  title: string;
  /** Plain-text synopsis; "" when none. */
  synopsis: string;
  isbn: string | null;
  genres: string[];
  tags: string[];
  completionStatus: CompletionStatus;
  coverUrl: string | null;
  /** Local cover image (jpg, jpeg, png or webp), relative to the book directory. */
  coverImage: string | null;
  novelId: string | null;
  /** Config profile to use for this book (overrides the default profile). */
  profile: string | null;
  chapters: ChapterEntry[];
}

/** Last synced state of one chapter in `.albedo/state.json`. */
export interface ChapterSyncState {
  file: string;
  /** sha256 of the normalised body last synced. */
  bodyHash: string;
  title: string;
  /** Remote `updatedAt` after the last sync. */
  updatedAt: string;
}

/** `.albedo/state.json`. */
export interface SyncState {
  novelId: string | null;
  /** sha256 of the normalised metadata last synced. */
  metadataHash: string | null;
  /** sha256 of the cover image bytes last uploaded or downloaded. */
  coverHash: string | null;
  chapters: Record<string, ChapterSyncState>;
  /** Remote chapter id order after the last sync. */
  order?: string[];
}

export type ChapterSyncStatus =
  /** Local entry without an id: created on push. */
  | "new"
  /** Changed locally since the last sync. */
  | "modified"
  | "unchanged"
  /** Changed remotely since the last sync; pull to update. */
  | "remote-changed"
  /** Changed on both sides. */
  | "conflict"
  /** Synced before but removed from book.toml; push --prune deletes it remotely. */
  | "deleted-locally"
  /** Exists remotely only; pull adds it. */
  | "remote-only"
  /** Has an id that no longer exists remotely; pull drops the entry. */
  | "remote-deleted"
  /** Listed in book.toml but the file does not exist. */
  | "missing";

export interface ChapterStatusEntry {
  id: string | null;
  /** Null for remote-only chapters. */
  file: string | null;
  title: string;
  status: ChapterSyncStatus;
}

export interface StatusReport {
  dir: string;
  novelId: string | null;
  /** Null when the remote was not checked. */
  novelExists: boolean | null;
  remoteChecked: boolean;
  /** Local metadata was edited since the last sync (and, with remote, differs from the remote). */
  metadataChanged: boolean;
  /** Remote metadata changed since the last sync; null without remote. */
  remoteMetadataChanged: boolean | null;
  /** The local cover image differs from the last uploaded one. */
  coverChanged: boolean;
  /** Local chapter order differs from the last synced (or, with remote, from the remote). */
  orderChanged: boolean;
  chapters: ChapterStatusEntry[];
}

export type SyncActionKind =
  | "create-novel"
  | "update-metadata"
  | "upload-cover"
  | "delete-cover"
  | "create-chapter"
  | "save-chapter"
  | "rename-chapter"
  | "delete-chapter"
  | "reorder"
  | "publish-chapter"
  // pull only
  | "update-local-metadata"
  | "write-chapter"
  | "add-chapter"
  | "remove-chapter-entry";

export interface SyncAction {
  kind: SyncActionKind;
  chapterId?: string;
  file?: string;
  title?: string;
  /** Changed metadata fields (update-metadata, update-local-metadata). */
  fields?: string[];
  detail?: string;
}

export interface SkippedItem {
  kind: SyncActionKind | "chapter" | "metadata" | "order";
  chapterId?: string;
  file?: string;
  title?: string;
  reason: string;
}

export interface ConflictItem {
  kind: "chapter" | "metadata" | "order";
  chapterId?: string;
  file?: string;
  title?: string;
  reason: string;
}

export interface PushOptions {
  /** true = every chapter with content; or a list of chapter ids or files. */
  publish?: boolean | string[];
  /** Plan only: no remote changes and no local writes. */
  dryRun?: boolean;
  /** Overwrite remote changes (saves without baseUpdatedAt, pushes metadata and order). */
  force?: boolean;
  /** Delete remote chapters that are not in book.toml. */
  prune?: boolean;
}

export interface PushResult {
  novelId: string | null;
  dryRun: boolean;
  actions: SyncAction[];
  skipped: SkippedItem[];
  conflicts: ConflictItem[];
}

export interface PullOptions {
  /** Overwrite local changes with the remote version. */
  force?: boolean;
}

export interface PullResult {
  novelId: string;
  actions: SyncAction[];
  skipped: SkippedItem[];
  conflicts: ConflictItem[];
}

export interface CloneResult {
  dir: string;
  novelId: string;
  settings: BookSettings;
  chapterCount: number;
  coverImage: string | null;
}

/** The subset of the novels API client the sync engine uses. */
export type WorkspaceApi = Pick<
  NovelsApi,
  | "getManuscript"
  | "createManuscript"
  | "updateManuscript"
  | "getCover"
  | "setCover"
  | "deleteCover"
  | "listChapters"
  | "createChapter"
  | "reorderChapters"
  | "getDraft"
  | "saveDraft"
  | "renameChapter"
  | "deleteChapter"
  | "publishChapter"
>;
