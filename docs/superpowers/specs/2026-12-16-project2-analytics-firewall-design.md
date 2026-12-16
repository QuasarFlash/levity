# Project 2 Design: Local Quota & Cost Analytics + Active Quota Firewall

**Date:** 2026-12-16
**Status:** Draft (pending user approval)
**Context:** Second of four projects turning Levity into a focused Solo-Power-User Indie-Pro tool:
1. Project 1: Product sharpening, decluttering & foundation *(complete)*
2. **Project 2 (this spec):** Local Quota & Cost Analytics + Active Quota Firewall
3. Project 3: Time-Travel Replay & A/B Run Compare
4. Project 4: Deterministic Quality Gates + Multi-BYOK / Multi-ACP + Open-Core Licensing

---

## 1. Intent & Why

Levity already computes rich per-turn quota deltas (`TurnMeter`), subagent token splits (`agentShares`), Watchdog loop/stall/burn detections (`Watchdog`), Quota Fallbacks (`QuotaFallback`), Reserve token counts (`ReserveCoordinator`), and 0-quota Gemini Handoffs (`GeminiHandoff`) — **and discards every measurement as soon as the turn finishes**. Meanwhile, both the Watchdog and `levity.answerBudget` only *warn* passively; an unattended looping subagent or runaway turn can still burn through a user's weekly quota before anyone clicks Stop.

Project 2 closes both gaps:
1. **Prove ROI locally (Zero Telemetry):** Persist lightweight turn & savings metadata locally and surface where quota and Reserve API dollars actually go — by model, subagent role, workspace, and day — with actionable savings tips and CSV/JSON export.
2. **Protect quota actively by default:** Upgrade the Watchdog and Budget controls into an **Active Quota Firewall** that stops confirmed infinite loops and exceeded answer budgets automatically, plus an optional daily quota guardrail before sending.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Local JSONL Analytics Ledger** (`src/features/analyticsStore.ts` + `src/shared/analytics.ts`): append-only JSONL under `context.globalStorageUri/analytics/events.jsonl` with zero native dependencies, automatic bounded trimming, defensive line parsing, and zero prompt/code/secret storage.
- **Analytics Dashboard Webview** (`src/views/analyticsPanel.ts` + `webview/analytics/*`): editor tab opened from a chart button in the Sidebar Usage card header, Command Palette (`Levity: Open Usage Analytics`), or chat slash command (`/analytics`), with timeframe selector (`Today` / `7d` / `30d` / `All`), KPI cards, daily trend chart, Model/Role/Workspace breakdowns, deterministic savings tips, Firewall status summary, CSV/JSON export, and Clear History.
- **Active Quota Firewall** (`src/shared/firewall.ts`, `src/agents/watchdog.ts`, `src/features/turnMeter.ts`, `src/sessions/manager.ts`, `webview/chat/*`):
  - Active by default for confirmed loops (`levity.watchdogAction`, default `"autoStopLoops"`) and configured answer budgets (`levity.answerBudgetAction`, default `"autoStop"`).
  - Configurable Watchdog sensitivity (`levity.watchdogSensitivity`: `"strict" | "balanced" | "relaxed"`, default `"balanced"`).
  - Optional daily quota guardrail (`levity.dailyQuotaLimit`, default `0` = off) checked before sending, with one-click override or "To Gemini (0 quota)" escape hatch.
- **4-language localization** (`en`, `de`, `es`, `zh-cn`) for all new settings, commands, chat cards, and Analytics UI strings.

### Non-Goals
- No cloud backend, no external pricing fetch, no native SQLite dependency (`--no-dependencies` VSIX build stays intact).
- No silent prompt rewriting or forced subagent model injection before sending.
- No license/paywall gating yet (deferred to Project 4).

### Anti-Goals
- **Privacy leaks in analytics:** Never store prompt text, assistant output, file contents, file paths outside workspace basename/key, or API keys in `events.jsonl`.
- **Breaking turns on I/O errors:** Analytics persistence is strictly best-effort; disk errors are logged to OutputChannel and never fail a chat turn.
- **False-positive auto-stops on normal large tasks:** Default `"autoStopLoops"` only auto-cancels unambiguous identical-input tool loops (4× same tool + args under `balanced`), while `stalled` and `burn` warn unless the user opts into `"autoStopAll"`.

