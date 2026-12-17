// Pure prompt-cache health, warmth countdown, and compact-guard logic (browser-safe, zero Node/vscode imports).

export const CACHE_TTL_MS = 5 * 60_000;
export const CACHE_COOLING_MS = 60_000;
export const CACHE_MIN_INPUT_TOKENS = 15_000;
export const CACHE_MISS_HIT_RATE = 0.2;
export const CACHE_COLD_COMPACT_TOKENS = 80_000;
export const DEFAULT_COMPACT_HINT_TOKENS = 120_000;

export type CacheMissReason = "first_turn" | "idle_gap" | "model_switch" | "upstream";

export interface TurnCacheStats {
  hitRate: number; // 0..1
  cachedTokens: number;
  inputTokens: number; // uncached input tokens
  isMiss: boolean;
  missReason?: CacheMissReason;
}

export interface CacheWarmth {
  state: "warm" | "cooling" | "cold";
  remainingMs: number;
}

/**
 * Computes per-turn cache hit ratio and diagnoses why a significant turn missed the cache.
 * A turn counts as a cache miss only when total input (uncached + cached) >= 15k tokens,
 * hitRate < 20%, and it is not the first turn of the session.
 */
export function computeTurnCache(
  tokens: { input: number; cacheRead: number },
  prev?: { atMs: number; model?: string },
  cur?: { atMs: number; model?: string },
): TurnCacheStats {
  const inputTokens = Math.max(0, Number.isFinite(tokens.input) ? tokens.input : 0);
  const cachedTokens = Math.max(0, Number.isFinite(tokens.cacheRead) ? tokens.cacheRead : 0);
  const denom = inputTokens + cachedTokens;
  const hitRate = denom > 0 ? cachedTokens / denom : 0;

  if (!prev) {
    return { hitRate, cachedTokens, inputTokens, isMiss: false, missReason: denom >= CACHE_MIN_INPUT_TOKENS && hitRate < CACHE_MISS_HIT_RATE ? "first_turn" : undefined };
  }

  const isMiss = denom >= CACHE_MIN_INPUT_TOKENS && hitRate < CACHE_MISS_HIT_RATE;
  if (!isMiss) {
    return { hitRate, cachedTokens, inputTokens, isMiss: false };
  }

  let missReason: CacheMissReason = "upstream";
  if (cur?.model && prev.model && cur.model !== prev.model) {
    missReason = "model_switch";
  } else if (cur && Number.isFinite(cur.atMs) && Number.isFinite(prev.atMs) && cur.atMs - prev.atMs > CACHE_TTL_MS) {
    missReason = "idle_gap";
  }
  return { hitRate, cachedTokens, inputTokens, isMiss: true, missReason };
}

/**
 * Returns live ephemeral cache warmth state for sessions with >= 15k context tokens.
 */
export function cacheWarmth(
  lastTurnEndMs: number | undefined,
  contextUsed: number | undefined,
  now = Date.now(),
): CacheWarmth | null {
  if (!lastTurnEndMs || !Number.isFinite(lastTurnEndMs)) return null;
  if (!contextUsed || !Number.isFinite(contextUsed) || contextUsed < CACHE_MIN_INPUT_TOKENS) return null;
  const elapsed = Math.max(0, now - lastTurnEndMs);
  const remainingMs = Math.max(0, CACHE_TTL_MS - elapsed);
  const state: CacheWarmth["state"] = remainingMs > CACHE_COOLING_MS ? "warm" : remainingMs > 0 ? "cooling" : "cold";
  return { state, remainingMs };
}

/**
 * Determines whether the composer should suggest compacting the session based on either
 * the token-based threshold (default 120k) or the 75% context-window threshold.
 */
export function shouldSuggestCompact(
  context: { used: number; size: number } | undefined,
  compactHintTokens: number = DEFAULT_COMPACT_HINT_TOKENS,
): { suggest: boolean; reason?: "tokens" | "percent"; pct?: number } {
  if (!context || !Number.isFinite(context.used) || context.used <= 0) {
    return { suggest: false };
  }
  const pct = context.size > 0 ? Math.round((context.used / context.size) * 100) : undefined;
  if (pct !== undefined && pct >= 75) {
    return { suggest: true, reason: "percent", pct };
  }
  if (compactHintTokens > 0 && context.used >= compactHintTokens) {
    return { suggest: true, reason: "tokens", pct };
  }
  return { suggest: false, pct };
}

/**
 * Returns true if the user prompt invokes the `/compact` slash command.
 */
export function isCompactCommand(text: string): boolean {
  return /^\s*\/compact(?:\s|$)/i.test(text);
}
