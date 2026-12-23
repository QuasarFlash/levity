// Agent Studio: eigene Subagents als Formular bearbeiten und Team-Vorlagen anlegen und starten.
import * as vscode from "vscode";
import fs from "node:fs";
import path from "node:path";
import type { HostToStudio, StudioAgent, StudioFocus, StudioToHost, TeamLiveInfo, TeamPreset, ThemeMessage } from "../shared/protocol";
import { agentDir, agentFileContent, listAgentResources, listStudioAgents, mcpDefinitions, mcpRef, validateAgent } from "../agents/studio";
import { listStudioTeams, migrateOrSeedTeams, resolveTeamSavePath, slugifyTeamId, teamDir, teamFileContent, validateTeam } from "../agents/teams";
import { insideRoot, isUncPath } from "../util/security";
import { webviewHtml } from "./webviewHtml";
import { tr, uiLanguage } from "../l10n";

export const TEAMS_KEY = "levity.teams";
export const TEAMS_MIGRATED_KEY = "levity.teamsMigratedV1";
const BUILTINS = ["self", "research", "browser"];

export function defaultTeams(): TeamPreset[] {
  return [
    {
      id: "review", name: tr("Review squad"), members: [
        { agent: "research", model: "flash_lite", brief: tr("Collect the context: relevant files, conventions and docs for the change.") },
        { agent: "self", model: "pro", brief: tr("Review the change for bugs, risks and missing edge cases.") },
        { agent: "self", model: "flash", brief: tr("Check the tests: what is covered, what is missing, and run them.") },
      ],
    },
    {
      id: "research", name: tr("Research team"), members: [
        { agent: "research", model: "flash", brief: tr("Research the question on the web and in the docs; cite sources.") },
        { agent: "research", model: "flash_lite", brief: tr("Search this codebase for everything related to the question.") },
      ],
    },
  ];
}

export const DEFAULT_TEAMS: TeamPreset[] = [
  {
    id: "review", name: "Review squad", members: [
      { agent: "research", model: "flash_lite", brief: "Collect the context: relevant files, conventions and docs for the change." },
      { agent: "self", model: "pro", brief: "Review the change for bugs, risks and missing edge cases." },
      { agent: "self", model: "flash", brief: "Check the tests: what is covered, what is missing, and run them." },
    ],
  },
  {
    id: "research", name: "Research team", members: [
      { agent: "research", model: "flash", brief: "Research the question on the web and in the docs; cite sources." },
      { agent: "research", model: "flash_lite", brief: "Search this codebase for everything related to the question." },
    ],
  },
];

/** Migrates legacy globalState teams or seeds default teams once, then loads YAML teams from disk. */
export function loadStudioTeams(context: vscode.ExtensionContext, workspace: string | undefined): TeamPreset[] {
  const migrated = context.globalState.get<boolean>(TEAMS_MIGRATED_KEY, false);
  if (!migrated) {
    const globalDir = teamDir("global", workspace);
    if (globalDir) {
      const { migratedNow } = migrateOrSeedTeams({
        legacy: context.globalState.get<TeamPreset[]>(TEAMS_KEY),
        migrated,
        globalDir,
        defaults: defaultTeams,
      });
      if (migratedNow) void context.globalState.update(TEAMS_MIGRATED_KEY, true);
    }
  }
  return listStudioTeams(workspace);
}

function existingTeamIdsInScope(dir: string, teams: TeamPreset[], scope: "workspace" | "global"): string[] {
  const ids = new Set<string>(teams.filter((t) => t.scope === scope).map((t) => t.id));
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && /\.ya?ml$/i.test(entry.name)) {
        ids.add(path.basename(entry.name, path.extname(entry.name)));
      }
    }
  } catch {
    /* directory does not exist yet */
  }
  return [...ids];
}

