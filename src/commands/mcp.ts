import type { Command } from "commander";
import type { Context } from "./context.js";

type RunMcpServer = (opts: { config?: string; profile?: string; book?: string }) => Promise<void>;

export function registerMcp(program: Command, ctx: Context): void {
  program
    .command("mcp")
    .description("Run the MCP server on stdio for AI agents (uses the stored login)")
    .option("--book <dir>", "default local book directory for the book_* tools")
    .action(async (opts: { book?: string }, cmd: Command) => {
      const { config, profile } = ctx.globals(cmd);
      // Resolved at runtime so this module does not depend on the server at build time.
      const modulePath: string = "../mcp/index.js";
      const mod = (await import(modulePath)) as { runMcpServer: RunMcpServer };
      await mod.runMcpServer({
        ...(config ? { config } : {}),
        ...(profile ? { profile } : {}),
        ...(opts.book ? { book: opts.book } : {}),
      });
    });
}
