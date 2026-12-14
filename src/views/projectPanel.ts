// Projektseite (eigener Tab): alles, was agy zu einem Projektordner liest oder anlegt – Regeln, Agenten & Teams,
// Skills, MCP/Plugins/Zeitpläne, das agy-Projekt und alle Sitzungen des Ordners samt Gehirn (Protokolle, Ausgaben).
// Geöffnet über den Projekt-Knopf einer Sitzung in der Seitenleiste.
import * as vscode from "vscode";
import fs from "node:fs";
import path from "node:path";
import type { BrainInfo, HostToProject, ProjectData, ProjectToHost, SessionListItem, StudioFocus, StudioSummary, ThemeMessage, ToolsState } from "../shared/protocol";
import { BrainReader } from "../agents/brain";
import { findAgyProject, findCustomizations, readBrainContents } from "../agents/project";
import { listStudioAgents } from "../agents/studio";
import { pathKey } from "../util/paths";
import { insideRoot, isUncPath, isValidSessionId } from "../util/security";
import { webviewHtml } from "./webviewHtml";
import type { TranscriptDocs } from "./transcriptDocs";
import { tr, uiLanguage } from "../l10n";

export interface ProjectDeps {
  workspace: () => string | undefined;
  brainRoot: () => string;
  sessions: () => SessionListItem[];
  teams: () => StudioSummary["teams"];
  tools: () => ToolsState | undefined;
  theme: () => ThemeMessage;
  docs: TranscriptDocs;
  openSession: (id: string, title: string) => Promise<void>;
  replay: (id: string, title: string) => Promise<void>;
  openStudio: (focus?: StudioFocus) => void;
  runTeam: (teamId: string, task?: string) => Promise<void>;
  openCatalog: () => void;
}

export const RULES_TEMPLATE = `# AGENTS.md

Guidelines for AI agents working in this project. agy reads this file automatically.

## Project
- What it does:
- Main folders:

## Commands
- Build:
- Test:

## Conventions
-

## Don'ts
-
`;

export class ProjectPanel {
  private static open = new Map<string, ProjectPanel>();
  readonly panel: vscode.WebviewPanel;
  private ready = false;
  private closed = false;
  private lastKey = "";
  private pushTimer?: NodeJS.Timeout;
  private readonly disposables: vscode.Disposable[] = [];

  /** Seite für den Ordner öffnen (oder nach vorne holen) und die Sitzung `focus` aufklappen. */
  static show(extensionUri: vscode.Uri, folder: string, deps: ProjectDeps, focus?: string): void {
    const key = pathKey(folder);
    const existing = ProjectPanel.open.get(key);
    if (existing) { existing.focus = focus; existing.panel.reveal(); existing.push(true); return; }
    ProjectPanel.open.set(key, new ProjectPanel(extensionUri, folder, deps, focus));
  }

  /** Alle offenen Seiten aktualisieren (entprellt, nur wenn sich etwas geändert hat). */
  static refreshAll(force = false): void {
    for (const p of ProjectPanel.open.values()) p.schedulePush(force);
  }

  /** Akzentfarbe live an alle offenen Projektseiten senden. */
  static broadcastTheme(theme: ThemeMessage): void {
    for (const p of ProjectPanel.open.values()) {
      if (p.ready) p.post(theme);
    }
  }

