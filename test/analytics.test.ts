import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  aggregateAnalytics,
  estimateReserveUsd,
  exportCsv,
  exportJson,
  localDateKey,
  type AnalyticsEvent,
  type SavingsAnalyticsEvent,
  type TurnAnalyticsEvent,
} from "../src/shared/analytics";
import {
  AnalyticsStore,
  MAX_ANALYTICS_BYTES,
  MAX_ANALYTICS_EVENTS,
  TRIM_ANALYTICS_EVENTS,
} from "../src/features/analyticsStore";

const tmpDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

after(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function makeTurn(overrides: Partial<TurnAnalyticsEvent> = {}): TurnAnalyticsEvent {
  return {
    v: 1,
    type: "turn",
    at: new Date(2026, 11, 16, 12, 0, 0).toISOString(),
    sessionId: "sess-1",
    workspace: "agy-vscode",
    model: "gemini-3.8-flash",
    source: "plan",
    durationMs: 1200,
    tokens: {
      input: 10_000,
      output: 2_000,
      cacheRead: 5_000,
      thought: 500,
      total: 12_500,
    },
    quotaDeltas: [],
    agents: [{ role: "Main agent", main: true, model: "gemini-3.8-flash", tokens: 12_500 }],
    ...overrides,
  };
}

function makeSaving(overrides: Partial<SavingsAnalyticsEvent> = {}): SavingsAnalyticsEvent {
  return {
    v: 1,
    type: "saving",
    at: new Date(2026, 11, 16, 12, 5, 0).toISOString(),
    kind: "watchdog_stop",
    workspace: "agy-vscode",
    detail: "loop detected",
    ...overrides,
  };
}

test("estimateReserveUsd: pricing tiers ordering, Gemini 4 rates, thought tokens, cacheRead discount, unknown fallback", () => {
  const tokens = { input: 1_000_000, output: 100_000, cacheRead: 0 };
  const flashLite = estimateReserveUsd("gemini-2.5-flash-lite", tokens);
  const flash = estimateReserveUsd("gemini-3.8-flash", tokens);
  const pro = estimateReserveUsd("gemini-2.5-pro", tokens);
  const hydrogen = estimateReserveUsd("gemini-4-hydrogen", tokens);
  const neon = estimateReserveUsd("gemini-4-neon", tokens);
  const carbon = estimateReserveUsd("gemini-4-carbon", tokens);
  const unknown = estimateReserveUsd("custom-mystery-model", tokens);

  assert.ok(flashLite < flash, `expected flash-lite (${flashLite}) < flash (${flash})`);
  assert.ok(flash < pro, `expected flash (${flash}) < pro (${pro})`);
  assert.ok(pro <= hydrogen, `expected pro (${pro}) <= hydrogen (${hydrogen})`);
  assert.ok(hydrogen < neon, `expected hydrogen (${hydrogen}) < neon (${neon})`);
  assert.ok(neon < carbon, `expected neon (${neon}) < carbon (${carbon})`);
  assert.equal(unknown, neon, "unknown model defaults to Neon (conservative reserve default)");
  assert.equal(estimateReserveUsd(undefined, tokens), neon);

  // Exact tier checks:
  // flash-lite: 1M * 0.10 + 0.1M * 0.40 = 0.14
  assert.equal(flashLite, 0.14);
  // flash: 1M * 0.30 + 0.1M * 2.50 = 0.55
  assert.equal(flash, 0.55);
  // pro: 1M * 1.25 + 0.1M * 10.00 = 2.25
  assert.equal(pro, 2.25);
  // hydrogen: 1M * 1.50 + 0.1M * 7.50 = 2.25
  assert.equal(hydrogen, 2.25);
  // neon: 1M * 3.00 + 0.1M * 15.00 = 4.50
  assert.equal(neon, 4.5);
  // carbon: 1M * 4.00 + 0.1M * 20.00 = 6.00
  assert.equal(carbon, 6.0);
  assert.equal(estimateReserveUsd("gemini_flash_lite", tokens), 0.14);

  // Thought tokens are billed at output rate
  const withThought = estimateReserveUsd("gemini-4-neon", {
    input: 1_000_000,
    output: 100_000,
    thought: 100_000,
    cacheRead: 0,
  });
  // thought ist in output enthalten: 1M * 3.00 + 0.1M * 15.00 = 4.50
  assert.equal(withThought, 4.5);

  // Discounted cacheRead reduces cost compared to uncached input
  const cached = estimateReserveUsd("gemini-3.8-flash", {
    input: 200_000,
    output: 100_000,
    cacheRead: 800_000,
  });
  // uncached = 200k * 0.30/1M = 0.06; cache = 800k * 0.075/1M = 0.06; output = 0.25 => 0.37
  assert.equal(cached, 0.37);
  assert.ok(cached < flash);

  // Neon cacheRead uses 5% input rate ($0.15/1M)
  const neonCached = estimateReserveUsd("gemini-4-neon", {
    input: 200_000,
    output: 100_000,
    cacheRead: 800_000,
  });
  // uncached = 200k * 3.00 = 0.60; cache = 800k * 0.15 = 0.12; output = 1.50 => 2.22
  assert.equal(neonCached, 2.22);
  assert.equal(estimateReserveUsd("gemini-helium", tokens), hydrogen);

  // Zero tokens -> 0
  assert.equal(estimateReserveUsd("gemini-4-neon", { input: 0, output: 0, cacheRead: 0 }), 0);
  assert.equal(estimateReserveUsd("gemini-4-neon", { input: 0, output: 0 }), 0);
  // cacheRead > input still produces non-negative USD
  assert.ok(estimateReserveUsd("gemini-3.8-flash", { input: 100, output: 0, cacheRead: 500 }) >= 0);
});

test("localDateKey: formats local YYYY-MM-DD with zero-padding", () => {
  const jan5 = new Date(2026, 0, 5, 9, 4, 0).getTime();
  assert.equal(localDateKey(jan5), "2026-01-05");
  const dec16 = new Date(2026, 11, 16, 0, 0, 0).getTime();
  assert.equal(localDateKey(dec16), "2026-12-16");
});

test("aggregateAnalytics: today filters strictly by local calendar day", () => {
  const now = new Date(2026, 11, 16, 14, 30, 0).getTime();
  const atMidnight = new Date(2026, 11, 16, 0, 0, 0, 0).toISOString();
  const atEndOfDay = new Date(2026, 11, 16, 23, 59, 59, 999).toISOString();
  const prevDayEnd = new Date(2026, 11, 15, 23, 59, 59, 999).toISOString();
  const nextDayStart = new Date(2026, 11, 17, 0, 0, 0, 0).toISOString();

  const events: AnalyticsEvent[] = [
    makeTurn({ at: prevDayEnd, tokens: { input: 100, output: 50, cacheRead: 0, thought: 0, total: 150 } }),
    makeTurn({ at: atMidnight, tokens: { input: 200, output: 100, cacheRead: 0, thought: 0, total: 300 } }),
    makeTurn({ at: atEndOfDay, tokens: { input: 400, output: 100, cacheRead: 0, thought: 0, total: 500 } }),
    makeTurn({ at: nextDayStart, tokens: { input: 900, output: 100, cacheRead: 0, thought: 0, total: 1000 } }),
    makeSaving({ at: prevDayEnd, kind: "watchdog_stop" }),
    makeSaving({ at: atMidnight, kind: "budget_stop" }),
  ];

  const summary = aggregateAnalytics(events, "today", now);
  assert.equal(summary.range, "today");
  assert.equal(summary.turnCount, 2);
  assert.equal(summary.totalTokens, 800);
  assert.equal(summary.savings.total, 1);
  assert.equal(summary.savings.budgetStops, 1);
  assert.equal(summary.savings.watchdogStops, 0);
});

test("aggregateAnalytics: 7d, 30d zero-filled daily bars and all range", () => {
  const now = new Date(2026, 11, 16, 12, 0, 0).getTime();
  const twoDaysAgo = new Date(2026, 11, 14, 10, 0, 0).toISOString();
  const tenDaysAgo = new Date(2026, 11, 6, 10, 0, 0).toISOString();
  const fortyDaysAgo = new Date(2026, 10, 6, 10, 0, 0).toISOString();

  const events: AnalyticsEvent[] = [
    makeTurn({ at: fortyDaysAgo, tokens: { input: 100, output: 100, cacheRead: 0, thought: 0, total: 200 } }),
    makeTurn({ at: tenDaysAgo, tokens: { input: 200, output: 100, cacheRead: 0, thought: 0, total: 300 } }),
    makeTurn({ at: twoDaysAgo, tokens: { input: 300, output: 100, cacheRead: 0, thought: 0, total: 400 } }),
    makeSaving({ at: twoDaysAgo, kind: "quota_fallback" }),
  ];

  const s7 = aggregateAnalytics(events, "7d", now);
  assert.equal(s7.turnCount, 1);
  assert.equal(s7.totalTokens, 400);
  assert.equal(s7.daily.length, 7);
  assert.equal(s7.daily[0].date, localDateKey(new Date(2026, 11, 10, 12, 0, 0).getTime()));
  assert.equal(s7.daily[6].date, localDateKey(now));
  assert.deepEqual(
    s7.daily.find((d) => d.date === localDateKey(Date.parse(twoDaysAgo))),
    {
      date: "2026-12-14",
      turns: 1,
      tokens: 400,
      weeklyQuotaPct: 0,
      reserveUsd: 0,
      savings: 1,
    },
  );
  assert.equal(s7.daily[6].turns, 0);

  const s30 = aggregateAnalytics(events, "30d", now);
  assert.equal(s30.turnCount, 2);
  assert.equal(s30.totalTokens, 700);
  assert.equal(s30.daily.length, 30);
  assert.equal(s30.daily[29].date, localDateKey(now));

  const sAll = aggregateAnalytics(events, "all", now);
  assert.equal(sAll.turnCount, 3);
  assert.equal(sAll.totalTokens, 900);
  assert.deepEqual(
    sAll.daily.map((d) => d.date),
    ["2026-11-06", "2026-12-06", "2026-12-14"],
  );
});

test("aggregateAnalytics: KPIs, cacheHitRate, reserve, quotaByWindow, savings, and breakdowns sorting", () => {
  const now = new Date(2026, 11, 16, 15, 0, 0).getTime();
  const at = new Date(2026, 11, 16, 14, 0, 0).toISOString();

  const events: AnalyticsEvent[] = [
    makeTurn({
      at,
      workspace: "repo-alpha",
      model: "claude-opus-5-5",
      source: "plan",
      tokens: { input: 600, output: 200, cacheRead: 400, thought: 0, total: 800 },
      quotaDeltas: [
        { group: "Claude", window: "weekly", used: 0.12 },
        { group: "Claude", window: "5h", used: 0.25 },
        { group: "Gemini", window: "weekly", used: 0.04 },
      ],
      agents: [
        { role: "Main agent", main: true, model: "claude-opus-5-5", tokens: 500 },
        { role: "Reviewer", main: false, model: "gemini-4-neon", tokens: 300 },
      ],
    }),
    makeTurn({
      at,
      workspace: "repo-beta",
      model: "gemini-3.8-flash",
      source: "reserve",
      estimatedUsd: 1.25,
      tokens: { input: 1000, output: 500, cacheRead: 1000, thought: 0, total: 1500 },
      quotaDeltas: [{ group: "Claude", window: "weekly", used: 0.03 }],
      agents: [
        { role: "Main agent", main: true, model: "gemini-3.8-flash", tokens: 1000 },
        { role: "Reviewer", main: false, model: "gemini-3.8-flash", tokens: 500 },
      ],
    }),
    makeTurn({
      at,
      workspace: "repo-beta",
      model: "gemini-3.8-flash",
      source: "reserve",
      estimatedUsd: undefined,
      tokens: { input: 1_000_000, output: 100_000, cacheRead: 0, thought: 0, total: 1_100_000 },
      quotaDeltas: [],
      agents: [{ role: "Main agent", main: true, model: "gemini-3.8-flash", tokens: 1_100_000 }],
    }),
    makeSaving({ at, kind: "watchdog_stop" }),
    makeSaving({ at, kind: "budget_stop" }),
    makeSaving({ at, kind: "model_downgrade" }),
    makeSaving({ at, kind: "quota_fallback" }),
    makeSaving({ at, kind: "gemini_handoff", tokensEstimated: 12_000 }),
    makeSaving({ at, kind: "gemini_handoff", tokensEstimated: 8_000 }),
    makeSaving({ at, kind: "gemini_handoff_answered" }),
  ];

  const s = aggregateAnalytics(events, "today", now);
  assert.equal(s.turnCount, 3);
  assert.equal(s.totalTokens, 1_102_300);
  // totalInput = 600 + 1000 + 1_000_000 = 1_001_600; totalCacheRead = 1_400
  const expectedCache = 1_400 / (1_001_600 + 1_400);
  assert.ok(Math.abs(s.cacheHitRate - expectedCache) < 1e-12);
  assert.equal(s.reserveTurns, 2);
  // 1.25 + 0.55 (estimated flash) = 1.80
  assert.equal(s.reserveUsd, 1.8);

  // quotaByWindow sums per (group, window)
  const claudeWeekly = s.quotaByWindow.find((q) => q.group === "Claude" && q.window === "weekly");
  const claude5h = s.quotaByWindow.find((q) => q.group === "Claude" && q.window === "5h");
  const geminiWeekly = s.quotaByWindow.find((q) => q.group === "Gemini" && q.window === "weekly");
  assert.equal(claudeWeekly?.usedPct, 15);
  assert.equal(claude5h?.usedPct, 25);
  assert.equal(geminiWeekly?.usedPct, 4);

  // savings
  assert.deepEqual(s.savings, {
    total: 6,
    watchdogStops: 1,
    budgetStops: 1,
    modelDowngrades: 1,
    quotaFallbacks: 1,
    geminiHandoffs: 2,
    geminiHandoffsAnswered: 1,
    handoffTokens: 20_000,
  });

  // byModel sorted descending by tokens
  assert.deepEqual(s.byModel.map((m) => m.model), ["gemini-3.8-flash", "claude-opus-5-5"]);
  assert.equal(s.byModel[1].weeklyQuotaPct, 12); // max(0.12*100, 0.04*100)
  assert.equal(s.byModel[0].weeklyQuotaPct, 3);
  assert.equal(s.byModel[0].reserveUsd, 1.8);

  // byWorkspace sorted descending by tokens
  assert.deepEqual(s.byWorkspace.map((w) => w.workspace), ["repo-beta", "repo-alpha"]);
  assert.equal(s.byWorkspace[0].turns, 2);
  assert.equal(s.byWorkspace[0].reserveUsd, 1.8);

  // byRole sorted descending by tokens & topModel chosen by highest tokens
  assert.deepEqual(s.byRole.map((r) => r.role), ["Main agent", "Reviewer"]);
  assert.equal(s.byRole[0].main, true);
  assert.equal(s.byRole[0].turns, 3);
  assert.equal(s.byRole[0].topModel, "gemini-3.8-flash");
  assert.equal(s.byRole[1].main, false);
  assert.equal(s.byRole[1].turns, 2);
  assert.equal(s.byRole[1].topModel, "gemini-3.8-flash");
});

test("aggregateAnalytics: deterministic tips triggers and cap at 3", () => {
  const now = new Date(2026, 11, 16, 15, 0, 0).getTime();
  const at = new Date(2026, 11, 16, 14, 0, 0).toISOString();

  // Trigger all 4 rules:
  // 1. expensive_role: subagent "architect" with >= 50k tokens, >= 2 turns, >= 30% subagent share, model matches pro|neon
  // 2. repeated_loops: watchdogStops >= 2
  // 3. low_cache: turnCount >= 5, avgTokens > 150_000, cacheHitRate < 0.3
  // 4. high_reserve: reserveUsd >= 5
  const eventsAll4: AnalyticsEvent[] = [
    makeTurn({
      at,
      source: "reserve",
      estimatedUsd: 6.5,
      model: "gemini-4-neon",
      tokens: { input: 200_000, output: 20_000, cacheRead: 10_000, thought: 0, total: 220_000 },
      agents: [
        { role: "Main agent", main: true, model: "gemini-4-neon", tokens: 180_000 },
        { role: "architect", main: false, model: "gemini-4-neon", tokens: 40_000 },
      ],
    }),
    makeTurn({
      at,
      tokens: { input: 200_000, output: 20_000, cacheRead: 10_000, thought: 0, total: 220_000 },
      agents: [
        { role: "Main agent", main: true, model: "gemini-3.8-flash", tokens: 180_000 },
        { role: "architect", main: false, model: "gemini-4-neon", tokens: 40_000 },
      ],
    }),
    makeTurn({
      at,
      tokens: { input: 200_000, output: 20_000, cacheRead: 10_000, thought: 0, total: 220_000 },
      agents: [{ role: "Main agent", main: true, model: "gemini-3.8-flash", tokens: 220_000 }],
    }),
    makeTurn({
      at,
      tokens: { input: 200_000, output: 20_000, cacheRead: 10_000, thought: 0, total: 220_000 },
      agents: [{ role: "Main agent", main: true, model: "gemini-3.8-flash", tokens: 220_000 }],
    }),
    makeTurn({
      at,
      tokens: { input: 200_000, output: 20_000, cacheRead: 10_000, thought: 0, total: 220_000 },
      agents: [{ role: "Main agent", main: true, model: "gemini-3.8-flash", tokens: 220_000 }],
    }),
    makeSaving({ at, kind: "watchdog_stop" }),
    makeSaving({ at, kind: "watchdog_stop" }),
  ];

  const sCap = aggregateAnalytics(eventsAll4, "today", now);
  assert.equal(sCap.tips.length, 3);
  assert.deepEqual(
    sCap.tips.map((t) => t.kind),
    ["expensive_role", "repeated_loops", "low_cache"],
  );
  assert.deepEqual(sCap.tips[0], {
    id: "expensive_role:architect",
    kind: "expensive_role",
    cta: "studio",
    params: { role: "architect", sharePct: 100, model: "gemini-4-neon" },
  });
  assert.deepEqual(sCap.tips[1], {
    id: "repeated_loops",
    kind: "repeated_loops",
    cta: "firewall",
    params: { count: 2 },
  });
  assert.equal(sCap.tips[2].id, "low_cache");
  assert.equal(sCap.tips[2].cta, "settings");
  assert.equal(sCap.tips[2].params.avgTokens, 220_000);
  assert.equal(sCap.tips[2].params.cachePct, 5);

  // Without expensive_role (subagent uses flash instead of pro/neon), high_reserve appears as 3rd tip
  const withoutExpensive = eventsAll4.map((e) =>
    e.type === "turn"
      ? {
          ...e,
          agents: e.agents.map((a) => (a.role === "architect" ? { ...a, model: "gemini-3.8-flash" } : a)),
        }
      : e,
  );
  const sReserve = aggregateAnalytics(withoutExpensive, "today", now);
  assert.deepEqual(
    sReserve.tips.map((t) => t.kind),
    ["repeated_loops", "low_cache", "high_reserve"],
  );
  assert.deepEqual(sReserve.tips[2], {
    id: "high_reserve",
    kind: "high_reserve",
    cta: "settings",
    params: { usd: 6.5 },
  });

  // Empty & below-threshold events produce 0 cacheHitRate and 0 tips
  const emptySummary = aggregateAnalytics([], "all", now);
  assert.equal(emptySummary.cacheHitRate, 0);
  assert.deepEqual(emptySummary.tips, []);

  // Main agent on pro/neon never triggers expensive_role; invalid timestamps are ignored
  const belowThreshold: AnalyticsEvent[] = [
    makeTurn({ at: "not-a-date", model: "gemini-4-neon" }),
    makeTurn({
      at,
      model: "gemini-4-neon",
      source: "reserve",
      estimatedUsd: 4.99,
      tokens: { input: 100_000, output: 10_000, cacheRead: 50_000, thought: 0, total: 110_000 },
      agents: [
        { role: "Main agent", main: true, model: "gemini-4-neon", tokens: 90_000 },
        { role: "helper", main: false, model: "gemini-4-neon", tokens: 20_000 },
      ],
    }),
    makeTurn({
      at,
      tokens: { input: 100_000, output: 10_000, cacheRead: 50_000, thought: 0, total: 110_000 },
      agents: [{ role: "helper", main: false, model: "gemini-4-neon", tokens: 20_000 }],
    }),
  ];
  const sBelow = aggregateAnalytics(belowThreshold, "all", now);
  assert.equal(sBelow.turnCount, 2);
  assert.deepEqual(sBelow.tips, []);
});

test("exportCsv and exportJson: RFC-4180 quoting and CSV formula injection neutralization", () => {
  const events: AnalyticsEvent[] = [
    makeTurn({
      at: "2026-12-16T10:00:00.000Z",
      workspace: "=CMD(\"calc\")",
      model: "+1+1",
      source: "reserve",
      estimatedUsd: 0.42,
      stopReason: "end, \"done\"\nnext",
      tokens: { input: 100, output: 50, cacheRead: 25, thought: 0, total: 150 },
      quotaDeltas: [{ group: "Gemini", window: "weekly", used: 0.05 }],
    }),
    makeSaving({
      at: "2026-12-16T10:05:00.000Z",
      kind: "watchdog_stop",
      workspace: "-x",
      detail: "@SUM(A1:A2)",
    }),
    makeSaving({
      at: "2026-12-16T10:06:00.000Z",
      kind: "budget_stop",
      workspace: "\tws",
      detail: "\rline",
    }),
  ];

  const csv = exportCsv(events);
  const lines = csv.split("\n");
  assert.equal(
    lines[0],
    "at,type,kind_or_source,workspace,model,tokens_total,tokens_input,tokens_output,tokens_cache,weekly_quota_pct,estimated_usd,detail",
  );
  assert.match(csv, /"'=CMD\(""calc""\)"/);
  assert.match(csv, /,'\+1\+1,/);
  assert.match(csv, /"end, ""done""\nnext"/);
  assert.match(csv, /,'-x,/);
  assert.match(csv, /,'@SUM\(A1:A2\)/);
  assert.match(csv, /,'\tws,/);
  assert.match(csv, /"'\rline"/);

  assert.equal(exportJson(events), JSON.stringify(events, null, 2) + "\n");
});

test("AnalyticsStore: constants, append & readAll round-trip, defensive parsing, compaction, clear, unwritable errors", () => {
  assert.equal(MAX_ANALYTICS_EVENTS, 20_000);
  assert.equal(TRIM_ANALYTICS_EVENTS, 15_000);
  assert.equal(MAX_ANALYTICS_BYTES, 4 * 1024 * 1024);

  const dir = mkTmp("lv-analytics-");
  const store = new AnalyticsStore(dir);
  assert.equal(store.filePath, path.join(dir, "analytics", "events.jsonl"));
  assert.deepEqual(store.readAll(), []);

  const t1 = makeTurn({ sessionId: "s1" });
  const s1 = makeSaving({ detail: "budget reached" });
  assert.equal(store.append(t1), true);
  assert.equal(store.append(s1), true);
  assert.deepEqual(store.readAll(), [t1, s1]);

  // Append corrupt JSON, blank lines, v: 2, and invalid type directly to file
  fs.appendFileSync(
    store.filePath,
    [
      "",
      "{not-valid-json",
      JSON.stringify({ ...t1, v: 2 }),
      JSON.stringify({ v: 1, type: "unknown", at: t1.at }),
      "   ",
    ].join("\n") + "\n",
    "utf8",
  );
  assert.deepEqual(store.readAll(), [t1, s1]);

  // clear() removes events
  assert.equal(store.clear(), true);
  assert.deepEqual(store.readAll(), []);

  // Atomic compaction with maxEvents: 10, trimEvents: 6, compactEvery: 1
  const compactDir = mkTmp("lv-analytics-compact-");
  const cStore = new AnalyticsStore(compactDir, {
    maxEvents: 10,
    trimEvents: 6,
    compactEvery: 1,
  });
  for (let i = 1; i <= 11; i++) {
    assert.equal(cStore.append(makeTurn({ sessionId: `s-${i}` })), true);
  }
  const kept = cStore.readAll();
  assert.equal(kept.length, 6);
  assert.deepEqual(
    kept.map((e) => (e.type === "turn" ? e.sessionId : "")),
    ["s-6", "s-7", "s-8", "s-9", "s-10", "s-11"],
  );
  const files = fs.readdirSync(path.dirname(cStore.filePath));
  assert.deepEqual(files, ["events.jsonl"]);

  // Compaction triggered by maxBytes drops oldest events beyond trimEvents to fit <= maxBytes
  const bytesDir = mkTmp("lv-analytics-bytes-");
  const sampleByteLine = Buffer.byteLength(`${JSON.stringify(makeTurn({ sessionId: "b-1" }))}\n`, "utf8");
  const maxBytesForTwo = sampleByteLine * 2 + 5;
  const bStore = new AnalyticsStore(bytesDir, {
    maxEvents: 10_000,
    trimEvents: 100,
    maxBytes: maxBytesForTwo,
    compactEvery: 1,
  });
  for (let i = 1; i <= 4; i++) {
    assert.equal(bStore.append(makeTurn({ sessionId: `b-${i}` })), true);
  }
  const keptBytes = bStore.readAll();
  assert.equal(keptBytes.length, 2);
  assert.deepEqual(
    keptBytes.map((e) => (e.type === "turn" ? e.sessionId : "")),
    ["b-3", "b-4"],
  );
  assert.ok(fs.statSync(bStore.filePath).size <= maxBytesForTwo);

  // Even when a single event exceeds maxBytes, compaction keeps the newest single event
  const tinyDir = mkTmp("lv-analytics-tiny-bytes-");
  const tinyStore = new AnalyticsStore(tinyDir, {
    maxEvents: 10_000,
    trimEvents: 100,
    maxBytes: 10,
    compactEvery: 1,
  });
  assert.equal(tinyStore.append(makeTurn({ sessionId: "t-1" })), true);
  assert.equal(tinyStore.append(makeTurn({ sessionId: "t-2" })), true);
  assert.deepEqual(
    tinyStore.readAll().map((e) => (e.type === "turn" ? e.sessionId : "")),
    ["t-2"],
  );

  // Unwritable path (file blocking parent directory) returns false, calls onError, never throws
  const blockedRoot = mkTmp("lv-analytics-blocked-");
  const blockingFile = path.join(blockedRoot, "not-a-dir");
  fs.writeFileSync(blockingFile, "x", "utf8");
  const errors: unknown[] = [];
  const badStore = new AnalyticsStore(blockingFile, {
    onError: (err) => errors.push(err),
  });
  assert.equal(badStore.append(t1), false);
  assert.equal(errors.length, 1);
});

test("AnalyticsStore.compact: preserves existing file and invokes onError on transient read error", (t) => {
  const dir = mkTmp("lv-analytics-read-err-");
  const errors: unknown[] = [];
  const store = new AnalyticsStore(dir, { onError: (err) => errors.push(err) });
  const e1 = makeTurn({ sessionId: "keep-1" });
  const e2 = makeTurn({ sessionId: "keep-2" });
  assert.equal(store.append(e1), true);
  assert.equal(store.append(e2), true);

  const origReadFileSync = fs.readFileSync;
  const mocked = t.mock.method(fs, "readFileSync", ((filePath: fs.PathOrFileDescriptor, options?: unknown) => {
    if (filePath === store.filePath) {
      throw Object.assign(new Error("EIO: transient read error"), { code: "EIO" });
    }
    return (origReadFileSync as (...args: unknown[]) => unknown)(filePath, options);
  }) as typeof fs.readFileSync);

  store.compact();
  mocked.mock.restore();

  assert.equal(errors.length, 1);
  assert.deepEqual(store.readAll(), [e1, e2]);
  assert.deepEqual(fs.readdirSync(path.dirname(store.filePath)), ["events.jsonl"]);
});

test("AnalyticsStore.readAll: skips malformed v1 lines with invalid nested elements or optional fields", () => {
  const dir = mkTmp("lv-analytics-malformed-v1-");
  const store = new AnalyticsStore(dir);
  const validTurn = makeTurn({ sessionId: "valid-turn" });
  const validSaving = makeSaving({ detail: "valid saving", tokensEstimated: 500 });

  assert.equal(store.append(validTurn), true);
  fs.appendFileSync(
    store.filePath,
    [
      JSON.stringify({ ...validTurn, quotaDeltas: [null] }),
      JSON.stringify({ ...validTurn, quotaDeltas: [{ group: "Claude", window: "weekly", used: "bad" }] }),
      JSON.stringify({ ...validTurn, agents: [null] }),
      JSON.stringify({ ...validTurn, agents: [{ role: "Main", main: "yes", tokens: 100 }] }),
      JSON.stringify({ ...validTurn, agents: [{ role: "Main", main: true, tokens: 100, model: 123 }] }),
      JSON.stringify({ ...validTurn, model: 123 }),
      JSON.stringify({ ...validTurn, workspace: 42 }),
      JSON.stringify({ ...validTurn, stopReason: { reason: "end" } }),
      JSON.stringify({ ...validTurn, estimatedUsd: "1.5" }),
      JSON.stringify({ ...validTurn, tokens: { ...validTurn.tokens, cacheRead: "50" } }),
      JSON.stringify({ ...validTurn, tokens: { ...validTurn.tokens, thought: null } }),
      JSON.stringify({ ...validSaving, workspace: 99 }),
      JSON.stringify({ ...validSaving, detail: false }),
      JSON.stringify({ ...validSaving, tokensEstimated: "500" }),
    ].join("\n") + "\n",
    "utf8",
  );
  assert.equal(store.append(validSaving), true);

  const events = store.readAll();
  assert.deepEqual(events, [validTurn, validSaving]);
  const summary = aggregateAnalytics(events, "all");
  assert.equal(summary.turnCount, 1);
  assert.equal(summary.savings.total, 1);
  assert.doesNotThrow(() => exportCsv(events));
});

test("architecture: zero vscode imports in both modules and zero node imports in src/shared/analytics.ts", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const sharedSrc = fs.readFileSync(path.join(root, "src", "shared", "analytics.ts"), "utf8");
  const storeSrc = fs.readFileSync(path.join(root, "src", "features", "analyticsStore.ts"), "utf8");

  assert.doesNotMatch(sharedSrc, /from\s+["']vscode["']/);
  assert.doesNotMatch(sharedSrc, /from\s+["']node:/);
  assert.doesNotMatch(sharedSrc, /\brequire\s*\(\s*["'](vscode|node:)/);
  assert.doesNotMatch(storeSrc, /from\s+["']vscode["']/);
  assert.doesNotMatch(storeSrc, /\brequire\s*\(\s*["']vscode["']/);
});
