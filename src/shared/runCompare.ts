// Pure A/B Replay Session Comparison & Burn Curve Normalizer (browser-safe, zero Node/vscode imports).

import type { ReplayData } from "./protocol";

export interface RunMetrics {
  sessionId: string;
  title: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  cacheHitRate: number | null;
  durationMs: number;
  subagentCount: number;
  stepCount: number;
  toolCalls: number;
  errorCount: number;
  editedFiles: string[];
  readFiles: string[];
  models: string[];
  weeklyQuotaPct?: number;
  reserveUsd?: number;
}

export type BetterSide = "a" | "b" | "tie" | "neutral";

export interface MetricDelta {
  delta: number | null;
  deltaPct: number | null;
  better: BetterSide;
}

export interface BurnPoint {
  pct: number; // 0, 5, 10, ..., 100 (21 points)
  tokensA: number;
  tokensB: number;
}

export interface RunComparison {
  a: RunMetrics;
  b: RunMetrics;
  deltas: {
    totalTokens: MetricDelta;
    inputTokens: MetricDelta;
    outputTokens: MetricDelta;
    cacheHitRate: MetricDelta;
    durationMs: MetricDelta;
    subagentCount: MetricDelta;
    toolCalls: MetricDelta;
    errorCount: MetricDelta;
    editedFiles: MetricDelta;
    weeklyQuotaPct: MetricDelta;
    reserveUsd: MetricDelta;
  };
  fileDiff: { shared: string[]; onlyA: string[]; onlyB: string[] };
  burnCurves: BurnPoint[];
}

type Polarity = "lower" | "higher" | "neutral";

function parseMs(iso?: string): number | null {
  if (!iso) return null;
  const v = Date.parse(iso);
  return Number.isFinite(v) ? v : null;
}

function nonNeg(v: number | undefined): number {
  return v !== undefined && Number.isFinite(v) ? Math.max(0, v) : 0;
}

function computeSpan(data: ReplayData): { startMs: number; endMs: number; durationMs: number } {
  const startExplicit = parseMs(data.start);
  const endExplicit = parseMs(data.end);

  let minMs: number | null = startExplicit;
  let maxMs: number | null = endExplicit;
  const track = (iso?: string) => {
    const t = parseMs(iso);
    if (t === null) return;
    minMs = minMs === null ? t : Math.min(minMs, t);
    maxMs = maxMs === null ? t : Math.max(maxMs, t);
  };

  for (const agent of data.agents) {
    track(agent.start);
    track(agent.end);
    for (const step of agent.steps) {
      track(step.at);
    }
  }

  if (startExplicit !== null && endExplicit !== null) {
    return {
      startMs: startExplicit,
      endMs: Math.max(startExplicit, endExplicit),
      durationMs: Math.max(0, endExplicit - startExplicit),
    };
  }

  if (minMs !== null && maxMs !== null) {
    return {
      startMs: minMs,
      endMs: Math.max(minMs, maxMs),
      durationMs: Math.max(0, maxMs - minMs),
    };
  }

  const single = minMs ?? maxMs ?? 0;
  return { startMs: single, endMs: single, durationMs: 0 };
}

/**
 * Summarizes tokens, cache efficiency, timing, files, models, and optional analytics
 * metadata for a single ReplayData session.
 */
