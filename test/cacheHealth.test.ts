import test from "node:test";
import assert from "node:assert/strict";
import {
  CACHE_TTL_MS,
  cacheWarmth,
  compactHint,
  CLAUDE_KEY_CACHE_TTL_MS,
  CLAUDE_PLAN_CACHE_TTL_MS,
  computeTurnCache,
  DEFAULT_COMPACT_HINT_TOKENS,
  isCompactCommand,
  shouldSuggestCompact,
} from "../src/shared/cacheHealth";
import { extractRecentChatContext } from "../src/shared/contextText";
import { aggregateAnalytics, type TurnAnalyticsEvent } from "../src/shared/analytics";
import { initialState, reducer } from "../webview/chat/state";

test("computeTurnCache: hitRate, first turn, idle_gap, model_switch, upstream", () => {
  const t0 = Date.UTC(2026, 11, 17, 10, 0, 0);

  // First turn is never counted as a miss
  const first = computeTurnCache({ input: 40_000, cacheRead: 0 }, undefined, { atMs: t0, model: "claude-sonnet" });
  assert.equal(first.isMiss, false);
  assert.equal(first.missReason, "first_turn");
  assert.equal(first.hitRate, 0);

  // Healthy warm hit
  const warm = computeTurnCache(
    { input: 5_000, cacheRead: 45_000 },
    { atMs: t0, model: "claude-sonnet" },
    { atMs: t0 + 60_000, model: "claude-sonnet" },
  );
  assert.equal(warm.isMiss, false);
  assert.equal(warm.hitRate, 0.9);
  assert.equal(warm.missReason, undefined);

  // Idle gap > 5 min
  const idle = computeTurnCache(
    { input: 30_000, cacheRead: 1_000 },
    { atMs: t0, model: "claude-sonnet" },
    { atMs: t0 + CACHE_TTL_MS + 10_000, model: "claude-sonnet" },
  );
  assert.equal(idle.isMiss, true);
  assert.equal(idle.missReason, "idle_gap");

  // Model switch mid-session
  const switched = computeTurnCache(
    { input: 25_000, cacheRead: 0 },
    { atMs: t0, model: "claude-sonnet" },
    { atMs: t0 + 30_000, model: "gemini-pro" },
  );
  assert.equal(switched.isMiss, true);
  assert.equal(switched.missReason, "model_switch");

  // Upstream eviction (same model, < 5 min, low hit rate)
  const upstream = computeTurnCache(
    { input: 20_000, cacheRead: 500 },
    { atMs: t0, model: "claude-sonnet" },
    { atMs: t0 + 45_000, model: "claude-sonnet" },
  );
  assert.equal(upstream.isMiss, true);
  assert.equal(upstream.missReason, "upstream");

  // Small turn (< 15k) is not flagged as a miss
  const small = computeTurnCache(
    { input: 2_000, cacheRead: 0 },
    { atMs: t0, model: "claude-sonnet" },
    { atMs: t0 + 45_000, model: "claude-sonnet" },
  );
  assert.equal(small.isMiss, false);
});

