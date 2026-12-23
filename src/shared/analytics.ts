// Browser-safe pure analytics types, pricing estimates, aggregation, and export helpers.
// Zero Node and zero vscode imports so both extension host and webviews can import it directly.
import { CACHE_MIN_INPUT_TOKENS, computeTurnCache } from "./cacheHealth";
import type { ReplayAnalyticsMeta } from "./protocol";

export type AnalyticsRange = "today" | "7d" | "30d" | "all";

export type SavingsKind =
  | "watchdog_stop"
  | "budget_stop"
  | "model_downgrade"
  | "quota_fallback"
  | "gemini_handoff"
  | "gemini_handoff_answered";

export interface TurnAnalyticsEvent {
  v: 1;
  type: "turn";
  at: string; // ISO 8601
  sessionId: string;
  workspace?: string; // basename only
  model?: string;
  source: "plan" | "reserve";
  provider?: "claude"; // Claude's own plan, not Antigravity quota
  durationMs: number;
  stopReason?: string;
  tokens: {
    input: number; // uncached, including what is newly written to the cache
    output: number;
    cacheRead: number;
    thought: number;
    total: number;
  };
  estimatedUsd?: number; // populated for source === "reserve"
  quotaDeltas: Array<{ group: string; window: string; used: number }>; // fraction 0..1
  agents: Array<{ role: string; main: boolean; model?: string; tokens: number }>;
}

export interface SavingsAnalyticsEvent {
  v: 1;
  type: "saving";
  at: string;
  kind: SavingsKind;
  workspace?: string;
  detail?: string; // short non-sensitive label (<= 80 chars)
  tokensEstimated?: number;
}

export type AnalyticsEvent = TurnAnalyticsEvent | SavingsAnalyticsEvent;

export interface QuotaWindowTotal {
  group: string;
  window: string;
  usedPct: number; // cumulative percentage (e.g. 42.5)
}

export interface SavingsSummary {
  total: number;
  watchdogStops: number;
  budgetStops: number;
  modelDowngrades: number;
  quotaFallbacks: number;
  geminiHandoffs: number;
  geminiHandoffsAnswered: number;
  handoffTokens: number;
}

export interface ModelBreakdown {
  model: string;
  turns: number;
  tokens: number;
  weeklyQuotaPct: number;
  reserveUsd: number;
}

export interface RoleBreakdown {
  role: string;
  main: boolean;
  turns: number;
  tokens: number;
  topModel?: string;
}

export interface WorkspaceBreakdown {
  workspace: string;
  turns: number;
  tokens: number;
  weeklyQuotaPct: number;
  reserveUsd: number;
}

export interface DailyPoint {
  date: string; // local YYYY-MM-DD
  turns: number;
  tokens: number;
  weeklyQuotaPct: number;
  reserveUsd: number;
  savings: number;
}

export interface AnalyticsTip {
  id: string;
  kind: "expensive_role" | "repeated_loops" | "low_cache" | "high_reserve";
  cta: "studio" | "firewall" | "settings";
  params: Record<string, string | number>;
}

export interface CacheHealthSummary {
  cachedTokens: number;
  uncachedInputTokens: number;
  evaluatedTurns: number;
  misses: number;
  missesByReason: {
    idleGap: number;
    modelSwitch: number;
    upstream: number;
  };
}

export interface AnalyticsSummary {
  range: AnalyticsRange;
  turnCount: number;
  totalTokens: number;
  cacheHitRate: number; // 0..1
  cacheHealth: CacheHealthSummary;
  reserveUsd: number;
  reserveTurns: number;
  quotaByWindow: QuotaWindowTotal[];
  savings: SavingsSummary;
  byModel: ModelBreakdown[];
  byRole: RoleBreakdown[];
  byWorkspace: WorkspaceBreakdown[];
  daily: DailyPoint[];
  tips: AnalyticsTip[];
}

const DAY_MS = 86_400_000;

interface ModelRates {
  input: number;
  cacheRead: number;
  output: number;
}

