// Domänen-Service für MCP-Server, Plugins, Skills, Zeitpläne und den Katalog-Tab.
import * as vscode from "vscode";
import path from "node:path";
import type { CatalogPlugin, CatalogTab, CustomKind, HostToCatalog, SkillInfo, ThemeMessage, ToolsState } from "../shared/protocol";
import type { AgyLocation } from "../agy/locator";
import { mcpAddArgs, readMcpServers, readPlugins, readSchedules, runAgy } from "../agy/tools";
import { installSkills, listSkills, skillRoot } from "../agy/skills";
import { RECOMMENDED_MCP, fetchPluginCatalog, mcpCatalogArgs, pluginInstallArgs } from "../agy/catalog";
import { CatalogPanel } from "../views/catalogPanel";
import { hasLeadingDash, insideRoot, redactCliArgs } from "../util/security";
import { tr } from "../l10n";

export interface ToolsServiceDeps {
  extensionUri: vscode.Uri;
  output: vscode.LogOutputChannel;
  resolveAgy: (force?: boolean) => Promise<AgyLocation | undefined>;
  workspaceCwd: () => string | undefined;
  workspaceFolders: () => string[];
  accent: () => { brand: string; brand2: string };
  onChange: () => void;
  onDidChange: vscode.Event<void>;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class ToolsCatalogService {
  private state?: ToolsState;
  private catalogPanel?: CatalogPanel;
  private catalogData: { plugins: CatalogPlugin[]; errors: string[]; loading: boolean } = { plugins: [], errors: [], loading: false };

  constructor(private readonly deps: ToolsServiceDeps) {}

  get tools(): ToolsState | undefined { return this.state; }

  broadcastTheme(theme: ThemeMessage): void {
    this.catalogPanel?.post(theme);
  }

  async refreshTools(): Promise<void> {
    const agy = await this.deps.resolveAgy();
    // Skills aus allen geöffneten Workspace-Ordnern + global zusammenführen (Multi-Root)
    const seen = new Set<string>();
    const skills: SkillInfo[] = [];
    const folders = this.deps.workspaceFolders();
    const roots = folders.length ? folders : [undefined];
    for (const ws of roots) {
      for (const s of listSkills(ws)) {
        if (!seen.has(s.path)) { seen.add(s.path); skills.push(s); }
      }
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));
    const base: ToolsState = { mcp: readMcpServers(), schedules: readSchedules(), plugins: this.state?.plugins ?? [], skills };
    if (agy) {
      try { base.plugins = await readPlugins(agy.path); base.pluginsError = undefined; }
      catch (e) { base.pluginsError = errorText(e); }
    }
    this.state = base;
    this.deps.onChange();
  }

  private async toolCommand(label: string, args: string[], quiet = false): Promise<{ ok: boolean; message: string }> {
    const agy = await this.deps.resolveAgy();
    if (!agy) return { ok: false, message: tr("Antigravity CLI was not found.") };
    this.state = { ...(this.state ?? { mcp: [], plugins: [], schedules: [] }), busy: label };
    this.deps.onChange();
    let res: { ok: boolean; message: string };
    try {
      const out = await runAgy(agy.path, args, 120_000);
      this.deps.output.info(`agy ${redactCliArgs(args).join(" ")}: ${out.trim()}`);
      res = { ok: true, message: out.trim() };
    } catch (e) {
      const msg = tr("Antigravity CLI {0} failed: {1}", args.slice(0, 2).join(" "), errorText(e));
      if (!quiet) void vscode.window.showErrorMessage(msg);
      res = { ok: false, message: msg };
    }
    if (this.state) this.state.busy = undefined;
    await this.refreshTools();
    return res;
  }

  private customResult(kind: CustomKind, ok: boolean, message: string): void {
    this.catalogPanel?.post({ type: "customResult", kind, ok, message });
  }

  /** `agy mcp add` überschreibt gleichnamige Server samt Schlüsseln wortlos – deshalb frisch von der Platte prüfen. */
  private mcpExists(name: string): boolean {
    return readMcpServers().some((s) => s.name === name.trim());
  }

