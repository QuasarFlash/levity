import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Watchdog, detectLoop, isStalled } from "../src/agents/watchdog";
import type { SavingsAnalyticsEvent, TurnAnalyticsEvent } from "../src/shared/analytics";
import {
  checkDailyQuotaLimit,
  dailyWeeklyQuotaUsedPct,
  normalizeBudgetAction,
  normalizeWatchdogAction,
  normalizeWatchdogSensitivity,
  shouldAutoStopBudget,
  shouldAutoStopWatchdog,
  watchdogThresholds,
  type BudgetAction,
  type WatchdogAction,
  type WatchdogSensitivity,
} from "../src/shared/firewall";
import type {
  AgentNode,
  AgentStep,
  AnalyticsToHost,
  FirewallStatus,
  HostToAnalytics,
  HostToChat,
  SidebarToHost,
  WatchAlert,
} from "../src/shared/protocol";

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: "sub-1",
    parentId: "main-1",
    typeName: "research",
    role: "Researcher",
    state: "running",
    tokens: { input: 0, output: 0, cache: 0 },
    stepCount: 0,
    steps: [],
    messages: [],
    ...overrides,
  };
}

function makeToolStep(tool = "read_file", pathArg = "a.ts", index = 0): AgentStep {
  return {
    index,
    kind: "tool",
    tool,
    args: { AbsolutePath: pathArg },
  };
}

function makeTurn(overrides: Partial<TurnAnalyticsEvent> = {}): TurnAnalyticsEvent {
  return {
    v: 1,
    type: "turn",
    at: new Date(2026, 11, 16, 12, 0, 0).toISOString(),
    sessionId: "sess-1",
    workspace: "agy-vscode",
    model: "gemini-3.8-flash",
    source: "plan",
    durationMs: 1_000,
    tokens: {
      input: 10_000,
      output: 2_000,
      cacheRead: 4_000,
      thought: 0,
      total: 12_000,
    },
    quotaDeltas: [],
    agents: [{ role: "Main agent", main: true, tokens: 12_000 }],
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
    detail: "loop",
    ...overrides,
  };
}

test("watchdogThresholds returns exact thresholds for strict, balanced, and relaxed", () => {
  assert.deepEqual(watchdogThresholds("strict"), {
    loopWindow: 6,
    loopRepeats: 3,
    stallMs: 5 * 60_000,
    burnTokens: 750_000,
    burnOutputTokens: 75_000,
  });

  assert.deepEqual(watchdogThresholds("balanced"), {
    loopWindow: 8,
    loopRepeats: 4,
    stallMs: 10 * 60_000,
    burnTokens: 1_500_000,
    burnOutputTokens: 150_000,
  });

  assert.deepEqual(watchdogThresholds("relaxed"), {
    loopWindow: 10,
    loopRepeats: 6,
    stallMs: 20 * 60_000,
    burnTokens: 3_000_000,
    burnOutputTokens: 300_000,
  });

  // Returned objects must not share mutable module state
  const copy = watchdogThresholds("strict");
  copy.loopRepeats = 999;
  assert.equal(watchdogThresholds("strict").loopRepeats, 3);
});

test("Watchdog.check respects loop thresholds across strict, balanced, and relaxed", () => {
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const same = makeToolStep("read_file", "loop.ts");
  const other = (i: number) => makeToolStep("read_file", `other-${i}.ts`, i);

  // 2 repeats never triggers strict (requires 3)
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: [same, same] })], now, watchdogThresholds("strict")),
    [],
  );

  // 3 identical tool calls triggers strict, NOT balanced
  const threeCalls = [same, same, same];
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: threeCalls })], now, watchdogThresholds("strict")).map((a) => a.kind),
    ["loop"],
  );
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: threeCalls })], now, watchdogThresholds("balanced")),
    [],
  );

  // 4 identical tool calls triggers balanced, NOT relaxed
  const fourCalls = [same, same, same, same];
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: fourCalls })], now, watchdogThresholds("balanced")).map((a) => a.kind),
    ["loop"],
  );
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: fourCalls })], now, watchdogThresholds("relaxed")),
    [],
  );

  // 5 identical calls do NOT trigger relaxed; 6 DO trigger relaxed
  const fiveCalls = [same, same, same, same, same];
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: fiveCalls })], now, watchdogThresholds("relaxed")),
    [],
  );
  const sixCalls = [same, same, same, same, same, same];
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: sixCalls })], now, watchdogThresholds("relaxed")).map((a) => a.kind),
    ["loop"],
  );

  // Window check: under strict (window=6, repeats=3), 1 matching call pushed out of the last 6 does not trigger
  const outsideWindow = [same, same, other(1), other(2), other(3), other(4), other(5), same];
  assert.equal(detectLoop(outsideWindow, 6, 3), undefined);
  assert.deepEqual(
    new Watchdog().check([makeNode({ steps: outsideWindow })], now, watchdogThresholds("strict")),
    [],
  );
  // Same steps inside window=8, repeats=3 WOULD match, confirming loopWindow=6 is enforced
  assert.equal(detectLoop(outsideWindow, 8, 3), "read_file");
});