---

## 3. Constraints

- **No new npm dependencies:** Pure Node (`node:fs`, `node:path`) + existing React/Vite/esbuild stack.
- **Zero telemetry:** Strictly local files under `context.globalStorageUri/analytics/`.
- **Cross-platform:** Works identically on Windows, macOS, and Linux without native bindings.
- **Localization:** Maintain 4-language parity (`en`, `de`, `es`, `zh-cn`) across `package.nls*.json`, `l10n/bundle.l10n.*.json`, and `l10n/webview/*.json`.
- **Quality gate:** `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` must all pass cleanly.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs |
|---|---|---|
| **A — Local JSONL Ledger + Analytics Tab + Active Firewall *(Chosen)*** | Append-only JSONL store, dedicated `webview/analytics` editor tab reachable from Sidebar Usage card + `/analytics`, active Watchdog/Budget auto-stop (loop auto-stop on by default) + daily limit. | Adds one Vite webview entry, gives users an immediate visual Pro dashboard with zero native deps and 100% cross-platform reliability. |
| **B — Sidebar Summary + `/analytics` Chat Text** | Same JSONL store & firewall, but only a tiny 7-day card in Sidebar + Markdown dump in chat. | Faster, but narrow sidebar cannot display trends/breakdowns well and lacks Pro-tool visual clarity. |
| **C — Native SQLite + Automatic Subagent Prompt Rewriting** | SQLite DB + auto-rewriting prompts to force Flash Lite on research subagents. | Native SQLite breaks `--no-dependencies` VSIX packaging across OSes; silent prompt rewriting surprises users. |

**Picked:** **Approach A**, with **Firewall active by default** (confirmed by user).

---

## 5. Detailed Design

### 5.1 Local JSONL Event Ledger (`src/shared/analytics.ts` & `src/features/analyticsStore.ts`)

#### Event Schema (strictly metadata, no prompts/code/secrets)
```ts
export type AnalyticsEvent = TurnAnalyticsEvent | SavingsAnalyticsEvent;

export interface TurnAnalyticsEvent {
  v: 1;
  type: "turn";
  at: string;              // ISO 8601 timestamp
  sessionId: string;
  workspace?: string;      // workspace folder display name only (e.g. "agy-vscode"), never full home path
  model?: string;          // resolved primary model id/name
  source: "plan" | "reserve";
  durationMs: number;
  stopReason?: string;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    thought: number;
    total: number;
  };
  estimatedUsd?: number;   // populated for source === "reserve" (clearly marked as estimate)
  quotaDeltas: Array<{ group: string; window: string; used: number }>; // fraction 0..1
  agents: Array<{ role: string; main: boolean; model?: string; tokens: number }>;
}

export type SavingsKind =
  | "watchdog_stop"     // Firewall auto-stopped a looping/burning/stalled turn
  | "budget_stop"       // Firewall auto-stopped a turn exceeding answerBudget
  | "model_downgrade"   // User restarted a subagent on a cheaper model (e.g. Flash Lite)
  | "quota_fallback"    // Automatic switch to another quota pool kept work moving
  | "gemini_handoff";   // User copied/offloaded a question via "To Gemini" (0 agy quota)

export interface SavingsAnalyticsEvent {
  v: 1;
  type: "saving";
  at: string;
  kind: SavingsKind;
  workspace?: string;
  detail?: string;         // short non-sensitive label (e.g. model name or tool name, <= 80 chars)
  tokensEstimated?: number;// optional (e.g. handoff package tokens or burned tokens at stop)
}
```

