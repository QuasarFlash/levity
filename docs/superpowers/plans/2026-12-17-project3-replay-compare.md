# Project 3: Time-Travel Run Autopsy, A/B Session Compare & Honest Cache Warmth Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the misleading 5:00-second cache countdown with an honest 3-state probabilistic warmth indicator (`< 5m` warm, `5–10m` or `< 20%` hit uncertain, `>= 10m` cold) and upgrade Levity's Swarm Replay into a retroactive Time-Travel Run Autopsy & Side-by-Side A/B Session Compare tool with offline HTML export.

**Architecture:** All analytical computations live in browser-pure `src/shared/*` modules (`cacheHealth.ts`, `replayInsights.ts`, `runCompare.ts`) with zero Node/VS Code imports so both extension host tests and Vite webview bundles share one source of truth. The host layer enriches `AgentStep`/`ReplayData` with per-step tokens, scrubbed file ops, conservative error flags, and local `AnalyticsStore` quota/USD metadata, while `ReplayPanel` hosts both `Replay` and `Compare` modes in one unified webview bundle with strict path containment and SHA-256 CSP offline export.

**Tech Stack:** TypeScript, React 18, Vite + esbuild (`npm run build`), Node native test runner (`node --test` via `npm test`), VS Code Webview API.

**Spec:** `docs/superpowers/specs/2026-12-17-project3-replay-compare-design.md`

## Global Constraints

- Zero new npm dependencies (`package.json` dependencies/devDependencies unchanged).
- Zero telemetry, 100% local storage, no raw prompts stored in analytics, strict Google-ToS compliance.
- `src/shared/*` and `webview/*` MUST stay browser-pure (zero `node:*` or `vscode` imports).
- All paths and strings exposed in `ReplayData` (including `ReplayStep.file`, `ReplayData.title`, and `buildForkPrompt`) MUST be scrubbed via `scrubber(workspace, home)` so no workspace/home absolute paths or secrets leak into standalone HTML exports or Markdown copies.
- `openFile` from Replay webview MUST reject absolute paths, `..` traversal, and any resolved target outside `workspaceCwd` (including sibling-prefix traps like `c:\repo-evil` vs `c:\repo`).
- Standalone HTML export (`replayHtml`) MUST preserve strict SHA-256 CSP (`default-src 'none'; connect-src 'none'; ...`) and escape `<`, `\u2028`, `\u2029`, and `</script` in both `data` and optional `compare` payloads.
- Full 4-language localization parity (`en`, `de`, `es`, `zh-cn`) across `l10n/bundle.l10n.{de,es,zh-cn}.json` and `l10n/webview/{de,es,zh-cn}.json` (enforced by `test/lang.test.ts`).
- Every task ends with green `npm run typecheck && npm run lint && npm test` (and final task also runs `npm run build`).

## Review Focus

1. **Multi-tool `PLANNER_RESPONSE` token double-counting:** A single `PLANNER_RESPONSE` transcript line with 3 tool calls and `input_tokens: 40_000` MUST attach `tokens` to only the first emitted `AgentStep`, so summing step tokens never inflates agent totals by 3×. (Pinned in Task 2 test.)
2. **Timestamp-less, zero-duration, or empty `ReplayData` sessions:** Sessions with 0 steps, missing `start`/`end`, or identical timestamps (`dur === 0`) MUST never produce `NaN` / `Infinity` SVG coordinates, division-by-zero percentages, or broken 20-bucket burn curves. (Pinned in Task 3 tests.)
3. **Path traversal & sibling-prefix escape on `openFile`:** Payloads such as `../secret.txt`, `C:\Windows\win.ini`, `\\server\share\a`, or a sibling directory sharing the workspace prefix (`workspace + "-other/file.ts"`) MUST be rejected by `resolveWorkspaceFile`. (Pinned in Task 4 test.)
4. **Standalone HTML export XSS/CSP break via `compare` payload:** A compared session whose title or message contains `</script><img src=x>`, `\u2028`, or `\u2029` MUST be safely escaped and covered by the SHA-256 `script-src` hash with `connect-src 'none'`. (Pinned in Task 2 test.)
5. **Composer cache warmth on low-hit first/subsequent turns:** If `lastHitRate` is `undefined` (no receipt yet), idle `< 5 min` stays `"warm"`; if `lastHitRate` is `0.05` (`< 20%`), idle `30s` MUST immediately report `"uncertain"` (`reason: "low_hit"`), and after `>= 10 min` MUST report `"cold"` (`reason: "idle"`) regardless of `lastHitRate`. (Pinned in Task 1 test.)

---

## File Structure

