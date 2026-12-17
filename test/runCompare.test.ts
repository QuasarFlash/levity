import test from "node:test";
import assert from "node:assert/strict";
import type { ReplayData } from "../src/shared/protocol";
import {
  compareRuns,
  formatComparisonMarkdown,
  summarizeReplayRun,
} from "../src/shared/runCompare";

function makeReplay(overrides: Partial<ReplayData> = {}): ReplayData {
  return {
    title: "Session",
    sessionId: "s-1",
    start: "2026-12-17T10:00:00.000Z",
    end: "2026-12-17T10:01:00.000Z",
    agents: [],
    messages: [],
    locale: "en",
    version: "0.8.1",
    createdAt: "2026-12-17T10:01:00.000Z",
    ...overrides,
  };
}

test("summarizeReplayRun: extracts tokens, cacheHitRate, duration, subagents, tools, errors, files, models, analytics", () => {
  const t0 = Date.parse("2026-12-17T10:00:00.000Z");
  const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();

  const data = makeReplay({
    title: "Run A",
    sessionId: "run-a",
    start: iso(0),
    end: iso(120),
    analytics: {
      turns: 4,
      weeklyQuotaPct: 12.5,
      reserveUsd: 0.42,
      models: ["gemini-2.5-pro", "claude-sonnet-4"],
    },
    agents: [
      {
        id: "coord",
        parentId: null,
        role: "Coordinator",
        typeName: "self",
        model: "claude-sonnet-4",
        tokens: 999, // ignored when inputTokens + outputTokens are present
        inputTokens: 10_000,
        outputTokens: 2_000,
        cacheTokens: 30_000,
        steps: [
          { at: iso(10), kind: "tool", tool: "read_file", label: "read b.ts", file: "src/b.ts", fileOp: "read" },
          { at: iso(20), kind: "tool", tool: "edit_file", label: "edit a.ts", file: "src/a.ts", fileOp: "write" },
          { at: iso(30), kind: "tool", tool: "run_command", label: "npm test", fileOp: "exec", isError: true },
        ],
      },
      {
        id: "sub-1",
        parentId: "coord",
        role: "Worker",
        typeName: "self",
        model: "gemini-2.5-pro",
        tokens: 3_000, // legacy fallback without inputTokens/outputTokens
        steps: [
          { at: iso(40), kind: "tool", tool: "edit_file", label: "edit a.ts", file: "src/a.ts", fileOp: "write" },
          { at: iso(50), kind: "text", label: "done" },
        ],
      },
    ],
  });

  const m = summarizeReplayRun(data);
  assert.equal(m.sessionId, "run-a");
  assert.equal(m.title, "Run A");
  assert.equal(m.inputTokens, 10_000);
  assert.equal(m.outputTokens, 2_000);
  assert.equal(m.totalTokens, 15_000); // 10k + 2k + 3k fallback
  assert.equal(m.cacheTokens, 30_000);
  assert.equal(m.cacheHitRate, 30_000 / 40_000); // 0.75
  assert.equal(m.durationMs, 120_000);
  assert.equal(m.subagentCount, 1);
  assert.equal(m.stepCount, 5);
  assert.equal(m.toolCalls, 4);
  assert.equal(m.errorCount, 1);
  assert.deepEqual(m.editedFiles, ["src/a.ts"]);
  assert.deepEqual(m.readFiles, ["src/b.ts"]);
  assert.deepEqual(m.models, ["claude-sonnet-4", "gemini-2.5-pro"]);
  assert.equal(m.weeklyQuotaPct, 12.5);
  assert.equal(m.reserveUsd, 0.42);
});