  private async addCustomMcp(name: string, target: string, headers: string[], env: string[]): Promise<void> {
    const args = mcpAddArgs(name, target, { headers, env });
    if (!args) return this.customResult("mcp", false, tr("Check name and URL or command."));
    if (this.mcpExists(name)) return this.customResult("mcp", false, tr("An MCP server named \"{0}\" already exists.", name.trim()));
    const ok = tr("Add");
    const detail = `agy ${redactCliArgs(args).join(" ")}`;
    if (await vscode.window.showInformationMessage(tr("Add the MCP server \"{0}\"?", name.trim()), { modal: true, detail }, ok) !== ok) return;
    const r = await this.toolCommand(name.trim(), args, true);
    this.customResult("mcp", r.ok, r.ok ? tr("MCP server \"{0}\" added. New chats can use it.", name.trim()) : r.message);
  }

  private async installCustomPlugin(source: string): Promise<void> {
    const src = source.trim();
    if (!src || hasLeadingDash(src)) return this.customResult("plugin", false, tr("Invalid plugin source."));
    const ok = tr("Install");
    if (await vscode.window.showInformationMessage(tr("Install the plugin \"{0}\"?", src), { modal: true, detail: `agy plugin install ${src}` }, ok) !== ok) return;
    const r = await this.toolCommand(src, ["plugin", "install", src], true);
    this.customResult("plugin", r.ok, r.ok ? tr("Plugin installed. New chats can use it.") : r.message);
  }

  private async addSkill(source: string, scope: SkillInfo["scope"]): Promise<void> {
    const root = skillRoot(scope, this.deps.workspaceCwd());
    if (!root) return this.customResult("skill", false, tr("Open a folder to add skills to this project."));
    this.state = { ...(this.state ?? { mcp: [], plugins: [], schedules: [] }), busy: "skill" };
    this.deps.onChange();
    try {
      const { added, skipped } = await installSkills(source.trim(), root);
      const parts = [added.length ? tr("Added: {0}", added.join(", ")) : "", skipped.length ? tr("Already there (unchanged): {0}", skipped.join(", ")) : ""].filter(Boolean);
      this.customResult("skill", added.length > 0, parts.join(" · "));
    } catch (e) {
      this.customResult("skill", false, tr(errorText(e)));
    }
    if (this.state) this.state.busy = undefined;
    await this.refreshTools();
  }

