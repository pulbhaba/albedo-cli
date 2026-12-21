# albedo-cli agent notes

TypeScript (Node >= 20, ESM) command-line tool `albedo` and stdio MCP server for Albedo writers.

## Validate

```bash
npm ci
npm run typecheck
npm test
npm run build        # cleans dist/ first
npm pack --dry-run   # package must contain only dist/**, README.md, package.json
```

## Layout

- `src/cli.ts`: entry point (bin `albedo`).
- `src/config/`: TOML config file and profile selection.
- `src/auth/`: PKCE login, token refresh, credential store, logout, whoami.
- `src/api/`: typed novels API client (`/manuscripts/**`, `/genres`).
- `src/workspace/`: local book directory (`book.toml`, `chapters/*.txt`, `.albedo/state.json`) and the
  push/pull/status sync engine, shared by the commands and the MCP server.
- `src/commands/`: commander commands.
- `src/mcp/`: MCP server tools.
- `src/util/`: errors, exit codes, paths, hashing, browser opening.
- `test/`: vitest suites with in-process fake auth and novels servers.

## Rules

- Call only the owner-scoped writer routes (`/manuscripts/**`) and `GET /genres` of the novels API, and the auth
  OAuth/user endpoints. No reader, catalog, library, moderation or admin routes: the tool works only on the
  signed-in writer's own novels.
- Chapters are plain UTF-8 text files holding only the chapter body; no markup.
- Profile precedence is `--profile` > book.toml `profile` > `$ALBEDO_PROFILE` > `default_profile`, identical in
  the commands and the MCP server.
- MCP server: stdout carries only protocol messages; logs go to stderr.
- Never print tokens. Credentials file mode 0600.
- No references to any specific AI assistant or vendor in code, docs, commits or PRs; say "AI agents" or
  "MCP clients".
- Releases are built locally (`npm ci && npm test && npm run build && npm pack`) and uploaded with
  `gh release create`; CI only builds and tests and never publishes.
