// Seitenleiste (Activity-Bar): Konto & Verbrauch, neue Sitzung, Sitzungsliste.
import * as vscode from "vscode";
import type { HostToSidebar, SidebarToHost } from "../shared/protocol";
import type { SessionManager } from "../sessions/manager";
import { webviewHtml } from "./webviewHtml";
import { isSafeExternalUrl, isUncPath } from "../util/security";
import { tr } from "../l10n";

export const SPONSOR_URL = "https://ko-fi.com/levity_youtscheen";
export const INSTALL_HELP_URL = "https://antigravity.google/docs/cli/install";

export class SidebarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private initialLoad = false;
  private pushTimer?: NodeJS.Timeout;
  private searchAbort?: AbortController;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly viewDisposables: vscode.Disposable[] = [];

  constructor(private readonly extensionUri: vscode.Uri, private readonly manager: SessionManager) {
    this.disposables.push(
      manager.onDidChange(() => this.schedulePush()),
      manager.onDidChangeAgents(() => this.schedulePush(250)),
    );
    const onTheme = () => this.pushTheme();
    manager.themeListeners.add(onTheme);
    this.disposables.push({ dispose: () => manager.themeListeners.delete(onTheme) });
  }

  dispose(): void {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.searchAbort?.abort();
    for (const d of this.viewDisposables.splice(0)) d.dispose();
    for (const d of this.disposables.splice(0)) d.dispose();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    for (const d of this.viewDisposables.splice(0)) d.dispose();
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist", "webview")],
    };
    view.webview.html = webviewHtml(view.webview, this.extensionUri, "sidebar", "Levity");
    this.viewDisposables.push(
      view.webview.onDidReceiveMessage((m: unknown) => {
        void this.onMessage(m as SidebarToHost).catch((e) => {
          void vscode.window.showErrorMessage(String((e as Error)?.message ?? e));
        });
      }),
      view.onDidChangeVisibility(() => { if (view.visible) this.push(); }),
      view.onDidDispose(() => {
        if (this.view === view) this.view = undefined;
        for (const d of this.viewDisposables.splice(0)) d.dispose();
      }),
    );
  }

  private schedulePush(delayMs = 50): void {
    if (!this.view) return;
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      this.push();
    }, delayMs);
  }

  private push(): void {
    if (!this.view) return;
    const msg: HostToSidebar = { type: "state", state: this.manager.sidebarState() };
    try { void this.view.webview.postMessage(msg).then(undefined, () => {}); } catch { /* geschlossen */ }
  }

  private pushTheme(): void {
    if (!this.view) return;
    const msg: HostToSidebar = { type: "theme", ...this.manager.accent() };
    try { void this.view.webview.postMessage(msg).then(undefined, () => {}); } catch { /* geschlossen */ }
  }

  private async onMessage(m: SidebarToHost): Promise<void> {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    switch (m.type) {
      case "ready":
        this.pushTheme();
        if (!this.initialLoad && this.manager.shouldShowSplash()) {
          try { void this.view?.webview.postMessage({ type: "splash" } satisfies HostToSidebar).then(undefined, () => {}); } catch { /* */ }
        }
        this.push();
        if (!this.initialLoad) { this.initialLoad = true; void this.manager.refreshAll(); }
        break;
      case "newSession": await this.manager.newSession(m.provider); break;
      case "openSession": await this.manager.openSession(m.sessionId, m.title, m.provider); break;
      case "togglePin": await this.manager.togglePin(m.sessionId); break;
      case "renameSession": await this.manager.renameSession(m.sessionId, m.title); break;
      case "deleteSession": await this.manager.deleteSession(m.sessionId, m.title, m.provider); break;
      case "setDefaultProvider": await this.manager.setDefaultProvider(m.provider); break;
      case "installClaudeAcp": await this.manager.installClaudeAcp(); break;
      case "claudeKey":
        if (m.action === "setup") await this.manager.setupClaudeKey();
        else if (m.action === "remove") await this.manager.removeClaudeKey();
        break;
      case "refreshClaude": await this.manager.refreshClaude(); break;
      case "refresh": await this.manager.refreshAll(); break;
      case "login": await this.manager.login(m.methodId); break;
      case "cancelLogin": this.manager.cancelLogin(); break;
      case "loginTerminal": await this.manager.loginInTerminal(); break;
      case "logout": await this.manager.logout(m.switchAccount); break;
      case "reserve":
        if (m.action === "setup") await this.manager.setupGeminiReserve();
        else if (m.action === "remove") await this.manager.removeGeminiReserve();
        else if (m.action === "balance") await this.manager.enterReserveBalance();
        else if (m.action === "billing") this.manager.openReserveBilling();
        break;
      case "reserveStop": if (typeof m.usd === "number" && Number.isFinite(m.usd)) await this.manager.setReserveStop(m.usd); break;
      case "setFallback": await this.manager.setFallback(m.mode, m.preferred); break;
      case "openUrl": if (isSafeExternalUrl(m.url)) await vscode.env.openExternal(vscode.Uri.parse(m.url)); break;
      case "cancelSetupJob": this.manager.cancelSetupJob(); break;
      case "installTerminal": await this.manager.installInTerminal(); break;
      case "searchSessions": {
        this.searchAbort?.abort();
        const ctrl = new AbortController();
        this.searchAbort = ctrl;
        const hits = await this.manager.searchSessions(m.query, ctrl.signal);
        if (ctrl.signal.aborted) break;
        try { void this.view?.webview.postMessage({ type: "searchResults", query: m.query, hits } satisfies HostToSidebar).then(undefined, () => {}); } catch { /* */ }
        break;
      }
      case "remoteControl": await this.manager.remoteControl(m.action); break;
      case "openStudio": this.manager.openStudio(m.focus); break;
      case "runTeam": await this.manager.runTeamById(m.teamId, m.task); break;
      case "toolAdd": {
        const items = [
          { label: `$(add) ${tr("Add your own MCP server, plugin or skill")}`, run: async () => this.manager.openCatalog("custom") },
          { label: `$(watch) ${tr("New schedule (Antigravity guides you)")}`, run: () => this.manager.scheduleNew() },
          { label: `$(star-empty) ${tr("Discover plugins & MCP servers")}`, run: async () => this.manager.openCatalog() },
        ];
        const pick = await vscode.window.showQuickPick(items, { title: tr("Levity – MCP & plugins") });
        if (pick) await pick.run();
        break;
      }
      case "replaySession": await this.manager.replaySession(m.sessionId, m.title); break;
      case "compareSession": await this.manager.compareSession(m.sessionId, m.title); break;
      case "openSettings": await vscode.commands.executeCommand("workbench.action.openSettings", "levity"); break;
      case "installHelp": await vscode.env.openExternal(vscode.Uri.parse(INSTALL_HELP_URL)); break;
      case "runInstall": await this.manager.runInstall(); break;
      case "runUpdate": await this.manager.runUpdate(); break;
      case "copy":
        await vscode.env.clipboard.writeText(m.text);
        void vscode.window.setStatusBarMessage(tr("Copied to clipboard"), 2500);
        break;
      case "sponsor": await vscode.env.openExternal(vscode.Uri.parse(SPONSOR_URL)); break;
      case "mcpToggle": await this.manager.mcpToggle(m.name, m.enable); break;
      case "mcpAdd": await this.manager.mcpAdd(); break;
      case "skillOpen": await this.manager.skillOpen(m.path); break;
      case "skillRemove": await this.manager.skillRemove(m.path, m.name); break;
      case "openCatalog": this.manager.openCatalog(m.tab); break;
      case "mcpRemove": await this.manager.mcpRemove(m.name); break;
      case "pluginToggle": await this.manager.pluginToggle(m.name, m.enable); break;
      case "pluginInstall": await this.manager.pluginInstall(); break;
      case "pluginRemove": await this.manager.pluginRemove(m.name); break;
      case "scheduleNew": await this.manager.scheduleNew(); break;
      case "scheduleOpen": if (!isUncPath(m.path)) await vscode.window.showTextDocument(vscode.Uri.file(m.path), { preview: true }); break;
      case "scheduleRemove": await this.manager.scheduleRemove(m.id, m.name); break;
      case "previewDemoReplay": this.manager.previewDemoReplay(); break;
      case "whatsNew": await this.manager.showWhatsNew(); break;
      case "reportIssue": await this.manager.reportIssue(); break;
      case "openAnalytics": this.manager.openAnalytics(); break;
    }
  }
}
