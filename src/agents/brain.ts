// Liest agy's (undokumentierten) "brain"-Ordner und baut daraus den Agenten-Baum einer Sitzung.
//   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/
//     subagents/<subId>.json   → Unteragenten (rekursiv)
//     logs/transcript.jsonl    → Schritte, wächst live
//     messages/*.json          → an diesen Agenten zugestellte Nachrichten
// Alles defensiv: unbekannte oder fehlende Felder führen nie zu Fehlern, nur zu weniger Details.
// Vermessen mit agy 1.5.27 – siehe docs/acp-capabilities.md.
import { agentTurnStart } from "../shared/agentTimeline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage, AgentNode, AgentState, AgentStep } from "../shared/protocol";

export const MAX_STEPS = 60;
const MAX_TEXT = 1200;
const RUNNING_WINDOW_MS = 20_000;
const TOOL_RUNNING_WINDOW_MS = 45_000;

export function defaultBrainRoot(home = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "brain");
}

const clip = (s: string, n = MAX_TEXT) => (s.length > n ? s.slice(0, n) + "…" : s);

/** agy speichert Werkzeug-Argumente als JSON-Strings ("\"C:\\\\x\""). Hier zurückverwandeln. */
export function decodeArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (typeof v === "string") {
      try { out[k] = JSON.parse(v); } catch { out[k] = v; }
    } else out[k] = v;
  }
  return out;
}

/** Inhalt einer weitergeleiteten Nachricht aus einer SYSTEM_MESSAGE ziehen. */
function systemMessageText(content: string): { sender?: string; text: string } {
  const m = /\[Message\][^\n]*?sender=(\S+)[^\n]*?content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/.exec(content);
  if (m) return { sender: m[1], text: m[2].trim() };
  // agy stellt manchmal einen Vorspann voran („The following is a <SYSTEM_MESSAGE> not actually sent by the user …“)
  const body = content.replace(/^The following is a <SYSTEM_MESSAGE>[^\n]*\n+/, "");
  return { text: body.replace(/^[\s\S]*?<SYSTEM_MESSAGE>/, "").replace(/<\/SYSTEM_MESSAGE>[\s\S]*$/, "").trim() };
}

export interface TranscriptState {
  offset: number;
  /** Bytes der noch unvollständigen letzten Zeile (nicht als Text: ein Umlaut kann mitten im Zeichen enden). */
  rest: Buffer;
  steps: AgentStep[];
  stepCount: number;
  tokens: { input: number; output: number; cache: number };
  model?: string;
  firstAt?: string;
  /** Zeitpunkte der Nutzereingaben. */
  turns?: string[];
  lastAt?: string;
  lastOpen: boolean; // letzter Schritt nicht abgeschlossen (status != DONE)
  /** Letzter Schritt ist eine fertige Modell-Antwort ohne Werkzeugaufrufe: der Agent hat seinen Durchlauf beendet. */
  turnDone?: boolean;
  /** Letzter Schritt war ein Werkzeugaufruf (längeres Aktivitätsfenster). */
  lastWasTool?: boolean;
  /** Wie viele Schritte behalten werden (Replay: alle). */
  maxSteps?: number;
  /** Anzahl verworfener/defekter JSON-Zeilen beim letzten Lesen. */
  parseErrors?: number;
}

export function emptyTranscript(maxSteps?: number): TranscriptState {
  return { offset: 0, rest: Buffer.alloc(0), steps: [], stepCount: 0, tokens: { input: 0, output: 0, cache: 0 }, lastOpen: false, maxSteps };
}

const ERROR_RESULT_PATTERNS: readonly RegExp[] = [
  /\bCommand exited with code [1-9]\d*\b/i,
  /\bexit(?:ed with)? code[:\s]+[1-9]\d*\b/i,
  /^(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|ENOENT|EPERM|EACCES|FATAL)\b[:\s]/m,
  /\b(?:Edit failed|Tool call failed|ENOENT:|EPERM:)\b/i,
];

/** Konservative Fehlererkennung für Werkzeug-Ausgaben (vermeidet Fehlalarme wie „0 errors“). */
export function isErrorResultText(text: string): boolean {
  return ERROR_RESULT_PATTERNS.some((re) => re.test(text));
}

