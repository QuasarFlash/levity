// Änderungskarte: merkt sich je Antwort den Ausgangsstand aller Dateien, die agy anfasst,
// und berechnet am Ende, was sich geändert hat. Ohne vscode-Abhängigkeit (testbar).
//
// Vermessen mit agy 1.5.27: Das erste tool_call-Ereignis (kind "edit", mit locations) kommt,
// BEVOR agy schreibt → Platte lesen ergibt den alten Stand. Nach dem Schreiben enthält der
// diff-Inhalt den vollständigen oldText/newText (neue Dateien: ohne oldText).
// Löschen per Shell-Befehl ist für Levity unsichtbar.
import fs from "node:fs";
import path from "node:path";
import type { ChangedFile, ChangeSet } from "../shared/protocol";
import { normalizeAgyPath, pathKey } from "../util/paths";

const MAX_BYTES = 2 * 1024 * 1024;
const FILE_KINDS = new Set(["edit", "delete", "move"]);

/** undefined = Ausgangsstand unbekannt, null = Datei gab es nicht. */
type Snapshot = string | null | undefined;

/**
 * UTF-8 (BOM bleibt als Zeichen erhalten); alles andere (z. B. Windows-1252) als latin1, also ein Zeichen je Byte.
 * So geht beim Zurückschreiben kein Byte verloren.
 */
function decode(buf: Buffer): { text: string; encoding: "utf8" | "latin1" } {
  try { return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf), encoding: "utf8" }; }
  catch { return { text: buf.toString("latin1"), encoding: "latin1" }; }
}

function encodingOf(file: string): "utf8" | "latin1" {
  try { return decode(fs.readFileSync(file)).encoding; } catch { return "utf8"; }
}

export function readSnapshot(file: string): Snapshot {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_BYTES) return undefined;
    const text = decode(fs.readFileSync(file)).text;
    return text.includes("\u0000") ? undefined : text; // Binärdateien nicht verfolgen
  } catch (e: any) {
    return e?.code === "ENOENT" ? null : undefined;
  }
}

/** Zeilen hinzugefügt/entfernt (LCS; bei sehr großen Dateien grobe Schätzung). */
export function lineDiffStats(before: string | null, after: string | null): { added: number; removed: number } {
  const a = before === null ? [] : splitLines(before);
  const b = after === null ? [] : splitLines(after);
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const x = a.slice(s, ea), y = b.slice(s, eb);
  if (x.length * y.length > 4_000_000) {
    const count = new Map<string, number>();
    for (const l of x) count.set(l, (count.get(l) ?? 0) + 1);
    let common = 0;
    for (const l of y) { const c = count.get(l) ?? 0; if (c > 0) { common++; count.set(l, c - 1); } }
    return { added: y.length - common, removed: x.length - common };
  }
  let prev = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const cur = new Array<number>(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  const lcs = prev[y.length];
  return { added: y.length - lcs, removed: x.length - lcs };
}

function splitLines(s: string): string[] {
  if (s === "") return [];
  const lines = s.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Gleiche Datei, gleicher Schlüssel: Windows-Kurznamen (KM-RUF~1) und Groß-/Kleinschreibung
 * werden über den echten Pfad aufgelöst – auch für Dateien, die es noch nicht gibt (über den Ordner).
 */
export function canonicalPath(file: string): string {
  try { return fs.realpathSync.native(file); } catch { /* gibt es (noch) nicht */ }
  try { return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)); } catch { return file; }
}

interface Entry { file: string; before: Snapshot; encoding?: "utf8" | "latin1" }
export interface RecordedChange {
  file: string; before: Snapshot; after: string | null;
  /** Kodierung, in der `before` gelesen wurde (für restoreFile). */
  encoding?: "utf8" | "latin1";
}

let setSeq = 0;

export class ChangeTracker {
  private entries = new Map<string, Entry>();

  constructor(private readonly read: (file: string) => Snapshot = readSnapshot) {}

  get size(): number { return this.entries.size; }

  /** Wertet ein ACP-Update aus (tool_call / tool_call_update). */
  observe(u: any): void {
    if (!u || (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update")) return;
    const diffs: any[] = (u.content ?? []).filter((c: any) => c?.type === "diff" && typeof c.path === "string");
    if (!FILE_KINDS.has(u.kind) && !diffs.length) return;
    const late = u.status === "completed" || u.status === "failed";
    const paths = new Set<string>();
    for (const l of u.locations ?? []) if (typeof l?.path === "string") paths.add(normalizeAgyPath(l.path));
    for (const d of diffs) paths.add(normalizeAgyPath(d.path));
    for (const p of paths) {
      const file = canonicalPath(path.normalize(p));
      const key = pathKey(file);
      const diff = diffs.find((d) => pathKey(canonicalPath(path.normalize(normalizeAgyPath(d.path)))) === key);
      const known = this.entries.get(key);
      if (!known) {
        // Zu spät gesehen (schon geschrieben)? Dann nur der oldText aus dem Diff.
        const before: Snapshot = late ? (typeof diff?.oldText === "string" ? diff.oldText : undefined) : this.read(file);
        this.entries.set(key, { file, before, encoding: !late && typeof before === "string" ? encodingOf(file) : "utf8" });
      } else if (known.before === undefined && typeof diff?.oldText === "string") {
        known.before = diff.oldText;
      }
    }
  }

  /** Ende der Antwort: tatsächliche Änderungen ermitteln und den Tracker leeren. */
  finish(rel: (file: string) => string): { set: ChangeSet; records: Map<string, RecordedChange> } | undefined {
    const files: ChangedFile[] = [];
    const records = new Map<string, RecordedChange>();
    for (const { file, before, encoding } of this.entries.values()) {
      const after = this.read(file);
      if (after === undefined || before === after) continue; // nicht lesbar (zu groß/binär) oder unverändert
      const status: ChangedFile["status"] = after === null ? "deleted" : before === null ? "added" : "modified";
      const stats = before === undefined ? { added: 0, removed: 0 } : lineDiffStats(before, after);
      files.push({ path: file, rel: rel(file), status, ...stats, undoable: before !== undefined });
      records.set(pathKey(file), { file, before, after, encoding });
    }
    this.entries.clear();
    if (!files.length) return undefined;
    return { set: { id: `c${++setSeq}-${Date.now()}`, files }, records };
  }
}

/** Setzt eine Datei auf ihren Ausgangsstand zurück (null = Datei entfernen). */
export function restoreFile(file: string, before: string | null, encoding: "utf8" | "latin1" = "utf8"): void {
  if (before === null) {
    try { fs.unlinkSync(file); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, before, encoding);
}
