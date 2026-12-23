// Browser-safe pure analytics, wave clustering, and filtering for the Agent Map.
import type { AgentNode } from "./protocol";

export type AgentMapViewMode = "timeline" | "tree";
export type AgentMapFilter = "all" | "active" | "turn" | "expensive";

export interface AgentNodeMetrics {
  id: string;
  totalTokens: number;
  cacheTokens: number;
  cacheRate: number | null;
  tokenShare: number;
  startMs: number | null;
  endMs: number | null;
  durationMs: number | null;
}

export interface AgentWave {
  index: number;
  startMs: number | null;
  endMs: number | null;
  nodes: AgentNode[];
  totalTokens: number;
  runningCount: number;
}

export interface AgentMapSummary {
  totalNodes: number;
  subagentCount: number;
  runningCount: number;
  failedCount: number;
  totalTokens: number;
  subagentTokens: number;
  avgCacheRate: number | null;
  topBurner: { id: string; role: string; tokens: number; share: number } | null;
  minStartMs: number | null;
  maxEndMs: number | null;
  spanMs: number;
  metricsById: Map<string, AgentNodeMetrics>;
  waves: AgentWave[];
  defaultView: AgentMapViewMode;
}

const WAVE_OVERLAP_TOLERANCE_MS = 3_000;

function parseMs(iso?: string): number | null {
  if (!iso) return null;
  const v = Date.parse(iso);
  return Number.isFinite(v) ? v : null;
}

/**
 * Computes per-agent token/cache/timing metrics, clusters subagents into chronological
 * parallel waves, and defaults to the tree hierarchy view.
 */
export function analyzeAgentMap(nodes: AgentNode[], now = Date.now()): AgentMapSummary {
  const metricsById = new Map<string, AgentNodeMetrics>();
  let totalTokens = 0;
  let subagentTokens = 0;
  let totalInput = 0;
  let totalCache = 0;
  let runningCount = 0;
  let failedCount = 0;
  let minStartMs: number | null = null;
  let maxEndMs: number | null = null;

  for (const n of nodes) {
    const inp = Math.max(0, n.tokens.input || 0);
    const out = Math.max(0, n.tokens.output || 0);
    const cache = Math.max(0, n.tokens.cache || 0);
    const tok = inp + out;
    totalTokens += tok;
    if (n.parentId !== null) {
      subagentTokens += tok;
    }
    totalInput += inp;
    totalCache += cache;
    if (n.state === "running") runningCount++;
    if (n.state === "failed") failedCount++;

    const startMs = parseMs(n.startedAt) ?? parseMs(n.lastActivityAt);
    const rawEnd = n.state === "running" ? now : (parseMs(n.lastActivityAt) ?? startMs);
    const endMs = startMs !== null && rawEnd !== null ? Math.max(startMs, rawEnd) : rawEnd;
    const durationMs = startMs !== null && endMs !== null ? Math.max(0, endMs - startMs) : null;
    const cacheDenom = inp + cache;
    const cacheRate = cacheDenom > 0 ? cache / cacheDenom : null;

    if (n.parentId !== null) {
      if (startMs !== null) minStartMs = minStartMs === null ? startMs : Math.min(minStartMs, startMs);
      if (endMs !== null) maxEndMs = maxEndMs === null ? endMs : Math.max(maxEndMs, endMs);
    }

    metricsById.set(n.id, {
      id: n.id,
      totalTokens: tok,
      cacheTokens: cache,
      cacheRate,
      tokenShare: 0,
      startMs,
      endMs,
      durationMs,
    });
  }

  for (const m of metricsById.values()) {
    m.tokenShare = totalTokens > 0 ? m.totalTokens / totalTokens : 0;
  }

  const subs = nodes.filter((n) => n.parentId !== null);
  let topBurner: AgentMapSummary["topBurner"] = null;
  for (const n of subs) {
    const m = metricsById.get(n.id)!;
    if (m.totalTokens > 0 && (!topBurner || m.totalTokens > topBurner.tokens)) {
      topBurner = { id: n.id, role: n.role || n.typeName, tokens: m.totalTokens, share: m.tokenShare };
    }
  }

  // Sort subagents chronologically (preserving original order on ties)
  const indexed = subs.map((node, order) => ({
    node,
    order,
    metrics: metricsById.get(node.id)!,
  }));
  indexed.sort((a, b) => {
    const as = a.metrics.startMs;
    const bs = b.metrics.startMs;
    if (as !== null && bs !== null && as !== bs) return as - bs;
    if (as !== null && bs === null) return -1;
    if (as === null && bs !== null) return 1;
    return a.order - b.order;
  });

  // Cluster overlapping subagents into chronological waves
  const waves: AgentWave[] = [];
  for (const item of indexed) {
    const { node, metrics } = item;
    const prev = waves[waves.length - 1];
    const canJoin = prev !== undefined && (
      (metrics.startMs === null && prev.startMs === null)
      || (metrics.startMs !== null && prev.endMs !== null && metrics.startMs <= prev.endMs + WAVE_OVERLAP_TOLERANCE_MS)
    );
    if (canJoin && prev) {
      prev.nodes.push(node);
      prev.totalTokens += metrics.totalTokens;
      if (node.state === "running") prev.runningCount++;
      if (metrics.startMs !== null) prev.startMs = prev.startMs === null ? metrics.startMs : Math.min(prev.startMs, metrics.startMs);
      if (metrics.endMs !== null) prev.endMs = prev.endMs === null ? metrics.endMs : Math.max(prev.endMs, metrics.endMs);
    } else {
      waves.push({
        index: waves.length + 1,
        startMs: metrics.startMs,
        endMs: metrics.endMs,
        nodes: [node],
        totalTokens: metrics.totalTokens,
        runningCount: node.state === "running" ? 1 : 0,
      });
    }
  }

  const defaultView: AgentMapViewMode = "tree";
  const avgCacheDenom = totalInput + totalCache;
  const avgCacheRate = avgCacheDenom > 0 ? totalCache / avgCacheDenom : null;
  const spanMs = minStartMs !== null && maxEndMs !== null ? Math.max(1000, maxEndMs - minStartMs) : 0;

  return {
    totalNodes: nodes.length,
    subagentCount: subs.length,
    runningCount,
    failedCount,
    totalTokens,
    subagentTokens,
    avgCacheRate,
    topBurner,
    minStartMs,
    maxEndMs,
    spanMs,
    metricsById,
    waves,
    defaultView,
  };
}

