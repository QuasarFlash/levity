// Verwaltet die agy-Verbindung, die offenen Chat-Tabs und die Sitzungsliste.
import * as vscode from "vscode";
import { AcpConnection, AcpError } from "../agy/acpConnection";
import type { AgyLocation } from "../agy/locator";
import { fetchUsage } from "../agy/usage";
import { ChatPanel, type ChatPanelHost } from "../views/chatPanel";
import { DiffContentProvider } from "../editor/diff";
import type { CatalogTab } from "../shared/protocol";
import type { AgentNode, ConfigOption, EditorContext, Mention, PromptExtras, SavedPrompt, SessionListItem, SidebarState, SubagentModel, UsageGroup } from "../shared/protocol";
import { accentColors } from "../shared/theme";
import { packAgentPayload } from "../shared/agentPayload";
import { EditorContextTracker } from "../editor/context";
import { contextTextBlocks } from "../shared/contextText";
import { expandClaudeCommand } from "../shared/claudeCommands";
import { geminiEditsNote } from "../shared/handoffSync";
import { buildRestartPrompt, canRestart, findReplacement, type PendingRestart } from "../shared/restart";
import { execFile } from "node:child_process";
import { BrainReader } from "../agents/brain";
import { AgentDefinitions } from "../agents/definitions";
import { AgentWatcher } from "../agents/watcher";
import { claudeAgentDefinition, ClaudeAgentReader, ClaudeAgentWatcher } from "../agents/claudeAgents";
import { AgentMapPanel } from "../views/agentMapPanel";
import { ToolsCatalogService } from "./toolsService";
import { RemoteControlService } from "./remoteService";
import { PromptLibraryService } from "./promptsService";
import { SetupAuthService } from "./setupAuthService";
import { ReserveCoordinator, waitFor } from "./reserveCoordinator";
import { ClaudeAcpService } from "../acp/claudeProvider";
import { checkClaudeKey, CLAUDE_CONSOLE_KEYS_URL, CLAUDE_KEY_SECRET, isClaudeApiKey, isClaudeAuthError } from "../acp/claudeKey";
import { buildClaudeContinueDraft, normalizeProvider, type ProviderId } from "../shared/provider";
import { demoReplayData } from "../agents/demoReplay";
import { WhatsNewPanel } from "../views/whatsNewPanel";

const TITLES_KEY = "levity.customTitles";
const SUPPORT_DISMISSED_KEY = "levity.supportDismissed";
const SUBAGENT_RUNS_KEY = "levity.subagentRunsCount";
const SPLASH_SHOWN_KEY = "levity.splashShown";
const PINNED_KEY = "levity.pinnedSessions";
const DEFAULT_CONFIGS_KEY = "levity.defaultConfigs";
const DEFAULT_MODE_ENUM = new Set(["default", "accept-edits", "auto", "plan"]);
const DEFAULT_THINKING_ENUM = new Set(["", "low", "medium", "high"]);
const NOTIFY_AFTER_MS = 15_000;
import { pathKey } from "../util/paths";
import { checkModelQuota } from "../shared/quota";
import { provisionalTitle } from "../shared/title";
import { issueUrl } from "../util/issue";
import * as os from "node:os";
import * as path from "node:path";
import { TurnMeter } from "../features/turnMeter";
import { QuotaQueue } from "../features/quotaQueue";
import { QuotaFallback, ReserveStuckError, type FallbackHint } from "../features/quotaFallback";
import { AnalyticsStore } from "../features/analyticsStore";
import { estimateReserveUsd, localDateKey, sessionAnalyticsMeta, type AnalyticsEvent } from "../shared/analytics";
import { newInputTokens } from "../shared/receipt";
import { CLAUDE_KEY_CACHE_TTL_MS, CLAUDE_PLAN_CACHE_TTL_MS, computeTurnCache, DEFAULT_COMPACT_HINT_TOKENS, isCompactCommand } from "../shared/cacheHealth";
import { defaultConfigKey, lookupDefaultConfig, matchConfigOptionValue, orderConfigKeysForDefaults } from "../shared/defaultConfig";
import { dailyWeeklyQuotaUsedPct, normalizeBudgetAction, normalizeWatchdogAction, normalizeWatchdogSensitivity, shouldAutoStopBudget, shouldAutoStopWatchdog, watchdogThresholds } from "../shared/firewall";
import { CONTINUE_PROMPT, fallbackSetting, type FallbackSetting } from "../shared/fallback";

const modelOptOf = (opts: ConfigOption[]) => opts.find((o) => o.id === "model" || o.category === "model");
import { Watchdog } from "../agents/watchdog";
import { AgentMarks, fixPrompt } from "../editor/agentMarks";
import type { RecordedChange } from "../editor/changes";
import { buildReplay, collectReplaySessions, resolveWorkspaceFile } from "../agents/replay";
import { isValidSessionId } from "../util/security";
import { ReplayPanel } from "../views/replayPanel";
import { AnalyticsPanel } from "../views/analyticsPanel";
import { loadStudioTeams, StudioPanel } from "../views/studioPanel";
import { listStudioAgents, teamPrompt } from "../agents/studio";
import { effectiveTeams } from "../agents/teams";
import { searchSessionsAsync, type SearchHit } from "./search";
import type { FirewallStatus, PromptUsage, ReplayData, ReplaySessionChoice, StudioFocus, StudioSummary, TeamLiveInfo, TeamPreset, TurnReceipt, WatchAlert } from "../shared/protocol";
import { matchTeamRun, withIds } from "../shared/team";
import { tr, uiLanguage } from "../l10n";

const USAGE_INTERVAL_MS = 5 * 60 * 1000;

interface RemoteSession { sessionId: string; title?: string; cwd?: string; updatedAt?: string }

