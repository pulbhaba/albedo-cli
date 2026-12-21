import { CliError, ExitCode, NotLoggedInError, UsageError, type ExitCodeValue } from "../util/errors.js";
import {
  COVER_CONTENT_TYPES,
  MAX_COVER_BYTES,
  type Chapter,
  type ChapterCreateInput,
  type Cover,
  type Draft,
  type DraftSaveInput,
  type Genre,
  type Manuscript,
  type ManuscriptCreateInput,
  type ManuscriptPage,
  type ManuscriptPatch,
  type Version,
} from "./types.js";

/** An error response of the novels API (`{error, message, field?}`). */
export class ApiError extends CliError {
  readonly status: number;
  readonly code: string;
  readonly field: string | undefined;

  constructor(status: number, code: string, message: string, field?: string) {
    super(`${message}${field ? ` (field: ${field})` : ""} [${status} ${code}]`, exitCodeForStatus(status));
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

function exitCodeForStatus(status: number): ExitCodeValue {
  if (status === 401) return ExitCode.NotLoggedIn;
  if (status === 409) return ExitCode.Conflict;
  return ExitCode.Error;
}

export type TokenGetter = (options?: { forceRefresh?: boolean }) => Promise<string>;

export interface NovelsApiOptions {
  /** Novels API root without a trailing slash, e.g. http://localhost:8000. */
  baseUrl: string;
  /** Returns a bearer token; called with forceRefresh after a 401. */
  getToken: TokenGetter;
  /** Fetch implementation (defaults to the global fetch). */
  fetch?: typeof fetch;
}

interface RequestOptions {
  method?: string;
  json?: unknown;
  body?: Uint8Array;
  contentType?: string;
  accept?: string;
  /** Status codes returned as-is instead of throwing (e.g. 404 for the cover). */
  allow?: number[];
}

const seg = (value: string): string => encodeURIComponent(value);

/** Typed client for the owner-scoped `/manuscripts/**` routes and `GET /genres`. */
export class NovelsApi {
  readonly baseUrl: string;
  private readonly getToken: TokenGetter;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NovelsApiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.getToken = options.getToken;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private async send(path: string, options: RequestOptions, token: string): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: options.accept ?? "application/json",
    };
    let body: RequestInit["body"];
    if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.body !== undefined) {
      headers["content-type"] = options.contentType ?? "application/octet-stream";
      body = options.body;
    }
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, { method: options.method ?? "GET", headers, body });
    } catch (error) {
      throw new CliError(`Cannot reach the novels API at ${this.baseUrl}: ${(error as Error).message}`, undefined, {
        cause: error,
      });
    }
  }

  /** Sends a request, refreshing the token and retrying once on 401. */
  private async raw(path: string, options: RequestOptions = {}): Promise<Response> {
    let response = await this.send(path, options, await this.getToken());
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      response = await this.send(path, options, await this.getToken({ forceRefresh: true }));
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new NotLoggedInError("The novels API rejected the session. Run `albedo login` again.");
      }
    }
    if (!response.ok && !(options.allow ?? []).includes(response.status)) {
      throw await toApiError(response);
    }
    return response;
  }

  private async json<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.raw(path, options);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError(response.status, "invalid_response", "The novels API returned a response that is not JSON.");
    }
  }

  private async noContent(path: string, options: RequestOptions): Promise<void> {
    const response = await this.raw(path, options);
    await response.body?.cancel().catch(() => undefined);
  }

  // Manuscripts

  listManuscripts(params: { limit?: number; offset?: number } = {}): Promise<ManuscriptPage> {
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    const qs = query.toString();
    return this.json(`/manuscripts${qs ? `?${qs}` : ""}`);
  }

  getManuscript(id: string): Promise<Manuscript> {
    return this.json(`/manuscripts/${seg(id)}`);
  }

  createManuscript(input: ManuscriptCreateInput): Promise<Manuscript> {
    return this.json("/manuscripts", { method: "POST", json: input });
  }

  async updateManuscript(id: string, patch: ManuscriptPatch): Promise<Manuscript> {
    const body: Record<string, unknown> = { ...patch };
    delete body.status;
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    if (Object.keys(body).length === 0) throw new UsageError("Nothing to update: give at least one field.");
    return this.json(`/manuscripts/${seg(id)}`, { method: "PATCH", json: body });
  }

  deleteManuscript(id: string): Promise<void> {
    return this.noContent(`/manuscripts/${seg(id)}`, { method: "DELETE" });
  }

  // Cover

  /** The uploaded cover image, or null when the novel has none. */
  async getCover(id: string): Promise<Cover | null> {
    const response = await this.raw(`/manuscripts/${seg(id)}/cover`, { accept: "image/*", allow: [404] });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const contentType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
    return { bytes, contentType };
  }

  async setCover(id: string, bytes: Uint8Array, contentType: string): Promise<Manuscript> {
    const type = contentType.split(";")[0]!.trim().toLowerCase();
    if (!(COVER_CONTENT_TYPES as readonly string[]).includes(type)) {
      throw new UsageError(`Unsupported cover type ${contentType}; use JPEG, PNG or WebP.`);
    }
    if (bytes.byteLength === 0) throw new UsageError("The cover image is empty.");
    if (bytes.byteLength > MAX_COVER_BYTES) throw new UsageError("The cover image is larger than 2 MiB.");
    return this.json(`/manuscripts/${seg(id)}/cover`, { method: "PUT", body: bytes, contentType: type });
  }

  deleteCover(id: string): Promise<void> {
    return this.noContent(`/manuscripts/${seg(id)}/cover`, { method: "DELETE" });
  }

  // Chapters

  async listChapters(novelId: string): Promise<Chapter[]> {
    return (await this.json<{ items: Chapter[] }>(`/manuscripts/${seg(novelId)}/chapters`)).items;
  }

  createChapter(novelId: string, input: ChapterCreateInput = {}): Promise<Chapter> {
    return this.json(`/manuscripts/${seg(novelId)}/chapters`, { method: "POST", json: input });
  }

  async reorderChapters(novelId: string, chapterIds: string[]): Promise<Chapter[]> {
    const page = await this.json<{ items: Chapter[] }>(`/manuscripts/${seg(novelId)}/chapters/order`, {
      method: "PUT",
      json: { chapterIds },
    });
    return page.items;
  }

  getDraft(novelId: string, chapterId: string): Promise<Draft> {
    return this.json(`/manuscripts/${seg(novelId)}/chapters/${seg(chapterId)}`);
  }

  saveDraft(novelId: string, chapterId: string, input: DraftSaveInput): Promise<Draft> {
    const body: DraftSaveInput = { body: input.body };
    if (input.title !== undefined) body.title = input.title;
    if (input.baseUpdatedAt !== undefined) body.baseUpdatedAt = input.baseUpdatedAt;
    return this.json(`/manuscripts/${seg(novelId)}/chapters/${seg(chapterId)}`, { method: "PUT", json: body });
  }

  renameChapter(novelId: string, chapterId: string, title: string): Promise<Chapter> {
    return this.json(`/manuscripts/${seg(novelId)}/chapters/${seg(chapterId)}`, { method: "PATCH", json: { title } });
  }

  deleteChapter(novelId: string, chapterId: string): Promise<void> {
    return this.noContent(`/manuscripts/${seg(novelId)}/chapters/${seg(chapterId)}`, { method: "DELETE" });
  }

  async listVersions(novelId: string, chapterId: string): Promise<Version[]> {
    return (
      await this.json<{ items: Version[] }>(`/manuscripts/${seg(novelId)}/chapters/${seg(chapterId)}/versions`)
    ).items;
  }

  publishChapter(novelId: string, chapterId: string): Promise<Chapter> {
    return this.json(`/manuscripts/${seg(novelId)}/chapters/${seg(chapterId)}/publish`, { method: "POST" });
  }

  unpublishChapter(novelId: string, chapterId: string): Promise<Chapter> {
    return this.json(`/manuscripts/${seg(novelId)}/chapters/${seg(chapterId)}/unpublish`, { method: "POST" });
  }

  // Genres

  async listGenres(): Promise<Genre[]> {
    return (await this.json<{ items: Genre[] }>("/genres")).items;
  }
}

/** Every manuscript of the caller, following the pagination. */
export async function listAllManuscripts(api: Pick<NovelsApi, "listManuscripts">, pageSize = 100): Promise<Manuscript[]> {
  const all: Manuscript[] = [];
  for (let offset = 0; ; ) {
    const page = await api.listManuscripts({ limit: pageSize, offset });
    all.push(...page.items);
    offset += page.items.length;
    if (page.items.length === 0 || offset >= page.total) break;
  }
  return all;
}

async function toApiError(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }
  const code = typeof body.error === "string" ? body.error : `http_${response.status}`;
  let message = typeof body.message === "string" ? body.message : "";
  if (!message) {
    message =
      response.status === 403
        ? "Forbidden: writer operations need the ROLE_EDITOR role"
        : response.status === 404
          ? "Not found (or not one of your novels)"
          : `Request failed with status ${response.status}`;
  }
  const field = typeof body.field === "string" ? body.field : undefined;
  return new ApiError(response.status, code, message, field);
}
