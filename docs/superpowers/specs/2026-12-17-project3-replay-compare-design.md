# Project 3 Design: Time-Travel Run Autopsy, A/B Session Compare & Honest Cache Warmth

**Date:** 2026-12-17
**Status:** Draft (pending user approval)
**Context:** Third major milestone in Levity's roadmap. Upgrades Levity's existing Swarm Replay from a passive playback movie into an actionable **Run Autopsy & A/B Session Benchmark** tool that works retroactively on all existing `agy` brain sessions, plus replaces the misleading 5:00-second cache countdown in the Composer with an honest probabilistic warmth indicator.

---

## 1. Intent & Why

Levity already records full multi-agent transcripts via `agy`'s `brain/` folder and local turn/quota analytics via `AnalyticsStore`, and has a basic Gantt replay viewer (`webview/replay/App.tsx`). However, power users currently hit three concrete gaps:

1. **Passive replay, no debugging leverage:** The current replay shows only clipped 160-char step labels and a single total token count per agent. Users cannot see *when* token usage spiked, *when* the prompt cache dropped cold, *which files* were touched up to time $t$, *where* tool errors/retries occurred, or how to cleanly restart from an earlier point in the session without carrying dead-end context.
2. **No way to benchmark models, prompts, or teams:** When deciding whether *Pro vs. Flash*, *Team A vs. Team B*, or a compacted workflow actually saves quota without losing quality, users have to eyeball separate sessions manually. There is no side-by-side A/B Run Compare with delta badges and shareable Markdown benchmark output.
3. **False precision on prompt-cache warmth:** Antigravity/Gemini uses implicit best-effort prompt caching with no guaranteed 5-minute TTL (real-world measurements show warm hits mostly under ~2 min, uncertain between 2–5 min, occasional upstream drops even after seconds, and reliably cold past ~5 min). Showing an exact ticking countdown (`⚡ Cache 03:42`) implies a server guarantee that does not exist.

