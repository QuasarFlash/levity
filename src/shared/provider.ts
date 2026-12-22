// Reine Provider-Typen und Parser für Multi-ACP (agy + Claude via @agentclientprotocol/claude-agent-acp).
// Browser-rein: keine node:*- oder vscode-Imports.
import type { UsageBucket, UsageGroup } from "./protocol";

export type ProviderId = "agy" | "claude";

export interface ClaudeProviderStatus {
  /** Adapter (`claude-agent-acp`) und native Claude-Binary sind auffindbar. */
  available: boolean;
  /** ACP-Adapter gefunden (auch wenn Binary fehlt oder umgekehrt). */
  adapterFound: boolean;
  /** Native Claude-CLI gefunden (auf Windows `claude.exe`). */
  binaryFound: boolean;
  /** ACP-Prozess läuft und ist initialisiert. */
  connected: boolean;
  /** Adapter wird gerade im Hintergrund in globalStorage installiert. */
  installing?: boolean;
  /** Anmeldestatus laut `auth/status_update`. */
  authenticated?: boolean;
  /** Claude hat eine Anfrage mangels gültiger Anmeldung abgelehnt. */
  needsAuth?: boolean;
  /** Eigener Anthropic-API-Schlüssel ist gespeichert (nie der Schlüssel selbst). */
  apiKeySet?: boolean;
  /** Angezeigtes Konto/Abo (z. B. "Claude Pro"). */
  accountLabel?: string;
  /** Kontingent-Gruppen aus `quota/status_update`. */
  usage?: UsageGroup[];
  /** Letzter Fehler beim Verbinden oder Installieren. */
  error?: string;
}

export function normalizeProvider(v: unknown): ProviderId {
  return v === "claude" ? "claude" : "agy";
}

export function providerLabel(provider: ProviderId | undefined): string {
  return provider === "claude" ? "Claude" : "Antigravity";
}

function mapClaudeWindow(meterId: string, windowStr: string): string {
  const id = meterId.toLowerCase();
  const w = windowStr.toUpperCase();
  if (id.includes("five_hour") || id.includes("5h") || w === "PT5H") return "5h";
  if (id.includes("seven_day") || id.includes("weekly") || id.includes("7d") || w === "P7D") return "weekly";
  return windowStr || meterId || "quota";
}

/**
 * Übersetzt `quota/status_update` von `@agentclientprotocol/claude-agent-acp`
 * in Levitys einheitliches `UsageGroup[]`-Format.
 */
export function parseClaudeQuota(params: unknown): UsageGroup[] {
  if (!params || typeof params !== "object") return [];
  const pools = (params as { pools?: unknown }).pools;
  if (!Array.isArray(pools)) return [];
  const groups: UsageGroup[] = [];
  for (const pool of pools) {
    if (!pool || typeof pool !== "object") continue;
    const p = pool as {
      poolId?: unknown;
      label?: unknown;
      state?: unknown;
      meters?: unknown;
    };
    const poolId = typeof p.poolId === "string" ? p.poolId : "plan";
    const poolLabel = typeof p.label === "string" && p.label.trim() ? p.label.trim() : "Claude";
    const meters = Array.isArray(p.meters) ? p.meters : [];
    const buckets: UsageBucket[] = [];
    for (const raw of meters) {
      if (!raw || typeof raw !== "object") continue;
      const m = raw as {
        meterId?: unknown;
        label?: unknown;
        usedPercent?: unknown;
        remainingPercent?: unknown;
        window?: unknown;
        resetsAt?: unknown;
        state?: unknown;
      };
      const meterId = typeof m.meterId === "string" ? m.meterId : "";
      const label = typeof m.label === "string" && m.label.trim() ? m.label.trim() : meterId || "Quota";
      const windowStr = typeof m.window === "string" ? m.window : "";
      let remainingFraction: number | undefined;
      if (typeof m.usedPercent === "number" && Number.isFinite(m.usedPercent)) {
        remainingFraction = Math.max(0, Math.min(1, 1 - m.usedPercent / 100));
      } else if (typeof m.remainingPercent === "number" && Number.isFinite(m.remainingPercent)) {
        remainingFraction = Math.max(0, Math.min(1, m.remainingPercent / 100));
      }
      if (remainingFraction === undefined) continue;
      const resetTime = typeof m.resetsAt === "string" && m.resetsAt.trim() ? m.resetsAt.trim() : undefined;
      const disabled = m.state === "disabled" || m.state === "unavailable" || p.state === "disabled";
      buckets.push({
        id: `claude:${poolId}:${meterId || label}`,
        name: label,
        window: mapClaudeWindow(meterId, windowStr),
        remainingFraction,
        resetTime,
        disabled: disabled || undefined,
      });
    }
    if (buckets.length) {
      groups.push({
        name: poolId === "plan" ? "Claude" : poolLabel,
        description: poolLabel,
        buckets,
      });
    }
  }
  return groups;
}

export interface ParsedClaudeAuth {
  authenticated: boolean;
  label?: string;
  plan?: string;
}

/**
 * Parst `auth/status_update` oder `_auth/status_update` von `claude-agent-acp`.
 * E-Mail-Adressen und Organisationsnamen werden bewusst verworfen (Privacy).
 */
export function parseClaudeAuth(params: unknown): ParsedClaudeAuth | undefined {
  if (!params || typeof params !== "object") return undefined;
  const obj = params as Record<string, unknown>;
  if (typeof obj.state === "string") {
    const authenticated = obj.state === "authenticated";
    const accounts = Array.isArray(obj.accounts) ? obj.accounts : [];
    const active = accounts.find((a) => a && typeof a === "object" && (a as { active?: unknown }).active === true)
      ?? accounts[0];
    if (active && typeof active === "object") {
      const a = active as { label?: unknown; _meta?: { claudeCode?: { plan?: unknown } } };
      const label = typeof a.label === "string" && a.label.trim() ? a.label.trim() : undefined;
      const plan = typeof a._meta?.claudeCode?.plan === "string" ? a._meta.claudeCode.plan : undefined;
      return { authenticated, label, plan };
    }
    return { authenticated };
  }
  const authStatus = obj.authStatus;
  if (authStatus && typeof authStatus === "object") {
    const s = authStatus as { kind?: unknown; label?: unknown; account?: { plan?: unknown } };
    const label = typeof s.label === "string" && s.label.trim() ? s.label.trim() : undefined;
    const plan = typeof s.account?.plan === "string" ? s.account.plan : undefined;
    const authenticated = s.kind === "account" || s.kind === "api_key" || !!label;
    return { authenticated, label, plan };
  }
  return undefined;
}

/**
 * Erstellt einen kompakten Übergabe-Entwurf für "In Claude fortsetzen", wenn ein `agy`-Chat
 * wegen leerem Kontingent oder auf Nutzerwunsch in Claude weitergeführt werden soll.
 */
export function buildClaudeContinueDraft(title: string, recentContext?: string, pendingPrompt?: string): string {
  const parts: string[] = [];
  parts.push(`Continuing session "${title.trim() || "previous chat"}" from Antigravity in Claude.`);
  if (recentContext && recentContext.trim()) {
    parts.push("", "Recent context:", recentContext.trim().slice(0, 3_500));
  }
  if (pendingPrompt && pendingPrompt.trim()) {
    parts.push("", "Current request:", pendingPrompt.trim());
  } else {
    parts.push("", "Inspect the current workspace state and continue from here.");
  }
  return parts.join("\n");
}