/** Wendet eine Transcript-Zeile auf den Zustand an. */
export function applyTranscriptLine(st: TranscriptState, line: Record<string, unknown>): void {
  if (!line || typeof line !== "object") return;
  const at = typeof line.created_at === "string" ? line.created_at : undefined;
  if (at) { st.firstAt ??= at; st.lastAt = at; }
  if (at && line.type === "USER_INPUT") (st.turns ??= []).push(at);
  st.lastOpen = line.status !== undefined && line.status !== "DONE";
  const toolCalls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
  st.turnDone = line.type === "PLANNER_RESPONSE" && line.status === "DONE" && toolCalls.length === 0;
  st.lastWasTool = line.type === "PLANNER_RESPONSE" && toolCalls.length > 0;
  const input = typeof line.input_tokens === "number" ? line.input_tokens : 0;
  const output = typeof line.output_tokens === "number" ? line.output_tokens : 0;
  const cache = typeof line.cache_read_tokens === "number" ? line.cache_read_tokens : 0;
  if (input) st.tokens.input += input;
  if (output) st.tokens.output += output;
  if (cache) st.tokens.cache += cache;
  const stepTokens = input > 0 || output > 0 || cache > 0 ? { input, output, cache } : undefined;
  if (line.model) st.model = String(line.model);
  const idx = typeof line.step_index === "number" ? line.step_index : st.stepCount;
  const push = (s: AgentStep) => { st.steps.push(s); st.stepCount++; };

  if (line.type === "SYSTEM_MESSAGE" && typeof line.content === "string") {
    const { text } = systemMessageText(line.content);
    // Von Hooks eingespielte Texte (z. B. Plugins beim Sitzungsstart) sind Rauschen, keine Agenten-Nachricht
    if (!/^The following system message was injected by a \S+ hook/i.test(text)) push({ index: idx, kind: "message", at, text: clip(text) });
  } else if (line.type === "PLANNER_RESPONSE") {
    // Token-Zähler gelten für die gesamte Planner-Zeile; nur am ersten Schritt anhängen, um Doppelzählung zu vermeiden.
    let tokensUsed = false;
    const nextTokens = () => {
      if (tokensUsed || !stepTokens) return undefined;
      tokensUsed = true;
      return stepTokens;
    };
    if (typeof line.content === "string" && line.content.trim()) {
      const tokens = nextTokens();
      push({ index: idx, kind: "text", at, text: clip(line.content.trim()), ...(tokens ? { tokens } : {}) });
    }
    for (const rawTc of toolCalls) {
      const tc = (rawTc && typeof rawTc === "object" ? rawTc : {}) as { name?: unknown; args?: unknown };
      const tokens = nextTokens();
      push({ index: idx, kind: "tool", at, tool: String(tc.name ?? "tool"), args: decodeArgs(tc.args), ...(tokens ? { tokens } : {}) });
    }
  } else if (typeof line.content === "string" && line.content.trim()) {
    // Werkzeug-Ergebnis: Kopfzeilen "Created At/Completed At" entfernen
    const text = line.content.replace(/^(Created At|Completed At):.*\n?/gm, "").trim();
    push({ index: idx, kind: "result", at, text: clip(text, 600), ...(isErrorResultText(text) ? { isError: true } : {}) });
  }
  const max = st.maxSteps ?? MAX_STEPS;
  if (st.steps.length > max) st.steps.splice(0, st.steps.length - max);
}

/** Liest neue Bytes einer JSONL-Datei ab dem gemerkten Offset (wächst nur an). */
export function readTranscriptIncremental(file: string, st: TranscriptState): TranscriptState {
  st.parseErrors = 0;
  let size: number;
  try { size = fs.statSync(file).size; } catch { return st; }
  if (size < st.offset) st = emptyTranscript(st.maxSteps); // neu geschrieben → von vorn
  if (size === st.offset) return st;
  const fd = fs.openSync(file, "r");
  try {
    const len = size - st.offset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.offset);
    st.offset = size;
    const data = Buffer.concat([st.rest, buf]);
    const end = data.lastIndexOf(0x0a) + 1;
    st.rest = data.subarray(end);
    const lines = data.toString("utf8", 0, end).split("\n");
    for (const l of lines) {
      const s = l.trim();
      if (!s) continue;
      try {
        const parsed: unknown = JSON.parse(s);
        if (parsed && typeof parsed === "object") applyTranscriptLine(st, parsed as Record<string, unknown>);
      } catch {
        st.parseErrors = (st.parseErrors ?? 0) + 1;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return st;
}

export interface SubagentRecord { id: string; typeName: string; role: string; rawState?: string; spawnStepIndex?: number }

export function readSubagents(dir: string): SubagentRecord[] {
  let files: string[];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out: SubagentRecord[] = [];
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      const id = String(j.conversationId ?? f.replace(/\.json$/, ""));
      out.push({
        id,
        typeName: String(j.subagentDescriptor?.typeName ?? "agent"),
        role: String(j.subagentDescriptor?.role ?? j.subagentDescriptor?.typeName ?? "Subagent"),
        rawState: j.state ? String(j.state) : undefined,
        spawnStepIndex: typeof j.spawnStepIndex === "number" ? j.spawnStepIndex : undefined,
      });
    } catch { /* ignorieren */ }
  }
  return out.sort((a, b) => (a.spawnStepIndex ?? 0) - (b.spawnStepIndex ?? 0));
}

