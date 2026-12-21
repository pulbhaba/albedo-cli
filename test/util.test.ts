import { describe, expect, it } from "vitest";
import {
  ConflictError,
  ExitCode,
  NotLoggedInError,
  UsageError,
  browserCommand,
  exitCodeFor,
  sha256,
} from "../src/util/index.js";

describe("util", () => {
  it("maps errors to exit codes", () => {
    expect(exitCodeFor(new UsageError("x"))).toBe(ExitCode.Usage);
    expect(exitCodeFor(new NotLoggedInError())).toBe(ExitCode.NotLoggedIn);
    expect(exitCodeFor(new ConflictError("x"))).toBe(ExitCode.Conflict);
    expect(exitCodeFor(new Error("x"))).toBe(ExitCode.Error);
  });

  it("hashes text and bytes", () => {
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256(new TextEncoder().encode("abc"))).toBe(sha256("abc"));
  });

  it("chooses a browser opener per platform", () => {
    expect(browserCommand("http://x", "linux").command).toBe("xdg-open");
    expect(browserCommand("http://x", "darwin").command).toBe("open");
    expect(browserCommand("http://x?a=1&b=2", "win32").args).toContain("http://x?a=1^&b=2");
  });
});
