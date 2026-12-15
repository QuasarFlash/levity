// Aufbereitung der Kontingent-Daten für die linke Seitenleiste (ohne vscode-Abhängigkeit).
import type { UsageBucket, UsageGroup } from "./protocol";
import { forecastExhaustion, windowRemainingFraction } from "./forecast";

export const COMPACT_BUCKET_LIMIT = 4;

export type QuotaLevel = "ok" | "warn" | "empty" | "disabled";

export interface QuotaBucketView {
  bucket: UsageBucket;
  remainingPct: number;
  windowRemainingPct?: number;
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
  const clamped = Math.max(0, Math.min(1, bucket.remainingFraction));
  const remainingPct = clamped <= 0 ? 0 : Math.min(100, Math.max(1, Math.round(clamped * 100)));
  const winFrac = windowRemainingFraction(bucket, now);
  const windowRemainingPct = winFrac !== undefined ? Math.round(winFrac * 100) : undefined;
  const forecastAt = bucket.disabled || remainingPct <= 0 ? undefined : forecastExhaustion(bucket, now);
  const level: QuotaLevel = bucket.disabled
    ? "disabled"
    : remainingPct <= 0
      ? "empty"
      : remainingPct <= 20 || forecastAt !== undefined
        ? "warn"
        : "ok";
  return { bucket, remainingPct, windowRemainingPct, forecastAt, level };
}

/**
 * Filtert inaktive (`disabled`) Buckets aus, solange eine Gruppe aktive Einträge hat,
 * und berechnet Restprozent, Zeitfenster-Restanteil, Prognose und Warnstufe.
 */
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

/** Wählt bei sehr vielen Kontingenten (> COMPACT_BUCKET_LIMIT) die kritischsten Einträge aus. */
export function selectCompactBuckets(groups: QuotaGroupView[], limit = 2): CompactQuotaItem[] {
  const flat: CompactQuotaItem[] = groups.flatMap((g) =>
    g.buckets.map((item) => ({ groupName: g.name, groupDescription: g.description, item })),
  );
  flat.sort((a, b) => {
    const dis = (a.item.level === "disabled" ? 1 : 0) - (b.item.level === "disabled" ? 1 : 0);
    if (dis !== 0) return dis;
    const pct = a.item.remainingPct - b.item.remainingPct;
    if (pct !== 0) return pct;
    return (a.item.forecastAt ? 0 : 1) - (b.item.forecastAt ? 0 : 1);
  });
  return flat.slice(0, limit);
}
