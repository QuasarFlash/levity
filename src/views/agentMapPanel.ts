// "Agenten-Karte": eigener Tab mit dem Baum aus Haupt- und Unteragenten einer Sitzung.
import * as vscode from "vscode";
import type { AgentMapToHost, AgentNode, HostToAgentMap, SubagentModel } from "../shared/protocol";
import { isSubagentModel } from "../shared/restart";
import { packAgentPayload } from "../shared/agentPayload";
import { webviewHtml } from "./webviewHtml";
import { isUncPath } from "../util/security";
import { tr, uiLanguage } from "../l10n";

export class AgentMapPanel {
  readonly panel: vscode.WebviewPanel;
  private ready = false;
  private closed = false;
  private pending?: HostToAgentMap;
  private extra: HostToAgentMap[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    extensionUri: vscode.Uri, private title: string, private readonly onDispose: () => void,
    private readonly openLink: (href: string) => void,
    private readonly onRestart: (agentId: string, model: SubagentModel) => void,
    private readonly workspaceFolder?: () => string | undefined,
  ) {
    this.panel = vscode.window.createWebviewPanel("levity.agents", this.tabTitle(), { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist", "webview")],
    });
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
    this.panel.webview.html = webviewHtml(this.panel.webview, extensionUri, "agents", "Levity – Agents");
    this.panel.webview.onDidReceiveMessage((m: unknown) => {
      void this.onMessage(m as AgentMapToHost).catch(() => {});
    }, null, this.disposables);
    this.panel.onDidDispose(() => {
      this.closed = true;
      for (const d of this.disposables) d.dispose();
      this.onDispose();
    }, null, this.disposables);
  }

  private tabTitle(): string {
    return `${tr("Agents")} · ${this.title}`;
  }

  update(nodes: AgentNode[], title: string): void {
    if (this.closed) return;
    this.title = title;
    this.panel.title = this.tabTitle();
    const packed = packAgentPayload(nodes);
    const msg: HostToAgentMap = { type: "agents", nodes: packed.nodes, definitions: packed.definitions, title };
    if (!this.ready) { this.pending = msg; return; }
    this.safePost(msg);
  }

  reveal(viewColumn?: vscode.ViewColumn): void {
    if (!this.closed) this.panel.reveal(viewColumn);
  }

  dispose(): void {
    if (!this.closed) this.panel.dispose();
  }

  post(msg: HostToAgentMap): void {
    if (this.closed) return;
    if (!this.ready) { this.extra.push(msg); return; }
    this.safePost(msg);
  }

  private safePost(msg: HostToAgentMap): void {
    if (this.closed) return;
    try { void this.panel.webview.postMessage(msg).then(undefined, () => {}); } catch { /* geschlossen */ }
  }

  private async onMessage(m: AgentMapToHost): Promise<void> {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    switch (m.type) {
      case "ready":
        this.ready = true;
        this.safePost({ type: "init", title: this.title, locale: uiLanguage(), workspace: this.workspaceFolder?.() ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath });
        if (this.pending) { this.safePost(this.pending); this.pending = undefined; }
        for (const x of this.extra.splice(0)) this.safePost(x);
        break;
      case "openLink":
        if (typeof m.href === "string") this.openLink(m.href);
        break;
      case "copy":
        if (typeof m.text === "string") await vscode.env.clipboard.writeText(m.text);
        break;
      case "openDefinition":
        if (typeof m.path === "string" && !isUncPath(m.path)) {
          await vscode.window.showTextDocument(vscode.Uri.file(m.path), { preview: true, viewColumn: vscode.ViewColumn.Active });
        }
        break;
      case "openFile":
        if (typeof m.path === "string" && !isUncPath(m.path)) {
          const href = m.line && m.line > 0 ? `${m.path}#L${m.line}` : m.path;
          this.openLink(href);
        }
        break;
      case "dockBeside":
        this.panel.reveal(vscode.ViewColumn.Beside, false);
        break;
      case "restartSubagent":
        if (typeof m.agentId === "string" && isSubagentModel(m.model)) this.onRestart(m.agentId, m.model);
        break;
    }
  }
}