test("cacheWarmth: probabilistic warm (<5m), uncertain (5-60m or low last hit), cold (>=60m), hidden <15k", () => {
  const t0 = 1_000_000;
  assert.equal(cacheWarmth(undefined, 50_000, t0), null);
  assert.equal(cacheWarmth(t0, 10_000, t0 + 10_000), null);

  // < 5 min with healthy or unknown last hit -> warm
  const w1 = cacheWarmth(t0, 50_000, t0 + 4 * 60_000 + 30_000, 0.88);
  assert.deepEqual(w1, { state: "warm", elapsedMs: 270_000, remainingMs: 3_330_000, lastHitRate: 0.88 });
  const w2 = cacheWarmth(t0, 50_000, t0 + 30_000, undefined);
  assert.deepEqual(w2, { state: "warm", elapsedMs: 30_000, remainingMs: 3_570_000 });
  const wExactBoundary = cacheWarmth(t0, 50_000, t0 + 30_000, 0.2);
  assert.deepEqual(wExactBoundary, { state: "warm", elapsedMs: 30_000, remainingMs: 3_570_000, lastHitRate: 0.2 });
  const wNanHit = cacheWarmth(t0, 50_000, t0 + 30_000, Number.NaN);
  assert.deepEqual(wNanHit, { state: "warm", elapsedMs: 30_000, remainingMs: 3_570_000 });

  // < 5 min but last turn missed cache (< 20%) -> uncertain (low_hit)
  const lowHit = cacheWarmth(t0, 50_000, t0 + 30_000, 0.05);
  assert.deepEqual(lowHit, { state: "uncertain", elapsedMs: 30_000, remainingMs: 3_570_000, reason: "low_hit", lastHitRate: 0.05 });

  // 5-60 min -> uncertain (idle)
  const idleUnc = cacheWarmth(t0, 50_000, t0 + 5 * 60_000, 0.9);
  assert.deepEqual(idleUnc, { state: "uncertain", elapsedMs: 300_000, remainingMs: 3_300_000, reason: "idle", lastHitRate: 0.9 });

  // >= 60 min -> cold (idle), regardless of lastHitRate
  const cold = cacheWarmth(t0, 50_000, t0 + 60 * 60_000 + 5_000, 0.95);
  assert.deepEqual(cold, { state: "cold", elapsedMs: 3_605_000, remainingMs: 0, reason: "idle", lastHitRate: 0.95 });
  const coldLowHit = cacheWarmth(t0, 50_000, t0 + 60 * 60_000, 0.05);
  assert.deepEqual(coldLowHit, { state: "cold", elapsedMs: 3_600_000, remainingMs: 0, reason: "idle", lastHitRate: 0.05 });
});

test("shouldSuggestCompact: triggers on the token threshold OR 75% window, respects 0 disable", () => {
  assert.equal(DEFAULT_COMPACT_HINT_TOKENS, 200_000);
  assert.equal(shouldSuggestCompact({ used: 90_000, size: 1_000_000 }, 120_000).suggest, false);
  const byTokens = shouldSuggestCompact({ used: 125_000, size: 1_000_000 }, 120_000);
  assert.equal(byTokens.suggest, true);
  assert.equal(byTokens.reason, "tokens");

  // Disabled token hint still warns at 75%
  assert.equal(shouldSuggestCompact({ used: 200_000, size: 1_000_000 }, 0).suggest, false);
  const byPct = shouldSuggestCompact({ used: 760_000, size: 1_000_000 }, 0);
  assert.equal(byPct.suggest, true);
  assert.equal(byPct.reason, "percent");
});

test("Claude: known cache lifetime (1 h plan, 5 min own key), low last hit does not matter", () => {
  const t0 = 1_000_000, min = 60_000;
  assert.equal(cacheWarmth(t0, 50_000, t0 + 59 * min, 0.05, CLAUDE_PLAN_CACHE_TTL_MS)?.state, "warm");
  assert.equal(cacheWarmth(t0, 50_000, t0 + 60 * min, 0.99, CLAUDE_PLAN_CACHE_TTL_MS)?.state, "cold");
  assert.equal(cacheWarmth(t0, 50_000, t0 + 4 * min, 0.99, CLAUDE_KEY_CACHE_TTL_MS)?.state, "warm");
  assert.equal(cacheWarmth(t0, 50_000, t0 + 5 * min, 0.99, CLAUDE_KEY_CACHE_TTL_MS)?.state, "cold");
  const turn = (ttl?: number) => computeTurnCache({ input: 50_000, cacheRead: 0 }, { atMs: t0, model: "opus" }, { atMs: t0 + 20 * min, model: "opus" }, ttl).missReason;
  assert.equal(turn(), "idle_gap");
  assert.equal(turn(CLAUDE_PLAN_CACHE_TTL_MS), "upstream");
});

