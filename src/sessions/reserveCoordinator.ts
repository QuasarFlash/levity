// Domänen-Service für die Gemini-Reserve (Stufe 2): Lebenszyklus, Umzug, Übergabe-Notiz, Token-Limit und API-Schlüssel.
import * as vscode from "vscode";
import * as os from "node:os";
import * as path from "node:path";
import type { AcpConnection } from "../agy/acpConnection";
import { checkGeminiKey } from "../agy/keyCheck";
import { GeminiReserve, ReserveAbort } from "../features/geminiReserve";
import type { FallbackReserve } from "../features/quotaFallback";
import { tr } from "../l10n";
import type { ConfigOption, ReserveInfo, ReserveState } from "../shared/protocol";
import { addTokens, isKeyRejected, mergeReserveConfig, ReserveJournal, tokensThisMonth, type MonthlyTokens } from "../shared/reserve";
import type { ChatPanel } from "../views/chatPanel";

const RESERVE_KEY_SECRET = "levity.geminiReserveKey";
const RESERVE_TOKENS_KEY = "levity.geminiReserveTokens";
const RESERVE_HANDOVER_KEY = "levity.geminiReserveHandovers";
const AI_STUDIO_URL = "https://aistudio.google.com/apikey";

const modelOptOf = (opts: ConfigOption[]) => opts.find((o) => o.id === "model" || o.category === "model");
const optOf = (opts: ConfigOption[], id: string) => opts.find((o) => o.id === id || o.category === id);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Wartet in kurzen Schritten auf eine Bedingung, höchstens `timeoutMs` lang. */
export function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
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

export interface ReserveCoordinatorDeps {
  context: vscode.ExtensionContext;
  output: vscode.LogOutputChannel;
  currentAgy(): { path: string } | undefined;
  workspaceCwd(): string | undefined;
  sessionCwd(sessionId: string): string;
  mainConnection(): Promise<AcpConnection>;
  wishFor(panel: ChatPanel): { model?: string; thought?: string } | undefined;
  copyWish(from: ChatPanel, to: ChatPanel): void;
  onClientRequest(method: string, params: unknown): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
  createPanel(title: string, reveal: boolean): ChatPanel;
  registerPanel(sessionId: string, panel: ChatPanel): void;
  cancelPanel(panel: ChatPanel): void;
  pushFallback(panel: ChatPanel): void;
  pushFallbackAll(): void;
  onChange(): void;
}

export class ReserveCoordinator implements vscode.Disposable {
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
  private readonly secretSub: vscode.Disposable;
  private disposed = false;

  constructor(private readonly deps: ReserveCoordinatorDeps) {
    this.reserve = new GeminiReserve({
      agy: () => deps.currentAgy(),
      realHome: os.homedir(),
      reserveHome: path.join(deps.context.globalStorageUri.fsPath, "gemini-reserve-home"),
      cwd: () => deps.workspaceCwd(),
      key: () => Promise.resolve(deps.context.secrets.get(RESERVE_KEY_SECRET)),
      clientVersion: String(deps.context.extension.packageJSON.version ?? "0.0.0"),
      onClientRequest: (method, params) => deps.onClientRequest(method, params),
      onNotification: (method, params) => deps.onNotification(method, params),
      onExit: () => this.onReserveExit(),
      log: (line) => deps.output.debug(line),
    });
    void Promise.resolve(deps.context.secrets.get(RESERVE_KEY_SECRET)).then((k) => {
      if (this.disposed) return;
      this.reserveKeySet = !!k;
      this.deps.onChange();
      this.deps.pushFallbackAll();
    }, () => undefined);
    this.secretSub = deps.context.secrets.onDidChange((e) => {
      if (e.key !== RESERVE_KEY_SECRET) return;
      void Promise.resolve(deps.context.secrets.get(RESERVE_KEY_SECRET)).then((k) => {
        if (this.disposed) return;
        this.reserveKeySet = !!k;
        this.deps.onChange();
        this.deps.pushFallbackAll();
      }, () => undefined);
    });
  }

