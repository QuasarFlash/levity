// Agent Studio: eigene Subagent-Definitionen lesen und schreiben (Markdown mit YAML-Kopf) und Team-Vorlagen.
// Format laut antigravity.google/docs/subagents: .agents/agents/<name>.md bzw. ~/.gemini/config/agents/<name>.md
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { AgentMcpRef, AgentResource, AgentResources, StudioAgent, TeamMember, TeamPreset } from "../shared/protocol";
import { stageGroups, withIds } from "../shared/team";
import { parseFrontmatter } from "./definitions";

export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
export const DEFINITION_MODELS = ["inherit", "flash", "pro"] as const;
export const COMMAND_POLICIES = ["sandbox", "auto", "eager", "off"] as const;
export const KNOWN_TOOLS = ["read_file", "edit_file", "write_file", "run_command", "send_message"];

export function agentDir(scope: StudioAgent["scope"], workspace: string | undefined, home = os.homedir()): string | undefined {
  if (scope === "global") return path.join(home, ".gemini", "config", "agents");
  return workspace ? path.join(workspace, ".agents", "agents") : undefined;
}

/** YAML-Wert: einfache Wörter ohne Anführungszeichen, sonst JSON-String (gültiges YAML). */
function yamlValue(s: string): string {
  return /^[A-Za-z][\w .,()/-]*$/.test(s) && !/^(true|false|null|yes|no|on|off)$/i.test(s) && !/[:#]/.test(s) ? s : JSON.stringify(s);
}

/** Felder, die das Formular selbst pflegt – alle anderen bleiben beim Speichern unverändert erhalten. */
const KNOWN_KEYS = new Set(["name", "description", "model", "tools", "subagent", "mainAgent", "commandExecutionPolicy", "inheritCustomizations", "mcpServers", "plugins", "skills"]);

export interface AgentWriteContext {
  /** Zieldatei – Pfade zu Plugins und Skills werden relativ dazu geschrieben, wenn sie in `root` liegen. */
  file?: string;
  /** Wurzel des Bereichs (Arbeitsbereich bzw. ~/.gemini/config). */
  root?: string;
  /** Vollständige MCP-Einträge je Name (aus der bisherigen Datei oder mcp_config.json). */
  mcpDefs?: Record<string, Record<string, unknown>>;
  /** Unbekannte Felder der bisherigen Datei (rules, hooks, agents, hidden …). */
  extra?: Record<string, unknown>;
}

const slash = (p: string) => p.split(path.sep).join("/");
const inside = (root: string, p: string) => { const r = path.relative(root, p); return !!r && !r.startsWith("..") && !path.isAbsolute(r); };

/** Pfad für die Agentendatei: relativ zur Datei, wenn im eigenen Bereich, sonst absolut. */
export function pathRef(p: string, file?: string, root?: string): string {
  if (!path.isAbsolute(p) || !file || !root || !inside(root, p)) return path.isAbsolute(p) ? slash(p) : p;
  const rel = slash(path.relative(path.dirname(file), p));
  return rel.startsWith("..") ? rel : `./${rel}`;
}

export function agentToMarkdown(a: StudioAgent, ctx: AgentWriteContext = {}): string {
  const head = [`name: ${yamlValue(a.name)}`, `description: ${yamlValue(a.description.replace(/\s+/g, " ").trim())}`];
  if (a.model !== "inherit") head.push(`model: ${a.model}`);
  if (a.tools.length) head.push("tools:", ...a.tools.map((t) => `  - ${yamlValue(t)}`));
  if (!a.subagent) head.push("subagent: false");
  if (!a.mainAgent) head.push("mainAgent: false");
  if (a.commandExecutionPolicy !== "sandbox") head.push(`commandExecutionPolicy: ${a.commandExecutionPolicy}`);
  if (a.inheritCustomizations === false) head.push("inheritCustomizations: false");
  const more: Record<string, unknown> = {};
  if (a.mcpServers?.length) more.mcpServers = a.mcpServers.map((r) => ({ ...(ctx.mcpDefs?.[r.name] ?? {}), name: r.name }));
  if (a.plugins?.length) more.plugins = a.plugins.map((p) => pathRef(p, ctx.file, ctx.root));
  if (a.skills?.length) more.skills = a.skills.map((p) => pathRef(p, ctx.file, ctx.root));
  for (const [k, v] of Object.entries(ctx.extra ?? {})) if (!KNOWN_KEYS.has(k) && v !== undefined) more[k] = v;
  if (Object.keys(more).length) head.push(YAML.stringify(more, { lineWidth: 0 }).trimEnd());
  return `---\n${head.join("\n")}\n---\n\n${a.body.trim()}\n`;
}

/** Kopf einer Agentendatei vollständig lesen (verschachtelte Einträge wie mcpServers); null, wenn kein gültiges YAML. */
export function readFrontmatter(md: string): { data: Record<string, unknown>; body: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(md);
  if (!m) return null;
  try {
    const data = YAML.parse(m[1]);
    return data && typeof data === "object" && !Array.isArray(data) ? { data, body: m[2] } : null;
  } catch { return null; }
}

const hasValues = (v: unknown) => !!v && typeof v === "object" && Object.keys(v as object).length > 0;

/** Anzeige eines MCP-Eintrags – ohne Header- und Umgebungswerte. */
export function mcpRef(name: string, rawDef: unknown): AgentMcpRef {
  const def = (rawDef && typeof rawDef === "object" ? rawDef : {}) as Record<string, unknown>;
  const url = def.url ?? def.serverUrl ?? def.httpUrl;
  const args = Array.isArray(def.args) ? def.args : [];
  const target = url ? String(url) : [def.command, ...args].filter(Boolean).map(String).join(" ");
  return { name, target, secrets: hasValues(def.env) || hasValues(def.headers) };
}

/**
 * Eintrag aus mcp_config.json als Eintrag für die Agentendatei. Nur Schlüssel aus einem Wort
 * (command, args, env, cwd, type, url, headers): die liest agy unabhängig von der Schreibweise.
 */
export function agentMcpEntry(name: string, rawDef: unknown): Record<string, unknown> {
  const def = (rawDef && typeof rawDef === "object" ? rawDef : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { name };
  const url = def.url ?? def.serverUrl ?? def.httpUrl;
  if (url) {
    out.type = "http"; out.url = String(url);
    if (hasValues(def.headers)) out.headers = def.headers;
  } else {
    if (def.command) out.command = def.command;
    if (Array.isArray(def.args) && def.args.length) out.args = def.args;
    if (hasValues(def.env)) out.env = def.env;
    if (def.cwd) out.cwd = def.cwd;
  }
  return out;
}

/** Eintrag aus skills/plugins auflösen: absolut, ~/…, relativ zur Agentendatei, dann zum Arbeitsbereich. */
export function resolveRef(entry: string, file: string, workspace?: string, home = os.homedir()): string {
  if (path.isAbsolute(entry)) return path.normalize(entry);
  if (/^~[\\/]/.test(entry)) return path.join(home, entry.slice(2));
  const cands = [path.resolve(path.dirname(file), entry), ...(workspace ? [path.resolve(workspace, entry)] : [])];
  return cands.find((c) => fs.existsSync(c)) ?? entry;
}

export function agentFromMarkdown(md: string, file: string, scope: StudioAgent["scope"], workspace?: string, home = os.homedir()): StudioAgent {
  const { data, body } = readFrontmatter(md) ?? parseFrontmatter(md);
  const str = (v: unknown) => (Array.isArray(v) ? v.join(" ") : typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
  const list = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : str(v) ? [str(v)] : []);
  const model = str(data.model);
  const policy = str(data.commandExecutionPolicy);
  const fileName = path.basename(file).toLowerCase() === "agent.md" ? path.basename(path.dirname(file)) : path.basename(file, ".md");
  const mcp = Array.isArray(data.mcpServers) ? data.mcpServers : [];
  return {
    name: str(data.name) || fileName,
    description: str(data.description).replace(/\s+/g, " ").trim(),
    model: (DEFINITION_MODELS as readonly string[]).includes(model) ? (model as StudioAgent["model"]) : "inherit",
    tools: list(data.tools),
    subagent: data.subagent !== false,
    mainAgent: data.mainAgent !== false,
    commandExecutionPolicy: (COMMAND_POLICIES as readonly string[]).includes(policy) ? (policy as StudioAgent["commandExecutionPolicy"]) : "sandbox",
    inheritCustomizations: data.inheritCustomizations !== false,
    mcpServers: mcp
      .filter((e): e is Record<string, unknown> & { name: string } => !!e && typeof e === "object" && typeof (e as { name?: unknown }).name === "string" && !!(e as { name: string }).name)
      .map((e) => mcpRef(e.name, e)),
    plugins: list(data.plugins).map((p) => resolveRef(p, file, workspace, home)),
    skills: list(data.skills).map((p) => resolveRef(p, file, workspace, home)),
    body: body.trim(),
    scope,
    path: file,
  };
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch { return undefined; }
}

/** MCP-Definitionen je Name: global, dann Arbeitsbereich (überschreibt). */
export function mcpDefinitions(workspace: string | undefined, home = os.homedir()): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of [path.join(home, ".gemini", "config", "mcp_config.json"), ...(workspace ? [path.join(workspace, ".agents", "mcp_config.json")] : [])]) {
    const s = readJson(f)?.mcpServers;
    if (s && typeof s === "object" && !Array.isArray(s)) Object.assign(out, s as Record<string, unknown>);
  }
  return out;
}

