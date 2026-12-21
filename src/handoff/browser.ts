// Gemini (Web) handoff: open the Gemini web app cleanly without scraping or controlling the page.
// Default ("app") launches a dedicated frameless Chrome/Edge/Brave/Chromium window (`--app=...`),
// which uses the user's real browser engine, existing Google login, and full Gemini (Web) quota
// while avoiding VS Code's built-in browser WebChannel/long-polling hangs.
// Pure & vscode-free (commands and launchers come through deps).
//
// VS Code 1.150+ ("Open Integrated Browser"):
//   workbench.action.browser.open(arg) with arg = string | { url?, openToSide?, reuseUrlFilter? }

export const GEMINI_URL = "https://gemini.google.com/app";
export const GEMINI_FILTER = "https://gemini.google.com";
export const BROWSER_OPEN = "workbench.action.browser.open";

export type OpenIn = "app" | "external" | "integrated";

export interface AppLaunchCandidate {
  cmd: string;
  args: string[];
  /** Optional path to verify with existsSync before spawning (Windows/macOS). */
  checkPath?: string;
}

export interface BrowserDeps {
  commands(): Promise<readonly string[]>;
  execute(command: string, arg: unknown): Promise<unknown>;
  openExternal(url: string): Promise<boolean>;
  openApp?: (url: string) => Promise<boolean>;
  focusApp?: () => Promise<boolean>;
}

/**
 * Result:
 *  - "app":        opened in a dedicated frameless Chromium app window
 *  - "integrated": opened in VS Code's built-in browser beside the editor
 *  - "external":   opened in the normal default browser
 *  - "focused":    focused an already open integrated Gemini tab (no reload)
 *  - "switch":     nothing opened – user switches to the already open Gemini window/tab
 */
export type OpenResult = "app" | "integrated" | "external" | "focused" | "switch";

export function openInSetting(v: unknown): OpenIn {
  if (v === "external") return "external";
  if (v === "integrated") return "integrated";
  return "app";
}

/** Builds ordered Chromium `--app=` launch candidates (no shell, hardcoded URL). */
export function appLaunchCandidates(
  url: string,
  platform: NodeJS.Platform,
  env: Record<string, string | undefined> = {},
): AppLaunchCandidate[] {
  const flag = `--app=${url}`;
  if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(
      (r): r is string => !!r && r.trim().length > 0,
    );
    const rels = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "Chromium\\Application\\chrome.exe",
      "Vivaldi\\Application\\vivaldi.exe",
    ];
    const seen = new Set<string>();
    const out: AppLaunchCandidate[] = [];
    for (const rel of rels) {
      for (const root of roots) {
        const cleanRoot = root.replace(/[\\/]+$/, "");
        const full = `${cleanRoot}\\${rel}`;
        const key = full.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ cmd: full, args: [flag], checkPath: full });
      }
    }
    return out;
  }
  if (platform === "darwin") {
    const appBases = ["/Applications", ...(env.HOME ? [`${env.HOME.replace(/\/+$/, "")}/Applications`] : [])];
    const apps = ["Google Chrome.app", "Microsoft Edge.app", "Brave Browser.app", "Chromium.app", "Vivaldi.app"];
    const out: AppLaunchCandidate[] = [];
    for (const app of apps) {
      for (const base of appBases) {
        const full = `${base}/${app}`;
        out.push({ cmd: "open", args: ["-na", full, "--args", flag], checkPath: full });
      }
    }
    return out;
  }
  return [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "brave-browser",
    "vivaldi",
  ].map((cmd) => ({ cmd, args: [flag] }));
}

/**
 * followUp: the Gemini chat is already open – never reload or open a duplicate blank window.
 * tabOpen: the host spotted an open Gemini tab in VS Code's integrated browser.
 */
export async function openGemini(
  deps: BrowserDeps,
  opts: { openIn: OpenIn; followUp: boolean; tabOpen?: boolean },
): Promise<OpenResult> {
  const hasBrowser = opts.openIn === "integrated"
    && (await deps.commands().catch(() => [] as string[])).includes(BROWSER_OPEN);
  if (opts.followUp) {
    if (opts.openIn === "app" && deps.focusApp) {
      try {
        if (await deps.focusApp()) return "focused";
      } catch { /* fallback to switch */ }
      return "switch";
    }
    if (!hasBrowser || !opts.tabOpen) return "switch";
    try {
      await deps.execute(BROWSER_OPEN, { reuseUrlFilter: GEMINI_FILTER, openToSide: true });
      return "focused";
    } catch {
      return "switch";
    }
  }
  if (opts.openIn === "app" && deps.openApp) {
    try {
      if (await deps.openApp(GEMINI_URL)) return "app";
    } catch { /* fallback to normal browser */ }
  }
  if (hasBrowser) {
    try {
      await deps.execute(BROWSER_OPEN, { url: GEMINI_URL, openToSide: true, reuseUrlFilter: GEMINI_FILTER });
      return "integrated";
    } catch { /* fallback to normal browser */ }
  }
  await deps.openExternal(GEMINI_URL);
  return "external";
}