export class SessionManager implements ChatPanelHost, vscode.Disposable {
  readonly diff = new DiffContentProvider();
  private conn?: AcpConnection;
  private panels = new Set<ChatPanel>();
  private bySession = new Map<string, ChatPanel>();
  private remoteSessions: RemoteSession[] = [];
  private sessionsError?: string;
  private usage?: UsageGroup[];
  private usageError?: string;
  private loading = false;
  private usageTimer?: NodeJS.Timeout;
  private readonly brain = new BrainReader();
  private readonly agentDefs = new AgentDefinitions(() => this.workspaceFolders);
  private watchers = new Map<string, AgentWatcher | ClaudeAgentWatcher>();
  private agentMaps = new Map<string, AgentMapPanel>();
  private restarts = new Map<string, PendingRestart[]>(); // je Sitzung: angefragte Neustarts
  private replaced = new Map<string, Map<string, { id: string; model: string }>>(); // je Sitzung: alt → neu
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly agentsChanged = new vscode.EventEmitter<void>();
  /** Gestartete Teams (je Vorlage der letzte Lauf) für die Live-Ansicht im Studio. */
  private teamRuns = new Map<string, { team: TeamPreset; sessionId: string; startedAt: string }>();
  private lastLive = "";
  /** Sitzungen, die der jeweilige Claude-Prozess geladen hat (bei agy führt das der ReserveCoordinator). */
  private readonly claudeLoaded = new WeakMap<AcpConnection, Set<string>>();
  private readonly loads = new Map<string, { conn: AcpConnection; done: Promise<void> }>();
  private readonly closing = new Map<string, Promise<void>>();
  /** Befehlslisten, die vor der Zuordnung ihrer Sitzung eingetroffen sind. */
  private readonly earlyCommands = new Map<string, any>();
  private claudeTurns = 0;
  readonly onDidChange = this.changed.event;
  readonly onDidChangeAgents = this.agentsChanged.event;
  private usageInFlight?: Promise<void>;
  private cancelTimers = new Map<ChatPanel, NodeJS.Timeout>();
  /** Eigene Agenten und Team-Vorlagen (für die Seitenleiste); bei Dateiänderungen neu gelesen. */
  private studioCache?: StudioSummary;
  private readonly studioChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeStudio = this.studioChanged.event;
  private readonly editorCtx = new EditorContextTracker();
  private timers = new Set<NodeJS.Timeout>();
  private readonly meter: TurnMeter;
  private readonly claudeMeter: TurnMeter;
  private readonly quotaQueue: QuotaQueue;
  private readonly fallback: QuotaFallback;
  private readonly reserveCoord: ReserveCoordinator;
  private watchdogs = new Map<string, Watchdog>();
  readonly marks: AgentMarks;
  private readonly promptsService: PromptLibraryService;
  private readonly toolsService: ToolsCatalogService;
  private readonly remoteService: RemoteControlService;
  private readonly setupAuth: SetupAuthService;
  private readonly claudeService: ClaudeAcpService;
  private claudeKeySet = false;
  readonly analytics: AnalyticsStore;
  private readonly analyticsChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeAnalytics = this.analyticsChanged.event;
  openAnalyticsPage: () => void = () => {};
  private dailyUsageCache?: { date: string; stamp: string; usedPct: number };
  private lastTurnMeta = new Map<string, { atMs: number; model?: string }>();
  private countedSubagentSessions = new Set<string>();
  private supportPromptShownThisRun = false;
  private isDisposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
  ) {
    this.analytics = new AnalyticsStore(context.globalStorageUri.fsPath, {
      onError: (e) => this.output.warn(`[analytics] ${errorText(e)}`),
    });
    this.setupAuth = new SetupAuthService({
      context,
      output,
      connection: () => this.connection(),
      currentConn: () => this.conn,
      resetMainConn: () => this.resetMain(),
      stopReserve: () => this.reserveCoord.stop(),
      cancelAllRunning: () => {
        for (const p of this.panels) {
          if (p.provider === "claude") continue;
          if (p.busy && p.sessionId && !this.reserveCoord.cancelIfReserve(p)) {
            this.conn?.notify("session/cancel", { sessionId: p.sessionId });
          }
        }
      },
      hasBusyPanels: () => [...this.panels].some((p) => p.provider !== "claude" && p.busy),
      clearUsage: () => {
        this.usage = undefined;
        this.usageError = undefined;
        for (const p of this.panels) {
          if (p.provider !== "claude") p.post({ type: "quota", groups: [] });
        }
      },
      hasUsage: () => !!this.usage,
      hasUsageError: () => !!this.usageError,
      refreshUsage: () => this.refreshUsage(),
      refreshSessions: () => this.refreshSessions(),
      refreshAll: () => this.refreshAll(),
      onChange: () => this.changed.fire(),
    });
    this.usageTimer = setInterval(() => {
      if (this.setupAuth.currentAgy && !this.setupAuth.isNeedsLogin) void this.refreshUsage();
    }, USAGE_INTERVAL_MS);
    this.changed.event(() => this.pushTeamLive());
    this.agentsChanged.event(() => this.pushTeamLive());
    this.claudeMeter = new TurnMeter({ freshUsage: () => this.claudeService.freshUsage(), nodes: () => [], budget: () => 0, onBudget: () => undefined, always: true });
    this.meter = new TurnMeter({
      freshUsage: () => this.freshUsage(),
      nodes: (id) => this.watchers.get(id)?.current ?? [],
      budget: () => vscode.workspace.getConfiguration("levity").get<number>("answerBudget", 0) ?? 0,
      onBudget: (key, used, budget) => {
        const panel = key as ChatPanel;
        const action = normalizeBudgetAction(vscode.workspace.getConfiguration("levity").get("answerBudgetAction"));
        const autoStop = panel.busy && !panel.cancelRequested && shouldAutoStopBudget(action);
        if (autoStop) {
          this.cancel(panel);
          this.recordAnalytics({
            v: 1,
            type: "saving",
            at: new Date().toISOString(),
            kind: "budget_stop",
            workspace: this.workspaceBasename(),
            detail: `${used.toFixed(1)}% / ${budget}%`,
          });
        }
        panel.post({ type: "budgetHit", used, budget, autoStopped: autoStop });
        this.notify(
          panel,
          autoStop
            ? tr("Quota Firewall stopped \"{0}\" because the answer reached {1} % of a weekly quota (budget {2} %).", panel.title, used.toFixed(1), budget)
            : tr("The answer in \"{0}\" has used {1} % of a weekly quota (budget {2} %).", panel.title, used.toFixed(1), budget),
        );
      },
    });
    this.quotaQueue = new QuotaQueue(() => this.usage, () => this.freshUsage(), (target) => {
      const panel = target as ChatPanel;
      this.notify(panel, tr("Quota is back – Levity sent your message in \"{0}\".", panel.title));
    });
    this.reserveCoord = new ReserveCoordinator({
      context,
      output,
      currentAgy: () => (this.setupAuth.currentAgy ? { path: this.setupAuth.currentAgy.path } : undefined),
      workspaceCwd: () => this.workspaceCwd,
      sessionCwd: (id) => this.sessionCwd(id),
      mainConnection: () => this.connection(),
      stopMainForSync: () => this.stopMainForSync(),
      reloadOtherMainPanels: (exclude) => this.reloadOtherMainPanels(exclude),
      wishFor: (panel) => this.fallback.wish(panel),
      copyWish: (from, to) => this.fallback.copyWish(from, to),
      onClientRequest: (method, params) => this.onClientRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      createPanel: (title, reveal) => this.addPanel(title, reveal),
      registerPanel: (sessionId, panel) => { this.bySession.set(sessionId, panel); },
      cancelPanel: (panel) => this.cancel(panel),
      pushFallback: (panel) => this.pushFallback(panel),
      pushFallbackAll: () => this.pushFallbackAll(),
      onChange: () => this.changed.fire(),
    });
    this.fallback = new QuotaFallback({
      usage: () => this.usage,
      freshUsage: () => this.freshUsage(),
      settings: () => {
        const cfg = vscode.workspace.getConfiguration("levity");
        return { mode: fallbackSetting(cfg.get("quotaFallback")), preferred: cfg.get<string>("fallbackModel") || undefined };
      },
      reserve: this.reserveCoord.fallbackAdapter(),
      setOption: async (target, configId, value) => {
        const panel = target as ChatPanel;
        if (!panel.sessionId) return undefined;
        const conn = await this.panelConn(panel);
        const r = await conn.request<any>("session/set_config_option", { sessionId: panel.sessionId, configId, value }, 30_000);
        if (r?.configOptions) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: this.reserveCoord.forPanel(panel, r.configOptions) });
        return r?.configOptions;
      },
      hint: (target, h) => {
        (target as ChatPanel).post({ type: "hint", message: fallbackHintText(h) });
        if (h.kind === "switch" || h.kind === "reserve") {
          this.recordAnalytics({
            v: 1,
            type: "saving",
            at: new Date().toISOString(),
            kind: "quota_fallback",
            workspace: this.workspaceBasename(),
            detail: h.to.slice(0, 80),
          });
        }
      },
      log: (line) => this.output.info(line),
    });
    this.marks = new AgentMarks(context.extensionUri);
    this.promptsService = new PromptLibraryService(context, (list) => {
      for (const p of this.panels) p.post({ type: "prompts", list });
    });
    this.toolsService = new ToolsCatalogService({
      extensionUri: context.extensionUri,
      output,
      resolveAgy: (force) => this.resolveAgy(force),
      workspaceCwd: () => this.workspaceCwd,
      workspaceFolders: () => this.workspaceFolders,
      accent: () => this.accent(),
      onChange: () => this.changed.fire(),
      onDidChange: this.onDidChange,
    });
    this.remoteService = new RemoteControlService({
      resolveAgy: (force) => this.resolveAgy(force),
      currentAgy: () => this.setupAuth.currentAgy,
      needsLogin: () => this.setupAuth.isNeedsLogin,
      brainRoot: () => this.brain.root,
      output,
      onChange: () => this.changed.fire(),
    });
    this.claudeService = new ClaudeAcpService({
      globalStoragePath: context.globalStorageUri.fsPath,
      getWorkspaceCwd: () => this.workspaceCwd,
      getConfig: () => {
        const cfg = vscode.workspace.getConfiguration("levity");
        return {
          acpPath: cfg.get<string>("claude.acpPath") || undefined,
          executablePath: cfg.get<string>("claude.executablePath") || undefined,
        };
      },
      apiKey: () => Promise.resolve(context.secrets.get(CLAUDE_KEY_SECRET)),
      isBusy: () => this.claudeTurns > 0,
      clientVersion: () => this.version,
      onSessionUpdate: (params) => this.onNotification("session/update", params, "claude"),
      onClientRequest: (method, params) => this.onClientRequest(method, params),
      onExit: () => {
        for (const p of this.panels) {
          if (p.provider !== "claude") continue;
          if (p.busy) { p.busy = false; p.post({ type: "turnEnd", stopReason: "error" }); }
          p.cancelPendingPermissions();
        }
      },
      onChange: () => {
        const usage = this.claudeService.currentUsage;
        if (usage) {
          for (const p of this.panels) {
            if (p.provider === "claude" && !p.isClosed) p.post({ type: "quota", groups: usage });
          }
        }
        this.changed.fire();
      },
      log: (line) => this.output.debug(line),
    });
    const readClaudeKey = () => void Promise.resolve(context.secrets.get(CLAUDE_KEY_SECRET)).then((k) => {
      this.claudeKeySet = !!k;
      this.pushEcoSettingsAll();
      this.changed.fire();
    }, (e) => this.output.warn(`claude key: ${errorText(e)}`));
    readClaudeKey();
    context.subscriptions.push(context.secrets.onDidChange((e) => { if (e.key === CLAUDE_KEY_SECRET) readClaudeKey(); }));
    // Andere Fenster können inzwischen Kontingent verbraucht haben
    context.subscriptions.push(vscode.window.onDidChangeWindowState((w) => { if (w.focused) this.pushDailyGuardAll(); }));
    context.subscriptions.push(vscode.window.onDidCloseTerminal((t) => this.setupAuth.onTerminalClosed(t)));
    this.onDidChange(() => this.syncContext());
    // Agenten- und Team-Dateien im Arbeitsbereich und global beobachten
    const studioDirty = () => { this.studioCache = undefined; this.studioChanged.fire(); this.changed.fire(); StudioPanel.refresh(); };
    for (const w of [
      vscode.workspace.createFileSystemWatcher("**/{.agents,.agent,_agents,_agent}/agents/**/*.md"),
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.join(os.homedir(), ".gemini", "config", "agents")), "**/*.md")),
      vscode.workspace.createFileSystemWatcher("**/{.agents,.agent,_agents,_agent}/teams/**/*.{yaml,yml}"),
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.join(os.homedir(), ".gemini", "config", "teams")), "**/*.{yaml,yml}")),
    ]) {
      w.onDidCreate(studioDirty); w.onDidChange(studioDirty); w.onDidDelete(studioDirty);
      context.subscriptions.push(w);
    }
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(studioDirty));
    this.studioDirty = studioDirty;
    this.editorCtx.onDidChange((ctx) => { for (const p of this.panels) p.post({ type: "editorContext", ctx }); });
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("levity.sidebar.hiddenQuotaGroups")) this.changed.fire();
      if (e.affectsConfiguration("levity.defaultProvider")) { this.followedProvider = undefined; this.changed.fire(); }
      if (e.affectsConfiguration("levity.quotaFallback") || e.affectsConfiguration("levity.fallbackModel") || e.affectsConfiguration("levity.geminiReserve")) {
        this.pushFallbackAll();
        this.changed.fire();
      }
      if (
        e.affectsConfiguration("levity.watchdog")
        || e.affectsConfiguration("levity.watchdogAction")
        || e.affectsConfiguration("levity.watchdogSensitivity")
        || e.affectsConfiguration("levity.answerBudget")
        || e.affectsConfiguration("levity.answerBudgetAction")
        || e.affectsConfiguration("levity.dailyQuotaLimit")
      ) {
        this.analyticsChanged.fire();
        this.pushDailyGuardAll();
      }
      if (e.affectsConfiguration("levity.compactHintTokens") || e.affectsConfiguration("levity.ecoContext")) {
        this.pushEcoSettingsAll();
      }
      if (
        e.affectsConfiguration("levity.defaultModel")
        || e.affectsConfiguration("levity.defaultMode")
        || e.affectsConfiguration("levity.defaultThinking")
      ) {
        this.pushDefaultConfigsAll();
      }
      if (!e.affectsConfiguration("levity.accent")) return;
      const theme = { type: "theme" as const, ...this.accent() };
      for (const p of this.panels) p.post(theme);
      for (const m of this.agentMaps.values()) m.post(theme);
      this.toolsService.broadcastTheme(theme);
      StudioPanel.broadcastTheme(theme);
      ReplayPanel.broadcastTheme(theme);
      AnalyticsPanel.broadcastTheme(theme);
      this.themeListeners.forEach((fn) => fn());
    }));
  }

  /** Weitere Webviews (Seitenleiste), die bei Farbwechsel neu gezeichnet werden. */
  readonly themeListeners = new Set<() => void>();

  editorContext(): EditorContext | null { return this.editorCtx.current; }
  quotaGroups(provider?: ProviderId): UsageGroup[] | undefined {
    return provider === "claude" ? this.claudeService.currentUsage : this.usage;
  }

  /** Für /usage: Kontingent frisch abfragen. */
  async loadUsage(provider?: ProviderId): Promise<{ groups?: UsageGroup[]; error?: string }> {
    if (provider === "claude") {
      await this.refreshClaude();
      const status = this.claudeService.status();
      if (!status.available) return { error: status.error ?? tr("Claude ACP is not ready yet.") };
      return { groups: status.usage, error: status.error };
    }
    await this.refreshUsage();
    if (!this.setupAuth.currentAgy) return { error: tr("Antigravity CLI was not found.") };
    return { groups: this.usage, error: this.usageError };
  }

  /** Anbieter des zuletzt geöffneten Chats. Nur im Speicher: Die Einstellung bleibt die Wahl des Nutzers. */
  private followedProvider?: ProviderId;

  /** Seitenleiste, Kontingent und neue Sitzungen folgen dem Chat, mit dem gerade gearbeitet wird. */
  private followPanel(panel: ChatPanel): void {
    if (panel.isClosed || panel.provider === this.defaultProvider()) return;
    this.followedProvider = panel.provider;
    if (panel.provider === "claude" && !this.claudeService.currentUsage) void this.refreshClaude();
    this.changed.fire();
  }

  defaultProvider(): ProviderId {
    return this.followedProvider ?? normalizeProvider(vscode.workspace.getConfiguration("levity").get("defaultProvider"));
  }

  async setDefaultProvider(provider: ProviderId): Promise<void> {
    const next = normalizeProvider(provider);
    this.followedProvider = next;
    const cfg = vscode.workspace.getConfiguration("levity");
    const info = cfg.inspect<ProviderId>("defaultProvider");
    const target = info?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    await cfg.update("defaultProvider", next, target);
    if (next === "claude") void this.refreshClaude();
    this.changed.fire();
  }

  async installClaudeAcp(): Promise<void> {
    if ([...this.panels].some((p) => p.provider === "claude" && p.busy)) {
      void vscode.window.showInformationMessage(tr("Wait until Claude has finished, then update the adapter."));
      return;
    }
    const ok = await this.claudeService.installAdapter();
    if (this.claudeService.status().available) await this.reattach(this.openPanels("claude"));
    if (ok) {
      void vscode.window.showInformationMessage(tr("Claude ACP adapter installed."));
      await this.refreshClaude();
    } else {
      const err = this.claudeService.status().error ?? tr("Installation failed.");
      void vscode.window.showErrorMessage(tr("Could not install Claude ACP adapter: {0}", err));
    }
  }

  /** Fehlertext für Claude-Chats; bei fehlender Anmeldung mit Weg zur Schlüssel-Eingabe. */
  private claudeErrorText(e: unknown): string {
    if (!isClaudeAuthError(e)) return errorText(e);
    this.claudeService.noteAuthRequired();
    const text = this.claudeKeySet
      ? tr("Anthropic did not accept the saved API key. Enter a valid key to continue.")
      : tr("Claude is not signed in. Enter your own Anthropic API key to use Claude in Levity.");
    const enter = tr("Enter API key");
    void vscode.window.showWarningMessage(text, enter).then((c) => { if (c === enter) void this.setupClaudeKey(); });
    return text;
  }

  private claudeBusy(): boolean {
    if (![...this.panels].some((p) => p.provider === "claude" && p.busy)) return false;
    void vscode.window.showInformationMessage(tr("Wait until Claude has finished, then try again."));
    return true;
  }

  /** Befehl „Anthropic-API-Schlüssel eingeben“: erklärt Kosten, prüft den Schlüssel einmal, speichert ihn im SecretStorage. */
  async setupClaudeKey(): Promise<void> {
    if (this.claudeBusy()) return;
    const detail = [
      tr("• Costs: Claude requests are billed to your own Anthropic Console account. Set a spending limit there."),
      tr("• Priority: the key is used instead of an existing Claude Code sign-in."),
      tr("• Security: commands that Claude runs (terminal, scripts) can read the key from their environment."),
      tr("• Levity keeps the key in VS Code's secret storage and passes it only to the local Claude process."),
    ].join("\n\n");
    const open = tr("Open Anthropic Console");
    const enter = tr("Enter API key");
    const choice = await vscode.window.showInformationMessage(tr("Use Claude with your own Anthropic API key?"), { modal: true, detail }, enter, open);
    if (!choice) return;
    if (choice === open) await vscode.env.openExternal(vscode.Uri.parse(CLAUDE_CONSOLE_KEYS_URL));
    const key = (await vscode.window.showInputBox({
      title: tr("Anthropic API key"),
      prompt: tr("Paste your API key from {0}", CLAUDE_CONSOLE_KEYS_URL),
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (isClaudeApiKey(v) ? undefined : tr("Enter an Anthropic API key (sk-ant-api…). Subscription tokens and admin keys are not accepted.")),
    }))?.trim();
    if (!key) return;
    const check = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: tr("Checking the API key…") },
      () => checkClaudeKey(key),
    );
    if (check.verdict === "rejected") {
      void vscode.window.showErrorMessage(tr("Anthropic rejected this API key (HTTP {0}). Nothing was saved.", String(check.status)));
      return;
    }
    if (this.claudeBusy()) return;
    await this.context.secrets.store(CLAUDE_KEY_SECRET, key);
    this.claudeKeySet = true;
    this.pushEcoSettingsAll();
    this.output.info(`[claude] API key saved (${check.verdict})`);
    if (check.verdict === "ok") void vscode.window.showInformationMessage(tr("API key saved. Claude is ready."));
    else void vscode.window.showWarningMessage(tr("The API key could not be checked right now ({0}). It was saved anyway – Levity will see at the first use whether it works.", check.error ?? `HTTP ${check.status}`));
    await this.restartClaude();
  }

  /** Befehl „Anthropic-API-Schlüssel entfernen“. */
  async removeClaudeKey(): Promise<void> {
    if (!this.claudeKeySet) { void vscode.window.showInformationMessage(tr("No Anthropic API key is saved.")); return; }
    if (this.claudeBusy()) return;
    const ok = tr("Remove");
    if (await vscode.window.showWarningMessage(tr("Delete the Anthropic API key from VS Code?"), { modal: true }, ok) !== ok) return;
    if (this.claudeBusy()) return;
    await this.context.secrets.delete(CLAUDE_KEY_SECRET);
    this.claudeKeySet = false;
    this.pushEcoSettingsAll();
    this.output.info("[claude] API key removed");
    await this.restartClaude();
  }

  /** Startet Claude mit den neuen Zugangsdaten und holt offene (auch zuvor gescheiterte) Chats zurück. */
  private async restartClaude(): Promise<void> {
    this.claudeService.credentialsChanged();
    this.changed.fire();
    await this.reattach(this.openPanels("claude"));
    await this.refreshClaude();
  }

  async refreshClaude(): Promise<void> {
    this.claudeService.redetect();
    if (this.claudeService.status().available) {
      await this.claudeService.refreshSessions();
    } else {
      this.changed.fire();
    }
  }

  async continueInClaude(panel: ChatPanel, pendingPrompt?: string, recentContext?: string): Promise<void> {
    const draft = buildClaudeContinueDraft(panel.title, recentContext, pendingPrompt);
    const next = await this.newSession("claude");
    if (!next.isClosed) {
      next.reveal();
      next.insertText(draft);
    }
  }

  accent(): { brand: string; brand2: string } {
    return accentColors(vscode.workspace.getConfiguration("levity").get<string>("accent"));
  }

  // ---------------- Prompt-Bibliothek (delegiert an PromptLibraryService) ----------------

  savedPrompts(): SavedPrompt[] { return this.promptsService.list(); }
  savePrompt(text: string): Promise<void> { return this.promptsService.save(text); }
  deletePrompt(id: string): Promise<void> { return this.promptsService.remove(id); }

  // ---------------- Benachrichtigungen ----------------

  notify(panel: ChatPanel, message: string, soundKind?: "done" | "approval"): void {
    if (soundKind && vscode.workspace.getConfiguration("levity").get<boolean>("notificationSound", false)) {
      panel.post({ type: "sound", kind: soundKind });
    }
    if (!vscode.workspace.getConfiguration("levity").get<boolean>("notifications", true)) return;
    const open = tr("Open");
    void vscode.window.showInformationMessage(message, open).then((a) => { if (a === open) panel.reveal(); });
  }

  onPanelStatusChange(): void {
    this.changed.fire();
  }

  // ---------------- Startanimation (nur beim echten Erststart) & Aha-Moment-Support ----------------

  shouldShowSplash(): boolean {
    if (!vscode.workspace.getConfiguration("levity").get<boolean>("startAnimation", true)) return false;
    if (this.context.globalState.get<boolean>(SPLASH_SHOWN_KEY, false)) return false;
    void this.context.globalState.update(SPLASH_SHOWN_KEY, true);
    return true;
  }

  dismissSupportBanner(): void {
    this.supportPromptShownThisRun = true;
    void this.context.globalState.update(SUPPORT_DISMISSED_KEY, true);
  }

  /** Einmalige, nicht-blockierende Support-Fußzeile nach echtem Nutzen (Zero Dark Patterns). */
  private maybeOfferSupport(panel: ChatPanel | undefined, reason: "subagents" | "watchdog" | "replay", count?: number): void {
    if (this.supportPromptShownThisRun) return;
    if (this.context.globalState.get<boolean>(SUPPORT_DISMISSED_KEY, false)) return;
    const target = panel ?? this.focusedPanel();
    if (!target || target.isClosed) return;
    this.supportPromptShownThisRun = true;
    target.post({ type: "supportBanner", reason, count });
  }

  // ---------------- MCP-Server, Plugins, Zeitpläne (delegiert an ToolsCatalogService) ----------------

  refreshTools(): Promise<void> { return this.toolsService.refreshTools(); }
  skillOpen(file: string): Promise<void> { return this.toolsService.skillOpen(file); }
  skillRemove(file: string, name: string): Promise<void> { return this.toolsService.skillRemove(file, name); }
  mcpToggle(name: string, enable: boolean): Promise<void> { return this.toolsService.mcpToggle(name, enable); }
  mcpAdd(): Promise<void> { return this.toolsService.mcpAdd(); }
  openCatalog(tab?: CatalogTab): void { this.toolsService.openCatalog(tab); }
  mcpPick(): Promise<void> { return this.toolsService.mcpPick(); }
  mcpRemove(name: string): Promise<void> { return this.toolsService.mcpRemove(name); }
  pluginToggle(name: string, enable: boolean): Promise<void> { return this.toolsService.pluginToggle(name, enable); }
  pluginInstall(): Promise<void> { return this.toolsService.pluginInstall(); }
  pluginRemove(name: string): Promise<void> { return this.toolsService.pluginRemove(name); }

  /** Neuer Zeitplan: agy's eigener Befehl /schedule führt durch die Einrichtung. */
  async scheduleNew(): Promise<void> {
    const panel = await this.activePanel();
    panel.insertText("/schedule ");
  }

  scheduleRemove(id: string, name: string): Promise<void> { return this.toolsService.scheduleRemove(id, name); }

  // ---------------- Was ist neu ----------------

  /** Nach einem Update einmal auf die Neuerungen hinweisen. */
  checkWhatsNew(): void {
    const key = "levity.lastVersion";
    const last = this.context.globalState.get<string>(key);
    void this.context.globalState.update(key, this.version);
    if (!last || last === this.version) return;
    const show = tr("What's new");
    void vscode.window.showInformationMessage(tr("Levity was updated to {0}.", this.version), show)
      .then((a) => { if (a === show) void this.showWhatsNew(); });
  }

  async reportIssue(): Promise<void> {
    const url = issueUrl({
      levity: String(this.context.extension.packageJSON.version ?? "?"),
      agy: this.setupAuth.currentAgy?.version,
      vscode: vscode.version,
      os: `${process.platform} ${os.release()}`,
    });
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async showWhatsNew(): Promise<void> {
    WhatsNewPanel.show({
      extensionUri: this.context.extensionUri,
      version: this.version,
      accent: () => this.accent(),
      openStudio: () => this.openStudio(),
      openCatalog: () => this.openCatalog(),
      openDemoReplay: () => this.previewDemoReplay(),
      openChangelog: async () => {
        const uri = vscode.Uri.joinPath(this.context.extensionUri, "CHANGELOG.md");
        await vscode.commands.executeCommand("markdown.showPreview", uri);
      },
      openSponsor: async () => {
        await vscode.commands.executeCommand("levity.sponsor");
      },
    });
  }

  // ---------------- Sitzung in den laufenden Prozess laden ----------------

  private resetMain(): void {
    this.conn?.dispose();
    this.conn = undefined;
    this.reserveCoord.clearMainOpened();
  }

  /** Offene Chats eines Anbieters (ohne die, die gerade in der Reserve laufen). */
  private openPanels(provider: ProviderId): ChatPanel[] {
    return [...this.panels].filter((p) => p.provider === provider && !p.isClosed && !this.reserveCoord.isInReserve(p));
  }

  private isLoaded(provider: ProviderId, sessionId: string, conn: AcpConnection): boolean {
    return provider === "claude" ? !!this.claudeLoaded.get(conn)?.has(sessionId) : this.reserveCoord.hasMainOpened(sessionId);
  }

  private markLoaded(provider: ProviderId, sessionId: string, conn: AcpConnection): void {
    if (provider !== "claude") { this.reserveCoord.recordMainOpened(sessionId); return; }
    const set = this.claudeLoaded.get(conn) ?? new Set<string>();
    set.add(sessionId);
    this.claudeLoaded.set(conn, set);
  }

  /** Updates dieser Sitzung ab jetzt an diesen Chat geben. */
  private register(sessionId: string, panel: ChatPanel): void {
    this.bySession.set(sessionId, panel);
    const early = this.earlyCommands.get(sessionId);
    if (early) { this.earlyCommands.delete(sessionId); panel.onUpdate(early); }
  }

  /** Verbindung für diesen Chat; seine Sitzung ist dort geladen (auch nach einem Neustart des Prozesses). */
  private async panelConn(panel: ChatPanel): Promise<AcpConnection> {
    const conn = panel.provider === "claude" ? await this.claudeService.connection() : await this.reserveCoord.sessionConn(panel);
    if (!this.reserveCoord.isInReserve(panel)) await this.ensureLoaded(panel, conn);
    return conn;
  }

  /** Sitzung still in diesen Prozess laden, falls er sie noch nicht hat. force = in jedem Fall schließen und neu laden. */
  private ensureLoaded(panel: ChatPanel, conn: AcpConnection, force = false): Promise<void> {
    const id = panel.sessionId;
    if (!id || (!force && this.isLoaded(panel.provider, id, conn))) return Promise.resolve();
    const running = this.loads.get(id);
    if (running?.conn === conn) return running.done;
    const done: Promise<void> = this.reloadSession(panel, id, conn, force).finally(() => {
      if (this.loads.get(id)?.done === done) this.loads.delete(id);
    });
    this.loads.set(id, { conn, done });
    return done;
  }

  private async reloadSession(panel: ChatPanel, id: string, conn: AcpConnection, force: boolean): Promise<void> {
    const before = panel.configOptions;
    await this.closing.get(id);
    if (force) await conn.request("session/close", { sessionId: id }, 10_000).catch(() => undefined);
    // Der Verlauf steht schon im Chat: Wiedergabe nicht noch einmal zeigen
    this.reserveCoord.muteSession(id, true);
    try {
      const res = await conn.request<any>("session/load", { sessionId: id, cwd: this.sessionCwd(id, panel.provider), mcpServers: [] }, 120_000);
      this.markLoaded(panel.provider, id, conn);
      const opts = await this.restoreOptions(conn, id, before, res?.configOptions ?? []);
      if (opts.length) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: opts });
      return;
    } catch (e) {
      // Eine nie benutzte Sitzung ist nirgends gespeichert und lässt sich nicht laden → frische Sitzung
      if (panel.hasHistory || panel.isClosed || !conn.running) throw e;
      this.output.debug(`empty session ${id} is gone, starting a new one: ${errorText(e)}`);
    } finally {
      this.reserveCoord.muteSession(id, false);
    }
    const res = await conn.request<any>("session/new", { cwd: this.workspaceCwd ?? process.cwd(), mcpServers: [] }, 60_000);
    const next: string = res.sessionId;
    this.markLoaded(panel.provider, next, conn);
    if (panel.isClosed) { if (panel.provider === "claude") this.closeClaudeSession(next, conn); return; }
    if (this.bySession.get(id) === panel) this.bySession.delete(id);
    this.register(next, panel);
    const opts = await this.restoreOptions(conn, next, before, res?.configOptions ?? []);
    if (panel.isClosed) return;
    panel.attachSession(next, opts.length ? opts : before);
    this.stopWatcher(id);
    this.startWatcher(panel);
  }

  /** Modell, Modus und Denkstufe des Chats nach dem Laden wiederherstellen. */
  private async restoreOptions(conn: AcpConnection, sessionId: string, before: ConfigOption[], opts: ConfigOption[]): Promise<ConfigOption[]> {
    for (const key of orderConfigKeysForDefaults(opts)) {
      const opt = opts.find((o) => defaultConfigKey(o) === key);
      const value = before.find((o) => defaultConfigKey(o) === key)?.currentValue;
      if (!opt || !value || opt.currentValue === value || !opt.options.some((o) => o.value === value)) continue;
      try {
        const r = await conn.request<any>("session/set_config_option", { sessionId, configId: opt.id, value }, 30_000);
        if (Array.isArray(r?.configOptions)) opts = r.configOptions;
      } catch (e) { this.output.warn(`could not restore ${opt.id}=${value}: ${errorText(e)}`); }
    }
    return opts;
  }

  /** Claude startet je Sitzung einen eigenen Prozess: beim Schließen des Tabs beenden. */
  private closeClaudeSession(sessionId: string, conn: AcpConnection | undefined = this.claudeService.currentConnection): void {
    if (!conn?.running || !conn.initialized?.agentCapabilities?.sessionCapabilities?.close) return;
    this.claudeLoaded.get(conn)?.delete(sessionId);
    const done: Promise<void> = conn.request("session/close", { sessionId }, 10_000)
      .then(() => undefined, (e) => { this.output.debug(`claude session/close: ${errorText(e)}`); })
      .finally(() => { if (this.closing.get(sessionId) === done) this.closing.delete(sessionId); });
    this.closing.set(sessionId, done);
  }

  /** Chats an den (neuen) Prozess anbinden, auch solche, deren Öffnen gescheitert war. Liefert die gescheiterten. */
  private async reattach(panels: ChatPanel[], force = false): Promise<Set<ChatPanel>> {
    const failed = new Set<ChatPanel>();
    await new Promise((r) => setTimeout(r, 0)); // abgebrochene Anfragen des alten Prozesses zuerst abschließen lassen
    for (const p of panels) {
      if (p.isClosed) continue;
      try {
        if (!p.sessionId) {
          if (p.pendingSessionId) await this.loadPanelSession(p, p.pendingSessionId);
          else if (p.provider === "claude") await this.startClaudeSession(p);
          else await this.startAgySession(p);
          if (!p.sessionId) failed.add(p); // Fehler steht schon im Chat
          continue;
        }
        const conn = p.provider === "claude" ? await this.claudeService.connection() : await this.connection();
        await this.ensureLoaded(p, conn, force);
        if (p.provider !== "claude" && !this.fallback.wish(p)) this.fallback.remember(p, p.configOptions);
        p.lastError = false;
        p.post({ type: "replayDone" });
      } catch (e) {
        failed.add(p);
        this.output.warn(`reattach ${p.provider} ${p.sessionId}: ${errorText(e)}`);
        if (!p.isClosed) p.post({ type: "error", message: p.provider === "claude" ? this.claudeErrorText(e) : errorText(e) });
      }
    }
    return failed;
  }

  /** 1-Klick-Neuverbindung nach Prozessabbruch (inkl. Wiederanbinden offener Sitzungen). */
  async reconnect(panel: ChatPanel): Promise<void> {
    const claude = panel.provider === "claude";
    if (this.reserveCoord.isInReserve(panel)) {
      // Chat läuft in der Reserve: nur deren Prozess neu starten; die Sitzung wird vor der nächsten Nachricht neu geladen
      this.reserveCoord.stop();
      panel.lastError = false;
      panel.post({ type: "hint", message: tr("Reconnected to Antigravity.") });
      this.changed.fire();
      return;
    }
    const all = this.openPanels(panel.provider);
    const current = claude ? this.claudeService.currentConnection : this.conn;
    let failed: Set<ChatPanel>;
    if (current?.running && all.some((p) => p !== panel && p.busy)) {
      failed = await this.reattach([panel], true); // andere Chats antworten gerade: deren Prozess nicht beenden
    } else {
      if (claude) this.claudeService.reset(); else this.resetMain();
      failed = await this.reattach(all);
    }
    if (!failed.has(panel)) panel.post({ type: "hint", message: claude ? tr("Reconnected to Claude.") : tr("Reconnected to Antigravity.") });
    this.changed.fire();
  }

  /** Demo-Replay öffnen (funktioniert auch vor agy-Installation/Anmeldung). */
  previewDemoReplay(): void {
    const data = demoReplayData(uiLanguage(), this.version);
    ReplayPanel.show(this.context.extensionUri, data, { type: "theme", ...this.accent() });
  }

  /** Beendet den Abo-Prozess geordnet, damit Windows Dateisperren auf Sitzungs-DBs freigibt (nur wenn kein Abo-Chat arbeitet). */
  private async stopMainForSync(): Promise<boolean> {
    if ([...this.panels].some((p) => p.busy && p.provider !== "claude" && !this.reserveCoord.isInReserve(p))) return false;
    const main = this.conn;
    this.conn = undefined;
    this.reserveCoord.clearMainOpened();
    if (!main) return true;
    await main.disposeAndWait(1_500);
    return true;
  }

  /** Lädt nach einem kurzen Neustart des Abo-Prozesses andere offene Abo-Tabs lautlos wieder an (ohne doppelte Wiedergabe). */
  private async reloadOtherMainPanels(excludeSessionId?: string): Promise<void> {
    const candidates = [...this.panels].filter((p) =>
      p.sessionId && !p.isClosed && p.provider !== "claude" && p.sessionId !== excludeSessionId
      && !this.reserveCoord.isInReserve(p) && !this.reserveCoord.hasMainOpened(p.sessionId));
    if (!candidates.length) return;
    let conn: AcpConnection;
    try { conn = await this.connection(); } catch { return; }
    for (const p of candidates) {
      const id = p.sessionId;
      if (!id || p.isClosed || this.reserveCoord.isInReserve(p) || this.reserveCoord.hasMainOpened(id)) continue;
      try { await this.ensureLoaded(p, conn); }
      catch (err) { this.output.warn(`[reserve] reload main panel ${id}: ${errorText(err)}`); }
    }
  }

  /** Geordnetes Herunterfahren (aus async deactivate): Reserve + Abo sauber beenden und neuere Reserve-Verläufe zurückkopieren. */
  async shutdown(): Promise<void> {
    if (this.isDisposed) return;
    await this.reserveCoord.shutdown();
    const main = this.conn;
    this.conn = undefined;
    if (main) {
      await main.disposeAndWait(1_500);
    }
    await this.reserveCoord.syncAfterStop();
    this.dispose();
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.diff.dispose();
    this.editorCtx.dispose();
    if (this.usageTimer) clearInterval(this.usageTimer);
    this.setupAuth.dispose();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const t of this.cancelTimers.values()) clearTimeout(t);
    this.cancelTimers.clear();
    this.meter.dispose();
    this.claudeMeter.dispose();
    this.quotaQueue.dispose();
    this.marks.dispose();
    for (const w of this.watchers.values()) w.dispose();
    this.reserveCoord.dispose();
    this.claudeService.dispose();
    this.conn?.dispose();
    this.changed.dispose();
    this.agentsChanged.dispose();
    this.studioChanged.dispose();
    this.analyticsChanged.dispose();
  }

  /** Alle geöffneten Workspace-Ordner (Multi-Root-Unterstützung). */
  get workspaceFolders(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  }

  /** Aktiver Workspace-Ordner (bevorzugt der Ordner des aktiven Editors, sonst der erste Root). */
  private get workspaceCwd(): string | undefined {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri) {
      const folder = vscode.workspace.getWorkspaceFolder(activeUri);
      if (folder) return folder.uri.fsPath;
    }
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private get version(): string {
    return String(this.context.extension.packageJSON.version ?? "0.0.0");
  }

  // ---------------- agy finden & verbinden ----------------

  resolveAgy(force = false): Promise<AgyLocation | undefined> { return this.setupAuth.resolveAgy(force); }

  private async connection(): Promise<AcpConnection> {
    await this.reserveCoord.ensureSynced();
    const agy = await this.resolveAgy();
    if (!agy) throw new Error(this.setupAuth.agyError);
    if (!this.conn) {
      const conn = new AcpConnection(
        agy.path, this.workspaceCwd,
        (method, params) => this.onClientRequest(method, params),
        (line) => this.output.debug(line),
      );
      conn.on("notification", (method: string, params: any) => this.onNotification(method, params, "agy"));
      conn.on("exit", () => {
        if (this.conn !== conn) return;
        this.conn = undefined;
        this.reserveCoord.clearMainOpened();
        for (const p of this.panels) {
          if (p.provider === "claude" || this.reserveCoord.isInReserve(p)) continue; // läuft in anderem Prozess weiter
          if (p.busy) { p.busy = false; p.post({ type: "turnEnd", stopReason: "error" }); }
          p.cancelPendingPermissions();
        }
        this.changed.fire();
      });
      this.conn = conn;
    }
    const conn = this.conn;
    if (!conn.initialized) {
      try {
        await conn.start(this.version);
      } catch (e) {
        if (this.conn === conn) {
          this.conn = undefined;
          conn.dispose();
        }
        throw e;
      }
    }
    if (this.conn !== conn) throw new Error("agy connection superseded during start.");
    return conn;
  }

  private onNotification(method: string, params: any, source: ProviderId = "agy"): void {
    if (method !== "session/update") return;
    const rawPanel = this.bySession.get(params?.sessionId);
    const panel = rawPanel && rawPanel.provider === source ? rawPanel : undefined;
    let update = params?.update;
    if (!update) return;
    if (!panel && update.sessionUpdate === "available_commands_update") {
      this.earlyCommands.set(params.sessionId, update);
      if (this.earlyCommands.size > 20) this.earlyCommands.delete(this.earlyCommands.keys().next().value!);
      return;
    }
    // Beim Umzug oder Neuladen kommt der Verlauf erneut – der steht schon im Chat, nicht doppelt zeigen
    if (this.reserveCoord.isMuted(params.sessionId) && !["config_option_update", "current_mode_update", "available_commands_update", "usage_update"].includes(update.sessionUpdate)) return;
    if (source === "agy") {
      if (panel) update = this.reserveCoord.observeUpdate(panel, update);
    }
    if (update.sessionUpdate === "session_info_update" && update.title) {
      const custom = this.customTitle(params.sessionId);
      if (panel) panel.setTitle(custom ?? update.title);
      if (source === "claude") {
        if (!this.deletedSessions.has(params.sessionId)) {
          this.claudeService.recordSessionTitle(params.sessionId, update.title);
        }
      } else {
        const rs = this.remoteSessions.find((s) => s.sessionId === params.sessionId);
        if (rs) rs.title = update.title;
        else if (!this.deletedSessions.has(params.sessionId)) this.remoteSessions.unshift({ sessionId: params.sessionId, title: update.title, cwd: this.workspaceCwd, updatedAt: new Date().toISOString() });
      }
      this.changed.fire();
      if (custom) return; // eigener Titel hat Vorrang, auch im Chat-Kopf
    }
    if (source === "agy" && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.name === "invoke_subagent") {
      // agy legt die Unteragenten-Dateien kurz nach dem Aufruf an → zweimal nachsehen
      const w = this.watchers.get(params.sessionId);
      w?.poke();
      setTimeout(() => w?.poke(), 700);
    }
    panel?.onUpdate(update);
  }

  // ---------------- Agenten-Struktur ----------------

  private startWatcher(panel: ChatPanel): void {
    const id = panel.sessionId;
    if (!id || this.watchers.has(id)) return;
    if (panel.provider === "claude") {
      this.watchers.set(id, new ClaudeAgentWatcher(
        new ClaudeAgentReader(id), () => ({ busy: panel.busy, title: panel.title }),
        (nodes) => {
          const packed = packAgentPayload(nodes);
          panel.post({ type: "agents", nodes: packed.nodes, definitions: packed.definitions });
          this.agentMaps.get(id)?.update(nodes, panel.title);
          this.agentsChanged.fire();
        },
        (s) => this.output.debug(s),
        (type) => claudeAgentDefinition(type, this.workspaceCwd),
      ));
      return;
    }
    const watcher = new AgentWatcher(
      id, this.brain, this.agentDefs,
      () => ({ busy: panel.busy, title: panel.title }),
      (nodes) => {
        const packed = packAgentPayload(nodes);
        panel.post({ type: "agents", nodes: packed.nodes, definitions: packed.definitions });
        this.agentMaps.get(id)?.update(nodes, panel.title);
        this.watch(panel, id, nodes);
        // Subagenten-Nutzung für einmaligen Aha-Moment-Hinweis zählen
        if (nodes.some((n) => n.parentId !== null) && !this.countedSubagentSessions.has(id)) {
          this.countedSubagentSessions.add(id);
          const next = this.context.globalState.get<number>(SUBAGENT_RUNS_KEY, 0) + 1;
          void this.context.globalState.update(SUBAGENT_RUNS_KEY, next);
          if (next >= 10) this.maybeOfferSupport(panel, "subagents", next);
        }
        this.agentsChanged.fire();
      },
      (s) => this.output.debug(s),
      (nodes) => this.decorateRestarts(id, nodes),
      () => this.setupAuth.currentAgy?.version,
      (support) => {
        panel.post({ type: "agentSupport", support });
        this.agentMaps.get(id)?.post({ type: "agentSupport", support });
      },
      (nodes) => this.watch(panel, id, nodes),
    );
    this.watchers.set(id, watcher);
  }

  /** Schwarm-Wächter: hängende, kreisende oder teure Unteragenten melden. */
  private watch(panel: ChatPanel, sessionId: string, nodes: AgentNode[]): void {
    const cfg = vscode.workspace.getConfiguration("levity");
    if (!cfg.get<boolean>("watchdog", true)) return;
    const sensitivity = normalizeWatchdogSensitivity(cfg.get("watchdogSensitivity"));
    const action = normalizeWatchdogAction(cfg.get("watchdogAction"));
    let dog = this.watchdogs.get(sessionId);
    if (!dog) { dog = new Watchdog(); this.watchdogs.set(sessionId, dog); }
    for (const alert of dog.check(nodes, Date.now(), watchdogThresholds(sensitivity))) {
      const autoStop = panel.busy && !panel.cancelRequested && shouldAutoStopWatchdog(alert.kind, action);
      if (autoStop) {
        alert.autoStopped = true;
        this.cancel(panel);
        this.recordAnalytics({
          v: 1,
          type: "saving",
          at: new Date().toISOString(),
          kind: "watchdog_stop",
          workspace: this.workspaceBasename(),
          detail: `${alert.kind}:${alert.detail}`.slice(0, 80),
        });
      }
      this.output.info(`[watchdog] ${alert.kind} ${alert.role} (${alert.agentId})${autoStop ? " [auto-stopped]" : ""}: ${alert.detail}`);
      panel.post({ type: "watchAlert", alert });
      this.maybeOfferSupport(panel, "watchdog");
      if (autoStop || !vscode.window.state.focused || !panel.panel.visible) this.notify(panel, watchText(alert, panel.title));
    }
  }

  /** Trägt bei neu gestarteten Unteragenten die Verknüpfung alt → neu ein. */
  private decorateRestarts(sessionId: string, nodes: AgentNode[]): void {
    const links = this.replaced.get(sessionId) ?? new Map<string, { id: string; model: string }>();
    const pending = this.restarts.get(sessionId) ?? [];
    const taken = new Set([...links.values()].map((l) => l.id));
    for (const p of [...pending]) {
      const next = findReplacement(nodes, p, taken);
      if (!next) continue;
      links.set(p.oldId, { id: next.id, model: p.model });
      taken.add(next.id);
      pending.splice(pending.indexOf(p), 1);
    }
    if (links.size) this.replaced.set(sessionId, links);
    for (const n of nodes) {
      const l = links.get(n.id);
      if (l) n.replacedBy = l;
    }
  }

  // ---------------- Unteragent mit anderem Modell neu starten ----------------

  async restartSubagent(panel: ChatPanel, agentId: string, model: SubagentModel): Promise<void> {
    const sessionId = panel.sessionId;
    const nodes = sessionId ? this.watchers.get(sessionId)?.current ?? [] : [];
    const node = nodes.find((n) => n.id === agentId);
    if (!sessionId || !node || !canRestart(node, sessionId)) {
      void vscode.window.showWarningMessage(tr("This subagent cannot be restarted. Only active subagents started directly by the main agent can."));
      return;
    }
    const children = nodes.filter((n) => n.parentId === node.id).length;
    const separateWs = node.workspaceMode === "branch" || node.workspaceMode === "share";
    const detail = [
      tr("The subagent is stopped and started again with the same brief. Its progress so far is lost; changes it already made to files stay."),
      children ? tr("Its own subagents ({0}) are stopped as well.", children) : "",
      separateWs ? tr("Its separate workspace ({0}) is deleted – integrate its changes first.", node.workspaceMode!) : "",
      panel.busy ? tr("The main agent's current turn is cancelled first.") : "",
    ].filter(Boolean).join("\n\n");
    const ok = tr("Restart");
    const answer = await vscode.window.showWarningMessage(
      tr("Restart \"{0}\" with {1}?", node.role, modelLabel(model)), { modal: true, detail }, ok);
    if (answer !== ok) return;

    if (panel.busy) {
      this.cancel(panel);
      if (!(await waitFor(() => !panel.busy, 20_000))) {
        panel.post({ type: "error", message: tr("The current turn could not be cancelled. Please try again.") });
        return;
      }
    }
    // Aktuellen Stand erneut prüfen: während des Dialogs/Abbruchs kann sich etwas geändert haben
    const fresh = this.watchers.get(sessionId)?.current.find((n) => n.id === agentId);
    if (!fresh || !canRestart(fresh, sessionId)) {
      panel.post({ type: "error", message: tr("The subagent has changed in the meantime and was not restarted.") });
      return;
    }
    const since = Date.now();
    const list = this.restarts.get(sessionId) ?? [];
    list.push({ oldId: fresh.id, parentId: sessionId, role: fresh.role, typeName: fresh.typeName, model, since });
    this.restarts.set(sessionId, list);

    const text = buildRestartPrompt({
      id: fresh.id, role: fresh.role, typeName: fresh.typeName, model, workspace: fresh.workspaceMode, brief: fresh.prompt!,
    });
    this.output.info(`restart subagent ${fresh.id} (${fresh.role}) with model ${model}`);
    this.watchdogs.get(sessionId)?.reset(fresh.id);
    panel.post({ type: "controlPrompt", text });
    // Kontrolle: Der Hauptagent wartet oft auf den neuen Unteragenten, darum nicht erst am Zugende prüfen
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.panels.has(panel)) return; // Tab inzwischen geschlossen
      if (this.replaced.get(sessionId)?.has(fresh.id)) return;
      const pending = this.restarts.get(sessionId);
      if (pending) this.restarts.set(sessionId, pending.filter((p) => p.oldId !== fresh.id));
      panel.post({ type: "error", message: tr("The restart of \"{0}\" could not be confirmed. Check the main agent's answer.", fresh.role) });
    }, 90_000);
    this.timers.add(timer);
    const okPrompt = await this.prompt(panel, text);
    if (!okPrompt) {
      clearTimeout(timer);
      this.timers.delete(timer);
      const pending = this.restarts.get(sessionId);
      if (pending) this.restarts.set(sessionId, pending.filter((p) => p.oldId !== fresh.id));
    } else if (model === "flash_lite" || (model === "flash" && !/flash[-_ ]?lite/i.test(fresh.model ?? node.model ?? ""))) {
      this.recordAnalytics({
        v: 1,
        type: "saving",
        at: new Date().toISOString(),
        kind: "model_downgrade",
        workspace: this.workspaceBasename(),
        detail: `${fresh.role} -> ${model}`.slice(0, 80),
      });
    }
  }

  private stopWatcher(sessionId: string): void {
    this.watchers.get(sessionId)?.dispose();
    this.watchers.delete(sessionId);
    this.watchdogs.delete(sessionId);
    this.restarts.delete(sessionId);
    this.replaced.delete(sessionId);
  }

  openAgentMap(panel: ChatPanel, viewColumn?: vscode.ViewColumn): void {
    const id = panel.sessionId;
    if (!id) return;
    // Standardmäßig als Overlay direkt im Chat öffnen – nur bei explizitem Andocken einen Tab öffnen.
    if (!viewColumn) {
      panel.post({ type: "openAgentMapOverlay" });
      return;
    }
    const existing = this.agentMaps.get(id);
    if (existing) { existing.reveal(viewColumn); return; }
    const map = new AgentMapPanel(this.context.extensionUri, panel.title,
      () => this.agentMaps.delete(id),
      (href) => void panel.openLinkPublic(href),
      (agentId, model) => void this.restartSubagent(panel, agentId, model),
      () => this.workspaceCwd);
    this.agentMaps.set(id, map);
    map.post({ type: "theme", ...this.accent() });
    { const support = this.watchers.get(id)?.currentSupport; if (support) map.post({ type: "agentSupport", support }); }
    map.update(this.watchers.get(id)?.current ?? [], panel.title);
  }

  // ---------------- Eigene Titel, Anpinnen, Umbenennen, Löschen ----------------

  private pinnedSet(): Set<string> {
    return new Set(this.context.globalState.get<string[]>(PINNED_KEY, []));
  }

  async togglePin(sessionId: string): Promise<void> {
    const pinned = this.pinnedSet();
    if (pinned.has(sessionId)) pinned.delete(sessionId);
    else pinned.add(sessionId);
    await this.context.globalState.update(PINNED_KEY, [...pinned]);
    this.changed.fire();
  }

  private customTitle(sessionId: string): string | undefined {
    return this.context.globalState.get<Record<string, string>>(TITLES_KEY, {})[sessionId];
  }

  async renameSession(sessionId: string, current: string): Promise<void> {
    const title = await vscode.window.showInputBox({
      title: tr("Rename session"),
      value: current,
      valueSelection: [0, current.length],
      validateInput: (v) => (v.trim() ? undefined : tr("The name must not be empty.")),
    });
    if (title === undefined) return;
    const titles = { ...this.context.globalState.get<Record<string, string>>(TITLES_KEY, {}) };
    titles[sessionId] = title.trim();
    await this.context.globalState.update(TITLES_KEY, titles);
    this.bySession.get(sessionId)?.setTitle(title.trim());
    this.changed.fire();
  }

  /** In dieser Sitzung gelöschte IDs – agy meldet sie per session/list weiter, bis der Prozess neu startet. */
  private readonly deletedSessions = new Set<string>();

  async deleteSession(sessionId: string, title: string, provider?: ProviderId): Promise<void> {
    const resolvedProvider = provider ?? (this.bySession.get(sessionId)?.provider
      ?? (this.claudeService.sessions.some((s) => s.sessionId === sessionId) ? "claude" : "agy"));
    const del = tr("Delete");
    const answer = await vscode.window.showWarningMessage(
      resolvedProvider === "claude"
        ? tr("Delete the Claude session \"{0}\"? This cannot be undone.", title)
        : tr("Delete the session \"{0}\"? This removes the conversation from Antigravity and cannot be undone.", title),
      { modal: true }, del,
    );
    if (answer !== del) return;
    if (resolvedProvider === "claude") {
      const panel = this.bySession.get(sessionId);
      if (panel) panel.panel.dispose();
      try {
        await this.claudeService.deleteSession(sessionId);
        this.deletedSessions.add(sessionId);
        this.lastTurnMeta.delete(sessionId);
        const titles = { ...this.context.globalState.get<Record<string, string>>(TITLES_KEY, {}) };
        delete titles[sessionId];
        await this.context.globalState.update(TITLES_KEY, titles);
        const pinned = this.pinnedSet();
        if (pinned.delete(sessionId)) await this.context.globalState.update(PINNED_KEY, [...pinned]);
      } catch (e) {
        void vscode.window.showErrorMessage(tr("Could not delete the session: {0}", errorText(e)));
      }
      this.changed.fire();
      void this.refreshClaude();
      return;
    }
    const agy = await this.resolveAgy();
    if (!agy) return;
    // Offenen Tab schließen und die Sitzung in agy beenden, bevor die Daten gelöscht werden
    const panel = this.bySession.get(sessionId);
    if (panel) panel.panel.dispose();
    if (this.conn?.initialized?.agentCapabilities?.sessionCapabilities?.close) {
      try { await this.conn.request("session/close", { sessionId }, 10_000); } catch { /* evtl. nicht geladen */ }
    }
    try {
      await new Promise<void>((resolve, reject) => execFile(agy.path, ["conversations", "clean", "--yes", sessionId], { // Optionen vor der ID (Go-Flag-Parser)
        timeout: 30_000, windowsHide: true, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      }, (err, _out, stderr) => {
        const msg = String(stderr || err?.message || "").trim();
        // „not found“: agy hat die Sitzung schon gelöscht (z. B. beim ersten Versuch) – Ziel erreicht
        if (err && !/not found/i.test(msg)) reject(new Error(msg)); else resolve();
      }));
      this.deletedSessions.add(sessionId);
      this.lastTurnMeta.delete(sessionId);
      this.remoteSessions = this.remoteSessions.filter((s) => s.sessionId !== sessionId);
      const titles = { ...this.context.globalState.get<Record<string, string>>(TITLES_KEY, {}) };
      delete titles[sessionId];
      await this.context.globalState.update(TITLES_KEY, titles);
      const pinned = this.pinnedSet();
      if (pinned.delete(sessionId)) await this.context.globalState.update(PINNED_KEY, [...pinned]);
      await this.reserveCoord.forgetHandover(sessionId);
    } catch (e) {
      void vscode.window.showErrorMessage(tr("Could not delete the session: {0}", errorText(e)));
    }
    this.changed.fire();
    void this.refreshSessions();
  }

  private async onClientRequest(method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") {
      const panel = this.bySession.get(params?.sessionId);
      if (!panel) return { outcome: { outcome: "cancelled" } };
      return panel.requestPermission(params.toolCall, params.options ?? []);
    }
    throw new AcpError(`Method not supported by Levity: ${method}`, -32601);
  }

  // ---------------- Sitzungen ----------------

  private async startClaudeSession(panel: ChatPanel): Promise<void> {
    try {
      const conn = await this.claudeService.connection();
      const res = await conn.request<any>("session/new", { cwd: this.workspaceCwd ?? process.cwd(), mcpServers: [] }, 60_000);
      this.markLoaded("claude", res.sessionId, conn);
      if (panel.isClosed) { this.closeClaudeSession(res.sessionId, conn); return; }
      this.register(res.sessionId, panel); // vor den Voreinstellungen: Die Befehlsliste kommt sofort
      const configOptions = await this.applyDefaults(conn, res.sessionId, res?.configOptions ?? [], "claude");
      if (panel.isClosed) { this.closeClaudeSession(res.sessionId, conn); return; }
      panel.attachSession(res.sessionId, configOptions);
      panel.post({ type: "defaultConfigs", defaults: this.defaultConfigs("claude") });
      const usage = this.claudeService.currentUsage;
      if (usage) panel.post({ type: "quota", groups: usage });
      this.startWatcher(panel);
      this.changed.fire();
    } catch (e) {
      if (!panel.isClosed) panel.post({ type: "error", message: this.claudeErrorText(e) });
    }
  }

  async newSession(provider?: ProviderId): Promise<ChatPanel> {
    const resolved = provider ?? this.defaultProvider();
    if (resolved === "claude") {
      const panel = this.addPanel(tr("New Claude session"), false, "claude");
      panel.autoTitle = true;
      await this.startClaudeSession(panel);
      return panel;
    }
    const panel = this.addPanel(tr("New session"), false, "agy");
    panel.autoTitle = true;
    await this.startAgySession(panel);
    return panel;
  }

  private async startAgySession(panel: ChatPanel): Promise<void> {
    try {
      const conn = await this.connection();
      const res = await conn.request<any>("session/new", { cwd: this.workspaceCwd ?? process.cwd(), mcpServers: [] }, 60_000);
      this.setupAuth.learnTier(res);
      this.reserveCoord.recordMainOpened(res.sessionId);
      if (panel.isClosed) return;
      this.register(res.sessionId, panel);
      let configOptions: ConfigOption[] = res?.configOptions ?? [];
      configOptions = await this.applyDefaults(conn, res.sessionId, configOptions, "agy");
      const wished = configOptions;
      const auto = await this.avoidEmptyModel(conn, res.sessionId, configOptions);
      if (auto) configOptions = auto.configOptions;
      if (panel.isClosed) return;
      panel.attachSession(res.sessionId, configOptions);
      panel.post({ type: "defaultConfigs", defaults: this.defaultConfigs("agy") });
      // Automatisch gewechselt: das ursprüngliche Modell bleibt der Wunsch (Rückkehr, sobald Kontingent da ist)
      this.fallback.remember(panel, this.fallbackMode() === "off" ? configOptions : wished);
      this.pushFallback(panel);
      if (auto) panel.post({ type: "hint", message: tr("{0} has no quota left – this session uses {1}.", auto.from, auto.to) });
      this.startWatcher(panel);
      this.changed.fire();
    } catch (e) {
      this.setupAuth.noteAuthError(e);
      if (!panel.isClosed) panel.post({ type: "error", message: errorText(e) });
    }
  }

  /** Neues Gespräch: Ist das Kontingent des Modells leer, auf ein Modell mit freiem Kontingent wechseln. */
  private async avoidEmptyModel(conn: AcpConnection, sessionId: string, opts: ConfigOption[]): Promise<{ configOptions: ConfigOption[]; from: string; to: string } | undefined> {
    const model = opts.find((o) => o.id === "model");
    const check = checkModelQuota(model, this.usage);
    if (!model || !check?.alternative) return undefined;
    try {
      const r = await conn.request<any>("session/set_config_option", { sessionId, configId: model.id, value: check.alternative.value }, 30_000);
      const from = model.options.find((o) => o.value === model.currentValue)?.name ?? String(model.currentValue);
      return { configOptions: r?.configOptions ?? opts, from, to: check.alternative.name };
    } catch (e) {
      this.output.warn(`could not switch model: ${errorText(e)}`);
      return undefined;
    }
  }

  private async applyDefaults(conn: AcpConnection, sessionId: string, opts: ConfigOption[], provider: ProviderId): Promise<ConfigOption[]> {
    const defaults = this.defaultConfigs(provider);
    if (!Object.keys(defaults).length) return opts;
    // Apply model first, then mode, then thought_level — re-reading the latest opts after each call
    // so changing model cannot silently wipe dependent defaults like thinking effort.
    const keys = orderConfigKeysForDefaults(opts);
    for (const key of keys) {
      const opt = opts.find((o) => defaultConfigKey(o) === key);
      if (!opt) continue;
      const wish = lookupDefaultConfig(opt, defaults);
      const value = matchConfigOptionValue(opt, wish);
      if (!value || opt.currentValue === value) continue;
      try {
        const r = await conn.request<any>("session/set_config_option", { sessionId, configId: opt.id, value }, 30_000);
        if (Array.isArray(r?.configOptions)) opts = r.configOptions;
        this.output.debug(`[defaults] ${provider} ${opt.id}=${value}`);
      } catch (e) {
        this.output.warn(`could not set ${opt.id}=${value}: ${errorText(e)}`);
      }
    }
    return opts;
  }

  async openSession(sessionId: string, title: string, provider?: ProviderId): Promise<void> {
    const existing = this.bySession.get(sessionId);
    if (existing && !existing.isClosed) { existing.reveal(); this.followPanel(existing); return; }
    const resolved: ProviderId = provider
      ?? (this.claudeService.sessions.some((s) => s.sessionId === sessionId) ? "claude" : "agy");
    await this.loadPanelSession(this.addPanel(title || tr("Session"), true, resolved), sessionId);
  }

  /** Gespeicherte Sitzung mit Verlauf in diesen Chat laden. */
  private async loadPanelSession(panel: ChatPanel, sessionId: string): Promise<void> {
    panel.pendingSessionId = sessionId; // bleibt bei einem Fehler stehen: „Neu verbinden“ versucht es noch einmal
    this.register(sessionId, panel);
    if (panel.provider === "claude") {
      try {
        const conn = await this.claudeService.connection();
        await this.closing.get(sessionId);
        const cwd = this.sessionCwd(sessionId, "claude");
        const res = await conn.request<any>("session/load", { sessionId, cwd, mcpServers: [] }, 120_000);
        if (panel.isClosed) {
          // Inzwischen erneut geöffnet? Dann gehört die Sitzung dem neuen Tab
          if (!this.bySession.has(sessionId)) this.closeClaudeSession(sessionId, conn);
          return;
        }
        this.markLoaded("claude", sessionId, conn);
        panel.pendingSessionId = undefined;
        panel.attachSession(sessionId, res?.configOptions ?? []);
        panel.post({ type: "defaultConfigs", defaults: this.defaultConfigs("claude") });
        const usage = this.claudeService.currentUsage;
        if (usage) panel.post({ type: "quota", groups: usage });
        panel.post({ type: "replayDone" });
        this.startWatcher(panel);
        this.changed.fire();
      } catch (e) {
        if (this.bySession.get(sessionId) === panel) this.bySession.delete(sessionId);
        if (!panel.isClosed) panel.post({ type: "error", message: this.claudeErrorText(e) });
      }
      return;
    }
    try {
      await this.reserveCoord.syncSessionBeforeOpen(sessionId);
      const conn = await this.connection();
      const remote = this.remoteSessions.find((s) => s.sessionId === sessionId);
      const res = await conn.request<any>("session/load", {
        sessionId, cwd: remote?.cwd ? remote.cwd.replace(/^\/([A-Za-z]:)/, "$1") : (this.workspaceCwd ?? process.cwd()), mcpServers: [],
      }, 120_000);
      if (panel.isClosed) {
        if (this.bySession.get(sessionId) === panel) this.bySession.delete(sessionId);
        return;
      }
      panel.pendingSessionId = undefined;
      panel.attachSession(sessionId, res?.configOptions ?? []);
      panel.post({ type: "defaultConfigs", defaults: this.defaultConfigs("agy") });
      this.reserveCoord.recordMainOpened(sessionId);
      this.fallback.remember(panel, panel.configOptions);
      this.pushFallback(panel);
      this.reserveCoord.loadStoredHandover(panel, sessionId);
      panel.post({ type: "replayDone" });
      this.startWatcher(panel);
      this.changed.fire();
    } catch (e) {
      if (this.bySession.get(sessionId) === panel) this.bySession.delete(sessionId);
      this.setupAuth.noteAuthError(e);
      if (!panel.isClosed) panel.post({ type: "error", message: errorText(e) });
    }
  }

  /**
   * Verzweigen: agy kopiert die ganze Sitzung bis jetzt (session/fork kennt keinen Startpunkt,
   * vermessen mit agy 1.5.27). Die Kopie öffnet sich in einem neuen Tab mit vollem Verlauf.
   */
  async forkSession(panel: ChatPanel, promptText?: string): Promise<void> {
    if (!panel.sessionId) return;
    if (panel.busy) {
      void vscode.window.showInformationMessage(tr("Wait until the current answer is finished, then branch the session."));
      return;
    }
    try {
      const conn = await this.panelConn(panel);
      if (!conn.initialized?.agentCapabilities?.sessionCapabilities?.fork) {
        void vscode.window.showWarningMessage(tr("This backend cannot branch sessions."));
        return;
      }
      const res = await conn.request<any>("session/fork", { sessionId: panel.sessionId, cwd: this.workspaceCwd ?? process.cwd(), mcpServers: [] }, 60_000);
      const id: string | undefined = res?.sessionId;
      if (!id) throw new Error("session/fork returned no sessionId");
      const title = tr("{0} (branch)", panel.title);
      const titles = { ...this.context.globalState.get<Record<string, string>>(TITLES_KEY, {}) };
      titles[id] = title;
      await this.context.globalState.update(TITLES_KEY, titles);
      this.output.info(`forked ${panel.sessionId} → ${id}`);
      if (panel.provider === "claude") {
        await this.openSession(id, title, "claude");
        void this.refreshClaude();
      } else {
        if (!(await this.reserveCoord.openFork(panel, id, title))) await this.openSession(id, title, "agy");
        void this.refreshSessions();
      }
      if (promptText) this.bySession.get(id)?.insertText(promptText);
    } catch (e) {
      void vscode.window.showErrorMessage(tr("Could not branch the session: {0}", errorText(e)));
    }
  }

  /** Chat-Tab nach einem Neuladen von VS Code wiederherstellen (VS Code ruft das erst auf, wenn der Tab sichtbar wird). */
  async restoreChat(tab: vscode.WebviewPanel, saved: unknown): Promise<void> {
    const s = (saved && typeof saved === "object" ? saved : {}) as { sessionId?: unknown; provider?: unknown; title?: unknown };
    const id = typeof s.sessionId === "string" && /^[\w.-]{1,128}$/.test(s.sessionId) ? s.sessionId : undefined;
    // Nie benutzte, gelöschte oder schon offene Chats: leeren Tab schließen
    if (!id || this.deletedSessions.has(id) || this.bySession.has(id)) { tab.dispose(); return; }
    const provider = normalizeProvider(s.provider);
    const title = this.customTitle(id) ?? (typeof s.title === "string" && s.title ? s.title.slice(0, 200) : tr("Session"));
    const panel = this.addPanel(title, true, provider, tab);
    this.register(id, panel); // sofort, damit ein Klick in der Seitenleiste keinen zweiten Tab öffnet
    // Die Sitzungsliste kennt den Ordner der Sitzung
    const known = provider === "claude" ? this.claudeService.sessions : this.remoteSessions;
    if (!known.some((x) => x.sessionId === id)) {
      try { await (provider === "claude" ? this.claudeService.refreshSessions() : this.refreshSessions()); } catch { /* Laden versucht es trotzdem */ }
    }
    if (!panel.isClosed) await this.loadPanelSession(panel, id);
  }

  private addPanel(title: string, resumed: boolean, provider: ProviderId = "agy", tab?: vscode.WebviewPanel): ChatPanel {
    const panel = new ChatPanel(this.context.extensionUri, this, title, resumed, provider, tab);
    this.panels.add(panel);
    const activate = () => {
      this.followPanel(panel);
      void vscode.commands.executeCommand("setContext", "levity.chatProvider", provider); // Knöpfe in der Titelleiste
    };
    panel.panel.onDidChangeViewState(() => { if (panel.panel.active) activate(); });
    if (!tab || tab.active) activate();
    this.changed.fire();
    return panel;
  }

  /** Fokussierter oder sichtbarer Chat, ohne einen neuen anzulegen. */
  focusedPanel(): ChatPanel | undefined {
    return [...this.panels].find((p) => p.panel.active) ?? [...this.panels].find((p) => p.panel.visible);
  }

  /** Fokussierter Chat oder – falls keiner – ein neuer. */
  async activePanel(): Promise<ChatPanel> {
    const active = [...this.panels].find((p) => p.panel.active) ?? [...this.panels].find((p) => p.panel.visible);
    if (active) return active;
    return this.newSession();
  }

  // ---------------- ChatPanelHost ----------------

  async prompt(panel: ChatPanel, text: string, mentions?: Mention[], extras?: PromptExtras): Promise<boolean> {
    if (panel.isClosed || panel.busy) return false;
    if (!panel.sessionId) { panel.post({ type: "error", message: tr("The session is not ready yet.") }); return false; }
    if (panel.autoTitle && !this.customTitle(panel.sessionId)) {
      const pt = provisionalTitle(text);
      if (pt) panel.setTitle(pt);
    }
    panel.beginTurn();
    panel.cancelRequested = false;
    const turn = panel.turnSeq;
    const isClaude = panel.provider === "claude";
    (isClaude ? this.claudeMeter : this.meter).start(panel, panel.sessionId);
    let sessionId = panel.sessionId;
    const started = Date.now();
    panel.busy = true;
    panel.lastError = false;
    panel.post({ type: "turnStart" });
    this.watchers.get(panel.sessionId)?.poke();
    this.changed.fire();
    let ok = false;
    let fromReserve = false; // Fehler der Reserve markieren nie den Google-Login als abgelaufen
    let turnExecuted = false;
    let turnUsage: PromptUsage | undefined;
    let turnStopReason: string | undefined;
    const turnWorkspace = this.workspaceBasename();
    // Die Änderungskarte muss VOR turnEnd ankommen: Mit turnEnd schickt der Chat sofort
    // die nächste Nachricht aus der Warteschlange ab, sonst landet die Karte darunter.
    let changesShown = false;
    const showChanges = () => {
      if (changesShown || panel.turnSeq !== turn) return;
      changesShown = true;
      try { panel.endTurn(); } catch (e) { this.output.warn(`changes: ${errorText(e)}`); }
    };
    try {
      const blocks = promptBlocks(text, mentions, extras, this.editorCtx.current);
      if (isClaude) {
        const c = await this.panelConn(panel);
        const extra = expandClaudeCommand(text, panel.nativeCommands);
        if (extra) blocks[0].text = extra.text;
        if (extra?.name === "plan") {
          // Claudes eigener Planmodus: Änderungen an Dateien sind bis zur Zustimmung gesperrt
          const mode = panel.configOptions.find((o) => o.id === "mode" || o.category === "mode");
          if (mode && mode.currentValue !== "plan" && mode.options.some((o) => o.value === "plan")) await this.setConfig(panel, mode.id, "plan");
        }
        sessionId = panel.sessionId ?? sessionId;
        if (panel.cancelRequested || panel.isClosed || panel.turnSeq !== turn) {
          turnStopReason = "cancelled";
          if (!panel.isClosed && panel.turnSeq === turn) {
            showChanges();
            panel.post({ type: "turnEnd", stopReason: "cancelled" });
          }
          return false;
        }
        panel.activity.reset();
        turnExecuted = true;
        this.claudeTurns++;
        const res = await c.request<any>("session/prompt", { sessionId, prompt: blocks }).finally(() => { this.claudeTurns--; });
        panel.hasHistory = true;
        this.claudeService.noteAuthOk();
        if (panel.turnSeq !== turn) return false;
        turnUsage = res?.usage;
        turnStopReason = res?.stopReason;
        ok = true;
        showChanges();
        panel.post({ type: "turnEnd", stopReason: res?.stopReason ?? "end_turn", usage: res?.usage });
        if (Date.now() - started >= NOTIFY_AFTER_MS && res?.stopReason !== "cancelled") {
          if (!vscode.window.state.focused || !panel.panel.visible) {
            this.notify(panel, tr("Claude has finished in \"{0}\".", panel.title), "done");
          } else if (vscode.workspace.getConfiguration("levity").get<boolean>("notificationSound", false)) {
            panel.post({ type: "sound", kind: "done" });
          }
        }
      } else {
        await this.connection(); // Abo-Prozess bereit (auch Reserve-Chats brauchen ihn für den Rückweg)
        await this.panelConn(panel); // nach einem Neustart von agy: Sitzung erst wieder laden
        sessionId = panel.sessionId ?? sessionId;
        // Leeres Kontingent: ohne Rückfrage auf einen anderen Topf ausweichen (src/features/quotaFallback.ts)
        const attempt = await this.fallback.run(panel, async (continuation) => {
          panel.activity.reset();
          const inReserve = this.reserveCoord.isInReserve(panel);
          try {
            const c = await this.panelConn(panel);
            let prompt: unknown[] = continuation ? [{ type: "text", text: CONTINUE_PROMPT }] : blocks;
            const handover = inReserve ? undefined : this.reserveCoord.peekHandover(panel);
            if (handover) prompt = [{ type: "text", text: handover }, ...prompt];
            if (inReserve) {
              this.reserveCoord.recordPrompt(panel, continuation ? "(continue after an interruption)" : text);
              this.reserveCoord.setBusy(panel, true);
            }
            turnExecuted = true;
            const result = await c.request<any>("session/prompt", { sessionId, prompt });
            panel.hasHistory = true;
            if (handover) { this.reserveCoord.consumeHandover(panel); void this.reserveCoord.forgetHandover(sessionId); }
            if (inReserve) this.reserveCoord.countTurn(result?.usage, modelOptOf(panel.configOptions)?.currentValue);
            return { result, errorText: result?.stopReason === "cancelled" ? undefined : panel.activity.errorText, started: panel.activity.started };
          } catch (error) {
            return { error, started: panel.activity.started };
          } finally {
            if (inReserve) this.reserveCoord.setBusy(panel, false);
          }
        }, () => panel.cancelRequested || panel.isClosed || panel.turnSeq !== turn);
        if (panel.turnSeq !== turn) return false; // durch Cancel-Timeout bereits abgeschlossen & neuer Turn läuft
        fromReserve = !!attempt.reserve;
        if (attempt.skipped) {
          turnStopReason = "cancelled";
          showChanges();
          panel.post({ type: "turnEnd", stopReason: "cancelled" });
          return false;
        }
        if (attempt.error !== undefined) throw attempt.error;
        const res = attempt.result;
        turnUsage = res?.usage;
        turnStopReason = res?.stopReason;
        ok = true;
        this.setupAuth.clearEligibilityError(true);
        showChanges();
        panel.post({ type: "turnEnd", stopReason: res?.stopReason ?? "end_turn", usage: res?.usage });
        if (Date.now() - started >= NOTIFY_AFTER_MS && res?.stopReason !== "cancelled") {
          if (!vscode.window.state.focused || !panel.panel.visible) {
            this.notify(panel, tr("Antigravity has finished in \"{0}\".", panel.title), "done");
          } else if (vscode.workspace.getConfiguration("levity").get<boolean>("notificationSound", false)) {
            panel.post({ type: "sound", kind: "done" });
          }
        }
      }
    } catch (e) {
      if (panel.turnSeq !== turn) return false;
      if (!fromReserve && !isClaude) this.setupAuth.noteAuthError(e);
      turnStopReason = "error";
      if (turnExecuted && panel.activity.started) panel.hasHistory = true;
      panel.lastError = true;
      panel.post({ type: "error", message: this.reserveCoord.redact(isClaude ? this.claudeErrorText(e)
        : e instanceof ReserveStuckError
          ? tr("The Gemini reserve is paused or switched off, but subagents of this chat are still running there. Wait until they have finished, then send the message again.")
          : errorText(e)) });
      showChanges();
      panel.post({ type: "turnEnd", stopReason: "error" });
    } finally {
      if (panel.turnSeq === turn) {
        const ct = this.cancelTimers.get(panel);
        if (ct) { clearTimeout(ct); this.cancelTimers.delete(panel); }
        showChanges();
        panel.busy = false;
        if (!isClaude) this.pushFallback(panel); // Sperren nach Kontingentfehlern ändern, ob Levity ausweichen kann
        this.changed.fire();
        const turnModel = modelOptOf(panel.configOptions)?.currentValue;
        const durationMs = Math.max(0, Date.now() - started);
        const nowMs = Date.now();
        const prevMeta = this.lastTurnMeta.get(sessionId);
        const input = newInputTokens(turnUsage);
        const output = turnUsage?.outputTokens ?? 0;
        const cacheRead = turnUsage?.cachedReadTokens ?? 0;
        const thought = turnUsage?.thoughtTokens ?? 0;
        const isCompact = isCompactCommand(text);
        const cacheStats = turnExecuted && (input + cacheRead > 0)
          ? computeTurnCache({ input, cacheRead }, prevMeta, { atMs: nowMs, model: turnModel }, isClaude ? this.claudeCacheTtlMs() : undefined)
          : undefined;
        if (turnExecuted && (ok || input + cacheRead > 0)) {
          if (isCompact && ok && turnStopReason !== "cancelled") this.lastTurnMeta.delete(sessionId);
          else this.lastTurnMeta.set(sessionId, { atMs: nowMs, model: turnModel });
        }
        const recordTurn = (receipt: TurnReceipt | undefined) => {
          if (!turnExecuted) return;
          const total = turnUsage?.totalTokens ?? ((input + output + cacheRead) || receipt?.totalTokens || 0);
          const quotaDeltas = (receipt?.buckets ?? []).map((b) => ({ group: b.group, window: b.window, used: b.used }));
          const agents = (receipt?.agents ?? []).filter((a) => a.id !== "_others").map((a) => ({ role: a.role, main: a.main, model: a.model, tokens: a.tokens }));
          const estimatedUsd = fromReserve ? estimateReserveUsd(turnModel, { input, output, cacheRead, thought }) : undefined;
          this.recordAnalytics({
            v: 1,
            type: "turn",
            at: new Date().toISOString(),
            sessionId,
            workspace: turnWorkspace,
            model: isClaude && turnModel && !turnModel.toLowerCase().includes("claude") ? `claude-${turnModel}` : turnModel,
            source: fromReserve ? "reserve" : "plan",
            ...(isClaude ? { provider: "claude" as const } : {}),
            durationMs,
            stopReason: turnStopReason,
            tokens: { input, output, cacheRead, thought, total },
            estimatedUsd,
            quotaDeltas,
            agents,
          });
        };
        const withCache = (receipt: TurnReceipt | undefined): TurnReceipt | undefined => {
          if (!cacheStats) return receipt;
          const cache = {
            hitRate: cacheStats.hitRate,
            cachedTokens: cacheStats.cachedTokens,
            inputTokens: cacheStats.inputTokens,
            isMiss: cacheStats.isMiss,
            missReason: cacheStats.missReason,
          };
          if (receipt) return { ...receipt, cache };
          if (cacheStats.isMiss || isClaude) {
            return {
              buckets: [],
              agents: [],
              totalTokens: turnUsage?.totalTokens ?? (input + output + cacheRead),
              ms: durationMs,
              ...(isClaude ? { quotaUnknown: true } : {}),
              cache,
            };
          }
          return undefined;
        };
        if (isClaude) {
          void this.claudeMeter.finish(panel, sessionId).catch((e) => { this.output.warn(`claude receipt: ${errorText(e)}`); return undefined; }).then((measured) => {
            // Tokens come from the answer itself; without them only real consumption is worth a receipt
            const withTokens = measured && { ...measured, totalTokens: turnUsage?.totalTokens ?? (input + output + cacheRead), ms: durationMs };
            const receipt = withTokens && (cacheStats || withTokens.buckets.length) ? withCache(withTokens) : withCache(undefined);
            if (receipt && vscode.workspace.getConfiguration("levity").get<boolean>("quotaReceipts", true)) panel.post({ type: "receipt", receipt });
            recordTurn(receipt);
          });
        } else {
          // Beleg: Kontingent vorher/nachher (lädt dabei auch die Anzeige neu)
          void this.meter.finish(panel, sessionId).then((receipt) => {
            const enriched = withCache(receipt);
            if (enriched && vscode.workspace.getConfiguration("levity").get<boolean>("quotaReceipts", true)) panel.post({ type: "receipt", receipt: enriched });
            recordTurn(receipt);
          }, (e) => {
            this.output.warn(`receipt: ${errorText(e)}`);
            const fallbackReceipt = withCache(undefined);
            if (fallbackReceipt && vscode.workspace.getConfiguration("levity").get<boolean>("quotaReceipts", true)) panel.post({ type: "receipt", receipt: fallbackReceipt });
            recordTurn(undefined);
          });
        }
      }
    }
    return ok;
  }

  cancel(panel: ChatPanel): void {
    if (panel.busy) panel.cancelRequested = true;
    if (!panel.sessionId) return;
    if (panel.provider === "claude") {
      const conn = this.claudeService.currentConnection;
      panel.cancelPendingPermissions();
      if (!conn) {
        if (panel.busy) { panel.busy = false; panel.turnSeq++; panel.post({ type: "turnEnd", stopReason: "cancelled" }); this.changed.fire(); }
        return;
      }
      conn.notify("session/cancel", { sessionId: panel.sessionId });
    } else if (this.reserveCoord.cancelIfReserve(panel)) {
      panel.cancelPendingPermissions();
      if (!this.reserveCoord.running) {
        if (panel.busy) { panel.busy = false; panel.turnSeq++; panel.post({ type: "turnEnd", stopReason: "cancelled" }); this.changed.fire(); }
        return;
      }
    } else {
      panel.cancelPendingPermissions();
      if (!this.conn) {
        if (panel.busy) { panel.busy = false; panel.turnSeq++; panel.post({ type: "turnEnd", stopReason: "cancelled" }); this.changed.fire(); }
        return;
      }
      this.conn.notify("session/cancel", { sessionId: panel.sessionId });
    }
    // Sicherheits-Timeout: bleibt session/prompt nach cancel hängen, busy nach 5 s freigeben
    const turn = panel.turnSeq;
    if (!this.cancelTimers.has(panel) && panel.busy) {
      const t = setTimeout(() => {
        this.cancelTimers.delete(panel);
        if (!panel.busy || panel.isClosed || panel.turnSeq !== turn) return;
        this.output.warn(`[acp] session/cancel grace timeout for ${panel.sessionId}`);
        try { panel.endTurn(); } catch { /* ignore */ }
        panel.turnSeq++; // verspätete Antworten des abgebrochenen Turns entkoppeln
        panel.busy = false;
        panel.post({ type: "turnEnd", stopReason: "cancelled" });
        this.changed.fire();
      }, 5_000);
      this.cancelTimers.set(panel, t);
    }
  }

  async setConfig(panel: ChatPanel, configId: string, value: string): Promise<void> {
    if (!panel.sessionId) return;
    try {
      if (panel.provider === "claude") {
        const conn = await this.panelConn(panel);
        const r = await conn.request<any>("session/set_config_option", { sessionId: panel.sessionId, configId, value }, 30_000);
        if (r?.configOptions) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: r.configOptions });
        return;
      }
      const isModel = configId === "model" || configId === modelOptOf(panel.configOptions)?.id;
      if (this.reserveCoord.isInReserve(panel) && isModel && !this.reserveCoord.supportsModel(value)) {
        // Im Chat steht die Modellliste des Abos; die Reserve kann dieses Modell nicht → neuer Wunsch, Wechsel sobald möglich
        this.fallback.userChose(panel, configId, value, panel.configOptions);
        const name = modelOptOf(panel.configOptions)?.options.find((o) => o.value === value)?.name ?? value;
        panel.post({ type: "hint", message: tr("{0} is not available in the Gemini reserve – Levity switches to it as soon as your plan has quota again.", name) });
        this.pushFallback(panel);
        return;
      }
      const conn = await this.panelConn(panel);
      const r = await conn.request<any>("session/set_config_option", { sessionId: panel.sessionId, configId, value }, 30_000);
      if (r?.configOptions) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: this.reserveCoord.forPanel(panel, r.configOptions) });
      // Ein Modell, das nur die Reserve hat, ist kein Wunsch fürs Abo: Der Rückweg würde sonst immer scheitern
      if (!isModel || this.reserveCoord.planHasModel(panel, value)) this.fallback.userChose(panel, configId, value, panel.configOptions);
      this.pushFallback(panel);
    } catch (e) {
      panel.post({ type: "error", message: this.reserveCoord.redact(errorText(e)) });
    }
  }

  // ---------------- Ausweichen bei leerem Kontingent ----------------

  private fallbackMode() { return fallbackSetting(vscode.workspace.getConfiguration("levity").get("quotaFallback")); }

  /** Der Webview melden, ob Levity in diesem Chat selbst ausweichen kann (dann keine Limit-Karte). */
  private pushFallback(panel: ChatPanel): void {
    if (!panel.isClosed) {
      panel.post({
        type: "autoFallback",
        available: this.fallback.canFallback(panel),
        reserve: this.reserveCoord.state(),
        inReserve: this.reserveCoord.isInReserve(panel),
      });
    }
  }

  private pushFallbackAll(): void { for (const p of this.panels) this.pushFallback(p); }

  private sessionCwd(sessionId: string, provider: ProviderId = "agy"): string {
    const remote = provider === "claude"
      ? this.claudeService.sessions.find((s) => s.sessionId === sessionId)
      : this.remoteSessions.find((s) => s.sessionId === sessionId);
    return remote?.cwd ? remote.cwd.replace(/^\/([A-Za-z]:)/, "$1") : (this.workspaceCwd ?? process.cwd());
  }

  // ---------------- Gemini-Reserve (delegiert an ReserveCoordinator) ----------------

  setupGeminiReserve(): Promise<void> { return this.reserveCoord.setup(); }
  removeGeminiReserve(): Promise<void> { return this.reserveCoord.remove(); }
  enterReserveBalance(): Promise<void> { return this.reserveCoord.enterBalance(); }
  setReserveStop(usd: number): Promise<void> { return this.reserveCoord.setStopUsd(usd); }
  openReserveBilling(): void { this.reserveCoord.openBilling(); }

  disposed(panel: ChatPanel): void {
    this.panels.delete(panel);
    const ct = this.cancelTimers.get(panel);
    if (ct) { clearTimeout(ct); this.cancelTimers.delete(panel); }
    this.meter.stop(panel);
    this.claudeMeter.stop(panel);
    this.quotaQueue.cancel(panel, false);
    const inReserve = panel.provider === "claude" ? false : this.reserveCoord.onPanelDisposed(panel);
    if (panel.sessionId) {
      if (panel.busy) {
        if (panel.provider === "claude") this.claudeService.currentConnection?.notify("session/cancel", { sessionId: panel.sessionId });
        else if (!inReserve) this.conn?.notify("session/cancel", { sessionId: panel.sessionId });
      }
      if (panel.provider === "claude") this.closeClaudeSession(panel.sessionId);
      const map = this.agentMaps.get(panel.sessionId);
      if (map) {
        this.agentMaps.delete(panel.sessionId);
        map.dispose();
      }
      this.stopWatcher(panel.sessionId);
    }
    // Auch Sitzungen, die noch beim Laden waren (sessionId ist dann noch leer)
    for (const [id, p] of [...this.bySession]) if (p === panel) this.bySession.delete(id);
    this.changed.fire();
  }

  // ---------------- Kontingent: Warteschlange, Beleg ----------------

  /** Kontingent neu laden und zurückgeben (undefined bei Fehler). */
  private async freshUsage(): Promise<UsageGroup[] | undefined> {
    await this.refreshUsage();
    return this.usageError ? undefined : this.usage;
  }

  queueForQuota(panel: ChatPanel, text: string, mentions?: Mention[], extras?: PromptExtras): void { this.quotaQueue.queue(panel, text, mentions, extras); }
  cancelQuotaWait(panel: ChatPanel): void { this.quotaQueue.cancel(panel); }

  /** Nach einer Antwort: geänderte Zeilen im Editor markieren. */
  agentChanged(changes: RecordedChange[], title: string): void { this.marks.record(changes, title); }

  // ---------------- Analytics & Active Quota Firewall ----------------

  openAnalytics(): void { this.openAnalyticsPage(); }

  private workspaceBasename(): string | undefined {
    const cwd = this.workspaceCwd;
    if (!cwd) return undefined;
    const base = path.basename(cwd);
    return base || undefined;
  }

  private dailyQuotaLimit(): number {
    const raw = vscode.workspace.getConfiguration("levity").get<number>("dailyQuotaLimit", 0);
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.min(100, raw) : 0;
  }

  private todayWeeklyQuotaPct(): number {
    const today = localDateKey();
    const stamp = this.analytics.stamp(); // zählt auch Antworten aus anderen VS-Code-Fenstern
    if (!this.dailyUsageCache || this.dailyUsageCache.date !== today || this.dailyUsageCache.stamp !== stamp) {
      this.dailyUsageCache = {
        date: today,
        stamp,
        usedPct: dailyWeeklyQuotaUsedPct(this.analytics.readAll()),
      };
    }
    return this.dailyUsageCache.usedPct;
  }

  dailyGuardState(): { usedPct: number; limitPct: number } {
    return { usedPct: this.todayWeeklyQuotaPct(), limitPct: this.dailyQuotaLimit() };
  }

  private claudeCacheTtlMs(): number {
    return this.claudeKeySet ? CLAUDE_KEY_CACHE_TTL_MS : CLAUDE_PLAN_CACHE_TTL_MS;
  }

  ecoSettings(): { compactHintTokens: number; claudeCacheTtlMs: number; ecoContext: boolean } {
    const cfg = vscode.workspace.getConfiguration("levity");
    const rawTokens = cfg.get<number>("compactHintTokens", DEFAULT_COMPACT_HINT_TOKENS);
    const compactHintTokens = typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens >= 0 ? Math.round(rawTokens) : DEFAULT_COMPACT_HINT_TOKENS;
    const ecoContext = cfg.get<boolean>("ecoContext", true) !== false;
    return { compactHintTokens, claudeCacheTtlMs: this.claudeCacheTtlMs(), ecoContext };
  }

  private pushEcoSettingsAll(): void {
    const eco = this.ecoSettings();
    for (const p of this.panels) {
      if (!p.isClosed) p.post({ type: "ecoSettings", ...eco });
    }
  }

  private storedDefaultConfigs(): Partial<Record<ProviderId, Record<string, string>>> {
    return this.context.globalState.get<Partial<Record<ProviderId, Record<string, string>>>>(DEFAULT_CONFIGS_KEY, {});
  }

  defaultConfigs(provider: ProviderId): Record<string, string> {
    const out: Record<string, string> = {};
    if (provider === "agy") {
      const cfg = vscode.workspace.getConfiguration("levity");
      const model = cfg.get<string>("defaultModel");
      const mode = cfg.get<string>("defaultMode");
      const thinking = cfg.get<string>("defaultThinking");
      if (model) out.model = model;
      if (mode) out.mode = mode;
      if (thinking) out.thought_level = thinking;
    }
    const extra = this.storedDefaultConfigs()[provider];
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (typeof v === "string" && v) out[k] = v;
      }
    }
    return out;
  }

  private pushDefaultConfigsAll(): void {
    for (const p of this.panels) {
      if (!p.isClosed) p.post({ type: "defaultConfigs", defaults: this.defaultConfigs(p.provider) });
    }
  }

  async setDefaultConfig(panel: ChatPanel, configId: string, value: string, category?: string): Promise<void> {
    const key = defaultConfigKey({ id: configId, category });
    const clean = value.trim();
    const allStored = { ...this.storedDefaultConfigs() };
    const provStored = { ...(allStored[panel.provider] ?? {}) };
    const clearStored = () => { delete provStored[key]; delete provStored[configId]; };

    if (panel.provider === "agy") {
      const cfg = vscode.workspace.getConfiguration("levity");
      const updateSetting = async (settingKey: string, next: string | undefined) => {
        try {
          await cfg.update(settingKey, next, vscode.ConfigurationTarget.Global);
          clearStored();
        } catch (e) {
          this.output.warn(`[defaults] could not update levity.${settingKey}=${String(next)}: ${errorText(e)}`);
          if (clean) provStored[key] = clean;
          else clearStored();
        }
      };
      if (key === "model") {
        await updateSetting("defaultModel", clean || undefined);
      } else if (key === "mode") {
        if (!clean || DEFAULT_MODE_ENUM.has(clean)) {
          await updateSetting("defaultMode", clean || undefined);
        } else {
          provStored[key] = clean;
        }
      } else if (key === "thought_level") {
        if (!clean || DEFAULT_THINKING_ENUM.has(clean)) {
          await updateSetting("defaultThinking", clean || undefined);
        } else {
          provStored[key] = clean;
        }
      } else {
        if (clean) provStored[key] = clean;
        else clearStored();
      }
    } else {
      if (clean) provStored[key] = clean;
      else clearStored();
    }

    if (Object.keys(provStored).length) allStored[panel.provider] = provStored;
    else delete allStored[panel.provider];
    await this.context.globalState.update(DEFAULT_CONFIGS_KEY, allStored);
    this.pushDefaultConfigsAll();
  }

  private pushDailyGuardAll(): void {
    const guard = this.dailyGuardState();
    for (const p of this.panels) {
      if (!p.isClosed) p.post({ type: "dailyGuard", ...guard });
    }
  }

  notifyAnalyticsCleared(): void {
    this.dailyUsageCache = undefined;
    this.analyticsChanged.fire();
    this.pushDailyGuardAll();
  }

  private recordAnalytics(event: AnalyticsEvent): void {
    if (this.analytics.append(event) === false) return;
    if (event.type === "turn") this.pushDailyGuardAll();
    this.analyticsChanged.fire();
  }

  recordHandoffCopied(tokens: number): void {
    const safeTokens = typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
    this.recordAnalytics({
      v: 1,
      type: "saving",
      at: new Date().toISOString(),
      kind: "gemini_handoff",
      workspace: this.workspaceBasename(),
      tokensEstimated: safeTokens,
    });
  }

  recordHandoffAnswered(): void {
    this.recordAnalytics({
      v: 1,
      type: "saving",
      at: new Date().toISOString(),
      kind: "gemini_handoff_answered",
      workspace: this.workspaceBasename(),
    });
  }

  firewallStatus(): FirewallStatus {
    const cfg = vscode.workspace.getConfiguration("levity");
    const rawBudget = cfg.get<number>("answerBudget", 0);
    const answerBudget = typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget > 0 ? Math.min(100, rawBudget) : 0;
    return {
      watchdogEnabled: cfg.get<boolean>("watchdog", true) !== false,
      watchdogAction: normalizeWatchdogAction(cfg.get("watchdogAction")),
      watchdogSensitivity: normalizeWatchdogSensitivity(cfg.get("watchdogSensitivity")),
      answerBudget,
      answerBudgetAction: normalizeBudgetAction(cfg.get("answerBudgetAction")),
      dailyQuotaLimit: this.dailyQuotaLimit(),
      dailyQuotaUsedPct: this.todayWeeklyQuotaPct(),
    };
  }

  // ---------------- Replay, Agent Studio, „Mit agy beheben“ ----------------

  async openReplay(panel: ChatPanel): Promise<void> {
    if (!panel.sessionId || panel.provider === "claude") return;
    await this.replaySession(panel.sessionId, panel.title);
  }

  private buildReplayData(
    sessionId: string,
    title?: string,
    events?: readonly AnalyticsEvent[],
    workspace = this.workspaceCwd,
  ): ReplayData | undefined {
    if (!isValidSessionId(sessionId) || !this.brain.exists(sessionId)) return undefined;
    const resolvedTitle =
      this.customTitle(sessionId)
      ?? (title?.trim() || undefined)
      ?? this.bySession.get(sessionId)?.title
      ?? this.remoteSessions.find((s) => s.sessionId === sessionId)?.title
      ?? sessionId.slice(0, 8);
    const analyticsEvents = events ?? this.analytics.readAll();
    const analytics = sessionAnalyticsMeta(analyticsEvents, sessionId);
    return buildReplay(this.brain.root, sessionId, {
      title: resolvedTitle,
      workspace,
      locale: uiLanguage(),
      version: this.version,
      analytics,
    });
  }

  private listReplaySessions(): ReplaySessionChoice[] {
    const customTitles = this.context.globalState.get<Record<string, string>>(TITLES_KEY, {});
    const known = [
      ...[...this.bySession.entries()]
        .filter(([, panel]) => panel.provider !== "claude")
        .map(([sessionId, panel]) => ({
          sessionId,
          title: panel.title,
        })),
      ...this.remoteSessions.map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        updatedAt: s.updatedAt,
      })),
    ];
    return collectReplaySessions(this.brain.root, known, {
      deletedIds: this.deletedSessions,
      customTitles,
      limit: 50,
    });
  }

  async replaySession(sessionId: string, title: string, initialMode: "replay" | "compare" = "replay"): Promise<void> {
    if (!isValidSessionId(sessionId) || !this.brain.exists(sessionId)) {
      void vscode.window.showInformationMessage(tr("Antigravity has no recorded activity for this session yet."));
      return;
    }
    try {
      const workspace = this.workspaceCwd;
      const events = this.analytics.readAll();
      const data = this.buildReplayData(sessionId, title, events, workspace);
      if (!data) {
        void vscode.window.showInformationMessage(tr("Antigravity has no recorded activity for this session yet."));
        return;
      }
      const sessions = this.listReplaySessions();
      let compare: ReplayData | undefined;
      if (initialMode === "compare") {
        const other = sessions.find((s) => s.sessionId !== sessionId);
        if (other) {
          try {
            compare = this.buildReplayData(other.sessionId, other.title, events, workspace);
          } catch (err) {
            this.output.warn(`[replay] preload compare ${other.sessionId}: ${errorText(err)}`);
          }
        }
      }
      ReplayPanel.show(this.context.extensionUri, data, { type: "theme", ...this.accent() }, {
        sessions,
        compare,
        initialMode,
        loadSession: (otherId) => this.buildReplayData(otherId, undefined, undefined, workspace),
        openFile: async (relPath) => {
          const resolved = resolveWorkspaceFile(workspace ?? this.workspaceCwd, relPath)
            ?? (this.workspaceCwd && this.workspaceCwd !== workspace ? resolveWorkspaceFile(this.workspaceCwd, relPath) : undefined);
          if (!resolved) {
            void vscode.window.showWarningMessage(tr("Could not open {0}", relPath));
            return;
          }
          try {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
            await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
          } catch {
            void vscode.window.showWarningMessage(tr("Could not open {0}", relPath));
          }
        },
        forkWithPrompt: (prompt, replayTitle) => this.forkFromReplay(prompt, replayTitle),
        onExported: () => {
          this.maybeOfferSupport(undefined, "replay");
        },
      });
    } catch (e) {
      void vscode.window.showErrorMessage(tr("Could not read the session: {0}", errorText(e)));
    }
  }

  async compareSession(sessionId: string, title: string): Promise<void> {
    await this.replaySession(sessionId, title, "compare");
  }

  async forkFromReplay(prompt: string, title: string): Promise<void> {
    if (!prompt.trim()) return;
    if (title.trim()) this.output.debug(`[replay] forkFromReplay from "${title}"`);
    const panel = await this.newSession("agy");
    if (!panel.isClosed) panel.insertText(prompt);
  }

  private studioDirty: () => void = () => {};

  teams(): TeamPreset[] {
    return loadStudioTeams(this.context, this.workspaceCwd);
  }

  studioSummary(): StudioSummary {
    if (!this.studioCache) {
      this.studioCache = {
        agents: listStudioAgents(this.workspaceCwd).map((a) => ({ name: a.name, scope: a.scope, model: a.model, description: a.description, path: a.path ?? "" })),
        teams: effectiveTeams(this.teams()).map((t) => ({ id: t.id, name: t.name, members: t.members.map((m) => m.agent), crew: t.members })),
      };
    }
    return this.studioCache;
  }

  /** Team aus der Seitenleiste starten: Auftrag abfragen, dann neuer Chat. */
  async runTeamById(teamId: string, given?: string): Promise<void> {
    const team = effectiveTeams(this.teams()).find((t) => t.id === teamId);
    if (!team) return;
    if (given?.trim()) { await this.runTeam(team, given); return; }
    const task = await vscode.window.showInputBox({
      title: tr("Run team \"{0}\"", team.name),
      prompt: tr("What should the team work on? Members: {0}", team.members.map((m) => m.agent).join(", ")),
      placeHolder: tr("e.g. Review the changes in src/payments and suggest fixes"),
      ignoreFocusOut: true,
    });
    if (task?.trim()) await this.runTeam(team, task);
  }

  openStudio(focus?: StudioFocus): void {
    StudioPanel.show(this.context.extensionUri, {
      workspace: () => this.workspaceCwd,
      context: this.context,
      onChange: () => this.studioDirty(),
      theme: () => ({ type: "theme", ...this.accent() }),
      tryAgent: async (name) => {
        const panel = await this.newSession("agy");
        panel.reveal();
        panel.post({ type: "insertText", text: tr("Use the \"{0}\" subagent to ", name) });
      },
      runTeam: (team, task) => this.runTeam(team, task),
      lives: () => this.teamLives(),
      openChat: (sessionId, title) => this.openSession(sessionId, title),
      openAgentMap: (sessionId) => { const p = this.bySession.get(sessionId); if (p) { p.reveal(); this.openAgentMap(p); } },
      dismissLive: (teamId) => { this.teamRuns.delete(teamId); this.pushTeamLive(); },
    }, focus);
  }

  private async runTeam(team: TeamPreset, task: string): Promise<void> {
    const panel = await this.newSession("agy");
    if (panel.isClosed || !panel.sessionId) return;
    panel.reveal();
    panel.post({ type: "sendPrompt", text: teamPrompt(team, task) });
    this.teamRuns.set(team.id, { team: { ...team, members: withIds(team.members) }, sessionId: panel.sessionId, startedAt: new Date().toISOString() });
    this.pushTeamLive();
  }

  /** Live-Stand aller gestarteten Teams: Unteragenten des Chats den Mitgliedern zuordnen. */
  private teamLives(): TeamLiveInfo[] {
    return [...this.teamRuns.entries()].map(([teamId, run]) => {
      const panel = this.bySession.get(run.sessionId);
      const nodes = this.watchers.get(run.sessionId)?.current ?? [];
      return {
        teamId, sessionId: run.sessionId, title: panel?.title ?? run.team.name, startedAt: run.startedAt,
        leadBusy: !!panel?.busy, closed: !panel, members: matchTeamRun(run.team.members, nodes, run.sessionId),
      };
    });
  }

  private pushTeamLive(): void {
    if (!this.teamRuns.size && !this.lastLive) return;
    const lives = this.teamLives();
    const key = JSON.stringify(lives);
    if (key === this.lastLive) return;
    this.lastLive = key;
    StudioPanel.live(lives);
  }

  async fixWithAgy(uri: vscode.Uri, line: number, message: string, source?: string): Promise<void> {
    const panel = await this.activePanel();
    panel.reveal();
    const { text, ref } = fixPrompt(vscode.workspace.asRelativePath(uri, false), line, message, source);
    panel.post({ type: "sendPrompt", text, mentions: [{ rel: ref, path: uri.fsPath }] });
  }

  async searchSessions(query: string, signal?: AbortSignal): Promise<SearchHit[]> {
    return searchSessionsAsync(this.brain.root, this.remoteSessions.map((s) => s.sessionId), query, { signal });
  }

  // ---------------- Remote Control (delegiert an RemoteControlService) ----------------

  refreshRemote(): Promise<void> { return this.remoteService.refresh(); }
  remoteControl(action: "start" | "stop"): Promise<void> { return this.remoteService.control(action); }

  // ---------------- Sidebar-Daten ----------------

  async refreshAll(): Promise<void> {
    this.setupAuth.clearEligibilityError(); // „Erneut prüfen“: die nächste Anfrage zeigt es sonst wieder
    this.loading = true;
    this.changed.fire();
    await this.resolveAgy(true);
    await Promise.all([this.refreshSessions(), this.refreshUsage(), this.refreshTools(), this.refreshClaude()]);
    void this.refreshRemote();
    this.loading = false;
    this.changed.fire();
  }

  async refreshSessions(): Promise<void> {
    if (!(await this.resolveAgy())) return;
    try {
      const conn = await this.connection();
      const res = await conn.request<any>("session/list", {}, 30_000);
      // Der laufende agy-Prozess listet gelöschte Sitzungen weiter, bis er neu startet
      this.remoteSessions = ((res?.sessions ?? []) as RemoteSession[]).filter((s) => !this.deletedSessions.has(s.sessionId));
      this.sessionsError = undefined;
    } catch (e) {
      this.sessionsError = errorText(e);
    }
    this.changed.fire();
  }

  async refreshUsage(): Promise<void> {
    if (this.usageInFlight) return this.usageInFlight;
    const run = (async () => {
      const agy = await this.resolveAgy();
      if (!agy) return;
      try {
        this.usage = await fetchUsage(agy.path);
        this.usageError = undefined;
        this.setupAuth.clearAuthErrors();
      } catch (e) {
        this.usageError = errorText(e);
        this.setupAuth.noteAuthError(e);
      }
      // außerhalb von try: ein Fehler beim Senden ist kein Verbrauchs- oder Anmeldefehler
      if (!this.usageError) {
        for (const p of this.panels) {
          if (p.provider !== "claude") p.post({ type: "quota", groups: this.usage! });
        }
        this.pushFallbackAll();
        void this.setupAuth.fetchTierQuietly();
      }
      this.changed.fire();
    })();
    this.usageInFlight = run;
    try {
      await run;
    } finally {
      if (this.usageInFlight === run) this.usageInFlight = undefined;
    }
  }

  // ---------------- Einstiegs-Assistent (delegiert an SetupAuthService) ----------------

  syncContext(): void { this.setupAuth.syncContext(); }
  runInstall(): Promise<void> { return this.setupAuth.runInstall(); }
  runUpdate(): Promise<void> { return this.setupAuth.runUpdate(); }
  cancelSetupJob(): void { this.setupAuth.cancelSetupJob(); }
  installInTerminal(): Promise<void> { return this.setupAuth.installInTerminal(); }
  checkSetup(stop: boolean): Promise<void> { return this.setupAuth.checkSetup(stop); }
  login(methodId?: string): Promise<void> { return this.setupAuth.login(methodId); }
  cancelLogin(): void { this.setupAuth.cancelLogin(); }
  logout(switchAccount = false): Promise<void> { return this.setupAuth.logout(switchAccount); }
  loginInTerminal(): Promise<void> { return this.setupAuth.loginInTerminal(); }

  sidebarState(): SidebarState {
    const openIds = new Set([...this.bySession.keys()]);
    const pinned = this.pinnedSet();
    const items = new Map<string, SessionListItem>();
    for (const s of this.remoteSessions) {
      const p = this.bySession.get(s.sessionId);
      items.set(s.sessionId, {
        sessionId: s.sessionId,
        title: this.customTitle(s.sessionId) ?? p?.title ?? s.title ?? s.sessionId.slice(0, 8),
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        provider: "agy",
        open: openIds.has(s.sessionId),
        busy: !!p?.busy,
        agents: this.watchers.get(s.sessionId)?.runningSubagents || undefined,
        pinned: pinned.has(s.sessionId) || undefined,
        waitingApproval: p?.waitingApproval || undefined,
        lastError: p?.lastError || undefined,
      });
    }
    for (const s of this.claudeService.sessions) {
      if (this.deletedSessions.has(s.sessionId)) continue;
      const p = this.bySession.get(s.sessionId);
      items.set(s.sessionId, {
        sessionId: s.sessionId,
        title: this.customTitle(s.sessionId) ?? p?.title ?? s.title ?? s.sessionId.slice(0, 8),
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        provider: "claude",
        open: openIds.has(s.sessionId),
        busy: !!p?.busy,
        agents: this.watchers.get(s.sessionId)?.runningSubagents || undefined,
        pinned: pinned.has(s.sessionId) || undefined,
        waitingApproval: p?.waitingApproval || undefined,
        lastError: p?.lastError || undefined,
      });
    }
    // Offene Sitzungen, die agy/Claude noch nicht listet (ganz neu)
    for (const [id, p] of this.bySession) {
      if (!items.has(id)) {
        items.set(id, {
          sessionId: id,
          title: p.title,
          cwd: this.workspaceCwd,
          updatedAt: new Date().toISOString(),
          provider: p.provider,
          open: true,
          busy: p.busy,
          agents: this.watchers.get(id)?.runningSubagents || undefined,
          pinned: pinned.has(id) || undefined,
          waitingApproval: p.waitingApproval || undefined,
          lastError: p.lastError || undefined,
        });
      }
    }
    const sessions = [...items.values()].sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    return {
      agy: this.setupAuth.agyStatus(),
      setup: this.setupAuth.setupInfo(),
      account: this.setupAuth.accountInfo(this.reserveCoord.info()),
      remote: this.remoteService.info,
      eligibility: this.setupAuth.eligibility,
      tier: this.setupAuth.currentTier, usage: this.usage, hiddenQuotaGroups: this.hiddenQuotaGroups(), usageError: this.usageError,
      sessions, sessionsError: this.sessionsError,
      workspaceCwd: this.workspaceCwd ? pathKey(this.workspaceCwd) : undefined,
      loading: this.loading, locale: uiLanguage(),
      tools: this.toolsService.tools,
      studio: this.studioSummary(),
      fallback: { mode: this.fallbackMode(), preferred: vscode.workspace.getConfiguration("levity").get<string>("fallbackModel") || undefined },
      defaultProvider: this.defaultProvider(),
      claude: { ...this.claudeService.status(), apiKeySet: this.claudeKeySet || undefined },
    };
  }

  /** Seitenleiste: Ausweich-Einstellungen ändern. Geschrieben wird dort, wo der Wert schon gilt (Arbeitsbereich vor Benutzer). */
  async setFallback(mode?: FallbackSetting, preferred?: string): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("levity");
    const write = async (key: string, value: unknown) => {
      const i = cfg.inspect(key);
      const target = i?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder
        : i?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await cfg.update(key, value, target);
    };
    if (mode !== undefined) await write("quotaFallback", fallbackSetting(mode));
    if (preferred !== undefined) await write("fallbackModel", preferred.trim() || undefined);
  }

  /** Für die Statusleiste: aktuelle Kontingentdaten. */
  get usageGroups(): UsageGroup[] | undefined { return this.usage; }

  /** Namensteile der Kontingent-Gruppen, die Seitenleiste und Statusleiste ausblenden. */
  hiddenQuotaGroups(): string[] {
    const v = vscode.workspace.getConfiguration("levity").get<unknown>("sidebar.hiddenQuotaGroups");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  }
}

