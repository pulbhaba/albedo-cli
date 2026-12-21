import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { listAllManuscripts, type Manuscript, type ManuscriptCreateInput, type ManuscriptPatch } from "../api/index.js";
import { UsageError } from "../util/index.js";
import { normaliseText } from "../workspace/index.js";
import type { Context } from "./context.js";
import { completionStatus, list, table, when } from "./output.js";

interface NovelFlags {
  title?: string;
  synopsis?: string;
  synopsisFile?: string;
  genre?: string[];
  tag?: string[];
  status?: string;
  isbn?: string;
  coverUrl?: string;
  clearIsbn?: boolean;
  clearCoverUrl?: boolean;
  json?: boolean;
}

function addNovelFlags(cmd: Command): Command {
  return cmd
    .option("--synopsis <text>", "synopsis text")
    .option("--synopsis-file <file>", "read the synopsis from a text file")
    .option("--genre <slug...>", "genre slugs, up to 3 (see `albedo genres`)")
    .option("--tag <tag...>", "tags, up to 10")
    .option("--status <status>", "completion status: ongoing, completed or hiatus")
    .option("--isbn <isbn>", "ISBN")
    .option("--cover-url <url>", "remote cover image URL (http or https)")
    .option("--json", "print JSON");
}

async function synopsis(flags: NovelFlags): Promise<string | undefined> {
  if (flags.synopsis !== undefined && flags.synopsisFile !== undefined) {
    throw new UsageError("Use either --synopsis or --synopsis-file, not both.");
  }
  if (flags.synopsisFile !== undefined) return normaliseText(await readFile(flags.synopsisFile, "utf8")).trim();
  return flags.synopsis;
}

/** Prints the main fields of a manuscript. */
export function printNovel(ctx: Context, novel: Manuscript): void {
  ctx.out(`id          ${novel.id}`);
  ctx.out(`title       ${novel.title}`);
  ctx.out(`status      ${novel.status}${novel.moderation ? ` (taken down: ${novel.moderation.reason})` : ""}`);
  ctx.out(`completion  ${novel.completionStatus}`);
  ctx.out(`genres      ${novel.genres.join(", ") || "-"}`);
  ctx.out(`tags        ${novel.tags.join(", ") || "-"}`);
  ctx.out(`isbn        ${novel.isbn ?? "-"}`);
  ctx.out(`cover       ${novel.coverImageUrl ?? novel.coverUrl ?? "-"}`);
  ctx.out(`chapters    ${novel.chapterCount} (${novel.publishedChapterCount} published, ${novel.draftChapterCount} draft)`);
  ctx.out(`updated     ${novel.updatedAt}`);
  if (novel.synopsis) {
    ctx.out("");
    ctx.out(novel.synopsis);
  }
}

export function registerNovels(program: Command, ctx: Context): void {
  const novels = program.command("novels").description("Manage your novels (manuscripts)");

  novels
    .command("list")
    .description("List your novels")
    .option("--all", "fetch every page instead of the first 100")
    .option("--json", "print JSON")
    .action(async (opts: { all?: boolean; json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      let items: Manuscript[];
      let total: number;
      if (opts.all) {
        items = await listAllManuscripts(api);
        total = items.length;
      } else {
        const page = await api.listManuscripts({ limit: 100, offset: 0 });
        items = page.items;
        total = page.total;
      }
      if (opts.json) return ctx.json(items);
      if (items.length === 0) return ctx.out("No novels yet. Create one with `albedo novels create --title <title>`.");
      ctx.out(
        table(
          ["ID", "STATUS", "CHAPTERS", "UPDATED", "TITLE"],
          items.map((n) => [n.id, n.status, `${n.publishedChapterCount}/${n.chapterCount}`, when(n.updatedAt), n.title]),
        ),
      );
      if (total > items.length) ctx.err(`Showing ${items.length} of ${total}; pass --all for the rest.`);
    });

  novels
    .command("show")
    .description("Show one of your novels")
    .argument("<id>", "novel id")
    .option("--json", "print JSON")
    .action(async (id: string, opts: { json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const novel = await api.getManuscript(id);
      if (opts.json) return ctx.json(novel);
      printNovel(ctx, novel);
    });

  addNovelFlags(
    novels.command("create").description("Create a novel").requiredOption("--title <title>", "novel title"),
  ).action(async (opts: NovelFlags, cmd: Command) => {
    const input: ManuscriptCreateInput = { title: opts.title! };
    const text = await synopsis(opts);
    if (text !== undefined) input.synopsis = text;
    const genres = list(opts.genre);
    if (genres) input.genres = genres;
    const tags = list(opts.tag);
    if (tags) input.tags = tags;
    const status = completionStatus(opts.status);
    if (status) input.completionStatus = status;
    if (opts.isbn !== undefined) input.isbn = opts.isbn;
    if (opts.coverUrl !== undefined) input.coverUrl = opts.coverUrl;
    const { api } = await ctx.api(cmd);
    const novel = await api.createManuscript(input);
    if (opts.json) return ctx.json(novel);
    ctx.out(`Created novel ${novel.id}: ${novel.title}`);
  });

  addNovelFlags(
    novels
      .command("update")
      .description("Update a novel's details (only the given fields change)")
      .argument("<id>", "novel id")
      .option("--title <title>", "novel title")
      .option("--clear-isbn", "remove the ISBN")
      .option("--clear-cover-url", "remove the remote cover URL"),
  ).action(async (id: string, opts: NovelFlags, cmd: Command) => {
    const patch: ManuscriptPatch = {};
    if (opts.title !== undefined) patch.title = opts.title;
    const text = await synopsis(opts);
    if (text !== undefined) patch.synopsis = text;
    const genres = list(opts.genre);
    if (genres) patch.genres = genres;
    const tags = list(opts.tag);
    if (tags) patch.tags = tags;
    const status = completionStatus(opts.status);
    if (status) patch.completionStatus = status;
    if (opts.isbn !== undefined && opts.clearIsbn) throw new UsageError("Use either --isbn or --clear-isbn.");
    if (opts.coverUrl !== undefined && opts.clearCoverUrl) {
      throw new UsageError("Use either --cover-url or --clear-cover-url.");
    }
    if (opts.isbn !== undefined) patch.isbn = opts.isbn;
    if (opts.clearIsbn) patch.isbn = null;
    if (opts.coverUrl !== undefined) patch.coverUrl = opts.coverUrl;
    if (opts.clearCoverUrl) patch.coverUrl = null;
    if (Object.keys(patch).length === 0) throw new UsageError("Nothing to update: pass at least one field option.");
    const { api } = await ctx.api(cmd);
    const novel = await api.updateManuscript(id, patch);
    if (opts.json) return ctx.json(novel);
    ctx.out(`Updated novel ${novel.id}: ${Object.keys(patch).join(", ")}`);
  });

  novels
    .command("delete")
    .description("Delete a novel and all of its chapters")
    .argument("<id>", "novel id")
    .option("--yes", "confirm the deletion")
    .action(async (id: string, opts: { yes?: boolean }, cmd: Command) => {
      if (!opts.yes) throw new UsageError(`Deleting novel ${id} cannot be undone; pass --yes to confirm.`);
      const { api } = await ctx.api(cmd);
      await api.deleteManuscript(id);
      ctx.out(`Deleted novel ${id}.`);
    });
}
