# Project 2b Design: Quota & Cache Optimizer ("Sparsamkeits-Gesamtpaket")

**Date:** 2026-12-17
**Status:** Draft (pending user approval)
**Context:** Direct extension of Project 2, turning Levity's Usage Analytics & Active Quota Firewall into a complete, measurable **Antigravity Quota & Cache Optimizer** addressing the community's #1 pain point (fast quota burn & unclear prompt-cache behavior) with zero quality loss.

---

## 1. Intent & Why

Real dogfooding + current Antigravity community feedback highlighted 4 concrete quota/cache problems:
1. **1M-token compact blindness:** `agy` reports a 1,000,000-token context window, so Levity's `>= 75%` compact warning doesn't trigger until **750,000 tokens** — long after weekly quota is gone and context rot has started.
2. **Invisible prompt-cache behavior & 5-min TTL drops:** Users suspect prompt caching isn't working in Antigravity, because neither `agy` nor Levity shows per-turn **Cache Hit %**, diagnoses **why** a turn missed the cache (idle > 5 min, mid-chat model switch, upstream eviction), or warns when the 5-minute cache window is about to expire on a large session.
3. **Redundant active-file re-attaching:** `Composer` defaults `ctxOn.file = true` on every message, re-attaching the unchanged active file even when it was already shared in the same session.
4. **Gemini Handoff missing recent chat context:** Offloading a follow-up question like *"explain #3"* to Gemini Web (0 agy quota) failed because recent Levity chat turns weren't included in the handoff package.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Gemini Handoff + Recent Chat Context** (`src/handoff/pack.ts`, `src/handoff/session.ts`, `src/views/geminiHandoff.ts`, `webview/chat/App.tsx`, `webview/chat/HandoffCards.tsx`):
   - Optional, checkbox-removable `"chat"` part containing the last 2 user+assistant exchanges (clipped to ~4,000 chars, skipping tool/diff noise), scanned & redacted by the existing secret scanner, included in `"normal"` & `"large"` levels.
2. **Live Cache Hit % + 5-Min Cache Warmth Timer + Cache Diagnostics** (`src/shared/cacheHealth.ts`, `src/shared/analytics.ts`, `webview/chat/TurnCards.tsx`, `webview/chat/Composer.tsx`, `webview/analytics/App.tsx`):
   - Per-turn **Cache Hit %** badge directly in `ReceiptCard` (`⚡ 91% cached` vs `❄ 4% cached` with miss-reason tooltip).
   - Live **5-minute Cache Warmth indicator** in Composer (shown when `context.used >= 15_000`): green `Cache warm · 3:42` → amber `< 1:00` → cold compact nudge when `context.used >= 80_000`.
   - **Cache Health & Miss Diagnosis** section in Usage Analytics Dashboard: cached vs uncached input tokens, total cache misses (non-first turns with `>= 15_000` input tokens and `< 20%` cache hit), and breakdown by probable cause (`Idle > 5 min`, `Model switch`, `Upstream / context change`).
3. **Smart 120k-Token Compact Guard** (`levity.compactHintTokens`, default `120000`, `0` = percentage-only):
   - Triggers Composer's compact warning bar when `context.used >= compactHintTokens` OR `ctxPct >= 75%`, showing the exact token count and 1-click **Compact (`/compact`)** / **New session** buttons.
4. **Eco-Context in Composer** (`levity.ecoContext`, default `true`):
   - Include `version: editor.document.version` on `EditorContext` (`src/editor/context.ts`).
   - Track `(path -> document.version)` already sent in the current chat session; when `ecoContext` is enabled and the active file is unchanged since it was last sent, auto-dim its file chip (`already shared`) and skip sending a duplicate `resource_link` (1-click manual override always available; auto-re-enables as soon as the file is edited or another file is focused).

### Non-Goals & Anti-Goals
- No new npm dependencies, zero telemetry, zero ToS-violating tricks.
- Never silently drop user-explicit `@file` mentions or selected code (`ecoContext` only deduplicates the implicit active-file chip).
- Never store prompt text in `events.jsonl` (Cache Diagnostics uses only `sessionId`, `at`, `model`, `tokens.input`, `tokens.cacheRead` already stored in `TurnAnalyticsEvent`!).

---

## 3. Approaches Considered

| Approach | Summary | Trade-offs |
|---|---|---|
| **A — Full Quota & Cache Optimizer *(Chosen)*** | All 4 pillars: Handoff chat context + Live Cache Hit % / 5-min Warmth Timer / Cache Diagnostics + 120k Compact Guard + Eco-Context. | Complete, cohesive "Quota & Cache Optimizer" story with both observability (proving cache behavior) and active savings (120k compact + Eco-Context + Handoff). |
| **B — Handoff + Cache Visibility Only** | Only pillars 1 & 2, skipping 120k Compact Guard and Eco-Context. | Faster, but leaves the two strongest active quota savers unbuilt. |

**Picked:** **Approach A**, executed **Natively** (conserving quota).

---

## 4. Concrete Design Details

### 4.1 New Settings (`package.json` + 4 `package.nls*.json`)
- `levity.compactHintTokens`: `number`, default `120000`, minimum `0` — suggest compacting when session context reaches this token count (`0` = only warn at 75% of window).
- `levity.ecoContext`: `boolean`, default `true` — skip re-attaching the unchanged active file if it was already sent in this session (auto-re-attaches on edit; click chip to force).

