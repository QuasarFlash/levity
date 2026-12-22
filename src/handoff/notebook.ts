// Gemini-Übergabe: baut genau eine kompakte, secret-redigierte Notebook-Kontextdatei
// (Projektwissen, Entscheidungsdoku, Ordnerbaum, Manifeste, schneller Code-Index)
// mit deterministischem Hash zur Veraltet-Erkennung. Ohne vscode-Abhängigkeit.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { insideRoot, realRelPath } from "../util/security";
import { isExcludedPath, looksBinary, relInside } from "./ignore";
import { estimateTokens, fenceFor } from "./pack";
import { languageOf, languages, manifests, renderTree, scanProject, type ProjectFile } from "./project";
import { isSecretPath, redactSecrets, scanSecrets } from "./secrets";

export const NOTEBOOK_PACK_VERSION = 1;
export const DEFAULT_NOTEBOOK_REL = ".levity/notebook-context.md";
export const NOTEBOOK_STATE_REL = ".levity/notebook-state.json";

const KNOWLEDGE_CANDIDATES = ["AGENTS.md", "GEMINI.md"];
const DECISION_CANDIDATES = ["docs/decisions.md", "docs/context.md"];
const README_RE = /^readme(\.(md|markdown|rst|txt))?$/i;

const MAX_DOC_CHARS = 24_000;
const MAX_README_CHARS = 8_000;
const MAX_INDEX_FILES = 300;
const MAX_INDEX_CHARS = 80_000;
const MAX_OUTLINE_FILE_BYTES = 128 * 1024;
const MAX_SYMBOLS_PER_FILE = 12;
const MAX_LINE_LEN = 300;

export interface NotebookRedaction {
  kind: string;
  line: number;
  sample: string;
}

export interface NotebookPack {
  version: number;
  markdown: string;
  /** Stabiler SHA-256-Präfix (16 Hex-Zeichen) ohne Zeitstempel – ideal zur Veraltet-Erkennung. */
  hash: string;
  bytes: number;
  estimatedTokens: number;
  fileCount: number;
  indexedFiles: number;
  truncated: boolean;
  includedDocs: string[];
  redactions: NotebookRedaction[];
}

export interface NotebookState {
  version: number;
  hash: string;
  outputPath: string;
  updatedAt: string;
  fileCount: number;
  estimatedTokens: number;
}

export type OutputPathResult =
  | { ok: true; abs: string; rel?: string; external: boolean }
  | { ok: false; reason: string };

const sha16 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const isUncPath = (p: string) => /^(?:\\\\|\/\/)/.test(p);
const hasGitSegment = (p: string) => p.replace(/\\/g, "/").split("/").some((seg) => seg.toLowerCase() === ".git");

