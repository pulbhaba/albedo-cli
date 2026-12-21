import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ApiError, type Chapter, type Manuscript } from "../api/index.js";
import { CliError, sha256, UsageError } from "../util/index.js";
import {
  applyMetadata,
  bookFilePath,
  bookPath,
  CHAPTERS_DIR,
  coverContentType,
  coverExtension,
  localMetadata,
  metadataDiff,
  metadataHash,
  metadataPatch,
  readBook,
  remoteMetadata,
  validateSettings,
  writeBook,
} from "./book.js";
import { findChapter, newChapterFile, nextChapterNumber } from "./local.js";
import { emptyState, readState, writeState } from "./state.js";
import { fileExists, hashText, normaliseText, readTextFile, writeFileAtomic, writeTextFile } from "./text.js";
import type {
  BookSettings,
  ChapterEntry,
  ChapterStatusEntry,
  CloneResult,
  ConflictItem,
  PullOptions,
  PullResult,
  PushOptions,
  PushResult,
  SkippedItem,
  StatusReport,
  SyncAction,
  SyncState,
  WorkspaceApi,
} from "./types.js";

interface LocalChapter {
  entry: ChapterEntry;
  /** Normalised body, or null when the file does not exist. */
  body: string | null;
  hash: string | null;
}

async function loadLocalChapters(dir: string, settings: BookSettings): Promise<LocalChapter[]> {
  return Promise.all(
    settings.chapters.map(async (entry) => {
      try {
        const body = await readTextFile(bookPath(dir, entry.file));
        return { entry, body, hash: hashText(body) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entry, body: null, hash: null };
        throw error;
      }
    }),
  );
}

/** Reads book.toml and the sync state; the state is reset when it belongs to another novel. */
async function loadBook(dir: string): Promise<{ settings: BookSettings; state: SyncState }> {
  const settings = await readBook(dir);
  let state = await readState(dir);
  if (state.novelId !== settings.novelId) state = emptyState(settings.novelId);
  return { settings, state };
}