export function summarizeReplayRun(data: ReplayData): RunMetrics {
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheTokens = 0;
  let subagentCount = 0;
  let stepCount = 0;
  let toolCalls = 0;
  let errorCount = 0;

  const editedSet = new Set<string>();
  const readSet = new Set<string>();
  const modelSet = new Set<string>();

  for (const agent of data.agents) {
    if (agent.parentId !== null) subagentCount += 1;
    if (agent.model && agent.model.trim()) modelSet.add(agent.model.trim());

    const hasAgentIo = agent.inputTokens !== undefined || agent.outputTokens !== undefined;
    if (hasAgentIo) {
      const inp = nonNeg(agent.inputTokens);
      const out = nonNeg(agent.outputTokens);
      inputTokens += inp;
      outputTokens += out;
      totalTokens += inp + out;
      cacheTokens += nonNeg(agent.cacheTokens);
    } else {
      let stepIn = 0;
      let stepOut = 0;
      let stepCache = 0;
      let anyMetered = false;
      for (const step of agent.steps) {
        if (step.tokens) {
          anyMetered = true;
          stepIn += nonNeg(step.tokens.input);
          stepOut += nonNeg(step.tokens.output);
          stepCache += nonNeg(step.tokens.cache);
        }
      }
      if (anyMetered && stepIn + stepOut > 0) {
        inputTokens += stepIn;
        outputTokens += stepOut;
        totalTokens += stepIn + stepOut;
        cacheTokens += stepCache;
      } else {
        totalTokens += nonNeg(agent.tokens);
        cacheTokens += nonNeg(agent.cacheTokens);
      }
    }

    for (const step of agent.steps) {
      stepCount += 1;
      if (step.kind === "tool") toolCalls += 1;
      if (step.isError === true) errorCount += 1;
      if (step.file) {
        if (step.fileOp === "write") editedSet.add(step.file);
        else if (step.fileOp === "read") readSet.add(step.file);
      }
    }
  }

  if (data.analytics?.models) {
    for (const m of data.analytics.models) {
      if (m && m.trim()) modelSet.add(m.trim());
    }
  }

  const cacheDenom = inputTokens + cacheTokens;
  const cacheHitRate = cacheDenom > 0 ? cacheTokens / cacheDenom : null;
  const { durationMs } = computeSpan(data);

  const out: RunMetrics = {
    sessionId: data.sessionId,
    title: data.title || data.sessionId || "Untitled",
    totalTokens,
    inputTokens,
    outputTokens,
    cacheTokens,
    cacheHitRate,
    durationMs,
    subagentCount,
    stepCount,
    toolCalls,
    errorCount,
    editedFiles: [...editedSet].sort(),
    readFiles: [...readSet].sort(),
    models: [...modelSet],
  };

  if (data.analytics && Number.isFinite(data.analytics.weeklyQuotaPct)) {
    out.weeklyQuotaPct = data.analytics.weeklyQuotaPct;
  }
  if (data.analytics && Number.isFinite(data.analytics.reserveUsd)) {
    out.reserveUsd = data.analytics.reserveUsd;
  }

  return out;
}

function computeDelta(aVal: number | null | undefined, bVal: number | null | undefined, polarity: Polarity): MetricDelta {
  if (aVal === null || aVal === undefined || bVal === null || bVal === undefined) {
    return { delta: null, deltaPct: null, better: "neutral" };
  }
  if (!Number.isFinite(aVal) || !Number.isFinite(bVal)) {
    return { delta: null, deltaPct: null, better: "neutral" };
  }

  const delta = bVal - aVal;
  const deltaPct = aVal > 0 ? (delta / aVal) * 100 : null;
  let better: BetterSide = "neutral";
  if (polarity !== "neutral") {
    if (Math.abs(delta) < 1e-9) better = "tie";
    else if (polarity === "lower") better = bVal < aVal ? "b" : "a";
    else better = bVal > aVal ? "b" : "a";
  }
  return { delta, deltaPct, better };
}

function computeCacheHitDelta(aRate: number | null, bRate: number | null): MetricDelta {
  if (aRate === null || bRate === null || !Number.isFinite(aRate) || !Number.isFinite(bRate)) {
    return { delta: null, deltaPct: null, better: "neutral" };
  }
  const diff = bRate - aRate;
  const delta = diff * 100; // percentage points
  const deltaPct = aRate > 0 ? (diff / aRate) * 100 : null;
  const better: BetterSide = Math.abs(diff) < 1e-9 ? "tie" : bRate > aRate ? "b" : "a";
  return { delta, deltaPct, better };
}