  /** Adapter für `QuotaFallback`, der Stufe-2-Entscheidungen an diesen Koordinator bindet. */
  fallbackAdapter(): FallbackReserve {
    return {
      ready: () => this.ready(),
      active: (t) => this.reservePanels.has(t as ChatPanel),
      canLeave: (t) => { const id = (t as ChatPanel).sessionId; return !id || !this.reserve.runningSubagents(id); },
      enter: (t) => this.enter(t as ChatPanel),
      leave: (t) => this.leave(t as ChatPanel),
      failed: (_t, msg) => this.failed(msg),
    };
  }

  get running(): boolean { return !!this.reserve.current; }
  isInReserve(panel: ChatPanel): boolean { return this.reservePanels.has(panel); }
  isMuted(sessionId: string): boolean { return this.muted.has(sessionId); }
  supportsModel(value: string): boolean { return (this.reserve.models ?? []).includes(value); }

  clearMainOpened(): void { this.mainOpened.clear(); }
  recordMainOpened(sessionId: string): void { this.mainOpened.add(sessionId); }
  hasMainOpened(sessionId: string): boolean { return this.mainOpened.has(sessionId); }

  /** Verbindung des Prozesses, in dem dieser Chat gerade läuft (Reserve-Chats nach einem Prozessende neu laden). */
  async sessionConn(panel: ChatPanel): Promise<AcpConnection> {
    const rs = this.reservePanels.get(panel);
    if (!rs) return this.deps.mainConnection();
    const conn = await this.reserve.connection();
    const id = panel.sessionId;
    if (id && !this.reserve.hasSession(id)) {
      this.muted.add(id);
      try {
        const opts = await this.reserve.reload({
          sessionId: id,
          cwd: this.deps.sessionCwd(id),
          mode: optOf(panel.configOptions, "mode")?.currentValue,
          wishModel: modelOptOf(panel.configOptions)?.currentValue,
          wishThought: optOf(panel.configOptions, "thought_level")?.currentValue,
          preferred: vscode.workspace.getConfiguration("levity").get<string>("fallbackModel") || undefined,
        });
        if (opts.length) panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: mergeReserveConfig(rs.aboConfig, opts) });
      } catch (e) {
        // Nicht wieder ladbar (z. B. Modus fehlt): zurück ins Abo, damit der Chat bedienbar bleibt
        this.deps.output.warn(`[reserve] reload failed: ${this.reserve.redact(errorText(e))}`);
        await this.leave(panel);
        throw e;
      } finally {
        this.muted.delete(id);
      }
    }
    return conn;
  }

  /** configOptions für die Anzeige: in der Reserve mit der Modellliste des Abos. */
  forPanel(panel: ChatPanel, opts: ConfigOption[]): ConfigOption[] {
    const rs = this.reservePanels.get(panel);
    return rs ? mergeReserveConfig(rs.aboConfig, opts) : opts;
  }

  observeUpdate(panel: ChatPanel, update: any): any {
    const rs = this.reservePanels.get(panel);
    if (!rs) return update;
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      update = { ...update, configOptions: mergeReserveConfig(rs.aboConfig, update.configOptions) };
    }
    if (panel.busy) rs.journal.observe(update);
    return update;
  }

  recordPrompt(panel: ChatPanel, text: string): void {
    this.reservePanels.get(panel)?.journal.user(text);
  }

  setBusy(panel: ChatPanel, busy: boolean): void {
    if (panel.sessionId) this.reserve.setBusy(panel.sessionId, busy);
  }

  peekHandover(panel: ChatPanel): string | undefined {
    return this.reservePanels.has(panel) ? undefined : this.pendingHandover.get(panel);
  }

  consumeHandover(panel: ChatPanel): string | undefined {
    const note = this.pendingHandover.get(panel);
    if (note === undefined) return undefined;
    this.pendingHandover.delete(panel);
    return note;
  }

  loadStoredHandover(panel: ChatPanel, sessionId: string): void {
    // Teil des Chats lief zuletzt in der Reserve: Zusammenfassung mit der nächsten Nachricht weitergeben
    const note = this.deps.context.globalState.get<Record<string, string>>(RESERVE_HANDOVER_KEY, {})[sessionId];
    if (!note) return;
    this.pendingHandover.set(panel, note);
    panel.post({ type: "hint", message: tr("Part of this chat ran in the Gemini reserve. Levity passes a summary of it to agy with your next message.") });
  }

  async forgetHandover(sessionId: string): Promise<void> {
    const all = this.deps.context.globalState.get<Record<string, string>>(RESERVE_HANDOVER_KEY, {});
    if (!(sessionId in all)) return;
    const next = { ...all };
    delete next[sessionId];
    await this.deps.context.globalState.update(RESERVE_HANDOVER_KEY, next);
  }

  /** Verzweigung eines Reserve-Chats: Die Kopie entsteht in der Reserve und öffnet sich dort. */
  async openFork(origin: ChatPanel, id: string, title: string): Promise<boolean> {
    const rs = this.reservePanels.get(origin);
    if (!rs) return false;
    const panel = this.deps.createPanel(title, true);
    this.deps.registerPanel(id, panel);
    const conn = await this.reserve.connection();
    const res = await conn.request<any>("session/load", { sessionId: id, cwd: this.deps.sessionCwd(origin.sessionId ?? id), mcpServers: [] }, 120_000);
    this.reserve.adopt(id);
    this.reservePanels.set(panel, { aboConfig: rs.aboConfig, journal: rs.journal.clone() });
    panel.attachSession(id, mergeReserveConfig(rs.aboConfig, res?.configOptions ?? []));
    this.deps.copyWish(origin, panel);
    panel.post({ type: "replayDone" });
    this.deps.pushFallback(panel);
    this.deps.onChange();
    return true;
  }

  /** Befehl „Gemini-Reserve einrichten“: erklärt Kosten und Risiken, prüft den Schlüssel einmal, speichert ihn im SecretStorage. */
  async setup(): Promise<void> {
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
    await this.deps.context.secrets.store(RESERVE_KEY_SECRET, key);
    this.reserveKeySet = true;
    this.reserve.stop(); // neuer Schlüssel → neuer Prozess
    this.reserve.resume();
    this.deps.output.info(`[reserve] API key saved (${check.verdict})`);
    if (check.verdict === "ok") void vscode.window.showInformationMessage(tr("The Gemini reserve is ready. Levity uses it only when every quota of your plan is used up."));
    else void vscode.window.showWarningMessage(tr("The API key could not be checked right now ({0}). It was saved anyway – Levity will see at the first use whether it works.", check.error ?? `HTTP ${check.status}`));
    this.deps.onChange();
    this.deps.pushFallbackAll();
  }

  /** Befehl „Gemini-Reserve entfernen“: Chats zurück ins Abo, Prozess beenden, Schlüssel und Sitzungskopien löschen. */
  async remove(): Promise<void> {
    if (!this.reserveKeySet) { void vscode.window.showInformationMessage(tr("The Gemini reserve is not set up.")); return; }
    const ok = tr("Remove");
    const detail = this.reservePanels.size ? tr("{0} chats running in the reserve move back to your plan.", this.reservePanels.size) : undefined;
    if (await vscode.window.showWarningMessage(tr("Remove the Gemini reserve and delete the API key from VS Code?"), { modal: true, detail }, ok) !== ok) return;
    for (const p of [...this.reservePanels.keys()]) {
      if (p.busy) this.deps.cancelPanel(p);
      await waitFor(() => !p.busy, 10_000);
      if (!(await this.leave(p)) && p.sessionId) {
        const rs = this.reservePanels.get(p);
        if (rs) void this.storeHandover(p.sessionId, rs.journal);
        this.reservePanels.delete(p);
      }
    }
    await this.deps.context.secrets.delete(RESERVE_KEY_SECRET);
    this.reserveKeySet = false;
    await this.reserve.remove();
    this.deps.output.info("[reserve] removed");
    this.deps.onChange();
    this.deps.pushFallbackAll();
  }

  /** Reserve gerade nutzbar? (eingerichtet, agy da, keine Pause, Monatsgrenze nicht erreicht) */
  ready(): boolean {
    if (!this.reserveKeySet || !this.deps.currentAgy() || this.reserve.paused()) return false;
    const limit = this.limit();
    return !limit || this.tokens() < limit;
  }

  state(): ReserveState {
    if (!this.reserveKeySet) return "none";
    return this.ready() ? "ready" : "paused";
  }

  info(): ReserveInfo {
    const limit = this.limit();
    const tokens = this.tokens();
    const pause = this.reserve.paused();
    const paused = pause ?? (limit && tokens >= limit ? "limit" : undefined);
    return {
      state: this.state(), chats: this.reservePanels.size, tokens, limit, paused,
      pausedUntil: pause ? new Date(this.reserve.pausedUntilMs).toISOString() : undefined,
    };
  }

  countTokens(usage: { totalTokens?: number; inputTokens?: number; outputTokens?: number } | undefined): void {
    const n = usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));
    if (!n) return;
    const limit = this.limit();
    const before = this.tokens();
    void this.deps.context.globalState.update(
      RESERVE_TOKENS_KEY,
      addTokens(this.deps.context.globalState.get<MonthlyTokens>(RESERVE_TOKENS_KEY), n),
    );
    if (limit && before < limit && before + n >= limit) {
      void vscode.window.showWarningMessage(tr("The Gemini reserve reached this month's token limit ({0}). Levity stops using it until next month or until you raise levity.geminiReserve.monthlyTokenLimit.", limit.toLocaleString()));
    }
    this.deps.onChange();
  }

  /** Fehler in der Reserve: pausieren (abgelehnter Schlüssel → Hinweis in der Seitenleiste). Nie den Google-Login antasten. */
  failed(message: string): void {
    const rejected = isKeyRejected(message);
    this.reserve.pause(rejected ? "key" : "error");
    this.deps.output.warn(`[reserve] paused after error: ${this.reserve.redact(message).slice(0, 300)}`);
    this.deps.onChange();
    this.deps.pushFallbackAll();
  }

  redact(text: string): string {
    return this.reserve.redact(text);
  }

  onPanelDisposed(panel: ChatPanel): boolean {
    const rs = this.reservePanels.get(panel);
    this.pendingHandover.delete(panel);
    if (!rs) return false;
    if (panel.sessionId) {
      if (panel.busy) this.reserve.current?.notify("session/cancel", { sessionId: panel.sessionId });
      this.reservePanels.delete(panel);
      const known = this.mainOpened.has(panel.sessionId);
      if (known) void this.storeHandover(panel.sessionId, rs.journal);
      void this.reserve.release(panel.sessionId, !known);
    } else {
      this.reservePanels.delete(panel);
    }
    return true;
  }

  cancelIfReserve(panel: ChatPanel): boolean {
    if (!this.reservePanels.has(panel)) return false;
    if (panel.sessionId) this.reserve.current?.notify("session/cancel", { sessionId: panel.sessionId });
    return true;
  }

  stop(): void {
    this.reserve.stop();
  }

  dispose(): void {
    this.disposed = true;
    this.secretSub.dispose();
    for (const [p, rs] of this.reservePanels) {
      if (p.sessionId && this.mainOpened.has(p.sessionId)) void this.storeHandover(p.sessionId, rs.journal);
    }
    this.reserve.stop();
  }

  private limit(): number {
    const v = vscode.workspace.getConfiguration("levity").get<number>("geminiReserve.monthlyTokenLimit", 2_000_000);
    return typeof v === "number" && v > 0 ? v : 0;
  }

  private tokens(): number {
    return tokensThisMonth(this.deps.context.globalState.get<MonthlyTokens>(RESERVE_TOKENS_KEY));
  }

  /** Abo → Reserve. Modus zuerst, sonst Abbruch (Chat bleibt im Abo-Prozess). */
  private async enter(panel: ChatPanel): Promise<boolean> {
    const id = panel.sessionId;
    if (!id) return false;
    const aboConfig = panel.configOptions;
    const mode = optOf(aboConfig, "mode")?.currentValue;
    const wish = this.deps.wishFor(panel);
    this.muted.add(id);
    try {
      const main = await this.deps.mainConnection();
      const opts = await this.reserve.enter({
        sessionId: id, cwd: this.deps.sessionCwd(id), mode, main,
        wishModel: wish?.model ?? modelOptOf(aboConfig)?.currentValue,
        wishThought: wish?.thought ?? optOf(aboConfig, "thought_level")?.currentValue,
        preferred: vscode.workspace.getConfiguration("levity").get<string>("fallbackModel") || undefined,
      });
      this.reservePanels.set(panel, { aboConfig, journal: new ReserveJournal() });
      panel.onUpdate({ sessionUpdate: "config_option_update", configOptions: mergeReserveConfig(aboConfig, opts) });
      this.deps.output.info(`[reserve] chat ${id} moved to the Gemini reserve`);
      this.deps.onChange();
      return true;
    } catch (e) {
      const msg = this.reserve.redact(errorText(e));
      this.deps.output.warn(`[reserve] could not move chat ${id}: ${msg}`);
      if (e instanceof ReserveAbort && e.reason === "mode" && mode) {
        panel.post({ type: "hint", message: tr("The Gemini reserve has no \"{0}\" mode, so this chat stays on your plan. Choose another mode to continue in the reserve.", mode) });
      } else if (!(e instanceof ReserveAbort && e.reason === "busy")) {
        this.failed(msg);
      }
      return false;
    } finally {
      this.muted.delete(id);
      this.deps.pushFallback(panel);
    }
  }

  /** Reserve → Abo. Der Abo-Prozess bekommt eine Übergabe-Notiz, wenn er den Verlauf der Reserve nicht laden kann. */
  private async leave(panel: ChatPanel): Promise<boolean> {
    const rs = this.reservePanels.get(panel);
    const id = panel.sessionId;
    if (!rs || !id) return false;
    this.muted.add(id);
    try {
      const main = await this.deps.mainConnection();
      const mainKnows = this.mainOpened.has(id);
      const { configOptions, copiedBack } = await this.reserve.leave({
        sessionId: id, cwd: this.deps.sessionCwd(id), mode: optOf(panel.configOptions, "mode")?.currentValue, main, mainKnows,
      });
      this.reservePanels.delete(panel);
      this.mainOpened.add(id);
      panel.onUpdate({ sessionUpdate: "config_option_update", configOptions });
      const note = copiedBack ? undefined : rs.journal.handover();
      if (note) this.pendingHandover.set(panel, note);
      this.deps.output.info(`[reserve] chat ${id} is back on the plan${copiedBack ? " (history copied back)" : ""}`);
      this.deps.onChange();
      return true;
    } catch (e) {
      this.deps.output.warn(`[reserve] could not move chat ${id} back: ${this.reserve.redact(errorText(e))}`);
      return false;
    } finally {
      this.muted.delete(id);
      this.deps.pushFallback(panel);
    }
  }

  /** Reserve-Prozess beendet: nur dessen Chats abschließen; vor der nächsten Nachricht wird neu geladen. */
  private onReserveExit(): void {
    for (const p of this.reservePanels.keys()) p.cancelPendingPermissions();
    this.deps.onChange();
  }

  /** Übergabe-Notiz für eine geschlossene Sitzung aufbewahren (wird beim nächsten Öffnen weitergegeben). */
  private async storeHandover(sessionId: string, journal: ReserveJournal): Promise<void> {
    const note = journal.handover();
    if (!note) return;
    const all = { ...this.deps.context.globalState.get<Record<string, string>>(RESERVE_HANDOVER_KEY, {}) };
    all[sessionId] = note;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 30))) delete all[k];
    await this.deps.context.globalState.update(RESERVE_HANDOVER_KEY, all);
  }
}
