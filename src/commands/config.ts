import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Command } from "commander";
import { storedCredentials } from "../auth/index.js";
import { configPath, configTemplate } from "../config/index.js";
import { UsageError } from "../util/index.js";
import type { Context } from "./context.js";

export function registerConfig(program: Command, ctx: Context): void {
  const config = program.command("config").description("Create and inspect the configuration file");

  config
    .command("init")
    .description("Write a commented configuration template")
    .option("--force", "overwrite an existing file")
    .action(async (opts: { force?: boolean }, cmd: Command) => {
      const path = configPath({ config: ctx.globals(cmd).config });
      await mkdir(dirname(path), { recursive: true });
      try {
        await writeFile(path, configTemplate(), { encoding: "utf8", flag: opts.force ? "w" : "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new UsageError(`${path} already exists; pass --force to overwrite it.`);
        }
        throw error;
      }
      ctx.out(`Wrote ${path}`);
      ctx.err("Edit auth_base_url and api_base_url, then run `albedo login`.");
    });

  config
    .command("show")
    .description("Show the selected profile (no secrets)")
    .option("--json", "print JSON")
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const profile = await ctx.profile(cmd);
      const loggedIn = (await storedCredentials(profile)) !== null;
      const shown = { ...profile, loggedIn };
      if (opts.json) return ctx.json(shown);
      ctx.out(`profile        ${profile.name}`);
      ctx.out(`config         ${profile.configPath}`);
      ctx.out(`auth_base_url  ${profile.authBaseUrl}`);
      ctx.out(`api_base_url   ${profile.apiBaseUrl}`);
      ctx.out(`client_id      ${profile.clientId}`);
      ctx.out(`scopes         ${profile.scopes}`);
      ctx.out(`callback_port  ${profile.callbackPort === 0 ? "0 (random)" : profile.callbackPort}`);
      ctx.out(`logged in      ${loggedIn ? "yes" : "no"}`);
    });

  config
    .command("path")
    .description("Print the configuration file path")
    .action((_opts: unknown, cmd: Command) => {
      ctx.out(configPath({ config: ctx.globals(cmd).config }));
    });
}
