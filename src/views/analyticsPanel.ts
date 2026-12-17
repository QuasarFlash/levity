// Usage Analytics & Quota Firewall dashboard panel (singleton WebviewPanel).
import * as vscode from "vscode";
import os from "node:os";
import type { AnalyticsStore } from "../features/analyticsStore";
import { aggregateAnalytics, exportCsv, exportJson, type AnalyticsRange } from "../shared/analytics";
import type { AnalyticsToHost, FirewallStatus, HostToAnalytics, ThemeMessage } from "../shared/protocol";
import { webviewHtml } from "./webviewHtml";
import { tr, uiLanguage } from "../l10n";

const VALID_RANGES = new Set<AnalyticsRange>(["today", "7d", "30d", "all"]);

export interface AnalyticsPanelDeps {
  store: AnalyticsStore;
  firewallStatus: () => FirewallStatus;
  theme: () => ThemeMessage;
  onCleared: () => void;
  openStudio: () => void;
}

function isAnalyticsRange(value: unknown): value is AnalyticsRange {
  return typeof value === "string" && VALID_RANGES.has(value as AnalyticsRange);
}

function sanitizeSettingsQuery(raw: unknown): string {
  if (typeof raw !== "string") return "levity.watchdog";
  const trimmed = raw.trim();
  return /^levity(\.[a-zA-Z0-9_-]+)*$/.test(trimmed) ? trimmed : "levity.watchdog";
}

export class AnalyticsPanel {
  private static current?: AnalyticsPanel;
  readonly panel: vscode.WebviewPanel;
  private range: AnalyticsRange = "7d";
  private ready = false;
  private closed = false;
  private readonly disposables: vscode.Disposable[] = [];

  static show(extensionUri: vscode.Uri, deps: AnalyticsPanelDeps): void {
    const cur = AnalyticsPanel.current;
    if (cur) {
      cur.deps = deps;
      cur.panel.reveal();
      if (cur.ready) {
        cur.post(deps.theme());
        cur.pushData();
      }
      return;
    }
    AnalyticsPanel.current = new AnalyticsPanel(extensionUri, deps);
  }

  static refresh(): void {
    const cur = AnalyticsPanel.current;
    if (cur?.ready) cur.pushData();
  }

  static broadcastTheme(theme: ThemeMessage): void {
    const cur = AnalyticsPanel.current;
    if (cur?.ready) cur.post(theme);
  }

  private constructor(extensionUri: vscode.Uri, private deps: AnalyticsPanelDeps) {
    this.panel = vscode.window.createWebviewPanel("levity.analytics", tr("Usage Analytics"), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist", "webview")],
    });
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
    this.panel.webview.html = webviewHtml(this.panel.webview, extensionUri, "analytics", "Levity – Usage Analytics");
    this.panel.webview.onDidReceiveMessage((m: unknown) => {
      void this.onMessage(m).catch((e) => {
        void vscode.window.showErrorMessage(String((e as Error)?.message ?? e));
      });
    }, null, this.disposables);
    this.panel.onDidChangeViewState(() => {
      if (this.panel.visible && this.ready) this.pushData();
    }, null, this.disposables);
    this.panel.onDidDispose(() => {
      this.closed = true;
      AnalyticsPanel.current = undefined;
      for (const d of this.disposables) d.dispose();
    }, null, this.disposables);
  }

  private post(m: HostToAnalytics): void {
    if (this.closed) return;
    try {
      void this.panel.webview.postMessage(m).then(undefined, () => {});
    } catch {
      /* panel closed */
    }
  }

  private pushData(): void {
    const events = this.deps.store.readAll();
    const summary = aggregateAnalytics(events, this.range);
    this.post({ type: "data", summary, firewall: this.deps.firewallStatus() });
  }

  private async onMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object" || typeof (raw as { type?: unknown }).type !== "string") return;
    const m = raw as AnalyticsToHost;
    switch (m.type) {
      case "ready":
        this.post(this.deps.theme());
        this.post({ type: "init", locale: uiLanguage() });
        this.ready = true;
        this.pushData();
        break;
      case "setRange":
        if (isAnalyticsRange(m.range)) {
          this.range = m.range;
          this.pushData();
        }
        break;
      case "export":
        if (m.format === "csv" || m.format === "json") {
          await this.exportAnalytics(m.format);
        }
        break;
      case "clear":
        await this.clearAnalytics();
        break;
      case "openSettings":
        await vscode.commands.executeCommand("workbench.action.openSettings", sanitizeSettingsQuery(m.query));
        break;
      case "openStudio":
        this.deps.openStudio();
        break;
    }
  }

  private async exportAnalytics(format: "csv" | "json"): Promise<void> {
    const base = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.joinPath(base, `levity-analytics.${format}`),
      filters: { [format.toUpperCase()]: [format] },
    });
    if (!uri) return;
    const events = this.deps.store.readAll();
    const content = format === "csv" ? exportCsv(events) : exportJson(events);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
    void vscode.window.showInformationMessage(tr("Exported analytics to {0}.", uri.fsPath));
  }

  private async clearAnalytics(): Promise<void> {
    const ok = tr("Clear");
    const answer = await vscode.window.showWarningMessage(
      tr("Clear all local usage analytics?"),
      { modal: true, detail: tr("This deletes your local usage history file. It cannot be undone.") },
      ok,
    );
    if (answer !== ok) return;
    if (!this.deps.store.clear()) return;
    this.deps.onCleared();
    this.pushData();
  }
}