test("compactHint, Claude: nothing below 200k, then long, expiring, cold; full window first", () => {
  const t0 = 1_000_000, min = 60_000, size = 1_000_000;
  const hint = (used: number, afterMin: number, ttl = CLAUDE_PLAN_CACHE_TTL_MS, hintTokens?: number) =>
    compactHint({ used, size }, cacheWarmth(t0, used, t0 + afterMin * min, 0.9, ttl), { hintTokens, fixedTtlMs: ttl });
  assert.equal(hint(199_000, 1), null);
  assert.equal(hint(199_000, 90), null);
  assert.equal(hint(324_000, 1), "long");
  assert.equal(hint(324_000, 54), "long");
  assert.equal(hint(324_000, 55), "expiring");
  assert.equal(hint(324_000, 60), "cold");
  assert.equal(hint(760_000, 60), "full");
  assert.equal(hint(324_000, 4, CLAUDE_KEY_CACHE_TTL_MS), "long");
  assert.equal(hint(324_000, 5, CLAUDE_KEY_CACHE_TTL_MS), "cold");
  assert.equal(hint(324_000, 60, CLAUDE_PLAN_CACHE_TTL_MS, 0), null);
  assert.equal(compactHint({ used: 324_000, size }, null, { fixedTtlMs: CLAUDE_PLAN_CACHE_TTL_MS }), "long");
  assert.equal(compactHint(undefined, null), null);
});

test("compactHint, Antigravity: cold from 100k, never expiring, warning before its own compaction at 512k", () => {
  const t0 = 1_000_000, min = 60_000, size = 1_048_576;
  const hint = (used: number, afterMin: number, hintTokens?: number, autoCompactAt: number | undefined = 512_000) =>
    compactHint({ used, size }, cacheWarmth(t0, used, t0 + afterMin * min, 0.9), { hintTokens, autoCompactAt });
  assert.equal(hint(150_000, 1), null);
  assert.equal(hint(150_000, 59), null);
  assert.equal(hint(150_000, 60), "cold");
  assert.equal(hint(99_000, 60), null);
  assert.equal(hint(250_000, 58), "long");
  assert.equal(hint(383_000, 1), "long");
  assert.equal(hint(384_000, 60), "auto");
  assert.equal(hint(400_000, 1, 0), "auto");
  assert.equal(hint(150_000, 60, 0), null);
  assert.equal(hint(60_000, 60, 50_000), "cold");
  assert.equal(compactHint({ used: 400_000, size }, null, {}), "long");
});

test("extractRecentChatContext: extracts last 2 user+assistant turns, skips tools, clips cleanly", () => {
  const items = [
    { kind: "user", text: "Turn 1 question" },
    { kind: "tool", text: "ignored tool noise" },
    { kind: "text", text: "Turn 1 answer" },
    { kind: "user", text: "Turn 2 question" },
    { kind: "text", text: "Option 1\nOption 2\nOption 3: Analytics" },
    { kind: "user", text: "Turn 3 question" },
    { kind: "text", text: "Turn 3 answer" },
  ];
  const ctx = extractRecentChatContext(items, 4000, 2);
  assert.ok(ctx);
  assert.equal(ctx.includes("Turn 1"), false);
  assert.equal(ctx.includes("ignored tool noise"), false);
  assert.equal(ctx.includes("Option 3: Analytics"), true);
  assert.equal(ctx.includes("Turn 3 answer"), true);

  // Clipping keeps the most recent tail
  const longCtx = extractRecentChatContext([
    { kind: "user", text: "A".repeat(3000) },
    { kind: "text", text: "Latest option 3 details" },
  ], 500, 2);
  assert.ok(longCtx && longCtx.length <= 530);
  assert.equal(longCtx.includes("Latest option 3 details"), true);
  assert.equal(extractRecentChatContext([]), undefined);
});

