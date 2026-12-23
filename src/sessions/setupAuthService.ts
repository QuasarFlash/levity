// Domänen-Service für agy-Erkennung, Installation/Update, Anmeldung/Abmeldung, Tarif-Erkennung und Kontext-Schlüssel.
import * as vscode from "vscode";
import type { AcpConnection } from "../agy/acpConnection";
import { SetupJob, type SetupJobKind } from "../agy/installer";
import { locateAgy, versionAtLeast, type AgyLocation } from "../agy/locator";
import { installCommand, isAuthError, setupStep } from "../agy/setup";
import { tr } from "../l10n";
import { eligibilityIssue } from "../shared/eligibility";
import type { AccountInfo, AgyStatus, AuthMethodInfo, ReserveInfo, SetupInfo, SetupJobState, SidebarState } from "../shared/protocol";

export const MIN_AGY = "1.5.0";

const AUTH_METHOD_KEY = "levity.authMethod";
const TIER_KEY = "levity.tier";
const SETUP_POLL_MS = 5000;
const SETUP_POLL_MAX_MS = 10 * 60 * 1000;

export interface SetupAuthDeps {
  context: vscode.ExtensionContext;
  output: vscode.LogOutputChannel;
  connection(): Promise<AcpConnection>;
  currentConn(): AcpConnection | undefined;
  resetMainConn(): void;
  stopReserve(): void;
  cancelAllRunning(): void;
  hasBusyPanels(): boolean;
  clearUsage(): void;
  hasUsage(): boolean;
  hasUsageError(): boolean;
  refreshUsage(): Promise<void>;
  refreshSessions(): Promise<void>;
  refreshAll(): Promise<void>;
  onChange(): void;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class SetupAuthService implements vscode.Disposable {
  private agy?: AgyLocation;
  private agyErrorMsg?: string;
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
  private tier?: string;
  /** Wurde schon einmal nach agy gesucht? Vorher zeigt die Seitenleiste „Lädt…“ statt der Installation. */
  private agyChecked = false;
  private resolveInFlight?: Promise<AgyLocation | undefined>;
  private tierProbe?: Promise<void>;
  private disposed = false;

  constructor(private readonly deps: SetupAuthDeps) {
    this.tier = deps.context.globalState.get<string>(TIER_KEY);
  }

  get currentAgy(): AgyLocation | undefined { return this.agy; }
  get agyError(): string | undefined { return this.agyErrorMsg; }
  get isNeedsLogin(): boolean { return this.needsLogin; }
  get currentTier(): string | undefined { return this.tier; }
  get eligibility(): SidebarState["eligibility"] {
    return this.eligibilityError ? { ...eligibilityIssue(this.eligibilityError)!, message: this.eligibilityError } : undefined;
  }

  async resolveAgy(force = false): Promise<AgyLocation | undefined> {
    if (this.disposed) return undefined;
    if (this.agy && !force) return this.agy;
    if (this.resolveInFlight && !force) return this.resolveInFlight;
    const run = (async () => {
      const configured = vscode.workspace.getConfiguration("levity").get<string>("agyPath");
      const loc = await locateAgy(configured);
      if (this.disposed) return undefined;
      this.outdatedAgy = undefined;
      if (!loc) {
        this.agy = undefined;
        this.agyErrorMsg = tr("Antigravity CLI was not found. Install the Antigravity CLI or set 'levity.agyPath'.");
      } else if (!versionAtLeast(loc.version, MIN_AGY)) {
        this.agy = undefined;
        this.outdatedAgy = loc;
        this.agyErrorMsg = tr("Antigravity CLI {0} is too old – Levity needs {1} or newer.", loc.version ?? "?", MIN_AGY);
      } else {
        this.agy = loc;
        this.agyErrorMsg = undefined;
        this.deps.output.info(`agy ${loc.version} at ${loc.path}`);
      }
      if (!this.agyChecked) { this.agyChecked = true; this.deps.onChange(); }
      return this.agy;
    })();
    this.resolveInFlight = run;
    try {
      return await run;
    } finally {
      if (this.resolveInFlight === run) this.resolveInFlight = undefined;
    }
  }

  /** Installiert agy im Hintergrund mit dem offiziellen Skript; die Seitenleiste zeigt den Fortschritt. */
  async runInstall(): Promise<void> { await this.runSetupJob("install"); }

  /** Aktualisiert agy im Hintergrund (`agy update`). */
  async runUpdate(): Promise<void> {
    const loc = this.outdatedAgy ?? this.agy;
    await this.runSetupJob(loc ? "update" : "install");
  }

  private async runSetupJob(kind: SetupJobKind): Promise<void> {
    if (this.disposed || this.setupJob) return;
    void vscode.commands.executeCommand("levity.sidebar.focus");
    const agyPath = (this.outdatedAgy ?? this.agy)?.path;
    // Unter Windows ist eine laufende agy.exe gesperrt – vor dem Aktualisieren beenden
    if (kind === "update") { this.deps.resetMainConn(); this.deps.stopReserve(); }
    const job = new SetupJob(kind, agyPath, (u) => {
      if (this.disposed) return;
      this.jobState = { kind, ...u };
      this.deps.onChange();
    });
    this.setupJob = job;
    this.jobState = { kind, log: [] };
    this.deps.onChange();
    try {
      await job.run();
      if (this.disposed) return;
      this.deps.output.info(`agy ${kind} finished`);
      await this.resolveAgy(true);
      if (this.disposed) return;
      if (!this.agy) throw new Error(tr("Antigravity CLI was installed, but Levity can't find it yet. Restart VS Code or set 'levity.agyPath'."));
      this.jobState = undefined;
      this.setupJob = undefined;
      await this.deps.refreshAll();
    } catch (e) {
      if (this.disposed) return;
      const msg = errorText(e);
      this.deps.output.warn(`agy ${kind} failed: ${msg}`);
      this.jobState = msg === "Cancelled" ? undefined : { ...(this.jobState ?? { kind, log: [] }), error: msg };
    } finally {
      this.setupJob = undefined;
      if (!this.disposed) {
        this.syncContext();
        this.deps.onChange();
      }
    }
  }

  cancelSetupJob(): void {
    if (this.setupJob) this.setupJob.cancel();
    else { this.jobState = undefined; this.deps.onChange(); }
  }

  /** Ausweichweg: das offizielle Skript sichtbar im Terminal ausführen. */
  async installInTerminal(): Promise<void> {
    this.jobState = undefined;
    const term = this.openSetupTerminal(tr("Levity – install Antigravity CLI"));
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
    if (this.disposed) return;
    if (this.setupTimer) clearInterval(this.setupTimer);
    this.setupWaiting = kind;
    const started = Date.now();
    this.setupTimer = setInterval(() => {
      if (this.disposed) return;
      if (Date.now() - started > SETUP_POLL_MAX_MS) { void this.checkSetup(true); return; }
      void this.checkSetup(false);
    }, SETUP_POLL_MS);
    this.deps.onChange();
  }

  /** Einmal prüfen; bei Erfolg oder `stop` das Warten beenden. */
  async checkSetup(stop: boolean): Promise<void> {
    if (this.disposed) return;
    const kind = this.setupWaiting;
    if (kind === "login") await this.deps.refreshUsage();
    else await this.resolveAgy(true);
    if (this.disposed) return;
    const done = kind === "login" ? !this.needsLogin && !this.deps.hasUsageError() : !!this.agy;
    if (done || stop || !kind) {
      if (this.setupTimer) clearInterval(this.setupTimer);
      this.setupTimer = undefined;
      this.setupWaiting = undefined;
      if (done && kind !== "login") { await this.deps.refreshAll(); return; }
      if (done) void this.deps.refreshSessions();
    }
    this.deps.onChange();
  }

  /** Anmeldung über ACP `authenticate`: agy öffnet selbst den Browser, Levity wartet auf das Ergebnis. */
  async login(methodId?: string): Promise<void> {
    if (this.disposed || this.signingIn) return;
    const agy = await this.resolveAgy(true);
    if (this.disposed) return;
    if (!agy) { void vscode.window.showErrorMessage(this.agyErrorMsg ?? tr("Antigravity CLI was not found. Set it up in the Levity sidebar.")); return; }
    void vscode.commands.executeCommand("levity.sidebar.focus");
    let conn: AcpConnection;
    try { conn = await this.deps.connection(); }
    catch (e) {
      if (!this.disposed) { this.loginError = errorText(e); this.deps.onChange(); }
      return;
    }
    if (this.disposed) return;
    const methods = this.authMethods() ?? [];
    const id = methodId ?? methods.find((m) => m.id === "oauth-personal")?.id ?? methods[0]?.id ?? "oauth-personal";
    this.signingIn = id;
    this.eligibilityError = undefined;
    this.loginCancelled = false;
    this.authUrl = undefined;
    this.loginError = undefined;
    this.deps.onChange();
    // Kann agy den Browser nicht öffnen, steht der Link in seiner Ausgabe
    const onStderr = (d: string) => {
      if (this.disposed) return;
      const m = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/.exec(String(d));
      if (m) { this.authUrl = m[0]; this.deps.onChange(); }
    };
    conn.on("stderr", onStderr);
    try {
      const res = await conn.request<any>("authenticate", { methodId: id }, 10 * 60_000);
      if (this.disposed) return;
      this.learnTier(res);
      await this.deps.context.globalState.update(AUTH_METHOD_KEY, id);
      if (this.disposed) return;
      this.needsLogin = false;
      this.deps.output.info(`signed in (${id})`);
      conn.off("stderr", onStderr);
      this.signingIn = undefined;
      this.authUrl = undefined;
      await this.deps.refreshAll();
    } catch (e) {
      if (!this.disposed && !this.loginCancelled) {
        this.loginError = errorText(e);
        this.deps.output.warn(`sign-in failed: ${this.loginError}`);
      }
    } finally {
      conn.off("stderr", onStderr);
      this.signingIn = undefined;
      this.authUrl = undefined;
      if (!this.disposed) {
        this.syncContext();
        this.deps.onChange();
      }
    }
  }

  /** Bricht eine laufende Anmeldung ab: ACP kennt dafür keinen Befehl, also agy neu starten. */
  cancelLogin(): void {
    if (!this.signingIn) return;
    this.loginCancelled = true;
    this.deps.resetMainConn();
  }

  /** Abmelden (ACP `logout`); mit `switchAccount` danach gleich neu anmelden. */
  async logout(switchAccount = false): Promise<void> {
    const busy = this.deps.hasBusyPanels();
    const ok = switchAccount ? tr("Switch account") : tr("Sign out");
    const detail = [
      tr("Antigravity forgets your sign-in on this computer – also for Antigravity in the terminal."),
      busy ? tr("Running chats are stopped.") : "",
    ].filter(Boolean).join(" ");
    const title = switchAccount ? tr("Switch to another account?") : tr("Sign out of Antigravity?");
    if (await vscode.window.showWarningMessage(title, { modal: true, detail }, ok) !== ok) return;
    if (this.disposed) return;
    try {
      const conn = await this.deps.connection();
      if (this.disposed) return;
      this.deps.cancelAllRunning();
      await conn.request("logout", {}, 30_000);
    } catch (e) {
      if (!this.disposed) void vscode.window.showErrorMessage(tr("Sign-out failed: {0}", errorText(e)));
      return;
    }
    if (this.disposed) return;
    this.deps.output.info("signed out");
    // Neuer agy-Prozess, damit keine Anmeldung im Speicher bleibt
    this.deps.resetMainConn();
    await this.deps.context.globalState.update(AUTH_METHOD_KEY, undefined);
    await this.deps.context.globalState.update(TIER_KEY, undefined);
    if (this.disposed) return;
    this.deps.clearUsage();
    this.tier = undefined;
    this.needsLogin = true;
    this.loginError = undefined;
    this.syncContext();
    this.deps.onChange();
    // Anmeldewege für die Seitenleiste wieder bereitstellen
    void this.deps.connection().then(() => { if (!this.disposed) this.deps.onChange(); }, () => undefined);
    if (switchAccount) await this.login();
  }

  /** Ausweichweg: Anmeldung im Terminal (direkt per shellPath/shellArgs ohne Shell-Injection). */
  async loginInTerminal(): Promise<void> {
    if (this.disposed) return;
    const agy = await this.resolveAgy(true);
    if (this.disposed) return;
    if (!agy) { void vscode.window.showErrorMessage(this.agyErrorMsg ?? tr("Antigravity CLI was not found. Set it up in the Levity sidebar.")); return; }
    this.setupTerminal?.dispose();
    const term = vscode.window.createTerminal({
      name: "Levity – agy login",
      shellPath: agy.path,
      shellArgs: ["acp", "--login"],
    });
    term.show();
    this.setupTerminal = term;
    this.deps.resetMainConn();
    this.waitForSetup("login");
  }

  noteAuthError(e: unknown): void {
    const msg = errorText(e);
    if (eligibilityIssue(msg)) { this.eligibilityError = msg; this.deps.onChange(); return; }
    if (!isAuthError(msg)) return;
    this.needsLogin = true;
    this.loginError = msg;
    this.deps.onChange();
  }

  clearAuthErrors(): void {
    this.needsLogin = false;
    this.loginError = undefined;
  }

  clearEligibilityError(notify = false): void {
    if (!this.eligibilityError) return;
    this.eligibilityError = undefined;
    if (notify) this.deps.onChange();
  }

  /** Tarif aus einer ACP-Antwort merken (auch über Neustarts, bis zur Abmeldung). */
  learnTier(res: unknown): void {
    const tier = (res as any)?._meta?.antigravity?.tier?.name;
    if (!tier || tier === this.tier) return;
    this.tier = tier;
    void this.deps.context.globalState.update(TIER_KEY, tier);
    this.deps.onChange();
  }

  /**
   * Angemeldet, aber Tarif unbekannt: `authenticate` mit dem bekannten Anmeldeweg liefert ihn sofort,
   * ohne Browser. Ohne bekannten Anmeldeweg nicht – ein anderer Weg könnte eine neue Anmeldung starten.
   */
  fetchTierQuietly(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const methodId = this.deps.context.globalState.get<string>(AUTH_METHOD_KEY);
    const conn = this.deps.currentConn();
    if (this.tier || !methodId || this.signingIn || !conn?.initialized) return Promise.resolve();
    this.tierProbe ??= conn.request<any>("authenticate", { methodId }, 15_000)
      .then((res) => { if (!this.disposed) this.learnTier(res); }, () => undefined)
      .finally(() => { this.tierProbe = undefined; });
    return this.tierProbe;
  }

  syncContext(): void {
    void vscode.commands.executeCommand("setContext", "levity.agyFound", !!this.agy);
    void vscode.commands.executeCommand("setContext", "levity.signedIn", !!this.agy && !this.needsLogin && this.deps.hasUsage());
  }

  agyStatus(): AgyStatus {
    return this.agy
      ? { found: true, path: this.agy.path, version: this.agy.version }
      : { found: false, error: this.agyErrorMsg, checking: !this.agyChecked };
  }

  setupInfo(): SetupInfo {
    return {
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
    };
  }

  accountInfo(reserve: ReserveInfo): AccountInfo {
    const methodId = this.deps.context.globalState.get<string>(AUTH_METHOD_KEY);
    const signedIn = !!this.agy && !this.needsLogin && (this.deps.hasUsage() || !!this.tier);
    const method = methodId ? (this.authMethods()?.find((m) => m.id === methodId)?.name ?? methodId) : undefined;
    const conn = this.deps.currentConn();
    const canLogout = !conn?.initialized || !!conn.initialized.agentCapabilities?.auth?.logout;
    return { signedIn, method, canLogout, reserve };
  }

  onTerminalClosed(t: vscode.Terminal): void {
    if (t !== this.setupTerminal) return;
    this.setupTerminal = undefined;
    void this.checkSetup(true); // Terminal geschlossen → sofort prüfen, danach nicht weiter warten
  }

  dispose(): void {
    this.disposed = true;
    this.loginCancelled = true;
    if (this.setupTimer) { clearInterval(this.setupTimer); this.setupTimer = undefined; }
    this.setupWaiting = undefined;
    this.setupJob?.cancel();
    const term = this.setupTerminal;
    this.setupTerminal = undefined;
    term?.dispose();
  }

  /** Anmeldewege, die agy anbietet – ohne API-Schlüssel (dafür bräuchte es eine Eingabe, die ACP nicht vorsieht). */
  private authMethods(): AuthMethodInfo[] | undefined {
    const list = this.deps.currentConn()?.initialized?.authMethods as AuthMethodInfo[] | undefined;
    return list?.filter((m) => m && m.id && !/api[-_]?key/i.test(m.id)).map((m) => ({ id: m.id, name: m.name, description: m.description }));
  }
}
