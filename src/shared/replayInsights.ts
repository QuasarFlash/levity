// Pure Time-Travel Run Autopsy helpers: cumulative burn series, anomaly detection,
// file cursor tracing, and fork prompt synthesis (browser-safe, zero Node/vscode imports).

import { CACHE_MIN_INPUT_TOKENS, CACHE_MISS_HIT_RATE } from "./cacheHealth";
import type { ReplayData, ReplayStep } from "./protocol";

export interface TimelinePoint {
  atMs: number;
  offsetMs: number;
  agentId: string;
  stepIndex: number;
  cumTotal: number;
  cumUncachedInput: number;
  cumCached: number;
  cumOutput: number;
  stepTokens: number;
  hitRate?: number;
}

export type AnomalyKind = "error" | "cache_drop" | "spike";

export interface ReplayAnomaly {
  kind: AnomalyKind;
  atMs: number;
  offsetMs: number;
  agentId: string;
  agentRole: string;
  stepIndex: number;
  label: string;
  detail: string;
  tokens?: number;
  hitRate?: number;
}

export interface ReplayTimelineInsights {
  points: TimelinePoint[];
  anomalies: ReplayAnomaly[];
  maxCumTokens: number;
  overallCacheHitRate: number | null;
}

export interface TouchedFileEntry {
  path: string;
  op: "read" | "write";
  count: number;
  lastAtMs: number;
  agentRole: string;
}

export interface CursorFileTrace {
  before: TouchedFileEntry[];
  afterCount: number;
}

interface IndexedStep {
  agentId: string;
  agentRole: string;
  agentIndex: number;
  stepIndex: number;
  step: ReplayStep;
  atMs: number;
}

function parseMs(iso?: string): number | null {
  if (!iso) return null;
  const v = Date.parse(iso);
  return Number.isFinite(v) ? v : null;
}

function nonNeg(v: number | undefined): number {
  return v !== undefined && Number.isFinite(v) ? Math.max(0, v) : 0;
}

function computeBaseMs(data: ReplayData): number {
  let minMs: number | null = parseMs(data.start);
  const track = (iso?: string) => {
    const t = parseMs(iso);
    if (t !== null) minMs = minMs === null ? t : Math.min(minMs, t);
  };
  for (const agent of data.agents) {
    track(agent.start);
    for (const step of agent.steps) {
      track(step.at);
    }
  }
  return minMs ?? 0;
}

