// Verwaltet die agy-Verbindung, die offenen Chat-Tabs und die Sitzungsliste.
import * as vscode from "vscode";
import { AcpConnection, AcpError } from "../agy/acpConnection";
import { locateAgy, versionAtLeast, type AgyLocation } from "../agy/locator";
import { fetchUsage } from "../agy/usage";
import { ChatPanel, type ChatPanelHost } from "../views/chatPanel";
import { DiffContentProvider } from "../editor/diff";
import type { CatalogTab, SkillInfo } from "../shared/protocol";
import type { AccountInfo, AuthMethodInfo, SetupJobState } from "../shared/protocol";
import type { AgentNode, AgyStatus, ConfigOption, EditorContext, Mention, PromptExtras, SavedPrompt, SessionListItem, SidebarState, SubagentModel, ToolsState, UsageGroup } from "../shared/protocol";
import { accentColors } from "../shared/theme";
import { packAgentPayload } from "../shared/agentPayload";
import { EditorContextTracker } from "../editor/context";
import { contextTextBlocks } from "../shared/contextText";
import { buildRestartPrompt, canRestart, findReplacement, type PendingRestart } from "../shared/restart";
import { installCommand, isAuthError, setupStep } from "../agy/setup";
import { SetupJob, type SetupJobKind } from "../agy/installer";
import { execFile } from "node:child_process";
import { BrainReader } from "../agents/brain";
import { AgentDefinitions } from "../agents/definitions";
import { AgentWatcher } from "../agents/watcher";
import { AgentMapPanel } from "../views/agentMapPanel";
import { ToolsCatalogService } from "./toolsService";
import { RemoteControlService } from "./remoteService";
import { PromptLibraryService } from "./promptsService";
import { demoReplayData } from "../agents/demoReplay";
import { WhatsNewPanel } from "../views/whatsNewPanel";

const TITLES_KEY = "levity.customTitles";
const AUTH_METHOD_KEY = "levity.authMethod";
const TIER_KEY = "levity.tier";
const SUPPORT_DISMISSED_KEY = "levity.supportDismissed";
const SUBAGENT_RUNS_KEY = "levity.subagentRunsCount";
const SPLASH_SHOWN_KEY = "levity.splashShown";
const PINNED_KEY = "levity.pinnedSessions";
const NOTIFY_AFTER_MS = 15_000;
import { pathKey } from "../util/paths";
import { ProjectPanel } from "../views/projectPanel";
import { checkModelQuota } from "../shared/quota";
import { provisionalTitle } from "../shared/title";
import { issueUrl } from "../util/issue";
import * as os from "node:os";
import * as path from "node:path";
import { TurnMeter } from "../features/turnMeter";
import { QuotaQueue } from "../features/quotaQueue";
import { QuotaFallback, type FallbackHint } from "../features/quotaFallback";
import { CONTINUE_PROMPT, fallbackSetting } from "../shared/fallback";
import { GeminiReserve, ReserveAbort } from "../features/geminiReserve";
import { addTokens, isKeyRejected, mergeReserveConfig, ReserveJournal, tokensThisMonth, type MonthlyTokens } from "../shared/reserve";
import { checkGeminiKey } from "../agy/keyCheck";
import type { ReserveInfo, ReserveState } from "../shared/protocol";

const RESERVE_KEY_SECRET = "levity.geminiReserveKey";
const RESERVE_TOKENS_KEY = "levity.geminiReserveTokens";
const RESERVE_HANDOVER_KEY = "levity.geminiReserveHandovers";
const AI_STUDIO_URL = "https://aistudio.google.com/apikey";
const modelOptOf = (opts: ConfigOption[]) => opts.find((o) => o.id === "model" || o.category === "model");
const optOf = (opts: ConfigOption[], id: string) => opts.find((o) => o.id === id || o.category === id);
import { Watchdog } from "../agents/watchdog";
import { AgentMarks, fixPrompt } from "../editor/agentMarks";
import type { RecordedChange } from "../editor/changes";
import { buildReplay } from "../agents/replay";
import { ReplayPanel } from "../views/replayPanel";
import { defaultTeams, StudioPanel, TEAMS_KEY } from "../views/studioPanel";
import { listStudioAgents, teamPrompt } from "../agents/studio";
import { searchSessionsAsync, type SearchHit } from "./search";
import { eligibilityIssue } from "../shared/eligibility";
import type { RemoteControlInfo, StudioFocus, StudioSummary, TeamLiveInfo, TeamPreset, WatchAlert } from "../shared/protocol";
import { matchTeamRun, withIds } from "../shared/team";
import { tr, uiLanguage } from "../l10n";

const MIN_AGY = "1.5.0";
const USAGE_INTERVAL_MS = 5 * 60 * 1000;
const SETUP_POLL_MS = 5000;
const SETUP_POLL_MAX_MS = 10 * 60 * 1000;

interface RemoteSession { sessionId: string; title?: string; cwd?: string; updatedAt?: string }