function buildSingleBurnCurve(data: ReplayData, totalTokensFallback: number): number[] {
  const { startMs, durationMs } = computeSpan(data);
  const metered: Array<{ atMs: number; tokens: number }> = [];
  let meteredSum = 0;

  for (const agent of data.agents) {
    let prevAt = parseMs(agent.start) ?? startMs;
    for (const step of agent.steps) {
      const atMs = parseMs(step.at) ?? prevAt;
      prevAt = atMs;
      if (step.tokens) {
        const tok = nonNeg(step.tokens.input) + nonNeg(step.tokens.output);
        if (tok > 0) {
          meteredSum += tok;
          metered.push({ atMs, tokens: tok });
        }
      }
    }
  }

  const pts: number[] = [];
  const canUseTimedSteps = metered.length > 0 && meteredSum > 0 && durationMs > 0;

  if (canUseTimedSteps) {
    metered.sort((a, b) => a.atMs - b.atMs);
    for (let i = 0; i <= 20; i++) {
      const pct = i * 5;
      if (pct === 0) {
        pts.push(0);
        continue;
      }
      if (pct === 100) {
        pts.push(Math.max(meteredSum, totalTokensFallback));
        continue;
      }
      const targetMs = startMs + (durationMs * pct) / 100;
      let cum = 0;
      for (const m of metered) {
        if (m.atMs <= targetMs) cum += m.tokens;
        else break;
      }
      pts.push(cum);
    }
    return pts;
  }

  const finalTotal = Math.max(0, Number.isFinite(totalTokensFallback) ? totalTokensFallback : 0);
  for (let i = 0; i <= 20; i++) {
    pts.push(Math.round((finalTotal * i) / 20));
  }
  return pts;
}

/**
 * Compares two ReplayData runs, producing directional metric deltas, edited-file diffs,
 * and 21 normalized progress points (0%..100%) for overlay burn curves.
 */
export function compareRuns(a: ReplayData, b: ReplayData): RunComparison {
  const sumA = summarizeReplayRun(a);
  const sumB = summarizeReplayRun(b);

  const setA = new Set(sumA.editedFiles);
  const setB = new Set(sumB.editedFiles);
  const shared: string[] = [];
  const onlyA: string[] = [];
  const onlyB: string[] = [];

  for (const f of sumA.editedFiles) {
    if (setB.has(f)) shared.push(f);
    else onlyA.push(f);
  }
  for (const f of sumB.editedFiles) {
    if (!setA.has(f)) onlyB.push(f);
  }

  const curveA = buildSingleBurnCurve(a, sumA.totalTokens);
  const curveB = buildSingleBurnCurve(b, sumB.totalTokens);
  const burnCurves: BurnPoint[] = [];
  for (let i = 0; i <= 20; i++) {
    burnCurves.push({
      pct: i * 5,
      tokensA: curveA[i],
      tokensB: curveB[i],
    });
  }

  return {
    a: sumA,
    b: sumB,
    deltas: {
      totalTokens: computeDelta(sumA.totalTokens, sumB.totalTokens, "lower"),
      inputTokens: computeDelta(sumA.inputTokens, sumB.inputTokens, "lower"),
      outputTokens: computeDelta(sumA.outputTokens, sumB.outputTokens, "lower"),
      cacheHitRate: computeCacheHitDelta(sumA.cacheHitRate, sumB.cacheHitRate),
      durationMs: computeDelta(sumA.durationMs, sumB.durationMs, "lower"),
      subagentCount: computeDelta(sumA.subagentCount, sumB.subagentCount, "neutral"),
      toolCalls: computeDelta(sumA.toolCalls, sumB.toolCalls, "neutral"),
      errorCount: computeDelta(sumA.errorCount, sumB.errorCount, "lower"),
      editedFiles: computeDelta(sumA.editedFiles.length, sumB.editedFiles.length, "neutral"),
      weeklyQuotaPct: computeDelta(sumA.weeklyQuotaPct, sumB.weeklyQuotaPct, "lower"),
      reserveUsd: computeDelta(sumA.reserveUsd, sumB.reserveUsd, "lower"),
    },
    fileDiff: { shared, onlyA, onlyB },
    burnCurves,
  };
}

