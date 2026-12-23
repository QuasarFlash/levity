// Gemini-Übergabe: sammelt beim Klick frisch die Teile des Pakets – lokal, ohne agy oder eine andere KI.
//  Schicht 1 Projektkarte (Baum, Sprachen, Manifeste, Symbole), Schicht 2 Projektwissen,
//  Schicht 3 Aufgabe (Frage, Auswahl, offene Datei, @-Dateien, direkte Importe, Probleme, Git-Diff).
// Editor, Diagnosen, Git und Symbole kommen über deps (der Host nutzt vscode, Tests nicht).
import fs from "node:fs";
import path from "node:path";
import { isBinaryName, isExcludedPath, looksBinary, relInside, GitIgnore } from "./ignore";
import { isSecretPath } from "./secrets";
import { insideRoot, realRelPath } from "../util/security";
import { checkEditPath } from "./edits";
import { pathKey } from "../util/paths";
import { directImports, languageOf, projectKnowledge, renderProjectMap, scanProject, type ProjectScan } from "./project";
import { relatedFiles } from "./related";
import type { HandoffMirror } from "../shared/protocol";
import type { SourcePart } from "./pack";

export interface Problem { line: number; severity: "error" | "warning"; message: string }

export interface ContextDeps {
  /** Aktueller Text (ungespeicherte Editor-Änderungen eingeschlossen); undefined = nicht lesbar. */
  readText(abs: string): string | undefined;
  problems(abs: string): Problem[];
  /** `git diff` dieser Dateien (relativ zur Wurzel); undefined ohne Git. */
  gitDiff(root: string, rels: string[]): Promise<string | undefined>;
  /** Namen wichtiger Funktionen und Klassen (mit Zeitlimit, zwischengespeichert). */
  symbols(abs: string): Promise<string[]>;
}

export interface CollectRequest {
  root?: string;
  question: string;
  selection?: { abs?: string; startLine: number; endLine: number; text: string; lang?: string };
  openFile?: string;
  mentions?: string[];
  /** Stufe "Groß": vom Nutzer gewählte ganze Dateien. */
  largeFiles?: string[];
  /** Nachforderung: nur diese Dateien (relativ) – sonst nichts außer der Frage. */
  needFiles?: string[];
  /** Letzte Chat-Nachrichten aus dem laufenden Levity-Chat (für Rückfragen wie „zu 3.“). */
  chatContext?: string;
  /** Rückspiegelung: Ergebnisse, Gedanken, Plan, Änderungen und Fehler seit dem letzten Handoff. */
  mirror?: HandoffMirror;
}

export interface Skipped { label: string; reason: string }

/** Größere Dateien werden nicht mitgeschickt (auch nicht in "Groß"). */
export const MAX_FILE_CHARS = 400_000;
const MAX_IMPORTS = 8;
/** Selbst gefundene Dateien zur Frage: ohne offene Datei mehr als mit. */
const MAX_RELATED = 4;
const MAX_RELATED_WITH_OPEN = 2;
const MAX_SYMBOL_FILES = 8;
const MAX_PROBLEMS = 40;