test("Watchdog.check respects stall thresholds across sensitivities", () => {
  const now = Date.UTC(2026, 11, 16, 12, 30, 0);
  const at5m = new Date(now - 5 * 60_000).toISOString();
  const at5m1s = new Date(now - (5 * 60_000 + 1_000)).toISOString();
  const at10m1s = new Date(now - (10 * 60_000 + 1_000)).toISOString();
  const at20m1s = new Date(now - (20 * 60_000 + 1_000)).toISOString();

  // Direct isStalled with explicit stallMs
  assert.equal(isStalled(makeNode({ lastActivityAt: at5m }), now, watchdogThresholds("strict").stallMs), false);
  assert.equal(isStalled(makeNode({ lastActivityAt: at5m1s }), now, watchdogThresholds("strict").stallMs), true);

  // 5m1s triggers strict, NOT balanced
  assert.deepEqual(
    new Watchdog().check([makeNode({ lastActivityAt: at5m1s })], now, watchdogThresholds("strict")).map((a) => a.kind),
    ["stalled"],
  );
  assert.deepEqual(
    new Watchdog().check([makeNode({ lastActivityAt: at5m1s })], now, watchdogThresholds("balanced")),
    [],
  );

  // 10m1s triggers balanced, NOT relaxed
  assert.deepEqual(
    new Watchdog().check([makeNode({ lastActivityAt: at10m1s })], now, watchdogThresholds("balanced")).map((a) => a.kind),
    ["stalled"],
  );
  assert.deepEqual(
    new Watchdog().check([makeNode({ lastActivityAt: at10m1s })], now, watchdogThresholds("relaxed")),
    [],
  );

  // 20m1s triggers relaxed
  assert.deepEqual(
    new Watchdog().check([makeNode({ lastActivityAt: at20m1s })], now, watchdogThresholds("relaxed")).map((a) => a.kind),
    ["stalled"],
  );
});

test("Watchdog.check respects burn thresholds (effective and output tokens) under strict vs balanced", () => {
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const strict = watchdogThresholds("strict");
  const balanced = watchdogThresholds("balanced");

  // 750k effective tokens triggers strict, NOT balanced
  const wStrictEff = new Watchdog();
  assert.deepEqual(wStrictEff.check([makeNode({ id: "eff-1", tokens: { input: 0, output: 0, cache: 0 } })], now, strict), []);
  assert.deepEqual(
    wStrictEff.check([makeNode({ id: "eff-1", tokens: { input: 750_000, output: 0, cache: 0 } })], now + 60_000, strict).map((a) => a.kind),
    ["burn"],
  );

  const wBalancedEff = new Watchdog();
  assert.deepEqual(wBalancedEff.check([makeNode({ id: "eff-2", tokens: { input: 0, output: 0, cache: 0 } })], now, balanced), []);
  assert.deepEqual(
    wBalancedEff.check([makeNode({ id: "eff-2", tokens: { input: 750_000, output: 0, cache: 0 } })], now + 60_000, balanced),
    [],
  );

  // Cached re-reads (1.5M input with 1.0M cache = 500k effective) do NOT trigger strict
  const wCached = new Watchdog();
  assert.deepEqual(wCached.check([makeNode({ id: "cache-1", tokens: { input: 0, output: 0, cache: 0 } })], now, strict), []);
  assert.deepEqual(
    wCached.check([makeNode({ id: "cache-1", tokens: { input: 1_500_000, output: 0, cache: 1_000_000 } })], now + 60_000, strict),
    [],
  );

  // 75k output tokens triggers strict, NOT balanced
  const wStrictOut = new Watchdog();
  assert.deepEqual(wStrictOut.check([makeNode({ id: "out-1", tokens: { input: 0, output: 0, cache: 0 } })], now, strict), []);
  assert.deepEqual(
    wStrictOut.check([makeNode({ id: "out-1", tokens: { input: 0, output: 75_000, cache: 0 } })], now + 60_000, strict).map((a) => a.kind),
    ["burn"],
  );

  const wBalancedOut = new Watchdog();
  assert.deepEqual(wBalancedOut.check([makeNode({ id: "out-2", tokens: { input: 0, output: 0, cache: 0 } })], now, balanced), []);
  assert.deepEqual(
    wBalancedOut.check([makeNode({ id: "out-2", tokens: { input: 0, output: 75_000, cache: 0 } })], now + 60_000, balanced),
    [],
  );

  // Partial thresholds fall back to defaults for unspecified fields
  const wPartial = new Watchdog();
  const threeSame = [makeToolStep(), makeToolStep(), makeToolStep()];
  assert.deepEqual(
    wPartial.check([makeNode({ id: "partial", steps: threeSame })], now, { loopRepeats: 3 }).map((a) => a.kind),
    ["loop"],
  );
});

