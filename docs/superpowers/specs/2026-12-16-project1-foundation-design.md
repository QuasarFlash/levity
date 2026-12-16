# Project 1 Design: Product Sharpening, Decluttering & Foundation

**Date:** 2026-12-16
**Status:** Draft (pending user approval)
**Context:** First of four projects transforming Levity into a focused Solo-Power-User Indie-Pro tool (*Mission Control, Quota Firewall, Analytics & Agent Debugger*):
1. **Project 1 (this spec):** Product sharpening, decluttering & foundation
2. **Project 2:** Local Quota & Cost Analytics + Active Quota Firewall
3. **Project 3:** Time-Travel Replay & A/B Run Compare
4. **Project 4:** Deterministic Quality Gates + Multi-BYOK / Multi-ACP + Open-Core Licensing

---

## 1. Intent & Why

Levity v0.8.1 has strong engineering fundamentals (196 passing tests, strict security model, zero telemetry), but suffers from three issues that slow down future Pro features:

1. **Redundant UI surface:** The Project Page duplicates VS Code Explorer, Sidebar, Replay, and Studio (~900 LOC + its own Vite bundle), and the sidebar's `MCP, plugins & skills` section takes vertical space by default.
2. **Non-shareable Teams:** Custom agents live cleanly in `.agents/agents/*.md` and `~/.gemini/config/agents/*.md`, whereas Team Presets are trapped in opaque VS Code `globalState` (`levity.teams`). They cannot be committed to Git, reviewed in PRs, or extended cleanly for Project 4's Quality Gates.
3. **Monolithic orchestrator:** `src/sessions/manager.ts` is 2,016 lines long and mixes ACP session orchestration with agy setup/auth and Gemini Reserve coordination. Extracting the two cleanest independent domains now gives Projects 2–4 clean extension points.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Remove Project Page completely** (host panel, scanner, virtual transcript provider, React webview, Vite entrypoint, commands, menus, walkthrough mention, tests).
- **Calm the sidebar** by collapsing `MCP, plugins & skills` by default while keeping it one click away with its item count badge and catalog/add actions.
- **Make Team Presets file-based & git-native** (`.agents/teams/<slug>.yaml` for workspace, `~/.gemini/config/teams/<slug>.yaml` for global), with lossless one-time migration from `globalState` and matching Studio UI controls (scope selector, open YAML file, live file watcher).
- **Extract `SetupAuthService` and `ReserveCoordinator`** from `src/sessions/manager.ts` following the existing DI pattern of `ToolsCatalogService`, `RemoteControlService`, and `PromptLibraryService`.
- **Clean up repo & manifest hygiene:** fix the duplicated `"Levity: "` prefix in `package.nls.json`, remove stale `.vsix` binaries from the repo root.

### Non-Goals
- Do **not** remove or alter Clipboard Handoff (`src/handoff/`, "To Gemini"), Plugins & MCP Catalog (`catalogPanel.ts`), Remote Control, or Experimental Swarm/Goal.
- Do **not** split `SessionManager` further than `SetupAuthService` and `ReserveCoordinator`.
- Do **not** implement Project 2–4 features (analytics, active watchdog auto-stop, quality gates execution, multi-BYOK, licensing).
- Do **not** add any new npm dependencies (`yaml` is already installed and bundled).

### Anti-Goals
- **Data loss on upgrade:** No user may lose existing custom teams saved in `globalState` (`levity.teams`).
- **Behavior regressions:** All existing ACP, Reserve, Quota Fallback, Setup/Auth, Watchdog, and Studio behaviors must remain intact.
- **Clobbering working-tree edits:** The repository currently has uncommitted improvements in `CHANGELOG.md`, `webview/chat/App.tsx`, `webview/chat/chat.css`, `webview/sidebar/App.tsx`, and `webview/sidebar/sidebar.css`. Those edits must be preserved.

---

## 3. Constraints