// Listenpreise der Gemini API in $ pro 1 M Tokens (Stand Dezember 2026, aistudio.google.com/docs/pricing).
// Gemini 4 berechnet gelesenen Cache mit 5 % des Eingabepreises.
// Ab 12. Januar 2027 kostet Cache-Schreiben das 1,25-Fache; dafür fehlt in den Nutzungsdaten noch eine Zahl.
const RATES_CARBON: ModelRates = { input: 4.0, cacheRead: 0.2, output: 20.0 };
const RATES_NEON: ModelRates = { input: 3.0, cacheRead: 0.15, output: 15.0 };
const RATES_HYDROGEN: ModelRates = { input: 1.5, cacheRead: 0.075, output: 7.5 };
const RATES_FLASH_LITE: ModelRates = { input: 0.1, cacheRead: 0.025, output: 0.4 };
const RATES_FLASH: ModelRates = { input: 0.3, cacheRead: 0.075, output: 2.5 };
const RATES_PRO: ModelRates = { input: 1.25, cacheRead: 0.31, output: 10.0 };
/** Unbekanntes Modell: wie Neon (das Standardmodell der Reserve) statt zu billig. */
const RATES_DEFAULT: ModelRates = RATES_NEON;

const nonNeg = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;
const WEEKLY_WINDOW_RE = /week|7d/i;

/** Aggregates turn count, cumulative weekly/7d quota %, reserve USD, and deduplicated models for a session. */
export function sessionAnalyticsMeta(
  events: readonly AnalyticsEvent[],
  sessionId: string,
): ReplayAnalyticsMeta | undefined {
  if (!sessionId) return undefined;
  let turns = 0;
  let weeklyQuotaPct = 0;
  let reserveUsd = 0;
  const models = new Set<string>();

  for (const event of events) {
    if (event.type !== "turn" || event.sessionId !== sessionId) continue;
    turns += 1;
    for (const d of event.quotaDeltas ?? []) {
      if (typeof d.window === "string" && WEEKLY_WINDOW_RE.test(d.window)) {
        weeklyQuotaPct += nonNeg(d.used) * 100;
      }
    }
    if (typeof event.estimatedUsd === "number" && Number.isFinite(event.estimatedUsd) && event.estimatedUsd >= 0) {
      reserveUsd += event.estimatedUsd;
    }
    const model = event.model?.trim();
    if (model) models.add(model);
  }

  if (turns === 0) return undefined;
  return {
    turns,
    weeklyQuotaPct: round4(weeklyQuotaPct),
    reserveUsd: round4(reserveUsd),
    models: [...models],
  };
}

/** Formats a timestamp (default now) as local YYYY-MM-DD. */
export function localDateKey(ms = Date.now()): string {
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function ratesForModel(model: string | undefined): ModelRates {
  if (!model) return RATES_DEFAULT;
  if (/carbon/i.test(model)) return RATES_CARBON;
  if (/neon/i.test(model)) return RATES_NEON;
  if (/hydrogen|helium/i.test(model)) return RATES_HYDROGEN;
  if (/flash[-_ ]?lite/i.test(model)) return RATES_FLASH_LITE;
  if (/flash/i.test(model)) return RATES_FLASH;
  if (/pro/i.test(model)) return RATES_PRO;
  return RATES_DEFAULT;
}

/** Estimates approximate Gemini Reserve API cost in USD from token counts. */
export function estimateReserveUsd(
  model: string | undefined,
  tokens: { input: number; output: number; cacheRead?: number; thought?: number },
): number {
  // agy meldet getrennt: input ohne Cache-Treffer, output einschließlich Denk-Tokens
  // (gemessen: input + output + cacheRead = total). Nichts abziehen und nichts doppelt zählen.
  const uncachedInput = nonNeg(tokens.input);
  const output = nonNeg(tokens.output);
  const cacheRead = nonNeg(tokens.cacheRead);
  const rate = ratesForModel(model);
  const usd = (uncachedInput * rate.input + cacheRead * rate.cacheRead + output * rate.output) / 1_000_000;
  return Math.max(0, round4(usd));
}

function buildChronologicalDates(nowMs: number, days: number): string[] {
  const base = new Date(nowMs);
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i);
    out.push(localDateKey(d.getTime()));
  }
  return out;
}

