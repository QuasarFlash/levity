// Persisted UI state and versioned defaults for the sidebar webview (zero Node/vscode imports).

export const SIDEBAR_UI_VERSION = 5;

export interface SidebarUiState {
  accountOpen?: boolean;
  quotasExpanded?: boolean;
  studioOpen?: boolean;
  sessionsOpen: boolean;
  toolsOpen?: boolean;
  showAll?: boolean;
  scope: "workspace" | "all";
  query: string;
  /** Ausweich-Einstellungen in der Kontingent-Karte aufgeklappt. */
  fallbackOpen?: boolean;
}

/** Builds initial sidebar UI state, migrating older persisted versions cleanly. */
export function initialSidebarUi(saved?: Partial<SidebarUiState> & { v?: number }): SidebarUiState {
  return {
    accountOpen: saved?.accountOpen ?? false,
    quotasExpanded: saved?.quotasExpanded ?? false,
    studioOpen: saved?.studioOpen ?? true,
    sessionsOpen: saved?.sessionsOpen ?? true,
    toolsOpen: saved?.v === SIDEBAR_UI_VERSION ? (saved.toolsOpen ?? false) : false,
    showAll: saved?.showAll ?? false,
    fallbackOpen: saved?.fallbackOpen ?? false,
    scope: saved?.scope === "all" ? "all" : "workspace",
    query: saved?.v === 4 || saved?.v === SIDEBAR_UI_VERSION ? (saved.query ?? "") : "",
  };
}
