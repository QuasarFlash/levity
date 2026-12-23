// Ein Chat-Tab im Editorbereich = eine agy-Sitzung.
import * as vscode from "vscode";
import fs from "node:fs";
import nodePath from "node:path";
import type { ChatToHost, ConfigOption, EditorContext, HostToChat, Mention, PermissionOption, PromptExtras, ProviderId, SavedPrompt, SessionUpdate, StudioFocus, SubagentModel, ToolCall, UsageGroup } from "../shared/protocol";
import { commandLogMarkdown, recordCommand, type CommandEntry } from "../shared/commandLog";
import { isSubagentModel } from "../shared/restart";
import { webviewHtml } from "./webviewHtml";
import { baseName, isMarkdownPath, normalizeAgyPath, parseFileLink, pathKey } from "../util/paths";
import { isSafeExternalUrl, isUncPath } from "../util/security";
import type { DiffContentProvider } from "../editor/diff";
import { ChangeTracker, canonicalPath, readSnapshot, restoreFile, type RecordedChange } from "../editor/changes";
import { tr, uiLanguage } from "../l10n";
import { TurnActivity } from "../shared/fallback";
import { GeminiHandoff } from "./geminiHandoff";

const FILE_EXCLUDES = "**/{node_modules,.git,dist,out,build,.next,.venv,__pycache__}/**";

/** Dateien für das @-Menü: zuerst offene Editoren, dann Treffer aus dem Arbeitsbereich. */
async function findFiles(query: string): Promise<Mention[]> {
  const q = query.toLowerCase();
  const out = new Map<string, Mention>();
  const add = (uri: vscode.Uri) => {
    if (uri.scheme !== "file") return;
    const rel = vscode.workspace.asRelativePath(uri, false);
    if (!q || rel.toLowerCase().includes(q)) out.set(uri.fsPath, { rel, path: uri.fsPath });
  };
  for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
    const input = tab.input as { uri?: vscode.Uri } | undefined;
    if (input?.uri) add(input.uri);
  }
  if (vscode.workspace.workspaceFolders?.length) {
    const glob = q ? `**/*${query.replace(/[{}[\]*?]/g, "")}*` : "**/*";
    for (const uri of await vscode.workspace.findFiles(glob, FILE_EXCLUDES, 60)) add(uri);
    if (q && out.size < 10) {
      // Treffer im Ordnerpfad (z. B. "src/vi")
      for (const uri of await vscode.workspace.findFiles(`**/*${query.replace(/[{}[\]*?]/g, "")}*/**`, FILE_EXCLUDES, 40)) add(uri);
    }
  }
  return [...out.values()]
    .sort((a, b) => {
      const an = a.rel.slice(a.rel.lastIndexOf("/") + 1).toLowerCase().startsWith(q) ? 0 : 1;
      const bn = b.rel.slice(b.rel.lastIndexOf("/") + 1).toLowerCase().startsWith(q) ? 0 : 1;
      return an - bn || a.rel.length - b.rel.length;
    })
    .slice(0, 12);
}

/** So viele Antworten mit Dateiänderungen bleiben rückgängig zu machen. */
const MAX_CHANGE_SETS = 30;
/** Obergrenze für Befehlsprotokoll-Einträge je Chat-Tab. */
const MAX_COMMANDS = 250;

