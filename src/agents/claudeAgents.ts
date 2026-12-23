// Agenten-Baum eines Claude-Chats aus den lokalen Verlaufsdateien von Claude Code (nur lesend):
//   <config>/projects/<ordner>/<sessionId>.jsonl                      Hauptagent
//   <config>/projects/<ordner>/<sessionId>/subagents/agent-<id>.jsonl  Unteragent, dazu agent-<id>.meta.json
// Das Format ist nicht dokumentiert: Unbekanntes wird übersprungen, nie geraten. Ohne vscode-Abhängigkeit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentTurnStart } from "../shared/agentTimeline";
import type { AgentDefinition, AgentMessage, AgentNode, AgentState, AgentStep } from "../shared/protocol";

const MAX_STEPS = 60;
const MAX_TEXT = 1200;
const MAX_LINE = 2 * 1024 * 1024; // größere Zeilen (Bilder) enthalten nichts für die Karte
/** So viel wird je Durchlauf höchstens gelesen: Verläufe können viele MB groß sein und dürfen nichts blockieren. */
const READ_BUDGET = 4 * 1024 * 1024;
/** Hintergrund-Agenten schreiben auch zwischen langen Befehlen spätestens nach dieser Zeit wieder. */
const STALE_MS = 15 * 60_000;
const SAFE_ID = /^[\w-]{1,128}$/;
/** Interne Läufe von Claude Code (Zusammenfassen, Vorschläge), keine Unteragenten. */
const INTERNAL = /^(acompact|aprompt_suggestion|aside_question)/;
const AGENT_TOOLS = new Set(["Agent", "Task"]);

const FAST_MS = 1000;
const SLOW_MS = 5000;
const IDLE_MS = 12_000;
const BACKLOG_MS = 30;

const clip = (s: string, n = MAX_TEXT) => (s.length > n ? s.slice(0, n) + "…" : s);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export const claudeConfigDir = (): string => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

interface Usage { input: number; output: number; cache: number }

/** Liest eine Verlaufsdatei stückweise weiter; hält nur die letzten Schritte im Speicher. */
class Transcript {
  offset = 0;
  mtimeMs = 0;
  steps: AgentStep[] = [];
  stepCount = 0;
  tokens: Usage = { input: 0, output: 0, cache: 0 };
  model?: string;
  firstAt?: string;
  lastAt?: string;
  prompt?: string;
  /** Zeitpunkte der Nutzereingaben (nur Hauptagent). */
  turns: string[] = [];
  /** Nachträgliche Nachrichten an diesen Agenten. */
  inbox: { id: string; text: string; at: string }[] = [];
  report?: { id: string; text: string; at: string };
  /** Letzte Antwort war vollständig, danach kam nichts mehr. */
  ended = false;
  failed = false;
  readonly agentCalls = new Set<string>();
  private rest: Buffer = Buffer.alloc(0);
  private lastUsage?: { id: string } & Usage;

  constructor(readonly file: string, private readonly main: boolean) {}