function emptyDailyPoint(date: string): DailyPoint {
  return { date, turns: 0, tokens: 0, weeklyQuotaPct: 0, reserveUsd: 0, savings: 0 };
}

function turnWeeklyQuotaPct(event: TurnAnalyticsEvent): number {
  let maxWeekly = 0;
  for (const d of event.quotaDeltas ?? []) {
    if (d.window === "weekly") {
      maxWeekly = Math.max(maxWeekly, nonNeg(d.used) * 100);
    }
  }
  return maxWeekly;
}

function turnReserveCost(event: TurnAnalyticsEvent): number {
  if (event.source !== "reserve") return 0;
  if (typeof event.estimatedUsd === "number" && Number.isFinite(event.estimatedUsd) && event.estimatedUsd >= 0) {
    return event.estimatedUsd;
  }
  return estimateReserveUsd(event.model, event.tokens);
}

function inRange(ts: number, range: AnalyticsRange, now: number, todayKey: string): boolean {
  if (!Number.isFinite(ts)) return false;
  switch (range) {
    case "today":
      return localDateKey(ts) === todayKey;
    case "7d": {
      const base = new Date(now);
      const start = new Date(base.getFullYear(), base.getMonth(), base.getDate() - 6).getTime();
      const end = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1).getTime();
      return ts >= start && ts < end;
    }
    case "30d": {
      const base = new Date(now);
      const start = new Date(base.getFullYear(), base.getMonth(), base.getDate() - 29).getTime();
      const end = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1).getTime();
      return ts >= start && ts < end;
    }
    case "all":
      return true;
  }
}

function applySavingEvent(savings: SavingsSummary, event: SavingsAnalyticsEvent, dayPoint: DailyPoint | undefined): void {
  if (event.kind !== "gemini_handoff_answered") savings.total += 1;
  switch (event.kind) {
    case "watchdog_stop":
      savings.watchdogStops += 1;
      break;
    case "budget_stop":
      savings.budgetStops += 1;
      break;
    case "model_downgrade":
      savings.modelDowngrades += 1;
      break;
    case "quota_fallback":
      savings.quotaFallbacks += 1;
      break;
    case "gemini_handoff":
      savings.geminiHandoffs += 1;
      savings.handoffTokens += nonNeg(event.tokensEstimated);
      break;
    case "gemini_handoff_answered":
      savings.geminiHandoffsAnswered += 1;
      break;
  }
  if (dayPoint && event.kind !== "gemini_handoff_answered") dayPoint.savings += 1;
}

interface UsageBucket {
  turns: number;
  tokens: number;
  weeklyQuotaPct: number;
  reserveUsd: number;
}

function addUsageBucket(
  map: Map<string, UsageBucket>,
  key: string,
  tokens: number,
  weeklyQuotaPct: number,
  reserveUsd: number,
): void {
  const entry = map.get(key) ?? { turns: 0, tokens: 0, weeklyQuotaPct: 0, reserveUsd: 0 };
  entry.turns += 1;
  entry.tokens += tokens;
  entry.weeklyQuotaPct += weeklyQuotaPct;
  entry.reserveUsd += reserveUsd;
  map.set(key, entry);
}

