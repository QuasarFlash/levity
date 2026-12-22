// Eigener Anthropic-API-Schlüssel für das Claude-Backend: Formatprüfung und einmalige Prüfung beim Einrichten.
// Netzwerkzugriff: GET https://api.anthropic.com/v1/models (kostenlos), Schlüssel nur im Header, nie in der URL.

export const CLAUDE_KEY_SECRET = "levity.claude.apiKey";
export const CLAUDE_MODELS_URL = "https://api.anthropic.com/v1/models";
export const CLAUDE_CONSOLE_KEYS_URL = "https://platform.claude.com/settings/keys";

export interface ClaudeKeyCheck { verdict: "ok" | "rejected" | "unverified"; status?: number; error?: string }

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number }>;

/**
 * Nur echte API-Schlüssel. Abo-Tokens (`sk-ant-oat…`, `sk-ant-ort…`) lehnt Levity bewusst ab: Anthropic verbietet
 * Drittanbietern, sie entgegenzunehmen oder zu speichern. Admin-Schlüssel können keine Nachrichten senden.
 */
export function isClaudeApiKey(value: string): boolean {
  return /^sk-ant-(?!oat|ort|admin)\S{20,}$/.test(value.trim());
}

/** ACP-Fehler „auth_required“ (Code -32000) bzw. dessen Text. */
export function isClaudeAuthError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : String(e);
  return /authentication required|invalid (?:x-)?api[- ]key|not logged in|please run \/login/i.test(message);
}

export function redactClaudeKey(text: string, key: string | undefined): string {
  return key ? text.split(key).join("«API key»") : text;
}

export async function checkClaudeKey(key: string, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 10_000): Promise<ClaudeKeyCheck> {
  try {
    const { status } = await fetchImpl(CLAUDE_MODELS_URL, {
      method: "GET",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { verdict: status === 200 ? "ok" : status === 401 ? "rejected" : "unverified", status };
  } catch (e) {
    return { verdict: "unverified", error: redactClaudeKey(e instanceof Error ? e.message : String(e), key) };
  }
}