  /** Liest höchstens `budget` Bytes; gibt zurück, wie viel gelesen wurde und ob noch etwas fehlt. */
  read(budget: number): { used: number; more: boolean } {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.file, "r");
      const st = fs.fstatSync(fd);
      this.mtimeMs = st.mtimeMs;
      if (st.size < this.offset) this.reset();
      const want = Math.min(budget, st.size - this.offset);
      if (want <= 0) return { used: 0, more: st.size > this.offset };
      const buf = Buffer.allocUnsafe(want);
      const got = fs.readSync(fd, buf, 0, want, this.offset);
      this.offset += got;
      this.feed(buf.subarray(0, got));
      return { used: got, more: this.offset < st.size };
    } catch {
      return { used: 0, more: false }; // noch nicht da oder gerade gesperrt
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  private reset(): void {
    Object.assign(this, { offset: 0, steps: [], stepCount: 0, tokens: { input: 0, output: 0, cache: 0 }, inbox: [], turns: [], report: undefined, prompt: undefined, firstAt: undefined, lastAt: undefined, ended: false, failed: false, rest: Buffer.alloc(0), lastUsage: undefined });
    this.agentCalls.clear();
  }

  private feed(chunk: Buffer): void {
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    let start = 0;
    for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, start)) {
      if (nl > start && nl - start <= MAX_LINE) this.line(data.toString("utf8", start, nl));
      start = nl + 1;
    }
    this.rest = Buffer.from(data.subarray(start)); // Kopie, damit der große Puffer frei wird
  }

  private line(raw: string): void {
    if (!raw.includes('"type":"assistant"') && !raw.includes('"type":"user"')) return;
    let o: any;
    try { o = JSON.parse(raw); } catch { return; }
    if (!o || typeof o !== "object" || (o.type !== "assistant" && o.type !== "user") || !o.message || typeof o.message !== "object") return;
    if (this.main && o.isSidechain) return; // ältere Versionen: Unteragenten im Hauptverlauf
    const at = str(o.timestamp);
    if (at) { this.firstAt ??= at; this.lastAt = at; }
    if (o.type === "assistant") this.assistant(o, at);
    else this.user(o, at);
  }

  private push(step: Omit<AgentStep, "index">): void {
    this.steps.push({ index: this.stepCount++, ...step });
    if (this.steps.length > MAX_STEPS) this.steps.shift();
  }

  private assistant(o: any, at: string | undefined): void {
    const m = o.message;
    const real = str(m.model) && m.model !== "<synthetic>";
    if (real) this.model = m.model;
    this.failed = !!o.apiError || !!o.isApiErrorMessage;
    this.ended = this.failed || m.stop_reason === "end_turn";
    // Eine Antwort steht in mehreren Zeilen mit derselben Kennung und wiederholt ihren Verbrauch
    if (real && m.usage && str(m.id)) {
      const u = { id: m.id as string, input: num(m.usage.input_tokens) + num(m.usage.cache_creation_input_tokens), output: num(m.usage.output_tokens), cache: num(m.usage.cache_read_input_tokens) };
      const old = this.lastUsage?.id === u.id ? this.lastUsage : undefined;
      this.tokens.input += u.input - (old?.input ?? 0);
      this.tokens.output += u.output - (old?.output ?? 0);
      this.tokens.cache += u.cache - (old?.cache ?? 0);
      this.lastUsage = u;
    }
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (c?.type === "text" && str(c.text)) {
        this.push({ kind: "text", at, text: clip(c.text.trim()), ...(this.failed ? { isError: true } : {}) });
        this.report = { id: String(o.uuid ?? this.stepCount), text: clip(c.text.trim()), at: at ?? "" };
      } else if (c?.type === "tool_use" && str(c.name)) {
        const args: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(c.input && typeof c.input === "object" ? c.input : {})) args[k] = typeof v === "string" ? clip(v, 400) : typeof v === "number" || typeof v === "boolean" ? v : undefined;
        this.push({ kind: "tool", at, tool: c.name, args });
        if (AGENT_TOOLS.has(c.name) && str(c.id)) this.agentCalls.add(c.id);
        if (c.name === "SubagentHandback" && str(c.input?.message)) {
          this.report = { id: String(c.id ?? this.stepCount), text: clip(c.input.message.trim()), at: at ?? "" };
          this.ended = true;
        }
      }
    }
  }

  private user(o: any, at: string | undefined): void {
    const content = o.message.content;
    const texts: string[] = typeof content === "string" ? [content] : [];
    for (const c of Array.isArray(content) ? content : []) {
      if (c?.type === "text" && str(c.text)) texts.push(c.text);
      if (c?.type !== "tool_result") continue;
      const text = typeof c.content === "string" ? c.content : (Array.isArray(c.content) ? c.content : []).map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("\n");
      if (c.is_error) this.push({ kind: "result", at, text: clip(text.trim(), 600), isError: true });
    }
    // Meldungen von Claude Code selbst gehören nicht in die Karte, Nachrichten des Hauptagenten schon
    const text = texts.join("\n").trim();
    if (!text || (o.isMeta && !/^The coordinator sent a message/.test(text))) return;
    this.ended = false;
    this.failed = false;
    // Auch Meldungen fertiger Hintergrund-Agenten und Zusammenfassungen stehen als Nutzernachricht im Verlauf
    const typed = o.origin?.kind ? o.origin.kind === "human" : !o.isCompactSummary && !/^(<task-notification|\[Request interrupted)/.test(text);
    if (this.main && at && typed) this.turns.push(at);
    if (!this.main && this.prompt === undefined) { this.prompt = text; return; }
    const shown = text.replace(/^The coordinator sent a message[^\n]*\n+/, "");
    this.push({ kind: "message", at, text: clip(shown) });
    if (!this.main) {
      this.inbox.push({ id: String(o.uuid ?? `${this.stepCount}`), text: clip(shown), at: at ?? "" });
      if (this.inbox.length > 20) this.inbox.shift();
    }
  }
}

interface Meta { agentType?: string; description?: string; toolUseId?: string; model?: string; finished?: boolean; background?: boolean }