test("compareRuns: deltas, direction polarity, fileDiff, and 21-point burnCurves (including dur===0 & 0 metered steps)", () => {
  const t0 = Date.parse("2026-12-17T10:00:00.000Z");
  const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();

  const runA = makeReplay({
    title: "Baseline",
    sessionId: "a",
    start: iso(0),
    end: iso(100),
    analytics: { turns: 2, weeklyQuotaPct: 20, reserveUsd: 1.0, models: ["claude"] },
    agents: [
      {
        id: "coord",
        parentId: null,
        role: "Coord",
        typeName: "self",
        tokens: 10_000,
        inputTokens: 8_000,
        outputTokens: 2_000,
        cacheTokens: 2_000, // hitRate = 0.2
        steps: [
          {
            at: iso(50),
            kind: "text",
            label: "work",
            tokens: { input: 4_000, output: 1_000, cache: 1_000 },
          },
          {
            at: iso(100),
            kind: "tool",
            tool: "edit_file",
            label: "edit shared + onlyA",
            file: "src/shared.ts",
            fileOp: "write",
            tokens: { input: 4_000, output: 1_000, cache: 1_000 },
          },
          {
            at: iso(100),
            kind: "tool",
            tool: "edit_file",
            label: "edit onlyA",
            file: "src/onlyA.ts",
            fileOp: "write",
            isError: true,
          },
        ],
      },
    ],
  });

  // Run B: zero duration, no step-level tokens (falls back to agent.tokens), better cacheHitRate, fewer tokens, 0 errors
  const sameTs = "2026-12-17T11:00:00.000Z";
  const runB = makeReplay({
    title: "Optimized",
    sessionId: "b",
    start: sameTs,
    end: sameTs,
    analytics: { turns: 2, weeklyQuotaPct: 10, reserveUsd: 0.5, models: ["gemini"] },
    agents: [
      {
        id: "coord",
        parentId: null,
        role: "Coord",
        typeName: "self",
        tokens: 5_000,
        inputTokens: 4_000,
        outputTokens: 1_000,
        cacheTokens: 16_000, // hitRate = 0.8
        steps: [
          { at: sameTs, kind: "tool", tool: "edit_file", label: "edit shared", file: "src/shared.ts", fileOp: "write" },
          { at: sameTs, kind: "tool", tool: "edit_file", label: "edit onlyB", file: "src/onlyB.ts", fileOp: "write" },
        ],
      },
    ],
  });

  const cmp = compareRuns(runA, runB);

  // Lower is better for totalTokens, durationMs, errorCount, weeklyQuotaPct, reserveUsd
  assert.equal(cmp.deltas.totalTokens.delta, -5_000);
  assert.equal(cmp.deltas.totalTokens.deltaPct, -50);
  assert.equal(cmp.deltas.totalTokens.better, "b");

  assert.equal(cmp.deltas.durationMs.delta, -100_000);
  assert.equal(cmp.deltas.durationMs.better, "b");

  assert.equal(cmp.deltas.errorCount.delta, -1);
  assert.equal(cmp.deltas.errorCount.better, "b");

  assert.equal(cmp.deltas.weeklyQuotaPct.better, "b");
  assert.equal(cmp.deltas.reserveUsd.better, "b");

  // Higher is better for cacheHitRate; delta in percentage points = (0.8 - 0.2) * 100 = 60
  assert.ok(Math.abs((cmp.deltas.cacheHitRate.delta ?? 0) - 60) < 1e-6);
  assert.equal(cmp.deltas.cacheHitRate.better, "b");

  // Neutral for subagentCount, toolCalls, editedFiles
  assert.equal(cmp.deltas.subagentCount.better, "neutral");
  assert.equal(cmp.deltas.toolCalls.better, "neutral");
  assert.equal(cmp.deltas.editedFiles.better, "neutral");

  // File diff
  assert.deepEqual(cmp.fileDiff, {
    shared: ["src/shared.ts"],
    onlyA: ["src/onlyA.ts"],
    onlyB: ["src/onlyB.ts"],
  });

  // Burn curves: 21 points (0, 5, ..., 100), finite, starts at 0 and reaches totals at 100
  assert.equal(cmp.burnCurves.length, 21);
  assert.equal(cmp.burnCurves[0].pct, 0);
  assert.equal(cmp.burnCurves[20].pct, 100);
  assert.equal(cmp.burnCurves[0].tokensA, 0);
  assert.equal(cmp.burnCurves[0].tokensB, 0);
  assert.equal(cmp.burnCurves[20].tokensA, 10_000);
  assert.equal(cmp.burnCurves[20].tokensB, 5_000);
  // At pct=50, Run A has 5_000 tokens (from step at 50s); Run B interpolates smoothly without NaN
  assert.equal(cmp.burnCurves[10].tokensA, 5_000);
  assert.equal(cmp.burnCurves[10].tokensB, 2_500);
  for (const pt of cmp.burnCurves) {
    assert.equal(Number.isFinite(pt.tokensA), true);
    assert.equal(Number.isFinite(pt.tokensB), true);
  }
});