export const INVALID_FRONTMATTER = "The header of this agent file is not valid YAML. Open the file and fix it first – saving here would lose settings.";

/** Inhalt der Agentendatei beim Speichern: MCP-Definitionen und unbekannte Felder aus der bisherigen Datei übernehmen. */
export function agentFileContent(a: StudioAgent, target: string, previousPath: string | undefined, workspace: string | undefined, home = os.homedir()): string {
  let prev: Record<string, unknown> = {};
  let before = "";
  try { if (previousPath) before = fs.readFileSync(previousPath, "utf8"); } catch { /* neu */ }
  const parsed = before ? readFrontmatter(before) : null;
  // Kopf vorhanden, aber kein gültiges YAML: Überschreiben würde unbekannte Felder und MCP-Einträge löschen
  if (!parsed && /^---\r?\n[\s\S]*?\S[\s\S]*?\r?\n---/.test(before)) throw new Error(INVALID_FRONTMATTER);
  if (parsed) prev = parsed.data;
  const old = new Map<string, Record<string, unknown>>();
  if (Array.isArray(prev.mcpServers)) {
    for (const e of prev.mcpServers) {
      if (e && typeof e === "object" && typeof (e as { name?: unknown }).name === "string") {
        old.set((e as { name: string }).name, e as Record<string, unknown>);
      }
    }
  }
  const cfg = mcpDefinitions(workspace, home);
  const mcpDefs: Record<string, Record<string, unknown>> = {};
  for (const r of a.mcpServers) mcpDefs[r.name] = old.get(r.name) ?? (cfg[r.name] ? agentMcpEntry(r.name, cfg[r.name]) : { name: r.name });
  const extra = Object.fromEntries(Object.entries(prev).filter(([k]) => !KNOWN_KEYS.has(k)));
  const root = a.scope === "global" ? path.join(home, ".gemini", "config") : workspace;
  return agentToMarkdown(a, { file: target, root, mcpDefs, extra });
}