function collectChronologicalSteps(data: ReplayData): { baseMs: number; steps: IndexedStep[] } {
  const baseMs = computeBaseMs(data);
  const steps: IndexedStep[] = [];

  data.agents.forEach((agent, agentIndex) => {
    const agentRole = agent.role || agent.typeName || agent.id;
    let prevAt = parseMs(agent.start) ?? baseMs;

    agent.steps.forEach((step, stepIndex) => {
      const parsed = parseMs(step.at);
      const atMs = parsed ?? prevAt;
      prevAt = atMs;
      steps.push({
        agentId: agent.id,
        agentRole,
        agentIndex,
        stepIndex,
        step,
        atMs,
      });
    });
  });

  steps.sort((a, b) => (a.atMs - b.atMs) || (a.agentIndex - b.agentIndex) || (a.stepIndex - b.stepIndex));
  return { baseMs, steps };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function formatOffsetMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * Builds the chronological cumulative token burn series and detects error, cache_drop,
 * and token spike anomalies across all agents in a replay session.
 */
export function buildReplayTimelineSeries(data: ReplayData): ReplayTimelineInsights {
  const { baseMs, steps } = collectChronologicalSteps(data);
  const points: TimelinePoint[] = [];
  const taggedAnomalies: Array<{ order: number; anomaly: ReplayAnomaly }> = [];
  const meteredCountByAgent = new Map<string, number>();
  const meteredEntries: Array<{
    order: number;
    item: IndexedStep;
    offsetMs: number;
    stepTokens: number;
    hitRate?: number;
  }> = [];

  let cumUncachedInput = 0;
  let cumCached = 0;
  let cumOutput = 0;

  steps.forEach((item, order) => {
    const offsetMs = Math.max(0, item.atMs - baseMs);
    const { step, agentId, agentRole, stepIndex, atMs } = item;

    let stepTokens: number | undefined;
    let hitRate: number | undefined;

    if (step.tokens) {
      const inp = nonNeg(step.tokens.input);
      const out = nonNeg(step.tokens.output);
      const cache = nonNeg(step.tokens.cache);
      stepTokens = inp + out + cache;

      cumUncachedInput += inp;
      cumCached += cache;
      cumOutput += out;
      const cumTotal = cumUncachedInput + cumCached + cumOutput;

      const cacheDenom = inp + cache;
      hitRate = cacheDenom > 0 ? cache / cacheDenom : undefined;

      const point: TimelinePoint = {
        atMs,
        offsetMs,
        agentId,
        stepIndex,
        cumTotal,
        cumUncachedInput,
        cumCached,
        cumOutput,
        stepTokens,
        ...(hitRate !== undefined ? { hitRate } : {}),
      };
      points.push(point);

      const prevCount = meteredCountByAgent.get(agentId) ?? 0;
      meteredCountByAgent.set(agentId, prevCount + 1);

      if (prevCount >= 1 && cacheDenom >= CACHE_MIN_INPUT_TOKENS && hitRate !== undefined && hitRate < CACHE_MISS_HIT_RATE) {
        const pct = Math.round(hitRate * 100);
        taggedAnomalies.push({
          order,
          anomaly: {
            kind: "cache_drop",
            atMs,
            offsetMs,
            agentId,
            agentRole,
            stepIndex,
            label: `Cache drop (${pct}% hit)`,
            detail: `${agentRole}: ${step.label || "turn"} (${pct}% cache hit on ${cacheDenom} input tokens)`,
            tokens: stepTokens,
            hitRate,
          },
        });
      }

      meteredEntries.push({ order, item, offsetMs, stepTokens, hitRate });
    }

    if (step.isError === true) {
      const errLabel = step.label || step.tool || "Step failed";
      taggedAnomalies.push({
        order,
        anomaly: {
          kind: "error",
          atMs,
          offsetMs,
          agentId,
          agentRole,
          stepIndex,
          label: errLabel,
          detail: `${agentRole}: ${errLabel}`,
          ...(stepTokens !== undefined ? { tokens: stepTokens } : {}),
          ...(hitRate !== undefined ? { hitRate } : {}),
        },
      });
    }
  });

  if (meteredEntries.length >= 3) {
    const med = median(meteredEntries.map((m) => m.stepTokens));
    const spikeThreshold = Math.max(10_000, 2.5 * med);
    for (const entry of meteredEntries) {
      if (entry.stepTokens >= spikeThreshold) {
        const { item, offsetMs, stepTokens, hitRate, order } = entry;
        taggedAnomalies.push({
          order,
          anomaly: {
            kind: "spike",
            atMs: item.atMs,
            offsetMs,
            agentId: item.agentId,
            agentRole: item.agentRole,
            stepIndex: item.stepIndex,
            label: `Token spike (${stepTokens} tokens)`,
            detail: `${item.agentRole}: ${item.step.label || "step"} (${stepTokens} tokens vs ${Math.round(med)} median)`,
            tokens: stepTokens,
            ...(hitRate !== undefined ? { hitRate } : {}),
          },
        });
      }
    }
  }

  taggedAnomalies.sort((a, b) => (a.anomaly.atMs - b.anomaly.atMs) || (a.order - b.order));
  const anomalies = taggedAnomalies.map((t) => t.anomaly);
  const maxCumTokens = points.length > 0 ? points[points.length - 1].cumTotal : 0;
  const cacheDenomTotal = cumUncachedInput + cumCached;
  const overallCacheHitRate = cacheDenomTotal > 0 ? cumCached / cacheDenomTotal : null;

  return {
    points,
    anomalies,
    maxCumTokens,
    overallCacheHitRate,
  };
}

/**
 * Aggregates unique files read or written up to `cursorMs`, promoting reads to writes
 * when edited at or before the cursor, and counts files touched exclusively after `cursorMs`.
 */
export function filesAtCursor(data: ReplayData, cursorMs: number): CursorFileTrace {
  const cutoff = Number.isFinite(cursorMs) ? cursorMs : 0;
  const { steps } = collectChronologicalSteps(data);

  const beforeMap = new Map<string, TouchedFileEntry>();
  const afterPaths = new Set<string>();

  for (const item of steps) {
    const { step, atMs, agentRole } = item;
    if (!step.file || (step.fileOp !== "read" && step.fileOp !== "write")) continue;

    if (atMs <= cutoff) {
      const existing = beforeMap.get(step.file);
      if (existing) {
        existing.count += 1;
        if (step.fileOp === "write") existing.op = "write";
        if (atMs >= existing.lastAtMs) {
          existing.lastAtMs = atMs;
          existing.agentRole = agentRole;
        }
      } else {
        beforeMap.set(step.file, {
          path: step.file,
          op: step.fileOp,
          count: 1,
          lastAtMs: atMs,
          agentRole,
        });
      }
    } else {
      afterPaths.add(step.file);
    }
  }

  let afterCount = 0;
  for (const p of afterPaths) {
    if (!beforeMap.has(p)) afterCount += 1;
  }

  const before = [...beforeMap.values()].sort(
    (a, b) => (b.lastAtMs - a.lastAtMs) || a.path.localeCompare(b.path),
  );

  return { before, afterCount };
}

/**
 * Builds a concise continuation prompt anchored at `cursorMs`, summarizing the task title,
 * elapsed offset, edited files, latest error, and recent actions up to the cursor without
 * leaking steps or files strictly after `cursorMs`.
 */
export function buildForkPrompt(data: ReplayData, cursorMs: number, maxChars = 3000): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const limit = Math.floor(maxChars);
  const cutoff = Number.isFinite(cursorMs) ? cursorMs : 0;
  const { baseMs, steps } = collectChronologicalSteps(data);
  const offsetMs = Math.max(0, cutoff - baseMs);

  const stepsBefore = steps.filter((s) => s.atMs <= cutoff);
  const fileTrace = filesAtCursor(data, cutoff);
  const editedFiles = fileTrace.before.filter((f) => f.op === "write").map((f) => f.path);

  let latestError: IndexedStep | undefined;
  for (let i = stepsBefore.length - 1; i >= 0; i--) {
    if (stepsBefore[i].step.isError === true) {
      latestError = stepsBefore[i];
      break;
    }
  }

  const actionLines = stepsBefore
    .map((s) => ({ role: s.agentRole, text: s.step.label.replace(/\s+/g, " ").trim() }))
    .filter((s) => s.text.length > 0)
    .slice(-10)
    .map((s) => `- [${s.role}] ${s.text}`);

  const title = (data.title || data.sessionId || "Session").trim();
  const header = `Forked session from "${title}" at ${formatOffsetMs(offsetMs)} elapsed.`;
  const continuationCue = "Continue from this point without repeating completed work.";

  const render = (actions: string[], maxFiles: number, includeCue: boolean): string => {
    const sections: string[] = [header];
    if (editedFiles.length > 0) {
      const shown = editedFiles.slice(0, maxFiles);
      const suffix = editedFiles.length > shown.length ? ` (+${editedFiles.length - shown.length} more)` : "";
      sections.push(`Edited files (${editedFiles.length}): ${shown.join(", ")}${suffix}`);
    }
    if (latestError) {
      const errMsg = latestError.step.label.replace(/\s+/g, " ").trim() || latestError.step.tool || "Error";
      sections.push(`Latest error before fork: [${latestError.agentRole}] ${errMsg}`);
    }
    if (actions.length > 0) {
      sections.push(`Recent actions before fork:\n${actions.join("\n")}`);
    }
    if (includeCue) {
      sections.push(continuationCue);
    }
    return sections.join("\n\n");
  };

  let keptActions = [...actionLines];
  let maxFiles = editedFiles.length;
  let out = render(keptActions, maxFiles, true);

  while (out.length > limit && keptActions.length > 0) {
    keptActions = keptActions.slice(1);
    out = render(keptActions, maxFiles, true);
  }
  while (out.length > limit && maxFiles > 1) {
    maxFiles = Math.max(1, Math.floor(maxFiles / 2));
    out = render(keptActions, maxFiles, true);
  }
  if (out.length > limit) {
    out = render(keptActions, maxFiles, false);
  }

  if (out.length <= limit) return out;
  return limit === 1 ? out.slice(0, 1) : `${out.slice(0, limit - 1)}…`;
}