/**
 * Text + je erwähnter Datei ein ACP-`resource_link`, damit agy die Datei gezielt einbezieht.
 * Dazu, falls in der Kontext-Leiste angeschaltet: aktive Datei, Auswahl, Probleme, Bilder.
 */
export function promptBlocks(text: string, mentions?: Mention[], extras?: PromptExtras, ctx?: EditorContext | null): any[] {
  const blocks: any[] = [{ type: "text", text: text || "(see attached images)" }];
  const seen = new Set<string>();
  for (const m of mentions ?? []) {
    if (seen.has(m.path) || !text.includes(`@${m.rel}`)) continue; // nur, was noch im Text steht
    seen.add(m.path);
    blocks.push({ type: "resource_link", uri: vscode.Uri.file(m.path).toString(), name: m.rel });
  }
  if (ctx && extras) {
    if (extras.file && !seen.has(ctx.path)) {
      blocks.push({ type: "resource_link", uri: vscode.Uri.file(ctx.path).toString(), name: ctx.rel });
    }
    for (const t of contextTextBlocks(ctx, extras)) blocks.push({ type: "text", text: t });
  }
  const edited = Array.isArray(extras?.geminiEdits) ? extras.geminiEdits.filter((p) => typeof p === "string") : [];
  if (edited.length) blocks.push({ type: "text", text: geminiEditsNote(edited) });
  for (const img of extras?.images ?? []) blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
  return blocks;
}

