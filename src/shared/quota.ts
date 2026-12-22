// Limit-Warnung: Welche Kontingent-Gruppe gehört zum gewählten Modell, und ist sie leer?
// agy nennt die Modelle einer Gruppe in deren Beschreibung:
//   "Models within this group: Claude Opus, Claude Sonnet"
// Ohne vscode-Abhängigkeit (Host, Webview und Tests nutzen es).
import type { ConfigOption, UsageGroup } from "./protocol";

/** "Claude Sonnet (Low)" → "claude sonnet" */
const baseModelName = (name: string) => name.replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase();

function groupModels(g: UsageGroup): string[] {
  const m = /Models within this group:\s*(.+)$/i.exec(g.description ?? "");
  return m ? m[1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
}

/** Modellnamen einer Gruppe in agys Schreibweise ("Claude Sonnet 5.5"), für Auswahllisten. */
export function groupModelNames(g: UsageGroup): string[] {
  const m = /Models within this group:\s*(.+)$/i.exec(g.description ?? "");
  return m ? m[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
}

export function groupForModel(modelName: string | undefined, groups: UsageGroup[] | undefined): UsageGroup | undefined {
  if (!modelName || !groups) return undefined;
  const base = baseModelName(modelName);
  return groups.find((g) => groupModels(g).includes(base));
}

export function isExhausted(g: UsageGroup | undefined, now = Date.now()): boolean {
  return !!g && g.buckets.some((b) => !b.disabled && Number.isFinite(b.remainingFraction) && b.remainingFraction <= 0
    && !(b.resetTime && Date.parse(b.resetTime) <= now)); // Rücksetzzeit vorbei: Die Daten sind veraltet
}

/**
 * Zeitpunkt, zu dem die Gruppe wieder nutzbar ist. Sind mehrere Fenster leer (z. B. 5 h und Woche),
 * reicht die früheste Rücksetzung nicht – frei ist die Gruppe erst nach der spätesten.
 */
export function resetTime(g: UsageGroup): string | undefined {
  let best: { at: number; raw: string } | undefined;
  for (const b of g.buckets) {
    if (b.disabled || !Number.isFinite(b.remainingFraction) || b.remainingFraction > 0 || !b.resetTime) continue;
    const at = Date.parse(b.resetTime);
    if (!Number.isFinite(at)) continue;
    if (!best || at > best.at) best = { at, raw: b.resetTime };
  }
  return best?.raw;
}

export interface QuotaCheck { group: UsageGroup; alternative?: { value: string; name: string } }

/** Liefert eine Warnung, wenn das aktuell gewählte Modell kein Kontingent mehr hat. */
export function checkModelQuota(model: ConfigOption | undefined, groups: UsageGroup[] | undefined): QuotaCheck | undefined {
  if (!model || !groups?.length) return undefined;
  const current = model.options.find((o) => o.value === model.currentValue);
  const group = groupForModel(current?.name ?? model.currentValue, groups);
  if (!isExhausted(group)) return undefined;
  const alt = model.options.find((o) => {
    const g = groupForModel(o.name, groups);
    return g && g !== group && !isExhausted(g);
  });
  return { group: group!, alternative: alt ? { value: alt.value, name: alt.name } : undefined };
}

export function isQuotaError(message: string | undefined): boolean {
  // „usage limit“: so meldet agy das 5-Stunden-Limit der Claude/GPT-Gruppe („5-hour third-party usage limit reached“)
  return !!message && /RESOURCE_EXHAUSTED|quota|\b429\b|rate limit|weekly limit|usage limit/i.test(message);
}