function skillInfo(dir: string): { name: string; description?: string } | undefined {
  try {
    const md = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    const { data } = readFrontmatter(md) ?? parseFrontmatter(md);
    return { name: typeof data.name === "string" && data.name ? data.name : path.basename(dir), description: typeof data.description === "string" ? data.description : undefined };
  } catch { return undefined; }
}

const subdirs = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)); } catch { return []; } };

/** Was sich einem Agenten zuordnen lässt: eingerichtete MCP-Server, installierte Plugins und Skills. */
export function listAgentResources(workspace: string | undefined, home = os.homedir()): AgentResources {
  const cfg = path.join(home, ".gemini", "config");
  const mcp = Object.entries(mcpDefinitions(workspace, home)).map(([n, d]) => mcpRef(n, d)).sort((a, b) => a.name.localeCompare(b.name));
  const plugins: AgentResource[] = [];
  const skills: AgentResource[] = [];
  const addSkills = (root: string, origin: AgentResource["origin"], plugin?: string) => {
    for (const d of subdirs(root)) { const s = skillInfo(d); if (s) skills.push({ path: d, origin, plugin, ...s }); }
  };
  if (workspace) addSkills(path.join(workspace, ".agents", "skills"), "workspace");
  addSkills(path.join(cfg, "skills"), "global");
  for (const [root, origin] of [...(workspace ? [[path.join(workspace, ".agents", "plugins"), "workspace"] as const] : []), [path.join(cfg, "plugins"), "global"] as const]) {
    for (const d of subdirs(root)) {
      const meta = readJson(path.join(d, "plugin.json"));
      const name = typeof meta?.name === "string" && meta.name ? meta.name : path.basename(d);
      plugins.push({ path: d, name, origin, description: typeof meta?.description === "string" ? meta.description : undefined });
      addSkills(path.join(d, "skills"), "plugin", name);
    }
  }
  return { mcp, plugins, skills };
}