function isSymlink(p: string): boolean {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function hasSymlinkInside(root: string, abs: string): boolean {
  const rootAbs = path.resolve(root);
  let cur = path.resolve(abs);
  while (cur !== rootAbs) {
    if (isSymlink(cur)) return true;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function deepestExistingDir(p: string): string {
  let cur = path.resolve(p);
  while (true) {
    try {
      if (fs.existsSync(cur) && fs.statSync(cur).isDirectory()) return cur;
    } catch { /* weiter nach oben laufen */ }
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

function slugifyProject(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "project";
}

function isDir(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return { text: trimmed, truncated: false };
  const cut = trimmed.lastIndexOf("\n", maxChars);
  return { text: trimmed.slice(0, cut > maxChars / 2 ? cut : maxChars).trimEnd(), truncated: true };
}

/** Löst den Zielpfad für das Notebook-Pack sicher auf (Standard: .levity/notebook-context.md). */
export function resolveNotebookOutputPath(root: string, configuredPath?: string): OutputPathResult {
  const raw = (configuredPath ?? "").trim();
  if (!raw) {
    return resolveNotebookOutputPath(root, DEFAULT_NOTEBOOK_REL);
  }
  if (raw.includes("\u0000")) return { ok: false, reason: "invalid characters in path" };
  if (isUncPath(raw)) return { ok: false, reason: "network (UNC) paths are not allowed" };

  let target: string;
  let external = false;
  if (path.isAbsolute(raw)) {
    target = path.resolve(raw);
    const maybeRel = relInside(root, target);
    external = !maybeRel;
    if (isDir(target) || (!/\.(md|txt)$/i.test(target) && !path.extname(target))) {
      const fileName = external ? `${slugifyProject(path.basename(root))}-context.md` : "notebook-context.md";
      target = path.join(target, fileName);
    }
  } else {
    if (/^[a-zA-Z]:/.test(raw)) return { ok: false, reason: "invalid characters in path" };
    const normalized = raw.replace(/\\/g, "/");
    const parts = normalized.split("/").filter(Boolean);
    if (!parts.length) return { ok: false, reason: "no file path" };
    target = path.resolve(root, ...parts);
    if (!relInside(root, target)) return { ok: false, reason: "'..' is not allowed in paths" };
    if (normalized.endsWith("/") || isDir(target)) {
      target = path.join(target, "notebook-context.md");
    }
  }

  const rel = relInside(root, target);
  if (hasGitSegment(rel ?? target)) return { ok: false, reason: "files under .git are not allowed" };
  if (isSecretPath(rel ?? target)) return { ok: false, reason: "files with secrets are never changed" };
  if (!/\.(md|txt)$/i.test(target)) return { ok: false, reason: "the Notebook pack must be a .md or .txt file" };
  const real = rel ? realRelPath(root, target) : undefined; // Windows-Kurznamen (GIT~1) auflösen
  if (real && hasGitSegment(real)) return { ok: false, reason: "files under .git are not allowed" };
  if (real && isSecretPath(real)) return { ok: false, reason: "files with secrets are never changed" };
  if (isSymlink(target)) return { ok: false, reason: "symbolic link that points outside the project folder" };

  if (rel) {
    if (hasSymlinkInside(root, target)) {
      return { ok: false, reason: "symbolic link out of the project folder" };
    }
    const ancestor = deepestExistingDir(target);
    if (ancestor !== path.resolve(root) && !insideRoot(root, ancestor)) {
      return { ok: false, reason: "symbolic link out of the project folder" };
    }
    if (fs.existsSync(target) && !insideRoot(root, target)) {
      return { ok: false, reason: "outside the project folder (via a symbolic link)" };
    }
    return { ok: true, abs: target, rel, external: false };
  }

  return { ok: true, abs: target, external: true };
}

function readSafeDoc(root: string, rel: string, maxChars: number): { text: string; truncated: boolean } | undefined {
  if (isSecretPath(rel) || isExcludedPath(rel) || hasGitSegment(rel)) return undefined;
  const full = path.join(root, ...rel.split("/"));
  if (isSymlink(full) || !insideRoot(root, full)) return undefined;
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return undefined;
    const raw = fs.readFileSync(full, "utf8");
    if (looksBinary(raw) || !raw.trim()) return undefined;
    return clipText(raw, maxChars);
  } catch {
    return undefined;
  }
}

function isIndexableCodeFile(rel: string): boolean {
  const lower = rel.toLowerCase();
  if (!/\.(?:m|c)?[jt]sx?$|\.(?:py|go|rs|cs|java|kt|kts|rb|php|swift|dart)$/.test(lower)) return false;
  if (/\.(?:min\.js|d\.ts)$/.test(lower)) return false;
  return !!languageOf(rel);
}

function fileRank(rel: string): number {
  const lower = rel.toLowerCase();
  if (/(?:^|\/)(?:test|tests|__tests__|spec|fixtures)\//.test(lower) || /\.(?:test|spec)\.[a-z0-9]+$/.test(lower)) return 2;
  if (/^(?:src|lib|app|packages|webview|core|cmd|internal)\//.test(lower)) return 0;
  return 1;
}

/** Schneller, zeilenbasierter Symbol-Auszug (ohne Editor-/Sprachserver-Abhängigkeit). */
export function extractOutline(rel: string, content: string, max = MAX_SYMBOLS_PER_FILE): string[] {
  const lower = rel.toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (label: string) => {
    if (out.length >= max || seen.has(label)) return;
    seen.add(label);
    out.push(label);
  };
  const fallback: string[] = [];
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    if (out.length >= max) break;
    if (!line || line.length > MAX_LINE_LEN) continue;
    const topLevel = !/^\s+/.test(line);

    if (/\.(?:m|c)?[jt]sx?$/.test(lower)) {
      const mExp = /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|type|enum|function|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
      if (mExp) { add(`${mExp[1]} ${mExp[2]}`); continue; }
      if (topLevel && fallback.length < max) {
        const mTop = /^(?:abstract\s+)?(?:async\s+)?(class|interface|type|enum|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
        if (mTop) fallback.push(`${mTop[1]} ${mTop[2]}`);
      }
    } else if (lower.endsWith(".py")) {
      if (!topLevel) continue;
      const m = /^(?:async\s+)?(class|def)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (!m) continue;
      const label = `${m[1]} ${m[2]}`;
      if (m[2].startsWith("_")) { if (fallback.length < max) fallback.push(label); }
      else add(label);
    } else if (lower.endsWith(".go")) {
      if (!topLevel) continue;
      const mType = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/.exec(line);
      if (mType) { add(`${mType[2]} ${mType[1]}`); continue; }
      const mFunc = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(line);
      if (mFunc) add(`func ${mFunc[1]}`);
    } else if (lower.endsWith(".rs")) {
      const mPub = /^\s*pub(?:\([^)]+\))?\s+(?:async\s+)?(fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (mPub) add(`${mPub[1]} ${mPub[2]}`);
    } else if (/\.(?:cs|java|kt|kts|swift|dart|php)$/.test(lower)) {
      const m = /^\s*(?:public\s+|export\s+|internal\s+|final\s+|abstract\s+|data\s+|sealed\s+|open\s+)*(class|interface|enum|record|struct|object|protocol|mixin|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (m) add(`${m[1]} ${m[2]}`);
    } else if (lower.endsWith(".rb")) {
      const m = /^\s*(class|module|def)\s+([A-Za-z_][A-Za-z0-9_:]*)/.exec(line);
      if (m) add(`${m[1]} ${m[2]}`);
    }
  }

  for (const label of fallback) {
    if (out.length >= max) break;
    add(label);
  }
  return out;
}

function readIndexableText(root: string, f: ProjectFile): string | undefined {
  if (f.size > MAX_OUTLINE_FILE_BYTES) return undefined;
  const full = path.join(root, ...f.rel.split("/"));
  if (isSymlink(full) || !insideRoot(root, full)) return undefined;
  try {
    const raw = fs.readFileSync(full, "utf8");
    return looksBinary(raw) ? undefined : raw;
  } catch {
    return undefined;
  }
}

/** Baut das komplette Notebook-Pack als einzelne, secret-redigierte Markdown-Datei. */
export function buildNotebookPack(root: string, opts: { excludeRel?: string } = {}): NotebookPack {
  const scan = scanProject(root);
  const selfExcluded = new Set<string>([DEFAULT_NOTEBOOK_REL.toLowerCase(), NOTEBOOK_STATE_REL.toLowerCase()]);
  if (opts.excludeRel) selfExcluded.add(opts.excludeRel.toLowerCase());
  const files = scan.files.filter((f) => !selfExcluded.has(f.rel.toLowerCase()));

  const projectName = path.basename(path.resolve(root));
  const includedDocs: string[] = [];
  const sections: string[] = [];

  sections.push(`# ${projectName} — Levity Notebook Context`);
  sections.push([
    `Format: Levity Notebook Pack v${NOTEBOOK_PACK_VERSION}`,
    "Purpose: Stable project reference (rules, architecture, tree, manifests, symbol index) for Gemini Notebook.",
    "Important: Volatile source code for @@EDIT patches is NOT stored here. Always rely on the live files included in the current Slim Handoff message when generating exact @@SEARCH / @@REPLACE blocks.",
    "Security: Generated locally with secret paths excluded and detected secret patterns redacted.",
  ].join("\n"));

  const langSummary = languages(files);
  const overview = [
    `- Files indexed in tree: ${files.length}${scan.truncated ? "+" : ""}`,
    ...(langSummary.length ? [`- Languages: ${langSummary.join(", ")}`] : []),
  ];
  sections.push(`## Overview\n${overview.join("\n")}`);

  const manifestList = manifests(root, files);
  if (manifestList.length) {
    const body = manifestList.map((m) => `### ${m.file}\n${m.lines.map((l) => `- ${l}`).join("\n")}`).join("\n\n");
    sections.push(`## Manifests & Scripts\n\n${body}`);
  }

  let primaryKnowledge: string | undefined;
  for (const cand of KNOWLEDGE_CANDIDATES) {
    const doc = readSafeDoc(root, cand, MAX_DOC_CHARS);
    if (doc) {
      primaryKnowledge = cand;
      includedDocs.push(cand);
      const fence = fenceFor(doc.text);
      sections.push(`## Project Rules (${cand}${doc.truncated ? " [truncated]" : ""})\n\n${fence}markdown\n${doc.text}\n${fence}`);
      break;
    }
  }
  if (!primaryKnowledge) {
    const readme = files.find((f) => !f.rel.includes("/") && README_RE.test(f.rel))?.rel;
    if (readme) {
      const doc = readSafeDoc(root, readme, MAX_README_CHARS);
      if (doc) {
        includedDocs.push(readme);
        const fence = fenceFor(doc.text);
        sections.push(`## README (${readme}${doc.truncated ? " [truncated]" : ""})\n\n${fence}markdown\n${doc.text}\n${fence}`);
      }
    }
  }

  for (const cand of DECISION_CANDIDATES) {
    const doc = readSafeDoc(root, cand, MAX_DOC_CHARS);
    if (doc) {
      includedDocs.push(cand);
      const fence = fenceFor(doc.text);
      sections.push(`## Decisions & Architecture Notes (${cand}${doc.truncated ? " [truncated]" : ""})\n\n${fence}markdown\n${doc.text}\n${fence}`);
    }
  }

  sections.push(`## Folder Tree\n\n\`\`\`text\n${renderTree(files, 4, 20, 220)}\n\`\`\``);

  const codeFiles = files
    .filter((f) => isIndexableCodeFile(f.rel))
    .sort((a, b) => fileRank(a.rel) - fileRank(b.rel) || a.rel.localeCompare(b.rel));
  const indexLines: string[] = [];
  let indexChars = 0;
  let indexTruncated = false;

  for (const f of codeFiles) {
    if (indexLines.length >= MAX_INDEX_FILES || indexChars >= MAX_INDEX_CHARS) {
      indexTruncated = true;
      break;
    }
    const content = readIndexableText(root, f);
    if (content === undefined) continue;
    const syms = extractOutline(f.rel, content);
    const line = syms.length ? `- \`${f.rel}\`: ${syms.join(", ").slice(0, 240)}` : `- \`${f.rel}\``;
    indexLines.push(line);
    indexChars += line.length + 1;
  }

  if (indexLines.length) {
    sections.push(
      `## Code Index (${indexLines.length}${indexTruncated ? "+" : ""} files)\n\n${indexLines.join("\n")}` +
      (indexTruncated ? "\n\n[… remaining files omitted to keep the Notebook pack compact]" : ""),
    );
  }

  const rawMarkdown = sections.join("\n\n") + "\n";
  const findings = scanSecrets(rawMarkdown, "notebook");
  const markdown = redactSecrets(rawMarkdown, findings);
  const redactions = findings.map((f) => ({ kind: f.kind, line: f.line, sample: f.sample }));
  const hash = sha16(markdown);

  return {
    version: NOTEBOOK_PACK_VERSION,
    markdown,
    hash,
    bytes: Buffer.byteLength(markdown, "utf8"),
    estimatedTokens: estimateTokens(markdown),
    fileCount: files.length,
    indexedFiles: indexLines.length,
    truncated: scan.truncated || indexTruncated,
    includedDocs,
    redactions,
  };
}

/** Von Levity erzeugt (oder leer)? Nur dann darf der Export die Datei überschreiben. */
function isNotebookPackFile(file: string): boolean {
  try {
    const text = fs.readFileSync(file, "utf8");
    return !text.trim() || text.includes("Format: Levity Notebook Pack");
  } catch { return false; }
}

/** Schreibt das Pack sicher an den aufgelösten Zielpfad (inkl. Symlink-Prüfung). */
export function writeNotebookPackFile(root: string, pack: NotebookPack, configuredPath?: string): OutputPathResult {
  const out = resolveNotebookOutputPath(root, configuredPath);
  if (!out.ok) return out;
  fs.mkdirSync(path.dirname(out.abs), { recursive: true });
  if (isSymlink(out.abs)) return { ok: false, reason: "symbolic link that points outside the project folder" };
  if (out.rel && (hasSymlinkInside(root, out.abs) || (fs.existsSync(out.abs) && !insideRoot(root, out.abs)))) {
    return { ok: false, reason: "symbolic link out of the project folder" };
  }
  if (fs.existsSync(out.abs) && !isNotebookPackFile(out.abs)) {
    return { ok: false, reason: "a different file already exists there" };
  }
  fs.writeFileSync(out.abs, pack.markdown, "utf8");
  return out;
}

export function readNotebookState(root: string): NotebookState | undefined {
  const full = path.join(root, ...NOTEBOOK_STATE_REL.split("/"));
  if (isSymlink(full) || hasSymlinkInside(root, full) || !insideRoot(root, full)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as Partial<NotebookState>;
    if (typeof parsed.hash !== "string" || typeof parsed.outputPath !== "string") return undefined;
    return {
      version: typeof parsed.version === "number" ? parsed.version : NOTEBOOK_PACK_VERSION,
      hash: parsed.hash,
      outputPath: parsed.outputPath,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      fileCount: typeof parsed.fileCount === "number" ? parsed.fileCount : 0,
      estimatedTokens: typeof parsed.estimatedTokens === "number" ? parsed.estimatedTokens : 0,
    };
  } catch {
    return undefined;
  }
}

export function writeNotebookState(root: string, state: NotebookState): boolean {
  const full = path.join(root, ...NOTEBOOK_STATE_REL.split("/"));
  if (hasSymlinkInside(root, full) || isSymlink(full)) return false;
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const ancestor = deepestExistingDir(full);
  if (ancestor !== path.resolve(root) && !insideRoot(root, ancestor)) return false;
  fs.writeFileSync(full, JSON.stringify(state, null, 2) + "\n", "utf8");
  return true;
}

/** Prüft, ob das gespeicherte Notebook-Pack noch zum aktuellen Repo-Stand passt. */
export function checkNotebookPack(
  root: string,
  state: NotebookState | undefined,
  configuredPath?: string,
): { stale: boolean; reason: "missing" | "changed" | "ok"; pack: NotebookPack; target: OutputPathResult } {
  const target = resolveNotebookOutputPath(root, configuredPath);
  const pack = buildNotebookPack(root, target.ok && target.rel ? { excludeRel: target.rel } : {});
  if (!state || !target.ok || !fs.existsSync(target.abs)) {
    return { stale: true, reason: "missing", pack, target };
  }
  if (state.hash !== pack.hash || state.outputPath !== target.abs || state.version !== NOTEBOOK_PACK_VERSION) {
    return { stale: true, reason: "changed", pack, target };
  }
  return { stale: false, reason: "ok", pack, target };
}
