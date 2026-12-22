// Schwarm-Replay: baut aus dem brain-Ordner eine vollständige Zeitleiste einer Sitzung
// (alle Agenten mit allen Schritten, Nachrichten zwischen Agenten), bereinigt um lokale Pfade.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentNode, AgentStep, ReplayAgent, ReplayAnalyticsMeta, ReplayData, ReplaySessionChoice, ReplayStep } from "../shared/protocol";
import { isValidSessionId } from "../util/security";
import { BrainReader } from "./brain";

const MAX_STEPS = 20_000;
const ARG_KEYS = ["AbsolutePath", "TargetFile", "FilePath", "File", "Path", "path", "DirectoryPath", "SearchPath", "CommandLine", "Command", "Query", "Url", "Pattern"];
const FILE_ARG_KEYS = ["AbsolutePath", "TargetFile", "FilePath", "File", "Path", "path"];
const WRITE_TOOLS = new Set(["edit_file", "write_file", "replace_file_content", "multi_replace_file_content", "write_to_file", "create_file", "apply_patch"]);
const READ_TOOLS = new Set(["read_file", "view_file", "view_file_outline", "view_code_item"]);

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** Markdown aus agys Texten für die einzeilige Anzeige entfernen: Links → Linktext, keine **, `, #. */
export function plainText(s: string): string {
  return s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ");
}

/** Ersetzt Arbeitsbereich-, Home-Pfade (inkl. Windows-8.3-Kurznamen) und offensichtliche Secrets/Tokens. */
export function scrubber(workspace: string | undefined, home = os.homedir()): (s: string) => string {
  const variants = (p: string) => {
    const f = p.replace(/\\/g, "/").replace(/\/+$/, "");
    const out = [f, f.replace(/\//g, "\\"), f.replace(/\//g, "\\\\"), "/" + f];
    // Windows 8.3-Kurzname für Home-Benutzerordner (z. B. C:\Users\KM-RUF~1)
    const winUser = /^([A-Za-z]:\/Users\/)([^/]+)$/i.exec(f);
    if (winUser) {
      const user = winUser[2].replace(/[^A-Za-z0-9]/g, "");
      if (user.length > 6) {
        const shortBase = `${winUser[1]}${user.slice(0, 6).toUpperCase()}~`;
        out.push(shortBase, shortBase.replace(/\//g, "\\"), shortBase.replace(/\//g, "\\\\"));
      }
    }
    // Git-Bash-Schreibweise: C:/Users/x → /c/Users/x
    const drive = /^([A-Za-z]):(\/.*)$/.exec(f);
    if (drive) out.push(`/${drive[1].toLowerCase()}${drive[2]}`);
    return [...new Set(out)];
  };
  const rules: [RegExp, string][] = [];
  const add = (p: string | undefined, to: string) => {
    if (!p) return;
    for (const v of variants(p).sort((a, b) => b.length - a.length)) {
      const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const suffix = v.endsWith("~") ? "\\d+(?=[\\\\/'\"\\s,;:|)\\]]|$)" : "(?=[\\\\/'\"\\s,;:|)\\]]|$)";
      rules.push([new RegExp(escaped + suffix, /^[A-Za-z]:/.test(v) || /^\/[A-Za-z][:/]/.test(v) ? "gi" : "g"), to]);
    }
  };
  add(workspace, ".");
  add(home, "~");
  // Secrets/Tokens in Befehlszeilen, URLs und Headern redigieren
  const secretRules: [RegExp, string][] = [
    // Ohne END-Zeile (gekürzter Text) bis zum Schluss redigieren
    [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]"],
    [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED]"],
    [/\b((?:sk|github_pat_|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AIza|AKIA|ASIA|npm_|ya29\.|AQ\.)[A-Za-z0-9_.-]{12,})\b/g, "[REDACTED]"],
    [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]"],
    [/([?&](?:token|api_?key|key|secret|password|auth|access_token)=)[^&\s"'<>]+/gi, "$1[REDACTED]"],
    [/(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi, "$1[REDACTED]@"],
    // Auch mit Vor- und Nachsilbe (GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY); Zählwerte wie max_tokens bleiben
    [/(\b[A-Z0-9_]{0,40}(?:TOKEN(?!S)|SECRET|API_?KEY|ACCESS_KEY|PASSWORD|PASSWD)[A-Z0-9_]{0,40}\s*[=:]\s*["']?)[^\s"'&;,}]+/gi, "$1[REDACTED]"],
    [/("(?:api_?key|secret|password|access_?token|auth_?token|client_?secret)"\s*:\s*")[^"]+(")/gi, "$1[REDACTED]$2"],
    [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED EMAIL]"],
  ];
  return (s: string) => {
    let out = rules.reduce((t, [re, to]) => t.replace(re, to), s);
    out = secretRules.reduce((t, [re, to]) => t.replace(re, to), out);
    return out;
  };
}

export function stepLabel(s: AgentStep): string {
  if (s.kind === "tool") {
    const a = s.args ?? {};
    const key = ARG_KEYS.find((k) => typeof a[k] === "string" && a[k]);
    return clip(`${s.tool ?? "tool"}${key ? ` ${a[key] as string}` : ""}`, 160);
  }
  return clip(plainText(s.text ?? ""), s.kind === "result" ? 240 : 400);
}

function extractFileInfo(s: AgentStep, scrub: (t: string) => string): { file?: string; fileOp?: "read" | "write" | "exec" } {
  if (s.kind !== "tool") return {};
  const tool = s.tool ?? "";
  if (tool === "run_command") return { fileOp: "exec" };
  const fileOp: "read" | "write" | undefined = WRITE_TOOLS.has(tool) ? "write" : READ_TOOLS.has(tool) ? "read" : undefined;
  const args = s.args ?? {};
  const key = FILE_ARG_KEYS.find((k) => typeof args[k] === "string" && (args[k] as string).trim());
  let file: string | undefined;
  if (key) {
    const cleaned = scrub((args[key] as string).trim()).replace(/\\/g, "/").replace(/^\.\//, "");
    if (cleaned) file = cleaned;
  }
  return { ...(file ? { file } : {}), ...(fileOp ? { fileOp } : {}) };
}

function toStep(s: AgentStep, scrub: (t: string) => string): ReplayStep {
  return {
    at: s.at ?? "",
    kind: s.kind,
    tool: s.tool,
    label: scrub(stepLabel(s)),
    ...(s.tokens ? { tokens: s.tokens } : {}),
    ...extractFileInfo(s, scrub),
    ...(s.isError ? { isError: true } : {}),
  };
}

function toAgent(n: AgentNode, scrub: (t: string) => string): ReplayAgent {
  return {
    id: n.id, parentId: n.parentId, role: scrub(n.role), typeName: n.typeName, model: n.model,
    tokens: n.tokens.input + n.tokens.output,
    inputTokens: n.tokens.input,
    outputTokens: n.tokens.output,
    cacheTokens: n.tokens.cache,
    start: n.startedAt, end: n.lastActivityAt,
    steps: n.steps.filter((s) => s.at).map((s) => toStep(s, scrub)),
  };
}

export interface KnownReplaySession {
  sessionId: string;
  title?: string;
  updatedAt?: string;
}

function normCase(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isOutsideRelative(diff: string): boolean {
  return !diff || diff === ".." || diff.startsWith(`..${path.sep}`) || diff.startsWith("../") || path.isAbsolute(diff);
}

/** Resolves a scrubbed relative file path strictly inside `workspaceRoot`, returning `undefined` on escape or non-file. */
export function resolveWorkspaceFile(workspaceRoot: string | undefined, relPath: string): string | undefined {
  if (typeof workspaceRoot !== "string" || !workspaceRoot.trim() || typeof relPath !== "string") return undefined;
  const clean = relPath.trim();
  if (!clean || clean.includes("\0")) return undefined;
  if (/^[~/\\]|^[A-Za-z]:/.test(clean) || path.isAbsolute(clean)) return undefined;
  const rel = clean.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!rel || rel === "." || /^[~/\\]|^[A-Za-z]:/.test(rel) || path.isAbsolute(rel)) return undefined;

  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, rel);
  if (isOutsideRelative(path.relative(normCase(root), normCase(target)))) return undefined;

  try {
    if (!fs.statSync(target).isFile()) return undefined;
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(target);
    if (isOutsideRelative(path.relative(normCase(realRoot), normCase(realTarget)))) return undefined;
    return target;
  } catch {
    return undefined;
  }
}

function transcriptStat(brainRoot: string, sessionId: string): fs.Stats | undefined {
  try {
    const st = fs.statSync(path.join(brainRoot, sessionId, ".system_generated", "logs", "transcript.jsonl"));
    return st.isFile() ? st : undefined;
  } catch {
    return undefined;
  }
}

/** Collects, deduplicates, and sorts newest-first replayable sessions from known metadata and brain transcripts. */
export function collectReplaySessions(
  brainRoot: string,
  known: readonly KnownReplaySession[],
  opts: { deletedIds?: ReadonlySet<string>; customTitles?: Record<string, string>; limit?: number } = {},
): ReplaySessionChoice[] {
  const limit = opts.limit ?? 50;
  const deletedIds = opts.deletedIds;
  const customTitles = opts.customTitles ?? {};
  const knownById = new Map<string, KnownReplaySession>();

  for (const entry of known) {
    if (!isValidSessionId(entry.sessionId) || deletedIds?.has(entry.sessionId)) continue;
    const prev = knownById.get(entry.sessionId);
    if (!prev) {
      knownById.set(entry.sessionId, { ...entry });
    } else {
      knownById.set(entry.sessionId, {
        sessionId: entry.sessionId,
        title: prev.title?.trim() ? prev.title : entry.title,
        updatedAt: prev.updatedAt ?? entry.updatedAt,
      });
    }
  }

  let brainEntries: fs.Dirent[] = [];
  try {
    brainEntries = fs.readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    brainEntries = [];
  }

  const subagentIds = new Set<string>();
  for (const dir of brainEntries) {
    if (!dir.isDirectory() || !isValidSessionId(dir.name)) continue;
    try {
      const subDir = path.join(brainRoot, dir.name, ".system_generated", "subagents");
      for (const f of fs.readdirSync(subDir)) {
        if (f.endsWith(".json")) subagentIds.add(f.slice(0, -5));
      }
    } catch {
      // No subagents dir
    }
  }

  const items = new Map<string, { choice: ReplaySessionChoice; sortMs: number }>();

  for (const [id, k] of knownById) {
    const st = transcriptStat(brainRoot, id);
    if (!st) continue;
    const parsedMs = k.updatedAt ? Date.parse(k.updatedAt) : NaN;
    const hasKnownTime = Number.isFinite(parsedMs);
    const sortMs = hasKnownTime ? parsedMs : st.mtimeMs;
    const updatedAt = hasKnownTime ? k.updatedAt! : st.mtime.toISOString();
    const rawTitle = customTitles[id]?.trim() || k.title?.trim() || id.slice(0, 8);
    items.set(id, {
      choice: { sessionId: id, title: rawTitle, updatedAt },
      sortMs,
    });
  }

  for (const dir of brainEntries) {
    if (!dir.isDirectory() || !isValidSessionId(dir.name)) continue;
    const id = dir.name;
    if (deletedIds?.has(id) || items.has(id)) continue;
    if (subagentIds.has(id) && !knownById.has(id)) continue;
    const st = transcriptStat(brainRoot, id);
    if (!st) continue;
    const rawTitle = customTitles[id]?.trim() || id.slice(0, 8);
    items.set(id, {
      choice: { sessionId: id, title: rawTitle, updatedAt: st.mtime.toISOString() },
      sortMs: st.mtimeMs,
    });
  }

  return [...items.values()]
    .sort((a, b) => (b.sortMs - a.sortMs) || a.choice.sessionId.localeCompare(b.choice.sessionId))
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.choice);
}

export function buildReplay(
  root: string,
  sessionId: string,
  opts: { title: string; workspace?: string; home?: string; locale: string; version: string; analytics?: ReplayAnalyticsMeta },
): ReplayData {
  const reader = new BrainReader(root, MAX_STEPS);
  const nodes = reader.readTree(sessionId, { rootTitle: opts.title, now: 0 });
  const scrub = scrubber(opts.workspace, opts.home);
  const agents = nodes.map((n) => toAgent(n, scrub));
  const seen = new Set<string>();
  const messages: ReplayData["messages"] = [];
  for (const n of nodes) {
    for (const m of n.messages) {
      if (seen.has(m.id) || !m.at) continue;
      seen.add(m.id);
      messages.push({ from: m.from, to: m.to, at: m.at, title: m.title ? scrub(m.title) : undefined, text: scrub(clip(plainText(m.text), 600)) });
    }
  }
  messages.sort((a, b) => a.at.localeCompare(b.at));
  const times = [...agents.flatMap((a) => [a.start, a.end, ...a.steps.map((s) => s.at)]), ...messages.map((m) => m.at)]
    .filter((t): t is string => !!t && Number.isFinite(Date.parse(t))).sort();
  return {
    title: scrub(opts.title), sessionId, start: times[0], end: times[times.length - 1],
    agents, messages, locale: opts.locale, version: opts.version, createdAt: new Date().toISOString(),
    ...(opts.analytics ? { analytics: opts.analytics } : {}),
  };
}

function safeJson(v: unknown): string {
  return JSON.stringify(v)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/<\/script/gi, "<\\/script");
}

/** Eigenständige HTML-Datei: Replay-Oberfläche + Daten, ohne Netzwerkzugriffe und mit Hash-CSP. */
/** `i18n` = Skript mit der Übersetzungstabelle (siehe i18nScript), leer = Englisch. */
export function replayHtml(data: ReplayData, js: string, css: string, themeVars: string, i18n = "", compare?: ReplayData): string {
  const json = safeJson(data);
  const compareScript = compare ? `window.__LEVITY_REPLAY_COMPARE__=${safeJson(compare)};` : "";
  const safeJs = js.replace(/<\/script/gi, "<\\/script");
  const bootScript = `${i18n.replace(/<\/script/gi, "<\\/script")}window.__LEVITY_REPLAY__=${json};${compareScript}window.acquireVsCodeApi=function(){return{postMessage:function(){},getState:function(){},setState:function(){}}};`;
  const sha256 = (s: string) => `'sha256-${crypto.createHash("sha256").update(s, "utf8").digest("base64")}'`;
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "connect-src 'none'",
    "img-src data:",
    "style-src 'unsafe-inline'",
    `script-src ${sha256(bootScript)} ${sha256(safeJs)}`,
  ].join("; ");
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!DOCTYPE html>
<html lang="${esc(data.locale)}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="generator" content="Levity ${esc(data.version)}">
<title>${esc(data.title)} – Levity replay</title>
<style>:root{${themeVars.replace(/<\/style/gi, "<\\/style")}}html,body{background:var(--vscode-editor-background);color:var(--vscode-foreground);margin:0}</style>
<style>${css.replace(/<\/style/gi, "<\\/style")}</style>
</head>
<body>
<div id="root"></div>
<script>${bootScript}</script>
<script>${safeJs}</script>
</body>
</html>
`;
}