async function readCoverHash(dir: string, settings: BookSettings): Promise<string | null> {
  if (!settings.coverImage) return null;
  try {
    return sha256(await readFile(bookPath(dir, settings.coverImage)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const byDisplayOrder = (chapters: Chapter[]): Chapter[] =>
  [...chapters].sort((a, b) => a.displayOrder - b.displayOrder);

const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** True when the ids common to both lists appear in the same relative order. */
function sameRelativeOrder(a: readonly string[], b: readonly string[]): boolean {
  const inA = new Set(a);
  const inB = new Set(b);
  return arraysEqual(
    a.filter((id) => inB.has(id)),
    b.filter((id) => inA.has(id)),
  );
}

function locallyChanged(local: LocalChapter, state: SyncState): boolean {
  const synced = local.entry.id ? state.chapters[local.entry.id] : undefined;
  return !synced || local.hash !== synced.bodyHash || local.entry.title !== synced.title;
}

async function getManuscriptOrNull(api: WorkspaceApi, novelId: string): Promise<Manuscript | null> {
  try {
    return await api.getManuscript(novelId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

function syncedEntry(file: string, body: string, title: string, updatedAt: string) {
  return { file, bodyHash: hashText(body), title, updatedAt };
}

const UNKNOWN_METADATA_BASE =
  "Metadata differs from the server and there is no last sync to compare with; pull with force to take the server's, or push with force to keep book.toml's.";

// Status

/**
 * Compares the book directory with the last sync and, when `api` is given, with the server.
 * Read-only: no files are written.
 */
export async function status(api: WorkspaceApi | null, dir: string): Promise<StatusReport> {
  const { settings, state } = await loadBook(dir);
  const locals = await loadLocalChapters(dir, settings);
  const localMeta = localMetadata(settings);
  const coverHash = await readCoverHash(dir, settings);
  const coverChanged = settings.coverImage ? coverHash !== state.coverHash : state.coverHash !== null;
  const localIds = locals.flatMap((local) => (local.entry.id ? [local.entry.id] : []));

  const report: StatusReport = {
    dir: resolve(dir),
    novelId: settings.novelId,
    novelExists: null,
    remoteChecked: false,
    metadataChanged: metadataHash(localMeta) !== state.metadataHash,
    remoteMetadataChanged: null,
    coverChanged,
    orderChanged: state.order ? !sameRelativeOrder(localIds, state.order) : false,
    chapters: [],
  };

  const manuscript = api && settings.novelId ? await getManuscriptOrNull(api, settings.novelId) : null;
  if (api) {
    report.remoteChecked = true;
    report.novelExists = manuscript !== null;
  }

  if (!api || !manuscript) {
    for (const local of locals) {
      const { entry } = local;
      let chapterStatus: ChapterStatusEntry["status"];
      if (local.body === null) chapterStatus = "missing";
      else if (!entry.id) chapterStatus = "new";
      else if (api && settings.novelId) chapterStatus = "remote-deleted";
      else chapterStatus = locallyChanged(local, state) ? "modified" : "unchanged";
      report.chapters.push({ id: entry.id, file: entry.file, title: entry.title, status: chapterStatus });
    }
    const present = new Set(localIds);
    for (const [id, synced] of Object.entries(state.chapters)) {
      if (!present.has(id)) report.chapters.push({ id, file: synced.file, title: synced.title, status: "deleted-locally" });
    }
    return report;
  }

  const remoteMeta = remoteMetadata(manuscript);
  // Changed locally: edited since the last sync (or never synced) and different from the remote. A remote-only
  // change is reported by remoteMetadataChanged alone.
  report.metadataChanged =
    metadataDiff(localMeta, remoteMeta).length > 0 &&
    (state.metadataHash === null || metadataHash(localMeta) !== state.metadataHash);
  report.remoteMetadataChanged = metadataHash(remoteMeta) !== state.metadataHash;

  const remote = byDisplayOrder(await api.listChapters(manuscript.id));
  const remoteById = new Map(remote.map((chapter) => [chapter.chapterId, chapter]));
  const remoteIds = remote.map((chapter) => chapter.chapterId);
  report.orderChanged = !sameRelativeOrder(localIds, remoteIds);

  for (const local of locals) {
    const { entry } = local;
    const base = { id: entry.id, file: entry.file, title: entry.title };
    if (local.body === null) {
      report.chapters.push({ ...base, status: "missing" });
      continue;
    }
    if (!entry.id) {
      report.chapters.push({ ...base, status: "new" });
      continue;
    }
    const remoteChapter = remoteById.get(entry.id);
    if (!remoteChapter) {
      report.chapters.push({ ...base, status: "remote-deleted" });
      continue;
    }
    const synced = state.chapters[entry.id];
    if (!synced) {
      const draft = await api.getDraft(manuscript.id, entry.id);
      const same = hashText(draft.body) === local.hash && draft.title === entry.title;
      report.chapters.push({ ...base, status: same ? "unchanged" : "conflict" });
      continue;
    }
    const localChange = locallyChanged(local, state);
    const remoteChange = remoteChapter.updatedAt !== synced.updatedAt;
    report.chapters.push({
      ...base,
      status: localChange && remoteChange ? "conflict" : localChange ? "modified" : remoteChange ? "remote-changed" : "unchanged",
    });
  }
  const present = new Set(localIds);
  for (const chapter of remote) {
    if (present.has(chapter.chapterId)) continue;
    const synced = state.chapters[chapter.chapterId];
    report.chapters.push({
      id: chapter.chapterId,
      file: synced?.file ?? null,
      title: chapter.title,
      status: synced ? "deleted-locally" : "remote-only",
    });
  }
  return report;
}

// Push

/** Resolves the chapters to publish to their book.toml entries. */
function publishTargets(settings: BookSettings, locals: LocalChapter[], publish: PushOptions["publish"]): Set<ChapterEntry> {
  if (!publish) return new Set();
  if (publish === true) {
    return new Set(locals.filter((local) => (local.body ?? "").trim() !== "").map((local) => local.entry));
  }
  return new Set(publish.map((ref) => findChapter(settings, ref).entry));
}

/**
 * Sends local changes to the server: creates the novel when needed, updates metadata and the cover, creates and
 * saves chapters, renames, deletes (with `prune`), reorders and publishes. State is saved after every step.
 */
export async function push(api: WorkspaceApi, dir: string, options: PushOptions = {}): Promise<PushResult> {
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const { settings, state } = await loadBook(dir);
  const locals = await loadLocalChapters(dir, settings);

  const missing = locals.filter((local) => local.body === null).map((local) => local.entry.file);
  if (missing.length) throw new UsageError(`Chapter file(s) missing: ${missing.join(", ")}.`);
  const targets = publishTargets(settings, locals, options.publish);

  let coverBytes: Uint8Array | null = null;
  if (settings.coverImage) {
    try {
      coverBytes = await readFile(bookPath(dir, settings.coverImage));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new UsageError(`Cover image ${settings.coverImage} does not exist.`);
      }
      throw error;
    }
  }

  const result: PushResult = { novelId: settings.novelId, dryRun, actions: [], skipped: [], conflicts: [] };
  const act = (action: SyncAction) => result.actions.push(action);
  const skip = (item: SkippedItem) => result.skipped.push(item);
  const conflict = (item: ConflictItem) => result.conflicts.push(item);

  let bookDirty = false;
  const persist = async () => {
    if (dryRun) return;
    if (bookDirty) {
      await writeBook(dir, settings);
      bookDirty = false;
    }
    await writeState(dir, state);
  };

  const localMeta = localMetadata(settings);
  const localMetaHash = metadataHash(localMeta);

  // Novel
  let novelId = settings.novelId;
  let remote: Chapter[] = [];
  if (!novelId) {
    act({ kind: "create-novel", title: settings.title });
    if (!dryRun) {
      const created = await api.createManuscript({
        title: localMeta.title,
        synopsis: localMeta.synopsis || null,
        isbn: localMeta.isbn,
        coverUrl: localMeta.coverUrl,
        genres: localMeta.genres,
        tags: localMeta.tags,
        completionStatus: localMeta.completionStatus,
      });
      novelId = created.id;
      settings.novelId = novelId;
      Object.assign(state, emptyState(novelId));
      state.metadataHash = metadataHash(remoteMetadata(created));
      bookDirty = true;
      await persist();
    }
    result.novelId = novelId;
  } else {
    const manuscript = await getManuscriptOrNull(api, novelId);
    if (!manuscript) {
      throw new CliError(`Novel ${novelId} was not found or is not yours. Clear novel_id in book.toml to create it again.`);
    }
    remote = byDisplayOrder(await api.listChapters(novelId));
    const remoteMeta = remoteMetadata(manuscript);
    const fields = metadataDiff(localMeta, remoteMeta);
    if (fields.length === 0) {
      state.metadataHash = metadataHash(remoteMeta);
    } else if (state.metadataHash === null && !force) {
      // No last sync to compare with: neither side can be assumed to be the newer one.
      conflict({ kind: "metadata", reason: UNKNOWN_METADATA_BASE });
    } else if (force || localMetaHash !== state.metadataHash) {
      const remoteChangedToo = metadataHash(remoteMeta) !== state.metadataHash;
      if (remoteChangedToo && !force) {
        conflict({ kind: "metadata", reason: "Metadata changed both locally and remotely; pull, or push with force." });
      } else {
        act({ kind: "update-metadata", fields: [...fields] });
        if (!dryRun) {
          const updated = await api.updateManuscript(novelId, metadataPatch(localMeta, fields));
          state.metadataHash = metadataHash(remoteMetadata(updated));
          await persist();
        }
      }
    } else {
      skip({ kind: "metadata", reason: "Metadata changed remotely; pull to update book.toml." });
    }
  }

  // Cover
  const coverHash = coverBytes ? sha256(coverBytes) : null;
  if (coverBytes && settings.coverImage && (coverHash !== state.coverHash || force)) {
    act({ kind: "upload-cover", file: settings.coverImage });
    if (!dryRun && novelId) {
      await api.setCover(novelId, coverBytes, coverContentType(settings.coverImage)!);
      state.coverHash = coverHash;
      await persist();
    }
  } else if (!coverBytes && state.coverHash !== null) {
    act({ kind: "delete-cover" });
    if (!dryRun && novelId) {
      await api.deleteCover(novelId);
      state.coverHash = null;
      await persist();
    }
  }

  // Chapters
  const remoteById = new Map(remote.map((chapter) => [chapter.chapterId, chapter]));
  const remoteOrder = remote.map((chapter) => chapter.chapterId);
  const remoteOrderBefore = [...remoteOrder];
  /** Records a server response; keeps the synced updatedAt current when it was current before. */
  const adopt = (chapter: Chapter) => {
    const previous = remoteById.get(chapter.chapterId);
    const synced = state.chapters[chapter.chapterId];
    if (synced && previous && synced.updatedAt === previous.updatedAt) synced.updatedAt = chapter.updatedAt;
    remoteById.set(chapter.chapterId, chapter);
  };
  const conflicted = new Set<ChapterEntry>();
  /** Chapters whose remote draft equals the local file after this push (or would, in a dry run). */
  const inSync = new Set<ChapterEntry>();
  const created: string[] = [];
  /** Planned ids for chapters created in a dry run. */
  const idOf = new Map<ChapterEntry, string>();

  for (const local of locals) {
    const { entry } = local;
    const body = local.body!;
    const ref = { file: entry.file, title: entry.title };
    if (!entry.id) {
      act({ kind: "create-chapter", ...ref });
      if (dryRun || !novelId) {
        const planned = `(new:${entry.file})`;
        idOf.set(entry, planned);
        remoteOrder.push(planned);
        created.push(planned);
        inSync.add(entry);
        continue;
      }
      const chapter = await api.createChapter(novelId, { title: entry.title, body });
      entry.id = chapter.chapterId;
      bookDirty = true;
      remoteById.set(chapter.chapterId, chapter);
      remoteOrder.push(chapter.chapterId);
      created.push(chapter.chapterId);
      state.chapters[chapter.chapterId] = syncedEntry(entry.file, body, chapter.title, chapter.updatedAt);
      inSync.add(entry);
      await persist();
      continue;
    }

    const id = entry.id;
    const item = { chapterId: id, ...ref };
    const remoteChapter = remoteById.get(id);
    if (!remoteChapter) {
      skip({
        kind: "chapter",
        ...item,
        reason: "Deleted remotely; pull to drop it from book.toml, or clear its id to create it again.",
      });
      continue;
    }
    const synced = state.chapters[id];
    const localChange = locallyChanged(local, state);
    const remoteChange = !synced || remoteChapter.updatedAt !== synced.updatedAt;
    if (localChange && remoteChange) {
      // Same content on both sides (for example after an interrupted push): adopt it.
      const draft = await api.getDraft(novelId!, id);
      if (hashText(draft.body) === local.hash && draft.title === entry.title) {
        state.chapters[id] = syncedEntry(entry.file, body, draft.title, draft.updatedAt);
        remoteById.set(id, draft);
        inSync.add(entry);
        await persist();
        continue;
      }
    }
    if (synced && synced.file !== entry.file) {
      synced.file = entry.file;
    }
    if (!localChange) {
      if (remoteChange) skip({ kind: "chapter", ...item, reason: "Changed remotely; pull to update the local file." });
      else inSync.add(entry);
      continue;
    }
    if (remoteChange && !force) {
      conflict({ kind: "chapter", ...item, reason: "Changed both locally and remotely; pull, or push with force." });
      conflicted.add(entry);
      continue;
    }
    const bodyChanged = !synced || synced.bodyHash !== local.hash || remoteChange;
    const titleChanged = entry.title !== remoteChapter.title;
    if (!bodyChanged && titleChanged) {
      act({ kind: "rename-chapter", ...item });
      inSync.add(entry);
      if (!dryRun) {
        const renamed = await api.renameChapter(novelId!, id, entry.title);
        remoteById.set(id, renamed);
        state.chapters[id] = syncedEntry(entry.file, body, renamed.title, renamed.updatedAt);
        await persist();
      }
      continue;
    }
    act({ kind: "save-chapter", ...item, ...(titleChanged ? { detail: "title changed" } : {}) });
    if (dryRun) {
      inSync.add(entry);
      continue;
    }
    try {
      const draft = await api.saveDraft(novelId!, id, {
        body,
        ...(titleChanged ? { title: entry.title } : {}),
        ...(force || !synced ? {} : { baseUpdatedAt: synced.updatedAt }),
      });
      remoteById.set(id, draft);
      state.chapters[id] = syncedEntry(entry.file, body, draft.title, draft.updatedAt);
      inSync.add(entry);
      await persist();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        result.actions.pop();
        conflict({ kind: "chapter", ...item, reason: "Changed remotely while saving; pull, or push with force." });
        conflicted.add(entry);
        continue;
      }
      throw error;
    }
  }

  // Remote chapters not in book.toml
  const localIds = new Set(settings.chapters.flatMap((entry) => (entry.id ? [entry.id] : [])));
  for (const id of [...remoteOrder]) {
    if (localIds.has(id) || created.includes(id)) continue;
    const chapter = remoteById.get(id)!;
    const synced = state.chapters[id];
    const item = { chapterId: id, title: chapter.title, ...(synced ? { file: synced.file } : {}) };
    if (!options.prune) {
      skip({
        kind: "chapter",
        ...item,
        reason: synced
          ? "Removed from book.toml; push with prune to delete it remotely."
          : "Exists only remotely; pull to add it, or push with prune to delete it.",
      });
      continue;
    }
    act({ kind: "delete-chapter", ...item });
    if (dryRun) {
      remoteOrder.splice(remoteOrder.indexOf(id), 1);
      continue;
    }
    await api.deleteChapter(novelId!, id);
    remoteOrder.splice(remoteOrder.indexOf(id), 1);
    remoteById.delete(id);
    delete state.chapters[id];
    await persist();
  }

  // Order
  const present = new Set(remoteOrder);
  const localOrder = settings.chapters
    .map((entry) => entry.id ?? idOf.get(entry))
    .filter((id): id is string => id !== undefined && present.has(id));
  const localSet = new Set(localOrder);
  const desired = [...localOrder, ...remoteOrder.filter((id) => !localSet.has(id))];
  let finalOrder: string[] | null = remoteOrder;
  if (!arraysEqual(desired, remoteOrder)) {
    // Chapters created in this push are appended by the server; only their position before an existing chapter
    // is a local order change.
    const createdSet = new Set(created);
    const existing = localOrder.filter((id) => !createdSet.has(id));
    const createdAtEnd = localOrder.slice(existing.length).every((id) => createdSet.has(id));
    const agree = createdAtEnd && sameRelativeOrder(existing, remoteOrderBefore);
    const base = state.order;
    const localOrderChanged = base ? !createdAtEnd || !sameRelativeOrder(existing, base) : !agree;
    const remoteOrderChanged = base ? !sameRelativeOrder(remoteOrderBefore, base) : !agree;
    if (!force && agree) {
      // Both sides already list the chapters in the same order; nothing to send.
    } else if (force || !remoteOrderChanged) {
      act({ kind: "reorder", detail: `${desired.length} chapters` });
      if (!dryRun) {
        for (const chapter of await api.reorderChapters(novelId!, desired)) adopt(chapter);
      }
      finalOrder = desired;
    } else if (localOrderChanged) {
      conflict({ kind: "order", reason: "Chapter order changed both locally and remotely; pull, or push with force." });
      finalOrder = null;
    } else {
      skip({ kind: "order", reason: "Chapter order changed remotely; pull to update book.toml." });
      finalOrder = null;
    }
  }
  if (!dryRun && finalOrder) {
    // On a skip or conflict the last synced order stays, so pull still sees the remote reorder.
    state.order = [...finalOrder];
    await persist();
  }

  // Publish
  for (const entry of settings.chapters) {
    if (!targets.has(entry)) continue;
    const id = entry.id ?? idOf.get(entry);
    const item = { file: entry.file, title: entry.title, ...(id ? { chapterId: id } : {}) };
    if (conflicted.has(entry)) {
      skip({ kind: "publish-chapter", ...item, reason: "Not published: the chapter has a conflict." });
      continue;
    }
    const chapter = entry.id ? remoteById.get(entry.id) : undefined;
    if (entry.id && !chapter) {
      skip({ kind: "publish-chapter", ...item, reason: "Not published: the chapter does not exist remotely." });
      continue;
    }
    if (!inSync.has(entry)) {
      skip({
        kind: "publish-chapter",
        ...item,
        reason: "Not published: the remote draft differs from the local file; pull first.",
      });
      continue;
    }
    if (chapter && chapter.status === "published" && !chapter.hasUnpublishedChanges) {
      skip({ kind: "publish-chapter", ...item, reason: "Already published." });
      continue;
    }
    act({ kind: "publish-chapter", ...item });
    if (!dryRun && entry.id) {
      adopt(await api.publishChapter(novelId!, entry.id));
      await persist();
    }
  }

  await persist();
  return result;
}

// Pull

/**
 * Brings remote changes into the book directory: metadata, chapter text, titles, new chapters, order and remote
 * deletions. Locally modified chapters are not overwritten unless `force`.
 */
export async function pull(api: WorkspaceApi, dir: string, options: PullOptions = {}): Promise<PullResult> {
  const force = options.force ?? false;
  const { settings, state } = await loadBook(dir);
  const novelId = settings.novelId;
  if (!novelId) throw new UsageError("This book has no novel_id yet; push it first, or clone an existing novel.");
  const manuscript = await getManuscriptOrNull(api, novelId);
  if (!manuscript) throw new CliError(`Novel ${novelId} was not found or is not yours.`);
  const remote = byDisplayOrder(await api.listChapters(novelId));
  const locals = await loadLocalChapters(dir, settings);

  const result: PullResult = { novelId, actions: [], skipped: [], conflicts: [] };

  // Metadata
  const localMeta = localMetadata(settings);
  const remoteMeta = remoteMetadata(manuscript);
  const remoteHash = metadataHash(remoteMeta);
  const fields = metadataDiff(localMeta, remoteMeta);
  if (fields.length === 0) {
    state.metadataHash = remoteHash;
  } else if (remoteHash !== state.metadataHash) {
    const localChange = state.metadataHash === null || metadataHash(localMeta) !== state.metadataHash;
    if (localChange && !force) {
      result.conflicts.push({
        kind: "metadata",
        reason:
          state.metadataHash === null
            ? UNKNOWN_METADATA_BASE
            : "Metadata changed both locally and remotely; push with force, or pull with force.",
      });
    } else {
      applyMetadata(settings, remoteMeta);
      state.metadataHash = remoteHash;
      result.actions.push({ kind: "update-local-metadata", fields: [...fields] });
    }
  }

  // Chapters present in both, or deleted remotely
  const remoteById = new Map(remote.map((chapter) => [chapter.chapterId, chapter]));
  const kept: ChapterEntry[] = [];
  for (const local of locals) {
    const { entry } = local;
    if (!entry.id) {
      kept.push(entry);
      continue;
    }
    const id = entry.id;
    const item = { chapterId: id, file: entry.file, title: entry.title };
    const remoteChapter = remoteById.get(id);
    if (!remoteChapter) {
      result.actions.push({ kind: "remove-chapter-entry", ...item, detail: "deleted remotely; the file is kept" });
      delete state.chapters[id];
      continue;
    }
    kept.push(entry);
    const synced = state.chapters[id];
    const remoteChange = !synced || remoteChapter.updatedAt !== synced.updatedAt || local.body === null;
    if (!remoteChange) {
      if (synced.file !== entry.file) synced.file = entry.file;
      continue;
    }
    const draft = await api.getDraft(novelId, id);
    const body = normaliseText(draft.body);
    if (local.body !== null && hashText(body) === local.hash && draft.title === entry.title) {
      state.chapters[id] = syncedEntry(entry.file, body, draft.title, draft.updatedAt);
      continue;
    }
    const localChange = local.body !== null && locallyChanged(local, state);
    if (localChange && !force) {
      result.conflicts.push({
        kind: "chapter",
        ...item,
        reason: "Changed both locally and remotely; push with force, or pull with force.",
      });
      continue;
    }
    if (local.body === null || hashText(body) !== local.hash) {
      await writeTextFile(bookPath(dir, entry.file), body);
      result.actions.push({ kind: "write-chapter", ...item });
    }
    if (draft.title !== entry.title) {
      result.actions.push({ kind: "rename-chapter", ...item, title: draft.title, detail: `was ${entry.title}` });
      entry.title = draft.title;
    }
    state.chapters[id] = syncedEntry(entry.file, body, draft.title, draft.updatedAt);
  }
  settings.chapters = kept;

  // Remote chapters missing locally
  const localIds = new Set(kept.flatMap((entry) => (entry.id ? [entry.id] : [])));
  let added = false;
  for (const chapter of remote) {
    const id = chapter.chapterId;
    if (localIds.has(id)) continue;
    const synced = state.chapters[id];
    if (synced && !force) {
      result.skipped.push({
        kind: "chapter",
        chapterId: id,
        file: synced.file,
        title: chapter.title,
        reason: "Removed from book.toml locally; push with prune to delete it remotely, or pull with force to restore it.",
      });
      continue;
    }
    const draft = await api.getDraft(novelId, id);
    const body = normaliseText(draft.body);
    const file = await newChapterFile(
      dir,
      nextChapterNumber(settings.chapters),
      draft.title,
      settings.chapters.map((entry) => entry.file),
    );
    await writeTextFile(bookPath(dir, file), body);
    settings.chapters.push({ title: draft.title, file, id });
    localIds.add(id);
    state.chapters[id] = syncedEntry(file, body, draft.title, draft.updatedAt);
    result.actions.push({ kind: "add-chapter", chapterId: id, file, title: draft.title });
    added = true;
  }

  // Order
  const remoteIds = remote.map((chapter) => chapter.chapterId);
  const currentIds = settings.chapters.flatMap((entry) => (entry.id ? [entry.id] : []));
  const remoteOrderChanged = !state.order || !sameRelativeOrder(remoteIds, state.order);
  const localOrderChanged = state.order !== undefined && !sameRelativeOrder(currentIds, state.order);
  if (remoteOrderChanged || added) {
    if (localOrderChanged && !force && !sameRelativeOrder(currentIds, remoteIds)) {
      result.conflicts.push({
        kind: "order",
        reason: "Chapter order changed both locally and remotely; push with force, or pull with force.",
      });
    } else {
      const rank = new Map(remoteIds.map((id, index) => [id, index]));
      const slots = settings.chapters
        .map((entry, index) => (entry.id && rank.has(entry.id) ? index : -1))
        .filter((index) => index >= 0);
      const ordered = slots
        .map((index) => settings.chapters[index]!)
        .sort((a, b) => rank.get(a.id!)! - rank.get(b.id!)!);
      const before = currentIds.join("\n");
      const next = [...settings.chapters];
      slots.forEach((slot, n) => {
        next[slot] = ordered[n]!;
      });
      settings.chapters = next;
      if (next.flatMap((entry) => (entry.id ? [entry.id] : [])).join("\n") !== before) {
        result.actions.push({ kind: "reorder", detail: `${slots.length} chapters` });
      }
      state.order = remoteIds;
    }
  }

  await writeBook(dir, settings);
  await writeState(dir, state);
  return result;
}

// Clone

/** Creates a book directory from an existing remote novel (manuscript, chapters, drafts and uploaded cover). */
export async function cloneBook(api: WorkspaceApi, dir: string, novelId: string): Promise<CloneResult> {
  if (await fileExists(bookFilePath(dir))) throw new UsageError(`${bookFilePath(dir)} already exists.`);
  const entries = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  if (entries.includes(CHAPTERS_DIR) || entries.includes(".albedo")) {
    throw new UsageError(`${resolve(dir)} already contains a book (chapters/ or .albedo/); clone into an empty directory.`);
  }

  const manuscript = await getManuscriptOrNull(api, novelId);
  if (!manuscript) throw new CliError(`Novel ${novelId} was not found or is not yours.`);
  const remote = byDisplayOrder(await api.listChapters(manuscript.id));
  await mkdir(join(dir, CHAPTERS_DIR), { recursive: true });

  const meta = remoteMetadata(manuscript);
  const settings: BookSettings = {
    title: meta.title,
    synopsis: meta.synopsis,
    isbn: meta.isbn,
    genres: meta.genres,
    tags: meta.tags,
    completionStatus: meta.completionStatus,
    coverUrl: meta.coverUrl,
    coverImage: null,
    novelId: manuscript.id,
    profile: null,
    chapters: [],
  };
  const state = emptyState(manuscript.id);
  state.metadataHash = metadataHash(meta);

  const cover = await api.getCover(manuscript.id);
  if (cover && cover.bytes.byteLength > 0) {
    const file = `cover${coverExtension(cover.contentType)}`;
    await writeFileAtomic(bookPath(dir, file), cover.bytes);
    settings.coverImage = file;
    state.coverHash = sha256(cover.bytes);
  }

  for (const [index, chapter] of remote.entries()) {
    const draft = await api.getDraft(manuscript.id, chapter.chapterId);
    const body = normaliseText(draft.body);
    const file = await newChapterFile(
      dir,
      index + 1,
      draft.title,
      settings.chapters.map((entry) => entry.file),
    );
    await writeTextFile(bookPath(dir, file), body);
    settings.chapters.push({ title: draft.title, file, id: chapter.chapterId });
    state.chapters[chapter.chapterId] = syncedEntry(file, body, draft.title, draft.updatedAt);
  }
  state.order = remote.map((chapter) => chapter.chapterId);

  validateSettings(settings, dir);
  const written = await writeBook(dir, settings);
  await writeState(dir, state);
  return {
    dir: resolve(dir),
    novelId: manuscript.id,
    settings: written,
    chapterCount: written.chapters.length,
    coverImage: settings.coverImage,
  };
}
