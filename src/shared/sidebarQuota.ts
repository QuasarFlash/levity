// Aufbereitung der Kontingent-Daten für die linke Seitenleiste (ohne vscode-Abhängigkeit).
import type { UsageBucket, UsageGroup } from "./protocol";
import { forecastExhaustion, windowElapsedFraction } from "./forecast";

export const COMPACT_BUCKET_LIMIT = 4;

export type QuotaLevel = "ok" | "warn" | "empty" | "disabled";

export interface QuotaBucketView {
  bucket: UsageBucket;
  /** Verbrauchte Prozent (0..100). */
  usedPct: number;
  /** Verstrichene Zeit im Fenster in Prozent (0..100) als Referenzmarke. */
  windowElapsedPct?: number;
  forecastAt?: number;
  level: QuotaLevel;
}

export interface QuotaGroupView {
  name: string;
  description?: string;
  buckets: QuotaBucketView[];
}

export interface CompactQuotaItem {
  groupName: string;
  groupDescription?: string;
  item: QuotaBucketView;
}

export function buildQuotaBucketView(bucket: UsageBucket, now = Date.now()): QuotaBucketView {
  const remaining = Math.max(0, Math.min(1, bucket.remainingFraction));
  const usedPct = remaining <= 0
    ? 100
    : remaining >= 1
      ? 0
      : Math.min(99, Math.max(0, Math.round((1 - remaining) * 100)));
  const elapsedFrac = windowElapsedFraction(bucket, now);
  const windowElapsedPct = elapsedFrac !== undefined ? Math.round(elapsedFrac * 100) : undefined;
  const forecastAt = bucket.disabled || usedPct >= 100 ? undefined : forecastExhaustion(bucket, now);
  const level: QuotaLevel = bucket.disabled
    ? "disabled"
    : usedPct >= 100
      ? "empty"
      : usedPct >= 80 || forecastAt !== undefined
        ? "warn"
        : "ok";
  return { bucket, usedPct, windowElapsedPct, forecastAt, level };
}

/**
 * Filtert inaktive (`disabled`) Buckets aus, solange eine Gruppe aktive Einträge hat,
 * und berechnet Verbrauchsprozent, Zeitfenster-Anteil, Prognose und Warnstufe.
 */
/**
 * Blendet Kontingent-Gruppen aus, deren Name einen der Einträge enthält
 * (Groß-/Kleinschreibung egal), z. B. ["claude", "gpt"]. Leere Einträge zählen nicht.
 */
export function visibleQuotaGroups(groups: UsageGroup[] | undefined, hidden: readonly string[] | undefined): UsageGroup[] | undefined {
  const words = (hidden ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!groups || !words.length) return groups;
  return groups.filter((g) => !words.some((w) => g.name.toLowerCase().includes(w)));
}

export function prepareQuotaGroups(groups: UsageGroup[] | undefined, now = Date.now()): QuotaGroupView[] {
  if (!groups?.length) return [];
  const out: QuotaGroupView[] = [];
  for (const g of groups) {
    if (!g.buckets.length) continue;
    const active = g.buckets.filter((b) => !b.disabled);
    const chosen = active.length ? active : g.buckets;
    out.push({
      name: g.name,
      description: g.description,
      buckets: chosen.map((b) => buildQuotaBucketView(b, now)),
    });
  }
  return out;
}

/** Wählt bei sehr vielen Kontingenten (> COMPACT_BUCKET_LIMIT) die am stärksten ausgelasteten Einträge aus. */
export function selectCompactBuckets(groups: QuotaGroupView[], limit = 2): CompactQuotaItem[] {
  const flat: CompactQuotaItem[] = groups.flatMap((g) =>
    g.buckets.map((item) => ({ groupName: g.name, groupDescription: g.description, item })),
  );
  flat.sort((a, b) => {
    const dis = (a.item.level === "disabled" ? 1 : 0) - (b.item.level === "disabled" ? 1 : 0);
    if (dis !== 0) return dis;
    const pct = b.item.usedPct - a.item.usedPct;
    if (pct !== 0) return pct;
    return (a.item.forecastAt ? 0 : 1) - (b.item.forecastAt ? 0 : 1);
  });
  return flat.slice(0, limit);
}
