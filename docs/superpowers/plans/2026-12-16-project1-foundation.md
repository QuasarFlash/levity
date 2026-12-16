# Project 1: Product Sharpening, Decluttering & Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the redundant Project Page, default-collapse the sidebar's `MCP, plugins & skills` section, move Team Presets from `globalState` to Git-native YAML files (`.agents/teams/*.yaml` + `~/.gemini/config/teams/*.yaml`) with lossless migration, extract `SetupAuthService` and `ReserveCoordinator` out of `src/sessions/manager.ts`, and fix manifest/repo hygiene.

**Architecture:** Cleanly delete the Project Page vertical slice (host, webview, Vite entry, protocol, commands) while keeping Clipboard Handoff and Catalog untouched. Add a pure Node/YAML storage layer (`src/agents/teams.ts`) mirroring `src/agents/studio.ts`, wire per-team file operations into `StudioPanel`/`SessionManager`/Studio React UI, and extract two dependency-injected services from `SessionManager` following the existing `ToolsCatalogService`/`RemoteControlService` pattern.

**Tech Stack:** TypeScript 7, Node.js `>=20`, VS Code Extension API `^1.90.0`, React 19, Vite 8, esbuild, `yaml`, `tsx --test` (`node:test` + `node:assert/strict`).

**Spec:** [docs/superpowers/specs/2026-12-16-project1-foundation-design.md](file:///c:/Software/agy-vscode/docs/superpowers/specs/2026-12-16-project1-foundation-design.md)

## Global Constraints

- **No new npm dependencies:** `yaml` is already in `package.json`; add zero packages.
- **Zero telemetry:** All storage is strictly local; no network calls added.
- **Security:** Enforce `insideRoot(...)`, `!isUncPath(...)`, and strict team slug validation (`/^[a-z0-9][a-z0-9_-]{0,63}$/i`) on every team file operation.
- **Forward-compatible YAML:** Round-trip save must preserve unknown top-level and per-member YAML keys (e.g. future `gates:` in Project 4).
- **4-language localization:** Update `en`, `de`, `es`, `zh-cn` (`package.nls*.json`, `l10n/bundle.l10n.*.json`, `webview/shared/i18n.ts`) for all added/removed/changed strings.
- **Preserve uncommitted working-tree improvements:** Do **not** revert or overwrite existing uncommitted changes in `CHANGELOG.md`, `webview/chat/App.tsx`, `webview/chat/chat.css`, `webview/sidebar/App.tsx`, and `webview/sidebar/sidebar.css`.
- **Quality gate:** Every task leaves `npm run typecheck`, `npm run lint`, and `npm test` green; final verification also runs `npm run build`.

## Review Focus

1. **Non-ASCII / punctuation-only team names (e.g. `"代码审查"`, `"!!!"`)** — `slugifyTeamId` must emit a valid `TEAM_ID_RE` slug (never empty/unsafe) and deduplicate collisions (`-2`, `-3`, …). *(Pinned in Task 3)*
2. **Malformed YAML or missing/invalid `members` in `.agents/teams/*.yaml`** — `listStudioTeams` must skip broken files defensively and still return valid sibling teams. *(Pinned in Task 3)*
3. **Unknown top-level & per-member YAML keys (e.g. `gates:`)** — `teamFileContent` must preserve them untouched across Studio round-trip saves. *(Pinned in Task 3)*
4. **Legacy `globalState` migration edge cases (`undefined` vs `[]` vs custom teams)** — `[]` stays empty (never resurrects defaults), custom teams migrate without overwriting existing files, and `undefined` seeds `defaultTeams()` once. *(Pinned in Task 3)*
5. **Cross-scope duplicate IDs & path-traversal / collision guards** — Workspace shadows Global in Sidebar & `runTeamById`, Studio keys by `path ?? id` and runs by `path`, UNC/outside-root paths are rejected, and moving a team onto an existing file fails without overwriting or deleting the source. *(Pinned in Tasks 3 & 4)*

---

### Task 1: Hygiene Fixes & Complete Removal of Project Page

**Files:**
- Delete:
  - `levity-0.7.0.vsix`, `levity-0.7.1.vsix`, `levity-0.7.2.vsix`, `levity-0.7.3.vsix`, `levity-0.8.0.vsix`, `levity-0.8.1.vsix`
  - `src/views/projectPanel.ts`
  - `src/agents/project.ts`
  - `src/views/transcriptDocs.ts`
  - `webview/project/App.tsx`, `webview/project/main.tsx`, `webview/project/project.css`
  - `test/project.test.ts`
- Modify:
  - `package.nls.json:41,63,69`
  - `package.nls.de.json:63,69`, `package.nls.es.json:63,69`, `package.nls.zh-cn.json:63,69`
  - `package.json:255-260,322-327`
  - `vite.config.mts:21`
  - `src/extension.ts:8-9,19-40,45-51`
  - `src/sessions/manager.ts:38,274,394-397,1787-1795`
  - `src/views/sidebar.ts:118-122`
  - `src/views/whatsNewPanel.ts:16,49`
  - `src/shared/protocol.ts:153-191,733`
  - `webview/sidebar/App.tsx` (remove `openProject` action + menu button only; preserve uncommitted menu improvements)
  - `media/walkthrough/shape.md:8`
  - `README.md` (remove Project Page bullet)

**Interfaces:**
- Consumes: none
- Produces: clean codebase without `ProjectPanel`, `TranscriptDocs`, `ProjectData`, `HostToProject`, `ProjectToHost`, `levity.openProject`, or root `.vsix` binaries.

- [ ] **Step 1: Delete stale `.vsix` files and Project Page source/webview/test files**

Remove the 6 root `levity-0.*.vsix` files and delete `src/views/projectPanel.ts`, `src/agents/project.ts`, `src/views/transcriptDocs.ts`, `webview/project/` directory, and `test/project.test.ts`.

- [ ] **Step 2: Fix `package.nls.json` double prefix and remove `levity.openProject` from manifest, NLS, walkthrough & README**

1. In `package.nls.json`: change `"cmd.removeGeminiReserve": "Levity: Remove Gemini reserve"` to `"cmd.removeGeminiReserve": "Remove Gemini reserve"`.
2. Remove `"cmd.openProject"` from `package.nls.json`, `package.nls.de.json`, `package.nls.es.json`, `package.nls.zh-cn.json` and remove the `[Open Project Page](command:levity.openProject)` segment from `wt.shape.desc` in all 4 NLS files.
3. In `package.json`: remove the `levity.openProject` command entry and its `editor/title` menu entry.
4. In `media/walkthrough/shape.md`: remove line 8 (`Open Project Overview`).
5. In `README.md`: remove the **Project page** bullet under `## More highlights`.

- [ ] **Step 3: Remove Project Page wiring from host, protocol, Vite, and Sidebar webview**

1. `vite.config.mts`: remove `project: "webview/project/main.tsx"`.
2. `src/shared/protocol.ts`: remove lines 153–191 (`ProjectFileInfo`, `ProjectSessionInfo`, `ProjectData`, `BrainInfo`, `HostToProject`, `ProjectToHost`) and `| { type: "openProject"; sessionId?: string; cwd?: string }` from `SidebarToHost`.
3. `src/extension.ts`: remove `TranscriptDocs`, `ProjectPanel`, `projectDeps`, `rulesWatcher`, `TRANSCRIPT_SCHEME` registration, `levity.openProject` command, and `manager.openProjectPage` assignment.
4. `src/sessions/manager.ts`: remove `ProjectPanel` import, `ProjectPanel.broadcastTheme(theme)`, `openProject` callback in `showWhatsNew()`, `openProjectPage`, and unused getters (`brainRoot`, `toolsState`, `workspaceFolder`, `sessionItems` — keep any getter still called outside `extension.ts`).
5. `src/views/sidebar.ts`: remove `case "openProject"`.
6. `src/views/whatsNewPanel.ts`: remove `openProject` from `WhatsNewDeps` and `else if (action === "project")`.
7. `webview/sidebar/App.tsx`: remove `openProject` helper and the `Open project` `<button role="menuitem">` inside the session menu without touching the uncommitted menu-positioning/right-click changes.

- [ ] **Step 4: Verify no dangling Project Page references and all checks pass**

Run:
```pwsh
npm run typecheck && npm run lint && npm test && npm run build
```
Expected: `tsc` exits 0, `Lint OK`, all tests pass, `dist/webview/` contains no `project.js` or `project.css`.

- [ ] **Step 5: Commit Task 1**

Stage only Task 1 files (do **not** accidentally discard uncommitted `webview/chat/*` or `CHANGELOG.md` changes; commit Task 1 changes cleanly or keep unrelated uncommitted files unstaged):
```pwsh
git add -A src/ webview/project vite.config.mts package.json package.nls*.json media/walkthrough/shape.md README.md test/project.test.ts
git add -p webview/sidebar/App.tsx
```
(Or if committing together on a clean working branch, commit the Project Page removal & hygiene fix clearly with message `refactor: remove Project Page and fix manifest/repo hygiene`.)

---

### Task 2: Calm Sidebar (`MCP, plugins & skills` Collapsed by Default)

**Files:**
- Modify: `webview/sidebar/App.tsx:33-60`
- Test: `test/sidebar-ui.test.ts` (or add to `test/ux-helpers.test.ts`)

**Interfaces:**
- Consumes: `getState` / `setState` in `webview/shared/vscode.ts`
- Produces: exported pure helper `initialSidebarUi(saved: unknown): SidebarUiState` in `src/shared/sidebarUi.ts` (usable by both `webview/sidebar/App.tsx` and Node unit tests).

- [ ] **Step 1: Write the failing test in `test/ux-helpers.test.ts`**

Add tests asserting:
1. `initialSidebarUi(undefined)` returns `toolsOpen: false`, `sessionsOpen: true`, `studioOpen: true`, `scope: "workspace"`, `query: ""`.
2. `initialSidebarUi({ v: 4, toolsOpen: true, scope: "all", query: "foo" })` migrates to the calmer v5 default (`toolsOpen: false`) while preserving `scope: "all"` and `query: "foo"`.
3. `initialSidebarUi({ v: 5, toolsOpen: true, sessionsOpen: false })` preserves the user's explicit v5 choice (`toolsOpen: true`, `sessionsOpen: false`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test test/ux-helpers.test.ts`
Expected: FAIL (`Cannot find module '../src/shared/sidebarUi'`).

- [ ] **Step 3: Implement `src/shared/sidebarUi.ts` and wire `webview/sidebar/App.tsx`**

1. Create `src/shared/sidebarUi.ts` exporting `SIDEBAR_UI_VERSION = 5`, `SidebarUiState`, and `initialSidebarUi(saved?: Partial<SidebarUiState> & { v?: number }): SidebarUiState`:
   - `toolsOpen`: `saved?.v === 5 ? (saved.toolsOpen ?? false) : false`
   - `query`: `saved?.v === 4 || saved?.v === 5 ? (saved.query ?? "") : ""`
   - preserves `accountOpen`, `quotasExpanded`, `studioOpen`, `sessionsOpen`, `showAll`, `scope`.
2. In `webview/sidebar/App.tsx`: replace inline `UiState` init with `initialSidebarUi(getState())` and persist `{ ...ui, v: SIDEBAR_UI_VERSION }`.

- [ ] **Step 4: Run tests & build**

Run: `npm run typecheck && npx tsx --test test/ux-helpers.test.ts && npm run build`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

Commit `src/shared/sidebarUi.ts`, `webview/sidebar/App.tsx`, `test/ux-helpers.test.ts` with message `ux: collapse MCP, plugins & skills section in sidebar by default`.

---

### Task 3: Git-Native YAML Teams Storage & Migration (`src/agents/teams.ts`)

**Files:**
- Create: `src/agents/teams.ts`
- Modify: `src/shared/protocol.ts:218-228` (`TeamPreset` adds optional `scope?: "workspace" | "global"` and `path?: string`)
- Test: `test/teams.test.ts`

**Interfaces:**
- Consumes: `TeamMember`, `TeamPreset` from `src/shared/protocol.ts`; `withIds` from `src/shared/team.ts`; `yaml` package.
- Produces (`src/agents/teams.ts`):
  - `TEAM_ID_RE: RegExp` (`/^[a-z0-9][a-z0-9_-]{0,63}$/i`)
  - `teamDir(scope: "workspace" | "global", workspace: string | undefined, home?: string): string | undefined`
  - `slugifyTeamId(name: string, existingIds?: Iterable<string>): string`
  - `teamFromYaml(text: string, file: string, scope: "workspace" | "global"): TeamPreset | null`
  - `teamToYaml(team: TeamPreset, extra?: { top?: Record<string, unknown>; members?: Map<string, Record<string, unknown>> }): string`
  - `teamFileContent(team: TeamPreset, previousPath?: string): string`
  - `listStudioTeams(workspace: string | undefined, home?: string): TeamPreset[]`
  - `effectiveTeams(teams: TeamPreset[]): TeamPreset[]` (deduplicates by `id`, keeping first = workspace-wins)
  - `validateTeam(team: TeamPreset): string | undefined`
  - `migrateOrSeedTeams(opts: { legacy: TeamPreset[] | undefined; migrated: boolean; globalDir: string; defaults: () => TeamPreset[] }): { migratedNow: boolean; written: number }`

- [ ] **Step 1: Extend `TeamPreset` in `src/shared/protocol.ts` and write failing tests in `test/teams.test.ts`**

Add `scope?: "workspace" | "global"; path?: string;` to `TeamPreset`.

Write `test/teams.test.ts` covering all spec requirements + Review Focus items 1–5:
1. `slugifyTeamId`: ASCII (`"Review Squad"` → `"review-squad"`), collision suffixing (`["review-squad"]` → `"review-squad-2"`), non-ASCII & punctuation-only (`"代码审查"`, `"!!!"`) produce valid `TEAM_ID_RE` slugs (never empty).
2. `teamFromYaml` & `teamFileContent` round-trip:
   - Valid YAML parses `id`, `name`, `members` (with normalized `id`, `after`, `model`).
   - Hand-edited YAML missing `id` falls back to filename stem (`path.basename(file, ext)`).
   - Malformed YAML or missing/empty `members` returns `null` (and `listStudioTeams` skips it without hiding valid sibling `.yaml`/`.yml` files).
   - Unknown top-level keys (e.g. `gates: [{ command: "npm test" }]`) and unknown per-member keys (e.g. `timeoutSec: 120`) in `previousPath` are preserved verbatim on round-trip save.
3. `listStudioTeams` & `effectiveTeams`:
   - Reads `.agents/teams/*.{yaml,yml}` (workspace) and `~/.gemini/config/teams/*.{yaml,yml}` (global), workspace listed before global.
   - When both scopes contain `id: "review"`, `listStudioTeams` returns both (with distinct `scope` and `path`), while `effectiveTeams` returns only the workspace entry.
4. `validateTeam`: rejects invalid `id` (e.g. `"../evil"`, `""`), empty `name`, or empty `members` / member without `agent`.
5. `migrateOrSeedTeams`:
   - `migrated: false, legacy: [customTeam]` → writes `customTeam` to `globalDir/<id>.yaml`, does NOT overwrite an existing `<id>.yaml`, returns `migratedNow: true`.
   - `migrated: false, legacy: []` → writes 0 files (preserves intentional empty deletion from v0.8.1!), returns `migratedNow: true`.
   - `migrated: false, legacy: undefined` and empty `globalDir` → seeds `defaults()` as real `.yaml` files (`review.yaml`, `research.yaml`), returns `migratedNow: true`.
   - `migrated: true` → no-op (`migratedNow: false, written: 0`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test test/teams.test.ts`
Expected: FAIL (`Cannot find module '../src/agents/teams'`).

- [ ] **Step 3: Implement `src/agents/teams.ts`**

Implement all exported functions in `src/agents/teams.ts` using `node:fs`, `node:os`, `node:path`, `YAML` from `"yaml"`, and `withIds` from `"../shared/team"`:
- `teamDir`: `"global"` → `path.join(home, ".gemini", "config", "teams")`, `"workspace"` → `workspace ? path.join(workspace, ".agents", "teams") : undefined`.
- `slugifyTeamId`: lowercase ASCII slug (`[^a-z0-9_-]+` → `-`, trim leading/trailing `-_`, slice 60 chars); if empty or fails `TEAM_ID_RE`, use `team-${Date.now().toString(36)}`; deduplicate against `existingIds` with `-2`, `-3`, …
- `teamFromYaml`: parse via `YAML.parse`, validate object + non-empty `members` array with `agent` strings, resolve `id` (YAML `id` if matches `TEAM_ID_RE`, else filename stem sanitized), normalize `model` (`inherit|flash_lite|flash|pro`, default `"inherit"`), run `withIds(members)`.
- `teamFileContent`: if `previousPath` exists and parses as YAML object, extract unknown top-level keys (outside `id`, `name`, `members`) and unknown per-member keys (outside `id`, `agent`, `model`, `brief`, `after`, indexed by member `id`), merge into output before `YAML.stringify(..., { lineWidth: 0 })`.
- `listStudioTeams`: scan workspace dir then global dir for `.yaml`/`.yml` files, sort by `name.localeCompare` within each scope, return `[...workspaceTeams, ...globalTeams]`.
- `migrateOrSeedTeams`: idempotent migration/seeding per spec Section 5.3; never overwrites existing files.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && npx tsx --test test/teams.test.ts`
Expected: All tests in `test/teams.test.ts` PASS.

- [ ] **Step 5: Commit Task 3**

Commit `src/shared/protocol.ts`, `src/agents/teams.ts`, `test/teams.test.ts` with message `feat: add Git-native YAML team storage and lossless globalState migration`.

---

### Task 4: Wire YAML Teams into Studio, Sidebar, FileSystemWatcher & Protocol

**Files:**
- Modify: `src/shared/protocol.ts:240-258`
- Modify: `src/views/studioPanel.ts`
- Modify: `src/sessions/manager.ts:250-260,1464-1518`
- Modify: `webview/studio/App.tsx:294-380`
- Modify: `webview/studio/studio.css`
- Modify: `webview/shared/i18n.ts`
- Modify: `l10n/bundle.l10n.de.json`, `l10n/bundle.l10n.es.json`, `l10n/bundle.l10n.zh-cn.json`
- Test: `test/teams.test.ts` (add security/collision tests for `resolveTeamTargetPath` helper)

**Interfaces:**
- Consumes: all exports from `src/agents/teams.ts` (Task 3).
- Produces:
  - Updated `HostToStudio`: adds `{ type: "teamSaved"; id: string; path: string }`
  - Updated `StudioToHost`: replaces `saveTeams` with `{ type: "saveTeam"; team: TeamPreset; previousPath?: string }`, `{ type: "deleteTeam"; path: string; name: string }`, and updates `runTeam` to `{ type: "runTeam"; teamId: string; path?: string; task: string }`
  - Pure testable path/collision resolver in `src/agents/teams.ts` (e.g., `resolveTeamSavePath(team, targetDir, previousPath, allowedRoots)` enforcing `insideRoot`, `!isUncPath`, and collision rejection)
  - Shared `loadStudioTeams(context, workspace)` helper in `src/views/studioPanel.ts` (used by both `StudioPanel` and `SessionManager`)

- [ ] **Step 1: Write failing tests for team save-path security & cross-scope collision in `test/teams.test.ts`**

Add tests for `resolveTeamSavePath`:
1. Rejects invalid `id` or UNC `previousPath` (`\\server\share\a.yaml`).
2. Editing in-place keeps `previousPath` (even if `.yml`).
3. Moving from Global → Workspace when `<workspace>/.agents/teams/<id>.yaml` already exists returns `{ error: ... }` without modifying or deleting the source file.
4. Moving from Global → Workspace when target does not exist returns `{ target, removePrevious: previousPath }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test test/teams.test.ts`
Expected: FAIL (`resolveTeamSavePath` not exported).

- [ ] **Step 3: Implement `resolveTeamSavePath` and wire `protocol.ts`, `studioPanel.ts`, `manager.ts`**

1. `src/agents/teams.ts`: implement `resolveTeamSavePath` using `insideRoot` and `isUncPath` from `../util/security`.
2. `src/shared/protocol.ts`: update `HostToStudio` (`teamSaved`) and `StudioToHost` (`saveTeam`, `deleteTeam`, `runTeam` with optional `path`).
3. `src/views/studioPanel.ts`:
   - Export `TEAMS_MIGRATED_KEY = "levity.teamsMigratedV1"` and `loadStudioTeams(context: vscode.ExtensionContext, workspace: string | undefined): TeamPreset[]` (runs `migrateOrSeedTeams` once, updates `TEAMS_MIGRATED_KEY`, returns `listStudioTeams(workspace)`).
   - Add `allowedTeamRoots()` and `isAllowedTeamFile(file)` mirroring `isAllowedAgentFile`.
   - Restrict `openFile` to `isAllowedAgentFile(file) || isAllowedTeamFile(file)` (hardens `openFile` as well!).
   - Replace `case "saveTeams"` with `case "saveTeam"` (validates, resolves path via `resolveTeamSavePath`, writes YAML via `teamFileContent`, removes moved `previousPath`, posts `{ type: "teamSaved", id, path }`, calls `onChange()` + `pushState()`) and `case "deleteTeam"` (modal confirmation, verifies `isAllowedTeamFile`, unlinks file, calls `onChange()` + `pushState()`).
   - Update `case "runTeam"` to find by `m.path ? t.path === m.path : t.id === m.teamId` so shadowed global teams run accurately from Studio.
4. `src/sessions/manager.ts`:
   - Add FileSystemWatchers for `**/{.agents,.agent,_agents,_agent}/teams/**/*.{yaml,yml}` and `~/.gemini/config/teams/**/*.{yaml,yml}` wired to `studioDirty`.
   - Update `teams()` to call `loadStudioTeams(this.context, this.workspaceCwd)`.
   - Update `studioSummary()` to use `effectiveTeams(this.teams())` (deduplicated by `id`, workspace wins) so Sidebar never renders duplicate React keys.
   - Update `runTeamById(teamId)` to use `effectiveTeams(this.teams()).find((t) => t.id === teamId)`.

- [ ] **Step 4: Update Studio React UI (`webview/studio/App.tsx`, `studio.css`) and 4-language l10n**

1. `webview/studio/App.tsx`:
   - Pass `hasWs` into `TeamsTab` and handle `{ type: "teamSaved", id, path }` in `App` (select newly saved path and show brief "Saved" confirmation like `AgentsTab`).
   - Key selection in `TeamsTab` by `selKey = team.path ?? team.id` (instead of `selId` alone) so shadowed workspace/global teams can both be selected and edited.
   - Show subtle scope badge (`Workspace` / `Global`) in the team list sidebar, matching `AgentsTab`.
   - Add Scope `<select>` in `st-team-bar` (`This workspace (.agents/teams)` / `All projects (~/.gemini/config/teams)`), disabling workspace option when `!hasWs`.
   - Add **Open file** button when `draft.path` exists (`send({ type: "openFile", path: draft.path })`).
   - Creating a new team or receiving `focus.draftTeam` creates an unsaved local draft (`path: undefined`, `scope: hasWs ? "workspace" : "global"`, `id: ""` resolved via `slugifyTeamId` or host on save) — saving sends `{ type: "saveTeam", team, previousPath: sel?.path }`; deleting an unsaved draft just clears the draft, deleting a saved team sends `{ type: "deleteTeam", path: sel.path, name: sel.name }`.
2. `webview/studio/studio.css`: style `.st-team-scope` and team scope badge cleanly matching `AgentsTab`.
3. Add any new strings to `webview/shared/i18n.ts` and `l10n/bundle.l10n.{de,es,zh-cn}.json` (reusing existing `"This workspace"`, `"All projects"`, `"Open file"`, `"Saved"`, `"Delete"` keys wherever possible).

- [ ] **Step 5: Run full checks and commit Task 4**

Run: `npm run typecheck && npm run lint && npm test && npm run build`
Expected: All green.
Commit `src/agents/teams.ts`, `src/shared/protocol.ts`, `src/views/studioPanel.ts`, `src/sessions/manager.ts`, `webview/studio/*`, `webview/shared/i18n.ts`, `l10n/*`, `test/teams.test.ts` with message `feat: wire Git-native YAML teams into Agent Studio, Sidebar, and file watchers`.

---

### Task 5: Extract `SetupAuthService` from `SessionManager`

**Files:**
- Create: `src/sessions/setupAuthService.ts`
- Modify: `src/sessions/manager.ts` (delegate setup/auth/agy-discovery state and methods to `SetupAuthService`)
- Test: `test/setup.test.ts` (verify existing tests pass; add tests for pure helpers if extracted)

**Interfaces:**
- Consumes: `locateAgy`, `versionAtLeast`, `AgyLocation` (`src/agy/locator.ts`); `installCommand`, `isAuthError`, `setupStep` (`src/agy/setup.ts`); `SetupJob`, `SetupJobKind` (`src/agy/installer.ts`); `eligibilityIssue` (`src/shared/eligibility.ts`); `AcpConnection` (`src/agy/acpConnection.ts`).
- Produces (`src/sessions/setupAuthService.ts`):
  - `export interface SetupAuthDeps { context: vscode.ExtensionContext; output: vscode.LogOutputChannel; connection(): Promise<AcpConnection>; currentConn(): AcpConnection | undefined; resetMainConn(): void; stopReserve(): void; cancelAllRunning(): void; clearUsage(): void; hasUsage(): boolean; refreshUsage(): Promise<void>; refreshSessions(): Promise<void>; refreshAll(): Promise<void>; onChange(): void; }`
  - `export class SetupAuthService implements vscode.Disposable` with:
    - Getters: `currentAgy`, `agyError`, `agyChecked`, `needsLogin`, `tier`, `eligibility`
    - Methods: `resolveAgy(force?)`, `runInstall()`, `runUpdate()`, `cancelSetupJob()`, `installInTerminal()`, `checkSetup(stop)`, `login(methodId?)`, `cancelLogin()`, `logout(switchAccount?)`, `loginInTerminal()`, `noteAuthError(e)`, `clearAuthErrors()`, `learnTier(res)`, `fetchTierQuietly()`, `syncContext()`, `agyStatus()`, `setupInfo()`, `accountInfo(reserve)`, `onTerminalClosed(term)`, `dispose()`

- [ ] **Step 1: Create `src/sessions/setupAuthService.ts`**

Move agy discovery (`resolveAgy`, `MIN_AGY`), setup jobs (`runInstall`, `runUpdate`, `runSetupJob`, `cancelSetupJob`, `installInTerminal`, `openSetupTerminal`, `waitForSetup`, `checkSetup`), auth (`login`, `cancelLogin`, `logout`, `loginInTerminal`, `noteAuthError`, `authMethods`, `learnTier`, `fetchTierQuietly`), and status builders (`agyStatus`, `setupInfo`, `accountInfo`, `syncContext`) from `src/sessions/manager.ts` into `SetupAuthService` with zero behavior change. Ensure `dispose()` clears `setupTimer`, cancels any running `setupJob`, and disposes `setupTerminal`.

- [ ] **Step 2: Wire `SetupAuthService` into `src/sessions/manager.ts`**

Instantiate `this.setupAuth = new SetupAuthService({ ... })` in `SessionManager` constructor, wire `vscode.window.onDidCloseTerminal((t) => this.setupAuth.onTerminalClosed(t))`, delegate public methods (`resolveAgy`, `runInstall`, `runUpdate`, `cancelSetupJob`, `installInTerminal`, `checkSetup`, `login`, `cancelLogin`, `logout`, `loginInTerminal`, `syncContext`), and call `this.setupAuth.dispose()` in `SessionManager.dispose()`. Remove the moved fields and private methods from `manager.ts`.

- [ ] **Step 3: Run full checks**

Run: `npm run typecheck && npm run lint && npm test`
Expected: All tests pass with zero warnings/errors.

- [ ] **Step 4: Commit Task 5**

Commit `src/sessions/setupAuthService.ts` and `src/sessions/manager.ts` with message `refactor: extract SetupAuthService from SessionManager`.

---

### Task 6: Extract `ReserveCoordinator` from `SessionManager` & Update Changelog

**Files:**
- Create: `src/sessions/reserveCoordinator.ts`
- Modify: `src/sessions/manager.ts` (delegate Gemini Reserve orchestration & handover persistence to `ReserveCoordinator`)
- Modify: `CHANGELOG.md` (append Project 1 items under `## Unreleased`, preserving existing uncommitted lines)

**Interfaces:**
- Consumes: `GeminiReserve`, `ReserveAbort` (`src/features/geminiReserve.ts`); `addTokens`, `isKeyRejected`, `mergeReserveConfig`, `ReserveJournal`, `tokensThisMonth`, `MonthlyTokens` (`src/shared/reserve.ts`); `checkGeminiKey` (`src/agy/keyCheck.ts`); `FallbackReserve` (`src/features/quotaFallback.ts`).
- Produces (`src/sessions/reserveCoordinator.ts`):
  - `export interface ReserveCoordinatorDeps { context: vscode.ExtensionContext; output: vscode.LogOutputChannel; currentAgy(): { path: string } | undefined; workspaceCwd(): string | undefined; sessionCwd(sessionId: string): string; mainConnection(): Promise<AcpConnection>; wishFor(panel: ChatPanel): { model?: string; thought?: string } | undefined; copyWish(from: ChatPanel, to: ChatPanel): void; onClientRequest(method: string, params: unknown): Promise<unknown>; onNotification(method: string, params: unknown): void; createPanel(title: string, reveal: boolean): ChatPanel; registerPanel(sessionId: string, panel: ChatPanel): void; cancelPanel(panel: ChatPanel): void; pushFallback(panel: ChatPanel): void; pushFallbackAll(): void; onChange(): void; }`
  - `export class ReserveCoordinator implements vscode.Disposable` with:
    - `fallbackAdapter(): FallbackReserve`
    - `sessionConn(panel)`, `forPanel(panel, opts)`, `isInReserve(panel)`, `isMuted(sessionId)`, `reservePanelState(panel)`
    - `recordMainOpened(sessionId)`, `recordPrompt(panel, text)`, `recordAssistantText(panel, text)`, `recordChangedFiles(panel, files)`
    - `consumeHandover(panel)`, `loadStoredHandover(panel, sessionId)`, `forgetHandover(sessionId)`
    - `openFork(origin, id, title)`
    - `setup()`, `remove()`, `ready()`, `info()`, `countTokens(usage)`, `failed(message)`, `redact(text)`, `onPanelDisposed(panel)`, `cancelIfReserve(panel)`, `stop()`, `dispose()`

- [ ] **Step 1: Create `src/sessions/reserveCoordinator.ts`**

Move all Gemini Reserve coordination from `src/sessions/manager.ts` (lines ~1132–1396 plus `RESERVE_*` constants, secret-storage subscription, `reservePanels`, `pendingHandover`, `mainOpened`, `muted`, `ReserveJournal` updates, `openReserveFork`, `setupGeminiReserve`, `removeGeminiReserve`, `onReserveExit`) into `ReserveCoordinator` with zero behavior change.

- [ ] **Step 2: Wire `ReserveCoordinator` into `src/sessions/manager.ts`**

Instantiate `this.reserveCoord = new ReserveCoordinator({ ... })`, pass `reserve: this.reserveCoord.fallbackAdapter()` into `QuotaFallback`, delegate `setupGeminiReserve()`, `removeGeminiReserve()`, `sessionConn()`, `forPanel()`, `isMuted()`, handover consumption/loading, fork handling, and panel disposal cleanup. Call `this.reserveCoord.dispose()` in `SessionManager.dispose()`. Verify `src/sessions/manager.ts` is now ~1,350 lines or fewer.

- [ ] **Step 3: Update `CHANGELOG.md`**

Append concise entries under `## Unreleased` (keeping the two existing uncommitted bullets intact!) describing:
- Git-native YAML teams (`.agents/teams/*.yaml` + `~/.gemini/config/teams/*.yaml`) with automatic migration from previous settings and Workspace/Global switcher in Agent Studio.
- Calmer sidebar (`MCP, plugins & skills` collapsed by default) and removal of the redundant Project Page.
- Fix for duplicate `"Levity: "` command title on `Remove Gemini reserve`.

- [ ] **Step 4: Run complete verification suite**

Run:
```pwsh
npm run typecheck && npm run lint && npm test && npm run build
```
Expected:
- `tsc --noEmit` exits 0 for both configs.
- `Lint OK`.
- All unit & integration tests pass (including new `test/teams.test.ts` and `test/ux-helpers.test.ts`, plus existing `test/geminiReserve.test.ts`, `test/quotaFallback.test.ts`, `test/setup.test.ts`, `test/installer.test.ts`, `test/team.test.ts`).
- `npm run build` succeeds cleanly with no `project.js`/`project.css` in `dist/webview/`.
- Check `src/sessions/manager.ts` line count is reduced from 2,016 to ≤ 1,400 lines.

- [ ] **Step 5: Commit Task 6**

Commit `src/sessions/reserveCoordinator.ts`, `src/sessions/manager.ts`, and `CHANGELOG.md` with message `refactor: extract ReserveCoordinator from SessionManager`.