  private async pickFolder(purpose: "plugin" | "skill"): Promise<void> {
    const pick = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      title: purpose === "plugin" ? tr("Choose the plugin folder") : tr("Choose the skill folder"),
    });
    if (pick?.[0]) this.catalogPanel?.post({ type: "picked", purpose, path: pick[0].fsPath });
  }

  private allowedSkillRoots(): string[] {
    const roots = [skillRoot("global", undefined), skillRoot("workspace", this.deps.workspaceCwd())];
    for (const f of this.deps.workspaceFolders()) roots.push(skillRoot("workspace", f));
    return [...new Set(roots.filter((r): r is string => !!r))];
  }

  async skillOpen(file: string): Promise<void> {
    if (!this.allowedSkillRoots().some((r) => insideRoot(r, file))) return;
    await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
  }

  async skillRemove(file: string, name: string): Promise<void> {
    const dir = path.dirname(file);
    if (!this.allowedSkillRoots().some((r) => insideRoot(r, file) && insideRoot(r, dir))) {
      void vscode.window.showWarningMessage(tr("Refused to delete path outside the skills folder."));
      return;
    }
    const ok = tr("Delete");
    if (await vscode.window.showWarningMessage(tr("Delete the skill \"{0}\"?", name), { modal: true, detail: dir }, ok) !== ok) return;
    try { await vscode.workspace.fs.delete(vscode.Uri.file(dir), { recursive: true, useTrash: true }); }
    catch (e) { void vscode.window.showErrorMessage(errorText(e)); }
    await this.refreshTools();
  }

  mcpToggle(name: string, enable: boolean): Promise<void> {
    return this.toolCommand(name, ["mcp", enable ? "enable" : "disable", name]).then(() => undefined);
  }

  async mcpAdd(): Promise<void> {
    const name = await vscode.window.showInputBox({
      title: tr("Add MCP server (1/2)"),
      prompt: tr("Unique name, e.g. github"),
      validateInput: (v) => (!/^[\w.-]+$/.test(v.trim()) || hasLeadingDash(v) ? tr("Letters, digits, dot, dash and underscore only.")
        : this.mcpExists(v) ? tr("An MCP server named \"{0}\" already exists.", v.trim()) : undefined),
    });
    if (!name) return;
    const target = await vscode.window.showInputBox({
      title: tr("Add MCP server (2/2)"),
      prompt: tr("Command with arguments (stdio) or URL (http)"),
      placeHolder: "npx -y @modelcontextprotocol/server-filesystem C:/work",
      validateInput: (v) => (v.trim() ? undefined : tr("Please enter a command or URL.")),
    });
    const args = target ? mcpAddArgs(name, target) : undefined;
    if (args) await this.toolCommand(name, args);
  }

  async mcpRemove(name: string): Promise<void> {
    const ok = tr("Remove");
    if (await vscode.window.showWarningMessage(tr("Remove the MCP server \"{0}\"?", name), { modal: true }, ok) !== ok) return;
    await this.toolCommand(name, ["mcp", "remove", name]);
  }

  async mcpPick(): Promise<void> {
    await this.refreshTools();
    const servers = this.state?.mcp ?? [];
    type Pick = vscode.QuickPickItem & { action: "add" | "sidebar" | "server" | "catalog"; name?: string; disabled?: boolean };
    const items: Pick[] = [
      ...servers.map<Pick>((s) => ({
        label: `$(${s.disabled ? "circle-slash" : "pass-filled"}) ${s.name}`,
        description: s.disabled ? tr("disabled") : tr("enabled"),
        detail: `${s.type} · ${s.target}`,
        action: "server", name: s.name, disabled: s.disabled,
      })),
      { label: "", kind: vscode.QuickPickItemKind.Separator, action: "sidebar" },
      { label: `$(star-full) ${tr("Recommended MCP servers & plugins…")}`, action: "catalog" },
      { label: `$(add) ${tr("Add MCP server…")}`, action: "add" },
      { label: `$(layout-sidebar-left) ${tr("Plugins & schedules in the sidebar")}`, action: "sidebar" },
    ];
    const pick = await vscode.window.showQuickPick(items, {
      title: tr("MCP servers"),
      placeHolder: servers.length ? tr("Choose a server to enable, disable or remove") : tr("No MCP servers configured yet"),
    });
    if (!pick) return;
    if (pick.action === "add") return this.mcpAdd();
    if (pick.action === "catalog") return this.openCatalog("mcp");
    if (pick.action === "sidebar") { await vscode.commands.executeCommand("levity.sidebar.focus"); return; }
    const toggle = pick.disabled ? tr("Enable") : tr("Disable");
    const remove = tr("Remove");
    const what = await vscode.window.showQuickPick([toggle, remove], { title: pick.name });
    if (what === toggle) await this.mcpToggle(pick.name!, !!pick.disabled);
    else if (what === remove) await this.mcpRemove(pick.name!);
  }

  pluginToggle(name: string, enable: boolean): Promise<void> {
    return this.toolCommand(name, ["plugin", enable ? "enable" : "disable", name]).then(() => undefined);
  }

  async pluginInstall(): Promise<void> {
    const target = await vscode.window.showInputBox({
      title: tr("Install plugin"),
      prompt: tr("Plugin folder or marketplace ID"),
      placeHolder: "antigravity-plugins-official/plugin/<name>",
      validateInput: (v) => (v.trim() && hasLeadingDash(v) ? tr("Invalid plugin source.") : undefined),
    });
    const src = target?.trim();
    if (src && !hasLeadingDash(src)) await this.toolCommand(src, ["plugin", "install", src]);
  }

  async pluginRemove(name: string): Promise<void> {
    const ok = tr("Uninstall");
    if (await vscode.window.showWarningMessage(tr("Uninstall the plugin \"{0}\"?", name), { modal: true }, ok) !== ok) return;
    await this.toolCommand(name, ["plugin", "uninstall", name]);
  }

  async scheduleRemove(id: string, name: string): Promise<void> {
    const hit = this.state?.schedules.find((s) => s.id === id);
    if (!hit) return;
    const ok = tr("Delete");
    if (await vscode.window.showWarningMessage(tr("Delete the schedule \"{0}\"?", name), { modal: true, detail: hit.path }, ok) !== ok) return;
    try {
      await vscode.workspace.fs.delete(vscode.Uri.file(hit.path.replace(/[\\/]sidecar\.json$/, "")), { recursive: true, useTrash: true });
    } catch (e) {
      void vscode.window.showErrorMessage(errorText(e));
    }
    await this.refreshTools();
  }

  openCatalog(tab?: CatalogTab): void {
    if (this.catalogPanel) { this.catalogPanel.reveal(tab); return; }
    const sub = this.deps.onDidChange(() => this.catalogPanel?.post(this.catalogInstalled()));
    this.catalogPanel = new CatalogPanel(this.deps.extensionUri, {
      loadCatalog: (force) => this.loadCatalog(force),
      installPlugin: (name, marketplace) => this.installCatalogPlugin(name, marketplace),
      addCatalogMcp: (name) => this.addCatalogMcp(name),
      addCustomMcp: (name, target, headers, env) => this.addCustomMcp(name, target, headers, env),
      installCustomPlugin: (source) => this.installCustomPlugin(source),
      addSkill: (source, scope) => this.addSkill(source, scope),
      pickFolder: (purpose) => this.pickFolder(purpose),
      catalogSnapshot: () => [{ type: "theme", ...this.deps.accent() }, this.catalogMessage(), this.catalogInstalled()],
    }, tab, () => { sub.dispose(); this.catalogPanel = undefined; });
    if (!this.state) void this.refreshTools();
  }

  private catalogMessage(): HostToCatalog {
    return { type: "catalog", plugins: this.catalogData.plugins, mcp: RECOMMENDED_MCP, errors: this.catalogData.errors, loading: this.catalogData.loading, workspace: this.deps.workspaceCwd() };
  }

  private catalogInstalled(): HostToCatalog {
    return { type: "installed", plugins: (this.state?.plugins ?? []).map((p) => p.name), mcp: (this.state?.mcp ?? []).map((s) => s.name), busy: this.state?.busy };
  }

  private async loadCatalog(force: boolean): Promise<void> {
    if (!force && this.catalogData.plugins.length) { this.catalogPanel?.post(this.catalogMessage()); return; }
    this.catalogData = { ...this.catalogData, loading: true };
    this.catalogPanel?.post(this.catalogMessage());
    const res = await fetchPluginCatalog(force);
    this.catalogData = { plugins: res.plugins.length ? res.plugins : this.catalogData.plugins, errors: res.errors, loading: false };
    for (const e of res.errors) this.deps.output.warn(`Plugin catalog: ${e}`);
    this.catalogPanel?.post(this.catalogMessage());
  }

  private async installCatalogPlugin(name: string, marketplace: string): Promise<void> {
    const hit = this.catalogData.plugins.find((p) => p.name === name && p.marketplace === marketplace);
    if (!hit) return;
    await this.toolCommand(name, pluginInstallArgs(hit));
  }

  private async addCatalogMcp(name: string): Promise<void> {
    const m = RECOMMENDED_MCP.find((x) => x.name === name);
    if (!m) return;
    if (await this.mcpExists(name)) {
      void vscode.window.showInformationMessage(tr("An MCP server named \"{0}\" already exists.", name));
      return;
    }
    const args = mcpCatalogArgs(m, this.deps.workspaceCwd());
    if (!args) { void vscode.window.showWarningMessage(tr("Open a folder first – this server works inside the workspace folder.")); return; }
    const ok = tr("Add");
    const detail = `agy ${args.join(" ")}${m.requires ? `\n\n${tr("Requires {0}.", m.requires)}` : ""}`;
    if (await vscode.window.showInformationMessage(tr("Add the MCP server \"{0}\"?", m.title), { modal: true, detail }, ok) !== ok) return;
    await this.toolCommand(name, args);
  }
}