export class SessionManager implements ChatPanelHost, vscode.Disposable {
  readonly diff = new DiffContentProvider();
  private agy?: AgyLocation;
  private agyError?: string;
  private outdatedAgy?: AgyLocation; // gefunden, aber zu alt
  private needsLogin = false;
  private loginError?: string;
  private eligibilityError?: string; // „Eligibility check failed“ von agy
  private setupWaiting?: "install" | "update" | "login";
  private setupTimer?: NodeJS.Timeout;
  private setupTerminal?: vscode.Terminal;
  private setupJob?: SetupJob;
  private jobState?: SetupJobState;
  private signingIn?: string;
  private loginCancelled = false;
  private authUrl?: string;
  private conn?: AcpConnection;
  private panels = new Set<ChatPanel>();
  private bySession = new Map<string, ChatPanel>();
  private remoteSessions: RemoteSession[] = [];
  private sessionsError?: string;
  private usage?: UsageGroup[];
  private usageError?: string;
  private tier?: string;
  private loading = false;
  /** Wurde schon einmal nach agy gesucht? Vorher zeigt die Seitenleiste „Lädt…“ statt der Installation. */
  private agyChecked = false;
  private usageTimer?: NodeJS.Timeout;
  private readonly brain = new BrainReader();
  private readonly agentDefs = new AgentDefinitions(() => this.workspaceFolders);
  private watchers = new Map<string, AgentWatcher>();
  private agentMaps = new Map<string, AgentMapPanel>();
  private restarts = new Map<string, PendingRestart[]>(); // je Sitzung: angefragte Neustarts
  private replaced = new Map<string, Map<string, { id: string; model: string }>>(); // je Sitzung: alt → neu
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly agentsChanged = new vscode.EventEmitter<void>();
  /** Gestartete Teams (je Vorlage der letzte Lauf) für die Live-Ansicht im Studio. */
  private teamRuns = new Map<string, { team: TeamPreset; sessionId: string; startedAt: string }>();
  private lastLive = "";
  readonly onDidChange = this.changed.event;
  readonly onDidChangeAgents = this.agentsChanged.event;
  private resolveInFlight?: Promise<AgyLocation | undefined>;
  private usageInFlight?: Promise<void>;
  private cancelTimers = new Map<ChatPanel, NodeJS.Timeout>();
  /** Eigene Agenten und Team-Vorlagen (für Seitenleiste und Projektansicht); bei Dateiänderungen neu gelesen. */
  private studioCache?: StudioSummary;
  private readonly studioChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeStudio = this.studioChanged.event;
  private readonly editorCtx = new EditorContextTracker();
  private timers = new Set<NodeJS.Timeout>();
  private readonly meter: TurnMeter;
  private readonly quotaQueue: QuotaQueue;
  private readonly fallback: QuotaFallback;
  /** Gemini-Reserve: zweiter agy-Prozess mit eigenem HOME und dem API-Schlüssel des Nutzers (Stufe 2). */
  private readonly reserve: GeminiReserve;
  private reserveKeySet = false;
  /** Chats, die gerade in der Reserve laufen (mit der Modellliste des Abos und einem Protokoll für die Übergabe). */
  private reservePanels = new Map<ChatPanel, { aboConfig: ConfigOption[]; journal: ReserveJournal }>();
  /** Übergabe-Notiz, die der nächsten Nachricht im Abo vorangestellt wird. */
  private pendingHandover = new Map<ChatPanel, string>();
  /** Sitzungen, die der laufende Abo-Prozess geöffnet hat (deren Dateien hält er offen). */
  private mainOpened = new Set<string>();
  /** Sitzungen, deren Wiedergabe beim Umzug nicht noch einmal im Chat erscheinen soll. */
  private muted = new Set<string>();
  private watchdogs = new Map<string, Watchdog>();
  readonly marks: AgentMarks;
  private readonly promptsService: PromptLibraryService;
  private readonly toolsService: ToolsCatalogService;
  private readonly remoteService: RemoteControlService;
  private countedSubagentSessions = new Set<string>();
  private supportPromptShownThisRun = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.LogOutputChannel,
  ) {
    this.usageTimer = setInterval(() => {
      if (this.agy && !this.needsLogin) void this.refreshUsage();
    }, USAGE_INTERVAL_MS);
    this.changed.event(() => this.pushTeamLive());
    this.agentsChanged.event(() => this.pushTeamLive());
    this.meter = new TurnMeter({
      freshUsage: () => this.freshUsage(),
      nodes: (id) => this.watchers.get(id)?.current ?? [],
      budget: () => vscode.workspace.getConfiguration("levity").get<number>("answerBudget", 0) ?? 0,
      onBudget: (key, used, budget) => {
        const panel = key as ChatPanel;
        panel.post({ type: "budgetHit", used, budget });
        this.notify(panel, tr("The answer in \"{0}\" has used {1} % of a weekly quota (budget {2} %).", panel.title, used.toFixed(1), budget));
      },
    });
    this.quotaQueue = new QuotaQueue(() => this.usage, () => this.freshUsage(), (target) => {
      const panel = target as ChatPanel;
      this.notify(panel, tr("Quota is back – Levity sent your message in \"{0}\".", panel.title));
    });
    this.fallback = new QuotaFallback({
      usage: () => this.usage,
      freshUsage: () => this.freshUsage(),
      settings: () => {
        const cfg = vscode.workspace.getConfiguration("levity");
        return { mode: fallbackSetting(cfg.get("quotaFallback")), preferred: cfg.get<string>("fallbackModel") || undefined };
      },
      reserve: {
        ready: () => this.reserveReady(),
        active: (t) => this.reservePanels.has(t as ChatPanel),
        canLeave: (t) => { const id = (t as ChatPanel).sessionId; return !id || !this.reserve.runningSubagents(id); },
        enter: (t) => this.enterReserve(t as ChatPanel),
        leave: (t) => this.leaveReserve(t as ChatPanel),
        failed: (_t, msg) => this.reserveFailed(msg),
      },
      setOption: async (target, configId, value) => {
        const panel = target as ChatPanel;
        if (!panel.sessionId) return undefined;
        const conn = await this.sessionConn(panel);
        const r = await conn.request<any>("session/set_config_option", { sessionId: panel.sessionId, configId, value }, 30_000);
        if (r?.configOptions) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: this.forPanel(panel, r.configOptions) });
        return r?.configOptions;
      },
      hint: (target, h) => (target as ChatPanel).post({ type: "hint", message: fallbackHintText(h) }),
      log: (line) => this.output.info(line),
    });
    this.reserve = new GeminiReserve({
      agy: () => (this.agy ? { path: this.agy.path } : undefined),
      realHome: os.homedir(),
      reserveHome: path.join(context.globalStorageUri.fsPath, "gemini-reserve-home"),
      cwd: () => this.workspaceCwd,
      key: () => Promise.resolve(context.secrets.get(RESERVE_KEY_SECRET)),
      clientVersion: String(context.extension.packageJSON.version ?? "0.0.0"),
      onClientRequest: (method, params) => this.onClientRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      onExit: () => this.onReserveExit(),
      log: (line) => this.output.debug(line),
    });
    void Promise.resolve(context.secrets.get(RESERVE_KEY_SECRET)).then((k) => {
      this.reserveKeySet = !!k;
      this.changed.fire();
      this.pushFallbackAll();
    }, () => undefined);
    context.subscriptions.push(context.secrets.onDidChange((e) => {
      if (e.key !== RESERVE_KEY_SECRET) return;
      void Promise.resolve(context.secrets.get(RESERVE_KEY_SECRET)).then((k) => { this.reserveKeySet = !!k; this.changed.fire(); this.pushFallbackAll(); });
    }));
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
      currentAgy: () => this.agy,
      needsLogin: () => this.needsLogin,
      brainRoot: () => this.brain.root,
      output,
      onChange: () => this.changed.fire(),
    });
    this.tier = context.globalState.get<string>(TIER_KEY);
    context.subscriptions.push(vscode.window.onDidCloseTerminal((t) => {
      if (t !== this.setupTerminal) return;
      this.setupTerminal = undefined;
      void this.checkSetup(true); // Terminal geschlossen → sofort prüfen, danach nicht weiter warten
    }));
    this.onDidChange(() => this.syncContext());
    // Agenten-Dateien im Arbeitsbereich und global beobachten
    const studioDirty = () => { this.studioCache = undefined; this.studioChanged.fire(); this.changed.fire(); };
    for (const w of [
      vscode.workspace.createFileSystemWatcher("**/{.agents,.agent,_agents,_agent}/agents/**/*.md"),
      vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.join(os.homedir(), ".gemini", "config", "agents")), "**/*.md")),
    ]) {
      w.onDidCreate(studioDirty); w.onDidChange(studioDirty); w.onDidDelete(studioDirty);
      context.subscriptions.push(w);
    }
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(studioDirty));
    this.studioDirty = studioDirty;
    this.editorCtx.onDidChange((ctx) => { for (const p of this.panels) p.post({ type: "editorContext", ctx }); });
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("levity.sidebar.hiddenQuotaGroups")) this.changed.fire();
      if (e.affectsConfiguration("levity.quotaFallback") || e.affectsConfiguration("levity.fallbackModel") || e.affectsConfiguration("levity.geminiReserve")) {
        this.pushFallbackAll();
        this.changed.fire();
      }
      if (!e.affectsConfiguration("levity.accent")) return;
      const theme = { type: "theme" as const, ...this.accent() };
      for (const p of this.panels) p.post(theme);
      for (const m of this.agentMaps.values()) m.post(theme);
      this.toolsService.broadcastTheme(theme);
      StudioPanel.broadcastTheme(theme);
      ProjectPanel.broadcastTheme(theme);
      ReplayPanel.broadcastTheme(theme);
      this.themeListeners.forEach((fn) => fn());
    }));
  }

  /** Weitere Webviews (Seitenleiste), die bei Farbwechsel neu gezeichnet werden. */
  readonly themeListeners = new Set<() => void>();

  editorContext(): EditorContext | null { return this.editorCtx.current; }
  quotaGroups(): UsageGroup[] | undefined { return this.usage; }

  /** Für /usage: Kontingent frisch abfragen. */
  async loadUsage(): Promise<{ groups?: UsageGroup[]; error?: string }> {
    await this.refreshUsage();
    if (!this.agy) return { error: tr("agy was not found.") };
    return { groups: this.usage, error: this.usageError };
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
      agy: this.agy?.version,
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
      openProject: () => {
        const ws = this.workspaceFolder;
        if (ws) this.openProjectPage(ws);
        else void vscode.window.showInformationMessage(tr("Open a folder first."));
      },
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

  /** 1-Klick-Neuverbindung nach agy-Prozessabbruch (inkl. Wiederanbinden offener Sitzungen). */
  async reconnect(panel: ChatPanel): Promise<void> {
    if (this.reservePanels.has(panel)) {
      // Chat läuft in der Reserve: nur deren Prozess neu starten; die Sitzung wird vor der nächsten Nachricht neu geladen
      this.reserve.stop();
      panel.lastError = false;
      panel.post({ type: "hint", message: tr("Reconnected to agy.") });
      this.changed.fire();
      return;
    }
    this.conn?.dispose();
    this.conn = undefined;
    try {
      const conn = await this.connection();
      // Offene Sitzungen im frisch gestarteten agy-Prozess wieder laden, damit „Retry“ sofort funktioniert
      for (const p of this.panels) {
        if (!p.sessionId || p.isClosed || this.reservePanels.has(p)) continue;
        try {
          const remote = this.remoteSessions.find((s) => s.sessionId === p.sessionId);
          const cwd = remote?.cwd ? remote.cwd.replace(/^\/([A-Za-z]:)/, "$1") : (this.workspaceCwd ?? process.cwd());
          const res = await conn.request<any>("session/load", { sessionId: p.sessionId, cwd, mcpServers: [] }, 60_000);
          p.attachSession(p.sessionId, res?.configOptions ?? p.configOptions);
          this.mainOpened.add(p.sessionId);
          if (!this.fallback.wish(p)) this.fallback.remember(p, p.configOptions);
          p.post({ type: "replayDone" });
        } catch (err) {
          this.output.warn(`reconnect session/load ${p.sessionId}: ${errorText(err)}`);
        }
        p.lastError = false;
      }
      panel.post({ type: "hint", message: tr("Reconnected to agy.") });
      this.changed.fire();
    } catch (e) {
      panel.post({ type: "error", message: errorText(e) });
    }
  }

  /** Demo-Replay öffnen (funktioniert auch vor agy-Installation/Anmeldung). */
  previewDemoReplay(): void {
    const data = demoReplayData(uiLanguage(), this.version);
    ReplayPanel.show(this.context.extensionUri, data, { type: "theme", ...this.accent() });
  }

  dispose(): void {
    this.diff.dispose();
    this.editorCtx.dispose();
    if (this.usageTimer) clearInterval(this.usageTimer);
    if (this.setupTimer) clearInterval(this.setupTimer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const t of this.cancelTimers.values()) clearTimeout(t);
    this.cancelTimers.clear();
    this.meter.dispose();
    this.quotaQueue.dispose();
    this.marks.dispose();
    for (const w of this.watchers.values()) w.dispose();
    for (const [p, rs] of this.reservePanels) if (p.sessionId && this.mainOpened.has(p.sessionId)) void this.storeHandover(p.sessionId, rs.journal);
    this.reserve.stop();
    this.conn?.dispose();
    this.changed.dispose();
    this.agentsChanged.dispose();
    this.studioChanged.dispose();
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

  async resolveAgy(force = false): Promise<AgyLocation | undefined> {
    if (this.agy && !force) return this.agy;
    if (this.resolveInFlight && !force) return this.resolveInFlight;
    const run = (async () => {
      const configured = vscode.workspace.getConfiguration("levity").get<string>("agyPath");
      const loc = await locateAgy(configured);
      this.outdatedAgy = undefined;
      if (!loc) {
        this.agy = undefined;
        this.agyError = tr("agy was not found. Install the Antigravity CLI or set 'levity.agyPath'.");
      } else if (!versionAtLeast(loc.version, MIN_AGY)) {
        this.agy = undefined;
        this.outdatedAgy = loc;
        this.agyError = tr("agy {0} is too old – Levity needs {1} or newer.", loc.version ?? "?", MIN_AGY);
      } else {
        this.agy = loc;
        this.agyError = undefined;
        this.output.info(`agy ${loc.version} at ${loc.path}`);
      }
      if (!this.agyChecked) { this.agyChecked = true; this.changed.fire(); }
      return this.agy;
    })();
    this.resolveInFlight = run;
    try {
      return await run;
    } finally {
      if (this.resolveInFlight === run) this.resolveInFlight = undefined;
    }
  }

  private async connection(): Promise<AcpConnection> {
    const agy = await this.resolveAgy();
    if (!agy) throw new Error(this.agyError);
    if (!this.conn) {
      const conn = new AcpConnection(
        agy.path, this.workspaceCwd,
        (method, params) => this.onClientRequest(method, params),
        (line) => this.output.debug(line),
      );
      conn.on("notification", (method: string, params: any) => this.onNotification(method, params));
      conn.on("exit", () => {
        if (this.conn === conn) this.mainOpened.clear();
        for (const p of this.panels) {
          if (this.reservePanels.has(p)) continue; // läuft im Reserve-Prozess weiter
          if (p.busy) { p.busy = false; p.post({ type: "turnEnd", stopReason: "error" }); }
          p.cancelPendingPermissions();
        }
        this.changed.fire();
      });
      this.conn = conn;
    }
    if (!this.conn.initialized) await this.conn.start(this.version);
    return this.conn;
  }

  private onNotification(method: string, params: any): void {
    if (method !== "session/update") return;
    const panel = this.bySession.get(params?.sessionId);
    let update = params?.update;
    if (!update) return;
    // Beim Umzug lädt agy den Verlauf erneut – der steht schon im Chat, nicht doppelt zeigen
    if (this.muted.has(params.sessionId) && !["config_option_update", "current_mode_update", "available_commands_update", "usage_update"].includes(update.sessionUpdate)) return;
    const rs = panel && this.reservePanels.get(panel);
    if (rs) {
      if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
        update = { ...update, configOptions: mergeReserveConfig(rs.aboConfig, update.configOptions) };
      }
      if (panel!.busy) rs.journal.observe(update);
    }
    if (update.sessionUpdate === "session_info_update" && update.title) {
      const custom = this.customTitle(params.sessionId);
      if (panel) panel.setTitle(custom ?? update.title);
      const rs = this.remoteSessions.find((s) => s.sessionId === params.sessionId);
      if (rs) rs.title = update.title;
      else if (!this.deletedSessions.has(params.sessionId)) this.remoteSessions.unshift({ sessionId: params.sessionId, title: update.title, cwd: this.workspaceCwd, updatedAt: new Date().toISOString() });
      this.changed.fire();
      if (custom) return; // eigener Titel hat Vorrang, auch im Chat-Kopf
    }
    if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update.name === "invoke_subagent") {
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
      (swarm) => panel.post({ type: "swarm", swarm }),
      () => this.agy?.version,
      (support) => {
        panel.post({ type: "agentSupport", support });
        this.agentMaps.get(id)?.post({ type: "agentSupport", support });
      },
    );
    this.watchers.set(id, watcher);
  }

  /** Schwarm-Wächter: hängende, kreisende oder teure Unteragenten melden. */
  private watch(panel: ChatPanel, sessionId: string, nodes: AgentNode[]): void {
    if (!vscode.workspace.getConfiguration("levity").get<boolean>("watchdog", true)) return;
    let dog = this.watchdogs.get(sessionId);
    if (!dog) { dog = new Watchdog(); this.watchdogs.set(sessionId, dog); }
    for (const alert of dog.check(nodes)) {
      this.output.info(`[watchdog] ${alert.kind} ${alert.role} (${alert.agentId}): ${alert.detail}`);
      panel.post({ type: "watchAlert", alert });
      this.maybeOfferSupport(panel, "watchdog");
      if (!vscode.window.state.focused || !panel.panel.visible) this.notify(panel, watchText(alert, panel.title));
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

  async deleteSession(sessionId: string, title: string): Promise<void> {
    const del = tr("Delete");
    const answer = await vscode.window.showWarningMessage(
      tr("Delete the session \"{0}\"? This removes the conversation from agy and cannot be undone.", title),
      { modal: true }, del,
    );
    if (answer !== del) return;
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
      this.remoteSessions = this.remoteSessions.filter((s) => s.sessionId !== sessionId);
      const titles = { ...this.context.globalState.get<Record<string, string>>(TITLES_KEY, {}) };
      delete titles[sessionId];
      await this.context.globalState.update(TITLES_KEY, titles);
      const pinned = this.pinnedSet();
      if (pinned.delete(sessionId)) await this.context.globalState.update(PINNED_KEY, [...pinned]);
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

  async newSession(): Promise<ChatPanel> {
    const panel = this.addPanel(tr("New session"), false);
    panel.autoTitle = true;
    try {
      const conn = await this.connection();
      const res = await conn.request<any>("session/new", { cwd: this.workspaceCwd ?? process.cwd(), mcpServers: [] }, 60_000);
      this.learnTier(res);
      let configOptions: ConfigOption[] = res?.configOptions ?? [];
      configOptions = await this.applyDefaults(res.sessionId, configOptions);
      const wished = configOptions;
      const auto = await this.avoidEmptyModel(res.sessionId, configOptions);
      if (auto) configOptions = auto.configOptions;
      if (panel.isClosed) return panel;
      this.bySession.set(res.sessionId, panel);
      this.mainOpened.add(res.sessionId);
      panel.attachSession(res.sessionId, configOptions);
      // Automatisch gewechselt: das ursprüngliche Modell bleibt der Wunsch (Rückkehr, sobald Kontingent da ist)
      this.fallback.remember(panel, this.fallbackMode() === "off" ? configOptions : wished);
      this.pushFallback(panel);
      if (auto) panel.post({ type: "hint", message: tr("{0} has no quota left – this session uses {1}.", auto.from, auto.to) });
      this.startWatcher(panel);
      this.changed.fire();
    } catch (e) {
      this.noteAuthError(e);
      if (!panel.isClosed) panel.post({ type: "error", message: errorText(e) });
    }
    return panel;
  }

  /** Neues Gespräch: Ist das Kontingent des Modells leer, auf ein Modell mit freiem Kontingent wechseln. */
  private async avoidEmptyModel(sessionId: string, opts: ConfigOption[]): Promise<{ configOptions: ConfigOption[]; from: string; to: string } | undefined> {
    const model = opts.find((o) => o.id === "model");
    const check = checkModelQuota(model, this.usage);
    if (!model || !check?.alternative) return undefined;
    try {
      const r = await this.conn!.request<any>("session/set_config_option", { sessionId, configId: model.id, value: check.alternative.value }, 30_000);
      const from = model.options.find((o) => o.value === model.currentValue)?.name ?? String(model.currentValue);
      return { configOptions: r?.configOptions ?? opts, from, to: check.alternative.name };
    } catch (e) {
      this.output.warn(`could not switch model: ${errorText(e)}`);
      return undefined;
    }
  }

  private async applyDefaults(sessionId: string, opts: ConfigOption[]): Promise<ConfigOption[]> {
    const cfg = vscode.workspace.getConfiguration("levity");
    const wanted: [string, string | undefined][] = [
      ["model", cfg.get<string>("defaultModel") || undefined],
      ["mode", cfg.get<string>("defaultMode") || undefined],
      ["thought_level", cfg.get<string>("defaultThinking") || undefined],
    ];
    for (const [id, wish] of wanted) {
      const opt = opts.find((o) => o.id === id || o.category === id);
      // Wert oder Anzeigename (z. B. "low" / "Low") – agy kennt je nach Modell andere Stufen
      const value = wish && opt?.options.find((o) => o.value === wish || o.value.toLowerCase() === wish.toLowerCase() || o.name.toLowerCase() === wish.toLowerCase())?.value;
      if (!value || !opt || opt.currentValue === value) continue;
      try {
        const r = await this.conn!.request<any>("session/set_config_option", { sessionId, configId: opt.id, value }, 30_000);
        if (r?.configOptions) opts = r.configOptions;
      } catch (e) {
        this.output.warn(`could not set ${id}=${value}: ${errorText(e)}`);
      }
    }
    return opts;
  }

  async openSession(sessionId: string, title: string): Promise<void> {
    const existing = this.bySession.get(sessionId);
    if (existing) { existing.reveal(); return; }
    const panel = this.addPanel(title || tr("Session"), true);
    this.bySession.set(sessionId, panel);
    try {
      const conn = await this.connection();
      const remote = this.remoteSessions.find((s) => s.sessionId === sessionId);
      const res = await conn.request<any>("session/load", {
        sessionId, cwd: remote?.cwd ? remote.cwd.replace(/^\/([A-Za-z]:)/, "$1") : (this.workspaceCwd ?? process.cwd()), mcpServers: [],
      }, 120_000);
      if (panel.isClosed) {
        if (this.bySession.get(sessionId) === panel) this.bySession.delete(sessionId);
        return;
      }
      panel.attachSession(sessionId, res?.configOptions ?? []);
      this.mainOpened.add(sessionId);
      this.fallback.remember(panel, panel.configOptions);
      this.pushFallback(panel);
      // Teil des Chats lief zuletzt in der Reserve: Zusammenfassung mit der nächsten Nachricht weitergeben
      const note = this.context.globalState.get<Record<string, string>>(RESERVE_HANDOVER_KEY, {})[sessionId];
      if (note) {
        this.pendingHandover.set(panel, note);
        panel.post({ type: "hint", message: tr("Part of this chat ran in the Gemini reserve. Levity passes a summary of it to agy with your next message.") });
      }
      panel.post({ type: "replayDone" });
      this.startWatcher(panel);
      this.changed.fire();
    } catch (e) {
      if (this.bySession.get(sessionId) === panel) this.bySession.delete(sessionId);
      this.noteAuthError(e);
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
    const rs = this.reservePanels.get(panel);
    try {
      const conn = await this.sessionConn(panel);
      if (!conn.initialized?.agentCapabilities?.sessionCapabilities?.fork) {
        void vscode.window.showWarningMessage(tr("This agy version cannot branch sessions."));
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
      if (rs) await this.openReserveFork(panel, rs, id, title);
      else await this.openSession(id, title);
      if (promptText) this.bySession.get(id)?.insertText(promptText);
      void this.refreshSessions();
    } catch (e) {
      void vscode.window.showErrorMessage(tr("Could not branch the session: {0}", errorText(e)));
    }
  }

  private addPanel(title: string, resumed: boolean): ChatPanel {
    const panel = new ChatPanel(this.context.extensionUri, this, title, resumed);
    this.panels.add(panel);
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
    this.meter.start(panel, panel.sessionId);
    const sessionId = panel.sessionId;
    const started = Date.now();
    panel.busy = true;
    panel.lastError = false;
    panel.post({ type: "turnStart" });
    this.watchers.get(panel.sessionId)?.poke();
    this.changed.fire();
    let ok = false;
    let fromReserve = false; // Fehler der Reserve markieren nie den Google-Login als abgelaufen
    // Die Änderungskarte muss VOR turnEnd ankommen: Mit turnEnd schickt der Chat sofort
    // die nächste Nachricht aus der Warteschlange ab, sonst landet die Karte darunter.
    let changesShown = false;
    const showChanges = () => {
      if (changesShown || panel.turnSeq !== turn) return;
      changesShown = true;
      try { panel.endTurn(); } catch (e) { this.output.warn(`changes: ${errorText(e)}`); }
    };
    try {
      await this.connection(); // Abo-Prozess bereit (auch Reserve-Chats brauchen ihn für den Rückweg)
      const blocks = promptBlocks(text, mentions, extras, this.editorCtx.current);
      // Leeres Kontingent: ohne Rückfrage auf einen anderen Topf ausweichen (src/features/quotaFallback.ts)
      const attempt = await this.fallback.run(panel, async (continuation) => {
        panel.activity.reset();
        const rs = this.reservePanels.get(panel);
        try {
          const c = await this.sessionConn(panel);
          let prompt: unknown[] = continuation ? [{ type: "text", text: CONTINUE_PROMPT }] : blocks;
          const handover = rs ? undefined : this.pendingHandover.get(panel);
          if (handover) prompt = [{ type: "text", text: handover }, ...prompt];
          if (rs) { rs.journal.user(continuation ? "(continue after an interruption)" : text); this.reserve.setBusy(sessionId, true); }
          const result = await c.request<any>("session/prompt", { sessionId, prompt });
          if (handover) { this.pendingHandover.delete(panel); void this.forgetHandover(sessionId); }
          if (rs) this.countReserveTokens(result?.usage);
          return { result, errorText: result?.stopReason === "cancelled" ? undefined : panel.activity.errorText, started: panel.activity.started };
        } catch (error) {
          return { error, started: panel.activity.started };
        } finally {
          if (rs) this.reserve.setBusy(sessionId, false);
        }
      }, () => panel.cancelRequested || panel.isClosed || panel.turnSeq !== turn);
      if (panel.turnSeq !== turn) return false; // durch Cancel-Timeout bereits abgeschlossen & neuer Turn läuft
      fromReserve = !!attempt.reserve;
      if (attempt.skipped) {
        showChanges();
        panel.post({ type: "turnEnd", stopReason: "cancelled" });
        return false;
      }
      if (attempt.error !== undefined) throw attempt.error;
      const res = attempt.result;
      ok = true;
      if (this.eligibilityError) { this.eligibilityError = undefined; this.changed.fire(); }
      showChanges();
      panel.post({ type: "turnEnd", stopReason: res?.stopReason ?? "end_turn", usage: res?.usage });
      if (Date.now() - started >= NOTIFY_AFTER_MS && res?.stopReason !== "cancelled") {
        if (!vscode.window.state.focused || !panel.panel.visible) {
          this.notify(panel, tr("agy has finished in \"{0}\".", panel.title), "done");
        } else if (vscode.workspace.getConfiguration("levity").get<boolean>("notificationSound", false)) {
          panel.post({ type: "sound", kind: "done" });
        }
      }
    } catch (e) {
      if (panel.turnSeq !== turn) return false;
      if (!fromReserve) this.noteAuthError(e);
      panel.lastError = true;
      panel.post({ type: "error", message: this.reserve.redact(errorText(e)) });
      showChanges();
      panel.post({ type: "turnEnd", stopReason: "error" });
    } finally {
      if (panel.turnSeq === turn) {
        const ct = this.cancelTimers.get(panel);
        if (ct) { clearTimeout(ct); this.cancelTimers.delete(panel); }
        showChanges();
        panel.busy = false;
        this.pushFallback(panel); // Sperren nach Kontingentfehlern ändern, ob Levity ausweichen kann
        this.changed.fire();
        // Beleg: Kontingent vorher/nachher (lädt dabei auch die Anzeige neu)
        void this.meter.finish(panel, sessionId).then((receipt) => {
          if (receipt && vscode.workspace.getConfiguration("levity").get<boolean>("quotaReceipts", true)) panel.post({ type: "receipt", receipt });
        }, (e) => this.output.warn(`receipt: ${errorText(e)}`));
      }
    }
    return ok;
  }

  cancel(panel: ChatPanel): void {
    if (panel.busy) panel.cancelRequested = true;
    const conn = this.reservePanels.has(panel) ? this.reserve.current : this.conn;
    if (!panel.sessionId || !conn) return;
    panel.cancelPendingPermissions();
    conn.notify("session/cancel", { sessionId: panel.sessionId });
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
      const rs = this.reservePanels.get(panel);
      const isModel = configId === "model" || configId === modelOptOf(panel.configOptions)?.id;
      if (rs && isModel && !(this.reserve.models ?? []).includes(value)) {
        // Im Chat steht die Modellliste des Abos; die Reserve kann dieses Modell nicht → neuer Wunsch, Wechsel sobald möglich
        this.fallback.userChose(panel, configId, value, panel.configOptions);
        const name = modelOptOf(panel.configOptions)?.options.find((o) => o.value === value)?.name ?? value;
        panel.post({ type: "hint", message: tr("{0} is not available in the Gemini reserve – Levity switches to it as soon as your plan has quota again.", name) });
        this.pushFallback(panel);
        return;
      }
      const conn = await this.sessionConn(panel);
      const r = await conn.request<any>("session/set_config_option", { sessionId: panel.sessionId, configId, value }, 30_000);
      if (r?.configOptions) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: this.forPanel(panel, r.configOptions) });
      this.fallback.userChose(panel, configId, value, panel.configOptions);
      this.pushFallback(panel);
    } catch (e) {
      panel.post({ type: "error", message: this.reserve.redact(errorText(e)) });
    }
  }

  // ---------------- Ausweichen bei leerem Kontingent ----------------

  private fallbackMode() { return fallbackSetting(vscode.workspace.getConfiguration("levity").get("quotaFallback")); }

  /** Der Webview melden, ob Levity in diesem Chat selbst ausweichen kann (dann keine Limit-Karte). */
  private pushFallback(panel: ChatPanel): void {
    if (!panel.isClosed) {
      panel.post({ type: "autoFallback", available: this.fallback.canFallback(panel), reserve: this.reserveState(), inReserve: this.reservePanels.has(panel) });
    }
  }

  private pushFallbackAll(): void { for (const p of this.panels) this.pushFallback(p); }

  // ---------------- Gemini-Reserve (Stufe 2) ----------------

  /** Verbindung des Prozesses, in dem dieser Chat gerade läuft (Reserve-Chats nach einem Prozessende neu laden). */
  private async sessionConn(panel: ChatPanel): Promise<AcpConnection> {
    const rs = this.reservePanels.get(panel);
    if (!rs) return this.connection();
    const conn = await this.reserve.connection();
    const id = panel.sessionId;
    if (id && !this.reserve.hasSession(id)) {
      this.muted.add(id);
      try {
        const opts = await this.reserve.reload({
          sessionId: id, cwd: this.sessionCwd(id),
          mode: optOf(panel.configOptions, "mode")?.currentValue,
          wishModel: modelOptOf(panel.configOptions)?.currentValue,
          wishThought: optOf(panel.configOptions, "thought_level")?.currentValue,
          preferred: vscode.workspace.getConfiguration("levity").get<string>("fallbackModel") || undefined,
        });
        if (opts.length) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: mergeReserveConfig(rs.aboConfig, opts) });
      } catch (e) {
        // Nicht wieder ladbar (z. B. Modus fehlt): zurück ins Abo, damit der Chat bedienbar bleibt
        this.output.warn(`[reserve] reload failed: ${this.reserve.redact(errorText(e))}`);
        await this.leaveReserve(panel);
        throw e;
      } finally {
        this.muted.delete(id);
      }
    }
    return conn;
  }

  /** configOptions für die Anzeige: in der Reserve mit der Modellliste des Abos. */
  private forPanel(panel: ChatPanel, opts: ConfigOption[]): ConfigOption[] {
    const rs = this.reservePanels.get(panel);
    return rs ? mergeReserveConfig(rs.aboConfig, opts) : opts;
  }

  private sessionCwd(sessionId: string): string {
    const remote = this.remoteSessions.find((s) => s.sessionId === sessionId);
    return remote?.cwd ? remote.cwd.replace(/^\/([A-Za-z]:)/, "$1") : (this.workspaceCwd ?? process.cwd());
  }

  private reserveLimit(): number {
    const v = vscode.workspace.getConfiguration("levity").get<number>("geminiReserve.monthlyTokenLimit", 2_000_000);
    return typeof v === "number" && v > 0 ? v : 0;
  }

  private reserveTokens(): number {
    return tokensThisMonth(this.context.globalState.get<MonthlyTokens>(RESERVE_TOKENS_KEY));
  }

  private countReserveTokens(usage: { totalTokens?: number; inputTokens?: number; outputTokens?: number } | undefined): void {
    const n = usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));
    if (!n) return;
    const limit = this.reserveLimit();
    const before = this.reserveTokens();
    void this.context.globalState.update(RESERVE_TOKENS_KEY, addTokens(this.context.globalState.get<MonthlyTokens>(RESERVE_TOKENS_KEY), n));
    if (limit && before < limit && before + n >= limit) {
      void vscode.window.showWarningMessage(tr("The Gemini reserve reached this month's token limit ({0}). Levity stops using it until next month or until you raise levity.geminiReserve.monthlyTokenLimit.", limit.toLocaleString()));
    }
    this.changed.fire();
  }

  /** Reserve gerade nutzbar? (eingerichtet, agy da, keine Pause, Monatsgrenze nicht erreicht) */
  private reserveReady(): boolean {
    if (!this.reserveKeySet || !this.agy || this.reserve.paused()) return false;
    const limit = this.reserveLimit();
    return !limit || this.reserveTokens() < limit;
  }

  private reserveState(): ReserveState {
    if (!this.reserveKeySet) return "none";
    return this.reserveReady() ? "ready" : "paused";
  }

  private reserveInfo(): ReserveInfo {
    const limit = this.reserveLimit();
    const tokens = this.reserveTokens();
    const pause = this.reserve.paused();
    const paused = pause ?? (limit && tokens >= limit ? "limit" : undefined);
    return {
      state: this.reserveState(), chats: this.reservePanels.size, tokens, limit, paused,
      pausedUntil: pause ? new Date(this.reserve.pausedUntilMs).toISOString() : undefined,
    };
  }

  /** Fehler in der Reserve: pausieren (abgelehnter Schlüssel → Hinweis in der Seitenleiste). Nie den Google-Login antasten. */
  private reserveFailed(message: string): void {
    const rejected = isKeyRejected(message);
    this.reserve.pause(rejected ? "key" : "error");
    this.output.warn(`[reserve] paused after error: ${this.reserve.redact(message).slice(0, 300)}`);
    this.changed.fire();
    this.pushFallbackAll();
  }

  /** Abo → Reserve. Modus zuerst, sonst Abbruch (Chat bleibt im Abo-Prozess). */
  private async enterReserve(panel: ChatPanel): Promise<boolean> {
    const id = panel.sessionId;
    if (!id) return false;
    const aboConfig = panel.configOptions;
    const mode = optOf(aboConfig, "mode")?.currentValue;
    const wish = this.fallback.wish(panel);
    this.muted.add(id);
    try {
      const main = await this.connection();
      const opts = await this.reserve.enter({
        sessionId: id, cwd: this.sessionCwd(id), mode, main,
        wishModel: wish?.model ?? modelOptOf(aboConfig)?.currentValue,
        wishThought: wish?.thought ?? optOf(aboConfig, "thought_level")?.currentValue,
        preferred: vscode.workspace.getConfiguration("levity").get<string>("fallbackModel") || undefined,
      });
      this.reservePanels.set(panel, { aboConfig, journal: new ReserveJournal() });
      panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: mergeReserveConfig(aboConfig, opts) });
      this.output.info(`[reserve] chat ${id} moved to the Gemini reserve`);
      this.changed.fire();
      return true;
    } catch (e) {
      const msg = this.reserve.redact(errorText(e));
      this.output.warn(`[reserve] could not move chat ${id}: ${msg}`);
      if (e instanceof ReserveAbort && e.reason === "mode" && mode) {
        panel.post({ type: "hint", message: tr("The Gemini reserve has no \"{0}\" mode, so this chat stays on your plan. Choose another mode to continue in the reserve.", mode) });
      } else if (!(e instanceof ReserveAbort && e.reason === "busy")) {
        this.reserveFailed(msg);
      }
      return false;
    } finally {
      this.muted.delete(id);
      this.pushFallback(panel);
    }
  }

  /** Reserve → Abo. Der Abo-Prozess bekommt eine Übergabe-Notiz, wenn er den Verlauf der Reserve nicht laden kann. */
  private async leaveReserve(panel: ChatPanel): Promise<boolean> {
    const rs = this.reservePanels.get(panel);
    const id = panel.sessionId;
    if (!rs || !id) return false;
    this.muted.add(id);
    try {
      const main = await this.connection();
      const mainKnows = this.mainOpened.has(id);
      const { configOptions, copiedBack } = await this.reserve.leave({
        sessionId: id, cwd: this.sessionCwd(id), mode: optOf(panel.configOptions, "mode")?.currentValue, main, mainKnows,
      });
      this.reservePanels.delete(panel);
      this.mainOpened.add(id);
      panel.onUpdate({ sessionUpdate: "config_option_update", configOptions });
      const note = copiedBack ? undefined : rs.journal.handover();
      if (note) this.pendingHandover.set(panel, note);
      this.output.info(`[reserve] chat ${id} is back on the plan${copiedBack ? " (history copied back)" : ""}`);
      this.changed.fire();
      return true;
    } catch (e) {
      this.output.warn(`[reserve] could not move chat ${id} back: ${this.reserve.redact(errorText(e))}`);
      return false;
    } finally {
      this.muted.delete(id);
      this.pushFallback(panel);
    }
  }

  /** Verzweigung eines Reserve-Chats: Die Kopie entsteht in der Reserve und öffnet sich dort. */
  private async openReserveFork(origin: ChatPanel, rs: { aboConfig: ConfigOption[]; journal: ReserveJournal }, id: string, title: string): Promise<void> {
    const panel = this.addPanel(title, true);
    this.bySession.set(id, panel);
    const conn = await this.reserve.connection();
    const res = await conn.request<any>("session/load", { sessionId: id, cwd: this.sessionCwd(origin.sessionId ?? id), mcpServers: [] }, 120_000);
    this.reserve.adopt(id);
    this.reservePanels.set(panel, { aboConfig: rs.aboConfig, journal: rs.journal.clone() });
    panel.attachSession(id, mergeReserveConfig(rs.aboConfig, res?.configOptions ?? []));
    this.fallback.copyWish(origin, panel);
    panel.post({ type: "replayDone" });
    this.pushFallback(panel);
    this.changed.fire();
  }

  /** Reserve-Prozess beendet: nur dessen Chats abschließen; vor der nächsten Nachricht wird neu geladen. */
  private onReserveExit(): void {
    for (const p of this.reservePanels.keys()) p.cancelPendingPermissions();
    this.changed.fire();
  }

  /** Übergabe-Notiz für eine geschlossene Sitzung aufbewahren (wird beim nächsten Öffnen weitergegeben). */
  private async storeHandover(sessionId: string, journal: ReserveJournal): Promise<void> {
    const note = journal.handover();
    if (!note) return;
    const all = { ...this.context.globalState.get<Record<string, string>>(RESERVE_HANDOVER_KEY, {}) };
    all[sessionId] = note;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 30))) delete all[k];
    await this.context.globalState.update(RESERVE_HANDOVER_KEY, all);
  }

  private async forgetHandover(sessionId: string): Promise<void> {
    const all = this.context.globalState.get<Record<string, string>>(RESERVE_HANDOVER_KEY, {});
    if (!(sessionId in all)) return;
    const next = { ...all };
    delete next[sessionId];
    await this.context.globalState.update(RESERVE_HANDOVER_KEY, next);
  }

  /** Befehl „Gemini-Reserve einrichten“: erklärt Kosten und Risiken, prüft den Schlüssel einmal, speichert ihn im SecretStorage. */
  async setupGeminiReserve(): Promise<void> {
    const detail = [
      tr("When every quota of your plan is used up, Levity continues the chat in a second agy process that signs in with your own Gemini API key. As soon as your plan has quota again, the chat switches back."),
      tr("• Costs: requests are billed to your own Google Cloud project and can cost money."),
      tr("• Credits: Google AI Pro subscribers can claim monthly Google Cloud credits in AI Studio. Set a spending limit there."),
      tr("• Terms: Google's Gemini API terms apply to your key (for example, you must be 18 or older). In the EEA, Switzerland and the UK, use a key from a Cloud project with billing enabled."),
      tr("• Security: commands that agy runs (terminal, scripts) can read the key from their environment."),
      tr("• Levity keeps the key in VS Code's secret storage and passes it only to the reserve process."),
    ].join("\n\n");
    const open = tr("Open AI Studio");
    const enter = tr("Enter API key");
    const choice = await vscode.window.showInformationMessage(tr("Set up the Gemini reserve?"), { modal: true, detail }, open, enter);
    if (!choice) return;
    if (choice === open) await vscode.env.openExternal(vscode.Uri.parse(AI_STUDIO_URL));
    const key = (await vscode.window.showInputBox({
      title: tr("Gemini reserve"),
      prompt: tr("Paste your Gemini API key from {0}", AI_STUDIO_URL),
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (/^\S{20,}$/.test(v.trim()) ? undefined : tr("This does not look like an API key.")),
    }))?.trim();
    if (!key) return;
    const check = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: tr("Checking the API key…") },
      () => checkGeminiKey(key),
    );
    if (check.verdict === "rejected") {
      void vscode.window.showErrorMessage(tr("Google rejected this API key (HTTP {0}). Nothing was saved.", String(check.status)));
      return;
    }
    await this.context.secrets.store(RESERVE_KEY_SECRET, key);
    this.reserveKeySet = true;
    this.reserve.stop(); // neuer Schlüssel → neuer Prozess
    this.reserve.resume();
    this.output.info(`[reserve] API key saved (${check.verdict})`);
    if (check.verdict === "ok") void vscode.window.showInformationMessage(tr("The Gemini reserve is ready. Levity uses it only when every quota of your plan is used up."));
    else void vscode.window.showWarningMessage(tr("The API key could not be checked right now ({0}). It was saved anyway – Levity will see at the first use whether it works.", check.error ?? `HTTP ${check.status}`));
    this.changed.fire();
    this.pushFallbackAll();
  }

  /** Befehl „Gemini-Reserve entfernen“: Chats zurück ins Abo, Prozess beenden, Schlüssel und Sitzungskopien löschen. */
  async removeGeminiReserve(): Promise<void> {
    if (!this.reserveKeySet) { void vscode.window.showInformationMessage(tr("The Gemini reserve is not set up.")); return; }
    const ok = tr("Remove");
    const detail = this.reservePanels.size ? tr("{0} chats running in the reserve move back to your plan.", this.reservePanels.size) : undefined;
    if (await vscode.window.showWarningMessage(tr("Remove the Gemini reserve and delete the API key from VS Code?"), { modal: true, detail }, ok) !== ok) return;
    for (const p of [...this.reservePanels.keys()]) {
      if (p.busy) this.cancel(p);
      await waitFor(() => !p.busy, 10_000);
      if (!(await this.leaveReserve(p)) && p.sessionId) {
        const rs = this.reservePanels.get(p);
        if (rs) void this.storeHandover(p.sessionId, rs.journal);
        this.reservePanels.delete(p);
      }
    }
    await this.context.secrets.delete(RESERVE_KEY_SECRET);
    this.reserveKeySet = false;
    await this.reserve.remove();
    this.output.info("[reserve] removed");
    this.changed.fire();
    this.pushFallbackAll();
  }

  disposed(panel: ChatPanel): void {
    this.panels.delete(panel);
    const ct = this.cancelTimers.get(panel);
    if (ct) { clearTimeout(ct); this.cancelTimers.delete(panel); }
    this.meter.stop(panel);
    this.quotaQueue.cancel(panel, false);
    const rs = this.reservePanels.get(panel);
    this.pendingHandover.delete(panel);
    if (panel.sessionId) {
      if (panel.busy) (rs ? this.reserve.current : this.conn)?.notify("session/cancel", { sessionId: panel.sessionId });
      if (rs) {
        this.reservePanels.delete(panel);
        const known = this.mainOpened.has(panel.sessionId);
        if (known) void this.storeHandover(panel.sessionId, rs.journal);
        void this.reserve.release(panel.sessionId, !known);
      }
      if (this.bySession.get(panel.sessionId) === panel) this.bySession.delete(panel.sessionId);
      const map = this.agentMaps.get(panel.sessionId);
      if (map) {
        this.agentMaps.delete(panel.sessionId);
        map.dispose();
      }
      this.stopWatcher(panel.sessionId);
    }
    this.changed.fire();
  }

  // ---------------- Kontingent: Warteschlange, Beleg ----------------

  /** Kontingent neu laden und zurückgeben (undefined bei Fehler). */
  private async freshUsage(): Promise<UsageGroup[] | undefined> {
    await this.refreshUsage();
    return this.usageError ? undefined : this.usage;
  }

  queueForQuota(panel: ChatPanel, text: string, mentions?: Mention[]): void { this.quotaQueue.queue(panel, text, mentions); }
  cancelQuotaWait(panel: ChatPanel): void { this.quotaQueue.cancel(panel); }

  /** Nach einer Antwort: geänderte Zeilen im Editor markieren. */
  agentChanged(changes: RecordedChange[], title: string): void { this.marks.record(changes, title); }

  // ---------------- Replay, Agent Studio, „Mit agy beheben“ ----------------

  async openReplay(panel: ChatPanel): Promise<void> {
    if (!panel.sessionId) return;
    await this.replaySession(panel.sessionId, panel.title);
  }

  async replaySession(sessionId: string, title: string): Promise<void> {
    if (!this.brain.exists(sessionId)) {
      void vscode.window.showInformationMessage(tr("agy has no recorded activity for this session yet."));
      return;
    }
    try {
      const data = buildReplay(this.brain.root, sessionId, {
        title: this.customTitle(sessionId) ?? title, workspace: this.workspaceCwd, locale: uiLanguage(), version: this.version,
      });
      ReplayPanel.show(this.context.extensionUri, data, { type: "theme", ...this.accent() }, () => {
        this.maybeOfferSupport(undefined, "replay");
      });
    } catch (e) {
      void vscode.window.showErrorMessage(tr("Could not read the session: {0}", errorText(e)));
    }
  }

  private studioDirty: () => void = () => {};

  teams(): TeamPreset[] {
    return this.context.globalState.get<TeamPreset[]>(TEAMS_KEY) ?? defaultTeams();
  }

  studioSummary(): StudioSummary {
    if (!this.studioCache) {
      this.studioCache = {
        agents: listStudioAgents(this.workspaceCwd).map((a) => ({ name: a.name, scope: a.scope, model: a.model, description: a.description, path: a.path ?? "" })),
        teams: this.teams().map((t) => ({ id: t.id, name: t.name, members: t.members.map((m) => m.agent), crew: t.members })),
      };
    }
    return this.studioCache;
  }

  /** Team aus der Seitenleiste oder Projektansicht starten: Auftrag abfragen, dann neuer Chat. */
  async runTeamById(teamId: string, given?: string): Promise<void> {
    const team = this.teams().find((t) => t.id === teamId);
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
        const panel = await this.newSession();
        panel.reveal();
        panel.post({ type: "insertText", text: tr("Use the \"{0}\" subagent to ", name) });
      },
      runTeam: (team, task) => this.runTeam(team, task),
      lives: () => this.teamLives(),
      openChat: (sessionId, title) => this.openSession(sessionId, title),
      openAgentMap: (sessionId) => { const p = this.bySession.get(sessionId); if (p) this.openAgentMap(p); },
      dismissLive: (teamId) => { this.teamRuns.delete(teamId); this.pushTeamLive(); },
    }, focus);
  }

  private async runTeam(team: TeamPreset, task: string): Promise<void> {
    const panel = await this.newSession();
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
    this.eligibilityError = undefined; // „Erneut prüfen“: die nächste Anfrage zeigt es sonst wieder
    this.loading = true;
    this.changed.fire();
    await this.resolveAgy(true);
    await Promise.all([this.refreshSessions(), this.refreshUsage(), this.refreshTools()]);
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
        this.needsLogin = false;
        this.loginError = undefined;
      } catch (e) {
        this.usageError = errorText(e);
        this.noteAuthError(e);
      }
      // außerhalb von try: ein Fehler beim Senden ist kein Verbrauchs- oder Anmeldefehler
      if (!this.usageError) {
        for (const p of this.panels) p.post({ type: "quota", groups: this.usage! });
        this.pushFallbackAll();
        void this.fetchTierQuietly();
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

  // ---------------- Einstiegs-Assistent ----------------

  private noteAuthError(e: unknown): void {
    const msg = errorText(e);
    if (eligibilityIssue(msg)) { this.eligibilityError = msg; this.changed.fire(); return; }
    if (!isAuthError(msg)) return;
    this.needsLogin = true;
    this.loginError = msg;
    this.changed.fire();
  }

  syncContext(): void {
    void vscode.commands.executeCommand("setContext", "levity.agyFound", !!this.agy);
    void vscode.commands.executeCommand("setContext", "levity.signedIn", !!this.agy && !this.needsLogin && !!this.usage);
  }

  /** Installiert agy im Hintergrund mit dem offiziellen Skript; die Seitenleiste zeigt den Fortschritt. */
  async runInstall(): Promise<void> { await this.runSetupJob("install"); }

  /** Aktualisiert agy im Hintergrund (`agy update`). */
  async runUpdate(): Promise<void> {
    const loc = this.outdatedAgy ?? this.agy;
    await this.runSetupJob(loc ? "update" : "install");
  }

  private async runSetupJob(kind: SetupJobKind): Promise<void> {
    if (this.setupJob) return;
    void vscode.commands.executeCommand("levity.sidebar.focus");
    const agyPath = (this.outdatedAgy ?? this.agy)?.path;
    // Unter Windows ist eine laufende agy.exe gesperrt – vor dem Aktualisieren beenden
    if (kind === "update") { this.conn?.dispose(); this.conn = undefined; this.reserve.stop(); }
    const job = new SetupJob(kind, agyPath, (u) => {
      this.jobState = { kind, ...u };
      this.changed.fire();
    });
    this.setupJob = job;
    this.jobState = { kind, log: [] };
    this.changed.fire();
    try {
      await job.run();
      this.output.info(`agy ${kind} finished`);
      await this.resolveAgy(true);
      if (!this.agy) throw new Error(tr("agy was installed, but Levity can't find it yet. Restart VS Code or set 'levity.agyPath'."));
      this.jobState = undefined;
      this.setupJob = undefined;
      await this.refreshAll();
    } catch (e) {
      const msg = errorText(e);
      this.output.warn(`agy ${kind} failed: ${msg}`);
      this.jobState = msg === "Cancelled" ? undefined : { ...(this.jobState ?? { kind, log: [] }), error: msg };
    } finally {
      this.setupJob = undefined;
      this.syncContext();
      this.changed.fire();
    }
  }

  cancelSetupJob(): void {
    if (this.setupJob) this.setupJob.cancel();
    else { this.jobState = undefined; this.changed.fire(); }
  }

  /** Ausweichweg: das offizielle Skript sichtbar im Terminal ausführen. */
  async installInTerminal(): Promise<void> {
    this.jobState = undefined;
    const term = this.openSetupTerminal(tr("Levity – install agy"));
    term.sendText(installCommand());
    this.waitForSetup("install");
  }

  private openSetupTerminal(name: string): vscode.Terminal {
    this.setupTerminal?.dispose();
    // Unter Windows ausdrücklich PowerShell: der Installationsbefehl ist PowerShell-Syntax
    const term = vscode.window.createTerminal(process.platform === "win32" ? { name, shellPath: "powershell.exe" } : { name });
    term.show();
    this.setupTerminal = term;
    return term;
  }

  /** Prüft regelmäßig, ob der Terminal-Schritt fertig ist, und schaltet den Assistenten weiter. */
  private waitForSetup(kind: "install" | "update" | "login"): void {
    if (this.setupTimer) clearInterval(this.setupTimer);
    this.setupWaiting = kind;
    const started = Date.now();
    this.setupTimer = setInterval(() => {
      if (Date.now() - started > SETUP_POLL_MAX_MS) { void this.checkSetup(true); return; }
      void this.checkSetup(false);
    }, SETUP_POLL_MS);
    this.changed.fire();
  }

  /** Einmal prüfen; bei Erfolg oder `stop` das Warten beenden. */
  async checkSetup(stop: boolean): Promise<void> {
    const kind = this.setupWaiting;
    if (kind === "login") await this.refreshUsage();
    else await this.resolveAgy(true);
    const done = kind === "login" ? !this.needsLogin && !this.usageError : !!this.agy;
    if (done || stop || !kind) {
      if (this.setupTimer) clearInterval(this.setupTimer);
      this.setupTimer = undefined;
      this.setupWaiting = undefined;
      if (done && kind !== "login") { await this.refreshAll(); return; }
      if (done) void this.refreshSessions();
    }
    this.changed.fire();
  }

  sidebarState(): SidebarState {
    const agy: AgyStatus = this.agy
      ? { found: true, path: this.agy.path, version: this.agy.version }
      : { found: false, error: this.agyError, checking: !this.agyChecked };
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
        open: openIds.has(s.sessionId),
        busy: !!p?.busy,
        agents: this.watchers.get(s.sessionId)?.runningSubagents || undefined,
        pinned: pinned.has(s.sessionId) || undefined,
        waitingApproval: p?.waitingApproval || undefined,
        lastError: p?.lastError || undefined,
      });
    }
    // Offene Sitzungen, die agy noch nicht listet (ganz neu)
    for (const [id, p] of this.bySession) {
      if (!items.has(id)) {
        items.set(id, {
          sessionId: id,
          title: p.title,
          cwd: this.workspaceCwd,
          updatedAt: new Date().toISOString(),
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
      agy,
      setup: {
        step: setupStep({ found: !!this.agy, outdated: !!this.outdatedAgy, needsLogin: this.needsLogin }),
        installCommand: installCommand(),
        minVersion: MIN_AGY,
        outdatedVersion: this.outdatedAgy?.version,
        loginError: this.loginError,
        waiting: this.setupWaiting,
        job: this.jobState,
        authMethods: this.authMethods(),
        signingIn: this.signingIn,
        authUrl: this.authUrl,
      },
      account: this.accountInfo(),
      remote: this.remoteService.info,
      eligibility: this.eligibilityError ? { ...eligibilityIssue(this.eligibilityError)!, message: this.eligibilityError } : undefined,
      tier: this.tier, usage: this.usage, hiddenQuotaGroups: this.hiddenQuotaGroups(), usageError: this.usageError,
      sessions, sessionsError: this.sessionsError,
      workspaceCwd: this.workspaceCwd ? pathKey(this.workspaceCwd) : undefined,
      loading: this.loading, locale: uiLanguage(),
      tools: this.toolsService.tools,
      studio: this.studioSummary(),
    };
  }

  /** Projektseite öffnen (von extension.ts gesetzt). */
  openProjectPage: (folder: string, focusSession?: string) => void = () => {};

  // Für die Projektseite
  get brainRoot(): string { return this.brain.root; }
  get toolsState(): ToolsState | undefined { return this.toolsService.tools; }
  get workspaceFolder(): string | undefined { return this.workspaceCwd; }
  sessionItems(): SessionListItem[] { return this.sidebarState().sessions; }

  /** Für die Statusleiste: aktuelle Kontingentdaten. */
  get usageGroups(): UsageGroup[] | undefined { return this.usage; }

  /** Namensteile der Kontingent-Gruppen, die Seitenleiste und Statusleiste ausblenden. */
  hiddenQuotaGroups(): string[] {
    const v = vscode.workspace.getConfiguration("levity").get<unknown>("sidebar.hiddenQuotaGroups");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  }

  /** Anmeldewege, die agy anbietet – ohne API-Schlüssel (dafür bräuchte es eine Eingabe, die ACP nicht vorsieht). */
  private authMethods(): AuthMethodInfo[] | undefined {
    const list = this.conn?.initialized?.authMethods as AuthMethodInfo[] | undefined;
    return list?.filter((m) => m && m.id && !/api[-_]?key/i.test(m.id)).map((m) => ({ id: m.id, name: m.name, description: m.description }));
  }

  /** Tarif aus einer ACP-Antwort merken (auch über Neustarts, bis zur Abmeldung). */
  private learnTier(res: any): void {
    const tier = res?._meta?.antigravity?.tier?.name;
    if (!tier || tier === this.tier) return;
    this.tier = tier;
    void this.context.globalState.update(TIER_KEY, tier);
    this.changed.fire();
  }

  /**
   * Angemeldet, aber Tarif unbekannt: `authenticate` mit dem bekannten Anmeldeweg liefert ihn sofort,
   * ohne Browser. Ohne bekannten Anmeldeweg nicht – ein anderer Weg könnte eine neue Anmeldung starten.
   */
  private tierProbe?: Promise<void>;
  private fetchTierQuietly(): Promise<void> {
    const methodId = this.context.globalState.get<string>(AUTH_METHOD_KEY);
    if (this.tier || !methodId || this.signingIn || !this.conn?.initialized) return Promise.resolve();
    this.tierProbe ??= this.conn.request<any>("authenticate", { methodId }, 15_000)
      .then((res) => this.learnTier(res), () => undefined)
      .finally(() => { this.tierProbe = undefined; });
    return this.tierProbe;
  }

  private accountInfo(): AccountInfo {
    const methodId = this.context.globalState.get<string>(AUTH_METHOD_KEY);
    const signedIn = !!this.agy && !this.needsLogin && !!(this.usage || this.tier);
    const method = methodId ? (this.authMethods()?.find((m) => m.id === methodId)?.name ?? methodId) : undefined;
    const canLogout = !this.conn?.initialized || !!this.conn.initialized.agentCapabilities?.auth?.logout;
    return { signedIn, method, canLogout, reserve: this.reserveInfo() };
  }

  /** Anmeldung über ACP `authenticate`: agy öffnet selbst den Browser, Levity wartet auf das Ergebnis. */
  async login(methodId?: string): Promise<void> {
    if (this.signingIn) return;
    const agy = await this.resolveAgy(true);
    if (!agy) { void vscode.window.showErrorMessage(this.agyError ?? "agy not found"); return; }
    void vscode.commands.executeCommand("levity.sidebar.focus");
    let conn: AcpConnection;
    try { conn = await this.connection(); }
    catch (e) { this.loginError = errorText(e); this.changed.fire(); return; }
    const methods = this.authMethods() ?? [];
    const id = methodId ?? methods.find((m) => m.id === "oauth-personal")?.id ?? methods[0]?.id ?? "oauth-personal";
    this.signingIn = id;
    this.eligibilityError = undefined;
    this.loginCancelled = false;
    this.authUrl = undefined;
    this.loginError = undefined;
    this.changed.fire();
    // Kann agy den Browser nicht öffnen, steht der Link in seiner Ausgabe
    const onStderr = (d: string) => {
      const m = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/.exec(String(d));
      if (m) { this.authUrl = m[0]; this.changed.fire(); }
    };
    conn.on("stderr", onStderr);
    try {
      const res = await conn.request<any>("authenticate", { methodId: id }, 10 * 60_000);
      this.learnTier(res);
      await this.context.globalState.update(AUTH_METHOD_KEY, id);
      this.needsLogin = false;
      this.output.info(`signed in (${id})`);
      conn.off("stderr", onStderr);
      this.signingIn = undefined;
      this.authUrl = undefined;
      await this.refreshAll();
    } catch (e) {
      if (!this.loginCancelled) {
        this.loginError = errorText(e);
        this.output.warn(`sign-in failed: ${this.loginError}`);
      }
    } finally {
      conn.off("stderr", onStderr);
      this.signingIn = undefined;
      this.authUrl = undefined;
      this.syncContext();
      this.changed.fire();
    }
  }

  /** Bricht eine laufende Anmeldung ab: ACP kennt dafür keinen Befehl, also agy neu starten. */
  cancelLogin(): void {
    if (!this.signingIn) return;
    this.loginCancelled = true;
    this.conn?.dispose();
    this.conn = undefined;
  }

  /** Abmelden (ACP `logout`); mit `switchAccount` danach gleich neu anmelden. */
  async logout(switchAccount = false): Promise<void> {
    const busy = [...this.panels].some((p) => p.busy);
    const ok = switchAccount ? tr("Switch account") : tr("Sign out");
    const detail = [
      tr("agy forgets your sign-in on this computer – also for agy in the terminal."),
      busy ? tr("Running chats are stopped.") : "",
    ].filter(Boolean).join(" ");
    const title = switchAccount ? tr("Switch to another account?") : tr("Sign out of agy?");
    if (await vscode.window.showWarningMessage(title, { modal: true, detail }, ok) !== ok) return;
    try {
      const conn = await this.connection();
      for (const p of this.panels) {
        if (p.busy && p.sessionId) (this.reservePanels.has(p) ? this.reserve.current : conn)?.notify("session/cancel", { sessionId: p.sessionId });
      }
      await conn.request("logout", {}, 30_000);
    } catch (e) {
      void vscode.window.showErrorMessage(tr("Sign-out failed: {0}", errorText(e)));
      return;
    }
    this.output.info("signed out");
    // Neuer agy-Prozess, damit keine Anmeldung im Speicher bleibt
    this.conn?.dispose();
    this.conn = undefined;
    await this.context.globalState.update(AUTH_METHOD_KEY, undefined);
    await this.context.globalState.update(TIER_KEY, undefined);
    this.usage = undefined;
    this.usageError = undefined;
    this.tier = undefined;
    this.needsLogin = true;
    this.loginError = undefined;
    for (const p of this.panels) p.post({ type: "quota", groups: [] });
    this.syncContext();
    this.changed.fire();
    // Anmeldewege für die Seitenleiste wieder bereitstellen
    void this.connection().then(() => this.changed.fire(), () => undefined);
    if (switchAccount) await this.login();
  }

  /** Ausweichweg: Anmeldung im Terminal (direkt per shellPath/shellArgs ohne Shell-Injection). */
  async loginInTerminal(): Promise<void> {
    const agy = await this.resolveAgy(true);
    if (!agy) { void vscode.window.showErrorMessage(this.agyError ?? "agy not found"); return; }
    this.setupTerminal?.dispose();
    const term = vscode.window.createTerminal({
      name: "Levity – agy login",
      shellPath: agy.path,
      shellArgs: ["acp", "--login"],
    });
    term.show();
    this.setupTerminal = term;
    this.conn?.dispose();
    this.conn = undefined;
    this.waitForSetup("login");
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

function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve(true);
      if (Date.now() - start > timeoutMs) return resolve(false);
      setTimeout(tick, 150);
    };
    tick();
  });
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
  switch (a.kind) {
    case "loop": return tr("Subagent \"{0}\" in \"{1}\" keeps repeating the same step ({2}).", a.role, title, a.detail);
    case "stalled": return tr("Subagent \"{0}\" in \"{1}\" has made no progress for over 10 minutes.", a.role, title);
    case "burn": return tr("Subagent \"{0}\" in \"{1}\" is using tokens very fast.", a.role, title);
  }
}
