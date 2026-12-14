// Projektansicht: alles, was agy für ein Projekt liest oder anlegt.
// Fundorte laut agy's eigener Anleitung (builtin/skills/agy-customizations):
//   - Regeln: GEMINI.md / AGENTS.md in jedem Ordner vom Arbeitsordner aufwärts bis zum Repo-Root
//   - Anpassungs-Wurzeln .agents|.agent|_agents|_agent (gleicher Weg) und global ~/.gemini/config:
//       rules/*.md, rules.json, skills/<name>/SKILL.md, skills.json, plugins.json, hooks.json, mcp_config.json
//   - agy-Projekte: ~/.gemini/config/projects/<id>.json (Name, Ordner, Berechtigungen)
//   - Gehirn je Sitzung: ~/.gemini/antigravity-cli/brain/<id>/ (scratch, .user_uploaded, .system_generated/…)
// Alles defensiv: fehlende oder unbekannte Dateien führen nur zu weniger Einträgen.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentNode, AgentStep, ProjectFileInfo } from "../shared/protocol";
import { normalizeAgyPath, pathKey } from "../util/paths";
import { readSubagents, type SubagentRecord } from "./brain";
import { stepLabel } from "./replay";
import { format } from "../shared/lang";

export type ProjectFile = ProjectFileInfo;
export interface Customizations { rules: ProjectFile[]; skills: ProjectFile[]; workflows: ProjectFile[]; config: ProjectFile[] }

const ROOT_NAMES = [".agents", ".agent", "_agents", "_agent"];
const RULE_FILES = ["GEMINI.md", "AGENTS.md"];
const CONFIG_FILES = ["mcp_config.json", "hooks.json", "skills.json", "plugins.json", "rules.json"];

const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const list = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };

/** Ordner vom Arbeitsbereich aufwärts bis zum Repo-Root (Ordner mit .git) – so sucht agy. */
export function ancestorDirs(workspace: string, max = 12): string[] {
  const out: string[] = [];
  let dir = path.resolve(workspace);
  for (let i = 0; i < max; i++) {
    out.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return out;
}

export function findCustomizations(workspace: string | undefined, home = os.homedir()): Customizations {
  const out: Customizations = { rules: [], skills: [], workflows: [], config: [] };
  const seen = new Set<string>();
  const globalRoot = path.join(home, ".gemini", "config");
  const detail = (file: string, scope: ProjectFile["scope"]) => {
    const dir = path.dirname(file);
    if (scope === "global") return `~/${path.relative(home, dir).replace(/\\/g, "/")}`;
    const rel = workspace ? path.relative(workspace, dir).replace(/\\/g, "/") : dir;
    return rel || undefined;
  };
  const add = (target: ProjectFile[], file: string, scope: ProjectFile["scope"], label = path.basename(file)) => {
    const key = pathKey(file);
    if (seen.has(key) || !isFile(file)) return;
    seen.add(key);
    target.push({ label, path: file, scope, detail: detail(file, scope) });
  };
  const scanRoot = (root: string, scope: ProjectFile["scope"]) => {
    for (const e of list(path.join(root, "rules"))) if (e.isFile() && e.name.toLowerCase().endsWith(".md")) add(out.rules, path.join(root, "rules", e.name), scope);
    for (const e of list(path.join(root, "skills"))) if (e.isDirectory()) add(out.skills, path.join(root, "skills", e.name, "SKILL.md"), scope, e.name);
    for (const e of list(path.join(root, "workflows"))) if (e.isFile() && e.name.toLowerCase().endsWith(".md")) add(out.workflows, path.join(root, "workflows", e.name), scope);
    for (const c of CONFIG_FILES) add(out.config, path.join(root, c), scope);
  };
  if (workspace) {
    for (const dir of ancestorDirs(workspace)) {
      for (const n of RULE_FILES) add(out.rules, path.join(dir, n), "project");
      for (const r of ROOT_NAMES) scanRoot(path.join(dir, r), "project");
    }
  }
  for (const n of RULE_FILES) add(out.rules, path.join(globalRoot, n), "global");
  scanRoot(globalRoot, "global");
  return out;
}

export interface AgyProject { id: string; name: string; file: string; folders: string[]; grants: { key: string; value: string }[] }

/** agy-Projekt, zu dessen Ordnern der Arbeitsbereich gehört (~/.gemini/config/projects/*.json). */
export function findAgyProject(workspace: string | undefined, home = os.homedir()): AgyProject | undefined {
  if (!workspace) return undefined;
  const dir = path.join(home, ".gemini", "config", "projects");
  const want = pathKey(workspace);
  for (const e of list(dir)) {
    if (!e.isFile() || !e.name.endsWith(".json")) continue;
    const file = path.join(dir, e.name);
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      const resources: unknown[] = Array.isArray(j?.projectResources?.resources) ? j.projectResources.resources : [];
      const folders = resources
        .map((r) => (r && typeof (r as { folderUri?: unknown }).folderUri === "string" ? normalizeAgyPath((r as { folderUri: string }).folderUri) : ""))
        .filter(Boolean);
      if (!folders.some((f) => pathKey(f) === want)) continue;
      const grants = Object.entries((j.permissionGrants ?? {}) as Record<string, unknown>)
        .filter(([k]) => k !== "v2Migrated")
        .map(([key, v]) => ({ key, value: typeof v === "string" ? v : JSON.stringify(v).slice(0, 200) }));
      return { id: String(j.id ?? e.name.replace(/\.json$/, "")), name: String(j.name ?? path.basename(workspace)), file, folders, grants };
    } catch { /* unlesbar */ }
  }
  return undefined;
}

