import test from "node:test";
import assert from "node:assert/strict";
import type { ReplayData } from "../src/shared/protocol";
import {
  buildForkPrompt,
  buildReplayTimelineSeries,
  filesAtCursor,
} from "../src/shared/replayInsights";

function makeReplay(overrides: Partial<ReplayData> = {}): ReplayData {
  return {
    title: "Refactor auth guard",
    sessionId: "sess-1",
    start: "2026-12-17T10:00:00.000Z",
    end: "2026-12-17T10:05:00.000Z",
    agents: [],
    messages: [],
    locale: "en",
    version: "0.8.1",
    createdAt: "2026-12-17T10:05:00.000Z",
    ...overrides,
  };
}

test("buildReplayTimelineSeries: cumulative series, overallCacheHitRate, error, cache_drop, and spike anomalies", () => {
  const t0 = Date.parse("2026-12-17T10:00:00.000Z");
  const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();

  const data = makeReplay({
    agents: [
      {
        id: "coord",
        parentId: null,
        role: "Coordinator",
        typeName: "self",
        tokens: 60_000,
        start: iso(0),
        end: iso(120),
        steps: [
          // 1st metered step of coord: low hit rate with >= 15k input+cache should NOT trigger cache_drop
          {
            at: iso(10),
            kind: "text",
            label: "Initial planning",
            tokens: { input: 18_000, output: 1_000, cache: 1_000 },
          },
          // Unmetered error step
          {
            at: iso(20),
            kind: "tool",
            tool: "run_command",
            label: "run_command npm test",
            fileOp: "exec",
            isError: true,
          },
          // Normal warm step (median baseline ~3k)
          {
            at: iso(30),
            kind: "text",
            label: "Check files",
            tokens: { input: 500, output: 500, cache: 2_000 },
          },
          // 3rd metered step of coord: non-first, input+cache = 20_000 >= 15_000, hitRate = 0.05 < 0.2 -> cache_drop AND spike (>= max(10k, 2.5*median))
          {
            at: iso(50),
            kind: "text",
            label: "Large re-read after eviction",
            tokens: { input: 19_000, output: 1_000, cache: 1_000 },
          },
        ],
      },
      {
        id: "sub-1",
        parentId: "coord",
        role: "Reviewer",
        typeName: "research",
        tokens: 3_000,
        start: iso(25),
        end: iso(45),
        steps: [
          // Interleaved chronologically at t=40s; 1st metered step of sub-1
          {
            at: iso(40),
            kind: "text",
            label: "Inspect diff",
            tokens: { input: 1_000, output: 500, cache: 1_500 },
          },
        ],
      },
    ],
  });

  const insights = buildReplayTimelineSeries(data);

  // 4 metered steps sorted chronologically: t=10s, 30s, 40s, 50s
  assert.equal(insights.points.length, 4);
  assert.deepEqual(
    insights.points.map((p) => p.offsetMs),
    [10_000, 30_000, 40_000, 50_000],
  );
  assert.deepEqual(
    insights.points.map((p) => p.agentId),
    ["coord", "coord", "sub-1", "coord"],
  );

  // Cumulative totals:
  // p0: in=18000, cache=1000, out=1000 => step=20000, cumTotal=20000, hitRate=1000/19000
  // p1: in=500, cache=2000, out=500 => step=3000, cumTotal=23000, hitRate=2000/2500=0.8
  // p2: in=1000, cache=1500, out=500 => step=3000, cumTotal=26000, hitRate=1500/2500=0.6
  // p3: in=19000, cache=1000, out=1000 => step=21000, cumTotal=47000, hitRate=1000/20000=0.05
  assert.equal(insights.points[0].stepTokens, 20_000);
  assert.equal(insights.points[0].cumTotal, 20_000);
  assert.ok(Math.abs((insights.points[0].hitRate ?? 0) - 1_000 / 19_000) < 1e-9);

  assert.equal(insights.points[1].cumUncachedInput, 18_500);
  assert.equal(insights.points[1].cumCached, 3_000);
  assert.equal(insights.points[1].cumOutput, 1_500);
  assert.equal(insights.points[1].cumTotal, 23_000);
  assert.equal(insights.points[1].hitRate, 0.8);

  assert.equal(insights.points[3].cumUncachedInput, 38_500);
  assert.equal(insights.points[3].cumCached, 5_500);
  assert.equal(insights.points[3].cumOutput, 3_000);
  assert.equal(insights.points[3].cumTotal, 47_000);
  assert.equal(insights.maxCumTokens, 47_000);

  // overallCacheHitRate = 5500 / (38500 + 5500) = 5500 / 44000 = 0.125
  assert.equal(insights.overallCacheHitRate, 0.125);

  // Sorted metered stepTokens = [3000, 3000, 20000, 21000] -> median = (3000 + 20000)/2 = 11500 -> spike threshold = 28750 (no spike)
  // Let's verify anomalies: error at 20s, cache_drop at 50s (NOT at 10s because 1st metered step)
  const kinds = insights.anomalies.map((a) => `${a.kind}@${a.offsetMs}`);
  assert.deepEqual(kinds, ["error@20000", "cache_drop@50000"]);
  assert.equal(insights.anomalies[0].agentRole, "Coordinator");
  assert.equal(insights.anomalies[1].hitRate, 0.05);
});