/** Alle eigenen Agenten: <dir>/<name>.md und <dir>/<name>/agent.md, erst Arbeitsbereich, dann global. */
export function listStudioAgents(workspace: string | undefined, home = os.homedir()): StudioAgent[] {
  const out: StudioAgent[] = [];
  for (const scope of ["workspace", "global"] as const) {
    const dir = agentDir(scope, workspace, home);
    if (!dir) continue;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const file = e.isDirectory() ? path.join(dir, e.name, "agent.md") : e.name.toLowerCase().endsWith(".md") ? path.join(dir, e.name) : undefined;
      if (!file) continue;
      try { out.push(agentFromMarkdown(fs.readFileSync(file, "utf8"), file, scope, workspace, home)); } catch { /* fehlt oder unlesbar */ }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function validateAgent(a: StudioAgent): string | undefined {
  if (!AGENT_NAME_RE.test(a.name)) return "Use letters, digits, - and _ for the name (no spaces).";
  if (!a.description.trim()) return "The description is required – Antigravity uses it to decide when to delegate.";
  if (!a.body.trim()) return "Write instructions for the agent.";
  return undefined;
}

/**
 * Auftrag an den Hauptagenten. Ohne Verbindungen starten alle Mitglieder parallel; mit Verbindungen
 * („baut auf“) in Stufen: jede Stufe parallel, die nächste erst mit den Ergebnissen der vorigen.
 */
export function teamPrompt(team: TeamPreset, task: string): string {
  const members = withIds(team.members);
  const num = new Map(members.map((m, i) => [m.id!, i + 1]));
  const line = (m: TeamMember) => {
    const model = m.model && m.model !== "inherit" ? `, Model: ${m.model}` : "";
    const builds = m.after?.length ? ` Give it the results of member ${m.after.map((a) => num.get(a)).join(" and ")}.` : "";
    return `${num.get(m.id!)}. Subagent type "${m.agent}"${model} – ${m.brief.trim() || "work on your part of the task"}${builds}`;
  };
  const groups = stageGroups(members);
  const head = [`Work on this task as the team "${team.name}":`, "", task.trim(), ""];
  if (groups.length <= 1) {
    return [
      ...head,
      "Start these subagents in parallel with invoke_subagent, each with its own brief:",
      ...members.map(line),
      "",
      "Give every subagent the context it needs. Wait for all of them, then check and combine their results into one answer.",
    ].join("\n");
  }
  return [
    ...head,
    `Run the team in ${groups.length} stages with invoke_subagent. Start the subagents of a stage in parallel; start the next stage only when the previous one is finished.`,
    "",
    ...groups.flatMap((g, k) => [`Stage ${k + 1}:`, ...g.map((i) => line(members[i])), ""]),
    "Give every subagent the context it needs, including the results of the members it builds on. When the last stage is done, check and combine all results into one answer.",
  ].join("\n");
}
