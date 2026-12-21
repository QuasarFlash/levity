// Gemini-Übergabe: liest die Antwort aus der Zwischenablage. Tolerant (mit oder ohne Codeblock-Zäune,
// CRLF/LF), aber streng bei der Struktur: Änderungen gibt es nur bei vollständiger Antwort mit @@END.
// Die Antwort ist nicht vertrauenswürdig – hier wird nur gelesen, nie etwas angewendet.
import { PACKAGE_HEADER } from "./pack";

export interface ParsedEdit {
  path: string;
  search: string;
  replace: string;
  /** Unvollständig (z. B. @@REPLACE fehlt) → wird nicht angeboten. */
  problem?: string;
}

export type ParsedAnswer =
  | { status: "empty" }
  /** In der Zwischenablage liegt noch das gesendete Paket. */
  | { status: "package"; id?: string }
  /** Keine Marken: als normale Textantwort zeigen. */
  | { status: "plain"; text: string }
  | { status: "ok" | "incomplete" | "foreign"; id: string; answer: string; edits: ParsedEdit[]; needs: string[]; complete: boolean };

/** Höchstens so viele NEED-Dateien je Antwort. */
export const MAX_NEEDS = 5;

const MARKER = /^\s{0,3}@@(LEVITY|ANSWER|EDIT|SEARCH|REPLACE|NEED|END)(?:[ \t]+(.*?))?[ \t]*$/;

/** Ein vollständig umschließender Codeblock (``` oder ````, auch ~~~) wird entfernt. */
function stripOuterFence(text: string): string {
  const m = /^\s*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1\s*$/.exec(text);
  return m ? m[2] : text;
}

/** Zeile aus einem Inhalt: "@@@…" ist eine geschützte "@@…"-Zeile. */
const unescape = (line: string) => (line.startsWith("@@@") ? line.slice(1) : line);

export function parseAnswer(raw: string, opts: { knownIds: readonly string[]; packageText?: string }): ParsedAnswer {
  const text = (raw ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return { status: "empty" };
  const norm = (s: string) => s.replace(/\r\n?/g, "\n").trim();
  if (opts.packageText && norm(opts.packageText) === norm(text)) return { status: "package" };
  const header = new RegExp(`^${PACKAGE_HEADER} (\\S+)\\s*$`, "m").exec(text);
  if (header && /^===== BEGIN PROJECT DATA|^## Answer format/m.test(text)) return { status: "package", id: header[1] };

  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s{0,3}@@LEVITY[ \t]+\S+[ \t]*$/.test(l));
  if (start < 0) return { status: "plain", text: stripOuterFence(text).trim() };
  const id = lines[start].trim().split(/\s+/)[1];
  // Ende: das letzte "@@END" (eine "@@END"-Zeile im Inhalt müsste "@@@END" heißen)
  let end = -1;
  for (let i = lines.length - 1; i > start; i--) if (/^\s{0,3}@@END[ \t]*$/.test(lines[i])) { end = i; break; }
  const complete = end > start;
  const body = lines.slice(start + 1, complete ? end : undefined);
  // Ohne @@END: einen schließenden Zaun am Schluss nicht als Inhalt zählen
  if (!complete) while (body.length && /^\s*(`{3,}|~{3,})\s*$/.test(body[body.length - 1])) body.pop();

  const answer: string[] = [];
  const edits: ParsedEdit[] = [];
  const needs: string[] = [];
  let section: "none" | "answer" | "search" | "replace" | "edit" = "none";
  let cur: { path: string; search?: string[]; replace?: string[] } | undefined;
  const closeEdit = () => {
    if (!cur) return;
    const problem = !cur.search ? "missing @@SEARCH" : !cur.replace ? "missing @@REPLACE" : undefined;
    edits.push({ path: cur.path, search: (cur.search ?? []).join("\n"), replace: (cur.replace ?? []).join("\n"), problem });
    cur = undefined;
  };
  for (const line of body) {
    const m = MARKER.exec(line);
    if (m && m[1] !== "LEVITY" && m[1] !== "END") {
      const arg = (m[2] ?? "").trim();
      switch (m[1]) {
        case "ANSWER": closeEdit(); section = "answer"; continue;
        case "EDIT": closeEdit(); cur = { path: arg }; section = "edit"; continue;
        case "SEARCH": if (cur && !cur.search) { cur.search = []; section = "search"; continue; } break;
        case "REPLACE": if (cur?.search && !cur.replace) { cur.replace = []; section = "replace"; continue; } break;
        case "NEED": closeEdit(); section = "none"; if (arg && !needs.includes(arg) && needs.length < MAX_NEEDS) needs.push(arg); continue;
      }
    }
    const content = unescape(line);
    if (section === "answer") answer.push(content);
    else if (section === "search") cur!.search!.push(content);
    else if (section === "replace") cur!.replace!.push(content);
    else if (section === "none" && !answer.length && content.trim()) { section = "answer"; answer.push(content); } // Antwort ohne @@ANSWER
  }
  closeEdit();
  for (const e of edits) if (!e.path && !e.problem) e.problem = "missing file path";
  const status = !opts.knownIds.includes(id) ? "foreign" : complete ? "ok" : "incomplete";
  return { status, id, answer: answer.join("\n").trim(), edits, needs, complete };
}
