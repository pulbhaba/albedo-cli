import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import { ConflictError } from "../util/index.js";
import {
  addChapter,
  cloneBook,
  initBook,
  normaliseText,
  pull,
  push,
  slugify,
  status,
  type ConflictItem,
  type SkippedItem,
  type StatusReport,
  type SyncAction,
} from "../workspace/index.js";
import type { Context } from "./context.js";
import { list, table } from "./output.js";

function describe(item: { title?: string; file?: string; chapterId?: string }): string {
  const parts = [item.title ? `"${item.title}"` : "", item.file ?? "", item.chapterId ? `[${item.chapterId}]` : ""];
  return parts.filter(Boolean).join(" ");
}

function printActions(ctx: Context, actions: SyncAction[], dryRun = false, conflicts = 0): void {
  if (actions.length === 0) {
    if (conflicts === 0) ctx.out("Nothing to do.");
    return;
  }
  for (const action of actions) {
    const extra = [action.fields?.length ? `(${action.fields.join(", ")})` : "", action.detail ?? ""]
      .filter(Boolean)
      .join(" ");
    ctx.out(`${dryRun ? "would " : ""}${action.kind}  ${[describe(action), extra].filter(Boolean).join(" ")}`.trimEnd());
  }
}

function printSkipped(ctx: Context, skipped: SkippedItem[]): void {
  for (const item of skipped) ctx.err(`skipped ${[item.kind, describe(item)].filter(Boolean).join("  ")}: ${item.reason}`);
}

function failOnConflicts(ctx: Context, conflicts: ConflictItem[], hint: string): void {
  if (conflicts.length === 0) return;
  for (const item of conflicts) ctx.err(`conflict ${[item.kind, describe(item)].filter(Boolean).join("  ")}: ${item.reason}`);
  throw new ConflictError(`${conflicts.length} conflict(s). ${hint}`);
}

function printStatus(ctx: Context, report: StatusReport): void {
  ctx.out(`book     ${report.dir}`);
  ctx.out(
    `novel    ${report.novelId ?? "(not created yet; push creates it)"}${report.novelId && report.novelExists === false ? " (not found remotely)" : ""}`,
  );
  if (!report.remoteChecked) ctx.out("remote   not checked");
  const changes: string[] = [];
  if (report.metadataChanged) changes.push("settings changed locally");
  if (report.remoteMetadataChanged) changes.push("settings changed remotely");
  if (report.coverChanged) changes.push("cover changed");
  if (report.orderChanged) changes.push("chapter order changed");
  ctx.out(`changes  ${changes.length ? changes.join(", ") : "none"}`);
  if (report.chapters.length === 0) {
    ctx.out("No chapters. Add one with `albedo book add-chapter <title>`.");
    return;
  }
  ctx.out("");
  ctx.out(
    table(
      ["STATUS", "FILE", "ID", "TITLE"],
      report.chapters.map((c) => [c.status, c.file ?? "-", c.id ?? "-", c.title]),
    ),
  );
}

