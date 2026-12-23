# AGENTS.md — Levity

Levity is an unofficial, MIT-licensed, zero-telemetry VS Code / Open VSX extension (`v0.11.0`, TypeScript + React + Vite + esbuild) wrapping the Antigravity CLI (`agy`) and local Claude Code ACP (`@agentclientprotocol/claude-agent-acp`).

## Commands

Run before completing code changes:
- `npm run typecheck` — `tsc --noEmit -p . && tsc --noEmit -p tsconfig.test.json`
- `npm run lint` — `node scripts/lint.mjs` (architecture/security/a11y/release checks)
- `npm test` — `tsx --test test/*.test.ts` (includes strict i18n parity in `test/lang.test.ts`)
- `npm run build` — builds `dist/extension.js`, Vite webviews, and `dist/webview/replay.js`
- `npm run package` — builds and packages `levity-<version>.vsix` (gitignored)

## Repository Layout

- `src/agy/` — `agy` CLI locator, ACP connection, usage, setup, installer, remote control, catalog/skills
- `src/acp/` — local Multi-ACP providers (e.g. `claudeProvider.ts`)
- `src/agents/` — `brain/` reader, watcher, `claudeAgents.ts` (Claude subagents from local transcripts, read-only), watchdog, Agent Studio YAML teams, replay, demo replay
- `src/sessions/` — `SessionManager`, reserve coordinator, prompt library, tools/remote services, search
- `src/features/` — quota fallback, quota queue, Gemini Reserve (API), turn meter, local analytics store
- `src/handoff/` — **vscode-free** Gemini (Web) clipboard handoff engine: packing, local file matching (`related.ts`), secrets, ignore, edits, answer parser, browser & right-drawer window docking (`windowDock.ts`)
- `src/editor/` — diff provider, undoable change tracker, editor context tracker, agent gutter marks
- `src/views/` — VS Code panels & sidebar (`chatPanel.ts`, `geminiHandoff.ts`, `webviewHtml.ts`, `analyticsPanel.ts`, `studioPanel.ts`, `replayPanel.ts`, `agentMapPanel.ts`, `catalogPanel.ts`, `whatsNewPanel.ts`)
- `src/shared/` — pure host+webview code (`protocol.ts`, `paths.ts`, `defaultConfig.ts`, `cacheHealth.ts`, `firewall.ts`, `contextText.ts`, `quota.ts`, `analytics.ts`, `prSummary.ts`)
- `webview/` — React webviews (`chat/`, `sidebar/`, `agents/`, `studio/`, `replay/`, `analytics/`, `catalog/`, `shared/`)
- `l10n/` — `webview/{de,es,zh-cn}.json` and `bundle.l10n.{de,es,zh-cn}.json` (`package.nls.{,de,es,zh-cn}.json` at root)
- `test/` — Node test runner suite via `tsx`

## Hard Invariants (Do Not Break)

- **Zero Telemetry & Privacy**: Never add analytics endpoints, remote tracking pixels, or prompt logging. External HTTPS images are allowed only in `catalog`, never in `chat` (`src/views/webviewHtml.ts`).
- **Google Antigravity ToS & Handoff Isolation**: `src/handoff/` must stay `vscode`-free. Neither `src/handoff/` nor `src/views/geminiHandoff.ts` may import from `src/agy/` or `src/sessions/`. Gemini (Web) handoff is strictly user-driven via clipboard (never scrape/control/inject into Gemini pages, never read browser cookies, never auto-send prompts).
- **Security Rules (`scripts/lint.mjs`)**:
  - Never use `terminal.sendText` with `agy.path` (use `shellPath`/`shellArgs`).
  - Never allow plain `http:` links in `src/views/` (`openExternal` checks must stay `https:`).
  - Validate paths with `insideRoot` / block UNC/SMB paths and `.git` / secret paths.
  - Never place `aria-hidden="true"` on interactive elements with `onClick`.
  - Never add a persistent secret allowlist or blind whitespace fallback in `src/handoff/edits.ts`.
  - Never bind `Ctrl+Alt+G` by default (`AltGr` collision on German Windows keyboards).
- **Package Hygiene**: Never set `"private": true`, never add `"Other"` to `categories`, keep `engines.node` defined.

## Localization & Product Conventions

- Every new `t("...")` in `webview/` and `tr("...")` in `src/` must exist in `de`, `es`, and `zh-cn` with matching `{0}`, `{1}` placeholders (`test/lang.test.ts` enforces full parity; German `de` is the reference file).
- German UI strings consistently use the formal **"Sie"** form.
- Naming: **`Levity Relay`** is the feature (never translated, never contains "Gemini"), **`Gemini (Web)`** its target (clipboard handoff, 0 `agy` quota) vs. **`Gemini Reserve (API)`** / **`Gemini-Reserve (API)`** (own API key).
- UI texts say **Antigravity**, or **Antigravity CLI** where the program itself is meant (install, update, version). `agy` appears only in commands, setting names, code and logs.
- Do not double-count `gemini_handoff` (copied) and `gemini_handoff_answered` (pasted back) in Analytics savings.
- Keep **this file** concise (< 100 lines): update it only for lasting architecture/rule changes, never as a per-run journal (use `/mirror` and `git diff` for short-term deltas).
