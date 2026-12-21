import { UsageError } from "../util/index.js";
import { COMPLETION_STATUSES, type CompletionStatus } from "../api/index.js";

/** Formats rows as a plain-text table with a header line. */
export function table(headers: string[], rows: (string | number | null | undefined)[][]): string {
  const cells = rows.map((row) => row.map((cell) => (cell === null || cell === undefined ? "" : String(cell))));
  const widths = headers.map((header, i) => Math.max(header.length, ...cells.map((row) => (row[i] ?? "").length)));
  const line = (row: string[]) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd();
  return [line(headers), ...cells.map(line)].join("\n");
}

/** Splits repeated and comma-separated option values into a clean list. */
export function list(values: string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined;
  return values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Validates a --status value. */
export function completionStatus(value: string | undefined): CompletionStatus | undefined {
  if (value === undefined) return undefined;
  if (!(COMPLETION_STATUSES as readonly string[]).includes(value)) {
    throw new UsageError(`--status must be one of ${COMPLETION_STATUSES.join(", ")}.`);
  }
  return value as CompletionStatus;
}

/** Shortens a timestamp to minutes for tables. */
export function when(value: string | null | undefined): string {
  if (!value) return "-";
  return value.replace("T", " ").replace(/:\d\d(\.\d+)?Z$/, "Z");
}