- **Security:** All team file paths must enforce `insideRoot(...)`, reject UNC/SMB paths (`isUncPath`), and validate filenames with a strict slug pattern (`/^[a-z0-9][a-z0-9_-]{0,63}$/i`).
- **Privacy:** Zero telemetry, strictly local files.
- **Localization:** Maintain 4-language support (`en`, `de`, `es`, `zh-cn`) for any added/changed UI strings (`l10n/bundle.l10n.*.json` and `webview/shared/i18n.ts`).
- **Quality gate:** `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` must all pass cleanly.
- **Forward compatibility:** Team YAML read/write must preserve unknown fields (both top-level and per-member) on round-trip save, matching `agentFileContent` in `src/agents/studio.ts`, so Project 4's `gates` schema can sit in the same YAML files without data loss.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs |
|---|---|---|
| **A — Pragmatic Cut + File-First Teams *(Chosen)*** | Remove Project Page, default-collapse sidebar tools, store one YAML per team in `.agents/teams/` + `~/.gemini/config/teams/` with lossless migration, extract `SetupAuthService` + `ReserveCoordinator`, fix hygiene. | Balanced effort and risk: gives Projects 2–4 clean seams and Git-friendly YAML teams without destabilizing the core ACP loop. |
| **B — Minimal Patch** | Remove Project Page, single `.agents/teams.json`, keep `SessionManager` untouched. | Faster by ~1 day, but leaves the 2,016-line monolith intact for Projects 2–4 and creates merge-conflict-prone single JSON storage inconsistent with `.agents/agents/*.md`. |
| **C — Full `SessionManager` Rewrite** | Everything in A plus splitting `SessionManager` into 5–6 services (`AcpGateway`, `AgentSupervisor`, `SessionRegistry`, etc.). | High regression risk on working ACP/watcher code and delays revenue-bearing features in Project 2. |

**Picked:** **Approach A** (confirmed by user).

---

## 5. Detailed Design

### 5.1 Workstream 1 — Remove Project Page

Remove all Project Page code and entry points cleanly:

- **Delete files:**
  - `src/views/projectPanel.ts`
  - `src/agents/project.ts`
  - `src/views/transcriptDocs.ts` (verified: only used by `ProjectPanel`)
  - `webview/project/App.tsx`, `webview/project/main.tsx`, `webview/project/project.css`
  - `test/project.test.ts`
- **Remove wiring & references:**
  - `vite.config.mts`: remove `project: "webview/project/main.tsx"` entry.
  - `src/extension.ts`: remove `TranscriptDocs`, `ProjectPanel`, `projectDeps`, `rulesWatcher`, `levity.openProject` command, `TRANSCRIPT_SCHEME` registration, and `manager.openProjectPage` assignment.
  - `src/sessions/manager.ts`: remove `ProjectPanel` import, `ProjectPanel.broadcastTheme(theme)`, `openProjectPage`, `openProject` dep in `showWhatsNew()`, and the project-page-only getters if unused elsewhere (`workspaceFolder`, `sessionItems`, `toolsState` — check every caller before removing).
  - `src/views/sidebar.ts`: remove `case "openProject"` handler.
  - `webview/sidebar/App.tsx`: remove `openProject` action and "Open project" menu item from session overflow/context menu (preserving the recent uncommitted menu improvements).
  - `src/views/whatsNewPanel.ts`: remove `openProject` from `WhatsNewDeps` and `action === "project"` handler.
  - `src/shared/protocol.ts`: remove Project Page types (`ProjectState`, `ProjectToHost`, `HostToProject`, etc.) and `openProject` from `SidebarToHost`.
  - `package.json`: remove `levity.openProject` command and its `editor/title` menu entry.
  - `package.nls*.json`: remove `cmd.openProject` key (and remove the Project Page link from `wt.shape.desc` in all 4 NLS files).
  - `media/walkthrough/shape.md`: remove the "Open Project Overview" bullet.
  - `README.md`: remove the "Project page" highlight bullet.

---

### 5.2 Workstream 2 — Calm Sidebar (`MCP, plugins & skills`)

- In `webview/sidebar/App.tsx`:
  - Bump persisted sidebar UI state version from `v: 4` to `v: 5`.
  - Default `toolsOpen` to `false` when no `v: 5` state exists (so existing users automatically get the calmer default on upgrade, while manual expand/collapse persists under `v: 5`).
  - Keep the section header, count badge (`toolCount`), and the two quick action icons (`Discover plugins & MCP servers`, `Add MCP server, plugin, skill or schedule`) visible even when collapsed.
  - Preserve all existing uncommitted edits in `webview/sidebar/App.tsx` and `webview/sidebar/sidebar.css`.

---

### 5.3 Workstream 3 — Git-Native YAML Teams

#### File Layout & Format
Mirror how custom agents already work (`src/agents/studio.ts`):
- **Workspace teams:** `<workspace>/.agents/teams/<id>.yaml`
- **Global teams:** `~/.gemini/config/teams/<id>.yaml`
- Supported read extensions: `.yaml` and `.yml`. Writes always use `.yaml`.
- Valid team IDs/slugs: `/^[a-z0-9][a-z0-9_-]{0,63}$/i` (sanitized helper `slugifyTeamId(name)` for newly created teams).

