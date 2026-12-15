// Gemini-Übergabe: die Gemini-Web-App neben dem Editor öffnen. Levity öffnet nur die Seite –
// einfügen, absenden und kopieren macht der Nutzer. Ohne vscode-Abhängigkeit (Befehle kommen über deps).
//
// VS Code 1.150 (workbench.desktop.main.js, Aktion "Open Integrated Browser"):
//   workbench.action.browser.open(arg) mit arg = string | { url?, openToSide?, reuseUrlFilter? }
//   - reuseUrlFilter: passt ein offener Browser-Tab (Schema/Host/Pfad/Query), wird er nach vorn geholt;
//     mit url würde er dorthin navigieren (= neu laden), ohne url bleibt die Seite wie sie ist.
//   - ohne Treffer und ohne url öffnet VS Code eine Adressauswahl – darum ohne bekannten Tab nicht so aufrufen.

export const GEMINI_URL = "https://gemini.google.com/app";
export const GEMINI_FILTER = "https://gemini.google.com";
export const BROWSER_OPEN = "workbench.action.browser.open";

export type OpenIn = "integrated" | "external";

export interface BrowserDeps {
  commands(): Promise<readonly string[]>;
  execute(command: string, arg: unknown): Promise<unknown>;
  openExternal(url: string): Promise<boolean>;
}

/**
 * Ergebnis:
 *  - "integrated": im eingebauten Browser neben dem Editor geöffnet
 *  - "external":   im normalen Browser geöffnet
 *  - "focused":    offener Gemini-Tab nach vorn geholt (ohne Neuladen)
 *  - "switch":     nichts geöffnet – der Nutzer wechselt selbst zum Gemini-Tab (Folgefrage)
 */
export type OpenResult = "integrated" | "external" | "focused" | "switch";

export function openInSetting(v: unknown): OpenIn { return v === "external" ? "external" : "integrated"; }

/**
 * followUp: Der Gemini-Chat läuft schon – nie neu laden, sonst ist er weg.
 * tabOpen: Der Host hat einen offenen Gemini-Tab im eingebauten Browser gesehen.
 */
export async function openGemini(deps: BrowserDeps, opts: { openIn: OpenIn; followUp: boolean; tabOpen?: boolean }): Promise<OpenResult> {
  const hasBrowser = opts.openIn === "integrated" && (await deps.commands().catch(() => [] as string[])).includes(BROWSER_OPEN);
  if (opts.followUp) {
    if (!hasBrowser || !opts.tabOpen) return "switch";
    try {
      await deps.execute(BROWSER_OPEN, { reuseUrlFilter: GEMINI_FILTER, openToSide: true });
      return "focused";
    } catch {
      return "switch";
    }
  }
  if (hasBrowser) {
    try {
      await deps.execute(BROWSER_OPEN, { url: GEMINI_URL, openToSide: true, reuseUrlFilter: GEMINI_FILTER });
      return "integrated";
    } catch { /* Rückfall: normaler Browser */ }
  }
  await deps.openExternal(GEMINI_URL);
  return "external";
}
