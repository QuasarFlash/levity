// Kompatibilität mit agy's brain-Ordner (~/.gemini/antigravity-cli/brain/<id>/.system_generated/).
// Der Ordner ist NICHT offiziell dokumentiert. Levity liest ihn für Unteragenten, Agenten-Karte und Schwarm.
// Ein agy-Update kann die Struktur ändern – darum hier zentral:
//   1. Versionsprüfung: getestet ist BRAIN_TESTED_VERSION; andere Versionen gelten als "ungetestet".
//   2. Strukturprüfung: vorhandene Dateien müssen die erwarteten Felder haben. Sonst "nicht verfügbar":
//      Die Agenten-Ansichten werden ausgeblendet, statt Fehler zu werfen.
import fs from "node:fs";
import path from "node:path";
import type { AgentSupport } from "../shared/protocol";

export const BRAIN_TESTED_VERSION = "1.5.27";
/** Versionen mit gleicher Haupt- und Nebennummer behandeln wir als kompatibel. */
const TESTED_LINE = BRAIN_TESTED_VERSION.split(".").slice(0, 2).join(".");

export function versionStatus(agyVersion: string | undefined): "tested" | "untested" {
  if (!agyVersion) return "untested";
  return agyVersion.split(".").slice(0, 2).join(".") === TESTED_LINE ? "tested" : "untested";
}

const FIRST_LINE_CHUNK = 64 * 1024;
const FIRST_LINE_MAX = 2 * 1024 * 1024;

/** Liest die erste nicht-leere JSON-Zeile zeilenweise bis `\n` (auch bei Zeilen > 64 KB). */
function firstJsonLine(file: string): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; parseError: boolean } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const chunks: Buffer[] = [];
    let total = 0;
    let foundNl = false;
    while (total < FIRST_LINE_MAX) {
      const buf = Buffer.alloc(FIRST_LINE_CHUNK);
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      chunks.push(slice);
      total += n;
      const nlIdx = slice.indexOf(0x0a);
      if (nlIdx >= 0) {
        // Prüfen, ob vor dem Zeilenumbruch bereits nicht-leerer Inhalt stand
        const prefix = Buffer.concat(chunks).toString("utf8");
        if (prefix.split(/\r?\n/).some((l) => l.trim())) { foundNl = true; break; }
      }
    }
    if (total === 0) return { ok: true, value: undefined };
    const text = Buffer.concat(chunks).toString("utf8");
    const line = text.split(/\r?\n/).find((l) => l.trim());
    if (!line) return { ok: true, value: undefined };
    if (!foundNl && total >= FIRST_LINE_MAX) return { ok: false, parseError: true };
    const parsed: unknown = JSON.parse(line);
    return { ok: true, value: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {} };
  } catch (e) {
    return { ok: false, parseError: e instanceof SyntaxError };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readJson(file: string): { ok: true; value: Record<string, unknown> } | { ok: false; parseError: boolean } {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ok: true, value: parsed as Record<string, unknown> };
    return { ok: true, value: {} };
  } catch (e) {
    return { ok: false, parseError: e instanceof SyntaxError };
  }
}

/**
 * Prüft die Struktur für eine Sitzung. "empty" = (noch) nichts da, das ist normal bei neuen Sitzungen.
 * "unknown" = Dateien da, aber nicht im erwarteten Format → Ansichten ausblenden.
 */
export function checkLayout(root: string, sessionId: string): { layout: "ok" | "empty" | "unknown"; reason?: string; transient?: boolean } {
  const sys = path.join(root, sessionId, ".system_generated");
  if (!fs.existsSync(sys)) return { layout: "empty" };

  const transcript = path.join(sys, "logs", "transcript.jsonl");
  if (fs.existsSync(transcript)) {
    const first = firstJsonLine(transcript);
    if (!first.ok) {
      if (first.parseError) return { layout: "ok", transient: true }; // möglicher Teil-Write
    } else if (first.value !== undefined && (!("step_index" in first.value) || !("type" in first.value))) {
      return { layout: "unknown", reason: "transcript.jsonl: unexpected format" };
    }
  }

  const subDir = path.join(sys, "subagents");
  let subFiles: string[] = [];
  try { subFiles = fs.readdirSync(subDir).filter((f) => f.endsWith(".json")); } catch { /* keine Unteragenten */ }
  if (subFiles.length) {
    let parsedAny = false;
    let recognized = false;
    for (const f of subFiles) {
      const r = readJson(path.join(subDir, f));
      if (!r.ok) continue;
      parsedAny = true;
      if ("conversationId" in r.value && typeof r.value.subagentDescriptor === "object" && r.value.subagentDescriptor !== null) {
        recognized = true;
        break;
      }
    }
    // Nur wenn mindestens eine Datei valides JSON ist, aber das Schema nicht passt, als "unknown" melden
    if (parsedAny && !recognized) return { layout: "unknown", reason: "subagents/*.json: unexpected format" };
    if (!parsedAny) return { layout: "ok", transient: true };
  }

  const members = path.join(sys, "swarm", "members.json");
  if (fs.existsSync(members)) {
    const r = readJson(members);
    if (r.ok && (typeof r.value.members !== "object" || r.value.members === null)) {
      return { layout: "unknown", reason: "swarm/members.json: unexpected format" };
    }
  }
  return { layout: "ok" };
}

/** Gesamturteil aus Version, Struktur und wiederholten Lesefehlern. */
export function agentSupport(agyVersion: string | undefined, layout: { layout: string; reason?: string }, readErrors: number): AgentSupport {
  const base = { testedWith: BRAIN_TESTED_VERSION, agyVersion };
  if (layout.layout === "unknown") return { ...base, status: "unavailable", reason: layout.reason };
  if (readErrors >= 3) return { ...base, status: "unavailable", reason: "repeated read errors" };
  return { ...base, status: versionStatus(agyVersion) === "tested" ? "ok" : "untested" };
}
