// Prüft, ob die Brain-Ordner der installierten agy-Version noch so aussehen, wie Levity sie liest
// (Agenten-Karte, Unteragenten-Status, Nachrichten). Nach jedem agy-Update laufen lassen:
//
//   npm run check:brain              die 20 neuesten Sitzungen
//   npm run check:brain -- --all     alle Sitzungen
//
// Liest nur, schreibt nichts. Exit-Code 1, wenn etwas Erwartetes fehlt.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { defaultBrainRoot, emptyTranscript, readTranscriptIncremental } from "../src/agents/brain";

const root = process.env.LEVITY_BRAIN ?? defaultBrainRoot();
const all = process.argv.includes("--all");
const problems: string[] = [];
const notes: string[] = [];
const count = new Map<string, number>();
const bump = (k: string) => count.set(k, (count.get(k) ?? 0) + 1);

let version = "unbekannt";
try { version = execFileSync("agy", ["--version"], { encoding: "utf8", shell: process.platform === "win32" }).trim(); } catch { /* agy nicht im PATH */ }
console.log(`agy: ${version}`);
console.log(`Brain: ${root}`);
if (!fs.existsSync(root)) { console.error("Brain-Ordner fehlt – agy noch nie benutzt oder neuer Speicherort?"); process.exit(1); }

