// Bounded local JSONL analytics store using pure Node fs/path with atomic compaction.
import fs from "node:fs";
import path from "node:path";
import type { AnalyticsEvent, SavingsKind } from "../shared/analytics";

export const MAX_ANALYTICS_EVENTS = 20_000;
export const TRIM_ANALYTICS_EVENTS = 15_000;
export const MAX_ANALYTICS_BYTES = 4 * 1024 * 1024;
const DEFAULT_COMPACT_EVERY = 200;

const VALID_SAVINGS_KINDS = new Set<SavingsKind>([
  "watchdog_stop",
  "budget_stop",
  "model_downgrade",
  "quota_fallback",
  "gemini_handoff",
  "gemini_handoff_answered",
]);

export interface AnalyticsStoreOptions {
  maxEvents?: number;
  trimEvents?: number;
  maxBytes?: number;
  compactEvery?: number; // default 200
  onError?: (err: unknown) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNumber(value);
}

function isValidQuotaDelta(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.group === "string" &&
    typeof value.window === "string" &&
    isFiniteNumber(value.used)
  );
}

function isValidAgentEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.role === "string" &&
    typeof value.main === "boolean" &&
    isFiniteNumber(value.tokens) &&
    isOptionalString(value.model)
  );
}

function parseAnalyticsLine(line: string): AnalyticsEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.at !== "string") return undefined;

  if (parsed.type === "turn") {
    if (
      typeof parsed.sessionId !== "string" ||
      (parsed.source !== "plan" && parsed.source !== "reserve") ||
      !isFiniteNumber(parsed.durationMs) ||
      !isOptionalString(parsed.workspace) ||
      !isOptionalString(parsed.model) ||
      !isOptionalString(parsed.provider) ||
      !isOptionalString(parsed.stopReason) ||
      !isOptionalFiniteNumber(parsed.estimatedUsd) ||
      !isRecord(parsed.tokens) ||
      !isFiniteNumber(parsed.tokens.input) ||
      !isFiniteNumber(parsed.tokens.output) ||
      !isFiniteNumber(parsed.tokens.total) ||
      !isFiniteNumber(parsed.tokens.cacheRead) ||
      !isFiniteNumber(parsed.tokens.thought) ||
      !Array.isArray(parsed.quotaDeltas) ||
      !parsed.quotaDeltas.every(isValidQuotaDelta) ||
      !Array.isArray(parsed.agents) ||
      !parsed.agents.every(isValidAgentEntry)
    ) {
      return undefined;
    }
    // Before 0.11, Claude turns were stored without the tokens newly written to the cache
    if (parsed.provider === undefined && parsed.source === "plan" && parsed.model?.startsWith("claude-") && parsed.tokens.thought === 0) {
      const { output, cacheRead, total } = parsed.tokens;
      parsed.tokens.input = Math.max(parsed.tokens.input, total - output - cacheRead);
    }
    return parsed as unknown as AnalyticsEvent;
  }

  if (parsed.type === "saving") {
    if (
      typeof parsed.kind !== "string" ||
      !VALID_SAVINGS_KINDS.has(parsed.kind as SavingsKind) ||
      !isOptionalString(parsed.workspace) ||
      !isOptionalString(parsed.detail) ||
      !isOptionalFiniteNumber(parsed.tokensEstimated)
    ) {
      return undefined;
    }
    return parsed as unknown as AnalyticsEvent;
  }

  return undefined;
}

/** Bounded local JSONL store for turn and savings analytics metadata. */
export class AnalyticsStore {
  readonly filePath: string;
  private readonly maxEvents: number;
  private readonly trimEvents: number;
  private readonly maxBytes: number;
  private readonly compactEvery: number;
  private readonly onError?: (err: unknown) => void;
  private writeCount = 0;
  private checked = false;

  constructor(storageDir: string, opts?: AnalyticsStoreOptions) {
    this.filePath = path.join(storageDir, "analytics", "events.jsonl");
    this.maxEvents = opts?.maxEvents ?? MAX_ANALYTICS_EVENTS;
    this.trimEvents = opts?.trimEvents ?? TRIM_ANALYTICS_EVENTS;
    this.maxBytes = opts?.maxBytes ?? MAX_ANALYTICS_BYTES;
    this.compactEvery = Math.max(1, opts?.compactEvery ?? DEFAULT_COMPACT_EVERY);
    this.onError = opts?.onError;
  }

  /** Appends a single analytics event, periodically enforcing bounded size via atomic compaction. */
  append(event: AnalyticsEvent): boolean {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
      this.writeCount += 1;
      // Auch beim ersten Schreiben prüfen: Kurze VS-Code-Sitzungen erreichen die Zählgrenze sonst nie
      if (!this.checked || this.writeCount >= this.compactEvery) {
        if (this.checked) this.writeCount = 0;
        this.checked = true;
        const stat = fs.statSync(this.filePath);
        if (stat.size > this.maxBytes || this.countNonEmptyLines() > this.maxEvents) {
          this.compact();
        }
      }
      return true;
    } catch (err) {
      this.onError?.(err);
      return false;
    }
  }

  /** Kennzeichen des Dateistands (ändert sich auch, wenn ein anderes VS-Code-Fenster schreibt). */
  stamp(): string {
    try { const st = fs.statSync(this.filePath); return `${st.size}:${st.mtimeMs}`; } catch { return "0"; }
  }

  /** Reads all valid v1 analytics events, defensively skipping blank or malformed lines. */
  readAll(): AnalyticsEvent[] {
    try {
      return this.readEventsOrThrow();
    } catch (err) {
      this.onError?.(err);
      return [];
    }
  }

  /** Atomically rewrites the store keeping newest valid entries within `trimEvents` and `maxBytes`. */
  compact(): void {
    const dir = path.dirname(this.filePath);
    const tmpPath = path.join(dir, `events.jsonl.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`);
    try {
      if (!fs.existsSync(this.filePath)) return;
      const events = this.readEventsOrThrow();
      const trimmed = this.trimEvents <= 0 ? [] : events.slice(-this.trimEvents);
      const lines = trimmed.map((e) => JSON.stringify(e));
      const lineBytes = lines.map((l) => Buffer.byteLength(l, "utf8") + 1);
      let totalBytes = lineBytes.reduce((sum, n) => sum + n, 0);
      let start = 0;
      while (totalBytes > this.maxBytes && lines.length - start > 1) {
        totalBytes -= lineBytes[start];
        start += 1;
      }
      const keptLines = start > 0 ? lines.slice(start) : lines;
      const payload = keptLines.length ? `${keptLines.join("\n")}\n` : "";
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure when original error already occurred.
      }
      this.onError?.(err);
    }
  }

  private readEventsOrThrow(): AnalyticsEvent[] {
    let content: string;
    try {
      content = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: AnalyticsEvent[] = [];
    for (const line of content.split(/\r?\n/)) {
      const event = parseAnalyticsLine(line);
      if (event) out.push(event);
    }
    return out;
  }

  /** Deletes the stored events file and resets the compaction counter. */
  clear(): boolean {
    try {
      fs.rmSync(this.filePath, { force: true });
      this.writeCount = 0;
      return true;
    } catch (err) {
      this.onError?.(err);
      return false;
    }
  }

  private countNonEmptyLines(): number {
    const content = fs.readFileSync(this.filePath, "utf8");
    let count = 0;
    for (const line of content.split(/\r?\n/)) {
      if (line.trim()) count += 1;
    }
    return count;
  }
}