export interface BrainContents {
  dir: string;
  exists: boolean;
  subagents: SubagentRecord[];
  messages: number;
  steps: ProjectFile[];
  scratch: ProjectFile[];
  uploads: ProjectFile[];
}

/** Dateien im Gehirn-Ordner einer Sitzung (Unterordner rekursiv, höchstens `limit` Einträge je Gruppe). */
export function readBrainContents(root: string, sessionId: string, limit = 200): BrainContents {
  const dir = path.join(root, sessionId);
  const sys = path.join(dir, ".system_generated");
  const files = (base: string): ProjectFile[] => {
    const out: ProjectFile[] = [];
    const walk = (d: string, depth: number) => {
      for (const e of list(d)) {
        if (out.length >= limit) return;
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 4) walk(p, depth + 1);
        else if (e.isFile()) out.push({ label: path.relative(base, p).replace(/\\/g, "/"), path: p, scope: "project" });
      }
    };
    walk(base, 0);
    return out.sort((a, b) => a.label.localeCompare(b.label));
  };
  const steps = list(path.join(sys, "steps"))
    .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
    .map((e) => Number(e.name))
    .sort((a, b) => a - b)
    .flatMap((n) => {
      const out = path.join(sys, "steps", String(n), "output.txt");
      return isFile(out) ? [{ label: `Step ${n}`, path: out, scope: "project" as const }] : [];
    })
    .slice(0, limit);
  return {
    dir,
    exists: fs.existsSync(dir),
    subagents: readSubagents(path.join(sys, "subagents")),
    messages: list(path.join(sys, "messages")).filter((e) => e.isFile() && e.name.endsWith(".json") && e.name !== "read.json").length,
    steps,
    scratch: files(path.join(dir, "scratch")),
    uploads: files(path.join(dir, ".user_uploaded")),
  };
}

// ---------- Lesbares Protokoll eines Agenten (Markdown) ----------

const time = (at?: string) => {
  const d = at ? new Date(at) : undefined;
  return d && Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
};
const KIND_LABEL: Record<AgentStep["kind"], string> = { tool: "", text: "Answer", result: "Result", message: "Message", system: "System" };
/** agy verpackt die Nutzeranfrage in interne Tags (<USER_REQUEST>, <ADDITIONAL_METADATA> …): Anfrage herausholen, Rest weg. */
export function cleanStepText(s: string): { text: string; user: boolean } {
  const m = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (m) return { text: m[1].trim(), user: true };
  return { text: s.replace(/<([A-Z][A-Z_]{2,})>[\s\S]*?<\/\1>/g, "").trim(), user: false };
}
/** Text als Markdown-Zitat, ohne dass er die Struktur des Dokuments stört. */
const quote = (s: string) => s.trim().split(/\r?\n/).map((l) => `> ${l.replace(/^#+\s/, "")}`).join("\n");

export type Translator = (msg: string, ...args: (string | number)[]) => string;
const defaultTr: Translator = (msg, ...args) => (args.length ? format(msg, args) : msg);

export function agentMarkdown(
  nodeId: string,
  nodes: AgentNode[],
  scrub: (s: string) => string = (s) => s,
  tr: Translator = defaultTr,
): string {
  const node = nodes.find((n) => n.id === nodeId);
  if (!node) return `# ${tr("Not found")}\n\n${tr("This agent's files are no longer in agy's brain folder.")}\n`;
  const name = (id: string) => nodes.find((n) => n.id === id)?.role ?? (id ? id.slice(0, 8) : "?");
  const tok = node.tokens.input + node.tokens.output;
  const meta = [node.typeName, node.model, tok ? `${tok.toLocaleString("en")} ${tr("tokens")}` : "", `${node.stepCount} ${tr("steps")}`,
    node.startedAt ? `${new Date(node.startedAt).toLocaleString()}` : ""].filter(Boolean).join(" · ");
  const out: string[] = [`# ${scrub(node.role)}`, "", meta, ""];
  if (node.parentId) out.push(tr("Started by **{0}**", scrub(name(node.parentId))), "");
  if (node.prompt) out.push(`## ${tr("Brief")}`, "", quote(scrub(node.prompt)), "");
  const kids = nodes.filter((n) => n.parentId === node.id);
  if (kids.length) out.push(`## ${tr("Subagents")}`, "", ...kids.map((k) => `- **${scrub(k.role)}** (${k.typeName}${k.model ? `, ${k.model}` : ""}) – ${k.stepCount} ${tr("steps")}`), "");
  out.push(`## ${tr("Steps")}`, "");
  if (node.stepCount > node.steps.length) out.push(`*${tr("{0} earlier steps not shown.", node.stepCount - node.steps.length)}*`, "");
  if (!node.steps.length) out.push(`*${tr("No steps recorded.")}*`, "");
  for (const s of node.steps) {
    const t = time(s.at);
    if (s.kind === "tool") { out.push(`- ${t ? `\`${t}\` ` : ""}**${scrub(stepLabel(s))}**`); continue; }
    const { text: raw, user } = cleanStepText(s.text ?? "");
    const text = scrub(raw);
    if (!text) continue;
    out.push("", `**${user ? tr("You") : tr(KIND_LABEL[s.kind])}**${t ? ` · \`${t}\`` : ""}`, "", quote(text), "");
  }
  if (node.messages.length) {
    out.push("", `## ${tr("Messages received")}`, "");
    for (const m of node.messages) {
      out.push(`### ${scrub(name(m.from))} → ${scrub(name(m.to))}${m.at ? ` · ${time(m.at)}` : ""}`, "", quote(scrub(m.text || m.title || "")), "");
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}
