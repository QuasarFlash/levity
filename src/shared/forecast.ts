// Kontingent-Prognose: Wann ist ein Fenster beim bisherigen Tempo leer?
// Ohne vscode-Abhängigkeit (Host, Webview und Tests nutzen es).
import type { UsageBucket } from "./protocol";

export const WINDOW_MS: Record<string, number> = { weekly: 7 * 24 * 3600_000, "5h": 5 * 3600_000 };

/**
 * Anteil der bereits verstrichenen Zeit im aktuellen Kontingent-Fenster (0..1).
 * Dient als dezente Referenzmarke neben dem verbrauchten Kontingent.
 */
export function windowElapsedFraction(b: UsageBucket, now = Date.now()): number | undefined {
  if (b.disabled || !b.resetTime) return undefined;
  const win = WINDOW_MS[b.window];
  const reset = Date.parse(b.resetTime);
  if (!win || !Number.isFinite(reset)) return undefined;
  const elapsed = now - (reset - win);
  if (elapsed <= 0) return 0;
  return Math.min(1, elapsed / win);
}

/**
 * Durchschnittstempo seit Fensterbeginn (Rücksetzzeit minus Fensterlänge) hochgerechnet.
 * Liefert den Zeitpunkt, an dem das Kontingent leer wäre – nur wenn das vor der Rücksetzung passiert.
 */
export function forecastExhaustion(b: UsageBucket, now = Date.now()): number | undefined {
  if (b.disabled || !b.resetTime || b.remainingFraction <= 0) return undefined;
  const win = WINDOW_MS[b.window];
  const reset = Date.parse(b.resetTime);
  if (!win || !Number.isFinite(reset) || reset <= now) return undefined;
  const elapsed = now - (reset - win);
  const used = 1 - b.remainingFraction;
  // Zu früh im Fenster oder kaum etwas verbraucht: keine belastbare Aussage
  if (elapsed < win * 0.03 || used < 0.03) return undefined;
  const at = now + b.remainingFraction / (used / elapsed);
  return at < reset ? at : undefined;
}
