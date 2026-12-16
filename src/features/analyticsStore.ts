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
      typeof parsed.durationMs !== "number" ||
      !Number.isFinite(parsed.durationMs) ||
      !isRecord(parsed.tokens) ||
      typeof parsed.tokens.input !== "number" ||
      typeof parsed.tokens.output !== "number" ||
      typeof parsed.tokens.total !== "number" ||
      !Array.isArray(parsed.quotaDeltas) ||
      !Array.isArray(parsed.agents)
    ) {
      return undefined;
    }
    return parsed as unknown as AnalyticsEvent;
  }

  if (parsed.type === "saving") {
    if (typeof parsed.kind !== "string" || !VALID_SAVINGS_KINDS.has(parsed.kind as SavingsKind)) {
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
      if (this.writeCount >= this.compactEvery) {
        this.writeCount = 0;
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
