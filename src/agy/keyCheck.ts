// Einmalige Prüfung eines Gemini-API-Schlüssels beim Einrichten der Gemini-Reserve.
// Einziger neuer Netzwerkzugriff von Levity: GET https://generativelanguage.googleapis.com/v1beta/models
// mit dem Schlüssel im Header (nie in der URL, damit er in keinem Proxy-Log landet).
import { keyVerdict, type KeyVerdict } from "../shared/reserve";

export const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

export interface KeyCheck { verdict: KeyVerdict; status?: number; error?: string }

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number }>;

export async function checkGeminiKey(key: string, fetchImpl: FetchLike = fetch as unknown as FetchLike, timeoutMs = 10_000): Promise<KeyCheck> {
  try {
    const res = await fetchImpl(GEMINI_MODELS_URL, {
      method: "GET",
      headers: { "x-goog-api-key": key },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { verdict: keyVerdict(res.status), status: res.status };
  } catch (e) {
    // Netzwerkfehler, Zeitüberschreitung: nicht prüfbar (Schlüssel wird trotzdem gespeichert)
    const msg = e instanceof Error ? e.message : String(e);
    return { verdict: "unverified", error: msg.split(key).join("«API key»") };
  }
}