#### Storage & Retention (`src/features/analyticsStore.ts` — pure Node/fs, no `vscode` import)
- File path: `path.join(globalStoragePath, "analytics", "events.jsonl")`.
- `append(event)`: creates directory lazily, appends `JSON.stringify(event) + "\n"`. Never throws to callers (returns `boolean` and invokes optional `onError` logger).
- **Bounded size:** When file size exceeds `MAX_BYTES` (4 MB) or line count exceeds `MAX_EVENTS` (20,000) during compaction check (triggered lazily on append every 200 writes or on `compact()`), rewrite keeping the newest `TRIM_EVENTS` (15,000) valid events atomically via temp file + rename.
- `readAll()`: reads file, parses line-by-line defensively (skips corrupt/truncated/unknown-version lines without failing), returns `AnalyticsEvent[]`.
- `clear()`: truncates/removes `events.jsonl`.

#### Reserve USD Estimation (`estimateReserveUsd` in `src/shared/analytics.ts`)
- Built-in transparent table (USD per 1M tokens — input / cached-input / output) matched by model family substring (e.g., `flash-lite`, `flash`, `pro`/`neon`, plus conservative default fallback) so Reserve turns show an approximate dollar cost (`estimatedUsd`).
- Clearly labeled in UI as **"Est. Reserve API cost (approximate)"** with tooltip noting actual billing comes from Google Cloud.

#### Aggregation, Daily Trend & Deterministic Savings Tips (`aggregateAnalytics` in `src/shared/analytics.ts`)
Input: `(events: AnalyticsEvent[], range: "today" | "7d" | "30d" | "all", now?: number)`.
- `today`: events on the same local calendar day (`YYYY-MM-DD` in local timezone) as `now`.
- `7d`: events with `timestamp >= now - 7 * 86_400_000`.
- `30d`: events with `timestamp >= now - 30 * 86_400_000`.
- `all`: all events.
Output (`AnalyticsSummary`):
- `range`, `turnCount`, `totalTokens`, `cacheHitRate` (`cacheRead / (input + cacheRead)` when `> 0`, else `0`), `reserveUsd`, `reserveTurns`
- `quotaByWindow`: sum of `used` (as percentage `0..N`, e.g. `42.5%` cumulative over range) grouped by `{ group, window }`
- `savings`: `{ total, watchdogStops, budgetStops, modelDowngrades, quotaFallbacks, geminiHandoffs, handoffTokens }`
- `byModel`: sorted desc by tokens (`model`, `turns`, `tokens`, `weeklyQuotaPct`, `reserveUsd`)
- `byRole`: sorted desc by tokens (`role`, `main`, `turns`, `tokens`, `topModel`)
- `byWorkspace`: sorted desc by tokens (`workspace`, `turns`, `tokens`, `weeklyQuotaPct`, `reserveUsd`)
- `daily`: chronological array of local-date buckets (`date: "YYYY-MM-DD"`, `turns`, `tokens`, `weeklyQuotaPct`, `reserveUsd`, `savings`) — zero-filled for `7d` (7 bars) and `30d` (30 bars), actual days for `today`/`all`
- `tips`: up to 3 deterministic, actionable recommendations:
  1. **Expensive subagent role:** A non-main role used ≥ 30 % of subagent tokens and ≥ 50,000 tokens on a `pro`/`neon` model across ≥ 2 turns → recommend switching that role to `flash` or `flash_lite` in Agent Studio (with 1-click **"Open Agent Studio"** CTA).
  2. **Repeated loop stops/alerts:** ≥ 2 `watchdog_stop` events in the range → recommend tightening agent instructions or switching to `strict` sensitivity.
  3. **Low cache efficiency / long sessions:** ≥ 5 turns with average tokens/turn > 150,000 and `cacheHitRate < 0.3` → recommend using `/compact` earlier to save quota.
  4. **High Reserve spend:** `reserveUsd >= 5` → remind to verify AI Studio monthly spending cap and `levity.geminiReserve.monthlyTokenLimit`.
- `exportCsv(events)` and `exportJson(events)`: pure formatters in `src/shared/analytics.ts` (RFC-4180 CSV escaping, formula-injection neutralization for leading `=`, `+`, `-`, `@` in CSV cells!).

