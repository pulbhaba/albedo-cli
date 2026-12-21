import { spawn } from "node:child_process";

export interface BrowserCommand {
  command: string;
  args: string[];
}

/** The command that opens a URL with the system's default handler. */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): BrowserCommand {
  switch (platform) {
    case "darwin":
      return { command: "open", args: [url] };
    case "win32":
      // The empty string is the window title expected by `start`.
      return { command: "cmd", args: ["/c", "start", '""', url.replace(/&/g, "^&")] };
    default:
      return { command: "xdg-open", args: [url] };
  }
}

/**
 * Opens a URL in the default browser. Resolves to false when no opener could
 * be started, so callers can fall back to printing the URL.
 */
export function openBrowser(url: string): Promise<boolean> {
  const { command, args } = browserCommand(url);
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