test("formatComparisonMarkdown: clean GFM table, file diff summary, zero undefined or NaN", () => {
  const runA = makeReplay({
    title: "Alpha Run",
    sessionId: "a",
    agents: [{ id: "1", parentId: null, role: "Main", typeName: "self", tokens: 0, steps: [] }],
  });
  const runB = makeReplay({
    title: "Beta Run",
    sessionId: "b",
    agents: [
      {
        id: "1",
        parentId: null,
        role: "Main",
        typeName: "self",
        tokens: 1200,
        steps: [{ at: "2026-12-17T10:00:10.000Z", kind: "tool", tool: "edit_file", label: "edit x.ts", file: "src/x.ts", fileOp: "write" }],
      },
    ],
  });

  const md = formatComparisonMarkdown(compareRuns(runA, runB));
  assert.ok(md.includes("Alpha Run"));
  assert.ok(md.includes("Beta Run"));
  assert.ok(md.includes("|"));
  assert.ok(md.includes("src/x.ts"));
  assert.equal(md.includes("undefined"), false);
  assert.equal(md.includes("NaN"), false);

  // Tiny negative deltas must never format as -0, -0.0%, -0.0 pp, or -$0.00
  const tinyA = makeReplay({
    title: "Tiny A",
    sessionId: "ta",
    analytics: { turns: 1, weeklyQuotaPct: 10.02, reserveUsd: 1.002, models: [] },
    agents: [
      { id: "1", parentId: null, role: "Main", typeName: "self", tokens: 100_000, inputTokens: 100_000, outputTokens: 0, cacheTokens: 100_000, steps: [] },
    ],
  });
  const tinyB = makeReplay({
    title: "Tiny B",
    sessionId: "tb",
    analytics: { turns: 1, weeklyQuotaPct: 10.0, reserveUsd: 1.0, models: [] },
    agents: [
      { id: "1", parentId: null, role: "Main", typeName: "self", tokens: 99_999, inputTokens: 99_999, outputTokens: 0, cacheTokens: 99_950, steps: [] },
    ],
  });
  const tinyMd = formatComparisonMarkdown(compareRuns(tinyA, tinyB));
  assert.equal(tinyMd.includes("-0.0%"), false);
  assert.equal(tinyMd.includes("-0.0 pp"), false);
  assert.equal(tinyMd.includes("-$0.00"), false);
});

test("compareRuns: handles ties, missing analytics, and empty/timestamp-less runs safely", () => {
  const emptyA = makeReplay({ title: "Empty A", sessionId: "ea", start: undefined, end: undefined, agents: [] });
  const emptyB = makeReplay({ title: "Empty B", sessionId: "eb", start: undefined, end: undefined, agents: [] });

  const cmp = compareRuns(emptyA, emptyB);
  assert.equal(cmp.deltas.totalTokens.delta, 0);
  assert.equal(cmp.deltas.totalTokens.deltaPct, null);
  assert.equal(cmp.deltas.totalTokens.better, "tie");
  assert.equal(cmp.deltas.cacheHitRate.delta, null);
  assert.equal(cmp.deltas.cacheHitRate.better, "neutral");
  assert.equal(cmp.deltas.weeklyQuotaPct.delta, null);
  assert.equal(cmp.deltas.reserveUsd.delta, null);
  assert.equal(cmp.burnCurves.length, 21);
  for (const pt of cmp.burnCurves) {
    assert.equal(pt.tokensA, 0);
    assert.equal(pt.tokensB, 0);
  }
});
