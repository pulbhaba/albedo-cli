import { ApiError, type Chapter, type Cover, type Draft, type Manuscript, type ManuscriptCreateInput, type ManuscriptPatch } from "../../src/api/index.js";
import { normaliseGenres, normaliseTags, type WorkspaceApi } from "../../src/workspace/index.js";

interface StoredChapter {
  chapter: Chapter;
  body: string;
}

interface StoredNovel {
  manuscript: Manuscript;
  chapters: StoredChapter[];
  cover: Cover | null;
}

/** In-memory novels API with the server rules the sync engine depends on. */
export class FakeNovels implements WorkspaceApi {
  novels = new Map<string, StoredNovel>();
  calls: string[] = [];
  private tick = 0;
  private nextId = 1;

  private now(): string {
    this.tick += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.tick * 1000).toISOString();
  }

  private novel(id: string): StoredNovel {
    const novel = this.novels.get(id);
    if (!novel) throw new ApiError(404, "not_found", "Not found");
    return novel;
  }

  private chapter(novelId: string, chapterId: string): StoredChapter {
    const stored = this.novel(novelId).chapters.find((c) => c.chapter.chapterId === chapterId);
    if (!stored) throw new ApiError(404, "not_found", "Chapter not found");
    return stored;
  }

  private renumber(novel: StoredNovel): void {
    novel.chapters.forEach((stored, index) => {
      stored.chapter.displayOrder = index + 1;
    });
  }

  private draft(stored: StoredChapter): Draft {
    return { ...structuredClone(stored.chapter), version: stored.chapter.latestVersion, body: stored.body };
  }

  async getManuscript(id: string): Promise<Manuscript> {
    this.calls.push(`getManuscript ${id}`);
    return structuredClone(this.novel(id).manuscript);
  }

  async createManuscript(input: ManuscriptCreateInput): Promise<Manuscript> {
    this.calls.push("createManuscript");
    const id = `novel-${this.nextId++}`;
    const now = this.now();
    const manuscript: Manuscript = {
      id,
      title: input.title,
      authorId: "user-1",
      authorName: "Writer",
      isbn: input.isbn?.trim() || null,
      status: "draft",
      createdAt: now,
      updatedAt: now,
      synopsis: (input.synopsis ?? "").trim(),
      coverUrl: input.coverUrl?.trim() || null,
      coverImageUrl: null,
      genres: normaliseGenres(input.genres ?? []),
      tags: normaliseTags(input.tags ?? []),
      completionStatus: input.completionStatus ?? "ongoing",
      publishedChapterCount: 0,
      latestChapterPublishedAt: null,
      favoriteCount: 0,
      chapterCount: 0,
      draftChapterCount: 0,
      moderation: null,
    };
    this.novels.set(id, { manuscript, chapters: [], cover: null });
    return structuredClone(manuscript);
  }

  async updateManuscript(id: string, patch: ManuscriptPatch): Promise<Manuscript> {
    this.calls.push(`updateManuscript ${Object.keys(patch).sort().join(",")}`);
    const m = this.novel(id).manuscript;
    if (patch.title !== undefined) m.title = patch.title;
    if (patch.synopsis !== undefined) m.synopsis = (patch.synopsis ?? "").trim();
    if (patch.isbn !== undefined) m.isbn = patch.isbn?.trim() || null;
    if (patch.coverUrl !== undefined) m.coverUrl = patch.coverUrl?.trim() || null;
    if (patch.genres !== undefined) m.genres = normaliseGenres(patch.genres ?? []);
    if (patch.tags !== undefined) m.tags = normaliseTags(patch.tags ?? []);
    if (patch.completionStatus !== undefined) m.completionStatus = patch.completionStatus;
    m.updatedAt = this.now();
    return structuredClone(m);
  }

  async getCover(id: string): Promise<Cover | null> {
    const cover = this.novel(id).cover;
    return cover ? { bytes: new Uint8Array(cover.bytes), contentType: cover.contentType } : null;
  }

  async setCover(id: string, bytes: Uint8Array, contentType: string): Promise<Manuscript> {
    this.calls.push(`setCover ${contentType}`);
    const novel = this.novel(id);
    novel.cover = { bytes: new Uint8Array(bytes), contentType };
    return structuredClone(novel.manuscript);
  }

  async deleteCover(id: string): Promise<void> {
    this.calls.push("deleteCover");
    this.novel(id).cover = null;
  }

  async listChapters(novelId: string): Promise<Chapter[]> {
    return this.novel(novelId).chapters.map((stored) => structuredClone(stored.chapter));
  }

  async createChapter(novelId: string, input: { title?: string; body?: string } = {}): Promise<Chapter> {
    this.calls.push(`createChapter ${input.title}`);
    const novel = this.novel(novelId);
    const now = this.now();
    const chapter: Chapter = {
      novelId,
      chapterId: `ch-${this.nextId++}`,
      title: input.title ?? "Untitled",
      displayOrder: novel.chapters.length + 1,
      status: "draft",
      createdAt: now,
      updatedAt: now,
      publishedAt: null,
      lastPublishedAt: null,
      wordCount: 0,
      hasUnpublishedChanges: true,
      publishedVersion: null,
      latestVersion: 1,
    };
    novel.chapters.push({ chapter, body: input.body ?? "" });
    return structuredClone(chapter);
  }

  async reorderChapters(novelId: string, chapterIds: string[]): Promise<Chapter[]> {
    this.calls.push(`reorder ${chapterIds.join(",")}`);
    const novel = this.novel(novelId);
    const ids = novel.chapters.map((c) => c.chapter.chapterId);
    if (chapterIds.length !== ids.length || new Set(chapterIds).size !== ids.length || !chapterIds.every((id) => ids.includes(id))) {
      throw new ApiError(400, "validation_error", "chapterIds must list every chapter exactly once", "chapterIds");
    }
    novel.chapters = chapterIds.map((id) => novel.chapters.find((c) => c.chapter.chapterId === id)!);
    this.renumber(novel);
    return this.listChapters(novelId);
  }

  async getDraft(novelId: string, chapterId: string): Promise<Draft> {
    return this.draft(this.chapter(novelId, chapterId));
  }

  async saveDraft(
    novelId: string,
    chapterId: string,
    input: { body: string; title?: string; baseUpdatedAt?: string },
  ): Promise<Draft> {
    this.calls.push(`saveDraft ${chapterId}${input.baseUpdatedAt ? " base" : ""}`);
    const stored = this.chapter(novelId, chapterId);
    if (input.baseUpdatedAt !== undefined && input.baseUpdatedAt !== stored.chapter.updatedAt) {
      throw new ApiError(409, "conflict", "The chapter was changed elsewhere; reload it before saving.");
    }
    if (input.body !== stored.body) {
      stored.body = input.body;
      stored.chapter.hasUnpublishedChanges = true;
    }
    if (input.title !== undefined) stored.chapter.title = input.title;
    stored.chapter.updatedAt = this.now();
    return this.draft(stored);
  }

  async renameChapter(novelId: string, chapterId: string, title: string): Promise<Chapter> {
    this.calls.push(`rename ${chapterId} ${title}`);
    const stored = this.chapter(novelId, chapterId);
    stored.chapter.title = title;
    stored.chapter.updatedAt = this.now();
    return structuredClone(stored.chapter);
  }

  async deleteChapter(novelId: string, chapterId: string): Promise<void> {
    this.calls.push(`delete ${chapterId}`);
    const novel = this.novel(novelId);
    this.chapter(novelId, chapterId);
    novel.chapters = novel.chapters.filter((c) => c.chapter.chapterId !== chapterId);
    this.renumber(novel);
  }

  async publishChapter(novelId: string, chapterId: string): Promise<Chapter> {
    this.calls.push(`publish ${chapterId}`);
    const stored = this.chapter(novelId, chapterId);
    if (!stored.body.trim()) throw new ApiError(400, "validation_error", "Cannot publish an empty chapter");
    const now = this.now();
    Object.assign(stored.chapter, {
      status: "published",
      publishedAt: stored.chapter.publishedAt ?? now,
      lastPublishedAt: now,
      hasUnpublishedChanges: false,
      publishedVersion: stored.chapter.latestVersion,
      updatedAt: now,
    });
    return structuredClone(stored.chapter);
  }

  // Helpers simulating edits made elsewhere (for example in the web editor).

  remoteEdit(novelId: string, chapterId: string, body: string, title?: string): void {
    const stored = this.chapter(novelId, chapterId);
    stored.body = body;
    if (title !== undefined) stored.chapter.title = title;
    stored.chapter.updatedAt = this.now();
  }

  remoteAdd(novelId: string, title: string, body: string): string {
    const novel = this.novel(novelId);
    const now = this.now();
    const chapterId = `ch-${this.nextId++}`;
    novel.chapters.push({
      body,
      chapter: {
        novelId,
        chapterId,
        title,
        displayOrder: novel.chapters.length + 1,
        status: "draft",
        createdAt: now,
        updatedAt: now,
        publishedAt: null,
        lastPublishedAt: null,
        wordCount: 0,
        hasUnpublishedChanges: true,
        publishedVersion: null,
        latestVersion: 1,
      },
    });
    return chapterId;
  }

  remoteReorder(novelId: string, chapterIds: string[]): void {
    const novel = this.novel(novelId);
    novel.chapters = chapterIds.map((id) => novel.chapters.find((c) => c.chapter.chapterId === id)!);
    this.renumber(novel);
  }

  remoteDelete(novelId: string, chapterId: string): void {
    const novel = this.novel(novelId);
    novel.chapters = novel.chapters.filter((c) => c.chapter.chapterId !== chapterId);
    this.renumber(novel);
  }

  bodies(novelId: string): { id: string; title: string; body: string; status: string }[] {
    return this.novel(novelId).chapters.map((c) => ({
      id: c.chapter.chapterId,
      title: c.chapter.title,
      body: c.body,
      status: c.chapter.status,
    }));
  }

  mutations(): string[] {
    return this.calls.filter((call) => !call.startsWith("getManuscript"));
  }
}