export interface StudioDeps {
  workspace: () => string | undefined;
  context: vscode.ExtensionContext;
  /** Agenten oder Teams geändert (Seitenleiste und offenes Studio aktualisieren). */
  onChange: () => void;
  theme: () => ThemeMessage;
  tryAgent: (name: string) => Promise<void>;
  runTeam: (team: TeamPreset, task: string) => Promise<void>;
  /** Live-Stand gestarteter Teams (Team-Leinwand). */
  lives: () => TeamLiveInfo[];
  openChat: (sessionId: string, title: string) => Promise<void>;
  openAgentMap: (sessionId: string) => void;
  dismissLive: (teamId: string) => void;
}

export class StudioPanel {
  private static current?: StudioPanel;
  readonly panel: vscode.WebviewPanel;
  private ready = false;
  private closed = false;
  private pendingFocus?: StudioFocus;
  private readonly disposables: vscode.Disposable[] = [];

  /** Live-Stand an ein offenes Studio schicken. */
  static live(lives: TeamLiveInfo[]): void {
    const cur = StudioPanel.current;
    if (cur?.ready) cur.post({ type: "teamLive", lives });
  }

  /** Akzentfarbe live an ein offenes Studio senden. */
  static broadcastTheme(theme: ThemeMessage): void {
    const cur = StudioPanel.current;
    if (cur?.ready) cur.post(theme);
  }

  /** Offenes Studio nach externen Dateiänderungen live aktualisieren. */
  static refresh(): void {
    const cur = StudioPanel.current;
    if (cur?.ready) cur.pushState();
  }

  static show(extensionUri: vscode.Uri, deps: StudioDeps, focus?: StudioFocus): void {
    const cur = StudioPanel.current;
    if (cur) {
      cur.panel.reveal(); cur.pushState();
      if (focus) { if (cur.ready) cur.post({ type: "focus", focus }); else cur.pendingFocus = focus; }
      return;
    }
    StudioPanel.current = new StudioPanel(extensionUri, deps);
    StudioPanel.current.pendingFocus = focus;
  }

