import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NovelsApi } from "../api/index.js";
import { tokenProvider, whoami } from "../auth/index.js";
import { resolveProfile } from "../config/index.js";
import { createMcpServer, type McpApi, type McpServerDeps } from "./server.js";

export {
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  createMcpServer,
  errorResult,
  packageVersion,
  type McpApi,
  type McpServerDeps,
} from "./server.js";

export interface McpServerOptions {
  /** `--config` file. */
  config?: string;
  /** `--profile`; wins over a book's `profile`. */
  profile?: string;
  /** `--book`: default book directory for book_* tools. */
  book?: string;
}

/** Dependencies backed by the config file, stored credentials and the real novels API, resolved lazily. */
export function defaultDeps(opts: McpServerOptions = {}): McpServerDeps {
  const profileFor = (bookProfile?: string) =>
    resolveProfile({ config: opts.config, profile: opts.profile ?? bookProfile });
  return {
    api: async (bookProfile) => {
      const profile = await profileFor(bookProfile);
      return new NovelsApi({ baseUrl: profile.apiBaseUrl, getToken: tokenProvider(profile) }) satisfies McpApi;
    },
    whoami: async (bookProfile) => whoami(await profileFor(bookProfile)),
    defaultBook: opts.book,
  };
}

/**
 * Runs the MCP server on stdio until the transport closes. Configuration and
 * credentials are resolved at each tool call, so the server starts without a
 * login and picks up a later `albedo login`. Logs go to stderr only.
 */
export async function runMcpServer(opts: McpServerOptions = {}): Promise<void> {
  const server = createMcpServer(defaultDeps(opts));
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
  });
  process.stdin.once("end", () => {
    void server.close();
  });
  await server.connect(transport);
  process.stderr.write("albedo MCP server running on stdio\n");
  await closed;
}