function fmtInt(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  return (Math.round(n) || 0).toLocaleString("en-US");
}

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function fmtDelta(d: MetricDelta, unit: "int" | "duration" | "pp" | "pct" | "usd"): string {
  if (d.delta === null || !Number.isFinite(d.delta)) return "—";
  let main = "";
  if (unit === "int") {
    const rounded = Math.round(d.delta) || 0;
    main = `${rounded > 0 ? "+" : ""}${rounded.toLocaleString("en-US")}`;
  } else if (unit === "duration") {
    const abs = Math.abs(d.delta);
    main = abs < 0.5 ? "0s" : `${d.delta < 0 ? "-" : "+"}${fmtDuration(abs)}`;
  } else if (unit === "pp") {
    const v = Math.abs(d.delta) < 0.05 ? 0 : d.delta;
    main = `${v > 0 ? "+" : ""}${v.toFixed(1)} pp`;
  } else if (unit === "pct") {
    const v = Math.abs(d.delta) < 0.05 ? 0 : d.delta;
    main = `${v > 0 ? "+" : ""}${v.toFixed(1)}%`;
  } else {
    const v = Math.abs(d.delta) < 0.005 ? 0 : d.delta;
    main = v === 0 ? "$0.00" : `${v < 0 ? "-" : "+"}$${Math.abs(v).toFixed(2)}`;
  }

  if (d.deltaPct !== null && Number.isFinite(d.deltaPct) && unit !== "pp") {
    const p = Math.abs(d.deltaPct) < 0.05 ? 0 : d.deltaPct;
    const pctSign = p > 0 ? "+" : "";
    return `${main} (${pctSign}${p.toFixed(1)}%)`;
  }
  return main;
}

function fmtBetter(side: BetterSide, titleA: string, titleB: string): string {
  if (side === "a") return titleA;
  if (side === "b") return titleB;
  if (side === "tie") return "Tie";
  return "—";
}

function escMdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/**
 * Formats a RunComparison into a clean GitHub-Flavored Markdown report with metrics table
 * and edited-file diff summary.
 */
