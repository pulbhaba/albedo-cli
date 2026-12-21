import { Command, CommanderError } from "commander";
import { ExitCode, errorMessage, exitCodeFor, type ExitCodeValue } from "../util/index.js";
import { registerAuth } from "./auth.js";
import { registerBook } from "./book.js";
import { registerChapters } from "./chapters.js";
import { registerConfig } from "./config.js";
import { createContext, type Deps, type Io } from "./context.js";
import { registerCover } from "./cover.js";
import { registerMcp } from "./mcp.js";
import { registerNovels } from "./novels.js";
import { packageVersion } from "./version.js";

export const processIo: Io = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

/** Builds the `albedo` program. Commander exits are turned into thrown errors (see runCli). */
export function buildProgram(io: Io = processIo, deps: Deps = {}): Command {
  const ctx = createContext(io, deps);
  const program = new Command("albedo")
    .description("Write Albedo novels in local plain-text files and sync them with your account.")
    .version(packageVersion(), "-v, --version", "print the version")
    .option("--config <file>", "configuration file (default: $ALBEDO_CONFIG or ~/.config/albedo/config.toml)")
    .option("--profile <name>", "configuration profile (default: $ALBEDO_PROFILE or default_profile)")
    .showHelpAfterError("(run with --help for usage)")
    .configureOutput({
      writeOut: (text) => io.stdout(text),
      writeErr: (text) => io.stderr(text),
    })
    .addHelpText(
      "after",
      `
Exit codes: 0 ok, 1 error, 2 usage, 3 not logged in, 4 conflict.

Getting started:
  albedo config init         write ~/.config/albedo/config.toml, then edit the URLs
  albedo login               sign in with the browser
  albedo book init my-novel --title "My Novel"
  albedo book add-chapter "The Beginning" --dir my-novel
  albedo book push my-novel`,
    );

  registerConfig(program, ctx);
  registerAuth(program, ctx);
  registerNovels(program, ctx);
  registerChapters(program, ctx);
  registerCover(program, ctx);
  registerBook(program, ctx);
  registerMcp(program, ctx);

  const configure = (cmd: Command): void => {
    cmd.exitOverride();
    cmd.configureOutput({ writeOut: (text) => io.stdout(text), writeErr: (text) => io.stderr(text) });
    cmd.showHelpAfterError("(run with --help for usage)");
    for (const sub of cmd.commands) configure(sub);
  };
  configure(program);
  return program;
}

/** Runs the program with user arguments and returns the exit code. Never calls process.exit. */
export async function runCli(argv: string[], io: Io = processIo, deps: Deps = {}): Promise<ExitCodeValue> {
  const program = buildProgram(io, deps);
  try {
    await program.parseAsync(argv, { from: "user" });
    return ExitCode.Ok;
  } catch (error) {
    if (error instanceof CommanderError) {
      // Commander already printed the message or help text.
      return error.exitCode === 0 ? ExitCode.Ok : ExitCode.Usage;
    }
    io.stderr(`error: ${errorMessage(error)}\n`);
    return exitCodeFor(error);
  }
}