export interface ChatPanelHost {
  prompt(panel: ChatPanel, text: string, mentions?: Mention[], extras?: PromptExtras): Promise<boolean | void>;
  cancel(panel: ChatPanel): void;
  setConfig(panel: ChatPanel, configId: string, value: string): Promise<void>;
  disposed(panel: ChatPanel): void;
  openAgentMap(panel: ChatPanel): void;
  restartSubagent(panel: ChatPanel, agentId: string, model: SubagentModel): Promise<void>;
  forkSession(panel: ChatPanel, promptText?: string): Promise<void>;
  editorContext(): EditorContext | null;
  quotaGroups(provider?: ProviderId): UsageGroup[] | undefined;
  loadUsage(provider?: ProviderId): Promise<{ groups?: UsageGroup[]; error?: string }>;
  continueInClaude(panel: ChatPanel, pendingPrompt?: string, recentContext?: string): Promise<void>;
  savedPrompts(): SavedPrompt[];
  savePrompt(text: string): Promise<void>;
  deletePrompt(id: string): Promise<void>;
  accent(): { brand: string; brand2: string };
  notify(panel: ChatPanel, message: string, soundKind?: "done" | "approval"): void;
  onPanelStatusChange(): void;
  diff: DiffContentProvider;
  /** Nach einer Antwort: von agy geänderte Dateien (für die Randmarkierung). */
  agentChanged(changes: RecordedChange[], title: string): void;
  queueForQuota(panel: ChatPanel, text: string, mentions?: Mention[], extras?: PromptExtras): void;
  cancelQuotaWait(panel: ChatPanel): void;
  openReplay(panel: ChatPanel): Promise<void>;
  reconnect(panel: ChatPanel): Promise<void>;
  dismissSupportBanner(): void;
  openStudio(focus?: StudioFocus): void;
  recordHandoffCopied(tokens: number): void;
  recordHandoffAnswered(): void;
  dailyGuardState(): { usedPct: number; limitPct: number };
  ecoSettings(): { compactHintTokens: number; claudeCacheTtlMs: number; ecoContext: boolean };
  defaultConfigs(provider: ProviderId): Record<string, string>;
  setDefaultConfig(panel: ChatPanel, configId: string, value: string, category?: string): Promise<void>;
}

type PermissionResult = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };

export class ChatPanel {
  readonly panel: vscode.WebviewPanel;
  readonly provider: ProviderId;
  sessionId: string | null = null;
  title: string;
  busy = false;
  lastError = false;
  turnSeq = 0;
  /** Titel ist noch der Platzhalter „Neue Sitzung“ – die erste Nachricht liefert einen vorläufigen. */
  autoTitle = false;
  get waitingApproval(): boolean { return this.permissions.size > 0; }
  configOptions: ConfigOption[] = [];
  /** Slash-Befehle, die der Anbieter selbst kennt. */
  nativeCommands: ReadonlySet<string> = new Set();
  /** Was agy im laufenden Sendeversuch schon getan hat (für das Ausweichen bei leerem Kontingent). */
  readonly activity = new TurnActivity();
  /** Abbrechen wurde angefordert: nach einem Kontingent-Wechsel darf dann kein Prompt mehr rausgehen. */
  cancelRequested = false;
  private ready = false;
  private closed = false; // Fenster geschlossen: nichts mehr senden
  get isClosed(): boolean { return this.closed; }
  private queue: HostToChat[] = [];
  private permissionSeq = 1;
  private static seq = 0;
  private readonly uid = ++ChatPanel.seq; // für die Zuordnung von Vergleichsansichten
  private permissions = new Map<number, (r: PermissionResult) => void>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changes = new ChangeTracker();
  private changeSets = new Map<string, Map<string, RecordedChange>>();
  private undoneKeys = new Map<string, Set<string>>();
  private proposedFiles = new Set<string>(); // in dieser Antwort schon als Vorschlag im Editor gezeigt
  private readonly commands = new Map<string, CommandEntry>();
  /** Sitzung hat schon einen gespeicherten Verlauf (sonst lässt sie sich nach einem Neustart nicht laden). */
  hasHistory: boolean;
  /** Sitzung, die beim Öffnen nicht geladen werden konnte (für den nächsten Versuch). */
  pendingSessionId?: string;
  private geminiHandoff?: GeminiHandoff;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly host: ChatPanelHost,
    title: string,
    private readonly resumed: boolean,
    provider: ProviderId = "agy",
    /** Nach einem Neuladen von VS Code: der wiederhergestellte Tab. */
    restored?: vscode.WebviewPanel,
  ) {
    this.provider = provider;
    this.hasHistory = resumed;
    this.title = title;
    const options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist", "webview")] };
    this.panel = restored ?? vscode.window.createWebviewPanel("levity.chat", title, vscode.ViewColumn.Active, { ...options, retainContextWhenHidden: true });
    if (restored) { restored.webview.options = options; restored.title = title; }
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
    this.panel.webview.html = webviewHtml(this.panel.webview, extensionUri, "chat", title, resumed ? tr("Loading conversation…") : undefined);
    this.panel.webview.onDidReceiveMessage((m: unknown) => {
      void this.onMessage(m as ChatToHost).catch((e) => {
        this.post({ type: "error", message: String((e as Error)?.message ?? e) });
      });
    }, null, this.disposables);
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  post(msg: HostToChat): void {
    if (this.closed) return;
    if (!this.ready) { this.queue.push(msg); return; }
    try { void this.panel.webview.postMessage(msg).then(undefined, () => {}); } catch { /* Fenster gerade geschlossen */ }
  }

  attachSession(sessionId: string, configOptions: ConfigOption[]): void {
    this.sessionId = sessionId;
    this.configOptions = configOptions;
    this.post({ type: "session", sessionId, configOptions });
  }

  setTitle(title: string): void {
    this.autoTitle = false;
    const changed = this.title !== title;
    this.title = title;
    this.panel.title = title;
    if (changed) this.post({ type: "update", update: { sessionUpdate: "session_info_update", title } });
  }

  onUpdate(update: SessionUpdate): void {
    if (update.sessionUpdate === "config_option_update") {
      const next = (update as { configOptions?: ConfigOption[] }).configOptions;
      if (Array.isArray(next)) this.configOptions = next;
    } else if (update.sessionUpdate === "current_mode_update") {
      const mode = String((update as { currentModeId?: string }).currentModeId ?? "");
      if (mode) this.configOptions = this.configOptions.map((o) => (o.id === "mode" || o.category === "mode") ? { ...o, currentValue: mode } : o);
    }
    if (update.sessionUpdate === "available_commands_update") {
      const list = (update as { availableCommands?: { name?: unknown }[] }).availableCommands;
      if (Array.isArray(list)) this.nativeCommands = new Set(list.map((c) => String(c?.name ?? "")));
    }
    if (this.busy) {
      this.changes.observe(update); // nur eigene Antworten, nicht das Wiederladen
      this.activity.observe(update as { sessionUpdate?: string; content?: unknown });
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      recordCommand(this.commands, update as unknown as ToolCall);
      while (this.commands.size > MAX_COMMANDS) this.commands.delete(this.commands.keys().next().value!);
    }
    this.post({ type: "update", update });
  }

  /** Antwort beginnt: Änderungsverfolgung frisch starten. */
  beginTurn(): void {
    this.turnSeq++;
    this.changes.finish(() => ""); // Reste verwerfen
    this.proposedFiles.clear();
  }

  /** Antwort endet: geänderte Dateien als Karte zeigen. */
  endTurn(): void {
    const res = this.changes.finish((f) => vscode.workspace.asRelativePath(f, false));
    if (!res) return;
    this.changeSets.set(res.set.id, res.records);
    // Nur die letzten Antworten behalten: ältere Karten lassen sich dann nicht mehr rückgängig machen
    while (this.changeSets.size > MAX_CHANGE_SETS) {
      const oldest = this.changeSets.keys().next().value!;
      this.changeSets.delete(oldest);
      this.undoneKeys.delete(oldest);
    }
    this.post({ type: "changes", set: res.set });
    this.host.agentChanged([...res.records.values()], this.title);
    if (vscode.workspace.getConfiguration("levity").get<boolean>("openDiffOnEdit", false)) void this.openAppliedDiffs(res.set.id);
  }

  /** Einstellung „openDiffOnEdit“: ohne Rückfrage geschriebene Dateien nebeneinander zeigen, mit „Rückgängig“. */
  private async openAppliedDiffs(setId: string): Promise<void> {
    const recs = [...(this.changeSets.get(setId)?.values() ?? [])]
      .filter((r) => r.before !== undefined && r.after !== undefined && r.after !== null && !this.proposedFiles.has(pathKey(r.file)))
      .slice(0, 5); // bei vielen Dateien reicht die Karte im Chat
    for (const r of recs) {
      await this.host.diff.showApplied(r.file, r.before as string | null, r.after as string, this.panel.viewColumn,
        () => this.undoChanges(setId, [r.file]), this.uid);
    }
  }

  private async showChange(setId: string, file: string): Promise<void> {
    const rec = this.changeSets.get(setId)?.get(pathKey(file));
    if (!rec) return;
    await this.host.diff.show(rec.file, rec.before ?? null, rec.after ?? "");
  }

  private async undoChanges(setId: string, paths?: string[]): Promise<boolean> {
    const set = this.changeSets.get(setId);
    if (!set) { void vscode.window.showInformationMessage(tr("This change is too old to undo here.")); return false; }
    const keys = paths ? paths.map(pathKey) : [...set.keys()];
    const recs = keys.map((k) => set.get(k)).filter((r): r is RecordedChange => !!r && r.before !== undefined);
    if (!recs.length) return false;
    // Seitdem erneut geändert? Dann ausdrücklich warnen.
    const changedSince = recs.filter((r) => readSnapshot(r.file) !== r.after).map((r) => baseName(r.file));
    const ok = tr("Undo");
    const detail = [
      recs.map((r) => `• ${vscode.workspace.asRelativePath(r.file, false)}`).join("\n"),
      changedSince.length ? tr("Changed again since then and will be overwritten: {0}", changedSince.join(", ")) : "",
    ].filter(Boolean).join("\n\n");
    const answer = await vscode.window.showWarningMessage(
      recs.length === 1
        ? tr("Undo the changes to {0}?", baseName(recs[0].file))
        : tr("Undo the changes to {0} files?", recs.length),
      { modal: true, detail }, ok);
    if (answer !== ok) return false;
    const done: string[] = [];
    for (const r of recs) {
      try {
        restoreFile(r.file, r.before as string | null, r.encoding);
        done.push(r.file);
      } catch (e) {
        void vscode.window.showErrorMessage(tr("Could not restore {0}: {1}", baseName(r.file), String((e as Error)?.message ?? e)));
      }
    }
    if (done.length) {
      const setUndone = this.undoneKeys.get(setId) ?? new Set<string>();
      for (const f of done) setUndone.add(pathKey(f));
      this.undoneKeys.set(setId, setUndone);
      this.post({ type: "changesUndone", setId, paths: done });
    }
    return done.length === recs.length;
  }

  /** Checkpoint vor einer früheren Nachricht wiederherstellen (alle Änderungssätze ab diesem Punkt rückwärts). */
  private async restoreCheckpoint(setIds: string[], promptPreview?: string): Promise<void> {
    const validIds = setIds.filter((id) => this.changeSets.has(id));
    if (!validIds.length) {
      void vscode.window.showInformationMessage(tr("No file changes to restore from this checkpoint."));
      return;
    }
    const missingOlder = validIds.length < setIds.length;
    // Rückwärts durchgehen (neueste → älteste), damit jede Datei den Stand VOR dem frühesten noch aktiven Satz bekommt
    const earliest = new Map<string, { file: string; before: string | null; encoding: RecordedChange["encoding"]; latestAfter: string | null | undefined; setIds: string[] }>();
    for (let i = validIds.length - 1; i >= 0; i--) {
      const id = validIds[i];
      const set = this.changeSets.get(id)!;
      const alreadyUndone = this.undoneKeys.get(id);
      for (const [key, rec] of set) {
        if (rec.before === undefined || alreadyUndone?.has(key)) continue;
        const cur = earliest.get(key);
        if (!cur) {
          earliest.set(key, { file: rec.file, before: rec.before, encoding: rec.encoding, latestAfter: rec.after, setIds: [id] });
        } else {
          cur.before = rec.before;
          cur.encoding = rec.encoding;
          cur.setIds.push(id);
        }
      }
    }
    const entries = [...earliest.values()];
    if (!entries.length) {
      void vscode.window.showInformationMessage(tr("No file changes to restore from this checkpoint."));
      return;
    }
    const changedSince = entries.filter((e) => readSnapshot(e.file) !== e.latestAfter).map((e) => baseName(e.file));
    const ok = tr("Restore checkpoint");
    const detail = [
      promptPreview ? `"${promptPreview.slice(0, 120)}"` : "",
      missingOlder ? tr("Older snapshots from this session were already evicted; only the most recent changes can be restored.") : "",
      entries.map((e) => `• ${vscode.workspace.asRelativePath(e.file, false)}`).join("\n"),
      changedSince.length ? tr("Changed again since then and will be overwritten: {0}", changedSince.join(", ")) : "",
    ].filter(Boolean).join("\n\n");
    const answer = await vscode.window.showWarningMessage(
      tr("Restore {0} files to before this prompt?", entries.length),
      { modal: true, detail },
      ok,
    );
    if (answer !== ok) return;
    const undoneBySet = new Map<string, string[]>();
    let restoredCount = 0;
    for (const e of entries) {
      try {
        restoreFile(e.file, e.before, e.encoding);
        restoredCount++;
        const k = pathKey(e.file);
        for (const sid of e.setIds) {
          const list = undoneBySet.get(sid) ?? [];
          list.push(e.file);
          undoneBySet.set(sid, list);
          const su = this.undoneKeys.get(sid) ?? new Set<string>();
          su.add(k);
          this.undoneKeys.set(sid, su);
        }
      } catch (err) {
        void vscode.window.showErrorMessage(tr("Could not restore {0}: {1}", baseName(e.file), String((err as Error)?.message ?? err)));
      }
    }
    for (const [sid, paths] of undoneBySet) {
      this.post({ type: "changesUndone", setId: sid, paths });
    }
    if (restoredCount > 0) {
      void vscode.window.setStatusBarMessage(tr("Checkpoint restored ({0} files)", restoredCount), 3500);
    }
  }

  /** Vom Agenten angefragte Erlaubnis → Karte im Chat, Antwort abwarten. */
  requestPermission(toolCall: ToolCall, options: PermissionOption[]): Promise<PermissionResult> {
    const requestId = this.permissionSeq++;
    this.post({ type: "permission", requestId, toolCall, options });
    if (!this.panel.visible) this.panel.reveal(undefined, true);
    if (!vscode.window.state.focused || !this.panel.visible) {
      this.host.notify(this, this.provider === "claude"
        ? tr("Claude needs your permission in \"{0}\".", this.title)
        : tr("Antigravity needs your permission in \"{0}\".", this.title), "approval");
    } else if (vscode.workspace.getConfiguration("levity").get<boolean>("notificationSound", false)) {
      this.post({ type: "sound", kind: "approval" });
    }
    const result = new Promise<PermissionResult>((resolve) => this.permissions.set(requestId, resolve));
    this.host.onPanelStatusChange();
    // Wie in Claude Code: Änderungen gleich nebeneinander zeigen, Entscheidung auch direkt im Editor
    const diffs = (toolCall.content ?? []).filter((c) => c.type === "diff") as { path: string; oldText?: string | null; newText: string }[];
    if (diffs.length && vscode.workspace.getConfiguration("levity").get<boolean>("openDiffOnEdit", false)) {
      for (const d of diffs) this.proposedFiles.add(pathKey(canonicalPath(normalizeAgyPath(d.path))));
      void this.host.diff.propose(this.proposalKey(requestId), diffs, this.panel.viewColumn, (accept) => {
        const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind.startsWith("allow"));
        const reject = options.find((o) => o.kind === "reject_once") ?? options.find((o) => !o.kind.startsWith("allow"));
        const opt = accept ? allow : reject;
        this.resolvePermission(requestId, opt?.optionId ?? null);
      });
    }
    return result;
  }

  private proposalKey(requestId: number): string { return `${this.uid}:${requestId}`; }

  private resolvePermission(requestId: number, optionId: string | null): void {
    this.host.diff.closeProposal(this.proposalKey(requestId));
    const resolve = this.permissions.get(requestId);
    if (!resolve) return;
    this.permissions.delete(requestId);
    resolve(optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
    this.post({ type: "permissionResolved", requestId, choice: optionId ?? "cancelled" });
    this.host.onPanelStatusChange();
  }

  cancelPendingPermissions(): void {
    for (const id of [...this.permissions.keys()]) this.resolvePermission(id, null);
  }

  reveal(): void { this.panel.reveal(); }

  /** Befehlsprotokoll als Markdown-Dokument öffnen. */
  async showCommandLog(): Promise<void> {
    const md = commandLogMarkdown(this.title, [...this.commands.values()].sort((a, b) => a.at - b.at), {
      heading: tr("Command log"),
      empty: tr("No commands have run in this session yet."),
      exit: tr("exit code"),
      failed: tr("failed"),
    });
    const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: md });
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  }

  /** Verlauf als Markdown speichern (die Webview baut den Text). */
  requestExport(): void {
    this.reveal();
    this.post({ type: "requestExport" });
  }

  private async saveMarkdown(markdown: string): Promise<void> {
    const safe = this.title.replace(/[\\/:*?"<>|]+/g, "-").trim() || "levity-chat";
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: folder ? vscode.Uri.joinPath(folder, `${safe}.md`) : undefined,
      filters: { Markdown: ["md"] },
      saveLabel: tr("Export"),
    });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, Buffer.from(markdown, "utf8"));
    const open = tr("Open");
    if (await vscode.window.showInformationMessage(tr("Chat exported to {0}", vscode.workspace.asRelativePath(uri, false)), open) === open) {
      await vscode.window.showTextDocument(uri);
    }
  }

  insertText(text: string, mentions?: Mention[]): void {
    this.reveal();
    this.post({ type: "insertText", text, mentions });
  }

  private async onMessage(m: ChatToHost): Promise<void> {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    switch (m.type) {
      case "ready":
        this.ready = true;
        void this.panel.webview.postMessage({
          type: "init",
          init: {
            sessionId: this.sessionId,
            title: this.title,
            configOptions: this.configOptions,
            locale: uiLanguage(),
            resumed: this.resumed,
            workspace: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
            notificationSound: vscode.workspace.getConfiguration("levity").get<boolean>("notificationSound", false),
            provider: this.provider,
          },
        } satisfies HostToChat);
        for (const q of this.queue.splice(0)) void this.panel.webview.postMessage(q);
        this.post({ type: "editorContext", ctx: this.host.editorContext() });
        { const groups = this.host.quotaGroups(this.provider); if (groups) this.post({ type: "quota", groups }); }
        this.post({ type: "prompts", list: this.host.savedPrompts() });
        this.post({ type: "theme", ...this.host.accent() });
        this.post({ type: "dailyGuard", ...this.host.dailyGuardState() });
        this.post({ type: "ecoSettings", ...this.host.ecoSettings() });
        this.post({ type: "defaultConfigs", defaults: this.host.defaultConfigs(this.provider) });
        break;
      case "exportMarkdown":
        await this.saveMarkdown(m.markdown);
        break;
      case "savePrompt":
        await this.host.savePrompt(m.text);
        break;
      case "deletePrompt":
        await this.host.deletePrompt(m.id);
        break;
      case "showCommandLog":
        await this.showCommandLog();
        break;
      case "reconnect":
        await this.host.reconnect(this);
        break;
      case "dismissSupport":
        this.host.dismissSupportBanner();
        break;
      case "openSponsor":
        await vscode.commands.executeCommand("levity.sponsor");
        break;
      case "openStudio":
        this.host.openStudio(m.focus);
        break;
      case "runCommand":
        switch (m.command) {
          case "levity.openSettings": await vscode.commands.executeCommand("workbench.action.openSettings", "levity"); break;
          case "levity.showUsage": this.post({ type: "quotaCard", ...(await this.host.loadUsage(this.provider)) }); break;
          case "levity.setupClaudeKey": case "levity.setupGeminiReserve": case "levity.newSession": case "levity.newClaudeSession": case "levity.manageMcp": case "levity.openCatalog": case "levity.whatsNew": case "levity.login": case "levity.refresh": case "levity.switchAccount": case "levity.openAnalytics":
            await vscode.commands.executeCommand(m.command);
            break;
        }
        break;
      case "prompt":
        if (m.switchModel) await this.host.setConfig(this, m.switchModel.configId, m.switchModel.value);
        await this.host.prompt(this, m.text, m.mentions, m.extras);
        break;
      case "showChange":
        await this.showChange(m.setId, m.path);
        break;
      case "undoChanges":
        await this.undoChanges(m.setId, m.paths);
        break;
      case "restoreCheckpoint":
        if (Array.isArray(m.setIds)) await this.restoreCheckpoint(m.setIds, m.promptPreview);
        break;
      case "forkSession":
        await this.host.forkSession(this, typeof m.promptText === "string" ? m.promptText : undefined);
        break;
      case "copyPrSummary":
        if (typeof m.markdown === "string") {
          await vscode.env.clipboard.writeText(m.markdown);
          void vscode.window.setStatusBarMessage(tr("PR summary copied to clipboard"), 3000);
        }
        break;
      case "findFiles":
        this.post({ type: "files", requestId: m.requestId, files: await findFiles(m.query) });
        break;
      case "cancel":
        this.host.cancel(this);
        break;
      case "queueForQuota":
        this.host.queueForQuota(this, m.text, m.mentions, m.extras);
        break;
      case "cancelQuotaWait":
        this.host.cancelQuotaWait(this);
        break;
      case "openReplay":
        await this.host.openReplay(this);
        break;
      case "permissionResponse":
        this.resolvePermission(m.requestId, m.optionId);
        break;
      case "setConfig":
        await this.host.setConfig(this, m.configId, m.value);
        break;
      case "setDefaultConfig":
        if (typeof m.configId === "string" && typeof m.value === "string") {
          await this.host.setDefaultConfig(this, m.configId, m.value, typeof m.category === "string" ? m.category : undefined);
        }
        break;
      case "openLink":
        await this.openLink(m.href, { basePath: m.basePath, forceEditor: m.forceEditor });
        break;
      case "openUrl":
        if (isSafeExternalUrl(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
      case "copy":
        await vscode.env.clipboard.writeText(m.text);
        break;
      case "showDiff":
        await this.host.diff.show(m.path, m.oldText, m.newText, m.applied);
        break;
      case "openAgentMap":
        this.host.openAgentMap(this);
        break;
      case "openDefinition":
        await this.openLink(m.path, { forceEditor: true });
        break;
      case "restartSubagent":
        if (isSubagentModel(m.model)) await this.host.restartSubagent(this, m.agentId, m.model);
        break;
      // Gemini-Übergabe: läuft ganz ohne agy (src/handoff, src/views/geminiHandoff.ts)
      case "handoffPrepare": case "handoffUpdate": case "handoffCopy": case "handoffRecopy":
      case "handoffPreviewRaw": case "handoffPaste": case "handoffNeed":
      case "handoffApply": case "handoffApplyAll": case "handoffUndoAll": case "handoffNotebookStatus": case "handoffNotebookExport": case "handoffNotebookReveal":
      case "handoffToAgy": case "handoffToAgyRaw": case "handoffSuggestAgents": case "handoffOpenExternal":
        await this.handoff().handle(m);
        break;
      case "continueInClaude":
        await this.host.continueInClaude(this, m.pendingPrompt, m.recentContext);
        break;
    }
  }

  private handoff(): GeminiHandoff {
    this.geminiHandoff ??= new GeminiHandoff({
      post: (msg) => this.post(msg),
      insertText: (text) => this.insertText(text),
      editorContext: () => this.host.editorContext(),
      viewColumn: () => this.panel.viewColumn,
      uid: this.uid,
      onCopied: (tokens) => this.host.recordHandoffCopied(tokens),
      onAnswered: () => this.host.recordHandoffAnswered(),
    }, this.host.diff);
    return this.geminiHandoff;
  }

  /** Befehl levity.sendToGemini: das Eingabefeld gibt seinen Text an die Übergabe. */
  requestHandoff(): void {
    this.reveal();
    this.post({ type: "handoffRequest" });
  }

  openLinkPublic(href: string): Promise<void> { return this.openLink(href, { forceEditor: true }); }

  private async openLink(href: string, opts?: { basePath?: string; forceEditor?: boolean }): Promise<void> {
    if (typeof href !== "string" || !href.trim()) return;
    // Mindestens 2 Zeichen vor ":", damit Windows-Laufwerksbuchstaben (C:\..., D:/...) nicht als URL-Schema gelten
    if (/^[a-z][a-z0-9+.-]+:/i.test(href) && !/^file:/i.test(href)) {
      if (isSafeExternalUrl(href)) await vscode.env.openExternal(vscode.Uri.parse(href));
      else void vscode.window.showWarningMessage(tr("Blocked unsafe link: {0}", href));
      return;
    }
    if (isUncPath(href)) {
      void vscode.window.showWarningMessage(tr("Blocked network path: {0}", href));
      return;
    }
    const { path: parsedPath, line } = parseFileLink(href);
    if (isUncPath(parsedPath)) {
      void vscode.window.showWarningMessage(tr("Blocked network path: {0}", parsedPath));
      return;
    }
    let resolved = parsedPath;
    if (!nodePath.isAbsolute(resolved) && !/^[A-Za-z]:[\\/]/.test(resolved)) {
      let found: string | undefined;
      if (opts?.basePath && !isUncPath(opts.basePath)) {
        const relToDoc = nodePath.resolve(nodePath.dirname(opts.basePath), resolved);
        if (fs.existsSync(relToDoc)) found = relToDoc;
      }
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (!found) found = folders.map((f) => nodePath.resolve(f.uri.fsPath, resolved)).find((p) => fs.existsSync(p));
      if (found) resolved = found;
      else if (folders[0]) resolved = nodePath.resolve(folders[0].uri.fsPath, resolved);
    }
    if (isUncPath(resolved)) {
      void vscode.window.showWarningMessage(tr("Blocked network path: {0}", resolved));
      return;
    }
    // Markdown-Dateien direkt als formatiertes Lese-Overlay im Chat öffnen (kein neuer Editor-Tab mit MD-Quellcode)
    if (!opts?.forceEditor && isMarkdownPath(resolved)) {
      try {
        const stat = await fs.promises.stat(resolved);
        if (stat.isFile() && stat.size <= 1_500_000) {
          const content = await fs.promises.readFile(resolved, "utf8");
          const uri = vscode.Uri.file(resolved);
          const inWorkspace = !!vscode.workspace.getWorkspaceFolder(uri);
          const rel = inWorkspace ? vscode.workspace.asRelativePath(uri, false) : resolved;
          this.post({
            type: "openMarkdownOverlay",
            doc: { path: resolved, title: baseName(resolved), rel, content, line },
          });
          return;
        }
      } catch {
        // Datei fehlt oder nicht lesbar → normaler Fehlerpfad unten
      }
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
      const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true });
      if (line) {
        const pos = new vscode.Position(Math.max(0, line - 1), 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    } catch {
      void vscode.window.showWarningMessage(tr("Could not open {0}", resolved));
    }
  }

  private dispose(): void {
    this.closed = true;
    // Abmelden beim Host darf nie ausfallen – sonst bleibt ein totes Panel zurück, an das weiter gesendet wird
    try {
      this.cancelPendingPermissions();
      this.host.diff.clearOwner(this.uid);
    }
    finally {
      this.host.disposed(this);
      for (const d of this.disposables) d.dispose();
    }
  }
}