Example YAML file:
```yaml
id: review
name: Review squad
members:
  - id: m1
    agent: research
    model: flash_lite
    brief: Collect the context: relevant files, conventions and docs for the change.
  - id: m2
    agent: self
    model: pro
    brief: Review the change for bugs, risks and missing edge cases.
    after:
      - m1
  - id: m3
    agent: self
    model: flash
    brief: Check the tests: what is covered, what is missing, and run them.
    after:
      - m2
```

#### Data Model & Round-Trip Preservation
- Extend `TeamPreset` in `src/shared/protocol.ts`:
  ```ts
  export interface TeamPreset {
    id: string;
    name: string;
    members: TeamMember[];
    scope?: "workspace" | "global";
    path?: string;
  }
  ```
- Create `src/agents/teams.ts` (pure Node/fs + `yaml`, no `vscode` import, fully unit-testable):
  - `teamDir(scope, workspace, home?)`
  - `slugifyTeamId(name, existingIds)`: derives a filesystem-safe slug matching `/^[a-z0-9][a-z0-9_-]{0,63}$/i` from `name`, falling back to `team-${Date.now().toString(36)}` for non-ASCII/empty names (e.g., `"代码审查"`), and appending `-2`, `-3`, … if needed to avoid collisions.
  - `listStudioTeams(workspace, home?)`: reads workspace teams first, then global teams (sorted alphabetically by name within each scope). If a file fails YAML parse or lacks valid `members`, skip defensively without crashing.
  - `teamFromYaml(text, file, scope)` / `teamToYaml(team, extra?)` / `teamFileContent(team, previousPath?)`:
    - Uses `yaml` package (`YAML.parse` / `YAML.stringify`).
    - **ID resolution *(builder call)*:** On read, `id` comes from the YAML `id` field if valid against `TEAM_ID_RE`, otherwise falls back to the filename stem (`path.basename(file, path.extname(file))`). In Studio UI, `id` is auto-generated once on creation via `slugifyTeamId` and stays immutable when editing the display `name`, so renaming a team's title never unexpectedly renames `.yaml` files in Git or breaks live run tracking.
    - Reads previous YAML if `previousPath` exists and merges unknown top-level keys and unknown per-member keys (matched by `member.id`) back into the serialized output, so hand-edited or future Project-4 fields (`gates`, etc.) are never clobbered.
  - `validateTeam(team)`: checks non-empty name, valid slug `id`, at least 1 member with non-empty `agent`.
  - `migrateLegacyTeams(legacy, globalDir)`: writes legacy `globalState` teams to `globalDir/<safeId>.yaml` without overwriting files that already exist; returns count of migrated files.

#### Migration & Default Teams Lifecycle *(builder call)*
- Keys in `context.globalState`:
  - Existing: `levity.teams` (read-only during migration; left intact as backup).
  - New: `levity.teamsMigratedV1` (`boolean`).
- On first load when `!levity.teamsMigratedV1` (centralized in a helper shared by `SessionManager` and `StudioPanel`):
  1. Read `legacy = context.globalState.get<TeamPreset[] | undefined>("levity.teams")`.
  2. If `Array.isArray(legacy)`:
     - If `legacy.length > 0`, call `migrateLegacyTeams(legacy, globalTeamsDir)`.
     - If `legacy.length === 0`, the user intentionally deleted all teams in v0.8.1 — write nothing (do **not** resurrect defaults).
  3. Else (`legacy === undefined`, brand-new user): if `globalTeamsDir` has no `.yaml`/`.yml` files yet, seed `defaultTeams()` as real files (`review.yaml`, `research.yaml`) in `~/.gemini/config/teams/`.
  4. Set `levity.teamsMigratedV1 = true`.
- Result: **zero virtual default state** — every team is a real file on disk from day one, deleting one default never deletes another, creating a workspace team in Repo A never hides global teams in Repo B, and every team supports "Open file".

#### Duplicate-ID Precedence Across Scopes *(builder call)*
- **Sidebar (`StudioSummary.teams`) & `runTeamById`:** Workspace overrides Global when both share the same `id` (deduplicated in `StudioSummary.teams` so the Sidebar stays calm and has unique React keys matching `runTeamById`).
- **Studio (`TeamsTab`):** Shows **all** team files (workspace and global) with a `Workspace` / `Global` badge, keyed internally by `path ?? id` so shadowed global teams remain inspectable and editable. Studio's `runTeam` message includes optional `path?: string` (`{ type: "runTeam"; teamId: string; path?: string; task: string }`) so running a shadowed global team from Studio runs that exact file.