export interface MessageRecord extends AgentMessage {
  toolCallId?: string; toolName?: string; prompt?: string;
  /** Ungekürzter Inhalt als Fallback, falls `argumentsJson.Prompt` fehlt. */
  fullText?: string;
  model?: string; workspace?: string; // Model/Workspace des invoke_subagent-Aufrufs
}

function parseMessageFile(file: string, fallbackId: string): MessageRecord | undefined {
  const j = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const sm = j.sourceMetadata as { tool?: { toolCall?: { id?: string; name?: string; argumentsJson?: string } } } | undefined;
  const tc = sm?.tool?.toolCall;
  let a: Record<string, unknown> = {};
  if (tc?.argumentsJson) { try { a = (JSON.parse(tc.argumentsJson) as Record<string, unknown>) ?? {}; } catch { /* egal */ } }
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const rd = j.renderDetails as { messageTitle?: string } | undefined;
  const rawContent = String(j.content ?? "");
  return {
    id: String(j.id ?? fallbackId),
    from: String(j.sender ?? ""),
    to: String(j.recipient ?? ""),
    title: rd?.messageTitle,
    text: clip(rawContent),
    fullText: rawContent || undefined,
    at: String(j.timestamp ?? ""),
    toolCallId: tc?.id,
    toolName: tc?.name,
    prompt: str(a.Prompt),
    model: str(a.Model),
    workspace: str(a.Workspace),
  };
}