export class ClaudeAgentReader {
  private dir?: string;
  private main?: Transcript;
  private readonly subs = new Map<string, Transcript>();
  private readonly metas = new Map<string, { mtimeMs: number; meta: Meta }>();
  private busySince?: number;
  /** Noch nicht alles gelesen: gleich weitermachen statt auf den nächsten Takt zu warten. */
  backlog = false;

  constructor(private readonly sessionId: string, private readonly configDir = claudeConfigDir()) {}

  /** Projektordner suchen, statt seinen Namen nachzubauen: Das Schema dafür ist nicht dokumentiert. */
  private locate(): string | undefined {
    if (this.dir) return this.dir;
    if (!SAFE_ID.test(this.sessionId)) return undefined;
    const root = path.join(this.configDir, "projects");
    let names: string[];
    try { names = fs.readdirSync(root); } catch { return undefined; }
    for (const n of names) {
      if (!fs.existsSync(path.join(root, n, `${this.sessionId}.jsonl`))) continue;
      this.dir = path.join(root, n);
      this.main = new Transcript(path.join(this.dir, `${this.sessionId}.jsonl`), true);
      return this.dir;
    }
    return undefined;
  }

  private meta(file: string): Meta {
    try {
      const { mtimeMs } = fs.statSync(file);
      const hit = this.metas.get(file);
      if (hit?.mtimeMs === mtimeMs) return hit.meta;
      const m = JSON.parse(fs.readFileSync(file, "utf8"));
      const meta: Meta = {
        agentType: str(m.agentType), description: str(m.description), toolUseId: str(m.toolUseId), model: str(m.model),
        finished: typeof m.finished === "boolean" ? m.finished : undefined, background: m.requestShape === "background",
      };
      this.metas.set(file, { mtimeMs, meta });
      return meta;
    } catch {
      return this.metas.get(file)?.meta ?? {};
    }
  }

  readTree(opts: { rootBusy: boolean; rootTitle?: string; now?: number }): AgentNode[] {
    const now = opts.now ?? Date.now();
    if (!opts.rootBusy) this.busySince = undefined;
    else this.busySince ??= now;
    this.backlog = false;
    const dir = this.locate();
    let budget = READ_BUDGET;
    const read = (t: Transcript) => {
      const r = t.read(budget);
      budget -= r.used;
      if (r.more) this.backlog = true;
    };

    // Unteragenten zuerst: Sie sind klein und das, was man sehen will
    const sdir = dir && path.join(dir, this.sessionId, "subagents");
    let files: string[] = [];
    if (sdir) try { files = fs.readdirSync(sdir); } catch { /* noch keine Unteragenten */ }
    for (const f of files) {
      const id = /^agent-([\w-]{1,128})\.jsonl$/.exec(f)?.[1];
      if (!id || INTERNAL.test(id)) continue;
      let t = this.subs.get(id);
      if (!t) { t = new Transcript(path.join(sdir!, f), false); this.subs.set(id, t); }
      read(t);
    }
    if (this.main) read(this.main);

    const main = this.main;
    const root: AgentNode = {
      id: this.sessionId, parentId: null, typeName: "main", role: opts.rootTitle || "Main agent",
      state: opts.rootBusy ? "running" : "idle",
      startedAt: main?.firstAt, lastActivityAt: main?.lastAt, model: main?.model,
      tokens: { ...(main?.tokens ?? { input: 0, output: 0, cache: 0 }) }, stepCount: main?.stepCount ?? 0, steps: [...(main?.steps ?? [])], messages: [],
    };
    const owner = new Map<string, string>();
    for (const [id, t] of this.subs) for (const call of t.agentCalls) owner.set(call, id);

    const nodes: AgentNode[] = [];
    for (const [id, t] of this.subs) {
      const m = this.meta(path.join(sdir!, `agent-${id}.meta.json`));
      const parent = (m.toolUseId && owner.get(m.toolUseId)) || this.sessionId;
      const parentId = parent === id ? this.sessionId : parent;
      const role = m.description ?? "Subagent";
      const messages: AgentMessage[] = [
        ...(t.prompt ? [{ id: `${id}:start`, from: parentId, to: id, text: clip(t.prompt), at: t.firstAt ?? "" }] : []),
        ...t.inbox.map((x) => ({ id: x.id, from: parentId, to: id, text: x.text, at: x.at })),
      ];
      nodes.push({
        id, parentId, toolCallId: m.toolUseId, typeName: m.agentType ?? "agent", role,
        state: this.state(t, m, opts.rootBusy, now),
        prompt: t.prompt, startedAt: t.firstAt, lastActivityAt: t.lastAt, model: t.model ?? m.model,
        tokens: { ...t.tokens }, stepCount: t.stepCount, steps: [...t.steps], messages, noRestart: true,
      });
    }
    nodes.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
    root.turnAt = agentTurnStart(main?.turns ?? [], nodes);
    // Berichte gehen an den, der den Agenten gestartet hat
    const byId = new Map([root, ...nodes].map((n) => [n.id, n]));
    for (const n of nodes) {
      const r = n.state === "done" ? this.subs.get(n.id)?.report : undefined;
      if (r) byId.get(n.parentId!)?.messages.push({ id: `${n.id}:${r.id}`, from: n.id, to: n.parentId!, text: r.text, at: r.at });
    }
    return [root, ...nodes];
  }

