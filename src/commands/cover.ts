import { readFile, writeFile } from "node:fs/promises";
import type { Command } from "commander";
import { MAX_COVER_BYTES } from "../api/index.js";
import { CliError, UsageError } from "../util/index.js";
import { coverContentType } from "../workspace/index.js";
import type { Context } from "./context.js";

export function registerCover(program: Command, ctx: Context): void {
  const cover = program.command("cover").description("Manage a novel's uploaded cover image");

  cover
    .command("set")
    .description("Upload a cover image (.jpg, .jpeg, .png or .webp, at most 2 MiB)")
    .argument("<novelId>", "novel id")
    .argument("<image>", "image file")
    .action(async (novelId: string, image: string, _opts: unknown, cmd: Command) => {
      const contentType = coverContentType(image);
      if (!contentType) throw new UsageError(`${image}: the cover must be a .jpg, .jpeg, .png or .webp file.`);
      const bytes = new Uint8Array(await readFile(image));
      if (bytes.byteLength > MAX_COVER_BYTES) throw new UsageError(`${image} is larger than 2 MiB.`);
      const { api } = await ctx.api(cmd);
      await api.setCover(novelId, bytes, contentType);
      ctx.out(`Uploaded cover for novel ${novelId} (${contentType}, ${bytes.byteLength} bytes).`);
    });

  cover
    .command("get")
    .description("Download the uploaded cover image")
    .argument("<novelId>", "novel id")
    .argument("<out>", "file to write")
    .action(async (novelId: string, out: string, _opts: unknown, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const result = await api.getCover(novelId);
      if (!result) throw new CliError(`Novel ${novelId} has no uploaded cover.`);
      await writeFile(out, result.bytes);
      ctx.out(`Wrote ${out} (${result.contentType}, ${result.bytes.byteLength} bytes).`);
    });

  cover
    .command("remove")
    .description("Delete the uploaded cover image")
    .argument("<novelId>", "novel id")
    .action(async (novelId: string, _opts: unknown, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      await api.deleteCover(novelId);
      ctx.out(`Removed cover of novel ${novelId}.`);
    });
}
