import type { Command } from "commander";
import { NovelsApi } from "../api/index.js";
import { tokenProvider } from "../auth/index.js";
import { resolveProfile, type ResolvedProfile } from "../config/index.js";
import { readBook } from "../workspace/index.js";

/** Where command output goes; injectable for tests. */
export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** The novels API methods the commands use. */
export type CliApi = Pick<
  NovelsApi,
  | "listManuscripts"
  | "getManuscript"
  | "createManuscript"
  | "updateManuscript"
  | "deleteManuscript"
  | "getCover"
  | "setCover"
  | "deleteCover"
  | "listChapters"
  | "createChapter"
  | "reorderChapters"
  | "getDraft"
  | "saveDraft"
  | "renameChapter"
  | "deleteChapter"
  | "listVersions"
  | "publishChapter"
  | "unpublishChapter"
  | "listGenres"
>;

/** Replaceable collaborators (tests inject a fake API). */
export interface Deps {
  createApi?: (profile: ResolvedProfile) => CliApi;
}

/** Global options shared by every command. */
export interface GlobalOptions {
  config?: string;
  profile?: string;
}

export interface Context {
  io: Io;
  deps: Deps;
  /** Writes a line to stdout. */
  out: (line?: string) => void;
  /** Writes a line to stderr. */
  err: (line?: string) => void;
  /** Prints a value as indented JSON on stdout. */
  json: (value: unknown) => void;
  /** Global options as seen from a command. */
  globals: (cmd: Command) => GlobalOptions;
  /** Loads the config and selects the profile (explicit name, else --profile). */
  profile: (cmd: Command, name?: string | null) => Promise<ResolvedProfile>;
  /** Novels API client for the selected profile. */
  api: (cmd: Command, name?: string | null) => Promise<{ api: CliApi; profile: ResolvedProfile }>;
  /** Novels API client for a book directory: --profile, else book.toml `profile`, else the default. */
  bookApi: (cmd: Command, dir: string) => Promise<{ api: CliApi; profile: ResolvedProfile }>;
}

export function createContext(io: Io, deps: Deps = {}): Context {
  const globals = (cmd: Command): GlobalOptions => {
    const opts = cmd.optsWithGlobals<GlobalOptions>();
    return { config: opts.config, profile: opts.profile };
  };
  const profile = async (cmd: Command, name?: string | null): Promise<ResolvedProfile> => {
    const g = globals(cmd);
    return resolveProfile({ config: g.config, profile: g.profile || name || undefined });
  };
  const makeApi = (resolved: ResolvedProfile): CliApi =>
    deps.createApi
      ? deps.createApi(resolved)
      : new NovelsApi({ baseUrl: resolved.apiBaseUrl, getToken: tokenProvider(resolved) });
  const api = async (cmd: Command, name?: string | null) => {
    const resolved = await profile(cmd, name);
    return { api: makeApi(resolved), profile: resolved };
  };
  return {
    io,
    deps,
    out: (line = "") => io.stdout(`${line}\n`),
    err: (line = "") => io.stderr(`${line}\n`),
    json: (value) => io.stdout(`${JSON.stringify(value, null, 2)}\n`),
    globals,
    profile,
    api,
    bookApi: async (cmd, dir) => {
      const settings = await readBook(dir);
      return api(cmd, settings.profile);
    },
  };
}
