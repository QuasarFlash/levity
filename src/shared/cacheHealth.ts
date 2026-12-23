// Pure prompt-cache health, probabilistic warmth estimation, and compact-guard logic (browser-safe, zero Node/vscode imports).

export const CACHE_TTL_MS = 5 * 60_000;
export const CACHE_WARM_MS = 5 * 60_000;
/** Measured with Gemini 4 in Antigravity: mostly warm within an hour, gone afterwards. */
export const CACHE_COLD_MS = 60 * 60_000;
export const CACHE_MIN_INPUT_TOKENS = 15_000;
export const CACHE_MISS_HIT_RATE = 0.2;
export const CACHE_COLD_COMPACT_TOKENS = 100_000;
/** Below this, compacting costs more than the warm cache would for a long time. */
export const DEFAULT_COMPACT_HINT_TOKENS = 200_000;
/** Antigravity compacts Gemini chats by itself at about this size. */
export const AGY_AUTO_COMPACT_TOKENS = 512_000;
/** Claude keeps the cache for one hour on a subscription, five minutes with an own API key. Every request renews it. */
export const CLAUDE_PLAN_CACHE_TTL_MS = 60 * 60_000;
export const CLAUDE_KEY_CACHE_TTL_MS = 5 * 60_000;
/** Warn this long before a one-hour cache runs out. */
export const CACHE_EXPIRY_NOTICE_MS = 5 * 60_000;

export type CacheMissReason = "first_turn" | "idle_gap" | "model_switch" | "upstream";

export interface TurnCacheStats {
  hitRate: number; // 0..1
  cachedTokens: number;
  inputTokens: number; // uncached input tokens
  isMiss: boolean;
  missReason?: CacheMissReason;
}

export type CacheWarmthState = "warm" | "uncertain" | "cold";

export interface CacheWarmth {
  state: CacheWarmthState;
  elapsedMs: number;
  remainingMs: number;
  reason?: "low_hit" | "idle";
  lastHitRate?: number;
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
  ttlMs = CACHE_TTL_MS,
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
  } else if (cur && Number.isFinite(cur.atMs) && Number.isFinite(prev.atMs) && cur.atMs - prev.atMs > ttlMs) {
    missReason = "idle_gap";
  }
  return { hitRate, cachedTokens, inputTokens, isMiss: true, missReason };
}

/**
 * Returns probabilistic prompt-cache warmth state for sessions with >= 15k context tokens.
 * Implicit prompt caching has no fixed countdown: <5m is likely warm unless the last turn had
 * a low cache hit (<20%), 5–60m is uncertain, and >=60m is likely cold.
 * With `fixedTtlMs` (Claude) the lifetime is known: warm until it ends, then cold. A low hit in the
 * last turn does not matter there, because that turn has just written the cache again.
 */
export function cacheWarmth(
  lastTurnEndMs: number | undefined,
  contextUsed: number | undefined,
  now = Date.now(),
  lastHitRate?: number,
  fixedTtlMs?: number,
): CacheWarmth | null {
  if (!lastTurnEndMs || !Number.isFinite(lastTurnEndMs)) return null;
  if (!contextUsed || !Number.isFinite(contextUsed) || contextUsed < CACHE_MIN_INPUT_TOKENS) return null;

  const elapsedMs = Math.max(0, now - lastTurnEndMs);
  const coldMs = fixedTtlMs ?? CACHE_COLD_MS;
  const remainingMs = Math.max(0, coldMs - elapsedMs);
  const hasHitRate = lastHitRate !== undefined && Number.isFinite(lastHitRate);

  let state: CacheWarmthState = "warm";
  let reason: CacheWarmth["reason"];
  if (elapsedMs >= coldMs) {
    state = "cold";
    reason = "idle";
  } else if (fixedTtlMs !== undefined) {
    state = "warm";
  } else if (hasHitRate && lastHitRate < CACHE_MISS_HIT_RATE) {
    state = "uncertain";
    reason = "low_hit";
  } else if (elapsedMs >= CACHE_WARM_MS) {
    state = "uncertain";
    reason = "idle";
  }

  const out: CacheWarmth = { state, elapsedMs, remainingMs };
  if (reason) out.reason = reason;
  if (hasHitRate) out.lastHitRate = lastHitRate;
  return out;
}

/**
 * Determines whether the composer should suggest compacting the session based on either
 * the token-based threshold (default 200k) or the 75% context-window threshold.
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

export type CompactHint = "full" | "auto" | "cold" | "expiring" | "long";

/**
 * Which compact hint a chat shows. Reading a warm cache is cheap and compacting is not, so a large
 * context alone is no warning: `long` only pays off when the chat goes on for a while.
 * - Claude (`fixedTtlMs`): compacting reads the cache, so it is worth doing before a one-hour cache ends.
 *   The adapter does that itself after 54 min; the notice only appears when it did not.
 * - Antigravity: compacting never uses the cache, so there is no such notice, and a cold chat is the
 *   cheapest moment to compact. `autoCompactAt` is where Antigravity compacts by itself.
 */
export function compactHint(
  context: { used: number; size: number } | undefined,
  warmth: CacheWarmth | null,
  opts: { hintTokens?: number; fixedTtlMs?: number; autoCompactAt?: number } = {},
): CompactHint | null {
  const hintTokens = opts.hintTokens ?? DEFAULT_COMPACT_HINT_TOKENS;
  const check = shouldSuggestCompact(context, hintTokens);
  if (!context || check.reason === "percent") return check.suggest ? "full" : null;
  if (opts.autoCompactAt && context.used >= opts.autoCompactAt * 0.75) return "auto";
  if (hintTokens <= 0) return null;
  const coldFrom = opts.fixedTtlMs === undefined ? Math.min(CACHE_COLD_COMPACT_TOKENS, hintTokens) : hintTokens;
  if (warmth?.state === "cold" && context.used >= coldFrom) return "cold";
  if (!check.suggest) return null;
  // Five minutes are too short for a useful notice before the end.
  if (warmth && opts.fixedTtlMs !== undefined && opts.fixedTtlMs > 2 * CACHE_EXPIRY_NOTICE_MS && warmth.remainingMs <= CACHE_EXPIRY_NOTICE_MS) return "expiring";
  return "long";
}

/**
 * Returns true if the user prompt invokes the `/compact` slash command.
 */
export function isCompactCommand(text: string): boolean {
  return /^\s*\/compact(?:\s|$)/i.test(text);
}