/** Start of the last turn in which subagents were started. Later turns without subagents do not count. */
export function agentTurnStart(turnStarts: readonly string[], subagents: readonly AgentNode[]): string | undefined {
  const last = Math.max(...subagents.map((n) => parseMs(n.startedAt) ?? -Infinity));
  for (let i = turnStarts.length - 1; i >= 0; i--) {
    const at = parseMs(turnStarts[i]);
    if (at !== null && at <= last) return turnStarts[i];
  }
  return undefined;
}

/**
 * Returns the set of matching subagent IDs for the given filter preset and search query.
 */
export function filterAgentIds(
  nodes: AgentNode[],
  summary: AgentMapSummary,
  filter: AgentMapFilter,
  query: string,
  topN = 5,
): Set<string> {
  const subs = nodes.filter((n) => n.parentId !== null);
  let candidates: AgentNode[];

  switch (filter) {
    case "active":
      candidates = subs.filter((n) => n.state === "running");
      break;
    case "turn": {
      // Agents that still run in the background belong to what is going on now, whenever they started
      const turn = parseMs(nodes.find((n) => n.parentId === null)?.turnAt);
      candidates = turn === null
        ? summary.waves[summary.waves.length - 1]?.nodes ?? []
        : subs.filter((n) => n.state === "running" || (summary.metricsById.get(n.id)?.startMs ?? -Infinity) >= turn);
      break;
    }
    case "expensive": {
      const sorted = [...subs].sort(
        (a, b) => (summary.metricsById.get(b.id)?.totalTokens ?? 0) - (summary.metricsById.get(a.id)?.totalTokens ?? 0),
      );
      const nonZero = sorted.filter((n) => (summary.metricsById.get(n.id)?.totalTokens ?? 0) > 0);
      candidates = (nonZero.length > 0 ? nonZero : sorted).slice(0, topN);
      break;
    }
    default:
      candidates = subs;
      break;
  }

  const q = query.trim().toLowerCase();
  if (q) {
    candidates = candidates.filter((n) =>
      (n.role && n.role.toLowerCase().includes(q))
      || (n.typeName && n.typeName.toLowerCase().includes(q))
      || (n.model && n.model.toLowerCase().includes(q))
      || (n.prompt && n.prompt.toLowerCase().includes(q)),
    );
  }

  return new Set(candidates.map((n) => n.id));
}