export function readMessages(dir: string, cache?: Map<string, { mtimeMs: number; rec: MessageRecord }>): MessageRecord[] {
  let files: string[];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "read.json"); } catch { return []; }
  const out: MessageRecord[] = [];
  for (const f of files) {
    const full = path.join(dir, f);
    try {
      if (cache) {
        const mtimeMs = fs.statSync(full).mtimeMs;
        const hit = cache.get(full);
        if (hit && hit.mtimeMs === mtimeMs) { out.push(hit.rec); continue; }
        const rec = parseMessageFile(full, f);
        if (rec) { cache.set(full, { mtimeMs, rec }); out.push(rec); }
      } else {
        const rec = parseMessageFile(full, f);
        if (rec) out.push(rec);
      }
    } catch { /* ignorieren */ }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** So lange gilt ein nicht abgeschlossener Schritt ohne arbeitende Hauptsitzung noch als laufend. */
const OPEN_STEP_MAX_MS = 30 * 60_000;

export function mapState(raw: string | undefined, lastAt: string | undefined, lastOpen: boolean, now = Date.now(), turnDone = false, lastWasTool = false, parentBusy = false): AgentState {
  const r = (raw ?? "").toUpperCase();
  if (/FAIL|ERROR/.test(r)) return "failed";
  if (/KILL/.test(r)) return "killed";
  if (/DEAD|TERMINAT|DONE|COMPLETE|FINISH|STOP/.test(r)) return "done";
  // agy lässt Unteragenten dauerhaft auf ALIVE; das Ende erkennt man an der letzten Transcript-Zeile.
  if (turnDone && !lastOpen) return r.includes("ALIVE") ? "idle" : "done";
  // Werkzeugaufruf ohne Ergebnis, während die Sitzung arbeitet: läuft noch (langer Build) oder hängt
  if (lastWasTool && parentBusy) return "running";
  const win = lastWasTool ? TOOL_RUNNING_WINDOW_MS : RUNNING_WINDOW_MS;
  const recent = lastAt ? now - new Date(lastAt).getTime() < win : false;
  // Offener letzter Schritt: nach einem Absturz bliebe er ewig offen
  const openRecent = lastOpen && (parentBusy || !lastAt || now - new Date(lastAt).getTime() < OPEN_STEP_MAX_MS);
  if (openRecent || recent) return "running";
  return r.includes("ALIVE") ? "idle" : "unknown";
}

/**
 * Liest den Baum ab der Hauptsitzung. Transcript-Zustände und unveränderliche Nachrichten werden in Caches gehalten,
 * damit bei jedem Aufruf nur neue Zeilen/Dateien gelesen werden.
 */
export class BrainReader {
  private cache = new Map<string, TranscriptState>();
  private msgCache = new Map<string, { mtimeMs: number; rec: MessageRecord }>();
  /** Anzahl der Parse-Fehler beim letzten `readTree`-Durchlauf (für AgentWatcher-Fehlererkennung). */
  lastReadErrors = 0;

  constructor(readonly root: string = defaultBrainRoot(), private readonly maxSteps?: number) {}

  private sys(id: string, ...p: string[]): string {
    return path.join(this.root, id, ".system_generated", ...p);
  }

  exists(sessionId: string): boolean {
    return fs.existsSync(path.join(this.root, sessionId));
  }

  /** Gibt gecachte Transcripts und Nachrichten für geschlossene Sitzungen/Unteragenten wieder frei. */
  evict(ids: Iterable<string>): void {
    for (const id of ids) {
      this.cache.delete(id);
      const prefix = this.sys(id, "messages");
      for (const k of [...this.msgCache.keys()]) {
        if (k.startsWith(prefix)) this.msgCache.delete(k);
      }
    }
  }

  private transcript(id: string): TranscriptState {
    const st = readTranscriptIncremental(this.sys(id, "logs", "transcript.jsonl"), this.cache.get(id) ?? emptyTranscript(this.maxSteps));
    this.cache.set(id, st);
    this.lastReadErrors += st.parseErrors ?? 0;
    return st;
  }

  readTree(sessionId: string, opts: { rootBusy?: boolean; rootTitle?: string; now?: number } = {}): AgentNode[] {
    this.lastReadErrors = 0;
    const now = opts.now ?? Date.now();
    const nodes: AgentNode[] = [];
    const rootT = this.transcript(sessionId);
    nodes.push({
      id: sessionId, parentId: null, typeName: "main", role: opts.rootTitle ?? "Main agent",
      state: opts.rootBusy ? "running" : "idle",
      startedAt: rootT.firstAt, lastActivityAt: rootT.lastAt, model: rootT.model,
      tokens: { ...rootT.tokens }, stepCount: rootT.stepCount, steps: [...rootT.steps],
      messages: readMessages(this.sys(sessionId, "messages"), this.msgCache).map(stripMsg),
    });
    const seen = new Set([sessionId]);
    const walk = (parentId: string, depth: number) => {
      if (depth > 6) return; // Schutz vor Zyklen/Tiefe
      for (const sub of readSubagents(this.sys(parentId, "subagents"))) {
        if (seen.has(sub.id)) continue;
        seen.add(sub.id);
        const t = this.transcript(sub.id);
        const msgs = readMessages(this.sys(sub.id, "messages"), this.msgCache);
        const spawn = msgs.find((m) => m.toolName === "invoke_subagent" && m.from === parentId) ?? msgs.find((m) => m.toolCallId);
        // Vollständigen Prompt bewahren (nicht die auf 1.200 Zeichen gekürzte Anzeige `spawn.text`)
        const prompt = spawn?.prompt ?? spawn?.fullText;
        nodes.push({
          id: sub.id, parentId, toolCallId: spawn?.toolCallId,
          typeName: sub.typeName, role: sub.role,
          state: mapState(sub.rawState, t.lastAt, t.lastOpen, now, t.turnDone, t.lastWasTool, opts.rootBusy), rawState: sub.rawState,
          prompt,
          requestedModel: spawn?.model, workspaceMode: spawn?.workspace,
          startedAt: t.firstAt ?? spawn?.at, lastActivityAt: t.lastAt, model: t.model,
          tokens: { ...t.tokens }, stepCount: t.stepCount, steps: [...t.steps],
          messages: msgs.map(stripMsg),
        });
        walk(sub.id, depth + 1);
      }
    };
    walk(sessionId, 0);
    nodes[0].turnAt = agentTurnStart(rootT.turns ?? [], nodes.slice(1));
    return nodes;
  }
}

function stripMsg(m: MessageRecord): AgentMessage {
  return { id: m.id, from: m.from, to: m.to, title: m.title, text: m.text, at: m.at };
}
