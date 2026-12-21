# albedo-cli

`albedo` is a command-line tool and MCP server for writers on Albedo. You keep the manuscript and the book
settings on your own machine as plain-text files, edit them with any editor or with AI agents, and sync them
with your Albedo account.

- Sign in with the browser (OAuth 2.0 authorization code + PKCE, loopback redirect). No password is typed into
  the terminal.
- Every writer operation on novels, chapters and covers. Only **your own** novels are reachable: the tool uses
  the owner-scoped `/manuscripts` routes of the novels API and nothing else (plus the genre list).
- A local book directory (`book.toml` + one `.txt` file per chapter) with `status`, `push` and `pull`.
- `albedo mcp` runs a stdio MCP server, so MCP clients and AI agents can draft and publish chapters.
- Configuration in a TOML file with the auth and novels API base URLs, with named profiles.

Writing requires the writer role (`ROLE_EDITOR`) on your account. Request the writer role on the Albedo website
first; without it, sign-in works but every change is refused (`403`).

## Install

Requires Node.js 20 or newer.

From a GitHub release (replace the version as needed):

```bash
npm install -g https://github.com/pulbhaba/albedo-cli/releases/download/v0.1.0/albedo-cli-0.1.0.tgz
albedo --version
```

From source:

```bash
git clone https://github.com/pulbhaba/albedo-cli.git
cd albedo-cli
npm ci
npm run build
npm install -g .        # or: npm link
```

## Configuration

Create the configuration file, then edit the URLs:

```bash
albedo config init      # writes ~/.config/albedo/config.toml
albedo config path      # prints the path in use
albedo config show      # shows the selected profile
```

The file is found at `--config <file>`, else `$ALBEDO_CONFIG`, else `$XDG_CONFIG_HOME/albedo/config.toml`
(default `~/.config/albedo/config.toml`).

```toml
# Profile used when none is selected ("default" when absent).
default_profile = "local"

# Local development stack.
[profiles.local]
auth_base_url = "http://localhost:8080"   # auth server origin (the token issuer)
api_base_url  = "http://localhost:8000"   # novels API root, without a trailing slash

# A deployment behind the nginx proxy.
[profiles.production]
auth_base_url = "https://albedo.example.com:8443"   # direct auth origin
api_base_url  = "https://albedo.example.com/api"    # novels API through the /api proxy
```

| Key             | Required | Default        | Meaning                                                                     |
| --------------- | -------- | -------------- | --------------------------------------------------------------------------- |
| `auth_base_url` | yes      |                | Auth origin; serves `/oauth2/authorize`, `/oauth2/token`, `/user/me`.       |
| `api_base_url`  | yes      |                | Novels API root (`http://host:8000` directly or `https://host/api`).        |
| `client_id`     | no       | `albedo-cli`   | OAuth client registered for this tool.                                      |
| `scopes`        | no       | `"read write"` | Requested scopes, space separated.                                          |
| `callback_port` | no       | `0`            | Loopback port for the sign-in callback; `0` picks a free port.              |

Select a profile with `--profile <name>`. When none is given, a book directory's `profile` setting is used, then
`$ALBEDO_PROFILE`, then `default_profile`. The order is the same for the command line and the MCP server.

## Sign in

```bash
albedo login              # opens the browser; finish the sign-in there
albedo login --no-browser # prints the URL instead (open it on the same machine)
albedo login --force      # asks for a fresh sign-in, for example to switch accounts
albedo whoami             # account, roles, and whether the writer role is present
albedo logout             # revokes the session and deletes the stored credentials
```

`login` listens on `http://127.0.0.1:<port>/callback` until the browser comes back (5 minutes at most), so the
browser must run on the same machine. Two-step sign-in (MFA) works as on the website. A callback that does not
carry this sign-in's `state` (for example from an old tab) is refused and ignored; `login` keeps waiting.

Credentials are stored per profile in `$XDG_STATE_HOME/albedo/credentials.json` (default
`~/.local/state/albedo/credentials.json`, mode 0600). The access token is refreshed automatically; concurrent
`albedo` processes (for example the MCP server and a terminal command) take turns through
`credentials.json.lock`, so the rotating refresh token is used only once.

## The local book directory

```
my-novel/
  book.toml                         # novel settings and the chapter list
  chapters/001-the-beginning.txt    # one plain UTF-8 text file per chapter: the chapter body only
  chapters/002-the-road.txt
  cover.jpg                         # optional cover image
  .albedo/state.json                # sync state; do not edit
```

`book.toml`:

```toml
title = "My Novel"
synopsis = """
A short description for readers."""
isbn = ""                    # empty = none
genres = ["fantasy"]         # genre slugs from `albedo genres`, at most 3
tags = ["magic"]             # at most 10, each at most 30 characters
completion_status = "ongoing"  # ongoing, completed or hiatus
cover_url = ""               # optional remote cover image URL
cover_image = "cover.jpg"    # optional local image (.jpg, .png, .webp, at most 2 MiB) uploaded on push
novel_id = ""                # set by the first push or by clone
profile = ""                 # optional configuration profile for this book

[[chapters]]                 # the order of these entries is the reading order
title = "The Beginning"
file = "chapters/001-the-beginning.txt"
id = ""                      # set by the first push

[[chapters]]
title = "The Road"
file = "chapters/002-the-road.txt"
id = ""
```

Chapter files contain only the chapter text: no title, no markup. Line endings are normalised to `\n`;
everything else is kept exactly.

### Workflow

```bash
albedo genres                                   # genre slugs
albedo book init my-novel --title "My Novel" --genre fantasy
cd my-novel
albedo book add-chapter "The Beginning"         # creates chapters/001-the-beginning.txt
albedo book add-chapter "The Road"
$EDITOR chapters/001-the-beginning.txt          # write (or let an AI agent write)
albedo book status                              # what changed locally and remotely
albedo book push                                # first push creates the novel as a private draft
albedo book push --publish                      # also publish every chapter with text
```

Or start from an existing novel:

```bash
albedo novels list
albedo book clone <novelId> my-novel
```

- `albedo book status [dir]` shows each chapter as `new`, `modified`, `unchanged`, `remote-changed`,
  `conflict`, `deleted-locally` or `remote-only`, plus settings, cover and order changes. `--offline` checks
  local changes only.
- `albedo book push [dir]` uploads changed settings, the cover image, new and changed chapters, title changes and
  the reading order from `book.toml`. `--dry-run` shows the plan without changing anything.
- Publishing: put the directory before the option, because `--publish` takes optional chapter arguments:
  `albedo book push my-novel --publish` publishes every chapter with text, and
  `albedo book push my-novel --publish chapters/002-the-road.txt` only the listed chapters (ids or files).
  Chapters stay private drafts until published; later edits stay unpublished until you publish again.
  A chapter is published only when its remote draft matches the local file after the push; chapters that changed
  remotely or have a conflict are reported as skipped instead.
- `albedo book pull [dir]` brings remote changes (for example from the web editor) into the local files, titles,
  order and settings.
- Conflicts: when the same chapter or the settings changed on both sides since the last sync, `push` and `pull`
  stop for that item and exit with code 4. Either `pull` to take the remote version or `push --force` to
  overwrite it; `pull --force` overwrites your local changes instead. Settings that differ when there is no
  last sync to compare with (for example after `.albedo/state.json` was deleted) are also a conflict.
- Removing a chapter from `book.toml` does not delete it remotely. `push --prune` **permanently deletes** remote
  chapters that are not listed in `book.toml`; run it with `--dry-run` first.
- Reorder chapters by reordering the `[[chapters]]` entries and pushing. A reorder made remotely (for example in
  the web editor) is not undone by `push`: it is skipped until you `pull`, and a different reorder on both
  sides is an order conflict. New chapters appended at the end of `book.toml` do not count as a local reorder.

## Command reference

Global options: `--config <file>`, `--profile <name>`, `-v, --version`, `-h, --help`. Most data commands accept
`--json`. Run `albedo <command> --help` for every option.

| Command | Purpose |
| --- | --- |
| `albedo config init\|show\|path` | Create and inspect the configuration file |
| `albedo login [--no-browser] [--force]` | Sign in with the browser |
| `albedo logout` | Revoke the session and delete stored credentials |
| `albedo whoami` | Show the signed-in account and roles |
| `albedo genres` | List genre slugs |
| `albedo novels list [--all]` | List your novels |
| `albedo novels show <id>` | Show one novel |
| `albedo novels create --title <t> [--synopsis <s>\|--synopsis-file <f>] [--genre <slug...>] [--tag <tag...>] [--status <s>] [--isbn <i>] [--cover-url <u>]` | Create a novel |
| `albedo novels update <id> [same options] [--clear-isbn] [--clear-cover-url]` | Change only the given fields |
| `albedo novels delete <id> --yes` | Delete a novel with all chapters |
| `albedo chapters list <novelId>` | Chapters in reading order |
| `albedo chapters show <novelId> <chapterId> [--out <file>]` | Print or save a chapter draft |
| `albedo chapters create <novelId> --title <t> [--file <f>]` | Add a chapter at the end |
| `albedo chapters save <novelId> <chapterId> --file <f> [--title <t>] (--base-updated-at <iso>\|--force)` | Replace a chapter draft |
| `albedo chapters rename <novelId> <chapterId> <title>` | Change a chapter title |
| `albedo chapters delete <novelId> <chapterId> --yes` | Delete a chapter |
| `albedo chapters publish\|unpublish <novelId> <chapterId>` | Publish or withdraw a chapter |
| `albedo chapters reorder <novelId> <chapterId...>` | Set the reading order (every id once) |
| `albedo chapters versions <novelId> <chapterId>` | List saved versions |
| `albedo cover set <novelId> <image>` | Upload a cover (.jpg, .png, .webp, at most 2 MiB) |
| `albedo cover get <novelId> <out>` / `cover remove <novelId>` | Download or delete the cover |
| `albedo book init [dir] --title <t> [--synopsis <s>] [--genre <slug...>] [--tag <tag...>]` | New local book |
| `albedo book clone <novelId> [dir]` | Download a novel into a new book directory |
| `albedo book add-chapter <title> [--dir <dir>] [--file <f>]` | New chapter file and `book.toml` entry |
| `albedo book status [dir] [--offline]` | Compare local and remote |
| `albedo book push [dir] [--publish [chapters...]] [--dry-run] [--force] [--prune]` | Upload local changes |
| `albedo book pull [dir] [--force]` | Update the local book from the remote |
| `albedo mcp [--book <dir>]` | Run the MCP server on stdio |

