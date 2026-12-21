import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApiError, COMPLETION_STATUSES, type NovelsApi } from "../api/index.js";
import { CliError, ConfigError, ConflictError, NotLoggedInError, UsageError, errorMessage } from "../util/index.js";
import {
  addChapter,
  initBook,
  pull,
  push,
  readBook,
  readChapterText,
  status,
  updateBookSettings,
  writeChapterText,
  type BookSettingsPatch,
  type WorkspaceApi,
} from "../workspace/index.js";

/** The novels API operations the MCP server uses: the sync engine's plus the remote-only ones. */
export type McpApi = WorkspaceApi &
  Pick<NovelsApi, "listManuscripts" | "deleteManuscript" | "listVersions" | "unpublishChapter" | "listGenres">;

export interface McpServerDeps {
  /**
   * Returns an API client for the given profile override (a book's `profile`),
   * or the server's profile when undefined. Called lazily on each tool call
   * that needs the remote, so the server starts without a login.
   */
  api: (profile?: string) => Promise<McpApi>;
  /** The signed-in account for the profile. */
  whoami: (profile?: string) => Promise<unknown>;
  /** Default book directory for book_* tools (the `--book` option); else the working directory. */
  defaultBook?: string;
}

export const SERVER_NAME = "albedo";

/** The package version, read from package.json next to src/ or dist/. */
export function packageVersion(): string {
  try {
    const text = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const version = (JSON.parse(text) as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const SERVER_INSTRUCTIONS = `Albedo writer tools: draft novels in a local book directory and sync them with Albedo.

Book directory (the "book" argument of book_* tools; defaults to the server's --book option or working directory):
- book.toml holds the novel settings (title, synopsis, genres, tags, completion status, cover) and the
  [[chapters]] list; its order is the reading order.
- chapters/*.txt are plain UTF-8 text files, one per chapter, containing only the chapter body (no title, no markup).
- .albedo/state.json is sync state; never edit it.

Typical workflow:
1. book_init (new novel) in an empty directory, or book_pull in an existing book directory.
2. book_add_chapter, then book_write_chapter to write or revise chapter text; book_update_settings for title,
   synopsis, genres (use slugs from list_genres, at most 3), tags (at most 10), chapter titles and order.
3. book_status to review local changes, then book_push to upload them (the first push creates the novel).
4. Publishing makes chapters visible to readers: book_push with publish=true (all chapters with text) or a list of
   chapters, or publish_chapter. Chapters stay private drafts until published.

Conflicts: a push conflict means the chapter or settings changed remotely (for example in the web editor) since the
last sync. Run book_pull to bring in the remote version, or push with force=true to overwrite it. book_pull refuses
to overwrite locally modified chapters unless force=true.

The remote tools (list_novels, read_chapter, save_chapter, ...) work directly on Albedo without a book directory.
Only the logged-in writer's own novels are reachable. If a tool reports that you are not logged in, the user must
run \`albedo login\` in a terminal. Deletions need confirm=true and cannot be undone.`;

const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
const LOCAL_READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const OVERWRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
const LOCAL_WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const LOCAL_OVERWRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const DELETE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

// Shared field schemas

const novelId = z.string().min(1).describe("Novel id (from list_novels, create_novel or book.toml novel_id).");
const chapterId = z.string().min(1).describe("Chapter id (from list_chapters or book.toml).");
const title = z.string().min(1).max(255);
const synopsis = z.string().max(5000);
const isbn = z.string().max(32);
const coverUrl = z.string().max(500).describe("Remote cover image URL (http or https).");
const genres = z.array(z.string()).max(3).describe("Genre slugs from list_genres, at most 3.");
const tags = z.array(z.string().max(30)).max(10).describe("Free-form tags, at most 10, each at most 30 characters.");
const completionStatus = z.enum(COMPLETION_STATUSES as [string, ...string[]]).describe("ongoing, completed or hiatus.");
const confirm = z.literal(true).describe("Must be true: confirms the permanent deletion.");
const book = z
  .string()
  .optional()
  .describe("Book directory (contains book.toml). Defaults to the server's book directory.");
const chapterRef = z
  .union([z.string().min(1), z.number().int().positive()])
  .describe("Chapter id, file path (chapters/001-x.txt) or 1-based position in the reading order.");

type Shape = z.ZodRawShape;

interface ToolConfig<S extends Shape> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
}

function okResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value === undefined ? { ok: true } : value, null, 2) }] };
}