- `src/shared/cacheHealth.ts` — Honest 3-state `cacheWarmth()` (`CACHE_WARM_MS = 5 min`, `CACHE_COLD_MS = 10 min`, `lastHitRate` awareness).
- `webview/chat/App.tsx`, `webview/chat/Composer.tsx`, `webview/chat/chat.css` — Wire `lastTurnCacheHitRate`, 15s poll, probabilistic pill (`~warm` / `uncertain` / `cold`) + transparent tooltip.
- `src/shared/protocol.ts` — Optional per-step tokens/file/fileOp/isError, agent token breakdown, `ReplayAnalyticsMeta`, `ReplaySessionChoice`, extended Replay & Sidebar messages.
- `src/agents/brain.ts` — Attach per-step tokens without double-counting; conservative `isErrorResultText()` detection.
- `src/agents/replay.ts` — Map step tokens/file/fileOp/isError, agent token breakdown, optional analytics metadata, and `replayHtml(..., compare?)` standalone export.
- `src/agents/demoReplay.ts` — Enrich demo replay with realistic step tokens, files, and an error→fix step so first-time users see full Run Autopsy.
- `src/shared/replayInsights.ts` *(new)* — Pure time-travel token/cache curve, anomaly detection (`error`, `cache_drop`, `spike`), cursor file trace, and scrubbed `buildForkPrompt()`.
- `src/shared/runCompare.ts` *(new)* — Pure `summarizeReplayRun()`, `compareRuns()`, normalized 20-bucket burn curves, file diff matrix, and `formatComparisonMarkdown()`.
- `src/views/replayPanel.ts` — Support Compare selection, safe `resolveWorkspaceFile()` + `openFile`, `forkFromReplay`, and optional Compare export.
- `src/sessions/manager.ts`, `src/views/sidebar.ts`, `webview/sidebar/App.tsx` — Attach `ReplayAnalyticsMeta` from `AnalyticsStore`, list brain-backed `ReplaySessionChoice[]`, handle `compareSession` & `forkFromReplay`.
- `webview/replay/App.tsx`, `webview/replay/replay.css` — Unified `Replay | Compare` UI: Token/Cache SVG curve, anomaly jump bar, file trace at cursor $t$, "Fork from here", side-by-side KPI matrix, dual burn curve overlay, file diff matrix, Markdown copy.
- `l10n/bundle.l10n.{de,es,zh-cn}.json`, `l10n/webview/{de,es,zh-cn}.json` — Full 4-language parity.

---

### Task 1: Honest Probabilistic Cache Warmth in Shared Logic & Chat Composer

**Files:**
- Modify: `src/shared/cacheHealth.ts:1-75`
- Modify: `webview/chat/App.tsx` (pass `lastTurnCacheHitRate` to `Composer`)
- Modify: `webview/chat/Composer.tsx:1-35,128-150,355-375,528-546`
- Modify: `webview/chat/chat.css` (style `.cb-cache.uncertain` alongside `.warm` and `.cold`)
- Modify: `l10n/webview/de.json`, `l10n/webview/es.json`, `l10n/webview/zh-cn.json`
- Test: `test/cacheHealth.test.ts`

**Interfaces:**
- Consumes: `TurnReceipt.cache.hitRate` from `src/shared/protocol.ts`.
- Produces in `src/shared/cacheHealth.ts`:
  - `export const CACHE_WARM_MS = 5 * 60_000;`
  - `export const CACHE_COLD_MS = 10 * 60_000;`
  - `export const CACHE_TTL_MS = 5 * 60_000;` (unchanged, still used by `computeTurnCache`)
  - `export type CacheWarmthState = "warm" | "uncertain" | "cold";`
  - `export interface CacheWarmth { state: CacheWarmthState; elapsedMs: number; remainingMs: number; reason?: "low_hit" | "idle"; lastHitRate?: number; }`
  - `export function cacheWarmth(lastTurnEndMs: number | undefined, contextUsed: number | undefined, now?: number, lastHitRate?: number): CacheWarmth | null`

- [ ] **Step 1: Update `test/cacheHealth.test.ts` with failing tests for 3-state probabilistic warmth**

