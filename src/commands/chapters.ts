import { readFile, writeFile } from "node:fs/promises";
import type { Command } from "commander";
import type { Chapter, ChapterCreateInput, DraftSaveInput } from "../api/index.js";
import { UsageError } from "../util/index.js";
import { normaliseText } from "../workspace/index.js";
import type { Context } from "./context.js";
import { table, when } from "./output.js";

async function readBody(file: string): Promise<string> {
  return normaliseText(await readFile(file, "utf8"));
}

/** Quotes a command-line argument for POSIX shells when needed. */
function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function chapterState(chapter: Chapter): string {
  if (chapter.status === "published" && chapter.hasUnpublishedChanges) return "published*";
  return chapter.status;
}

export function registerChapters(program: Command, ctx: Context): void {
  const chapters = program.command("chapters").description("Manage the chapters of one of your novels");

  chapters
    .command("list")
    .description("List chapters in reading order (* = published with unpublished changes)")
    .argument("<novelId>", "novel id")
    .option("--json", "print JSON")
    .action(async (novelId: string, opts: { json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const items = [...(await api.listChapters(novelId))].sort((a, b) => a.displayOrder - b.displayOrder);
      if (opts.json) return ctx.json(items);
      if (items.length === 0) return ctx.out("No chapters yet.");
      ctx.out(
        table(
          ["#", "ID", "STATUS", "WORDS", "UPDATED", "TITLE"],
          items.map((c) => [c.displayOrder, c.chapterId, chapterState(c), c.wordCount, when(c.updatedAt), c.title]),
        ),
      );
    });

  chapters
    .command("show")
    .description("Print a chapter's draft body")
    .argument("<novelId>", "novel id")
    .argument("<chapterId>", "chapter id")
    .option("--out <file>", "write the body to a file instead of stdout")
    .option("--json", "print the draft as JSON")
    .action(async (novelId: string, chapterId: string, opts: { out?: string; json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const draft = await api.getDraft(novelId, chapterId);
      if (opts.out) {
        await writeFile(opts.out, draft.body, "utf8");
        ctx.err(`Wrote "${draft.title}" to ${opts.out} (updatedAt ${draft.updatedAt}).`);
        ctx.err(
          `Save your edits with: albedo chapters save ${shellArg(novelId)} ${shellArg(chapterId)} --file ${shellArg(opts.out)} --base-updated-at ${draft.updatedAt}`,
        );
        if (opts.json) return ctx.json({ ...draft, body: undefined, file: opts.out });
        return;
      }
      if (opts.json) return ctx.json(draft);
      ctx.io.stdout(draft.body.endsWith("\n") || draft.body === "" ? draft.body : `${draft.body}\n`);
    });

  chapters
    .command("create")
    .description("Create a chapter at the end of the novel")
    .argument("<novelId>", "novel id")
    .option("--title <title>", "chapter title")
    .option("--file <path>", "initial body from a text file")
    .option("--json", "print JSON")
    .action(async (novelId: string, opts: { title?: string; file?: string; json?: boolean }, cmd: Command) => {
      const input: ChapterCreateInput = {};
      if (opts.title !== undefined) input.title = opts.title;
      if (opts.file !== undefined) input.body = await readBody(opts.file);
      const { api } = await ctx.api(cmd);
      const chapter = await api.createChapter(novelId, input);
      if (opts.json) return ctx.json(chapter);
      ctx.out(`Created chapter ${chapter.chapterId}: ${chapter.title}`);
    });

  chapters
    .command("save")
    .description(
      "Replace a chapter's draft body with a text file (pass --base-updated-at from `chapters show`, or --force)",
    )
    .argument("<novelId>", "novel id")
    .argument("<chapterId>", "chapter id")
    .requiredOption("--file <path>", "text file with the new body")
    .option("--title <title>", "also change the title")
    .option(
      "--base-updated-at <iso>",
      "updatedAt of the draft you edited (printed by `chapters show --out`); a newer remote edit is a conflict (exit 4)",
    )
    .option("--force", "overwrite without checking for a concurrent change (last writer wins)")
    .option("--json", "print JSON")
    .action(
      async (
        novelId: string,
        chapterId: string,
        opts: { file: string; title?: string; baseUpdatedAt?: string; force?: boolean; json?: boolean },
        cmd: Command,
      ) => {
        if (opts.force && opts.baseUpdatedAt !== undefined) {
          throw new UsageError("Pass either --base-updated-at or --force, not both.");
        }
        if (!opts.force && opts.baseUpdatedAt === undefined) {
          throw new UsageError(
            "Pass --base-updated-at <iso> with the updatedAt of the draft you edited (printed by `albedo chapters show --out <file>`) " +
              "so a newer remote edit is reported as a conflict, or --force to overwrite it (last writer wins).",
          );
        }
        const body = await readBody(opts.file);
        const { api } = await ctx.api(cmd);
        const input: DraftSaveInput = { body };
        if (opts.title !== undefined) input.title = opts.title;
        if (opts.baseUpdatedAt !== undefined) input.baseUpdatedAt = opts.baseUpdatedAt;
        const draft = await api.saveDraft(novelId, chapterId, input);
        if (opts.json) return ctx.json({ ...draft, body: undefined });
        ctx.out(`Saved chapter ${draft.chapterId}: ${draft.title} (${draft.wordCount} words, version ${draft.version})`);
      },
    );

  chapters
    .command("rename")
    .description("Change a chapter title")
    .argument("<novelId>", "novel id")
    .argument("<chapterId>", "chapter id")
    .argument("<title>", "new title")
    .action(async (novelId: string, chapterId: string, title: string, _opts: unknown, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const chapter = await api.renameChapter(novelId, chapterId, title);
      ctx.out(`Renamed chapter ${chapter.chapterId}: ${chapter.title}`);
    });

  chapters
    .command("delete")
    .description("Delete a chapter")
    .argument("<novelId>", "novel id")
    .argument("<chapterId>", "chapter id")
    .option("--yes", "confirm the deletion")
    .action(async (novelId: string, chapterId: string, opts: { yes?: boolean }, cmd: Command) => {
      if (!opts.yes) throw new UsageError(`Deleting chapter ${chapterId} cannot be undone; pass --yes to confirm.`);
      const { api } = await ctx.api(cmd);
      await api.deleteChapter(novelId, chapterId);
      ctx.out(`Deleted chapter ${chapterId}.`);
    });

  for (const [name, verb] of [
    ["publish", "Publish the current draft of a chapter"],
    ["unpublish", "Withdraw a published chapter"],
  ] as const) {
    chapters
      .command(name)
      .description(verb)
      .argument("<novelId>", "novel id")
      .argument("<chapterId>", "chapter id")
      .option("--json", "print JSON")
      .action(async (novelId: string, chapterId: string, opts: { json?: boolean }, cmd: Command) => {
        const { api } = await ctx.api(cmd);
        const chapter =
          name === "publish"
            ? await api.publishChapter(novelId, chapterId)
            : await api.unpublishChapter(novelId, chapterId);
        if (opts.json) return ctx.json(chapter);
        ctx.out(`${name === "publish" ? "Published" : "Unpublished"} chapter ${chapter.chapterId}: ${chapter.title}`);
      });
  }

  chapters
    .command("reorder")
    .description("Set the reading order (list every chapter id once)")
    .argument("<novelId>", "novel id")
    .argument("<chapterIds...>", "chapter ids in the new order")
    .option("--json", "print JSON")
    .action(async (novelId: string, chapterIds: string[], opts: { json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const items = await api.reorderChapters(novelId, chapterIds);
      if (opts.json) return ctx.json(items);
      ctx.out(`Reordered ${items.length} chapters.`);
    });

  chapters
    .command("versions")
    .description("List the saved versions of a chapter")
    .argument("<novelId>", "novel id")
    .argument("<chapterId>", "chapter id")
    .option("--json", "print JSON")
    .action(async (novelId: string, chapterId: string, opts: { json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const versions = await api.listVersions(novelId, chapterId);
      if (opts.json) return ctx.json(versions);
      if (versions.length === 0) return ctx.out("No versions.");
      ctx.out(
        table(
          ["VERSION", "CREATED", "UPDATED", "BY"],
          versions.map((v) => [v.version, when(v.createdAt), when(v.updatedAt), v.createdBy]),
        ),
      );
    });
}