const LANG_ID: Record<string, string> = { ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", mjs: "js", cjs: "js", py: "python", cs: "csharp", go: "go", rs: "rust", java: "java", kt: "kotlin", rb: "ruby", php: "php", json: "json", md: "markdown", yml: "yaml", yaml: "yaml", html: "html", css: "css", scss: "scss", sh: "bash", ps1: "powershell", sql: "sql", toml: "toml", xml: "xml", vue: "vue", svelte: "svelte", c: "c", cpp: "cpp", h: "c", hpp: "cpp", swift: "swift", dart: "dart" };
export const fenceLang = (name: string) => LANG_ID[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? "";

/** .gitignore-Regeln für einen Pfad: Wurzel, .git/info/exclude und alle Ordner auf dem Weg. */
export function ignoreFor(root: string, rel: string): GitIgnore {
  const ig = new GitIgnore();
  const read = (f: string) => { try { return fs.readFileSync(f, "utf8"); } catch { return undefined; } };
  const top = read(path.join(root, ".gitignore"));
  if (top) ig.add(top);
  const ex = read(path.join(root, ".git", "info", "exclude"));
  if (ex) ig.add(ex);
  const parts = rel.split("/").slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    const t = read(path.join(root, ...dir.split("/"), ".gitignore"));
    if (t) ig.add(t, dir);
  }
  return ig;
}

interface Gate { ok: true; abs: string; rel?: string; label: string; text: string }
type GateResult = Gate | { ok: false; label: string; reason: string };

/** Warum diese Datei (nach Pfad) nie ins Paket darf; geprüft wird der genannte UND der echte Pfad (Symlinks, Kurznamen). */
function blockedPath(root: string, abs: string, ignore?: GitIgnore): string | undefined {
  const rel = relInside(root, abs);
  if (!rel) return "outside the project folder";
  if (process.platform === "win32" && rel.includes(":")) return "paths with ':' are not allowed"; // NTFS-Datenströme wie .env::$DATA
  if (!insideRoot(root, abs)) return "symbolic link out of the project folder";
  const real = realRelPath(root, abs);
  if (!real) return "symbolic link out of the project folder";
  for (const r of real === rel ? [rel] : [rel, real]) {
    if (isSecretPath(r)) return "may contain secrets – never shared";
    if (isExcludedPath(r)) return "excluded (dependencies, build output, lockfile or binary)";
    if ((ignore ?? ignoreFor(root, r)).ignores(r)) return "ignored by .gitignore";
  }
  return undefined;
}

/** Darf diese Datei ins Paket? (im Projekt, kein Symlink nach außen, kein Geheimnis, nicht ausgeschlossen/ignoriert, Text) */
export function gateFile(root: string | undefined, abs: string, readText: (abs: string) => string | undefined, ignore?: GitIgnore): GateResult {
  let rel: string | undefined;
  let label = path.basename(abs);
  if (root) {
    rel = relInside(root, abs);
    if (!rel) return { ok: false, label, reason: "outside the project folder" };
    label = rel;
    const why = blockedPath(root, abs, ignore);
    if (why) return { ok: false, label, reason: why };
  } else {
    if (isSecretPath(label)) return { ok: false, label, reason: "may contain secrets – never shared" };
    if (isBinaryName(label)) return { ok: false, label, reason: "binary file" };
  }
  const text = readText(abs);
  if (text === undefined) return { ok: false, label, reason: "could not be read" };
  if (looksBinary(text)) return { ok: false, label, reason: "binary file" };
  if (text.length > MAX_FILE_CHARS) return { ok: false, label, reason: "too large" };
  return { ok: true, abs, rel, label, text };
}

/** Alle Teile für eine Frage (Reihenfolge = Reihenfolge im Paket). */
export async function collectSources(req: CollectRequest, deps: ContextDeps): Promise<{ parts: SourcePart[]; skipped: Skipped[] }> {
  const parts: SourcePart[] = [{ key: "question", kind: "question", label: "Question", text: req.question }];
  const skipped: Skipped[] = [];
  const root = req.root && fs.existsSync(req.root) ? req.root : undefined;
  const seen = new Set<string>();
  const fileKey = (g: Gate) => `file:${g.rel ?? g.abs}`;
  const addFile = (g: GateResult, kind: SourcePart["kind"]) => {
    if (!g.ok) { if (!skipped.some((s) => s.label === g.label)) skipped.push({ label: g.label, reason: g.reason }); return undefined; }
    const seenKey = pathKey(g.abs);
    if (seen.has(seenKey)) return undefined;
    seen.add(seenKey);
    const key = fileKey(g);
    parts.push({ key, kind, label: g.label, rel: g.rel ?? g.label, lang: fenceLang(g.label), text: g.text });
    return g;
  };

  if (req.selection?.text.trim()) {
    const lines = req.selection.startLine === req.selection.endLine ? `line ${req.selection.startLine}` : `lines ${req.selection.startLine}–${req.selection.endLine}`;
    const relSel = req.selection.abs && root ? relInside(root, req.selection.abs) : undefined;
    const where = req.selection.abs ? relSel ?? path.basename(req.selection.abs) : "";
    // Auswahl aus einer Geheimnis-Datei nie mitnehmen (innerhalb des Roots nur rel prüfen, damit z. B. ein Repo unter .docker/ nicht fälschlich blockiert wird)
    const secretSel = req.selection.abs
      ? (relSel ? isSecretPath(relSel) : isSecretPath(req.selection.abs))
      : false;
    if (secretSel) skipped.push({ label: where, reason: "may contain secrets – never shared" });
    else parts.push({ key: "selection", kind: "selection", label: where ? `${where}, ${lines}` : lines, rel: where || undefined, lang: req.selection.lang ?? fenceLang(where), text: req.selection.text });
  }

  // Nachforderung: nur die verlangten Dateien
  if (req.needFiles) {
    if (!root) { for (const n of req.needFiles) skipped.push({ label: n, reason: "no project folder is open" }); return { parts, skipped }; }
    for (const raw of req.needFiles) {
      // Die Wunschliste kommt aus der (nicht vertrauenswürdigen) Antwort
      const chk = checkEditPath(raw);
      if (!chk.ok) { skipped.push({ label: raw, reason: chk.reason }); continue; }
      const rel = chk.rel;
      const abs = path.resolve(root, ...rel.split("/"));
      if (!relInside(root, abs)) { skipped.push({ label: rel, reason: "outside the project folder" }); continue; }
      if (!fs.existsSync(abs) && deps.readText(abs) === undefined) { skipped.push({ label: rel, reason: "does not exist" }); continue; }
      addFile(gateFile(root, abs, deps.readText), "need");
    }
    return { parts, skipped };
  }

  if (req.mirror) {
    if (req.mirror.summary?.trim()) parts.push({ key: "mirror:summary", kind: "summary", label: "Execution result", text: req.mirror.summary.trim() });
    if (req.mirror.thoughts?.trim()) parts.push({ key: "mirror:thoughts", kind: "thoughts", label: "Thoughts & reasoning", text: req.mirror.thoughts.trim() });
    if (req.mirror.plan?.trim()) parts.push({ key: "mirror:plan", kind: "plan", label: "Plan status", text: req.mirror.plan.trim() });
    if (req.mirror.changes?.trim()) parts.push({ key: "mirror:changes", kind: "changes", label: "Changed files", text: req.mirror.changes.trim() });
    if (req.mirror.toolErrors?.trim()) parts.push({ key: "mirror:errors", kind: "toolErrors", label: "Failed tool/test output", text: req.mirror.toolErrors.trim() });
  } else if (req.chatContext?.trim()) {
    parts.push({ key: "chat:recent", kind: "chat", label: "Recent chat", text: req.chatContext.trim() });
  }

  const involved: Gate[] = [];
  if (req.openFile) { const g = addFile(gateFile(root, req.openFile, deps.readText), "openFile"); if (g) involved.push(g); }
  for (const m of req.mentions ?? []) { const g = addFile(gateFile(root, m, deps.readText), "mention"); if (g) involved.push(g); }
  for (const f of req.largeFiles ?? []) addFile(gateFile(root, f, deps.readText), "large");

  let scan: ProjectScan | undefined;
  if (root) {
    scan = scanProject(root);
    const fileSet = new Set(scan.files.map((f) => f.rel));
    // Direkte Importe (eine Ebene) der offenen und der @-Dateien
    const imports: string[] = [];
    for (const g of [...involved]) {
      if (!g.rel) continue;
      for (const r of directImports(g.rel, g.text, (c) => fileSet.has(c))) if (!imports.includes(r)) imports.push(r);
    }
    for (const rel of imports.slice(0, MAX_IMPORTS)) {
      const g = addFile(gateFile(root, path.join(root, ...rel.split("/")), deps.readText, scan.ignore), "import");
      if (g) involved.push(g);
    }
    // Hat der Nutzer nichts Bestimmtes gewählt, passende Dateien zur Frage suchen – sonst sähe Gemini keinen Code
    if (!req.mirror && !req.mentions?.length && !req.selection?.text.trim() && !req.largeFiles?.length) {
      const readScanned = (rel: string) => deps.readText(path.join(root, ...rel.split("/")));
      for (const rel of relatedFiles(req.question, scan.files, readScanned, involved.length ? MAX_RELATED_WITH_OPEN : MAX_RELATED)) {
        const g = addFile(gateFile(root, path.join(root, ...rel.split("/")), deps.readText, scan.ignore), "related");
        if (g) involved.push(g);
      }
    }
  }

  // Fehlermeldungen der beteiligten Dateien
  const probs: string[] = [];
  for (const g of involved) {
    for (const p of deps.problems(g.abs)) {
      if (probs.length >= MAX_PROBLEMS) break;
      probs.push(`${g.rel ?? g.label}:${p.line} ${p.severity}: ${p.message.split("\n")[0]}`);
    }
  }
  if (probs.length) parts.push({ key: "problems", kind: "problems", label: "Problems", text: probs.join("\n") });

  const diffRels = [...new Set([...involved.map((g) => g.rel).filter((r): r is string => !!r), ...(req.mirror?.rels ?? []).filter((rel) => {
    // Von agy geänderte Dateien: dieselben Regeln wie für ganze Dateien, sonst stünden Geheimnisse im Diff
    const why = root ? blockedPath(root, path.resolve(root, rel)) : undefined;
    if (why && !skipped.some((s) => s.label === rel)) skipped.push({ label: rel, reason: why });
    return !why;
  })])];
  if (root && diffRels.length) {
    const diff = await deps.gitDiff(root, diffRels).catch(() => undefined);
    if (diff?.trim()) parts.push({ key: "diff", kind: "diff", label: "git diff", text: diff.trimEnd() });
  }

  if (root) {
    const k = projectKnowledge(root);
    if (k) parts.push({ key: "knowledge", kind: "knowledge", label: k.file, rel: k.file, text: k.text, truncated: k.truncated });
    const symbols = new Map<string, string[]>();
    for (const g of involved.slice(0, MAX_SYMBOL_FILES)) {
      if (!g.rel || !languageOf(g.rel)) continue;
      const s = await deps.symbols(g.abs).catch(() => []);
      if (s.length) symbols.set(g.rel, s);
    }
    parts.push({ key: "map", kind: "map", label: "Project map", text: renderProjectMap(root, scan!, symbols) });
  }
  return { parts, skipped };
}