  private state(t: Transcript, m: Meta, rootBusy: boolean, now: number): AgentState {
    if (t.ended && (m.finished ?? true)) return t.failed ? "failed" : "done";
    if (m.finished) return "done";
    const fresh = now - t.mtimeMs < STALE_MS;
    // Ein Agent im Vordergrund lebt nur in der Antwort, die ihn gestartet hat
    const alive = m.background ? fresh : rootBusy && t.mtimeMs >= (this.busySince ?? now) - 2000;
    return alive ? "running" : "killed";
  }
}

/** Definition eigener Claude-Agenten (`.claude/agents/<name>.md` im Projekt oder im Benutzerordner). */
export function claudeAgentDefinition(typeName: string, cwd: string | undefined, configDir = claudeConfigDir()): AgentDefinition | undefined {
  if (!SAFE_ID.test(typeName)) return undefined;
  for (const base of [cwd && path.join(cwd, ".claude"), configDir]) {
    if (!base) continue;
    const file = path.join(base, "agents", `${typeName}.md`);
    try {
      if (fs.statSync(file).size > 256 * 1024) continue;
      const raw = fs.readFileSync(file, "utf8");
      const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
      return { source: "custom", name: typeName, path: file, description: fm && /^description:\s*(.+)$/m.exec(fm[1])?.[1].trim() || undefined, markdown: fm ? raw.slice(fm[0].length) : raw };
    } catch { /* gibt es dort nicht */ }
  }
  return undefined;
}

/** Beobachtet die Unteragenten eines Claude-Chats (gleiche Schnittstelle wie `AgentWatcher`). */
export class ClaudeAgentWatcher {
  private timer?: NodeJS.Timeout;
  private last = "";
  private nodes: AgentNode[] = [];
  private idleTicks = 0;
  private disposed = false;
  private readonly defs = new Map<string, AgentDefinition | undefined>();
  readonly currentSupport = undefined;

  constructor(
    private readonly reader: ClaudeAgentReader,
    private readonly status: () => { busy: boolean; title: string },
    private readonly onChange: (nodes: AgentNode[]) => void,
    private readonly log: (s: string) => void,
    private readonly definition: (typeName: string) => AgentDefinition | undefined = () => undefined,
  ) {
    this.schedule(0);
  }

  get current(): AgentNode[] { return this.nodes; }
  get runningSubagents(): number { return this.nodes.filter((n) => n.parentId && n.state === "running").length; }

  poke(): void {
    if (this.disposed) return;
    this.idleTicks = 0;
    this.schedule(0);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), ms);
  }

  private tick(): void {
    if (this.disposed) return;
    const { busy, title } = this.status();
    let changed = false;
    try {
      const nodes = this.reader.readTree({ rootBusy: busy, rootTitle: title });
      if (this.reader.backlog) { this.schedule(BACKLOG_MS); return; } // erst zeigen, wenn alles gelesen ist
      for (const n of nodes) {
        if (!n.parentId) continue;
        if (!this.defs.has(n.typeName)) this.defs.set(n.typeName, this.definition(n.typeName));
        n.definition = this.defs.get(n.typeName);
      }
      const key = JSON.stringify(nodes.map((n) => [n.id, n.parentId, n.state, n.stepCount, n.messages.length, n.tokens.output, n.role, n.model]));
      this.nodes = nodes;
      if (key !== this.last) {
        this.last = key;
        changed = true;
        this.onChange(nodes);
      }
    } catch (e) {
      this.log(`[claude agents] ${String(e)}`);
    }
    const active = busy || this.runningSubagents > 0;
    this.idleTicks = active || changed ? 0 : this.idleTicks + 1;
    this.schedule(active ? FAST_MS : this.idleTicks >= 3 ? IDLE_MS : SLOW_MS);
  }
}