/** Maps any thrown value to an error result with message, code and (for API errors) field and status. */
export function errorResult(error: unknown): CallToolResult {
  const body: { error: { message: string; code: string; field?: string; status?: number } } = {
    error: { message: errorMessage(error), code: "error" },
  };
  if (error instanceof ApiError) {
    body.error.code = error.code;
    body.error.status = error.status;
    if (error.field) body.error.field = error.field;
  } else if (error instanceof NotLoggedInError) {
    body.error.code = "not_logged_in";
  } else if (error instanceof ConflictError) {
    body.error.code = "conflict";
  } else if (error instanceof ConfigError) {
    body.error.code = "config_error";
  } else if (error instanceof UsageError) {
    body.error.code = "invalid_input";
  } else if (!(error instanceof CliError)) {
    body.error.code = "internal_error";
  }
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
}

/** Serialises operations per book directory so concurrent tool calls do not interleave file writes. */
class DirLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(dir) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(dir, tail);
    void tail.then(() => {
      if (this.tails.get(dir) === tail) this.tails.delete(dir);
    });
    return next;
  }
}

const emptyToNull = (value: string | null | undefined): string | null | undefined =>
  value === undefined ? undefined : value === null || value.trim() === "" ? null : value;

/** Builds the MCP server with injectable dependencies (tests use an in-memory API). */
export function createMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: packageVersion() }, { instructions: SERVER_INSTRUCTIONS });
  const lock = new DirLock();

  function register<S extends Shape>(
    name: string,
    config: ToolConfig<S>,
    handler: (args: z.output<z.ZodObject<S>>) => Promise<unknown>,
  ): void {
    const callback = async (args: z.output<z.ZodObject<S>>): Promise<CallToolResult> => {
      try {
        return okResult(await handler(args));
      } catch (error) {
        return errorResult(error);
      }
    };
    server.registerTool(name, config, callback as unknown as Parameters<typeof server.registerTool<S, S>>[2]);
  }

  const bookDir = (dir: string | undefined): string => resolve(dir ?? deps.defaultBook ?? process.cwd());

  /** API client for a book, honouring its book.toml `profile`. */
  async function bookApi(dir: string): Promise<McpApi> {
    const settings = await readBook(dir);
    return deps.api(settings.profile ?? undefined);
  }

  const withBook = <T>(dir: string | undefined, fn: (dir: string) => Promise<T>): Promise<T> => {
    const resolved = bookDir(dir);
    return lock.run(resolved, () => fn(resolved));
  };

  // Account

  register(
    "whoami",
    {
      title: "Who am I",
      description:
        "Shows the logged-in Albedo account (username, display name, roles). Writer tools need the ROLE_EDITOR role.",
      inputSchema: {},
      annotations: READ,
    },
    () => deps.whoami(),
  );

  register(
    "list_genres",
    {
      title: "List genres",
      description: "Lists the genres a novel can have. Use the slug values in create_novel, update_novel and book settings.",
      inputSchema: {},
      annotations: READ,
    },
    async () => (await deps.api()).listGenres(),
  );

  // Novels

  register(
    "list_novels",
    {
      title: "List my novels",
      description: "Lists the logged-in writer's own novels (newest first), with chapter counts and publication state.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Page size (default set by the server)."),
        offset: z.number().int().min(0).optional().describe("Number of novels to skip."),
      },
      annotations: READ,
    },
    async ({ limit, offset }) => (await deps.api()).listManuscripts({ limit, offset }),
  );

  register(
    "get_novel",
    {
      title: "Get novel",
      description: "Returns one of the writer's novels: title, synopsis, genres, tags, status and chapter counts.",
      inputSchema: { novelId },
      annotations: READ,
    },
    async (args) => (await deps.api()).getManuscript(args.novelId),
  );

  register(
    "create_novel",
    {
      title: "Create novel",
      description:
        "Creates a new draft novel on Albedo directly (without a local book). Prefer book_init + book_push to keep the manuscript in local files.",
      inputSchema: {
        title: title.describe("Novel title."),
        synopsis: synopsis.optional().describe("Plain-text synopsis, at most 5000 characters."),
        genres: genres.optional(),
        tags: tags.optional(),
        completionStatus: completionStatus.optional(),
        isbn: isbn.optional().describe("ISBN, at most 32 characters."),
        coverUrl: coverUrl.optional(),
      },
      annotations: WRITE,
    },
    async (args) =>
      (await deps.api()).createManuscript({
        title: args.title,
        synopsis: args.synopsis,
        genres: args.genres,
        tags: args.tags,
        completionStatus: args.completionStatus as (typeof COMPLETION_STATUSES)[number] | undefined,
        isbn: args.isbn,
        coverUrl: args.coverUrl,
      }),
  );

  register(
    "update_novel",
    {
      title: "Update novel",
      description:
        "Changes a novel's settings on Albedo. Give only the fields to change (at least one); null clears isbn, synopsis, coverUrl, genres or tags. If the novel has a local book, change book.toml with book_update_settings instead so the next push does not undo it.",
      inputSchema: {
        novelId,
        title: title.optional().describe("New title."),
        synopsis: synopsis.nullable().optional().describe("New synopsis; null clears it."),
        genres: genres.nullable().optional(),
        tags: tags.nullable().optional(),
        completionStatus: completionStatus.optional(),
        isbn: isbn.nullable().optional().describe("New ISBN; null clears it."),
        coverUrl: coverUrl.nullable().optional(),
      },
      annotations: OVERWRITE,
    },
    async ({ novelId: id, completionStatus: cs, ...patch }) =>
      (await deps.api()).updateManuscript(id, {
        ...patch,
        completionStatus: cs as (typeof COMPLETION_STATUSES)[number] | undefined,
      }),
  );

  register(
    "delete_novel",
    {
      title: "Delete novel",
      description: "Permanently deletes one of the writer's novels with all chapters. Cannot be undone; requires confirm=true.",
      inputSchema: { novelId, confirm },
      annotations: DELETE,
    },
    async (args) => {
      await (await deps.api()).deleteManuscript(args.novelId);
      return { deleted: true, novelId: args.novelId };
    },
  );

  // Chapters

  register(
    "list_chapters",
    {
      title: "List chapters",
      description: "Lists a novel's chapters in reading order, with status (draft or published) and word counts.",
      inputSchema: { novelId },
      annotations: READ,
    },
    async (args) => (await deps.api()).listChapters(args.novelId),
  );

  register(
    "read_chapter",
    {
      title: "Read chapter",
      description:
        "Returns a chapter's working draft: title, plain-text body and updatedAt (pass updatedAt as baseUpdatedAt to save_chapter to detect conflicting edits).",
      inputSchema: { novelId, chapterId },
      annotations: READ,
    },
    async (args) => (await deps.api()).getDraft(args.novelId, args.chapterId),
  );

  register(
    "create_chapter",
    {
      title: "Create chapter",
      description: "Adds a new draft chapter at the end of a novel on Albedo. The body is plain text.",
      inputSchema: {
        novelId,
        title: title.optional().describe("Chapter title."),
        body: z.string().max(500_000).optional().describe("Plain-text chapter body, at most 500000 characters."),
      },
      annotations: WRITE,
    },
    async (args) => (await deps.api()).createChapter(args.novelId, { title: args.title, body: args.body }),
  );

  register(
    "save_chapter",
    {
      title: "Save chapter",
      description:
        "Replaces a chapter's draft body (and optionally its title) on Albedo. Pass baseUpdatedAt (the updatedAt read_chapter returned) so a newer remote edit is reported as a conflict instead of being overwritten; without baseUpdatedAt the save overwrites whatever is on the server (last writer wins). Published readers see the change only after publish_chapter.",
      inputSchema: {
        novelId,
        chapterId,
        body: z.string().max(500_000).describe("The full plain-text chapter body."),
        title: title.optional().describe("New chapter title."),
        baseUpdatedAt: z.string().optional().describe(
          "updatedAt of the draft you edited, for conflict detection. Omit only to overwrite unconditionally (last writer wins).",
        ),
      },
      annotations: OVERWRITE,
    },
    async (args) =>
      (await deps.api()).saveDraft(args.novelId, args.chapterId, {
        body: args.body,
        title: args.title,
        baseUpdatedAt: args.baseUpdatedAt,
      }),
  );

  register(
    "rename_chapter",
    {
      title: "Rename chapter",
      description: "Changes a chapter's title on Albedo.",
      inputSchema: { novelId, chapterId, title: title.describe("New chapter title.") },
      annotations: OVERWRITE,
    },
    async (args) => (await deps.api()).renameChapter(args.novelId, args.chapterId, args.title),
  );

  register(
    "delete_chapter",
    {
      title: "Delete chapter",
      description: "Permanently deletes a chapter from a novel. Cannot be undone; requires confirm=true.",
      inputSchema: { novelId, chapterId, confirm },
      annotations: DELETE,
    },
    async (args) => {
      await (await deps.api()).deleteChapter(args.novelId, args.chapterId);
      return { deleted: true, novelId: args.novelId, chapterId: args.chapterId };
    },
  );

  register(
    "publish_chapter",
    {
      title: "Publish chapter",
      description: "Publishes the chapter's current draft so readers can see it. The chapter must have text.",
      inputSchema: { novelId, chapterId },
      annotations: WRITE,
    },
    async (args) => (await deps.api()).publishChapter(args.novelId, args.chapterId),
  );

  register(
    "unpublish_chapter",
    {
      title: "Unpublish chapter",
      description: "Hides a published chapter from readers again; the draft is kept.",
      inputSchema: { novelId, chapterId },
      annotations: OVERWRITE,
    },
    async (args) => (await deps.api()).unpublishChapter(args.novelId, args.chapterId),
  );

  register(
    "reorder_chapters",
    {
      title: "Reorder chapters",
      description: "Sets the reading order of a novel's chapters. List every chapter id exactly once, in the new order.",
      inputSchema: { novelId, chapterIds: z.array(z.string().min(1)).min(1).describe("All chapter ids in reading order.") },
      annotations: OVERWRITE,
    },
    async (args) => (await deps.api()).reorderChapters(args.novelId, args.chapterIds),
  );

  register(
    "list_chapter_versions",
    {
      title: "List chapter versions",
      description: "Lists the saved versions of a chapter (version number and timestamps).",
      inputSchema: { novelId, chapterId },
      annotations: READ,
    },
    async (args) => (await deps.api()).listVersions(args.novelId, args.chapterId),
  );

  // Local book

  register(
    "book_init",
    {
      title: "Create local book",
      description:
        "Creates a new book directory with book.toml and chapters/. Nothing is sent to Albedo until book_push, which creates the novel.",
      inputSchema: {
        book,
        title: title.describe("Novel title."),
        synopsis: synopsis.optional().describe("Plain-text synopsis."),
        genres: genres.optional(),
        tags: tags.optional(),
      },
      annotations: LOCAL_WRITE,
    },
    (args) =>
      withBook(args.book, async (dir) => {
        const settings = await initBook(dir, {
          title: args.title,
          synopsis: args.synopsis,
          genres: args.genres,
          tags: args.tags,
        });
        return { dir, settings };
      }),
  );

  register(
    "book_status",
    {
      title: "Book status",
      description:
        "Compares the local book with its last sync and with Albedo: per chapter new, modified, unchanged, remote-changed, conflict, deleted-locally, remote-only, remote-deleted or missing; plus settings, cover and order changes. offline=true skips the remote check.",
      inputSchema: { book, offline: z.boolean().optional().describe("Only compare with the last sync; no network.") },
      annotations: READ,
    },
    (args) => withBook(args.book, async (dir) => status(args.offline ? null : await bookApi(dir), dir)),
  );

  register(
    "book_pull",
    {
      title: "Pull book",
      description:
        "Updates the local book from Albedo: settings, chapter texts, titles and order, and new remote chapters. Locally modified chapters are kept and reported as conflicts unless force=true.",
      inputSchema: { book, force: z.boolean().optional().describe("Overwrite local changes with the remote version.") },
      annotations: LOCAL_OVERWRITE,
    },
    (args) => withBook(args.book, async (dir) => pull(await bookApi(dir), dir, { force: args.force })),
  );

  register(
    "book_push",
    {
      title: "Push book",
      description:
        "Uploads the local book to Albedo: creates the novel on the first push, updates settings and cover, creates and saves changed chapters, renames and reorders. Chapters changed remotely since the last sync are reported as conflicts and skipped unless force=true. publish=true publishes every chapter with text; a list publishes only those chapters (ids or files). dryRun=true only reports the plan. prune=true deletes remote chapters that are not in book.toml.",
      inputSchema: {
        book,
        publish: z
          .union([z.boolean(), z.array(z.string().min(1))])
          .optional()
          .describe("true for all chapters with text, or a list of chapter ids or files to publish."),
        dryRun: z.boolean().optional().describe("Report what would change without changing anything."),
        force: z.boolean().optional().describe("Overwrite remote changes."),
        prune: z.boolean().optional().describe("Delete remote chapters missing from book.toml."),
      },
      annotations: OVERWRITE,
    },
    (args) =>
      withBook(args.book, async (dir) =>
        push(await bookApi(dir), dir, {
          publish: args.publish,
          dryRun: args.dryRun,
          force: args.force,
          prune: args.prune,
        }),
      ),
  );

  register(
    "book_add_chapter",
    {
      title: "Add chapter to book",
      description:
        "Adds a chapter at the end of the local book: a new numbered chapters/NNN-title.txt file and a book.toml entry. Local only; book_push uploads it.",
      inputSchema: {
        book,
        title: title.describe("Chapter title."),
        body: z.string().max(500_000).optional().describe("Initial plain-text body."),
      },
      annotations: LOCAL_WRITE,
    },
    (args) =>
      withBook(args.book, async (dir) => {
        const { entry, index } = await addChapter(dir, args.title, { body: args.body });
        return { dir, index, chapter: entry };
      }),
  );

  register(
    "book_read_chapter",
    {
      title: "Read book chapter",
      description: "Returns a local chapter's plain text with its title, file, id and position.",
      inputSchema: { book, chapter: chapterRef },
      annotations: LOCAL_READ,
    },
    (args) =>
      withBook(args.book, async (dir) => {
        const { entry, index, text } = await readChapterText(dir, args.chapter);
        return { index, title: entry.title, file: entry.file, id: entry.id, text };
      }),
  );

  register(
    "book_write_chapter",
    {
      title: "Write book chapter",
      description:
        "Replaces a local chapter's entire text (plain UTF-8, body only, no title heading). Local only; book_push uploads it.",
      inputSchema: {
        book,
        chapter: chapterRef,
        text: z.string().max(500_000).describe("The full new chapter text."),
      },
      annotations: LOCAL_OVERWRITE,
    },
    (args) =>
      withBook(args.book, async (dir) => {
        const { entry, index, text } = await writeChapterText(dir, args.chapter, args.text);
        return { index, title: entry.title, file: entry.file, id: entry.id, characters: text.length };
      }),
  );

  register(
    "book_read_settings",
    {
      title: "Read book settings",
      description: "Returns the local book.toml: novel settings and the chapter list in reading order.",
      inputSchema: { book },
      annotations: LOCAL_READ,
    },
    (args) => withBook(args.book, async (dir) => ({ dir, ...(await readBook(dir)) })),
  );

  register(
    "book_update_settings",
    {
      title: "Update book settings",
      description:
        "Changes book.toml: novel settings, chapter titles and reading order. Give only what changes; an empty string clears isbn, coverUrl or coverImage. Local only; book_push uploads it.",
      inputSchema: {
        book,
        title: title.optional().describe("Novel title."),
        synopsis: synopsis.optional().describe("Plain-text synopsis; empty clears it."),
        isbn: isbn.nullable().optional().describe("ISBN; empty or null clears it."),
        genres: genres.optional(),
        tags: tags.optional(),
        completionStatus: completionStatus.optional(),
        coverUrl: coverUrl.nullable().optional(),
        coverImage: z
          .string()
          .nullable()
          .optional()
          .describe("Local cover image path relative to the book (jpg, png or webp, at most 2 MiB); empty clears it."),
        chapterTitles: z
          .record(z.string(), title)
          .optional()
          .describe("New chapter titles keyed by chapter id, file or 1-based position."),
        chapterOrder: z
          .array(z.string().min(1))
          .optional()
          .describe("New reading order: every chapter exactly once, by id, file or 1-based position."),
      },
      annotations: LOCAL_OVERWRITE,
    },
    (args) =>
      withBook(args.book, async (dir) => {
        const patch: BookSettingsPatch = {
          title: args.title,
          synopsis: args.synopsis,
          isbn: emptyToNull(args.isbn),
          genres: args.genres,
          tags: args.tags,
          completionStatus: args.completionStatus as BookSettingsPatch["completionStatus"],
          coverUrl: emptyToNull(args.coverUrl),
          coverImage: emptyToNull(args.coverImage),
          chapterTitles: args.chapterTitles,
          chapterOrder: args.chapterOrder,
        };
        return { dir, ...(await updateBookSettings(dir, patch)) };
      }),
  );

  return server;
}