export function registerBook(program: Command, ctx: Context): void {
  const book = program
    .command("book")
    .description("Write in a local book directory (book.toml + plain-text chapters) and sync it");

  book
    .command("init")
    .description("Create a new local book directory")
    .argument("[dir]", "book directory", ".")
    .requiredOption("--title <title>", "novel title")
    .option("--synopsis <text>", "synopsis")
    .option("--genre <slug...>", "genre slugs, up to 3")
    .option("--tag <tag...>", "tags, up to 10")
    .action(
      async (dir: string, opts: { title: string; synopsis?: string; genre?: string[]; tag?: string[] }, cmd: Command) => {
        const profile = ctx.globals(cmd).profile;
        await initBook(dir, {
          title: opts.title,
          ...(opts.synopsis !== undefined ? { synopsis: opts.synopsis } : {}),
          ...(opts.genre ? { genres: list(opts.genre)! } : {}),
          ...(opts.tag ? { tags: list(opts.tag)! } : {}),
          ...(profile ? { profile } : {}),
        });
        ctx.out(`Created book "${opts.title}" in ${resolve(dir)}`);
        ctx.err("Next: `albedo book add-chapter <title>`, write the chapter file, then `albedo book push`.");
      },
    );

  book
    .command("clone")
    .description("Download one of your novels into a new local book directory")
    .argument("<novelId>", "novel id")
    .argument("[dir]", "target directory (default: slug of the title)")
    .option("--json", "print JSON")
    .action(async (novelId: string, dir: string | undefined, opts: { json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const target = dir ?? slugify((await api.getManuscript(novelId)).title);
      const result = await cloneBook(api, target, novelId);
      if (opts.json) return ctx.json(result);
      ctx.out(`Cloned "${result.settings.title}" (${result.chapterCount} chapters) into ${result.dir}`);
    });

  book
    .command("status")
    .description("Compare the local book with the remote novel")
    .argument("[dir]", "book directory", ".")
    .option("--offline", "only check local changes")
    .option("--json", "print JSON")
    .action(async (dir: string, opts: { offline?: boolean; json?: boolean }, cmd: Command) => {
      const api = opts.offline ? null : (await ctx.bookApi(cmd, dir)).api;
      const report = await status(api, dir);
      if (opts.json) return ctx.json(report);
      printStatus(ctx, report);
    });

  book
    .command("pull")
    .description("Update the local book from the remote novel")
    .argument("[dir]", "book directory", ".")
    .option("--force", "overwrite locally modified chapters and settings")
    .option("--json", "print JSON")
    .action(async (dir: string, opts: { force?: boolean; json?: boolean }, cmd: Command) => {
      const { api } = await ctx.bookApi(cmd, dir);
      const result = await pull(api, dir, { force: Boolean(opts.force) });
      if (opts.json) ctx.json(result);
      else {
        printActions(ctx, result.actions, false, result.conflicts.length);
        printSkipped(ctx, result.skipped);
      }
      failOnConflicts(ctx, result.conflicts, "Resolve them locally, or pass --force to take the remote version.");
    });

  book
    .command("push")
    .description("Upload local changes: settings, cover, chapters and order")
    .argument("[dir]", "book directory", ".")
    .option("--publish [chapters...]", "publish every chapter, or only the given chapter ids or files")
    .option("--dry-run", "show what would change without changing anything")
    .option("--force", "overwrite remote changes made since the last sync")
    .option("--prune", "DELETE remote chapters that are not listed in book.toml (cannot be undone)")
    .option("--json", "print JSON")
    .addHelpText(
      "after",
      "\nWarning: --prune permanently deletes remote-only chapters. Run with --dry-run first to see what would be deleted.",
    )
    .action(
      async (
        dir: string,
        opts: { publish?: boolean | string[]; dryRun?: boolean; force?: boolean; prune?: boolean; json?: boolean },
        cmd: Command,
      ) => {
        const { api } = await ctx.bookApi(cmd, dir);
        const publish = Array.isArray(opts.publish) && opts.publish.length === 0 ? true : opts.publish;
        const result = await push(api, dir, {
          ...(publish !== undefined ? { publish } : {}),
          dryRun: Boolean(opts.dryRun),
          force: Boolean(opts.force),
          prune: Boolean(opts.prune),
        });
        if (opts.json) ctx.json(result);
        else {
          printActions(ctx, result.actions, result.dryRun, result.conflicts.length);
          printSkipped(ctx, result.skipped);
          if (result.novelId && !result.dryRun) ctx.err(`novel ${result.novelId}`);
        }
        failOnConflicts(
          ctx,
          result.conflicts,
          "Run `albedo book pull` to merge remote changes, or pass --force to overwrite them.",
        );
      },
    );

  book
    .command("add-chapter")
    .description("Add a chapter file and its book.toml entry (local only)")
    .argument("<title>", "chapter title")
    .option("--dir <dir>", "book directory", ".")
    .option("--file <path>", "initial body from a text file")
    .action(async (title: string, opts: { dir: string; file?: string }) => {
      const body = opts.file !== undefined ? normaliseText(await readFile(opts.file, "utf8")) : undefined;
      const result = await addChapter(opts.dir, title, body !== undefined ? { body } : {});
      ctx.out(`Added chapter ${result.index}: "${result.entry.title}" -> ${result.entry.file}`);
    });
}