#### Recording Hooks in `SessionManager` & `GeminiHandoff`
1. **On turn completion (`SessionManager.prompt` `finally` block):**
   - Record a `TurnAnalyticsEvent` whenever a turn finishes (even if `TurnReceipt` returns `undefined` because quota delta was below `MIN_DELTA` and no subagents ran — we still want `res?.usage`, `model`, `source`, `durationMs`, and `workspace` in Analytics!).
   - Specifically: combine `res?.usage` (from `session/prompt`) with `TurnMeter.finish()` receipt (`buckets` + `agents`), falling back gracefully if either is partial.
2. **On `SavingsAnalyticsEvent`:**
   - `watchdog_stop`: when Active Firewall cancels a turn due to Watchdog alert.
   - `budget_stop`: when Active Firewall cancels a turn due to `answerBudget`.
   - `model_downgrade`: in `SessionManager.restartSubagent()` when target model is cheaper (`flash_lite` or `flash` replacing non-lite).
   - `quota_fallback`: inside `QuotaFallback` `hint` callback in `SessionManager` when `h.kind === "switch"` or `h.kind === "reserve"`.
   - `gemini_handoff`: add an optional `onCopied?: (tokens: number) => void` callback on `GeminiHandoff` (invoked when the user clicks **Copy & open Gemini**), wired through `ChatPanel` → `SessionManager` to record `kind: "gemini_handoff"` with `tokensEstimated`.

---

### 5.2 Active Quota Firewall (`src/shared/firewall.ts`, `src/agents/watchdog.ts`, `src/features/turnMeter.ts`)

#### New Settings (`package.json` + 4 `package.nls*.json` files)
| Setting | Type / Enum | Default | Description |
|---|---|---|---|
| `levity.watchdogAction` | `"autoStopLoops" \| "autoStopAll" \| "warn"` | **`"autoStopLoops"`** | What the Watchdog does when triggered: auto-stop confirmed loops (warn on stall/burn), auto-stop on any alert, or warn only. |
| `levity.watchdogSensitivity` | `"strict" \| "balanced" \| "relaxed"` | `"balanced"` | Thresholds for loop repeats, stall duration, and token burn rate. |
| `levity.answerBudgetAction` | `"autoStop" \| "warn"` | **`"autoStop"`** | What happens when `levity.answerBudget` (> 0) is reached mid-turn: stop automatically or warn only. |
| `levity.dailyQuotaLimit` | `number` (`0..100`) | `0` | Optional daily self-imposed limit in % of a weekly quota (`0` = off). Warns before sending a new prompt once reached. |

#### Pure Firewall Logic (`src/shared/firewall.ts` — zero `vscode` imports)
- `watchdogThresholds(sensitivity)`:
  - `"strict"`: `{ loopWindow: 6, loopRepeats: 3, stallMs: 5 * 60_000, burnTokens: 750_000, burnOutputTokens: 75_000 }`
  - `"balanced"`: `{ loopWindow: 8, loopRepeats: 4, stallMs: 10 * 60_000, burnTokens: 1_500_000, burnOutputTokens: 150_000 }`
  - `"relaxed"`: `{ loopWindow: 10, loopRepeats: 6, stallMs: 20 * 60_000, burnTokens: 3_000_000, burnOutputTokens: 300_000 }`
- `shouldAutoStopWatchdog(kind: WatchAlert["kind"], action: WatchdogAction): boolean`:
  - `"warn"` → `false`
  - `"autoStopLoops"` → `kind === "loop"`
  - `"autoStopAll"` → `true`
- `shouldAutoStopBudget(action: BudgetAction): boolean`: `action === "autoStop"`.
- `dailyWeeklyQuotaUsedPct(events: AnalyticsEvent[], now?: number): number`: sums max weekly-window `used` delta per turn across today's local-day `turn` events (returned as `0..100+` percent).
- `checkDailyQuotaLimit(usedPct: number, limitPct: number): { exceeded: boolean; usedPct: number; limitPct: number }`: returns `exceeded: limitPct > 0 && usedPct >= limitPct`.