  private constructor(extensionUri: vscode.Uri, private readonly folder: string, private readonly deps: ProjectDeps, private focus?: string) {
    this.panel = vscode.window.createWebviewPanel("levity.project", `${tr("Project")} · ${path.basename(folder) || folder}`, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist", "webview")],
    });
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
    this.panel.webview.html = webviewHtml(this.panel.webview, extensionUri, "project", "Levity – Project");
    this.panel.webview.onDidReceiveMessage((m: unknown) => {
      void this.onMessage(m as ProjectToHost).catch((e) => {
        void vscode.window.showErrorMessage(String((e as Error)?.message ?? e));
      });
    }, null, this.disposables);
    this.panel.onDidDispose(() => {
      this.closed = true;
      if (this.pushTimer) clearTimeout(this.pushTimer);
      ProjectPanel.open.delete(pathKey(this.folder));
      for (const d of this.disposables) d.dispose();
    }, null, this.disposables);
  }

  private post(m: HostToProject): void {
    if (this.closed) return;
    try { void this.panel.webview.postMessage(m).then(undefined, () => {}); } catch { /* geschlossen */ }
  }

  private sessions(): ProjectData["sessions"] {
    const want = pathKey(this.folder);
    return this.deps.sessions()
      .filter((s) => pathKey(s.cwd) === want || (s.open && !s.cwd && pathKey(this.deps.workspace()) === want))
      .map((s) => ({ sessionId: s.sessionId, title: s.title, updatedAt: s.updatedAt, busy: s.busy, open: s.open }));
  }

  private data(): ProjectData {
    const c = findCustomizations(this.folder);
    const p = findAgyProject(this.folder);
    return {
      folder: this.folder, name: path.basename(this.folder) || this.folder,
      isWorkspace: pathKey(this.deps.workspace()) === pathKey(this.folder),
      ...c,
      agents: listStudioAgents(this.folder).map((a) => ({ name: a.name, scope: a.scope, model: a.model, description: a.description, path: a.path ?? "" })),
      teams: this.deps.teams(),
      tools: this.deps.tools(),
      agyProject: p && { name: p.name, file: p.file, grants: p.grants },
      sessions: this.sessions(),
      focus: this.focus,
    };
  }

  private schedulePush(force = false): void {
    if (!this.ready || this.closed) return;
    if (force) {
      if (this.pushTimer) { clearTimeout(this.pushTimer); this.pushTimer = undefined; }
      this.push(true);
      return;
    }
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      this.push(false);
    }, 250);
  }

  push(force = false): void {
    if (!this.ready || this.closed) return;
    const data = this.data();
    const key = JSON.stringify({ ...data, focus: undefined });
    if (!force && key === this.lastKey) return;
    this.lastKey = key;
    this.post({ type: "project", data });
  }

  private brain(sessionId: string): BrainInfo {
    const root = this.deps.brainRoot();
    if (!isValidSessionId(sessionId) || !insideRoot(root, path.join(root, sessionId))) {
      return { dir: "", exists: false, agents: [], messages: 0, steps: [], scratch: [], uploads: [] };
    }
    const b = readBrainContents(root, sessionId);
    let agents: BrainInfo["agents"] = [];
    if (b.exists) {
      try {
        const title = this.deps.sessions().find((s) => s.sessionId === sessionId)?.title ?? tr("Main agent");
        agents = new BrainReader(root, 1).readTree(sessionId, { rootTitle: title, now: 0 }).map((n) => ({
          id: n.id, parentId: n.parentId, role: n.role, typeName: n.typeName, model: n.model, steps: n.stepCount, tokens: n.tokens.input + n.tokens.output,
        }));
      } catch { /* unlesbar */ }
    }
    return { dir: b.dir, exists: b.exists, agents, messages: b.messages, steps: b.steps, scratch: b.scratch, uploads: b.uploads };
  }

  private async onMessage(m: ProjectToHost): Promise<void> {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    switch (m.type) {
      case "ready":
        this.ready = true;
        this.post(this.deps.theme());
        this.post({ type: "init", locale: uiLanguage() });
        this.push(true);
        break;
      case "refresh": this.push(true); break;
      case "openFile":
        if (typeof m.path === "string" && !isUncPath(m.path)) {
          await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(m.path), { preview: true, viewColumn: vscode.ViewColumn.Beside });
        }
        break;
      case "openLog":
        if (isValidSessionId(m.sessionId) && isValidSessionId(m.agentId)) {
          await this.deps.docs.open(m.sessionId, m.agentId, String(m.title ?? ""), typeof m.name === "string" ? m.name : undefined);
        }
        break;
      case "loadBrain":
        if (isValidSessionId(m.sessionId)) this.post({ type: "brain", sessionId: m.sessionId, brain: this.brain(m.sessionId) });
        break;
      case "openSession":
        if (isValidSessionId(m.sessionId)) await this.deps.openSession(m.sessionId, String(m.title ?? ""));
        break;
      case "replay":
        if (isValidSessionId(m.sessionId)) await this.deps.replay(m.sessionId, String(m.title ?? ""));
        break;
      case "revealBrain": {
        if (!isValidSessionId(m.sessionId)) break;
        const root = this.deps.brainRoot();
        const dir = path.join(root, m.sessionId);
        if (!insideRoot(root, dir)) break;
        await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(dir));
        break;
      }
      case "openStudio": this.deps.openStudio(m.focus); break;
      case "runTeam":
        if (typeof m.teamId === "string") await this.deps.runTeam(m.teamId, typeof m.task === "string" ? m.task : undefined);
        break;
      case "openCatalog": this.deps.openCatalog(); break;
      case "openFolder": await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(this.folder), { forceNewWindow: true }); break;
      case "createRules": {
        const file = path.join(this.folder, "AGENTS.md");
        if (!fs.existsSync(file)) fs.writeFileSync(file, RULES_TEMPLATE, "utf8");
        await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false, viewColumn: vscode.ViewColumn.Beside });
        this.push(true);
        break;
      }
    }
  }
}