/** Aggregates raw analytics events into KPIs, breakdowns, daily series, and deterministic tips. */
export function aggregateAnalytics(
  events: AnalyticsEvent[],
  range: AnalyticsRange,
  now = Date.now(),
): AnalyticsSummary {
  const todayKey = localDateKey(now);
  const dailyMap = new Map<string, DailyPoint>();
  if (range === "7d") {
    for (const date of buildChronologicalDates(now, 7)) dailyMap.set(date, emptyDailyPoint(date));
  } else if (range === "30d") {
    for (const date of buildChronologicalDates(now, 30)) dailyMap.set(date, emptyDailyPoint(date));
  }

  let turnCount = 0;
  let totalTokens = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let reserveUsd = 0;
  let reserveTurns = 0;

  const savings: SavingsSummary = {
    total: 0,
    watchdogStops: 0,
    budgetStops: 0,
    modelDowngrades: 0,
    quotaFallbacks: 0,
    geminiHandoffs: 0,
    geminiHandoffsAnswered: 0,
    handoffTokens: 0,
  };

  const quotaMap = new Map<string, QuotaWindowTotal>();
  const modelMap = new Map<string, UsageBucket>();
  const workspaceMap = new Map<string, UsageBucket>();
  const roleMap = new Map<
    string,
    { role: string; main: boolean; turns: number; tokens: number; modelTokens: Map<string, number> }
  >();

  const fixedDailyRange = range === "7d" || range === "30d";
  const inRangeTurns: Array<{ ts: number; event: TurnAnalyticsEvent }> = [];
  const getDaily = (date: string): DailyPoint | undefined => {
    const existing = dailyMap.get(date);
    if (existing || fixedDailyRange) return existing;
    const created = emptyDailyPoint(date);
    dailyMap.set(date, created);
    return created;
  };

  for (const event of events) {
    const ts = Date.parse(event.at);
    if (!inRange(ts, range, now, todayKey)) continue;
    const dayPoint = getDaily(localDateKey(ts));

    if (event.type === "saving") {
      applySavingEvent(savings, event, dayPoint);
      continue;
    }

    turnCount += 1;
    inRangeTurns.push({ ts, event });
    const tokensTotal = nonNeg(event.tokens?.total);
    totalTokens += tokensTotal;
    totalInput += nonNeg(event.tokens?.input);
    totalCacheRead += nonNeg(event.tokens?.cacheRead);

    const turnUsd = turnReserveCost(event);
    if (event.source === "reserve") {
      reserveTurns += 1;
      reserveUsd += turnUsd;
    }

    const turnWeeklyPct = turnWeeklyQuotaPct(event);
    for (const d of event.quotaDeltas ?? []) {
      const pct = nonNeg(d.used) * 100;
      if (pct <= 0) continue;
      const qKey = `${d.group}\0${d.window}`;
      const existing = quotaMap.get(qKey);
      if (existing) existing.usedPct += pct;
      else quotaMap.set(qKey, { group: d.group, window: d.window, usedPct: pct });
    }

    addUsageBucket(modelMap, event.model?.trim() || "unknown", tokensTotal, turnWeeklyPct, turnUsd);
    const workspaceKey = event.workspace?.trim();
    if (workspaceKey) addUsageBucket(workspaceMap, workspaceKey, tokensTotal, turnWeeklyPct, turnUsd);

    const seenRoles = new Set<string>();
    for (const agent of event.agents ?? []) {
      const roleKey = agent.role?.trim();
      if (!roleKey) continue;
      let roleEntry = roleMap.get(roleKey);
      if (!roleEntry) {
        roleEntry = { role: roleKey, main: Boolean(agent.main), turns: 0, tokens: 0, modelTokens: new Map() };
        roleMap.set(roleKey, roleEntry);
      } else if (agent.main) {
        roleEntry.main = true;
      }
      if (!seenRoles.has(roleKey)) {
        seenRoles.add(roleKey);
        roleEntry.turns += 1;
      }
      const agentTokens = nonNeg(agent.tokens);
      roleEntry.tokens += agentTokens;
      const agentModel = agent.model?.trim() || (agent.main ? event.model?.trim() : undefined);
      if (agentModel) {
        roleEntry.modelTokens.set(agentModel, (roleEntry.modelTokens.get(agentModel) ?? 0) + agentTokens);
      }
    }

    if (dayPoint) {
      dayPoint.turns += 1;
      dayPoint.tokens += tokensTotal;
      dayPoint.weeklyQuotaPct += turnWeeklyPct;
      dayPoint.reserveUsd += turnUsd;
    }
  }

  const denom = totalInput + totalCacheRead;
  const cacheHitRate = denom > 0 ? totalCacheRead / denom : 0;
  const roundedReserveUsd = round4(reserveUsd);

  const quotaByWindow = [...quotaMap.values()]
    .map((q) => ({ ...q, usedPct: round4(q.usedPct) }))
    .sort((a, b) => b.usedPct - a.usedPct || a.group.localeCompare(b.group) || a.window.localeCompare(b.window));

  const byModel: ModelBreakdown[] = [...modelMap.entries()]
    .map(([model, b]) => ({
      model,
      turns: b.turns,
      tokens: b.tokens,
      weeklyQuotaPct: round4(b.weeklyQuotaPct),
      reserveUsd: round4(b.reserveUsd),
    }))
    .sort((a, b) => b.tokens - a.tokens || b.turns - a.turns || a.model.localeCompare(b.model));

  const byWorkspace: WorkspaceBreakdown[] = [...workspaceMap.entries()]
    .map(([workspace, b]) => ({
      workspace,
      turns: b.turns,
      tokens: b.tokens,
      weeklyQuotaPct: round4(b.weeklyQuotaPct),
      reserveUsd: round4(b.reserveUsd),
    }))
    .sort((a, b) => b.tokens - a.tokens || b.turns - a.turns || a.workspace.localeCompare(b.workspace));

  const byRole: RoleBreakdown[] = [...roleMap.values()]
    .map((r) => {
      let topModel: string | undefined;
      let topTokens = -1;
      for (const [m, t] of r.modelTokens) {
        if (t > topTokens) {
          topTokens = t;
          topModel = m;
        }
      }
      return { role: r.role, main: r.main, turns: r.turns, tokens: r.tokens, ...(topModel ? { topModel } : {}) };
    })
    .sort((a, b) => b.tokens - a.tokens || b.turns - a.turns || a.role.localeCompare(b.role));

  const daily = [...dailyMap.values()]
    .map((d) => ({ ...d, weeklyQuotaPct: round4(d.weeklyQuotaPct), reserveUsd: round4(d.reserveUsd) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const cacheHealth = buildCacheHealth(inRangeTurns, totalCacheRead, totalInput);
  const tips = buildTips({ byRole, savings, turnCount, totalTokens, cacheHitRate, reserveUsd: roundedReserveUsd });

  return {
    range,
    turnCount,
    totalTokens,
    cacheHitRate,
    cacheHealth,
    reserveUsd: roundedReserveUsd,
    reserveTurns,
    quotaByWindow,
    savings,
    byModel,
    byRole,
    byWorkspace,
    daily,
    tips,
  };
}

function buildCacheHealth(
  turns: Array<{ ts: number; event: TurnAnalyticsEvent }>,
  cachedTokens: number,
  uncachedInputTokens: number,
): CacheHealthSummary {
  const ordered = [...turns].sort((a, b) => a.ts - b.ts);
  const lastBySession = new Map<string, { atMs: number; model?: string }>();
  let evaluatedTurns = 0;
  let misses = 0;
  const missesByReason = { idleGap: 0, modelSwitch: 0, upstream: 0 };

  for (const { ts, event } of ordered) {
    const prev = lastBySession.get(event.sessionId);
    const input = nonNeg(event.tokens?.input);
    const cacheRead = nonNeg(event.tokens?.cacheRead);
    const stats = computeTurnCache(
      { input, cacheRead },
      prev,
      { atMs: ts, model: event.model },
    );
    if (prev && input + cacheRead >= CACHE_MIN_INPUT_TOKENS) {
      evaluatedTurns += 1;
      if (stats.isMiss) {
        misses += 1;
        if (stats.missReason === "idle_gap") missesByReason.idleGap += 1;
        else if (stats.missReason === "model_switch") missesByReason.modelSwitch += 1;
        else missesByReason.upstream += 1;
      }
    }
    lastBySession.set(event.sessionId, { atMs: ts, model: event.model });
  }

  return { cachedTokens, uncachedInputTokens, evaluatedTurns, misses, missesByReason };
}

function buildTips(ctx: {
  byRole: RoleBreakdown[];
  savings: SavingsSummary;
  turnCount: number;
  totalTokens: number;
  cacheHitRate: number;
  reserveUsd: number;
}): AnalyticsTip[] {
  const tips: AnalyticsTip[] = [];
  const totalSubagentTokens = ctx.byRole.reduce((sum, r) => (r.main ? sum : sum + r.tokens), 0);

  if (totalSubagentTokens > 0) {
    const expensive = ctx.byRole.find(
      (r) =>
        !r.main &&
        r.tokens >= 50_000 &&
        r.turns >= 2 &&
        r.tokens / totalSubagentTokens >= 0.3 &&
        /(pro|neon)/i.test(r.topModel ?? ""),
    );
    if (expensive) {
      const share = expensive.tokens / totalSubagentTokens;
      tips.push({
        id: `expensive_role:${expensive.role}`,
        kind: "expensive_role",
        cta: "studio",
        params: {
          role: expensive.role,
          sharePct: Math.round(share * 100),
          model: expensive.topModel ?? "",
        },
      });
    }
  }

  if (ctx.savings.watchdogStops >= 2) {
    tips.push({
      id: "repeated_loops",
      kind: "repeated_loops",
      cta: "firewall",
      params: { count: ctx.savings.watchdogStops },
    });
  }

  if (ctx.turnCount >= 5 && ctx.totalTokens / ctx.turnCount > 150_000 && ctx.cacheHitRate < 0.3) {
    tips.push({
      id: "low_cache",
      kind: "low_cache",
      cta: "settings",
      params: {
        avgTokens: Math.round(ctx.totalTokens / ctx.turnCount),
        cachePct: Math.round(ctx.cacheHitRate * 100),
      },
    });
  }

  if (ctx.reserveUsd >= 5) {
    tips.push({
      id: "high_reserve",
      kind: "high_reserve",
      cta: "settings",
      params: { usd: Number(ctx.reserveUsd.toFixed(2)) },
    });
  }

  return tips.slice(0, 3);
}

function csvStringCell(raw: string): string {
  // Neutralize spreadsheet formula triggers before RFC-4180 quoting.
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[,"\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function csvNumericCell(value: number | ""): string {
  return value === "" ? "" : String(value);
}

const CSV_HEADER =
  "at,type,kind_or_source,workspace,model,tokens_total,tokens_input,tokens_output,tokens_cache,weekly_quota_pct,estimated_usd,detail";

/** Exports analytics events to RFC-4180 CSV with formula-injection neutralization. */
export function exportCsv(events: AnalyticsEvent[]): string {
  const rows: string[] = [CSV_HEADER];
  for (const event of events) {
    if (event.type === "turn") {
      const weeklyPct = round4(turnWeeklyQuotaPct(event));
      const estimatedUsd = event.source === "reserve" ? round4(turnReserveCost(event)) : "";
      rows.push(
        [
          csvStringCell(event.at),
          csvStringCell("turn"),
          csvStringCell(event.source),
          csvStringCell(event.workspace ?? ""),
          csvStringCell(event.model ?? ""),
          csvNumericCell(nonNeg(event.tokens?.total)),
          csvNumericCell(nonNeg(event.tokens?.input)),
          csvNumericCell(nonNeg(event.tokens?.output)),
          csvNumericCell(nonNeg(event.tokens?.cacheRead)),
          csvNumericCell(weeklyPct),
          csvNumericCell(estimatedUsd),
          csvStringCell(event.stopReason ?? ""),
        ].join(","),
      );
    } else {
      rows.push(
        [
          csvStringCell(event.at),
          csvStringCell("saving"),
          csvStringCell(event.kind),
          csvStringCell(event.workspace ?? ""),
          csvStringCell(""),
          csvNumericCell(event.tokensEstimated !== undefined ? nonNeg(event.tokensEstimated) : ""),
          csvNumericCell(""),
          csvNumericCell(""),
          csvNumericCell(""),
          csvNumericCell(""),
          csvNumericCell(""),
          csvStringCell(event.detail ?? ""),
        ].join(","),
      );
    }
  }
  return `${rows.join("\n")}\n`;
}

/** Exports analytics events as formatted JSON. */
export function exportJson(events: AnalyticsEvent[]): string {
  return `${JSON.stringify(events, null, 2)}\n`;
}