let rootEntries: fs.Dirent[];
try {
  rootEntries = fs.readdirSync(root, { withFileTypes: true });
} catch (e) {
  console.error(`Brain-Ordner nicht lesbar: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

const sessions = rootEntries
  .filter((d) => d.isDirectory())
  .flatMap((d) => {
    try {
      return [{ id: d.name, t: fs.statSync(path.join(root, d.name)).mtimeMs }];
    } catch (e) {
      bump("unlesbare Ordner übersprungen");
      notes.push(`Ordner übersprungen (${d.name}): ${(e as NodeJS.ErrnoException)?.code ?? String(e)}`);
      return [];
    }
  })
  .sort((a, b) => b.t - a.t)
  .slice(0, all ? undefined : 20);

const KNOWN_LINE_TYPES = new Set(["SYSTEM_MESSAGE", "PLANNER_RESPONSE", "USER_INPUT", "GENERIC"]);
const lineTypes = new Map<string, number>();
const subStates = new Map<string, number>();

for (const { id } of sessions) {
  const sys = path.join(root, id, ".system_generated");
  if (!fs.existsSync(sys)) { bump("ohne .system_generated"); continue; }
  const tf = path.join(sys, "logs", "transcript.jsonl");
  if (!fs.existsSync(tf)) { bump("ohne transcript.jsonl"); continue; }

  let rawTranscript: string;
  try {
    rawTranscript = fs.readFileSync(tf, "utf8");
  } catch (e) {
    bump("unlesbare Ordner übersprungen");
    notes.push(`Transcript übersprungen (${id}): ${(e as NodeJS.ErrnoException)?.code ?? String(e)}`);
    continue;
  }
  bump("mit Transcript");

  // Rohzeilen: Felder, auf die applyTranscriptLine angewiesen ist
  const lines = rawTranscript.split("\n").filter((l) => l.trim());
  let bad = 0;
  for (const l of lines) {
    let j: Record<string, unknown>;
    try { j = JSON.parse(l) as Record<string, unknown>; } catch { bad++; continue; }
    lineTypes.set(String(j.type), (lineTypes.get(String(j.type)) ?? 0) + 1);
    if (!j.created_at) bump("Zeilen ohne created_at");
    if (j.status === undefined) bump("Zeilen ohne status");
    if (j.type === "PLANNER_RESPONSE" && j.tool_calls !== undefined && !Array.isArray(j.tool_calls)) problems.push(`${id}: tool_calls ist kein Array`);
  }
  if (bad) problems.push(`${id}: ${bad} Transcript-Zeilen sind kein JSON`);
  const st = readTranscriptIncremental(tf, emptyTranscript());
  if (lines.length && !st.steps.length) problems.push(`${id}: Transcript gelesen, aber keine Schritte erkannt`);

  const subDir = path.join(sys, "subagents");
  if (fs.existsSync(subDir)) {
    let subFiles: string[] = [];
    try { subFiles = fs.readdirSync(subDir).filter((x) => x.endsWith(".json")); }
    catch (e) { notes.push(`subagents übersprungen (${id}): ${(e as NodeJS.ErrnoException)?.code ?? String(e)}`); }
    for (const f of subFiles) {
      bump("Unteragenten-Dateien");
      try {
        const j = JSON.parse(fs.readFileSync(path.join(subDir, f), "utf8")) as {
          conversationId?: string;
          subagentDescriptor?: { typeName?: string };
          state?: unknown;
        };
        if (!j.conversationId) problems.push(`${id}/subagents/${f}: conversationId fehlt`);
        if (!j.subagentDescriptor?.typeName) problems.push(`${id}/subagents/${f}: subagentDescriptor.typeName fehlt`);
        subStates.set(String(j.state), (subStates.get(String(j.state)) ?? 0) + 1);
        if (j.conversationId && !fs.existsSync(path.join(root, j.conversationId))) notes.push(`${id}: Brain-Ordner des Unteragenten ${j.conversationId} fehlt`);
      } catch { problems.push(`${id}/subagents/${f}: kein JSON`); }
    }
  }

  const msgDir = path.join(sys, "messages");
  if (fs.existsSync(msgDir)) {
    let msgFiles: string[] = [];
    try { msgFiles = fs.readdirSync(msgDir).filter((x) => x.endsWith(".json") && x !== "read.json"); }
    catch (e) { notes.push(`messages übersprungen (${id}): ${(e as NodeJS.ErrnoException)?.code ?? String(e)}`); }
    for (const f of msgFiles) {
      bump("Nachrichten");
      try {
        const j = JSON.parse(fs.readFileSync(path.join(msgDir, f), "utf8")) as Record<string, unknown>;
        for (const k of ["sender", "recipient", "timestamp"]) if (!(k in j)) problems.push(`${id}/messages/${f}: Feld ${k} fehlt`);
        const tc = (j.sourceMetadata as { tool?: { toolCall?: { argumentsJson?: unknown } } } | undefined)?.tool?.toolCall;
        if (tc) {
          bump("Nachrichten mit Werkzeugaufruf");
          if (tc.argumentsJson !== undefined && typeof tc.argumentsJson !== "string") problems.push(`${id}/messages/${f}: argumentsJson ist kein Text`);
        }
      } catch { problems.push(`${id}/messages/${f}: kein JSON`); }
    }
  }
}

console.log(`\n${sessions.length} Sitzungen geprüft`);
for (const [k, v] of count) console.log(`  ${k}: ${v}`);
console.log("\nTranscript-Zeilentypen:");
for (const [k, v] of [...lineTypes].sort((a, b) => b[1] - a[1])) console.log(`  ${KNOWN_LINE_TYPES.has(k) ? " " : "?"} ${k}: ${v}`);
if (subStates.size) {
  console.log("\nUnteragenten-Zustände:");
  for (const [k, v] of subStates) console.log(`  ${/^SUBAGENT_STATE_/.test(k) ? " " : "?"} ${k}: ${v}`);
}
if (!lineTypes.has("PLANNER_RESPONSE")) problems.push("Kein PLANNER_RESPONSE gefunden – Zeilenformat geändert?");
if (!count.get("mit Transcript")) problems.push("Keine einzige Sitzung mit logs/transcript.jsonl – Ordnerstruktur geändert?");
for (const k of [...subStates.keys()]) if (!/^SUBAGENT_STATE_/.test(k)) problems.push(`Unbekannter Unteragenten-Zustand: ${k}`);
const unknown = [...lineTypes.keys()].filter((k) => !KNOWN_LINE_TYPES.has(k));
if (unknown.length) notes.push(`Neue Zeilentypen (werden als Werkzeug-Ergebnis gelesen): ${unknown.join(", ")}`);

if (notes.length) { console.log("\nHinweise:"); for (const n of [...new Set(notes)].slice(0, 15)) console.log(`  · ${n}`); }
if (problems.length) {
  console.log("\nProbleme:");
  for (const p of [...new Set(problems)].slice(0, 30)) console.log(`  ✗ ${p}`);
  process.exit(1);
}
console.log("\n✓ Brain-Layout passt zu Levity.");
