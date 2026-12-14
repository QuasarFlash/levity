// Findet die Markdown-Definitionen von Agenten (für die Hover-Vorschau).
// Eigene Agenten: <root>/agents/*.md und <root>/plugins/*/agents/*.md,
// <root> = .agents|.agent|_agents|_agent (vom Arbeitsbereich aufwärts bis zum Repo-Root) und ~/.gemini/config.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentDefinition } from "../shared/protocol";

const ROOT_NAMES = [".agents", ".agent", "_agents", "_agent"];

/** Eigene Kurzbeschreibungen der in agy eingebauten Agententypen (keine Datei vorhanden). */
export const BUILTIN_AGENTS: Record<string, string> = {
  main: "The main agent of this session – the one you are talking to.",
  self: "A copy of the main agent with the same tools, used for parallel or isolated work.",
  research: "Read-only research agent: reads files, searches code and the web, and reports findings back.",
  browser: "Browser agent: navigates web pages, clicks, fills in forms and extracts information.",
  deepagent: "Long-running autonomous agent for large, multi-step tasks.",
  "review-agent": "Reviews code and changes for bugs, risks and style issues.",
};

export interface Frontmatter { [k: string]: string | string[] | boolean }

/** Kleiner YAML-Teilparser: flache Schlüssel, Strings, Booleans, Listen ([a, b] oder "- a"). */
export function parseFrontmatter(md: string): { data: Frontmatter; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(md);
  if (!m) return { data: {}, body: md };
  const data: Frontmatter = {};
  let listKey: string | null = null; // "key:" gefolgt von "- a"-Zeilen
  let blockKey: string | null = null; // "key: >-" bzw. "|" gefolgt von eingerückten Textzeilen
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const indented = /^\s+/.test(raw);
    const item = /^\s*-\s+(.*)$/.exec(raw);
    if (item && listKey) {
      const arr = Array.isArray(data[listKey]) ? (data[listKey] as string[]) : [];
      arr.push(unquote(item[1].trim()));
      data[listKey] = arr;
      continue;
    }
    if (indented && (blockKey || listKey)) {
      const key = (blockKey ?? listKey)!;
      const prev = typeof data[key] === "string" ? (data[key] as string) : "";
      data[key] = prev ? `${prev} ${raw.trim()}` : raw.trim();
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].replace(/\s+#.*$/, "").trim();
    listKey = blockKey = null;
    if (val === "") { listKey = key; continue; }
    if (/^[>|][-+]?$/.test(val)) { data[key] = ""; blockKey = key; continue; }
    if (/^\[.*\]$/.test(val)) data[key] = val.slice(1, -1).split(",").map((s) => unquote(s.trim())).filter(Boolean);
    else if (val === "true" || val === "false") data[key] = val === "true";
    else data[key] = unquote(val);
  }
  return { data, body: m[2] };
}

function unquote(s: string): string {
  return s.replace(/^["'](.*)["']$/, "$1");
}

export function customRoots(workspace: string | readonly string[] | undefined, home = os.homedir()): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const k = process.platform === "win32" ? p.toLowerCase() : p;
    if (!seen.has(k)) { seen.add(k); roots.push(p); }
  };
  const workspaces = typeof workspace === "string" ? [workspace] : Array.isArray(workspace) ? workspace : [];
  for (const ws of workspaces) {
    if (!ws) continue;
    let dir = path.resolve(ws);
    for (let i = 0; i < 12; i++) {
      for (const n of ROOT_NAMES) add(path.join(dir, n));
      if (fs.existsSync(path.join(dir, ".git"))) break;
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  add(path.join(home, ".gemini", "config"));
  return roots;
}

export function findAgentFiles(roots: string[]): string[] {
  const files: string[] = [];
  const mdIn = (dir: string) => {
    try { for (const f of fs.readdirSync(dir)) if (f.toLowerCase().endsWith(".md")) files.push(path.join(dir, f)); } catch { /* fehlt */ }
  };
  for (const r of roots) {
    mdIn(path.join(r, "agents"));
    try {
      for (const p of fs.readdirSync(path.join(r, "plugins"))) mdIn(path.join(r, "plugins", p, "agents"));
    } catch { /* fehlt */ }
  }
  return files;
}

export class AgentDefinitions {
  private cache?: { at: number; byName: Map<string, AgentDefinition> };

  constructor(private readonly workspace: () => string | readonly string[] | undefined, private readonly ttlMs = 10_000) {}

  private load(): Map<string, AgentDefinition> {
    if (this.cache && Date.now() - this.cache.at < this.ttlMs) return this.cache.byName;
    const byName = new Map<string, AgentDefinition>();
    // Höhere Priorität zuerst gefunden → nicht überschreiben
    for (const file of findAgentFiles(customRoots(this.workspace()))) {
      try {
        const md = fs.readFileSync(file, "utf8");
        const { data, body } = parseFrontmatter(md);
        const name = String(data.name ?? path.basename(file, ".md"));
        const description = Array.isArray(data.description) ? data.description.join(" ") : (data.description as string | undefined);
        // Ohne YAML-Kopf anzeigen (sonst wird er als Überschrift dargestellt); Beschreibung kursiv voran
        const markdown = [description ? `*${description}*` : "", body.trim()].filter(Boolean).join("\n\n") || md;
        if (!byName.has(name)) byName.set(name, { source: "custom", name, path: file, description, markdown });
      } catch { /* ignorieren */ }
    }
    this.cache = { at: Date.now(), byName };
    return byName;
  }

  definitionFor(typeName: string): AgentDefinition | undefined {
    const custom = this.load().get(typeName);
    if (custom) return custom;
    const builtin = BUILTIN_AGENTS[typeName];
    if (builtin) return { source: "builtin", name: typeName, description: builtin, markdown: builtin };
    return undefined;
  }
}