test("shouldAutoStopWatchdog covers full 3x3 matrix", () => {
  const kinds: WatchAlert["kind"][] = ["loop", "stalled", "burn"];
  const expected: Record<WatchdogAction, Record<WatchAlert["kind"], boolean>> = {
    autoStopLoops: { loop: true, stalled: false, burn: false },
    autoStopAll: { loop: true, stalled: true, burn: true },
    warn: { loop: false, stalled: false, burn: false },
  };

  for (const action of Object.keys(expected) as WatchdogAction[]) {
    for (const kind of kinds) {
      assert.equal(
        shouldAutoStopWatchdog(kind, action),
        expected[action][kind],
        `expected shouldAutoStopWatchdog(${kind}, ${action}) === ${expected[action][kind]}`,
      );
    }
  }
});

test("shouldAutoStopBudget matches autoStop vs warn", () => {
  assert.equal(shouldAutoStopBudget("autoStop"), true);
  assert.equal(shouldAutoStopBudget("warn"), false);
});

test("dailyWeeklyQuotaUsedPct aggregates max weekly delta per turn on today's local date only", () => {
  const now = new Date(2026, 11, 16, 14, 30, 0).getTime();
  const todayMorning = new Date(2026, 11, 16, 0, 5, 0).toISOString();
  const todayEvening = new Date(2026, 11, 16, 23, 55, 0).toISOString();
  const yesterdayLate = new Date(2026, 11, 15, 23, 59, 59).toISOString();
  const tomorrowEarly = new Date(2026, 11, 17, 0, 0, 1).toISOString();

  const events = [
    // Ignored: yesterday local day
    makeTurn({
      at: yesterdayLate,
      quotaDeltas: [{ group: "Claude", window: "weekly", used: 0.5 }],
    }),
    // Ignored: tomorrow local day
    makeTurn({
      at: tomorrowEarly,
      quotaDeltas: [{ group: "Claude", window: "weekly", used: 0.4 }],
    }),
    // Ignored: saving event
    makeSaving({ at: todayMorning, kind: "budget_stop" }),
    // Today turn 1: 5h bucket ignored, multi-group weekly takes max (0.12 -> 12%)
    makeTurn({
      at: todayMorning,
      quotaDeltas: [
        { group: "Claude", window: "5h", used: 0.8 },
        { group: "Claude", window: "weekly", used: 0.12 },
        { group: "Gemini", window: "weekly", used: 0.04 },
      ],
    }),
    // Today turn 2: weekly 0.0355 -> 3.55%
    makeTurn({
      at: todayEvening,
      quotaDeltas: [{ group: "Gemini", window: "weekly", used: 0.0355 }],
    }),
    // Today turn 3: only 5h bucket -> contributes 0
    makeTurn({
      at: todayEvening,
      quotaDeltas: [{ group: "Gemini", window: "5h", used: 0.25 }],
    }),
  ];

  // Claude's own plan does not count towards the Antigravity limit
  events.push(makeTurn({ at: todayEvening, provider: "claude", quotaDeltas: [{ group: "Claude", window: "weekly", used: 0.2 }] }));

  // 12 + 3.55 = 15.55
  assert.equal(dailyWeeklyQuotaUsedPct(events, now), 15.55);

  // Clean rounding with binary float quirks (0.1 + 0.2) * 100 === 30
  assert.equal(
    dailyWeeklyQuotaUsedPct(
      [
        makeTurn({ at: todayMorning, quotaDeltas: [{ group: "G", window: "weekly", used: 0.1 }] }),
        makeTurn({ at: todayEvening, quotaDeltas: [{ group: "G", window: "weekly", used: 0.2 }] }),
      ],
      now,
    ),
    30,
  );

  // Empty / invalid dates -> 0
  assert.equal(dailyWeeklyQuotaUsedPct([], now), 0);
  assert.equal(
    dailyWeeklyQuotaUsedPct([makeTurn({ at: "not-a-date", quotaDeltas: [{ group: "G", window: "weekly", used: 0.5 }] })], now),
    0,
  );
});

