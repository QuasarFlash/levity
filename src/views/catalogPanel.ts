// Katalog-Tab: empfohlene und verfügbare Plugins sowie MCP-Server zum Installieren.
import * as vscode from "vscode";
import type { CatalogTab, CatalogToHost, HostToCatalog } from "../shared/protocol";
import { webviewHtml } from "./webviewHtml";
import { isSafeExternalUrl } from "../util/security";
import { tr, uiLanguage } from "../l10n";

export interface CatalogHost {
  loadCatalog(force: boolean): Promise<void>;
  installPlugin(name: string, marketplace: string): Promise<void>;
  addCatalogMcp(name: string): Promise<void>;
  addCustomMcp(name: string, target: string, headers: string[], env: string[]): Promise<void>;
  installCustomPlugin(source: string): Promise<void>;
  addSkill(source: string, scope: "workspace" | "global"): Promise<void>;
  pickFolder(purpose: "plugin" | "skill"): Promise<void>;
  catalogSnapshot(): HostToCatalog[];
}

export class CatalogPanel {
  readonly panel: vscode.WebviewPanel;
  private ready = false;
  private closed = false;
  private tab?: CatalogTab;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(extensionUri: vscode.Uri, private readonly host: CatalogHost, tab: CatalogTab | undefined, onDispose: () => void) {
    this.tab = tab;
    this.panel = vscode.window.createWebviewPanel("levity.catalog", tr("Levity: Plugins & MCP"), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist", "webview")],
    });
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
    this.panel.webview.html = webviewHtml(this.panel.webview, extensionUri, "catalog", "Levity – Catalog");
    this.panel.webview.onDidReceiveMessage((m: unknown) => {
      void this.onMessage(m as CatalogToHost).catch((e) => {
        void vscode.window.showErrorMessage(String((e as Error)?.message ?? e));
      });
    }, null, this.disposables);
    this.panel.onDidDispose(() => {
      this.closed = true;
      for (const d of this.disposables) d.dispose();
      onDispose();
    }, null, this.disposables);
  }

  reveal(tab?: CatalogTab): void {
    if (tab) this.tab = tab;
    this.panel.reveal();
    if (tab && this.ready) this.post({ type: "init", locale: uiLanguage(), tab });
  }

  post(msg: HostToCatalog): void {
    if (this.closed || !this.ready) return;
    try { void this.panel.webview.postMessage(msg).then(undefined, () => {}); } catch { /* geschlossen */ }
  }

  private async onMessage(m: CatalogToHost): Promise<void> {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    switch (m.type) {
      case "ready":
        this.ready = true;
        this.post({ type: "init", locale: uiLanguage(), tab: this.tab });
        for (const x of this.host.catalogSnapshot()) this.post(x);
        await this.host.loadCatalog(false);
        break;
      case "reload": await this.host.loadCatalog(true); break;
      case "installPlugin":
        if (typeof m.name === "string" && typeof m.marketplace === "string") await this.host.installPlugin(m.name, m.marketplace);
        break;
      case "addMcp":
        if (typeof m.name === "string") await this.host.addCatalogMcp(m.name);
        break;
      case "addCustomMcp":
        if (typeof m.name === "string" && typeof m.target === "string") {
          await this.host.addCustomMcp(m.name, m.target, Array.isArray(m.headers) ? m.headers.map(String) : [], Array.isArray(m.env) ? m.env.map(String) : []);
        }
        break;
      case "installCustomPlugin":
        if (typeof m.source === "string") await this.host.installCustomPlugin(m.source);
        break;
      case "addSkill":
        if (typeof m.source === "string" && (m.scope === "workspace" || m.scope === "global")) await this.host.addSkill(m.source, m.scope);
        break;
      case "pickFolder":
        if (m.purpose === "plugin" || m.purpose === "skill") await this.host.pickFolder(m.purpose);
        break;
      case "openSidebar": await vscode.commands.executeCommand("levity.sidebar.focus"); break;
      case "openLink":
        if (isSafeExternalUrl(m.href)) await vscode.env.openExternal(vscode.Uri.parse(m.href));
        break;
    }
  }
}
