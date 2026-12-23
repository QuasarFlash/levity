// Browser-safe pure Active Quota Firewall policy, thresholds, and daily quota helpers.
// Zero Node and zero vscode imports so both extension host and webviews can import it directly.

import { localDateKey, type AnalyticsEvent } from "./analytics";
import type { WatchAlert } from "./protocol";

export type WatchdogAction = "autoStopLoops" | "autoStopAll" | "warn";
export type WatchdogSensitivity = "strict" | "balanced" | "relaxed";
export type BudgetAction = "autoStop" | "warn";

export interface WatchdogThresholds {
  loopWindow: number;
  loopRepeats: number;
  stallMs: number;
  burnTokens: number;
  burnOutputTokens: number;
}

const WATCHDOG_PRESETS: Record<WatchdogSensitivity, WatchdogThresholds> = {
  strict: {
    loopWindow: 6,
    loopRepeats: 3,
    stallMs: 5 * 60_000,
    burnTokens: 750_000,
    burnOutputTokens: 75_000,
  },
  balanced: {
    loopWindow: 8,
    loopRepeats: 4,
    stallMs: 10 * 60_000,
    burnTokens: 1_500_000,
    burnOutputTokens: 150_000,
  },
  relaxed: {
    loopWindow: 10,
    loopRepeats: 6,
    stallMs: 20 * 60_000,
    burnTokens: 3_000_000,
    burnOutputTokens: 300_000,
  },
};

/** Normalizes an unknown config value to a valid WatchdogAction (default "autoStopLoops"). */
export function normalizeWatchdogAction(v: unknown): WatchdogAction {
  if (v === "autoStopLoops" || v === "autoStopAll" || v === "warn") return v;
  return "autoStopLoops";
}

/** Normalizes an unknown config value to a valid WatchdogSensitivity (default "balanced"). */
export function normalizeWatchdogSensitivity(v: unknown): WatchdogSensitivity {
  if (v === "strict" || v === "balanced" || v === "relaxed") return v;
  return "balanced";
}

/** Normalizes an unknown config value to a valid BudgetAction (default "autoStop"). */
export function normalizeBudgetAction(v: unknown): BudgetAction {
  if (v === "autoStop" || v === "warn") return v;
  return "autoStop";
}

/** Returns a copy of the Watchdog thresholds for the given sensitivity preset. */
export function watchdogThresholds(sensitivity: WatchdogSensitivity): WatchdogThresholds {
  return { ...WATCHDOG_PRESETS[normalizeWatchdogSensitivity(sensitivity)] };
}

/** Returns whether a Watchdog alert should auto-stop the active turn under the configured action. */
export function shouldAutoStopWatchdog(kind: WatchAlert["kind"], action: WatchdogAction): boolean {
  switch (action) {
    case "warn":
      return false;
    case "autoStopLoops":
      return kind === "loop";
    case "autoStopAll":
      return true;
  }
}

/** Returns whether hitting the per-answer budget should auto-stop the active turn. */
export function shouldAutoStopBudget(action: BudgetAction): boolean {
  return action === "autoStop";
}

/** Computes today's local-calendar-day weekly quota usage percentage across recorded turns. */
export function dailyWeeklyQuotaUsedPct(events: AnalyticsEvent[], now = Date.now()): number {
  const todayKey = localDateKey(now);
  let sum = 0;
  for (const e of events) {
    if (e.type !== "turn" || e.provider === "claude") continue; // the limit is for Antigravity quota
    const ts = Date.parse(e.at);
    if (!Number.isFinite(ts) || localDateKey(ts) !== todayKey) continue;
    let maxWeekly = 0;
    for (const d of e.quotaDeltas ?? []) {
      if (d.window === "weekly" && typeof d.used === "number" && Number.isFinite(d.used) && d.used > 0) {
        maxWeekly = Math.max(maxWeekly, d.used * 100);
      }
    }
    sum += maxWeekly;
  }
  return Math.round(sum * 100) / 100;
}

/** Evaluates whether daily weekly-quota usage has reached or exceeded a positive daily limit percentage. */
export function checkDailyQuotaLimit(
  usedPct: number,
  limitPct: number,
): { exceeded: boolean; usedPct: number; limitPct: number } {
  const exceeded = Number.isFinite(limitPct) && Number.isFinite(usedPct) && limitPct > 0 && usedPct >= limitPct;
  return { exceeded, usedPct, limitPct };
}