Update the `"cacheWarmth: ..."` test in `test/cacheHealth.test.ts` to assert:
```ts
test("cacheWarmth: probabilistic warm (<5m), uncertain (5-10m or low last hit), cold (>=10m), hidden <15k", () => {
  const t0 = 1_000_000;
  assert.equal(cacheWarmth(undefined, 50_000, t0), null);
  assert.equal(cacheWarmth(t0, 10_000, t0 + 10_000), null);

  // < 5 min with healthy or unknown last hit -> warm
  const w1 = cacheWarmth(t0, 50_000, t0 + 4 * 60_000 + 30_000, 0.88);
  assert.deepEqual(w1, { state: "warm", elapsedMs: 270_000, remainingMs: 330_000, lastHitRate: 0.88 });
  const w2 = cacheWarmth(t0, 50_000, t0 + 30_000, undefined);
  assert.deepEqual(w2, { state: "warm", elapsedMs: 30_000, remainingMs: 570_000 });

  // < 5 min but last turn missed cache (< 20%) -> uncertain (low_hit)
  const lowHit = cacheWarmth(t0, 50_000, t0 + 30_000, 0.05);
  assert.deepEqual(lowHit, { state: "uncertain", elapsedMs: 30_000, remainingMs: 570_000, reason: "low_hit", lastHitRate: 0.05 });

  // 5-10 min -> uncertain (idle)
  const idleUnc = cacheWarmth(t0, 50_000, t0 + 5 * 60_000, 0.9);
  assert.deepEqual(idleUnc, { state: "uncertain", elapsedMs: 300_000, remainingMs: 300_000, reason: "idle", lastHitRate: 0.9 });

  // >= 10 min -> cold (idle), regardless of lastHitRate
  const cold = cacheWarmth(t0, 50_000, t0 + 10 * 60_000 + 5_000, 0.95);
  assert.deepEqual(cold, { state: "cold", elapsedMs: 605_000, remainingMs: 0, reason: "idle", lastHitRate: 0.95 });
});
```

- [ ] **Step 2: Run `test/cacheHealth.test.ts` to confirm failure**

Run: `npx tsx --test test/cacheHealth.test.ts`
Expected: FAIL on `cacheWarmth` returning `"cooling"` / missing `elapsedMs` / ignoring `lastHitRate`.

- [ ] **Step 3: Implement updated `cacheWarmth` in `src/shared/cacheHealth.ts`**

Export `CACHE_WARM_MS = 5 * 60_000`, `CACHE_COLD_MS = 10 * 60_000`, `CacheWarmthState`, updated `CacheWarmth`, and `cacheWarmth(lastTurnEndMs, contextUsed, now = Date.now(), lastHitRate?)`. Keep `CACHE_TTL_MS = 5 * 60_000` and `computeTurnCache` untouched. Omit `lastHitRate` property when `lastHitRate === undefined || !Number.isFinite(lastHitRate)` so `deepEqual` stays clean.

- [ ] **Step 4: Wire `lastTurnCacheHitRate` and honest Composer badge**

- In `webview/chat/App.tsx`: derive `lastTurnCacheHitRate` from the latest `"receipt"` entry in `state.items` (`item.receipt.cache?.hitRate`) and pass `lastTurnCacheHitRate={lastTurnCacheHitRate}` to `<Composer />`.
- In `webview/chat/Composer.tsx`:
  - Add `lastTurnCacheHitRate?: number` prop and pass it to `cacheWarmth(p.lastTurnEndAt, p.context?.used, nowTick, p.lastTurnCacheHitRate)`.
  - Change warmth interval timer from `1000` ms to `15_000` ms (stop ticking once `state === "cold"`).
  - Remove exact second countdown (`fmtCountdown`) from the badge label; render:
    - `warm`: `⚡ ${t("Cache ~warm")}`
    - `uncertain`: `◐ ${t("Cache uncertain")}`
    - `cold`: `❄ ${t("Cache cold")}`
  - Build a transparent tooltip using idle minutes (`Math.max(1, Math.round(warmth.elapsedMs / 60_000))` or `< 1 min`), optional last turn hit % (`Math.round(warmth.lastHitRate * 100)`), and note that implicit prompt caching has no fixed TTL and switching model/thinking resets the cache (plus `/compact` hint on long chats).
- In `webview/chat/chat.css`: style `.cb-cache.uncertain` using the existing amber/warning accent (replacing `.cb-cache.cooling`).
- Add all new `t(...)` strings to `l10n/webview/de.json`, `l10n/webview/es.json`, and `l10n/webview/zh-cn.json`.

- [ ] **Step 5: Run full verification and commit**

Run: `npm run typecheck && npm run lint && npm test`
Expected: 0 type errors, `Lint OK`, all tests pass including `test/cacheHealth.test.ts` and `test/lang.test.ts`.
Commit: `feat(cache): replace fake 5m countdown with honest probabilistic cache warmth`

---

### Task 2: Richer Brain Transcript Parsing, Replay Data Schema & Safe Compare HTML Export

**Files:**
- Modify: `src/shared/protocol.ts:68-76,148-163`
- Modify: `src/agents/brain.ts:69-103`
- Modify: `src/agents/replay.ts:1-145`
- Modify: `src/agents/demoReplay.ts:1-93`
- Test: `test/acp-watcher.test.ts`, `test/security.test.ts`