test("checkDailyQuotaLimit enforces limitPct > 0 and usedPct >= limitPct", () => {
  assert.deepEqual(checkDailyQuotaLimit(50, 0), { exceeded: false, usedPct: 50, limitPct: 0 });
  assert.deepEqual(checkDailyQuotaLimit(50, -10), { exceeded: false, usedPct: 50, limitPct: -10 });
  assert.deepEqual(checkDailyQuotaLimit(19.99, 20), { exceeded: false, usedPct: 19.99, limitPct: 20 });
  assert.deepEqual(checkDailyQuotaLimit(20, 20), { exceeded: true, usedPct: 20, limitPct: 20 });
  assert.deepEqual(checkDailyQuotaLimit(25.5, 20), { exceeded: true, usedPct: 25.5, limitPct: 20 });
});

test("normalizers accept valid values and default cleanly on unknown/undefined inputs", () => {
  const validActions: WatchdogAction[] = ["autoStopLoops", "autoStopAll", "warn"];
  for (const a of validActions) assert.equal(normalizeWatchdogAction(a), a);
  for (const bad of [undefined, null, "", "off", "autostoploops", 42, {}]) {
    assert.equal(normalizeWatchdogAction(bad), "autoStopLoops");
  }

  const validSensitivities: WatchdogSensitivity[] = ["strict", "balanced", "relaxed"];
  for (const s of validSensitivities) assert.equal(normalizeWatchdogSensitivity(s), s);
  for (const bad of [undefined, null, "", "high", "STRICT", 0, []]) {
    assert.equal(normalizeWatchdogSensitivity(bad), "balanced");
  }

  const validBudgets: BudgetAction[] = ["autoStop", "warn"];
  for (const b of validBudgets) assert.equal(normalizeBudgetAction(b), b);
  for (const bad of [undefined, null, "", "stop", "WARN", false, {}]) {
    assert.equal(normalizeBudgetAction(bad), "autoStop");
  }
});

test("protocol & architecture: pure imports and new firewall/analytics protocol shapes", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const firewallSrc = fs.readFileSync(path.join(root, "src", "shared", "firewall.ts"), "utf8");
  const watchdogSrc = fs.readFileSync(path.join(root, "src", "agents", "watchdog.ts"), "utf8");
  const protocolSrc = fs.readFileSync(path.join(root, "src", "shared", "protocol.ts"), "utf8");

  assert.doesNotMatch(firewallSrc, /from\s+["']vscode["']/);
  assert.doesNotMatch(firewallSrc, /from\s+["']node:/);
  assert.doesNotMatch(firewallSrc, /\brequire\s*\(\s*["'](vscode|node:)/);

  assert.doesNotMatch(watchdogSrc, /from\s+["']vscode["']/);
  assert.doesNotMatch(watchdogSrc, /from\s+["']node:/);

  // protocol.ts must only import types from analytics/firewall (no runtime circular deps)
  assert.match(protocolSrc, /import\s+type\s+\{[^}]*\}\s+from\s+["']\.\/analytics["']/);
  assert.match(protocolSrc, /import\s+type\s+\{[^}]*\}\s+from\s+["']\.\/firewall["']/);
  assert.doesNotMatch(protocolSrc, /import\s+(?!type\b)[^;\n]*from\s+["']\.\/(analytics|firewall)["']/);

  // Compile-time assertions on extended protocol types
  const alert: WatchAlert = { agentId: "a1", role: "R", kind: "loop", detail: "read_file", autoStopped: true };
  const budgetMsg: HostToChat = { type: "budgetHit", used: 12, budget: 10, autoStopped: true };
  const dailyMsg: HostToChat = { type: "dailyGuard", usedPct: 24, limitPct: 20 };
  const sidebarMsg: SidebarToHost = { type: "openAnalytics" };
  const fw: FirewallStatus = {
    watchdogEnabled: true,
    watchdogAction: "autoStopLoops",
    watchdogSensitivity: "balanced",
    answerBudget: 15,
    answerBudgetAction: "autoStop",
    dailyQuotaLimit: 25,
    dailyQuotaUsedPct: 12.5,
  };
  const h2a: HostToAnalytics = { type: "init", locale: "en" };
  const a2h: AnalyticsToHost = { type: "openSettings", query: "levity.watchdog" };

  assert.equal(alert.autoStopped, true);
  assert.equal(budgetMsg.type, "budgetHit");
  assert.equal(dailyMsg.type, "dailyGuard");
  assert.equal(sidebarMsg.type, "openAnalytics");
  assert.equal(fw.watchdogAction, "autoStopLoops");
  assert.equal(h2a.type, "init");
  assert.equal(a2h.type, "openSettings");
});