#### Watchdog Update (`src/agents/watchdog.ts`)
- Update `Watchdog` constructor/methods to accept dynamic thresholds (`() => WatchdogThresholds` or optional thresholds parameter on `check(nodes, now, thresholds)`), preserving backwards-compatible defaults (`balanced`) so all existing tests pass without modification.
- Extend `WatchAlert` in `src/shared/protocol.ts` with optional `autoStopped?: boolean`.

#### Wiring Active Auto-Stop in `SessionManager`
- **Watchdog auto-stop (`manager.ts` `watch()`):**
  - Read `levity.watchdogSensitivity` and `levity.watchdogAction`.
  - For each new alert from `dog.check(nodes, Date.now(), thresholds)`:
    - Compute `autoStop = panel.busy && shouldAutoStopWatchdog(alert.kind, action)`.
    - If `autoStop`:
      - Set `alert.autoStopped = true`.
      - Call `this.cancel(panel)`.
      - Record `SavingsAnalyticsEvent { kind: "watchdog_stop", detail: `${alert.kind}:${alert.detail}`, tokensEstimated }`.
    - Post `{ type: "watchAlert", alert }` to `panel` and notify if unfocused (or always notify on auto-stop so user sees why the turn stopped).
- **Answer budget auto-stop (`manager.ts` `TurnMeter` `onBudget`):**
  - Read `levity.answerBudgetAction`.
  - Compute `autoStop = panel.busy && shouldAutoStopBudget(action)`.
  - If `autoStop`:
    - Call `this.cancel(panel)`.
    - Record `SavingsAnalyticsEvent { kind: "budget_stop", detail: `${used.toFixed(1)}% / ${budget}%` }`.
  - Post `{ type: "budgetHit", used, budget, autoStopped: autoStop }` (extend `HostToChat` `budgetHit` with optional `autoStopped?: boolean`).