**Interfaces:**
- Produces in `src/shared/protocol.ts`:
  - `AgentStep`: adds optional `tokens?: { input: number; output: number; cache: number }; isError?: boolean;`
  - `ReplayStep`: `{ at: string; kind: AgentStep["kind"]; tool?: string; label: string; tokens?: { input: number; output: number; cache: number }; file?: string; fileOp?: "read" | "write" | "exec"; isError?: boolean }`
  - `ReplayAgent`: adds optional `inputTokens?: number; outputTokens?: number; cacheTokens?: number;`
  - `ReplayAnalyticsMeta`: `{ turns: number; weeklyQuotaPct: number; reserveUsd: number; models: string[] }`
  - `ReplaySessionChoice`: `{ sessionId: string; title: string; updatedAt?: string; model?: string; tokens?: number }`
  - `ReplayData`: adds optional `analytics?: ReplayAnalyticsMeta;`
  - `HostToReplay`:
    - `{ type: "replay"; data: ReplayData; canExport: boolean; sessions?: ReplaySessionChoice[]; compare?: ReplayData; initialMode?: "replay" | "compare" }`
    - `| { type: "compareData"; data: ReplayData | null; error?: string }`
    - `| ThemeMessage`
  - `ReplayToHost`:
    - `{ type: "ready" } | { type: "export"; compare?: ReplayData } | { type: "openLink"; href: string } | { type: "copy"; text: string } | { type: "selectCompare"; sessionId: string } | { type: "openFile"; path: string } | { type: "forkFromReplay"; prompt: string; title: string }`
- Produces in `src/agents/brain.ts`:
  - `export function isErrorResultText(text: string): boolean`
- Produces in `src/agents/replay.ts`:
  - `buildReplay(root, sessionId, opts: { title: string; workspace?: string; home?: string; locale: string; version: string; analytics?: ReplayAnalyticsMeta }): ReplayData`
  - `replayHtml(data: ReplayData, js: string, css: string, themeVars: string, i18n?: string, compare?: ReplayData): string`

- [ ] **Step 1: Write failing tests in `test/acp-watcher.test.ts` and `test/security.test.ts`**

Add tests asserting:
1. In `test/acp-watcher.test.ts`:
   - `applyTranscriptLine` on a `PLANNER_RESPONSE` with text + 2 tool calls and `input_tokens: 12000, output_tokens: 400, cache_read_tokens: 8000` attaches `tokens: { input: 12000, output: 400, cache: 8000 }` **only** to the first emitted step (subsequent steps from the same line have `tokens === undefined`), so sum of step tokens equals agent totals.
   - `buildReplay` populates `ReplayAgent.inputTokens`, `outputTokens`, `cacheTokens`, extracts scrubbed `file` & `fileOp` (`"write"` for `edit_file`/`write_file`/`replace_file_content`, `"read"` for `read_file`/`view_file`, `"exec"` for `run_command`), marks tool result lines containing `"Command exited with code 1"` or `"Error: ENOENT"` with `isError: true` while leaving normal logs containing `"0 errors"` as `isError: undefined`/`false`, and attaches `opts.analytics` when supplied.
2. In `test/security.test.ts`:
   - `replayHtml(data, js, css, themeVars, "", compareData)` with `</script><img src=x>` and `\u2028`/`\u2029` inside `compareData.title` embeds `window.__LEVITY_REPLAY_COMPARE__`, escapes `</script` and `<` (`\u003c`), and keeps a valid SHA-256 `script-src` hash matching the `<script>` tag verbatim with `connect-src 'none'`.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx tsx --test test/acp-watcher.test.ts test/security.test.ts`
Expected: FAIL on missing step `tokens`, `file`/`fileOp`, `isError`, and `compare` parameter in `replayHtml`.

- [ ] **Step 3: Implement protocol extensions, brain parsing, replay enrichment & demoReplay update**

- `src/shared/protocol.ts`: add the exact interfaces listed in `Interfaces`.
- `src/agents/brain.ts`:
  - Export `isErrorResultText(text: string): boolean` using conservative patterns: `/\bCommand exited with code [1-9]\d*\b/i`, `/\bexit(?:ed with)? code[:\s]+[1-9]\d*\b/i`, `/^(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|ENOENT|EPERM|EACCES|FATAL)\b[:\s]/m`, `/\b(?:Edit failed|Tool call failed|ENOENT:|EPERM:)\b/i`. Do NOT flag benign phrases like `"0 errors"` or `"no error"`.
  - In `applyTranscriptLine`: build `stepTokens = (inT > 0 || outT > 0 || cacheT > 0) ? { input: inT, output: outT, cache: cacheT } : undefined`; attach `stepTokens` to the first step pushed in the `PLANNER_RESPONSE` branch (`let tokenAttached = false`). On tool result branch, set `isError: isErrorResultText(text) || undefined`.
- `src/agents/replay.ts`:
  - Map `toStep` with `tokens: s.tokens`, `isError: s.isError`, and `extractStepFile(s, scrub)` returning `{ file?: string; fileOp?: "read" | "write" | "exec" }` (recognizing `edit_file`, `write_file`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`, `create_file`, `apply_patch` as `"write"`; `read_file`, `view_file`, `view_file_outline`, `view_code_item` as `"read"`; `run_command` as `"exec"` with no file path). Normalize scrubbed leading `./` / `.\\` to clean workspace-relative forward-slash paths (`src/foo.ts`) when inside workspace.
  - Map `toAgent` with `inputTokens: n.tokens.input`, `outputTokens: n.tokens.output`, `cacheTokens: n.tokens.cache`.
  - Forward `analytics: opts.analytics` onto `ReplayData`.
  - Extend `replayHtml(data, js, css, themeVars, i18n = "", compare?: ReplayData)` to embed `window.__LEVITY_REPLAY_COMPARE__=${compareJson};` inside `bootScript` when `compare` is provided (same `<`, `\u2028`, `\u2029` escaping, hashed into the exact same SHA-256 `script-src` CSP).
