/** Process exit codes used by the command-line tool. */
export const ExitCode = {
  Ok: 0,
  Error: 1,
  Usage: 2,
  NotLoggedIn: 3,
  Conflict: 4,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

/** Base error carrying the exit code the command-line tool should use. */
export class CliError extends Error {
  readonly exitCode: ExitCodeValue;

  constructor(message: string, exitCode: ExitCodeValue = ExitCode.Error, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

/** Invalid arguments or input supplied by the user. */
export class UsageError extends CliError {
  constructor(message: string) {
    super(message, ExitCode.Usage);
    this.name = "UsageError";
  }
}

/** Configuration file missing, unreadable or invalid. */
export class ConfigError extends CliError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, ExitCode.Error, options);
    this.name = "ConfigError";
  }
}

/** No usable credentials for the selected profile. */
export class NotLoggedInError extends CliError {
  constructor(message = "Not logged in. Run `albedo login` first.", options?: { cause?: unknown }) {
    super(message, ExitCode.NotLoggedIn, options);
    this.name = "NotLoggedInError";
  }
}

/** A remote or local change conflicts with the requested operation. */
export class ConflictError extends CliError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, ExitCode.Conflict, options);
    this.name = "ConflictError";
  }
}

/** Maps any thrown value to a process exit code. */
export function exitCodeFor(error: unknown): ExitCodeValue {
  if (error instanceof CliError) return error.exitCode;
  if (error && typeof error === "object" && "exitCode" in error) {
    const code = (error as { exitCode: unknown }).exitCode;
    if (code === 0 || code === 1 || code === 2 || code === 3 || code === 4) return code;
  }
  return ExitCode.Error;
}

/** Returns a readable message for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
