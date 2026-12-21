import type { Command } from "commander";
import { login, logout, whoami } from "../auth/index.js";
import type { Context } from "./context.js";

export function registerAuth(program: Command, ctx: Context): void {
  program
    .command("login")
    .description("Sign in with the browser (authorization code + PKCE)")
    .option("--no-browser", "only print the sign-in URL")
    .option("--force", "ask the server for a fresh sign-in (switch account)")
    .action(async (opts: { browser: boolean; force?: boolean }, cmd: Command) => {
      const profile = await ctx.profile(cmd);
      const result = await login(profile, {
        openBrowser: opts.browser,
        forceLogin: Boolean(opts.force),
        onUrl: (url, opened) => {
          if (opened) {
            ctx.err("Opened the sign-in page in your browser. If it did not appear, open this URL:");
          } else {
            ctx.err("Open this URL in your browser to sign in:");
          }
          ctx.err(`  ${url}`);
          ctx.err("Waiting for the sign-in to complete...");
        },
      });
      const name = result.claims.name ?? result.claims.sub ?? "unknown";
      ctx.out(`Logged in as ${name} (${result.claims.sub ?? "?"}) on profile ${result.profile}`);
      if (result.missingEditorRole) {
        ctx.err("warning: this account does not have ROLE_EDITOR; novel changes will be refused (403).");
      }
    });

  program
    .command("logout")
    .description("Revoke the session and delete stored credentials")
    .action(async (_opts: unknown, cmd: Command) => {
      const profile = await ctx.profile(cmd);
      const result = await logout(profile);
      if (!result.wasLoggedIn) {
        ctx.out(`Not logged in on profile ${profile.name}.`);
        return;
      }
      ctx.out(`Logged out of profile ${profile.name}.`);
      if (!result.revoked) ctx.err("warning: the server did not confirm the revocation; local credentials were deleted.");
    });

  program
    .command("whoami")
    .description("Show the signed-in account")
    .option("--json", "print JSON")
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const profile = await ctx.profile(cmd);
      const me = await whoami(profile);
      if (opts.json) return ctx.json(me);
      ctx.out(`profile   ${me.profile}`);
      ctx.out(`subject   ${me.subject ?? "-"}`);
      if (me.username && me.username !== me.subject) ctx.out(`username  ${me.username}`);
      ctx.out(`name      ${me.displayName ?? "-"}`);
      if (me.email) ctx.out(`email     ${me.email}`);
      ctx.out(`roles     ${me.roles.join(", ") || "-"}`);
      ctx.out(`editor    ${me.isEditor ? "yes" : "no"}`);
      if (me.tokenExpiresAt) ctx.out(`expires   ${me.tokenExpiresAt}`);
      if (!me.isEditor) ctx.err("warning: ROLE_EDITOR is missing; novel changes will be refused (403).");
    });

  program
    .command("genres")
    .description("List genre slugs for --genre")
    .option("--json", "print JSON")
    .action(async (opts: { json?: boolean }, cmd: Command) => {
      const { api } = await ctx.api(cmd);
      const genres = await api.listGenres();
      if (opts.json) return ctx.json(genres);
      for (const genre of genres) ctx.out(`${genre.slug.padEnd(20)}  ${genre.name}`);
    });
}