- **Daily quota guardrail (pre-send check in `webview/chat/App.tsx` + host push):**
  - Host pushes `{ type: "dailyGuard", usedPct, limitPct }` to open chat panels on init, config change, and after every recorded turn.
  - In `webview/chat/App.tsx` `onSend`: if `limitPct > 0 && usedPct >= limitPct` and not overridden for today (`dailyOverrideDate === localDateKey()`), show a clean hold card (`DailyLimitCard`) above the composer with 3 buttons:
    - **Send anyway today** (sets in-session override for today's date and sends immediately)
    - **To Gemini (0 agy quota)** (opens the Gemini Handoff preview for this prompt!)
    - **Cancel** (returns text to input)

#### Updated Chat Cards (`webview/chat/TurnCards.tsx`)
- `WatchCard`: when `alert.autoStopped` is true, display title **"Quota Firewall · Turn stopped"** with shield icon, explain why it stopped, hide the redundant `"Stop answer"` button, and keep **"Restart on Flash Lite"** + **"Open agent map"** prominent.
- `BudgetCard`: when `autoStopped` is true, display **"Quota Firewall · Answer budget reached"** and explain that Levity stopped the turn automatically (hiding the `"Stop answer"` button).

---

### 5.3 Analytics Dashboard Panel (`src/views/analyticsPanel.ts` & `webview/analytics/*`)

- **Entry points:**
  - New command `levity.openAnalytics` (`"Open Usage Analytics"`, icon `$(graph)`).
  - Small chart icon button (`Icon name="chart"`) in the Sidebar Usage card header (`webview/sidebar/App.tsx`, right next to the Refresh button).
  - New local slash command `/analytics` in `webview/chat/slash.ts` & `webview/chat/App.tsx`.
- **Vite build:** add `analytics: "webview/analytics/main.tsx"` to `vite.config.mts`.
- **Protocol (`src/shared/protocol.ts`):**
  - `HostToAnalytics`: `{ type: "init"; locale: string }` | `{ type: "data"; summary: AnalyticsSummary; firewall: FirewallStatus }` | `ThemeMessage`
  - `AnalyticsToHost`: `{ type: "ready" }` | `{ type: "setRange"; range: AnalyticsRange }` | `{ type: "export"; format: "csv" | "json" }` | `{ type: "clear" }` | `{ type: "openSettings"; query?: string }` | `{ type: "openStudio" }`
- **UI Layout (`webview/analytics/App.tsx` + `analytics.css`):**
  - **Header:** Title + timeframe segmented switcher (`Today` / `7 days` / `30 days` / `All time`) + `Export CSV` / `Export JSON` / `Clear` buttons.
  - **Firewall Status Banner:** Compact strip showing active protection (`Watchdog: Auto-stop loops (Balanced)` · `Answer budget: off / X%` · `Daily limit: X% / Y%`) with 1-click **Configure Firewall** button (`openSettings("levity.watchdog")`).
  - **KPI Strip (4 cards):**
    1. **Quota Used** (cumulative weekly % & 5h % in range + turns)
    2. **Tokens & Cache** (total tokens + cache hit rate %)
    3. **Est. Reserve Cost** (`$X.XX` across N Reserve turns, or `$0.00` if unused)
    4. **Saved by Levity** (total interventions: loops stopped, downgrades, fallbacks, 0-quota handoffs)
  - **Savings Tips Card** (shown when `summary.tips.length > 0`): crisp recommendations with direct action button (`Open Agent Studio` or `Firewall Settings`).
  - **Daily Activity Chart:** Pure SVG/CSS responsive bar chart (zero chart-library dependencies!) toggleable between **Tokens** and **Weekly Quota %**, with hover tooltips showing date, turns, tokens, quota %, and savings.
  - **3 Breakdown Tables (responsive grid):**
    1. **By Model** (model, turns, tokens, weekly quota %, est. Reserve $)
    2. **By Subagent Role** (role, primary model, turns, tokens, % share bar)
    3. **By Project / Workspace** (workspace name, turns, tokens, weekly quota %)
  - **Empty state:** Clear, friendly explanation that Levity records usage locally as you chat (zero telemetry) with a quick CTA to open settings or start a session.
- **Live updates:** `AnalyticsPanel.refresh()` called whenever `AnalyticsStore` appends or clears, or when Firewall settings change (`levity.watchdog*`, `levity.answerBudget*`, `levity.dailyQuotaLimit`).

---

## 6. Verification Plan

1. **Automated unit tests:**
   - `test/analytics.test.ts`:
     - `AnalyticsStore`: append, defensive skip of corrupt JSONL lines, atomic rotation/trimming past max events, clear, error-resilience on unwritable path.
     - `aggregateAnalytics`: timeframe boundaries (`today` local calendar day, `7d`, `30d`, `all`), cache hit rate, per-model/role/workspace aggregation, daily zero-fill, `estimateReserveUsd`, deterministic savings tips triggers, CSV formula-injection escaping (`=`, `+`, `-`, `@`).
   - `test/firewall.test.ts`:
     - `watchdogThresholds` for `strict`/`balanced`/`relaxed` integrated with `Watchdog.check(...)` (verifying `strict` triggers loop at 3 repeats while `balanced` waits for 4 and `relaxed` waits for 6).
     - `shouldAutoStopWatchdog` matrix (`autoStopLoops` stops `loop` only, `autoStopAll` stops all 3, `warn` stops none).
     - `shouldAutoStopBudget`, `dailyWeeklyQuotaUsedPct`, `checkDailyQuotaLimit`.
   - `test/lang.test.ts` (existing localization test) verifies 4-language parity across all new keys.
2. **Full quality gate:**
   - `npm run typecheck && npm run lint && npm test && npm run build`
   - Verify `dist/webview/analytics.js` and `dist/webview/analytics.css` build cleanly.

---

## 7. Left to the Builder

- Exact SVG path shapes for `chart` and `shield` icons in `webview/shared/Icon.tsx`.
- Exact CSS layout tokens/spacing in `webview/analytics/analytics.css` (matching existing `studio.css`/`base.css` theme variables across Dark, Light, and High Contrast VS Code themes).
- Exact pricing constants in `estimateReserveUsd` (current public Gemini API list rates per 1M tokens, clearly commented as approximate estimates).
