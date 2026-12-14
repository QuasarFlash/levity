// MCP-Server, Plugins und Zeitpläne von agy lesen und über die agy-CLI ändern.
// Lesen direkt aus ~/.gemini/config (schnell, ohne Prozess); Schreiben nur über die CLI,
// damit agy seine Dateien selbst pflegt. Zeitpläne legt agy über /automation an.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type { McpServerInfo, PluginInfo, ScheduleInfo } from "../shared/protocol";
import { hasLeadingDash } from "../util/security";

export function agyConfigDir(): string {
  return path.join(os.homedir(), ".gemini", "config");
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch { return undefined; }
}

/** mcp_config.json → Liste ohne Header- und Umgebungswerte (die können Geheimnisse enthalten). */
export function parseMcpConfig(json: unknown): McpServerInfo[] {
  const servers = (json as { mcpServers?: unknown } | undefined)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  return Object.entries(servers as Record<string, unknown>).map(([name, raw]) => {
    const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const url = s.serverUrl ?? s.url ?? s.httpUrl;
    const args = Array.isArray(s.args) ? s.args : [];
    const target = url ? String(url) : [s.command, ...args].filter(Boolean).map(String).join(" ");
    return { name, type: url ? "http" : "stdio", target, disabled: !!s.disabled } satisfies McpServerInfo;
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export function readMcpServers(dir = agyConfigDir()): McpServerInfo[] {
  return parseMcpConfig(readJson(path.join(dir, "mcp_config.json")));
}

/** args eines Zeitplans: ["CRON_TZ=Europe/Berlin 0 9 * * 1", "--reuse-conversation", "agentapi", "new-conversation", "--", "<prompt>"] */
export function parseScheduleArgs(args: unknown): { cron: string; timeZone?: string; prompt: string; reuse: boolean } | undefined {
  if (!Array.isArray(args) || typeof args[0] !== "string") return undefined;
  const m = /^\s*CRON_TZ=(\S+)\s+(.+)$/.exec(args[0]);
  const sep = args.indexOf("--");
  return {
    cron: (m ? m[2] : args[0]).trim(),
    timeZone: m?.[1],
    prompt: sep >= 0 ? args.slice(sep + 1).map(String).join(" ") : "",
    reuse: args.includes("--reuse-conversation"),
  };
}

export function readSchedules(dir = agyConfigDir()): ScheduleInfo[] {
  const root = path.join(dir, "sidecars");
  let ids: string[] = [];
  try { ids = fs.readdirSync(root); } catch { return []; }
  const out: ScheduleInfo[] = [];
  for (const id of ids) {
    const file = path.join(root, id, "sidecar.json");
    const json = readJson(file);
    if (json?.builtin !== "schedule") continue;
    const a = parseScheduleArgs(json.args);
    if (!a) continue;
    out.push({ id, name: String(json.display_name ?? id), description: json.description ? String(json.description) : undefined, path: file, ...a });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function runAgy(agyPath: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(agyPath, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((String(stderr).trim() || String(stdout).trim() || err.message)));
      else resolve(String(stdout));
    });
  });
}

export async function readPlugins(agyPath: string): Promise<PluginInfo[]> {
  const out = await runAgy(agyPath, ["plugin", "list", "--json"]);
  const idx = out.indexOf("[");
  const list: unknown = idx >= 0 ? JSON.parse(out.slice(idx)) : [];
  if (!Array.isArray(list)) return [];
  return list.map((raw) => {
    const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      name: String(p.name ?? ""),
      enabled: p.enabled !== false,
      version: p.version ? String(p.version) : undefined,
      source: p.source ? String(p.source) : undefined,
      skills: Array.isArray(p.skills) ? p.skills.map(String) : [],
    };
  }).filter((p) => p.name);
}

/** Befehlszeile für "MCP-Server hinzufügen": Name + Befehl oder URL (Leerzeichen trennen Argumente). */
export function mcpAddArgs(name: string, commandOrUrl: string, opts: { headers?: string[]; env?: string[] } = {}): string[] | undefined {
  const n = name.trim();
  const parts = commandOrUrl.trim().match(/"[^"]*"|\S+/g)?.map((s) => s.replace(/^"(.*)"$/, "$1")) ?? [];
  if (!/^[\w.-]+$/.test(n) || hasLeadingDash(n) || !parts.length) return undefined;
  const http = parts.length === 1 && /^https?:\/\//i.test(parts[0]);
  // Optionen müssen vor dem Namen stehen; Kopfzeilen nur für http, Umgebungsvariablen nur für Befehle
  const flags = http
    ? (opts.headers ?? []).map((h) => h.trim()).filter((h) => /^[^:\s]+:\s*\S/.test(h)).flatMap((h) => ["--header", h])
    : (opts.env ?? []).map((e) => e.trim()).filter((e) => /^[A-Za-z_][\w]*=/.test(e)).flatMap((e) => ["--env", e]);
  return http ? ["mcp", "add", ...flags, n, parts[0]] : ["mcp", "add", ...flags, n, "--", ...parts];
}