export function formatComparisonMarkdown(cmp: RunComparison): string {
  const titleA = escMdCell(cmp.a.title || cmp.a.sessionId || "Run A");
  const titleB = escMdCell(cmp.b.title || cmp.b.sessionId || "Run B");

  const rows: Array<[string, string, string, string, string]> = [
    [
      "Total tokens",
      fmtInt(cmp.a.totalTokens),
      fmtInt(cmp.b.totalTokens),
      fmtDelta(cmp.deltas.totalTokens, "int"),
      fmtBetter(cmp.deltas.totalTokens.better, "A", "B"),
    ],
    [
      "Input tokens",
      fmtInt(cmp.a.inputTokens),
      fmtInt(cmp.b.inputTokens),
      fmtDelta(cmp.deltas.inputTokens, "int"),
      fmtBetter(cmp.deltas.inputTokens.better, "A", "B"),
    ],
    [
      "Output tokens",
      fmtInt(cmp.a.outputTokens),
      fmtInt(cmp.b.outputTokens),
      fmtDelta(cmp.deltas.outputTokens, "int"),
      fmtBetter(cmp.deltas.outputTokens.better, "A", "B"),
    ],
    [
      "Cache hit rate",
      fmtPct(cmp.a.cacheHitRate),
      fmtPct(cmp.b.cacheHitRate),
      fmtDelta(cmp.deltas.cacheHitRate, "pp"),
      fmtBetter(cmp.deltas.cacheHitRate.better, "A", "B"),
    ],
    [
      "Duration",
      fmtDuration(cmp.a.durationMs),
      fmtDuration(cmp.b.durationMs),
      fmtDelta(cmp.deltas.durationMs, "duration"),
      fmtBetter(cmp.deltas.durationMs.better, "A", "B"),
    ],
    [
      "Subagents",
      fmtInt(cmp.a.subagentCount),
      fmtInt(cmp.b.subagentCount),
      fmtDelta(cmp.deltas.subagentCount, "int"),
      fmtBetter(cmp.deltas.subagentCount.better, "A", "B"),
    ],
    [
      "Tool calls",
      fmtInt(cmp.a.toolCalls),
      fmtInt(cmp.b.toolCalls),
      fmtDelta(cmp.deltas.toolCalls, "int"),
      fmtBetter(cmp.deltas.toolCalls.better, "A", "B"),
    ],
    [
      "Errors",
      fmtInt(cmp.a.errorCount),
      fmtInt(cmp.b.errorCount),
      fmtDelta(cmp.deltas.errorCount, "int"),
      fmtBetter(cmp.deltas.errorCount.better, "A", "B"),
    ],
    [
      "Edited files",
      fmtInt(cmp.a.editedFiles.length),
      fmtInt(cmp.b.editedFiles.length),
      fmtDelta(cmp.deltas.editedFiles, "int"),
      fmtBetter(cmp.deltas.editedFiles.better, "A", "B"),
    ],
  ];

  if (cmp.a.weeklyQuotaPct !== undefined || cmp.b.weeklyQuotaPct !== undefined) {
    rows.push([
      "Weekly quota",
      cmp.a.weeklyQuotaPct !== undefined ? `${cmp.a.weeklyQuotaPct.toFixed(1)}%` : "—",
      cmp.b.weeklyQuotaPct !== undefined ? `${cmp.b.weeklyQuotaPct.toFixed(1)}%` : "—",
      fmtDelta(cmp.deltas.weeklyQuotaPct, "pct"),
      fmtBetter(cmp.deltas.weeklyQuotaPct.better, "A", "B"),
    ]);
  }

  if (cmp.a.reserveUsd !== undefined || cmp.b.reserveUsd !== undefined) {
    rows.push([
      "Reserve cost",
      cmp.a.reserveUsd !== undefined ? `$${cmp.a.reserveUsd.toFixed(2)}` : "—",
      cmp.b.reserveUsd !== undefined ? `$${cmp.b.reserveUsd.toFixed(2)}` : "—",
      fmtDelta(cmp.deltas.reserveUsd, "usd"),
      fmtBetter(cmp.deltas.reserveUsd.better, "A", "B"),
    ]);
  }

  const lines: string[] = [
    `## Run Comparison: ${titleA} vs ${titleB}`,
    "",
    `| Metric | A (${titleA}) | B (${titleB}) | Delta (B - A) | Better |`,
    "| --- | ---: | ---: | ---: | :---: |",
    ...rows.map((r) => `| ${r.join(" | ")} |`),
    "",
    "### Edited File Diff",
    "",
    `- Shared (${cmp.fileDiff.shared.length}): ${cmp.fileDiff.shared.length ? cmp.fileDiff.shared.map((f) => `\`${f}\``).join(", ") : "None"}`,
    `- Only A (${cmp.fileDiff.onlyA.length}): ${cmp.fileDiff.onlyA.length ? cmp.fileDiff.onlyA.map((f) => `\`${f}\``).join(", ") : "None"}`,
    `- Only B (${cmp.fileDiff.onlyB.length}): ${cmp.fileDiff.onlyB.length ? cmp.fileDiff.onlyB.map((f) => `\`${f}\``).join(", ") : "None"}`,
  ];

  return lines.join("\n");
}