- `src/agents/demoReplay.ts`: enrich demo agents/steps with realistic `inputTokens`/`outputTokens`/`cacheTokens`, per-step `tokens`, `file`/`fileOp`, and one realistic failed test run followed by a fix so the demo showcases Run Autopsy out of the box.

- [ ] **Step 4: Run verification and commit**

Run: `npm run typecheck && npm run lint && npm test`
Expected: PASS across all tests.
Commit: `feat(replay): enrich transcript steps with tokens, file ops, errors, and compare HTML export`

---

### Task 3: Pure Browser-Safe Modules — `replayInsights.ts` & `runCompare.ts`

**Files:**
- Create: `src/shared/replayInsights.ts`
- Create: `src/shared/runCompare.ts`
- Create: `test/replayInsights.test.ts`
- Create: `test/runCompare.test.ts`

**Interfaces:**
- Consumes: `ReplayData`, `ReplayAgent`, `ReplayStep` from `src/shared/protocol.ts`; `CACHE_MIN_INPUT_TOKENS`, `CACHE_MISS_HIT_RATE` from `src/shared/cacheHealth.ts`.
- Produces in `src/shared/replayInsights.ts`:
  - `export interface TimelinePoint { atMs: number; offsetMs: number; agentId: string; stepIndex: number; cumTotal: number; cumUncachedInput: number; cumCached: number; cumOutput: number; stepTokens: number; hitRate?: number }`
  - `export type AnomalyKind = "error" | "cache_drop" | "spike";`
  - `export interface ReplayAnomaly { kind: AnomalyKind; atMs: number; offsetMs: number; agentId: string; agentRole: string; stepIndex: number; label: string; detail: string; tokens?: number; hitRate?: number }`
  - `export interface ReplayTimelineInsights { points: TimelinePoint[]; anomalies: ReplayAnomaly[]; maxCumTokens: number; overallCacheHitRate: number | null }`
  - `export interface TouchedFileEntry { path: string; op: "read" | "write"; count: number; lastAtMs: number; agentRole: string }`
  - `export interface CursorFileTrace { before: TouchedFileEntry[]; afterCount: number }`
  - `export function buildReplayTimelineSeries(data: ReplayData): ReplayTimelineInsights`
  - `export function filesAtCursor(data: ReplayData, cursorMs: number): CursorFileTrace`
  - `export function buildForkPrompt(data: ReplayData, cursorMs: number, maxChars?: number): string`
- Produces in `src/shared/runCompare.ts`:
  - `export interface RunMetrics { sessionId: string; title: string; totalTokens: number; inputTokens: number; outputTokens: number; cacheTokens: number; cacheHitRate: number | null; durationMs: number; subagentCount: number; stepCount: number; toolCalls: number; errorCount: number; editedFiles: string[]; readFiles: string[]; models: string[]; weeklyQuotaPct?: number; reserveUsd?: number }`
  - `export type BetterSide = "a" | "b" | "tie" | "neutral";`
  - `export interface MetricDelta { delta: number | null; deltaPct: number | null; better: BetterSide }`
  - `export interface BurnPoint { pct: number; tokensA: number; tokensB: number }`
  - `export interface RunComparison { a: RunMetrics; b: RunMetrics; deltas: { totalTokens: MetricDelta; inputTokens: MetricDelta; outputTokens: MetricDelta; cacheHitRate: MetricDelta; durationMs: MetricDelta; subagentCount: MetricDelta; toolCalls: MetricDelta; errorCount: MetricDelta; editedFiles: MetricDelta; weeklyQuotaPct: MetricDelta; reserveUsd: MetricDelta }; fileDiff: { shared: string[]; onlyA: string[]; onlyB: string[] }; burnCurves: BurnPoint[] }`
  - `export function summarizeReplayRun(data: ReplayData): RunMetrics`
  - `export function compareRuns(a: ReplayData, b: ReplayData): RunComparison`
  - `export function formatComparisonMarkdown(cmp: RunComparison): string`

