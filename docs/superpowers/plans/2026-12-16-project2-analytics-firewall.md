# Project 2: Local Quota & Cost Analytics + Active Quota Firewall Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist local zero-telemetry turn & savings analytics to an append-only JSONL ledger, surface an Analytics Dashboard tab with KPIs/trends/breakdowns/savings tips/CSV+JSON export, and upgrade Levity's Watchdog, Answer Budget, and Daily Limit into an Active Quota Firewall (with loop auto-stop enabled by default).

**Architecture:** Pure, VS-Code-free modules (`src/shared/analytics.ts`, `src/shared/firewall.ts`) hold all aggregation, pricing estimation, savings tips, CSV/JSON formatting, and firewall policy logic; `src/features/analyticsStore.ts` handles bounded append-only JSONL I/O; `SessionManager` records turn/savings events and enforces active auto-stop; and a new Vite webview (`webview/analytics`) renders the dashboard with zero chart-library dependencies.

**Tech Stack:** TypeScript 7, Node.js `>=20`, VS Code Extension API `^1.90.0`, React 19, Vite 8, esbuild, `tsx --test` (`node:test` + `node:assert/strict`).

**Spec:** [docs/superpowers/specs/2026-12-16-project2-analytics-firewall-design.md](file:///c:/Software/agy-vscode/docs/superpowers/specs/2026-12-16-project2-analytics-firewall-design.md)

## Global Constraints

- **No new npm dependencies:** Pure Node (`node:fs`, `node:path`) + existing React/Vite/esbuild stack.
- **Zero telemetry:** Strictly local files under `context.globalStorageUri/analytics/events.jsonl`.
- **Privacy:** Never store prompt text, assistant output, file contents, full home/repo paths (workspace folder basename only), or API keys in `events.jsonl`.
- **Best-effort persistence:** Analytics I/O errors are logged to OutputChannel and never fail a chat turn.
- **Cross-platform:** No native bindings (no SQLite); works identically on Windows, macOS, and Linux.
- **Browser purity:** Webview code (`webview/*`) MUST NOT import Node-only modules (`src/features/analyticsStore.ts`).
- **4-language localization:** Keep `en`, `de`, `es`, `zh-cn` synchronized across `package.nls*.json`, `l10n/bundle.l10n.*.json`, and `l10n/webview/*.json`.
- **Quality gate:** `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` must all pass cleanly.

## Review Focus

1. **Corrupt / truncated JSONL lines & unwritable disk path** — `AnalyticsStore.readAll()` skips corrupt/unknown-version lines defensively without throwing, and `append()` returns `false` without throwing into `SessionManager.prompt()`. *(Pinned in Task 1)*
2. **CSV formula injection (`=`, `+`, `-`, `@`) & RFC-4180 quoting** — `exportCsv()` neutralizes formula-leading cells (`'=...`) and escapes quotes/commas/newlines cleanly. *(Pinned in Task 1)*
3. **Local calendar-day boundary for `today` & `dailyWeeklyQuotaUsedPct`** — `today` and daily quota totals match local `YYYY-MM-DD` (not UTC midnight), and `dailyWeeklyQuotaUsedPct` aggregates weekly-window deltas accurately without counting 5h buckets. *(Pinned in Tasks 1 & 2)*
4. **Watchdog auto-stop selectivity & sensitivity thresholds** — `autoStopLoops` auto-cancels only `loop` alerts (never `stalled`/`burn`), `strict`/`balanced`/`relaxed` thresholds match spec values (`3/4/6` repeats, `5/10/20` min stall, `750k/1.5M/3M` burn), and `Watchdog` stays backwards-compatible with existing tests. *(Pinned in Task 2)*
5. **4-language localization parity & clean Vite bundle** — Every new setting, command, host `tr(...)`, and webview `t(...)` key exists in all 4 languages, `test/lang.test.ts` passes, and `dist/webview/analytics.{js,css}` builds cleanly. *(Pinned in Tasks 3–5)*

---

### Task 1: Pure Analytics Engine & Bounded Local JSONL Store

**Files:**
- Create: `src/shared/analytics.ts` (pure TS, zero Node/`vscode` imports)
- Create: `src/features/analyticsStore.ts` (pure Node/fs, zero `vscode` imports)
- Create Test: `test/analytics.test.ts`

**Interfaces:**
- Consumes: none (standalone pure types + Node `fs`/`path`)
- Produces (`src/shared/analytics.ts`):
  - Types: `AnalyticsRange` (`"today" | "7d" | "30d" | "all"`), `SavingsKind`, `TurnAnalyticsEvent`, `SavingsAnalyticsEvent`, `AnalyticsEvent`, `AnalyticsTip`, `AnalyticsSummary`, `DailyPoint`, `ModelBreakdown`, `RoleBreakdown`, `WorkspaceBreakdown`
  - `localDateKey(ms?: number): string` (`YYYY-MM-DD` in local timezone)
  - `estimateReserveUsd(model: string | undefined, tokens: { input: number; output: number; cacheRead?: number }): number`
  - `aggregateAnalytics(events: AnalyticsEvent[], range: AnalyticsRange, now?: number): AnalyticsSummary`
  - `exportCsv(events: AnalyticsEvent[]): string`
  - `exportJson(events: AnalyticsEvent[]): string`
- Produces (`src/features/analyticsStore.ts`):
  - `export const MAX_ANALYTICS_EVENTS = 20_000;`
  - `export const TRIM_ANALYTICS_EVENTS = 15_000;`
  - `export const MAX_ANALYTICS_BYTES = 4 * 1024 * 1024;`
  - `export class AnalyticsStore` with `readonly filePath: string`, `append(event: AnalyticsEvent): boolean`, `readAll(): AnalyticsEvent[]`, `compact(): void`, `clear(): boolean`

- [ ] **Step 1: Write failing unit tests in `test/analytics.test.ts`**

Cover:
1. `estimateReserveUsd`: flash-lite < flash < pro/neon pricing order, cacheRead billed at discounted rate, zero tokens → `0`, unknown model uses fallback rate.
2. `aggregateAnalytics`:
   - `today` filters by local calendar day (`localDateKey`), `7d` zero-fills 7 daily bars, `30d` zero-fills 30 daily bars, `all` includes everything.
   - Computes `turnCount`, `totalTokens`, `cacheHitRate` (`cacheRead / (input + cacheRead)`), `reserveUsd`, `reserveTurns`, `quotaByWindow`, `savings` counts (all 5 `SavingsKind`s + `handoffTokens`).
   - Computes `byModel`, `byRole`, `byWorkspace` sorted descending by tokens.
   - Generates deterministic `tips`: expensive subagent role on Pro/Neon (≥30% subagent tokens, ≥50k tokens, ≥2 turns → `"studio"` CTA), repeated `watchdog_stop` (≥2 → `"firewall"` CTA), low cache efficiency on long turns (≥5 turns, avg >150k, cache <30%), high reserve spend (≥$5).
3. `exportCsv` & `exportJson`:
   - Neutralizes formula injection (`=CMD`, `+1`, `-2`, `@SUM` prefixed with `'`) and quotes commas/newlines/quotes per RFC-4180.
   - `exportJson` returns valid JSON containing all events.
4. `AnalyticsStore`:
   - Appends valid events and reads them back in order.
   - Defensively skips corrupt JSON lines, blank lines, and unknown schema versions (`v !== 1`).
   - Compacts atomically when exceeding configured `maxEvents` (e.g., pass small `{ maxEvents: 10, trimEvents: 6 }` option in test) keeping newest 6 events without temp-file leftovers.
   - `clear()` empties history; `append()` on unwritable path returns `false` and invokes `onError` without throwing.
   - Zero `vscode` imports in `src/shared/analytics.ts` and `src/features/analyticsStore.ts`, zero Node imports in `src/shared/analytics.ts`.

- [ ] **Step 2: Run test to verify RED**

Run: `npx tsx --test test/analytics.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `src/shared/analytics.ts` and `src/features/analyticsStore.ts`**

Implement cleanly per spec Section 5.1. Support optional `{ maxEvents?, trimEvents?, maxBytes?, compactEvery?, onError? }` constructor options on `AnalyticsStore` for clean deterministic testing.

- [ ] **Step 4: Run tests and verify GREEN**

Run: `npm run typecheck && npm run lint && npx tsx --test test/analytics.test.ts`
Expected: All tests in `test/analytics.test.ts` PASS, typecheck and lint clean.

- [ ] **Step 5: Commit Task 1**

Commit `src/shared/analytics.ts`, `src/features/analyticsStore.ts`, `test/analytics.test.ts` with message `feat: add local JSONL analytics store and aggregation engine`.

---

### Task 2: Active Quota Firewall Policy, Configurable Watchdog & Protocol Types

**Files:**
- Create: `src/shared/firewall.ts` (pure TS, zero Node/`vscode` imports)
- Modify: `src/agents/watchdog.ts` (accept optional `WatchdogThresholds` per check, keep default `balanced` constants exported for backwards compatibility)
- Modify: `src/shared/protocol.ts` (extend `WatchAlert`, `HostToChat`, `SidebarToHost`; add `FirewallStatus`, `HostToAnalytics`, `AnalyticsToHost`)
- Create Test: `test/firewall.test.ts`

**Interfaces:**
- Consumes: `AnalyticsEvent`, `AnalyticsRange`, `AnalyticsSummary`, `localDateKey` from `./analytics`; `WatchAlert` from `./protocol`.
- Produces (`src/shared/firewall.ts`):
  - `export type WatchdogAction = "autoStopLoops" | "autoStopAll" | "warn";`
  - `export type WatchdogSensitivity = "strict" | "balanced" | "relaxed";`
  - `export type BudgetAction = "autoStop" | "warn";`
  - `export interface WatchdogThresholds { loopWindow: number; loopRepeats: number; stallMs: number; burnTokens: number; burnOutputTokens: number; }`
  - `export function normalizeWatchdogAction(v: unknown): WatchdogAction` (default `"autoStopLoops"`)
  - `export function normalizeWatchdogSensitivity(v: unknown): WatchdogSensitivity` (default `"balanced"`)
  - `export function normalizeBudgetAction(v: unknown): BudgetAction` (default `"autoStop"`)
  - `export function watchdogThresholds(s: WatchdogSensitivity): WatchdogThresholds`
  - `export function shouldAutoStopWatchdog(kind: WatchAlert["kind"], action: WatchdogAction): boolean`
  - `export function shouldAutoStopBudget(action: BudgetAction): boolean`
  - `export function dailyWeeklyQuotaUsedPct(events: AnalyticsEvent[], now?: number): number`
  - `export function checkDailyQuotaLimit(usedPct: number, limitPct: number): { exceeded: boolean; usedPct: number; limitPct: number }`
- Produces (`src/shared/protocol.ts`):
  - `WatchAlert` adds `autoStopped?: boolean`
  - `HostToChat` updates `budgetHit` with `autoStopped?: boolean` and adds `| { type: "dailyGuard"; usedPct: number; limitPct: number }`
  - `SidebarToHost` adds `| { type: "openAnalytics" }`
  - `export interface FirewallStatus { watchdogEnabled: boolean; watchdogAction: WatchdogAction; watchdogSensitivity: WatchdogSensitivity; answerBudget: number; answerBudgetAction: BudgetAction; dailyQuotaLimit: number; dailyQuotaUsedPct: number; }`
  - `export type HostToAnalytics = { type: "init"; locale: string } | { type: "data"; summary: AnalyticsSummary; firewall: FirewallStatus } | ThemeMessage;`
  - `export type AnalyticsToHost = { type: "ready" } | { type: "setRange"; range: AnalyticsRange } | { type: "export"; format: "csv" | "json" } | { type: "clear" } | { type: "openSettings"; query?: string } | { type: "openStudio" };`

- [ ] **Step 1: Write failing tests in `test/firewall.test.ts`**

Cover:
1. `watchdogThresholds` returns exact spec values for `"strict"`, `"balanced"`, `"relaxed"`.
2. `Watchdog.check(nodes, now, watchdogThresholds("strict"))` detects a loop at 3 identical tool calls (while `"balanced"` does not fire at 3 and fires at 4, and `"relaxed"` waits until 6), and detects stall at 5m1s under `"strict"`.
3. `shouldAutoStopWatchdog`: `"autoStopLoops"` returns `true` for `"loop"` and `false` for `"stalled"`/`"burn"`; `"autoStopAll"` returns `true` for all 3; `"warn"` returns `false` for all 3.
4. `shouldAutoStopBudget`: `"autoStop"` → `true`, `"warn"` → `false`.
5. `dailyWeeklyQuotaUsedPct` & `checkDailyQuotaLimit`:
   - Sums max weekly-window `used` delta per turn on today's local date only (ignores yesterday, ignores `"5h"` buckets, ignores `"saving"` events).
   - `limitPct === 0` never exceeds; `usedPct >= limitPct` returns `exceeded: true`.
6. Normalizers default cleanly on unknown/undefined config values (`"autoStopLoops"`, `"balanced"`, `"autoStop"`).

- [ ] **Step 2: Run test to verify RED**

Run: `npx tsx --test test/firewall.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `src/shared/firewall.ts`, update `src/agents/watchdog.ts` and `src/shared/protocol.ts`**

Update `detectLoop(steps, window?, repeats?)`, `isStalled(n, now, stallMs?)`, and `Watchdog.check(nodes, now?, thresholds?)` in `src/agents/watchdog.ts` while preserving existing exported constants (`LOOP_WINDOW`, `LOOP_REPEATS`, `STALL_MS`, `BURN_TOKENS`, `BURN_OUTPUT_TOKENS`) so `test/features.test.ts` remains 100% green.

- [ ] **Step 4: Run tests and verify GREEN**

Run: `npm run typecheck && npm run lint && npm test`
Expected: All existing tests + `test/firewall.test.ts` PASS.

- [ ] **Step 5: Commit Task 2**

Commit `src/shared/firewall.ts`, `src/agents/watchdog.ts`, `src/shared/protocol.ts`, `test/firewall.test.ts` with message `feat: add Active Quota Firewall policy, configurable Watchdog thresholds, and analytics protocol`.

---

### Task 3: Wire Analytics Recording, Active Firewall Auto-Stop & Manifest Settings

**Files:**
- Modify: `package.json` (add command `levity.openAnalytics` + settings `levity.watchdogAction`, `levity.watchdogSensitivity`, `levity.answerBudgetAction`, `levity.dailyQuotaLimit`)
- Modify: `package.nls.json`, `package.nls.de.json`, `package.nls.es.json`, `package.nls.zh-cn.json`
- Modify: `src/views/geminiHandoff.ts` (add optional `onCopied?: (tokens: number) => void` callback on `HandoffPanel` or constructor)
- Modify: `src/views/chatPanel.ts` (wire `onHandoffCopied` to `ChatPanelHost`)
- Modify: `src/sessions/manager.ts` (instantiate `AnalyticsStore`, wire Turn + 5 Savings recording hooks, wire active Watchdog/Budget auto-stop, push `dailyGuard` to open panels, expose `analyticsStore`, `firewallStatus()`, `openAnalytics` hook)

**Interfaces:**
- Consumes: `AnalyticsStore` (`src/features/analyticsStore.ts`), `estimateReserveUsd` (`src/shared/analytics.ts`), firewall helpers (`src/shared/firewall.ts`).
- Produces on `SessionManager`:
  - `readonly analytics: AnalyticsStore`
  - `firewallStatus(): FirewallStatus`
  - `onDidChangeAnalytics: vscode.Event<void>` (fired whenever an event is appended, cleared, or Firewall settings change — consumed by `AnalyticsPanel` in Task 5!)
  - `openAnalyticsPage: () => void` (wired in `src/extension.ts` in Task 5, or direct `openAnalytics()` method)
  - `recordHandoffCopied(tokens: number): void` on `ChatPanelHost`

- [ ] **Step 1: Add command & 4 Firewall settings to `package.json` and all 4 `package.nls*.json` files**

Add `levity.openAnalytics` (`%cmd.openAnalytics%`, icon `$(graph)`) and settings:
- `levity.watchdogAction`: enum `["autoStopLoops", "autoStopAll", "warn"]`, default `"autoStopLoops"`
- `levity.watchdogSensitivity`: enum `["strict", "balanced", "relaxed"]`, default `"balanced"`
- `levity.answerBudgetAction`: enum `["autoStop", "warn"]`, default `"autoStop"`
- `levity.dailyQuotaLimit`: number `0..100`, default `0`
Synchronize all keys across `package.nls.json`, `package.nls.de.json`, `package.nls.es.json`, `package.nls.zh-cn.json`.

- [ ] **Step 2: Wire `onCopied` callback in `src/views/geminiHandoff.ts` and `src/views/chatPanel.ts`**

When `GeminiHandoff` successfully copies a package (`case "handoffCopy"`), invoke `onCopied(res.tokens)` (or `this.session.lastPreviewTokens` / package token count) so `ChatPanel` calls `this.host.recordHandoffCopied(tokens)`.

- [ ] **Step 3: Wire `AnalyticsStore` and Active Quota Firewall in `src/sessions/manager.ts`**

1. Create `readonly analytics = new AnalyticsStore(context.globalStorageUri.fsPath, { onError: (e) => this.output.warn(...) })` and `private readonly analyticsChanged = new vscode.EventEmitter<void>()`.
2. Helper `recordAnalytics(event)`: calls `this.analytics.append(event)`, fires `this.analyticsChanged.fire()`, and pushes updated `dailyGuard` to open panels if a turn was recorded.
3. **Turn recording (`prompt()` `finally` block):**
   - Wait for `this.meter.finish(panel, sessionId)` (still post `receipt` only when `receipt && levity.quotaReceipts`).
   - Build and record a `TurnAnalyticsEvent` using `res?.usage`, `receipt?.buckets ?? []`, `receipt?.agents ?? []`, primary model (`modelOptOf(panel.configOptions)?.currentValue`), `source: fromReserve ? "reserve" : "plan"`, `workspace: this.workspaceCwd ? path.basename(this.workspaceCwd) : undefined`, `durationMs`, `stopReason`, and `estimatedUsd: fromReserve ? estimateReserveUsd(model, tokens) : undefined`.
   - Record even if `receipt` is `undefined` (whenever a turn actually executed and produced usage or duration > 0, not skipped before send).
4. **Savings recording (all 5 kinds):**
   - `watchdog_stop`: inside `watch()` when `autoStop` triggers.
   - `budget_stop`: inside `TurnMeter`'s `onBudget` callback when `autoStop` triggers.
   - `model_downgrade`: inside `restartSubagent()` when `model === "flash_lite"` or (`model === "flash"` and previous model wasn't flash-lite).
   - `quota_fallback`: inside `QuotaFallback`'s `hint` callback when `h.kind === "switch"` or `h.kind === "reserve"`.
   - `gemini_handoff`: inside `recordHandoffCopied(tokens)`.
5. **Active Watchdog auto-stop (`watch()`):**
   - Read `levity.watchdogSensitivity` and `levity.watchdogAction`.
   - Pass `watchdogThresholds(sensitivity)` to `dog.check(nodes, Date.now(), thresholds)`.
   - If `panel.busy && shouldAutoStopWatchdog(alert.kind, action)`: set `alert.autoStopped = true`, call `this.cancel(panel)`, record `watchdog_stop`, and notify with a clear auto-stop message.
6. **Active Answer Budget auto-stop (`TurnMeter` `onBudget`):**
   - Read `levity.answerBudgetAction`.
   - If `panel.busy && shouldAutoStopBudget(action)`: call `this.cancel(panel)`, record `budget_stop`, post `{ type: "budgetHit", used, budget, autoStopped: true }`, and notify clearly.
7. **Daily Quota Guard push:**
   - Compute `dailyWeeklyQuotaUsedPct(this.analytics.readAll())` (cached cleanly in memory and incremented on turn append / recomputed on clear or date rollover so we don't re-read the file on every panel push!).
   - Push `{ type: "dailyGuard", usedPct, limitPct }` to panels in `attachPanel`/panel ready, after each turn, and when `levity.dailyQuotaLimit` changes.
   - On configuration change affecting `levity.watchdog*`, `levity.answerBudget*`, `levity.dailyQuotaLimit`, fire `this.analyticsChanged.fire()` and push `dailyGuard` to all open panels.
8. Add any new host `tr(...)` strings to `l10n/bundle.l10n.{de,es,zh-cn}.json`.

- [ ] **Step 4: Run verification**

Run: `npm run typecheck && npm run lint && npm test`
Expected: All tests pass (including `test/lang.test.ts` verifying localization parity!).

- [ ] **Step 5: Commit Task 3**

Commit `package.json`, `package.nls*.json`, `src/views/geminiHandoff.ts`, `src/views/chatPanel.ts`, `src/sessions/manager.ts`, `l10n/bundle.l10n.*.json` with message `feat: wire analytics recording and Active Quota Firewall enforcement`.

---

### Task 4: Chat Firewall UI, Daily Guard Card, `/analytics` Slash & Sidebar Button

**Files:**
- Modify: `webview/shared/Icon.tsx` (add `chart` and `shield` SVG icons)
- Modify: `webview/chat/state.ts` (store `budget` item's `autoStopped?: boolean` and `dailyGuard?: { usedPct: number; limitPct: number }`)
- Modify: `webview/chat/TurnCards.tsx` (update `WatchCard` & `BudgetCard` for `autoStopped`, add `DailyLimitCard`)
- Modify: `webview/chat/slash.ts` (add `{ name: "analytics", description: "Open usage analytics & quota firewall" }`)
- Modify: `webview/chat/App.tsx` (handle `/analytics`, render `DailyLimitCard` pre-send hold with `Send anyway today` / `To Gemini (0 agy quota)` / `Cancel`, pass `autoStopped` to `BudgetCard`)
- Modify: `webview/chat/chat.css` (style firewall auto-stopped badge & `DailyLimitCard`)
- Modify: `webview/sidebar/App.tsx` (add chart icon button in Usage card header next to Refresh sending `{ type: "openAnalytics" }`)
- Modify: `src/views/sidebar.ts` (handle `case "openAnalytics"`)
- Modify: `l10n/webview/{de,es,zh-cn}.json`

**Interfaces:**
- Consumes: `HostToChat` (`dailyGuard`, `budgetHit.autoStopped`), `WatchAlert.autoStopped`, `SidebarToHost` (`openAnalytics`) from `src/shared/protocol.ts`; `localDateKey` from `src/shared/analytics.ts` (browser-safe!).
- Produces: complete in-chat Firewall UX and Sidebar/Slash entry points for Analytics.

- [ ] **Step 1: Add `chart` & `shield` icons to `webview/shared/Icon.tsx` and update `webview/chat/state.ts` & `slash.ts`**

1. Add clean 16×16 stroke icons `chart` (3 vertical bars) and `shield` (classic shield outline) to `webview/shared/Icon.tsx`.
2. In `webview/chat/state.ts`:
   - Update `Item` `budget` variant to include `autoStopped?: boolean`.
   - Add `dailyGuard?: { usedPct: number; limitPct: number }` to `ChatState`.
   - Handle `msg.type === "budgetHit"` preserving `autoStopped: msg.autoStopped` and `msg.type === "dailyGuard"` storing `{ usedPct: msg.usedPct, limitPct: msg.limitPct }`.
3. In `webview/chat/slash.ts`: add `{ name: "analytics", description: "Open usage analytics & quota firewall" }` right after `usage`.

- [ ] **Step 2: Upgrade `WatchCard`, `BudgetCard`, and add `DailyLimitCard` in `webview/chat/TurnCards.tsx` & `webview/chat/App.tsx`**

1. `WatchCard`: when `alert.autoStopped` is true, use `Icon name="shield"`, title `t("Quota Firewall · Turn stopped")`, explain why the turn was stopped automatically, hide the `"Stop answer"` button, and keep `"Restart on Flash Lite"` + `"Open agent map"`.
2. `BudgetCard`: accept `autoStopped?: boolean`; when true, use `Icon name="shield"`, title `t("Quota Firewall · Answer budget reached")`, text explaining the answer was stopped automatically, hide `"Stop answer"`.
3. `DailyLimitCard`: clean hold card above composer when `dailyHold` state is active (`usedPct`, `limitPct`, `prompt`):
   - **Send anyway today** (sets `dailyOverrideDate` to `localDateKey()` and dispatches prompt)
   - **To Gemini (0 agy quota)** (triggers `requestHandoff` with the prompt text)
   - **Cancel** (restores prompt text to composer)
4. In `webview/chat/App.tsx`:
   - Handle `case "analytics": send({ type: "runCommand", command: "levity.openAnalytics" }); return true;` in `runLocal`.
   - In `onSend`: check daily guard (`state.dailyGuard && state.dailyGuard.limitPct > 0 && state.dailyGuard.usedPct >= state.dailyGuard.limitPct && dailyOverrideDate !== localDateKey()`), setting `dailyHold` before `dispatchPrompt`.
5. In `webview/sidebar/App.tsx` & `src/views/sidebar.ts`:
   - Add compact `<button className="lv-btn sb-icon sb-q-analytics" title={t("Usage analytics")} onClick={() => send({ type: "openAnalytics" })}><Icon name="chart" size={12} /></button>` right next to the Refresh button in `.sb-q-head`.
   - Handle `case "openAnalytics"` in `src/views/sidebar.ts` calling `this.manager.openAnalytics()`.
6. Add all new `t(...)` keys to `l10n/webview/{de,es,zh-cn}.json`.

- [ ] **Step 3: Run verification**

Run: `npm run typecheck && npm run lint && npm test && npm run build`
Expected: All tests (including `test/lang.test.ts` and `test/wave3.test.ts` slash tests) pass cleanly and Vite builds cleanly.

- [ ] **Step 4: Commit Task 4**

Commit all Task 4 files with message `feat: add Quota Firewall chat cards, daily limit guard, /analytics command, and sidebar button`.

---

### Task 5: Analytics Dashboard Webview Panel, Localization & Changelog

**Files:**
- Create: `src/views/analyticsPanel.ts`
- Create: `webview/analytics/main.tsx`, `webview/analytics/App.tsx`, `webview/analytics/analytics.css`
- Modify: `vite.config.mts` (add `analytics: "webview/analytics/main.tsx"`)
- Modify: `src/extension.ts` (register `levity.openAnalytics`, wire `manager.openAnalyticsPage`, refresh `AnalyticsPanel` on `manager.onDidChangeAnalytics`)
- Modify: `src/sessions/manager.ts` (broadcast theme to `AnalyticsPanel.broadcastTheme(theme)`, wire `openAnalytics()`)
- Modify: `l10n/bundle.l10n.{de,es,zh-cn}.json`, `l10n/webview/{de,es,zh-cn}.json`
- Modify: `CHANGELOG.md` (add Project 2 entries under `## Unreleased`)

**Interfaces:**
- Consumes: `AnalyticsStore` (`src/features/analyticsStore.ts`), `aggregateAnalytics`, `exportCsv`, `exportJson` (`src/shared/analytics.ts`), `HostToAnalytics`, `AnalyticsToHost`, `FirewallStatus` (`src/shared/protocol.ts`), `webviewHtml` (`src/views/webviewHtml.ts`).
- Produces (`src/views/analyticsPanel.ts`):
  - `export class AnalyticsPanel` with `static show(extensionUri, deps)`, `static refresh()`, `static broadcastTheme(theme)`

- [ ] **Step 1: Create `src/views/analyticsPanel.ts` and wire into `src/extension.ts`, `src/sessions/manager.ts`, `vite.config.mts`**

1. Implement `AnalyticsPanel` following `StudioPanel`'s exact singleton webview pattern (`levity.analytics`, `retainContextWhenHidden: true`, `webviewHtml(..., "analytics", ...)`):
   - Maintains current `range: AnalyticsRange = "7d"`.
   - `pushData()` computes `aggregateAnalytics(deps.store.readAll(), this.range)` + `deps.firewallStatus()` and posts `{ type: "data", summary, firewall }`.
   - Handles `setRange`, `export` (prompts `vscode.window.showSaveDialog` with `.csv` or `.json` filter and writes UTF-8 file via `exportCsv`/`exportJson`), `clear` (modal confirmation `tr("Clear all local usage analytics?")`, clears store, invokes `deps.onCleared()`, refreshes), `openSettings` (`workbench.action.openSettings` with query), `openStudio`.
2. Add `analytics: "webview/analytics/main.tsx"` to `vite.config.mts`.
3. Register `levity.openAnalytics` in `src/extension.ts`, hook `manager.openAnalyticsPage` to `AnalyticsPanel.show(...)`, subscribe `manager.onDidChangeAnalytics(() => AnalyticsPanel.refresh())`, and call `AnalyticsPanel.broadcastTheme(theme)` in `manager.ts`.

- [ ] **Step 2: Build `webview/analytics/main.tsx`, `webview/analytics/App.tsx`, and `webview/analytics/analytics.css`**

Implement clean, responsive VS-Code-native React dashboard using `base.css` theme variables (Dark, Light, High Contrast) with zero external chart dependencies:
- Header with title, timeframe segmented buttons (`Today` / `7 days` / `30 days` / `All`), `Export CSV`, `Export JSON`, `Clear` button.
- Active Firewall status strip (`shield` icon, Watchdog mode + sensitivity, Answer budget, Daily limit progress) + `Configure Firewall` button.
- 4 KPI cards: **Quota used**, **Tokens & cache**, **Est. Reserve API cost** (clearly marked approximate), **Saved by Levity** (with breakdown subtitle: loops/budgets stopped, downgrades, fallbacks, 0-quota handoffs).
- **Savings Tips** card (renders `summary.tips` with direct CTA button to Open Agent Studio or Firewall settings).
- **Daily Activity** pure SVG/CSS bar chart with metric toggle (`Weekly Quota %` / `Tokens`), hover title tooltips showing date, turns, tokens, weekly quota %, and savings.
- 3 responsive breakdown tables: **By model**, **By subagent role** (with share bar), **By project**.
- Clean empty state when `turnCount === 0 && savings.total === 0` (explicitly noting 100% local storage, zero telemetry).
- Add all new strings to `l10n/bundle.l10n.{de,es,zh-cn}.json` and `l10n/webview/{de,es,zh-cn}.json`.

- [ ] **Step 3: Update `CHANGELOG.md` and run complete verification suite**

Append concise Project 2 bullets under `## Unreleased` in `CHANGELOG.md`.
Run:
```pwsh
npm run typecheck && npm run lint && npm test && npm run build
```
Expected:
- Typecheck exits 0.
- `Lint OK`.
- All unit & localization tests pass (including `test/analytics.test.ts`, `test/firewall.test.ts`, `test/lang.test.ts`).
- `dist/webview/analytics.js` and `dist/webview/analytics.css` exist and build cleanly.

- [ ] **Step 4: Commit Task 5**

Commit all Task 5 files with message `feat: add Usage Analytics dashboard panel with charts, savings tips, and CSV/JSON export`.
