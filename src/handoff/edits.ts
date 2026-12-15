// Gemini-Übergabe: Änderungen aus der (nicht vertrauenswürdigen) Antwort prüfen und vorbereiten.
// Nur relative Pfade im Arbeitsordner, kein "..", keine absoluten oder UNC-Pfade, keine Symlinks nach außen,
// nichts unter .git, keine ausgeschlossenen Dateien. SEARCH muss genau einmal vorkommen.
// Angewendet wird hier nichts – das macht der Host nach Bestätigung je Datei. Ohne vscode-Abhängigkeit.
import fs from "node:fs";
import path from "node:path";
import { isExcludedPath, type GitIgnore } from "./ignore";
import { isSecretPath } from "./secrets";
import type { ParsedEdit } from "./answer";

export type PathCheck = { ok: true; rel: string } | { ok: false; reason: string };

/** Rein syntaktische Prüfung eines Pfads aus der Antwort; liefert die normalisierte Form mit "/". */
export function checkEditPath(raw: string): PathCheck {
  const p = (raw ?? "").trim().replace(/^["'`]|["'`]$/g, "");
  if (!p) return { ok: false, reason: "no file path" };
  if (/[\u0000-\u001f]/.test(p)) return { ok: false, reason: "invalid characters in path" };
  if (/^(?:[\\/]{2})/.test(p)) return { ok: false, reason: "network (UNC) paths are not allowed" };
  if (/^[\\/]/.test(p) || /^[A-Za-z]:/.test(p) || p.startsWith("~")) return { ok: false, reason: "absolute paths are not allowed" };
  if (p.includes(":")) return { ok: false, reason: "paths with ':' are not allowed" };
  const parts = p.replace(/\\/g, "/").split("/");
  if (parts.some((s) => s === "..")) return { ok: false, reason: "'..' is not allowed in paths" };
  const clean = parts.filter((s) => s && s !== ".");
  if (!clean.length || p.endsWith("/") || p.endsWith("\\")) return { ok: false, reason: "not a file path" };
  if (clean.some((s) => s.toLowerCase() === ".git")) return { ok: false, reason: "files under .git are not allowed" };
  if (clean.some((s) => /[<>"|?*]/.test(s) || /[. ]$/.test(s))) return { ok: false, reason: "invalid file name" };
  return { ok: true, rel: clean.join("/") };
}

/** Darf diese Datei überhaupt geändert werden? (Geheimnisse, Abhängigkeiten, Build, Lockfiles, Binär, .gitignore) */
export function excludedReason(rel: string, ignore?: GitIgnore): string | undefined {
  if (isSecretPath(rel)) return "files with secrets are never changed";
  if (isExcludedPath(rel)) return "this file is excluded (dependencies, build output, lockfile or binary)";
  if (ignore?.ignores(rel)) return "this file is ignored by .gitignore";
  return undefined;
}

/**
 * Pfad im Dateisystem auflösen: muss nach Auflösen aller Symlinks im Arbeitsordner liegen.
 * Für neue Dateien zählt der nächste existierende Ordner darüber.
 */
export function resolveInside(root: string, rel: string): { ok: true; abs: string; exists: boolean } | { ok: false; reason: string } {
  let realRoot: string;
  try { realRoot = fs.realpathSync.native(root); } catch { return { ok: false, reason: "the project folder is not available" }; }
  const abs = path.resolve(root, ...rel.split("/"));
  const inside = (p: string) => { const r = path.relative(realRoot, p); return !r || (!r.startsWith("..") && !path.isAbsolute(r)); };
  if (!inside(path.resolve(realRoot, ...rel.split("/")))) return { ok: false, reason: "outside the project folder" };
  let probe = abs;
  let exists = false;
  for (;;) {
    try {
      const st = fs.lstatSync(probe);
      if (probe === abs) {
        exists = true;
        if (st.isSymbolicLink()) {
          const target = fs.realpathSync.native(probe);
          if (!inside(target)) return { ok: false, reason: "symbolic link that points outside the project folder" };
        } else if (!st.isFile()) return { ok: false, reason: "not a file" };
      }
      const real = fs.realpathSync.native(probe);
      if (!inside(real)) return { ok: false, reason: "outside the project folder (via a symbolic link)" };
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return { ok: false, reason: "outside the project folder" };
      probe = parent;
    }
  }
  return { ok: true, abs, exists };
}

export interface FilePlan {
  rel: string;
  /** null = Datei existiert nicht (neu). */
  before: string | null;
  /** Ergebnis nach allen gültigen Änderungen dieser Datei. */
  after: string;
  isNew: boolean;
  /** Anzahl übernommener Änderungen. */
  applied: number;
  rejected: Array<{ index: number; reason: string }>;
}

function occurrences(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

/**
 * Änderungen je Datei planen (Reihenfolge wie in der Antwort). read liefert den aktuellen Inhalt –
 * auch ungespeicherte Änderungen im Editor – oder undefined, wenn die Datei nicht existiert.
 * Zeilenenden: verglichen wird mit LF, das Ergebnis behält das Zeilenende der Datei.
 */
export function planEdits(edits: ParsedEdit[], read: (rel: string) => string | undefined, check: (rel: string) => string | undefined = () => undefined): { plans: FilePlan[]; invalid: Array<{ index: number; path: string; reason: string }> } {
  const plans = new Map<string, FilePlan & { lf: string | null; eol: string }>();
  const invalid: Array<{ index: number; path: string; reason: string }> = [];
  edits.forEach((e, index) => {
    if (e.problem) { invalid.push({ index, path: e.path, reason: e.problem }); return; }
    const pc = checkEditPath(e.path);
    if (!pc.ok) { invalid.push({ index, path: e.path, reason: pc.reason }); return; }
    const why = check(pc.rel);
    if (why) { invalid.push({ index, path: pc.rel, reason: why }); return; }
    let plan = plans.get(pc.rel);
    if (!plan) {
      const cur = read(pc.rel);
      const eol = cur?.includes("\r\n") ? "\r\n" : "\n";
      plan = { rel: pc.rel, before: cur ?? null, after: cur ?? "", isNew: cur === undefined, applied: 0, rejected: [], lf: cur === undefined ? null : cur.replace(/\r\n/g, "\n"), eol };
      plans.set(pc.rel, plan);
    }
    const search = e.search.replace(/\r\n/g, "\n");
    const replace = e.replace.replace(/\r\n/g, "\n");
    if (!search) {
      if (plan.before !== null || plan.lf !== null) { plan.rejected.push({ index, reason: "empty SEARCH only creates new files, but this file already exists" }); return; }
      plan.lf = replace.endsWith("\n") || !replace ? replace : `${replace}\n`;
      plan.applied++;
      return;
    }
    if (plan.lf === null) { plan.rejected.push({ index, reason: "the file does not exist" }); return; }
    const n = occurrences(plan.lf, search);
    if (n === 0) { plan.rejected.push({ index, reason: "SEARCH text not found in the file" }); return; }
    if (n > 1) { plan.rejected.push({ index, reason: `SEARCH text found ${n} times – it must be unique` }); return; }
    const i = plan.lf.indexOf(search);
    plan.lf = plan.lf.slice(0, i) + replace + plan.lf.slice(i + search.length);
    plan.applied++;
  });
  const out: FilePlan[] = [];
  for (const p of plans.values()) {
    const lf = p.lf ?? "";
    out.push({ rel: p.rel, before: p.before, after: p.eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf, isNew: p.isNew, applied: p.applied, rejected: p.rejected });
  }
  return { plans: out, invalid };
}