Together, **Run Autopsy + A/B Compare** forms a high-value workflow (and a natural Pro-tier differentiator for future Open-Core monetization) while keeping the core experience fast, local-only, and zero-bloat.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Honest Cache-Warmth Indicator (Quick Fix in `src/shared/cacheHealth.ts` & `webview/chat/Composer.tsx`):**
   - Replace the exact ticking second countdown (`03:42`) with a 3-state probabilistic pill grounded in current Gemini 4 (Neon/Hydrogen) & Antigravity implicit caching behavior (~5-min soft/default TTL, intermittent LRU drops, ~10–15 min hard eviction ceiling):
     - `⚡ Cache ~warm` (idle `< 5 min` AND last turn did not suffer a cache miss — matches Google's ~5-min default implicit TTL)
     - `◐ Cache uncertain` (idle `5–10 min` OR last turn's cache hit rate was `< 20%` on a significant context — reflects the 5–10 min transition zone and flags upstream/model-switch drops immediately)
     - `❄ Cache likely cold` (idle `>= 10 min` — near/past the hard eviction ceiling)
   - Informative tooltip explicitly stating that implicit caching has no fixed TTL (and that switching models or thinking level resets the prefix), showing approximate idle time, last turn's actual measured cache hit %, and suggesting `/compact` before long pauses on large contexts (`>= 80k` tokens).
   - Reduce Composer polling interval from 1s to 15s (saves CPU/re-renders while staying responsive).
2. **Richer Replay Data Pipeline (`src/agents/brain.ts`, `src/agents/replay.ts`, `src/shared/protocol.ts`):**
   - Preserve per-step token breakdown (`tokens?: { input: number; output: number; cache: number }`) on the first pushed `AgentStep` of each `PLANNER_RESPONSE` transcript line (avoiding double-counting when one planner line triggers multiple tool calls).
   - Carry agent-level `inputTokens`, `outputTokens`, `cacheTokens` on `ReplayAgent` (backward-compatible optional fields alongside `tokens`).
   - Extract scrubbed file references (`file?: string`, `fileOp?: "read" | "write" | "exec"`) from tool calls (`edit_file`, `write_file`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`, `read_file`, `view_file`, `run_command`, etc.) and detect error/failure tool results (`isError?: boolean`, e.g., non-zero exit codes, `Error:`, `EPERM`, `ENOENT`, `failed` tool responses).
   - Attach optional local `analytics` metadata (`quotaPct?: number`, `reserveUsd?: number`, `turns?: number`, `models?: string[]`) joined by `sessionId` from `AnalyticsStore` (gracefully omitted if not recorded or in demo/standalone replays).
3. **Time-Travel Run Autopsy (`src/shared/replayInsights.ts` + `webview/replay/App.tsx`):**
   - **Synchronized Token & Cache Curve** rendered cleanly above the Gantt timeline: cumulative uncached vs. cached tokens (or per-step burn bars) aligned 1:1 with the timeline cursor, plus clickable anomaly markers (**Cache Drops**, **Token Spikes**, **Tool Errors**).
   - **Quick-Jump Triage Bar:** 1-click buttons to jump the scrubber directly to `Next error`, `Next cache drop`, and `Biggest token spike` — answering *"where did this run go wrong?"* in seconds.
   - **Time-Travel File Trace ("Touched up to T"):** Shows all files edited/written/read up to cursor time $t$ (dimming files only touched *after* $t$), with click-to-open in VS Code (disabled cleanly in standalone HTML export).
   - **Time-Travel Fork ("Fork from here"):** At any scrubbed timestamp/step $t$, 1 click builds a compact, scrubbed handoff prompt (original goal + milestones & files touched up to $t$ + optional error note + instruction to continue cleanly from that state) and opens a fresh Chat tab with the draft prefilled in the Composer (never auto-sends; copies to clipboard in standalone HTML export).
4. **A/B Session Compare (`src/shared/runCompare.ts` + `webview/replay/App.tsx` + `src/views/replayPanel.ts` + `webview/sidebar/App.tsx`):**
   - Mode toggle in Replay header: `Replay` | `Compare` (plus a `"Compare with…"` action in the sidebar session context menu and a session dropdown inside the Compare view listing available local `brain/` sessions).
   - **Side-by-Side KPI Matrix with Delta Badges:** Compares Run A vs. Run B on Total Tokens, Uncached Input, Output, Cache Hit Rate %, Duration, Subagent Count, Tool Calls, Detected Errors, Edited Files, Weekly Quota % (when available), and Reserve USD (when available). Clear green/amber delta pills (`-42%`, `+28 pp`).
   - **Normalized Burn Curve Overlay:** Dual SVG sparkline plotting cumulative token burn of A vs. B over normalized progress (0–100%) or elapsed time, visually highlighting where one run diverged.
   - **Touched-File Diff Matrix:** Groups edited/written files into *Shared*, *Only in A*, and *Only in B* (with click-to-open in VS Code).
   - **1-Click Markdown Benchmark Copy:** Generates a clean, copy-ready Markdown table comparing A vs. B (scrubbed of workspace/home paths and secrets) for PR descriptions, docs, or community benchmarks.
   - **Standalone HTML Export:** Continues to work offline with strict SHA-256 CSP, zero network calls, and supports exporting both single replays and active A/B comparisons.

### Non-Goals & Anti-Goals
- **No workspace filesystem rollback / hidden Git checkpointing:** `agy` does not support mid-session server rewind, and automated hidden Git commits/snapshots risk clobbering uncommitted user work and do not work retroactively. (Git + existing Chat file-undo already cover code rollback.)
- **No parallel dual-worktree A/B launcher:** Automatically running the same prompt twice would double quota burn—directly contradicting the #1 user pain point.
- **No new npm dependencies**, zero telemetry, zero prompt/secret leakage in exports or analytics.
- **No bloated secondary views:** Compare lives cleanly as a second mode inside the existing `ReplayPanel` rather than spawning yet another panel/webview bundle.

---

## 3. Approaches Considered

| Approach | Summary | Trade-offs |
|---|---|---|
| **A — Run Autopsy + A/B Session Compare *(Chosen)*** | Upgrade Replay with per-step token/cache curve, anomaly jump buttons, file trace at cursor $t$, "Fork from here" draft builder, and built-in side-by-side A/B Session Compare (enriched with `AnalyticsStore` quota/USD), plus honest Cache Warmth fix. | No filesystem rollback to earlier turns. In exchange: 100% retroactive on all existing sessions, zero risk to working trees, zero extra quota cost, high Pro-tier value & shareable benchmarks. |
| **B — Live Checkpoints & Workspace Rollback** | Snapshot workspace files before every turn so users can roll back code to turn $k$. | Does not work retroactively, overlaps with Git / VS Code Local History / Chat undo, adds filesystem risk, and delivers no A/B compare. |
| **C — Parallel A/B Dual-Worktree Launcher** | Run one prompt simultaneously on two models/teams in isolated Git worktrees. | Immediately doubles quota consumption and adds fragile Git worktree lifecycle overhead. |

**Picked:** **Approach A + Honest Cache-Warmth Fix**, implemented natively (lean token footprint, TDD, 4-language parity).

---

## 4. Concrete Architecture & Data Contracts

### 4.1 Honest Cache Warmth (`src/shared/cacheHealth.ts`, `webview/chat/App.tsx`, `webview/chat/Composer.tsx`)
- Constants:
  - `CACHE_WARM_MS = 5 * 60_000` (5 min — matches Google's ~5-min default implicit TTL)
  - `CACHE_COLD_MS = 10 * 60_000` (10 min — past the soft cliff and approaching the ~10–15 min eviction ceiling)
  - `CACHE_TTL_MS = 5 * 60_000` (kept for Analytics `idle_gap` miss diagnosis so historical miss attribution stays consistent with the ~5-min soft cliff)
- `CacheWarmth`:
  ```ts
  export type CacheWarmthState = "warm" | "uncertain" | "cold";
  export interface CacheWarmth {
    state: CacheWarmthState;
    elapsedMs: number;
    /** Remaining ms until CACHE_COLD_MS (0 once cold). */
    remainingMs: number;
    reason?: "low_hit" | "idle";
    lastHitRate?: number;
  }
  ```
- `cacheWarmth(lastTurnEndMs, contextUsed, now = Date.now(), lastHitRate?: number)`:
  - Returns `null` when `!lastTurnEndMs` or `(contextUsed ?? 0) < CACHE_MIN_INPUT_TOKENS`.
  - `elapsedMs = Math.max(0, now - lastTurnEndMs)`.
  - `remainingMs = Math.max(0, CACHE_COLD_MS - elapsedMs)`.
  - If `elapsedMs >= CACHE_COLD_MS`: `state = "cold", reason = "idle"`.
  - Else if `lastHitRate !== undefined && Number.isFinite(lastHitRate) && lastHitRate < CACHE_MISS_HIT_RATE`: `state = "uncertain", reason = "low_hit"`.
  - Else if `elapsedMs >= CACHE_WARM_MS`: `state = "uncertain", reason = "idle"`.
  - Else: `state = "warm"`.
- `webview/chat/App.tsx` derives `lastTurnCacheHitRate` from the most recent `receipt` item's `receipt.cache?.hitRate` and passes it to `Composer`.
- `Composer.tsx`:
  - Ticks every `15_000 ms` (not `1_000 ms`).
  - Displays `⚡ Cache ~warm` / `◐ Cache uncertain` / `❄ Cache cold` (localized across `en`, `de`, `es`, `zh-cn`).
  - Tooltip explains transparently: implicit cache has no fixed TTL + elapsed minutes + last turn's measured hit % (if available) + `/compact` suggestion before long pauses.
  - `coldLarge` (`state === "cold" && context.used >= 80_000`) continues triggering the compact bar suggestion.

### 4.2 Protocol & Brain/Replay Enrichment (`src/shared/protocol.ts`, `src/agents/brain.ts`, `src/agents/replay.ts`)
- `AgentStep` gains optional:
  ```ts
  tokens?: { input: number; output: number; cache: number };
  isError?: boolean;
  ```
  - In `applyTranscriptLine`: on `PLANNER_RESPONSE`, attach `tokens` (if any of `input_tokens`, `output_tokens`, `cache_read_tokens` is > 0) **only to the first step emitted by that line** so step sums match agent totals without double-counting.
  - On tool result lines (`kind === "result"`), set `isError = isErrorResultText(text)` via a narrow, high-precision heuristic (`Command exited with code [1-9]`, leading `Error:` / `TypeError:` / `SyntaxError:` / `ENOENT:` / `EPERM:`, `Edit failed`, `Tool call failed`, `exit code: [1-9]`).
- `ReplayStep` gains optional:
  ```ts
  tokens?: { input: number; output: number; cache: number };
  file?: string; // scrubbed workspace-relative or short path
  fileOp?: "read" | "write" | "exec";
  isError?: boolean;
  ```
- `ReplayAgent` gains optional:
  ```ts
  inputTokens?: number;
  outputTokens?: number;
  cacheTokens?: number;
  ```
- `ReplayAnalyticsMeta` (optional on `ReplayData`):
  ```ts
  export interface ReplayAnalyticsMeta {
    turns: number;
    weeklyQuotaPct: number;
    reserveUsd: number;
    models: string[];
  }
  ```
- `ReplaySessionChoice` (for the Compare dropdown, sent by host):
  ```ts
  export interface ReplaySessionChoice {
    sessionId: string;
    title: string;
    updatedAt?: string;
    model?: string;
    tokens?: number;
  }
  ```
- Extended Replay messages:
  - `HostToReplay`:
    - `{ type: "replay"; data: ReplayData; canExport: boolean; sessions?: ReplaySessionChoice[]; compare?: ReplayData; initialMode?: "replay" | "compare" }`
    - `{ type: "compareData"; data: ReplayData | null; error?: string }`
  - `ReplayToHost`:
    - existing `"ready" | "export" | "openLink" | "copy"`
    - `{ type: "selectCompare"; sessionId: string }` — host builds `ReplayData` (with analytics meta) for session B and posts `compareData`
    - `{ type: "openFile"; path: string }` — host resolves path safely inside active workspace (`isInsideWorkspace` guard!) and opens the file in VS Code
    - `{ type: "forkFromReplay"; prompt: string; title: string }` — host opens a new clean Chat tab and prefills `prompt` via `insertText` (never auto-sends)
    - `{ type: "export"; compare?: ReplayData }` — allows exporting the active comparison if in Compare mode

### 4.3 Pure Browser-Safe Modules (`src/shared/replayInsights.ts` & `src/shared/runCompare.ts`)
1. **`src/shared/replayInsights.ts`** (100% browser-safe, zero Node/vscode imports):
   - `buildReplayTimelineSeries(data: ReplayData)`:
     - Produces chronological `TimelinePoint[]` (timestamp `atMs`, `agentId`, `stepIndex`, cumulative `totalTokens`, `uncachedInput`, `cachedTokens`, `outputTokens`, step `hitRate`).
     - Detects `ReplayAnomaly[]`:
       - `"error"`: steps with `isError === true`
       - `"cache_drop"`: step with `input + cache >= 15_000` and `hitRate < 0.2` (skipping the agent's very first metered step)
       - `"spike"`: top token-burning step(s) exceeding `2.5×` median metered step size (and `>= 10_000` tokens)
   - `filesAtCursor(data: ReplayData, nowMs: number)`:
     - Aggregates unique files touched (`fileOp: "write"` prioritized over `"read"`), split into `touchedBeforeCursor` (sorted by last touch desc) and `touchedAfterCursor` count.
   - `buildForkPrompt(data: ReplayData, cursorMs: number)`:
     - Generates a concise, structured Markdown handoff prompt (capped at ~3,000 chars) containing: original task title, elapsed timestamp offset, active agents & key completed actions up to `cursorMs`, files edited up to `cursorMs`, last error (if any near `cursorMs`), and a clear continuation cue (`Continue from this point...`).
2. **`src/shared/runCompare.ts`** (100% browser-safe, zero Node/vscode imports):
   - `summarizeReplayRun(data: ReplayData)`: extracts `RunMetrics` (`totalTokens`, `inputTokens`, `outputTokens`, `cacheTokens`, `cacheHitRate`, `durationMs`, `subagentCount`, `stepCount`, `toolCalls`, `errorCount`, `editedFiles: string[]`, `readFiles: string[]`, `models: string[]`, `weeklyQuotaPct?`, `reserveUsd?`).
   - `compareRuns(a: ReplayData, b: ReplayData)`: computes `RunComparison`:
     - Side-by-side metrics for A & B
     - Relative/percentage deltas (`delta`, `deltaPct`, `better: "a" | "b" | "tie" | "neutral"` — lower is better for tokens/duration/errors/quota/USD; higher is better for cache hit rate)
     - `fileDiff`: `{ shared: string[]; onlyA: string[]; onlyB: string[] }`
     - `burnCurves`: normalized 20-bucket cumulative token progression (`0%..100%` of each run's duration) for A and B
   - `formatComparisonMarkdown(cmp: RunComparison)`: clean, shareable Markdown benchmark table + file diff summary.

### 4.4 Host Integration (`src/views/replayPanel.ts`, `src/sessions/manager.ts`, `webview/sidebar/App.tsx`)
- `ReplayPanel`:
  - Accepts callbacks for `loadSession(sessionId): ReplayData | undefined`, `openFile(relPath)`, `forkWithPrompt(prompt, title)`, and initial `sessions: ReplaySessionChoice[]` + optional `compare: ReplayData`.
  - Workspace path containment check (`path.resolve(workspace, relPath)` must stay inside `workspace`) before opening any file from `openFile` message!
- `SessionManager`:
  - Computes `ReplayAnalyticsMeta` per `sessionId` by scanning `AnalyticsStore` events once when opening Replay / loading Compare session B.
  - Lists recent brain-backed sessions (combining known session titles + brain directory entries, sorted newest-first, capped to 50) for the Compare dropdown.
  - Handles `"compareSessions"` / `"compareSession"` from sidebar menu: opens Replay directly in `Compare` mode (using the active/selected session as A and letting the user pick B, or preselecting the second most recent session if available).
  - Handles `forkWithPrompt`: opens a new clean chat panel and calls `panel.insertText(prompt)` once ready.
- `demoReplay.ts`:
  - Enrich demo steps with sample `tokens`, `file`/`fileOp`, and 1 realistic error-then-fix sequence so even first-time users without `agy` experience the full Run Autopsy curve and jump markers!

### 4.5 Security, Privacy & Export Constraints
- All paths in `ReplayStep.file` and `buildForkPrompt` pass through `scrubber(workspace, home)` — no absolute user paths or secrets leak into standalone HTML exports or Markdown benchmark copies.
- `openFile` validates that the requested path is relative, has no `..` escape, and resolves inside `workspaceCwd` and exists as a file.
- Standalone HTML export (`replayHtml`) embeds optional `compare` data in `window.__LEVITY_REPLAY_COMPARE__` (escaped identically for `<`, `\u2028`, `\u2029`) under the exact same SHA-256 CSP (`connect-src 'none'`).
- Full 4-language parity (`en`, `de`, `es`, `zh-cn`) across `l10n/bundle.l10n.*.json` and `l10n/webview/*.json`, verified by `test/lang.test.ts`.

---

## 5. Builder Self-Review Notes & Judgment Calls

Decisions made as builder (for user visibility — easy to adjust before planning):
1. **Cache Warmth thresholds (updated per user & live Neon/Gemini 4 research):** `warm < 5 min` (matches Google's ~5-min default implicit TTL), `uncertain 5–10 min` (or immediately when the last turn had `< 20%` cache hit due to upstream drop/model switch), `cold >= 10 min` (approaching/past the ~10–15 min hard eviction ceiling). Analytics `idle_gap` miss diagnosis keeps `CACHE_TTL_MS = 5 min`.
2. **Single panel (`ReplayPanel`) with `Replay | Compare` switch** instead of a separate webview bundle — zero bundle bloat, shared CSS/theme, instant switching from inspecting Run A to comparing A vs. B.
3. **"Fork from here" opens a new clean chat with prefilled draft** (never auto-sends), because `agy`'s `session/fork` cannot rewind to an earlier step and auto-sending would burn quota without review.
4. **Error detection heuristic on tool results** is deliberately conservative (explicit non-zero exit codes / clear error prefixes) to avoid false-positive red markers on normal log output that merely mentions the word "error".

---

## 6. Verification Plan
- Unit tests (TDD):
  - Updated `test/cacheHealth.test.ts` for probabilistic `"warm" | "uncertain" | "cold"` + `lastHitRate` override.
  - New `test/replayInsights.test.ts` covering per-step token series, cache-drop/spike/error detection, file trace at cursor $t$, and fork prompt generation/scrubbing.
  - New `test/runCompare.test.ts` covering Run A vs. B metric aggregation, delta/winner classification, file diff sets, normalized burn curves, and Markdown benchmark formatting.
  - Updated `test/replay.test.ts` (or `test/reliability.test.ts`) verifying per-step token non-double-counting in `applyTranscriptLine`, file/error extraction, and standalone HTML CSP export with comparison data.
- Full repo gate: `npm run typecheck && npm run lint && npm test && npm run build`.
