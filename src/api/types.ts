export type NovelStatus = "draft" | "published";
export type ChapterStatus = "draft" | "published";
export type CompletionStatus = "ongoing" | "completed" | "hiatus";
export const COMPLETION_STATUSES: readonly CompletionStatus[] = ["ongoing", "completed", "hiatus"];

/** Set only while an administrator has taken the novel down. */
export interface ModerationState {
  state: "taken_down";
  reason: string;
  at: string;
}

/** Fields shared by every novel view. */
export interface Novel {
  id: string;
  title: string;
  authorId: string;
  authorName: string;
  isbn: string | null;
  status: NovelStatus;
  createdAt: string;
  updatedAt: string;
  synopsis: string;
  coverUrl: string | null;
  coverImageUrl: string | null;
  genres: string[];
  tags: string[];
  completionStatus: CompletionStatus;
  publishedChapterCount: number;
  latestChapterPublishedAt: string | null;
  favoriteCount: number;
}

/** The author's view of a novel (every `/manuscripts` novel response). */
export interface Manuscript extends Novel {
  chapterCount: number;
  draftChapterCount: number;
  moderation: ModerationState | null;
}

export interface ManuscriptPage {
  items: Manuscript[];
  total: number;
  limit: number;
  offset: number;
}

/** Body of `POST /manuscripts`. */
export interface ManuscriptCreateInput {
  title: string;
  isbn?: string | null;
  synopsis?: string | null;
  coverUrl?: string | null;
  genres?: string[];
  tags?: string[];
  completionStatus?: CompletionStatus;
}

/** Body of `PATCH /manuscripts/{id}`: at least one field; `null` clears. */
export interface ManuscriptPatch {
  title?: string;
  isbn?: string | null;
  synopsis?: string | null;
  coverUrl?: string | null;
  genres?: string[] | null;
  tags?: string[] | null;
  completionStatus?: CompletionStatus;
}

/** The author's chapter model. */
export interface Chapter {
  novelId: string;
  chapterId: string;
  title: string;
  displayOrder: number;
  status: ChapterStatus;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  lastPublishedAt: string | null;
  wordCount: number;
  hasUnpublishedChanges: boolean;
  publishedVersion: number | null;
  latestVersion: number;
}

/** The working draft: the chapter model plus `version` and `body`. */
export interface Draft extends Chapter {
  version: number;
  body: string;
}

export interface ChapterCreateInput {
  title?: string;
  body?: string;
}

export interface DraftSaveInput {
  body: string;
  title?: string;
  /** `updatedAt` from the last loaded or saved draft; a stale value returns 409. */
  baseUpdatedAt?: string;
}

export interface Version {
  novelId: string;
  chapterId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface Genre {
  slug: string;
  name: string;
}

export type CoverContentType = "image/jpeg" | "image/png" | "image/webp";
export const COVER_CONTENT_TYPES: readonly CoverContentType[] = ["image/jpeg", "image/png", "image/webp"];
export const MAX_COVER_BYTES = 2 * 1024 * 1024;
export const MAX_BODY_CHARS = 500_000;

export interface Cover {
  bytes: Uint8Array;
  contentType: string;
}