test("buildReplayTimelineSeries: detects spike anomaly when >= 3 metered steps and stepTokens >= max(10k, 2.5*median)", () => {
  const t0 = Date.parse("2026-12-17T10:00:00.000Z");
  const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();

  const data = makeReplay({
    agents: [
      {
        id: "coord",
        parentId: null,
        role: "Coordinator",
        typeName: "self",
        tokens: 21_000,
        steps: [
          { at: iso(10), kind: "text", label: "s1", tokens: { input: 1_000, output: 500, cache: 500 } }, // 2000
          { at: iso(20), kind: "text", label: "s2", tokens: { input: 1_000, output: 500, cache: 500 } }, // 2000
          { at: iso(30), kind: "text", label: "s3", tokens: { input: 1_000, output: 500, cache: 500 } }, // 2000
          // median = 2000, threshold = max(10000, 5000) = 10000; 15000 >= 10000 -> spike!
          { at: iso(40), kind: "text", label: "Huge context dump", tokens: { input: 4_000, output: 1_000, cache: 10_000 } },
        ],
      },
    ],
  });

  const insights = buildReplayTimelineSeries(data);
  const spikes = insights.anomalies.filter((a) => a.kind === "spike");
  assert.equal(spikes.length, 1);
  assert.equal(spikes[0].offsetMs, 40_000);
  assert.equal(spikes[0].tokens, 15_000);
});

test("buildReplayTimelineSeries: safe on empty agents, 0 steps, missing timestamps, and dur === 0", () => {
  // 1) Completely empty
  const empty = buildReplayTimelineSeries(
    makeReplay({ start: undefined, end: undefined, agents: [] }),
  );
  assert.deepEqual(empty, {
    points: [],
    anomalies: [],
    maxCumTokens: 0,
    overallCacheHitRate: null,
  });

  // 2) Agents with 0 steps & missing timestamps
  const noSteps = buildReplayTimelineSeries(
    makeReplay({
      start: undefined,
      end: undefined,
      agents: [{ id: "a", parentId: null, role: "Main", typeName: "self", tokens: 0, steps: [] }],
    }),
  );
  assert.equal(noSteps.points.length, 0);
  assert.equal(noSteps.maxCumTokens, 0);
  assert.equal(noSteps.overallCacheHitRate, null);

  // 3) All steps at exact same timestamp (dur === 0) and zero cache/input denom
  const sameTs = "2026-12-17T10:00:00.000Z";
  const zeroDur = buildReplayTimelineSeries(
    makeReplay({
      start: sameTs,
      end: sameTs,
      agents: [
        {
          id: "a",
          parentId: null,
          role: "Main",
          typeName: "self",
          tokens: 500,
          steps: [
            { at: sameTs, kind: "text", label: "step1", tokens: { input: 0, output: 200, cache: 0 } },
            { at: sameTs, kind: "text", label: "step2", tokens: { input: 0, output: 300, cache: 0 } },
          ],
        },
      ],
    }),
  );
  assert.equal(zeroDur.points.length, 2);
  assert.equal(zeroDur.overallCacheHitRate, null);
  for (const p of zeroDur.points) {
    assert.equal(Number.isFinite(p.atMs), true);
    assert.equal(Number.isFinite(p.offsetMs), true);
    assert.equal(p.offsetMs, 0);
    assert.equal(Number.isFinite(p.cumTotal), true);
  }
});