- [ ] **Step 1: Write failing tests in `test/replayInsights.test.ts` and `test/runCompare.test.ts`**

`test/replayInsights.test.ts`:
- `buildReplayTimelineSeries`: computes chronological cumulative tokens & overall cache hit rate across multiple agents; detects `"error"` steps, `"cache_drop"` steps (skipping each agent's first metered step, requiring `input + cache >= 15_000` and `hitRate < 0.2`), and `"spike"` steps (`>= 2.5×` median metered step size and `>= 10_000` tokens).
- `buildReplayTimelineSeries` edge case: handles empty agents/steps, missing `start`/`end`, and identical timestamps (`dur === 0`) without `NaN` or `Infinity`.
- `filesAtCursor`: splits touched files into `before` (promoting `"write"` over `"read"` when a file is both read and edited, sorted by `lastAtMs` desc) and `afterCount` (unique files only touched after `cursorMs`).
- `buildForkPrompt`: includes task title, formatted offset, edited files up to `cursorMs`, recent completed actions, omits steps/files *after* `cursorMs`, mentions nearby error if present, and enforces `maxChars` cap (default `3000`).

`test/runCompare.test.ts`:
- `summarizeReplayRun`: derives exact metrics from `ReplayData` (falling back gracefully to `agent.tokens` when optional `inputTokens`/`cacheTokens` are omitted on legacy replays), extracts deduplicated sorted `editedFiles`/`readFiles` and `models`, and carries `analytics.weeklyQuotaPct` & `reserveUsd`.
- `compareRuns`: computes exact deltas & winner flags (`lower-is-better` for tokens/duration/errors/quota/USD; `higher-is-better` for `cacheHitRate` where delta is percentage points; `neutral` for subagentCount/toolCalls/editedFiles), partitions `fileDiff` into `shared`, `onlyA`, `onlyB`, and generates 21 normalized points (`0, 5, ..., 100%`) in `burnCurves` even when one run has 0 duration or 0 metered steps.
- `formatComparisonMarkdown`: renders valid GFM table with both titles, metrics, delta column, and file diff section without raw `undefined`/`NaN`.

- [ ] **Step 2: Run new tests to confirm failure**

Run: `npx tsx --test test/replayInsights.test.ts test/runCompare.test.ts`
Expected: FAIL with module-not-found errors.

- [ ] **Step 3: Implement `src/shared/replayInsights.ts` and `src/shared/runCompare.ts`**

Pure TypeScript, zero Node/vscode imports. Follow every interface and edge case pinned in Step 1.

- [ ] **Step 4: Run verification and commit**

Run: `npm run typecheck && npm run lint && npm test`
Expected: PASS across all tests.
Commit: `feat(replay): add pure replayInsights and runCompare shared modules`

---

### Task 4: Host Wiring — `ReplayPanel`, Safe Workspace File Open, `SessionManager` & Sidebar Compare

**Files:**
- Modify: `src/shared/protocol.ts` (add `{ type: "compareSession"; sessionId: string; title: string }` to `SidebarToHost`)
- Modify: `src/views/replayPanel.ts:1-119`
- Modify: `src/sessions/manager.ts` (analytics metadata lookup, brain session choices, `replaySession(..., initialMode?)`, `compareSession`, `forkFromReplay`)
- Modify: `src/views/sidebar.ts` (handle `"compareSession"`)
- Modify: `webview/sidebar/App.tsx` (add `"Compare runs"` item in session overflow menu)
- Modify: `l10n/bundle.l10n.{de,es,zh-cn}.json`, `l10n/webview/{de,es,zh-cn}.json`
- Create: `test/replayHost.test.ts`

**Interfaces:**
- Produces in `src/views/replayPanel.ts`:
  - `export function resolveWorkspaceFile(workspaceRoot: string | undefined, relPath: string): string | undefined`
  - `export interface ReplayPanelCallbacks { loadSession?: (sessionId: string) => ReplayData | undefined; openFile?: (relPath: string) => Promise<void> | void; forkWithPrompt?: (prompt: string, title: string) => Promise<void> | void; onExported?: () => void }`
  - `ReplayPanel.show(extensionUri, data, theme, opts?: ReplayPanelCallbacks & { sessions?: ReplaySessionChoice[]; compare?: ReplayData; initialMode?: "replay" | "compare" })`
- Produces in `src/sessions/manager.ts`:
  - `export function sessionAnalyticsMeta(events: readonly AnalyticsEvent[], sessionId: string): ReplayAnalyticsMeta | undefined` (or exported from a helper / `src/shared/analytics.ts` for easy unit testing)
  - `compareSession(sessionId: string, title: string): Promise<void>`
  - `forkFromReplay(prompt: string, title: string): Promise<void>`

- [ ] **Step 1: Write failing tests in `test/replayHost.test.ts`**

Test:
1. `resolveWorkspaceFile(workspaceRoot, relPath)`:
   - Allows valid workspace-relative path (`src/foo.ts`, `./src/foo.ts`) when the file exists inside `workspaceRoot`.
   - Rejects `../outside.txt`, absolute paths (`C:\Windows\win.ini`, `/etc/passwd`), UNC paths (`\\server\share\x`), non-existent files, directories, and sibling-prefix escapes (`workspaceRoot + "-evil/file.ts"` via `../repo-evil/file.ts`).
2. `sessionAnalyticsMeta(events, sessionId)`:
   - Aggregates `turns`, cumulative `weeklyQuotaPct` (matching `window` containing `"week"` or `"7d"`), `reserveUsd`, and deduplicated `models` for the matching `sessionId`, ignoring other sessions and `saving` events; returns `undefined` when 0 matching turns exist.

- [ ] **Step 2: Run test to verify failure**

Run: `npx tsx --test test/replayHost.test.ts`
Expected: FAIL on missing exports.

- [ ] **Step 3: Implement host wiring and sidebar menu entry**

- Export `sessionAnalyticsMeta` in `src/shared/analytics.ts` (browser-pure, reuses existing `TurnAnalyticsEvent` + weekly-quota helper) so both tests and `SessionManager` use it cleanly.
- Export `resolveWorkspaceFile` in `src/views/replayPanel.ts` (using `path.resolve`, `path.relative` starting neither with `..` nor `path.isAbsolute`, rejecting absolute/UNC inputs, verifying `fs.statSync(resolved).isFile()`).
- Update `ReplayPanel` to accept `sessions`, `compare`, `initialMode`, and `callbacks`, handle `"selectCompare"`, `"openFile"`, `"forkFromReplay"`, and `"export"` (passing `m.compare` to `exportReplay` → `replayHtml(..., compare)`).
- Update `SessionManager`:
  - `buildReplayData(sessionId, title)` loads `AnalyticsStore` events once via `sessionAnalyticsMeta` and builds enriched `ReplayData`.
  - `listReplaySessions()` merges known sessions + `brain` folder entries that have transcripts, sorted newest-first, capped to 50.
  - `replaySession(sessionId, title, initialMode?: "replay" | "compare")`: opens `ReplayPanel.show(...)` with `sessions`, `loadSession`, `openFile` (via `resolveWorkspaceFile` + `vscode.window.showTextDocument`), `forkWithPrompt` (calls `this.newSession()` and `panel.insertText(prompt)`), and if `initialMode === "compare"`, preloads the second most recent session (if any) as `compare`.
  - `compareSession(sessionId, title)` delegates to `this.replaySession(sessionId, title, "compare")`.
- Wire `"compareSession"` in `src/shared/protocol.ts`, `src/views/sidebar.ts`, and `webview/sidebar/App.tsx` (overflow menu right next to *"Swarm replay"*).
- Add new strings to `l10n/bundle.l10n.{de,es,zh-cn}.json` and `l10n/webview/{de,es,zh-cn}.json`.

- [ ] **Step 4: Run verification and commit**

Run: `npm run typecheck && npm run lint && npm test`
Expected: PASS across all tests including `test/replayHost.test.ts` and `test/lang.test.ts`.
Commit: `feat(replay): wire host compare loader, safe openFile, fork-from-replay, and sidebar compare action`

---

### Task 5: Replay Webview UI — Time-Travel Autopsy + A/B Compare Mode + Full 4-Language Parity

**Files:**
- Modify: `webview/replay/App.tsx`
- Modify: `webview/replay/replay.css`
- Modify: `l10n/webview/de.json`, `l10n/webview/es.json`, `l10n/webview/zh-cn.json`
- Test: `npm run typecheck && npm run lint && npm test && npm run build`

**Interfaces:**
- Consumes:
  - `buildReplayTimelineSeries`, `filesAtCursor`, `buildForkPrompt` from `src/shared/replayInsights.ts`
  - `compareRuns`, `formatComparisonMarkdown` from `src/shared/runCompare.ts`
  - `HostToReplay`, `ReplayToHost`, `ReplaySessionChoice`, `ReplayData` from `src/shared/protocol.ts`
  - Optional `window.__LEVITY_REPLAY_COMPARE__?: ReplayData` for standalone exported comparisons.

- [ ] **Step 1: Extend `webview/replay/App.tsx` with `Replay | Compare` modes**

Implement cleanly decomposed components inside `webview/replay/App.tsx` (or a focused sibling `webview/replay/CompareView.tsx` to keep files readable and under ~350 lines each):
1. **Header Mode Toggle:** Segmented `Replay | Compare` buttons (shown when `!standalone || !!compareData`), plus existing `PR summary` (in Replay mode) / `Copy benchmark` (in Compare mode) and `Export as HTML` (passes `compare` when in Compare mode).
2. **Replay Mode — Time-Travel Autopsy:**
   - **Triage & Action Bar** (compact single strip under controls):
     - Anomaly jump pills with counts: `Errors (N)`, `Cache drops (N)`, `Spikes (N)` — clicking cycles the scrubber to the next matching anomaly after `now` (wrapping around) and opens that step in `picked`.
     - `Fork from here` button on the right: computes `buildForkPrompt(data, now)`; in VS Code sends `{ type: "forkFromReplay", prompt, title: data.title }`, in standalone copies to clipboard with brief `Copied` confirmation.
   - **Synchronized Token & Cache Burn Strip** (compact 52px SVG directly aligned above the Gantt tracks using the same `width` & `LABEL_W`):
     - Stacked area/line for cumulative cached vs. uncached input+output tokens, clickable anomaly markers (`error` red, `cache_drop` amber, `spike` accent), and synced vertical cursor line.
   - **Enhanced Detail Grid (3 compact columns or 2+1 responsive):**
     - Column 1: `At HH:MM` agent activity (existing) + error highlight badge on `isError` steps.
     - Column 2: `Files touched (N)` from `filesAtCursor(data, now)` — shows `W`/`R` op badge, scrubbed path (clickable `openFile` button when `!standalone`), and muted `"+K later"` footer when `afterCount > 0`.
     - Column 3: `Messages between agents` (existing).
3. **Compare Mode (`webview/replay/CompareView.tsx`):**
   - **Run Selector Bar:** Run A badge (current session) `vs.` Session B `<select>` populated from `sessions` (filtering out `data.sessionId`; triggers `send({ type: "selectCompare", sessionId })` with loading state; empty-state hint when no second session exists yet).
   - **KPI Comparison Table:** Side-by-side rows for Total Tokens, Uncached Input, Output, Cache Hit %, Duration, Subagents, Tool Calls, Errors, Edited Files, and (when present on either run) Weekly Quota % & Reserve USD, each with color-coded delta badge (`good` green / `warn` amber / `neutral`).
   - **Normalized Burn Curve SVG Overlay:** Plots `cmp.burnCurves` (Run A vs Run B over `0%–100%` progress) with clean legend.
   - **File Diff Matrix:** 3 clean lists (`Shared`, `Only in A`, `Only in B`) with click-to-open in VS Code when `!standalone`.
   - **Copy Benchmark (Markdown):** Copies `formatComparisonMarkdown(cmp)` via `send({ type: "copy", text })` (or `navigator.clipboard` in standalone).

- [ ] **Step 2: Style cleanly in `webview/replay/replay.css`**

Use VS Code theme variables (`--lv-brand`, `--lv-brand-2`, `--lv-ok`, `--lv-err`, `--lv-border`, `--lv-subtle`, `--lv-muted`) so both VS Code dark/light/high-contrast themes and exported standalone dark HTML look crisp and uncluttered.

- [ ] **Step 3: Complete 4-language localization parity**

Add every new `t(...)` key introduced in `webview/replay/App.tsx` and `webview/replay/CompareView.tsx` to `l10n/webview/de.json`, `l10n/webview/es.json`, and `l10n/webview/zh-cn.json`.

- [ ] **Step 4: Run full verification gate (`typecheck`, `lint`, `test`, `build`) and commit**

Run: `npm run typecheck && npm run lint && npm test && npm run build`
Expected:
- `tsc --noEmit`: 0 errors
- `npm run lint`: `Lint OK`
- `npm test`: all tests pass (including `test/lang.test.ts` verifying 4-language parity across all webviews!)
- `npm run build`: clean extension + Vite + replay standalone bundle build (`dist/webview/replay.js` & `replay.css`).
Commit: `feat(replay): add Time-Travel Autopsy curve, file trace, fork-from-here, and A/B Compare UI`

---

## Self-Review Check (Completed)
- **Spec coverage:** Honest Cache Warmth (Task 1), Brain/Replay enrichment + Compare CSP export (Task 2), pure `replayInsights` + `runCompare` (Task 3), Host wiring + safe `openFile` + Sidebar Compare entry (Task 4), Replay Autopsy + A/B Compare UI + 4-lang parity (Task 5). Zero gaps.
- **Type consistency:** Every interface name (`CacheWarmth`, `ReplayStep`, `ReplayAnalyticsMeta`, `ReplaySessionChoice`, `TimelinePoint`, `ReplayAnomaly`, `CursorFileTrace`, `RunMetrics`, `RunComparison`, `resolveWorkspaceFile`, `sessionAnalyticsMeta`) matches across all 5 tasks.
- **Review Focus coverage:** All 5 high-risk failure modes are explicitly pinned to unit tests in Tasks 1–4.