  private constructor(extensionUri: vscode.Uri, private readonly deps: StudioDeps) {
    this.panel = vscode.window.createWebviewPanel("levity.studio", tr("Agent Studio"), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist", "webview")],
    });
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "icon.png");
    this.panel.webview.html = webviewHtml(this.panel.webview, extensionUri, "studio", "Levity – Agent Studio");
    this.panel.webview.onDidReceiveMessage((m: unknown) => void this.onMessage(m as StudioToHost), null, this.disposables);
    this.panel.onDidChangeViewState(() => { if (this.panel.visible) this.pushState(); }, null, this.disposables);
    this.panel.onDidDispose(() => {
      this.closed = true;
      StudioPanel.current = undefined;
      for (const d of this.disposables) d.dispose();
    }, null, this.disposables);
  }

  private post(m: HostToStudio): void {
    if (this.closed) return;
    try { void this.panel.webview.postMessage(m).then(undefined, () => {}); } catch { /* geschlossen */ }
  }

  private teams(): TeamPreset[] {
    return loadStudioTeams(this.deps.context, this.deps.workspace());
  }

  private pushState(): void {
    const ws = this.deps.workspace();
    this.post({ type: "state", agents: listStudioAgents(ws), teams: this.teams(), builtins: BUILTINS, resources: listAgentResources(ws) });
  }

  private allowedAgentRoots(): string[] {
    const ws = this.deps.workspace();
    const roots = [agentDir("global", ws), agentDir("workspace", ws)];
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      roots.push(agentDir("workspace", f.uri.fsPath));
    }
    return [...new Set(roots.filter((r): r is string => !!r))];
  }

  private isAllowedAgentFile(file: string): boolean {
    if (!file || isUncPath(file)) return false;
    return this.allowedAgentRoots().some((root) => insideRoot(root, file));
  }

  private allowedTeamRoots(): string[] {
    const ws = this.deps.workspace();
    const roots = [teamDir("global", ws), teamDir("workspace", ws)];
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      roots.push(teamDir("workspace", f.uri.fsPath));
    }
    return [...new Set(roots.filter((r): r is string => !!r))];
  }

  private isAllowedTeamFile(file: string): boolean {
    if (!file || isUncPath(file)) return false;
    return this.allowedTeamRoots().some((root) => insideRoot(root, file));
  }

  private async onMessage(m: StudioToHost): Promise<void> {
    if (!m || typeof m !== "object" || typeof m.type !== "string") return;
    try {
      switch (m.type) {
        case "ready":
          this.post(this.deps.theme());
          this.post({ type: "init", locale: uiLanguage(), hasWorkspace: !!this.deps.workspace() });
          this.pushState();
          this.ready = true;
          this.post({ type: "teamLive", lives: this.deps.lives() });
          if (this.pendingFocus) { this.post({ type: "focus", focus: this.pendingFocus }); this.pendingFocus = undefined; }
          break;
        case "saveAgent": await this.saveAgent(m.agent, m.previousPath); break;
        case "deleteAgent":
          if (typeof m.path === "string" && typeof m.name === "string") await this.deleteAgent(m.path, m.name);
          break;
        case "openFile":
          if (typeof m.path === "string") {
            if (this.isAllowedAgentFile(m.path) || this.isAllowedTeamFile(m.path)) {
              await vscode.window.showTextDocument(vscode.Uri.file(m.path), { preview: false, viewColumn: vscode.ViewColumn.Beside });
            } else {
              this.post({ type: "error", message: tr("Invalid path.") });
            }
          }
          break;
        case "tryAgent":
          if (typeof m.name === "string") await this.deps.tryAgent(m.name);
          break;
        case "saveTeam":
          if (m.team && typeof m.team === "object") {
            if (m.previousPath !== undefined && typeof m.previousPath !== "string") {
              this.post({ type: "error", message: tr("Invalid path.") });
              break;
            }
            await this.saveTeam(m.team, m.previousPath);
          }
          break;
        case "deleteTeam":
          if (typeof m.path === "string" && typeof m.name === "string") await this.deleteTeam(m.path, m.name);
          break;
        case "runTeam": {
          if (typeof m.teamId !== "string" || typeof m.task !== "string") break;
          const teamPath = typeof m.path === "string" && m.path ? m.path : undefined;
          const team = this.teams().find((t) => (teamPath ? t.path === teamPath : t.id === m.teamId));
          if (team && m.task.trim()) await this.deps.runTeam(team, m.task);
          break;
        }
        case "openChat":
          if (typeof m.sessionId === "string") await this.deps.openChat(m.sessionId, String(m.title ?? ""));
          break;
        case "openAgentMap":
          if (typeof m.sessionId === "string") this.deps.openAgentMap(m.sessionId);
          break;
        case "dismissLive":
          if (typeof m.teamId === "string") this.deps.dismissLive(m.teamId);
          break;
      }
    } catch (e) {
      this.post({ type: "error", message: String((e as Error)?.message ?? e) });
    }
  }

  private async saveAgent(agent: StudioAgent, previousPath?: string): Promise<void> {
    const problem = validateAgent(agent);
    if (problem) { this.post({ type: "error", message: tr(problem) }); return; }
    const ws = this.deps.workspace();
    const dir = agentDir(agent.scope, ws);
    if (!dir) { this.post({ type: "error", message: tr("Open a folder to save agents in the workspace.") }); return; }
    // Warnung vor dem Schreiben von Klartext-MCP-Secrets in eine Projekt-Agentendatei (.agents/agents/*.md)
    if (agent.scope === "workspace" && agent.mcpServers?.length) {
      const cfg = mcpDefinitions(ws);
      const secretServers = agent.mcpServers
        .filter((s) => s.secrets || (cfg[s.name] && mcpRef(s.name, cfg[s.name]).secrets))
        .map((s) => s.name);
      if (secretServers.length) {
        const cont = tr("Save anyway");
        const detail = tr(
          "The assigned MCP servers ({0}) contain headers or environment variables that Antigravity stores inside the workspace agent file. Avoid committing secrets to Git, or save this agent globally instead.",
          secretServers.join(", "),
        );
        const answer = await vscode.window.showWarningMessage(
          tr("Save workspace agent \"{0}\" with MCP credentials?", agent.name),
          { modal: true, detail },
          cont,
        );
        if (answer !== cont) return;
      }
    }
    const validPrev = previousPath && this.isAllowedAgentFile(previousPath) ? previousPath : undefined;
    // Bestehende Datei behalten, solange Name und Ort gleich bleiben (auch die Ordnerform <name>/agent.md)
    const same = !!validPrev && insideRoot(dir, validPrev) &&
      (path.basename(validPrev, ".md") === agent.name || (path.basename(validPrev) === "agent.md" && path.basename(path.dirname(validPrev)) === agent.name));
    const target = same ? validPrev : path.join(dir, `${agent.name}.md`);
    if (!insideRoot(dir, target)) { this.post({ type: "error", message: tr("Invalid path.") }); return; }
    if (!same && fs.existsSync(target)) { this.post({ type: "error", message: tr("An agent named \"{0}\" already exists there.", agent.name) }); return; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let content: string;
    try { content = agentFileContent(agent, target, validPrev, ws); }
    catch (e) { this.post({ type: "error", message: tr(String((e as Error)?.message ?? e)) }); return; }
    fs.writeFileSync(target, content, "utf8");
    if (validPrev && !same && fs.existsSync(validPrev)) fs.unlinkSync(validPrev); // umbenannt oder verschoben
    this.post({ type: "saved", path: target });
    this.deps.onChange();
    this.pushState();
  }

  private async deleteAgent(file: string, name: string): Promise<void> {
    if (!this.isAllowedAgentFile(file)) {
      this.post({ type: "error", message: tr("Invalid path.") });
      return;
    }
    const ok = tr("Delete");
    if (await vscode.window.showWarningMessage(tr("Delete the agent \"{0}\"?", name), { modal: true, detail: file }, ok) !== ok) return;
    fs.unlinkSync(file);
    const dir = path.dirname(file);
    if (path.basename(file) === "agent.md" && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    this.deps.onChange();
    this.pushState();
  }

  private async saveTeam(rawTeam: TeamPreset, previousPath?: string): Promise<void> {
    const ws = this.deps.workspace();
    const scope: "workspace" | "global" = rawTeam.scope === "workspace" ? "workspace" : "global";
    const dir = teamDir(scope, ws);
    if (!dir) {
      this.post({ type: "error", message: tr("Open a folder to save teams in the workspace.") });
      return;
    }
    const rawId = typeof rawTeam.id === "string" ? rawTeam.id.trim() : "";
    const rawName = typeof rawTeam.name === "string" ? rawTeam.name.trim() : "";
    const id = rawId || slugifyTeamId(rawName, existingTeamIdsInScope(dir, this.teams(), scope));
    const team: TeamPreset = { ...rawTeam, id, name: rawName, scope };
    const problem = validateTeam(team);
    if (problem) {
      this.post({ type: "error", message: tr(problem) });
      return;
    }
    const res = resolveTeamSavePath({
      id: team.id,
      targetDir: dir,
      previousPath,
      allowedRoots: this.allowedTeamRoots(),
    });
    if (!res.ok) {
      this.post({ type: "error", message: tr(res.error, team.id) });
      return;
    }
    const prevForContent = previousPath && this.isAllowedTeamFile(previousPath) ? previousPath : undefined;
    fs.mkdirSync(path.dirname(res.target), { recursive: true });
    fs.writeFileSync(res.target, teamFileContent(team, prevForContent), "utf8");
    if (res.removePrevious && fs.existsSync(res.removePrevious)) {
      fs.unlinkSync(res.removePrevious);
    }
    this.post({ type: "teamSaved", id: team.id, path: res.target });
    this.deps.onChange();
    this.pushState();
  }

  private async deleteTeam(file: string, name: string): Promise<void> {
    if (!this.isAllowedTeamFile(file)) {
      this.post({ type: "error", message: tr("Invalid path.") });
      return;
    }
    const ok = tr("Delete");
    if (await vscode.window.showWarningMessage(tr("Delete the team \"{0}\"?", name), { modal: true, detail: file }, ok) !== ok) return;
    if (fs.existsSync(file)) fs.unlinkSync(file);
    this.deps.onChange();
    this.pushState();
  }
}