test("filesAtCursor: promotes read->write, counts <= cursorMs, sorts by lastAtMs desc, counts after-only files", () => {
  const t0 = Date.parse("2026-12-17T10:00:00.000Z");
  const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();

  const data = makeReplay({
    agents: [
      {
        id: "a1",
        parentId: null,
        role: "Coordinator",
        typeName: "self",
        tokens: 0,
        steps: [
          { at: iso(10), kind: "tool", tool: "read_file", label: "read a.ts", file: "src/a.ts", fileOp: "read" },
          { at: iso(20), kind: "tool", tool: "read_file", label: "read b.ts", file: "src/b.ts", fileOp: "read" },
          { at: iso(30), kind: "tool", tool: "edit_file", label: "edit a.ts", file: "src/a.ts", fileOp: "write" },
          { at: iso(40), kind: "tool", tool: "run_command", label: "npm test", fileOp: "exec" },
          // After cursor (50s, 60s):
          { at: iso(55), kind: "tool", tool: "edit_file", label: "edit c.ts", file: "src/c.ts", fileOp: "write" },
          { at: iso(60), kind: "tool", tool: "read_file", label: "read c.ts", file: "src/c.ts", fileOp: "read" },
          { at: iso(70), kind: "tool", tool: "read_file", label: "read b.ts again", file: "src/b.ts", fileOp: "read" },
          { at: iso(80), kind: "tool", tool: "edit_file", label: "edit d.ts", file: "src/d.ts", fileOp: "write" },
        ],
      },
    ],
  });

  const trace = filesAtCursor(data, t0 + 45_000);
  assert.equal(trace.before.length, 2);
  // Sorted by lastAtMs desc: src/a.ts (30s) before src/b.ts (20s)
  assert.deepEqual(trace.before[0], {
    path: "src/a.ts",
    op: "write",
    count: 2,
    lastAtMs: t0 + 30_000,
    agentRole: "Coordinator",
  });
  assert.deepEqual(trace.before[1], {
    path: "src/b.ts",
    op: "read",
    count: 1,
    lastAtMs: t0 + 20_000,
    agentRole: "Coordinator",
  });
  // Only src/c.ts and src/d.ts were exclusively touched after cursorMs (src/b.ts was already in before)
  assert.equal(trace.afterCount, 2);
});

test("buildForkPrompt: includes title, offset, edited files, recent actions, latest error <= cursor, omits future steps, respects maxChars", () => {
  const t0 = Date.parse("2026-12-17T10:00:00.000Z");
  const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();

  const data = makeReplay({
    title: "Fix token parser",
    agents: [
      {
        id: "main",
        parentId: null,
        role: "Implementer",
        typeName: "self",
        tokens: 1000,
        steps: [
          { at: iso(5), kind: "tool", tool: "read_file", label: "read parser.ts", file: "src/parser.ts", fileOp: "read" },
          { at: iso(15), kind: "tool", tool: "edit_file", label: "edit parser.ts", file: "src/parser.ts", fileOp: "write" },
          { at: iso(25), kind: "tool", tool: "run_command", label: "npm test failed with syntax error", fileOp: "exec", isError: true },
          // Strictly after cursor (cursor at 30s):
          { at: iso(50), kind: "tool", tool: "edit_file", label: "edit SECRET_FUTURE_FILE.ts", file: "src/SECRET_FUTURE_FILE.ts", fileOp: "write" },
          { at: iso(60), kind: "text", label: "SECRET_FUTURE_ACTION_DONE" },
        ],
      },
    ],
  });

  const prompt = buildForkPrompt(data, t0 + 30_000);
  assert.ok(prompt.includes("Fix token parser"));
  assert.ok(prompt.includes("30s") || prompt.includes("0:30"));
  assert.ok(prompt.includes("src/parser.ts"));
  assert.ok(prompt.includes("npm test failed with syntax error"));
  assert.ok(prompt.endsWith("Continue from this point without repeating completed work."));
  assert.equal(prompt.includes("SECRET_FUTURE_FILE"), false);
  assert.equal(prompt.includes("SECRET_FUTURE_ACTION_DONE"), false);
  assert.ok(prompt.length <= 3000);

  // Enforce strict maxChars truncation
  const shortPrompt = buildForkPrompt(data, t0 + 30_000, 120);
  assert.ok(shortPrompt.length <= 120);
  assert.ok(shortPrompt.length > 0);
});