### 4.2 Pure Cache Health Module (`src/shared/cacheHealth.ts`, browser-safe)
- `CACHE_TTL_MS = 5 * 60_000`
- `CACHE_MIN_INPUT_TOKENS = 15_000`
- `CACHE_MISS_HIT_RATE = 0.2`
- `export type CacheMissReason = "first_turn" | "idle_gap" | "model_switch" | "upstream";`
- `computeTurnCache(tokens: { input: number; cacheRead: number }, prev?: { atMs: number; model?: string }, cur?: { atMs: number; model?: string })`:
  - `denom = input + cacheRead`; `hitRate = denom > 0 ? cacheRead / denom : 0`
  - `isMiss = denom >= CACHE_MIN_INPUT_TOKENS && hitRate < CACHE_MISS_HIT_RATE && !!prev`
  - `missReason`: if `!prev` → `"first_turn"`, else if `cur.model && prev.model && cur.model !== prev.model` → `"model_switch"`, else if `cur.atMs - prev.atMs > CACHE_TTL_MS` → `"idle_gap"`, else `"upstream"`.
- `cacheWarmth(lastTurnEndMs: number | undefined, contextUsed: number | undefined, now?: number)`:
  - Returns `null` if `!lastTurnEndMs || (contextUsed ?? 0) < CACHE_MIN_INPUT_TOKENS`.
  - Computes `remainingMs = Math.max(0, CACHE_TTL_MS - (now - lastTurnEndMs))`.
  - State: `"warm"` (`> 60_000`), `"cooling"` (`> 0 && <= 60_000`), `"cold"` (`0`).
- `shouldSuggestCompact(context: { used: number; size: number } | undefined, compactHintTokens: number)`:
  - Returns `{ suggest: boolean; reason?: "tokens" | "percent"; pct?: number }`.

### 4.3 Analytics Cache Diagnostics (`src/shared/analytics.ts` + `webview/analytics/App.tsx`)
- Extend `AnalyticsSummary` with `cacheHealth`:
  ```ts
  export interface CacheHealthSummary {
    cachedTokens: number;
    uncachedInputTokens: number;
    evaluatedTurns: number; // non-first turns with >= 15k input+cache
    misses: number;
    missesByReason: { idleGap: number; modelSwitch: number; upstream: number };
  }
  ```
- Computed purely from existing `TurnAnalyticsEvent[]` grouped chronologically by `sessionId` (zero schema migration needed!).
- Rendered as a crisp **Cache Health & Diagnostics** card in Usage Analytics Dashboard showing hit ratio bar, miss count, and cause pills (`Idle > 5 min`, `Model switch`, `Upstream / context`).

### 4.4 Per-Turn Cache Pill (`src/shared/protocol.ts`, `src/sessions/manager.ts`, `webview/chat/TurnCards.tsx`)
- Extend `TurnReceipt` with optional `cache?: { hitRate: number; cachedTokens: number; inputTokens: number; missReason?: CacheMissReason }`.
- `SessionManager.prompt()` tracks `lastTurnMeta` per `sessionId` (`{ atMs, model }`) and attaches `cache` to `TurnReceipt` when `input + cacheRead > 0`.
- `ReceiptCard` displays `⚡ 91% cached` (green, `>= 50%`), `⚡ 32% cached` (neutral), or `❄ 4% cached` (amber/warn on miss, tooltip explaining probable cause).

### 4.5 Gemini Handoff Recent Chat Context
- Extend `PartKind` in `src/handoff/pack.ts` with `"chat"`, add `"chat"` to `CUT_ORDER` right after `"knowledge"`, label `"Recent chat context"`.
- Extend `ChatToHost` `handoffPrepare` with `chatContext?: string`, `PrepareInput` & `CollectRequest` with `chatContext?: string`.
- Helper `extractRecentChatContext(items, maxChars = 4000)` in `src/shared/contextText.ts` (pure, testable!): takes last 2 user+assistant text turns from chat items, omits tool noise, clips cleanly.
- `HandoffCards.tsx`: display `"Recent chat"` kind badge in preview list with normal checkbox toggle and secret redaction.

### 4.6 Eco-Context & Composer Settings Push
- Add `version?: number` to `EditorContext` (`src/shared/protocol.ts`, populated from `editor.document.version` in `src/editor/context.ts`).
- Push `{ type: "ecoSettings"; compactHintTokens: number; ecoContext: boolean }` from host to `ChatPanel` on `"ready"` and config change.
- In `webview/chat/Composer.tsx`:
  - Track `sentFilesRef: Map<string, number>` (updated whenever a prompt actually sends `extras.file = true` for `ctx.path` at `ctx.version`).
  - When `ecoContext` is enabled and `ctx && sentFilesRef.get(ctx.path) === ctx.version`, default the file chip to off (`alreadyShared = true`, tooltip explains `"Already shared unchanged in this chat – click to attach again"`), unless user manually clicks to re-enable for this turn.
  - Display live **Cache Warmth pill** (updated via 15s interval while warm/cooling) and enhanced **120k Compact Guard** bar.

---

## 5. Verification Plan

1. Unit tests:
   - `test/cacheHealth.test.ts`: `computeTurnCache` (all 4 miss reasons + threshold gating), `cacheWarmth` (`warm`/`cooling`/`cold`/hidden), `shouldSuggestCompact` (`120k` token trigger vs `75%` trigger vs `0` disabled), `extractRecentChatContext`.
   - `test/analytics.test.ts`: add test verifying `summary.cacheHealth` detects `idleGap`, `modelSwitch`, and `upstream` misses accurately across multi-session timelines.
   - `test/handoff.test.ts`: add test verifying `"chat"` part is included in `normal`/`large`, omitted in `question`, scanned for secrets, and trimmed per `CUT_ORDER`.
2. Full quality gate: `npm run typecheck && npm run lint && npm test && npm run build` (including 4-language `test/lang.test.ts`).