Editing one chapter without a book directory: `albedo chapters show <novelId> <chapterId> --out one.txt` writes
the draft and prints its `updatedAt` with the matching `albedo chapters save ... --base-updated-at <iso>` command.
Saving with that base reports a newer remote edit as a conflict (exit code 4); `--force` overwrites instead (last
writer wins). `chapters save` refuses to run without one of the two. The MCP `save_chapter` tool likewise takes
an optional `baseUpdatedAt` from `read_chapter`; without it the save overwrites.

`--genre` and `--tag` take several values (`--genre fantasy romance`); put positional arguments before them.

### Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Success |
| 1 | Error (network, server, configuration, permission) |
| 2 | Usage error (invalid arguments or input) |
| 3 | Not logged in, or the session expired: run `albedo login` |
| 4 | Conflict: the remote changed since the last sync |

## MCP server for AI agents

`albedo mcp` speaks the Model Context Protocol on stdio. It uses the credentials stored by `albedo login`, so sign
in once in a terminal first; tools answer with a `not_logged_in` error otherwise. Logs go to stderr only.

```bash
albedo mcp --book /path/to/my-novel
```

Generic MCP client configuration:

```json
{
  "mcpServers": {
    "albedo": {
      "command": "albedo",
      "args": ["mcp", "--book", "/path/to/book"]
    }
  }
}
```

Add `"--profile", "<name>"` before `"mcp"` in `args` to select a profile, or set `ALBEDO_PROFILE` in the
client's `env`. `--book` is the default directory for the `book_*` tools; each of them also takes a `book`
argument.

Tools:

| Group | Tools |
| --- | --- |
| Account | `whoami`, `list_genres` |
| Novels (remote) | `list_novels`, `get_novel`, `create_novel`, `update_novel`, `delete_novel` (needs `confirm: true`) |
| Chapters (remote) | `list_chapters`, `read_chapter`, `create_chapter`, `save_chapter`, `rename_chapter`, `delete_chapter` (needs `confirm: true`), `publish_chapter`, `unpublish_chapter`, `reorder_chapters`, `list_chapter_versions` |
| Local book | `book_init`, `book_status`, `book_pull`, `book_push`, `book_add_chapter`, `book_read_chapter`, `book_write_chapter`, `book_read_settings`, `book_update_settings` |

Suggested agent workflow:

1. `whoami` to confirm the writer role, `list_genres` for genre slugs.
2. `book_init` for a new novel, or `book_pull` in an existing book directory.
3. `book_add_chapter`, then `book_write_chapter` to draft and revise; `book_update_settings` for the title,
   synopsis, genres, tags, chapter titles and order. Agents with file tools can edit `chapters/*.txt` and
   `book.toml` directly instead.
4. `book_status` to review, `book_push` to upload. Publish only when the writer asks
   (`book_push` with `publish`, or `publish_chapter`).
5. On a conflict, `book_pull` and redo the change, or push with `force` when overwriting is intended.

## Security notes

- Tokens are stored only in the credentials file (mode 0600) and are never printed.
- Only the signed-in writer's own novels are visible; another writer's novel answers "not found".
- Deleting a novel or chapter, and `push --prune`, cannot be undone.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build      # cleans dist/ and compiles src/ to dist/
node dist/cli.js --help
```

## Release

Releases are built on a maintainer machine and uploaded with the GitHub CLI; CI only builds and tests.

```bash
git checkout dev && git pull        # the commit to release
npm ci && npm test && npm run build && npm pack       # writes albedo-cli-<version>.tgz
sha256sum albedo-cli-<version>.tgz > albedo-cli-<version>.tgz.sha256
git tag v<version> && git push origin v<version>
gh release create v<version> albedo-cli-<version>.tgz albedo-cli-<version>.tgz.sha256 \
  --title "v<version>" --notes "..."
```

Bump `version` in `package.json` before building a new release.
