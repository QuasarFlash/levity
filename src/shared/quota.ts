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

export function groupForModel(modelName: string | undefined, groups: UsageGroup[] | undefined): UsageGroup | undefined {
  if (!modelName || !groups) return undefined;
  const base = baseModelName(modelName);
  return groups.find((g) => groupModels(g).includes(base));
}

export function isExhausted(g: UsageGroup | undefined): boolean {
  return !!g && g.buckets.some((b) => !b.disabled && b.remainingFraction <= 0);
}

/** Frühester Zeitpunkt, zu dem ein leeres Kontingent der Gruppe wieder frei wird. */
export function resetTime(g: UsageGroup): string | undefined {
  return g.buckets.filter((b) => !b.disabled && b.remainingFraction <= 0 && b.resetTime)
    .map((b) => b.resetTime!).sort()[0];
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
  return !!message && /RESOURCE_EXHAUSTED|quota|\b429\b|rate limit|weekly limit/i.test(message);
}