test("aggregateAnalytics: cacheHealth diagnoses idleGap, modelSwitch, and upstream misses per session", () => {
  const base = Date.UTC(2026, 11, 17, 10, 0, 0);
  const turn = (offsetMs: number, sessionId: string, model: string, input: number, cacheRead: number): TurnAnalyticsEvent => ({
    v: 1, type: "turn", at: new Date(base + offsetMs).toISOString(), sessionId, model,
    source: "plan", durationMs: 1000, tokens: { input, output: 500, cacheRead, thought: 0, total: input + cacheRead + 500 },
    quotaDeltas: [], agents: [],
  });
  const events: TurnAnalyticsEvent[] = [
    turn(0, "s1", "claude", 30_000, 0),                    // first turn (not evaluated)
    turn(60_000, "s1", "claude", 2_000, 28_000),          // warm hit
    turn(420_000, "s1", "claude", 30_000, 1_000),         // idle_gap (+6 min)
    turn(450_000, "s1", "gemini-pro", 30_000, 0),         // model_switch
    turn(480_000, "s1", "gemini-pro", 25_000, 500),       // upstream
  ];
  const summary = aggregateAnalytics(events, "all", base + 500_000);
  assert.equal(summary.cacheHealth.evaluatedTurns, 4);
  assert.equal(summary.cacheHealth.misses, 3);
  assert.deepEqual(summary.cacheHealth.missesByReason, { idleGap: 1, modelSwitch: 1, upstream: 1 });
});

test("isCompactCommand: detects /compact prompts cleanly", () => {
  assert.equal(isCompactCommand("/compact"), true);
  assert.equal(isCompactCommand("  /compact  "), true);
  assert.equal(isCompactCommand("/COMPACT keep architecture notes"), true);
  assert.equal(isCompactCommand("/compactor"), false);
  assert.equal(isCompactCommand("please run /compact"), false);
  assert.equal(isCompactCommand(""), false);
});

test("chat state reducer: /compact clears stale pre-compaction context & warmth until next turn", () => {
  let s = initialState;
  // Session reaches 172k tokens
  s = reducer(s, { type: "host", msg: { type: "update", update: { sessionUpdate: "usage_update", used: 172_000, size: 1_000_000 } } });
  s = reducer(s, { type: "host", msg: { type: "turnEnd", stopReason: "end_turn" } });
  assert.equal(shouldSuggestCompact(s.context, 120_000).suggest, true);
  assert.ok(s.lastTurnEndAt);

  // User runs /compact; agy emits stale 174k usage_update from the checkpoint summarization call
  s = reducer(s, { type: "localPrompt", text: "/compact" });
  s = reducer(s, { type: "host", msg: { type: "turnStart" } });
  s = reducer(s, { type: "host", msg: { type: "update", update: { sessionUpdate: "usage_update", used: 174_000, size: 1_000_000 } } });
  s = reducer(s, { type: "host", msg: { type: "turnEnd", stopReason: "end_turn" } });

  assert.equal(s.context, undefined);
  assert.equal(s.lastTurnEndAt, undefined);
  assert.equal(s.compacted, true);
  assert.equal(s.compactCount, 1);
  assert.equal(shouldSuggestCompact(s.context).suggest, false);

  // Next real turn reports actual shrunken context (21k)
  s = reducer(s, { type: "localPrompt", text: "Continue" });
  s = reducer(s, { type: "host", msg: { type: "turnStart" } });
  s = reducer(s, { type: "host", msg: { type: "update", update: { sessionUpdate: "usage_update", used: 21_000, size: 1_000_000 } } });
  s = reducer(s, { type: "host", msg: { type: "turnEnd", stopReason: "end_turn" } });

  assert.equal(s.compacted, false);
  assert.deepEqual(s.context, { used: 21_000, size: 1_000_000 });
  assert.ok(s.lastTurnEndAt);
  assert.equal(shouldSuggestCompact(s.context).suggest, false);
});

test("chat state reducer: failed or cancelled /compact preserves previous context", () => {
  let s = initialState;
  s = reducer(s, { type: "host", msg: { type: "update", update: { sessionUpdate: "usage_update", used: 150_000, size: 1_000_000 } } });
  s = reducer(s, { type: "localPrompt", text: "/compact" });
  s = reducer(s, { type: "host", msg: { type: "turnStart" } });
  s = reducer(s, { type: "host", msg: { type: "turnEnd", stopReason: "error" } });

  assert.deepEqual(s.context, { used: 150_000, size: 1_000_000 });
  assert.equal(s.compacted, false);
  assert.equal(s.compactCount ?? 0, 0);
});