#### Studio Protocol & UI Changes
- Replace `saveTeams` bulk message in `StudioToHost` (`src/shared/protocol.ts`) with:
  - `{ type: "saveTeam"; team: TeamPreset; previousPath?: string }`
  - `{ type: "deleteTeam"; path: string; name: string }`
  - `{ type: "runTeam"; teamId: string; path?: string; task: string }`
  - Reuse existing `{ type: "openFile"; path: string }` (extend `StudioPanel`'s `openFile` check to allow both agent and team files inside allowed roots).
- `StudioPanel` (`src/views/studioPanel.ts`):
  - Add `allowedTeamRoots()` and `isAllowedTeamFile(file)` using `insideRoot` + `!isUncPath` (mirroring `isAllowedAgentFile`).
  - Handle `saveTeam`: validate team, resolve target dir (`teamDir(scope, ws)`), derive target `<dir>/<id>.yaml` (or keep `previousPath` when staying in the same scope & filename), prevent silent overwrite when creating or moving scopes, write YAML via `teamFileContent`, remove `previousPath` if moved across scopes, post `{ type: "teamSaved", id, path }`, refresh sidebar & Studio.
  - Handle `deleteTeam`: modal confirmation; verify `isAllowedTeamFile(path)`, unlink file, refresh sidebar & Studio.
- `webview/studio/App.tsx` (`TeamsTab`):
  - Add scope selector (`This workspace (.agents/teams)` / `All projects (~/.gemini/config/teams)`), matching `AgentsTab`. Disable workspace option when `!hasWs`.
  - Show subtle scope badge on team list items (`Workspace` / `Global`).
  - Add **Open file** button when `draft.path` exists (matching `AgentsTab`).
  - Creating a new team opens an unsaved local draft (default scope: `"workspace"` if `hasWs` else `"global"`, `id` generated via `slugifyTeamId` on save if still placeholder), written to disk when clicking **Save** (instead of immediately writing an empty `"New team"` file). Same for `focus.draftTeam` from chat's "Save as workflow".
- **FileSystemWatcher in `SessionManager`:**
  - Watch `**/{.agents,.agent,_agents,_agent}/teams/**/*.{yaml,yml}` and `~/.gemini/config/teams/**/*.{yaml,yml}`, firing `studioDirty()` on create/change/delete so external edits or `git pull` update Sidebar & Studio live.

---

### 5.4 Workstream 4 — Extract `SetupAuthService` and `ReserveCoordinator`

Follow the exact architecture of `src/sessions/toolsService.ts` and `src/sessions/remoteService.ts`: narrow `Deps` interface passed in the constructor, own state + timers, `dispose()` method, `SessionManager` delegates public methods and wires callbacks.

#### A. `src/sessions/setupAuthService.ts` (`SetupAuthService`)
- **Owns:**
  - agy discovery state: `agy`, `agyError`, `outdatedAgy`, `agyChecked`, `resolveInFlight`
  - Auth & eligibility state: `needsLogin`, `loginError`, `eligibilityError`, `signingIn`, `loginCancelled`, `authUrl`, `tier`, `tierProbe`
  - Install/update/login job & polling state: `setupWaiting`, `setupTimer`, `setupTerminal`, `setupJob`, `jobState`
- **Public surface:**
  - Getters: `currentAgy`, `isAgyChecked`, `isNeedsLogin`, `currentTier`, `eligibility`
  - Methods: `resolveAgy(force?)`, `runInstall()`, `runUpdate()`, `cancelSetupJob()`, `installInTerminal()`, `checkSetup(stop)`, `login(methodId?)`, `cancelLogin()`, `logout(switchAccount?)`, `loginInTerminal()`, `noteAuthError(err)`, `learnTier(res)`, `fetchTierQuietly()`, `syncContext()`, `setupInfo()`, `accountInfo(reserveInfo)`, `onTerminalClosed(term)`, `dispose()`
- **Dependencies (`SetupAuthDeps`):**
  - `context`, `output`
  - `connection()`: get/start main `AcpConnection`
  - `currentConn()`: inspect current `AcpConnection` without starting
  - `resetMainConn()`: dispose & clear main `AcpConnection`
  - `stopReserve()`: stop reserve process before `agy update`
  - `cancelAllRunning()`: cancel active turns across panels (both main & reserve) before logout
  - `clearUsage()`: clear usage state & broadcast empty quota to panels on logout
  - `hasUsage()`: check if usage data is loaded (for `signedIn` context & `accountInfo`)
  - `refreshUsage()`, `refreshSessions()`, `refreshAll()`
  - `onChange()`

#### B. `src/sessions/reserveCoordinator.ts` (`ReserveCoordinator`)
- **Owns:**
  - `GeminiReserve` instance
  - `reserveKeySet`, `reservePanels` (`Map<ChatPanel, { aboConfig: ConfigOption[]; journal: ReserveJournal }>`), `pendingHandover` (`Map<ChatPanel, string>`), `mainOpened` (`Set<string>`), `muted` (`Set<string>`)
  - SecretStorage listener for `levity.geminiReserveKey`
- **Public surface:**
  - `fallbackAdapter(): FallbackReserve` (plugs straight into `QuotaFallback`)
  - `sessionConn(panel)`, `forPanel(panel, opts)`, `isInReserve(panel)`, `isMuted(sessionId)`
  - `recordMainOpened(sessionId)`, `recordPrompt(panel, text)`, `recordAssistantText(panel, text)`, `recordChangedFiles(panel, files)` (updates `ReserveJournal` cleanly without exposing internals to `manager.ts`)
  - `consumeHandover(panel)` / `loadStoredHandover(panel, sessionId)` / `forgetHandover(sessionId)`
  - `openFork(origin, id, title)` (uses `createPanel` dep)
  - `setup()`, `remove()`, `ready()`, `info()`, `countTokens(usage)`, `failed(message)`, `redact(text)`, `onPanelDisposed(panel)`, `cancelIfReserve(panel)`, `stop()`, `dispose()`
- **Dependencies (`ReserveCoordinatorDeps`):**
  - `context`, `output`
  - `currentAgy()`, `workspaceCwd()`, `sessionCwd(sessionId)`
  - `mainConnection()`
  - `wishFor(panel)`, `copyWish(from, to)`
  - `onClientRequest`, `onNotification`
  - `createPanel(title, reveal)`, `registerPanel(sessionId, panel)`, `cancelPanel(panel)`
  - `pushFallback(panel)`, `pushFallbackAll()`, `onChange()`

**Expected result:** `src/sessions/manager.ts` drops from ~2,016 lines to ~1,350 lines and focuses on session lifecycle, ACP message routing, agent watchers/watchdog, and chat host coordination.

---

### 5.5 Workstream 5 — Hygiene & Release Readiness

- Fix `package.nls.json` line 41: `"cmd.removeGeminiReserve": "Remove Gemini reserve"` (removes duplicate `"Levity: "` prefix in Command Palette).
- Delete stale root VSIX artifacts: `levity-0.7.0.vsix`, `levity-0.7.1.vsix`, `levity-0.7.2.vsix`, `levity-0.7.3.vsix`, `levity-0.8.0.vsix`, `levity-0.8.1.vsix` (`.gitignore` already ignores `*.vsix`).
- Append Project 1 summary items under `## Unreleased` in `CHANGELOG.md` without altering existing uncommitted entries.

---

## 6. Verification Plan

1. **Automated checks:**
   - `npm run typecheck` (both `tsconfig.json` and `tsconfig.test.json`)
   - `npm run lint`
   - `npm test` — all existing tests pass (minus deleted `test/project.test.ts`), plus new unit tests in `test/teams.test.ts` covering:
     - YAML parse/serialize round-trip & preservation of unknown fields (`gates`, custom keys)
     - Workspace + global loading & workspace-first precedence
     - Slug validation & path traversal rejection
     - Lossless migration from legacy `globalState` teams without overwriting existing YAML files, preserving an intentional empty `[]` legacy list, and seeding `defaultTeams()` once on a brand-new install
   - `npm run build` — verify `dist/extension.js` and `dist/webview/*` build cleanly with no `project.js`/`project.css` emitted.
2. **Manual smoke checks:**
   - Command Palette shows `Levity: Remove Gemini reserve` (no double prefix) and no `Levity: Open Project Page`.
   - Sidebar opens with `MCP, plugins & skills` collapsed and expands cleanly on click.
   - Studio Teams tab creates a workspace team (`.agents/teams/<slug>.yaml`), edits it, switches scope to global, opens the YAML file, and reloads live when edited externally.

---

## 7. Left to the Builder

- Exact CSS spacing/styling for the team scope dropdown and badge in `webview/studio/studio.css`.
- Exact internal helper breakdown inside `src/agents/teams.ts`, `src/sessions/setupAuthService.ts`, and `src/sessions/reserveCoordinator.ts`.
- Exact wording of localization entries in `l10n/bundle.l10n.{de,es,zh-cn}.json` and `webview/shared/i18n.ts` for the few new team-scope labels (reusing existing `"This workspace"`, `"All projects"`, `"Open file"` keys where already translated).