function modelLabel(model: SubagentModel): string {
  switch (model) {
    case "inherit": return tr("the main agent's model");
    case "flash_lite": return "Flash-Lite";
    case "flash": return "Flash";
    case "pro": return "Pro";
  }
}

function fallbackHintText(h: FallbackHint): string {
  if (h.kind === "reserve") return tr("Your plan's quota is used up – continuing in the Gemini reserve with {0} (your own API key).", h.to);
  if (h.kind === "back" && h.fromReserve) return tr("Your plan has quota again – back from the Gemini reserve to {0}.", h.to);
  if (h.kind === "back") return tr("Quota is available again – back to {0}.", h.to);
  return h.group ? tr("{0} has no quota left – continuing with {1}.", h.group, h.to) : tr("No quota left – continuing with {0}.", h.to);
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Kurztext einer Wächter-Warnung für Benachrichtigungen. */
function watchText(a: WatchAlert, title: string): string {
  if (a.autoStopped) {
    switch (a.kind) {
      case "loop": return tr("Quota Firewall stopped \"{0}\" because subagent \"{1}\" kept repeating {2}.", title, a.role, a.detail);
      case "stalled": return tr("Quota Firewall stopped \"{0}\" because subagent \"{1}\" stalled.", title, a.role);
      case "burn": return tr("Quota Firewall stopped \"{0}\" because subagent \"{1}\" was burning tokens too fast.", title, a.role);
    }
  }
  switch (a.kind) {
    case "loop": return tr("Subagent \"{0}\" in \"{1}\" keeps repeating the same step ({2}).", a.role, title, a.detail);
    case "stalled": return tr("Subagent \"{0}\" in \"{1}\" has made no progress for over 10 minutes.", a.role, title);
    case "burn": return tr("Subagent \"{0}\" in \"{1}\" is using tokens very fast.", a.role, title);
  }
}
