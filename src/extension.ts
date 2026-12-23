import * as vscode from "vscode";
import { SessionManager } from "./sessions/manager";
import { SidebarProvider, SPONSOR_URL } from "./views/sidebar";
import { APPLIED_SCHEME, DIFF_SCHEME, PROPOSED_SCHEME } from "./editor/diff";
import { FixWithAgyProvider } from "./editor/agentMarks";
import { createStatusBar } from "./views/statusBar";
import type { ChatPanel } from "./views/chatPanel";
import type { StudioFocus } from "./shared/protocol";
import { AnalyticsPanel } from "./views/analyticsPanel";
import { exportNotebookPackCommand } from "./views/geminiHandoff";
import { initL10n, tr } from "./l10n";

let activeManager: SessionManager | undefined;

export function activate(context: vscode.ExtensionContext): void {
  initL10n(context.extensionPath);
  const output = vscode.window.createOutputChannel("Levity", { log: true });
  const manager = new SessionManager(context, output);
  activeManager = manager;
  manager.openAnalyticsPage = () => AnalyticsPanel.show(context.extensionUri, {
    store: manager.analytics,
    firewallStatus: () => manager.firewallStatus(),
    theme: () => ({ type: "theme", ...manager.accent() }),
    onCleared: () => manager.notifyAnalyticsCleared(),
    openStudio: () => manager.openStudio(),
  });
  const sidebar = new SidebarProvider(context.extensionUri, manager);

  context.subscriptions.push(
    output,
    manager,
    sidebar,
    manager.onDidChangeAnalytics(() => AnalyticsPanel.refresh()),
    vscode.commands.registerCommand("levity.sponsor", () => vscode.env.openExternal(vscode.Uri.parse(SPONSOR_URL))),
    vscode.commands.registerCommand("levity.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", "levity")),
    vscode.commands.registerCommand("levity.openAnalytics", () => manager.openAnalytics()),
    createStatusBar(manager),
    vscode.window.registerWebviewPanelSerializer("levity.chat", {
      deserializeWebviewPanel: async (tab, saved) => { void manager.restoreChat(tab, saved); },
    }),
    vscode.window.registerWebviewViewProvider("levity.sidebar", sidebar, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, manager.diff),
    vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, manager.diff),
    vscode.workspace.registerTextDocumentContentProvider(APPLIED_SCHEME, manager.diff),
    vscode.commands.registerCommand("levity.undoAppliedChange", (uri?: vscode.Uri) => manager.diff.undoApplied(uri)),
    vscode.commands.registerCommand("levity.acceptProposal", (uri?: vscode.Uri) => manager.diff.decide(uri, true)),
    vscode.commands.registerCommand("levity.rejectProposal", (uri?: vscode.Uri) => manager.diff.decide(uri, false)),
    vscode.commands.registerCommand("levity.newSession", () => manager.newSession()),
    vscode.commands.registerCommand("levity.newClaudeSession", () => manager.newSession("claude")),
    vscode.commands.registerCommand("levity.refresh", () => manager.refreshAll()),
    vscode.commands.registerCommand("levity.login", () => manager.login()),
    vscode.commands.registerCommand("levity.logout", () => manager.logout(false)),
    vscode.commands.registerCommand("levity.setupGeminiReserve", () => manager.setupGeminiReserve()),
    vscode.commands.registerCommand("levity.setupClaudeKey", () => manager.setupClaudeKey()),
    vscode.commands.registerCommand("levity.removeClaudeKey", () => manager.removeClaudeKey()),
    vscode.commands.registerCommand("levity.removeGeminiReserve", () => manager.removeGeminiReserve()),
    vscode.commands.registerCommand("levity.openReplay", () => withPanel(manager, (p) => manager.openReplay(p))),
    vscode.commands.registerCommand("levity.previewDemoReplay", () => manager.previewDemoReplay()),
    vscode.commands.registerCommand("levity.openStudio", (focus?: StudioFocus) => manager.openStudio(focus && typeof focus === "object" && "tab" in focus ? focus : undefined)),
    vscode.commands.registerCommand("levity.fixWithAgy", (uri: vscode.Uri, line: number, message: string, source?: string) => manager.fixWithAgy(uri, line, message, source)),
    vscode.commands.registerCommand("levity.clearAgentMarks", () => manager.marks.clear()),
    vscode.commands.registerCommand("levity.remoteControl", async () => {
      const start = tr("Start Remote Control");
      const stop = tr("Stop Remote Control");
      const pick = await vscode.window.showQuickPick([start, stop], { title: tr("Levity – Remote Control") });
      if (pick) await manager.remoteControl(pick === start ? "start" : "stop");
    }),
    vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new FixWithAgyProvider(), FixWithAgyProvider.metadata),
    vscode.commands.registerCommand("levity.switchAccount", () => manager.logout(true)),
    vscode.commands.registerCommand("levity.installAgy", () => manager.runInstall()),
    vscode.commands.registerCommand("levity.updateAgy", () => manager.runUpdate()),
    vscode.commands.registerCommand("levity.forkSession", () => {
      const panel = manager.focusedPanel();
      if (panel) return manager.forkSession(panel);
      void vscode.window.showInformationMessage(tr("Open a Levity chat first."));
    }),
    vscode.commands.registerCommand("levity.exportChat", () => withPanel(manager, (p) => p.requestExport())),
    vscode.commands.registerCommand("levity.showCommandLog", () => withPanel(manager, (p) => p.showCommandLog())),
    vscode.commands.registerCommand("levity.whatsNew", () => manager.showWhatsNew()),
    vscode.commands.registerCommand("levity.reportIssue", () => manager.reportIssue()),
    vscode.commands.registerCommand("levity.openAgentMap", () => withPanel(manager, (p) => manager.openAgentMap(p))),
    vscode.commands.registerCommand("levity.manageMcp", () => manager.mcpPick()),
    vscode.commands.registerCommand("levity.openCatalog", () => manager.openCatalog()),
    vscode.commands.registerCommand("levity.sendToGemini", async () => {
      const focused = manager.focusedPanel();
      const panel = focused?.provider === "agy" ? focused : await manager.newSession("agy"); // Levity Relay gibt es nur in Antigravity-Chats
      panel.requestHandoff();
    }),
    vscode.commands.registerCommand("levity.exportNotebookPack", () => exportNotebookPackCommand(true)),
    vscode.commands.registerCommand("levity.addSelectionToChat", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) return;
      const rel = vscode.workspace.asRelativePath(editor.document.uri);
      const s = editor.selection.start.line + 1;
      const e = editor.selection.end.line + 1;
      const lang = editor.document.languageId;
      const text = editor.document.getText(editor.selection);
      const panel = await manager.activePanel();
      panel.insertText(`@${rel}#L${s}${e !== s ? `-${e}` : ""}\n\`\`\`${lang}\n${text}\n\`\`\`\n`,
        [{ rel: `${rel}#L${s}${e !== s ? `-${e}` : ""}`, path: editor.document.uri.fsPath }]);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("levity.agyPath")) void manager.refreshAll();
      if (e.affectsConfiguration("levity.claude") || e.affectsConfiguration("levity.defaultProvider")) void manager.refreshClaude();
      if (e.affectsConfiguration("levity.language")) {
        const reload = tr("Reload now");
        void vscode.window.showInformationMessage(tr("Levity switches to the new language after the window reloads."), reload)
          .then((pick) => { if (pick === reload) void vscode.commands.executeCommand("workbench.action.reloadWindow"); });
      }
    }),
  );
  // Kontext-Schlüssel für den Walkthrough setzen, auch wenn die Seitenleiste noch zu ist
  void manager.resolveAgy().then(() => manager.syncContext());
  manager.checkWhatsNew();
}

function withPanel(manager: SessionManager, fn: (panel: ChatPanel) => unknown): void {
  const panel = manager.focusedPanel();
  if (panel) { void fn(panel); return; }
  void vscode.window.showInformationMessage(tr("Open a Levity chat first."));
}

export async function deactivate(): Promise<void> {
  const m = activeManager;
  activeManager = undefined;
  if (m) await m.shutdown();
}
