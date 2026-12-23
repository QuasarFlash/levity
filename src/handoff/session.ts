// Gemini-Übergabe je Levity-Chat: Vorschau bauen, Paket kopieren und Gemini öffnen, Antwort einlesen,
// Änderungen planen, Nachforderungen (NEED) und Folgepakete. Merkt sich, was der laufende Gemini-Chat
// schon kennt – aber erst, wenn die Antwort auf ein Paket übernommen wurde.
// Ruft weder agy noch eine andere KI auf; Zwischenablage, Browser, Editor kommen über deps.
import { realRelPath } from "../util/security";
import path from "node:path";
import { lineDiffStats } from "../editor/changes";
import type { HandoffAnswerView, HandoffEditView, HandoffLevel, HandoffMirror, HandoffMode, HandoffPreview } from "../shared/protocol";
import { parseAnswer, type ParsedAnswer } from "./answer";
import { openGemini, type BrowserDeps, type OpenIn, type OpenResult } from "./browser";
import { collectSources, ignoreFor, type CollectRequest, type ContextDeps, type Skipped } from "./context";
import { checkEditPath, excludedReason, planEdits, resolveInside, type FilePlan } from "./edits";
import { buildPackage, newPackageId, type BuiltPackage, type SourcePart } from "./pack";
import { agentsFileStatus, KNOWLEDGE_WARN_TOKENS } from "./project";

export interface HandoffDeps extends ContextDeps {
  root(): string | undefined;
  maxTokens(): number;
  /** Nur nach einem Klick aufgerufen. */
  writeClipboard(text: string): Promise<void>;
  readClipboard(): Promise<string>;
  browser: BrowserDeps;
  openIn(): OpenIn;
  /** Ist im eingebauten Browser ein Gemini-Tab offen? (nur dann ohne Neuladen nach vorn holen) */
  geminiTabOpen(): boolean;
}

export interface PrepareInput {
  question: string;
  selection?: CollectRequest["selection"];
  openFile?: string;
  mentions?: string[];
  chatContext?: string;
  mirror?: HandoffMirror;
  mode?: HandoffMode;
  level?: HandoffLevel;
  newChat?: boolean;
  /** Schlankmodus (Notebook-Pack liegt extern vor). */
  slim?: boolean;
}

interface Draft {
  id: string;
  question: string;
  req: CollectRequest;
  level: HandoffLevel;
  mode: HandoffMode;
  isMirror: boolean;
  excluded: Set<string>;
  unredacted: Set<string>;
  newChat: boolean;
  slim: boolean;
  needRound: number;
  sources: SourcePart[];
  skipped: Skipped[];
  built: BuiltPackage;
}

const MAX_SESSION_RECORDS = 50;
function capMap<K, V>(map: Map<K, V>, max = MAX_SESSION_RECORDS): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

interface Sent { id: string; question: string; mode: HandoffMode; slim: boolean; hashes: Map<string, string>; text: string; needRound: number }
interface AnswerRec { answerId: string; packageId?: string; question: string; mode: HandoffMode; slim: boolean; parsed: ParsedAnswer; needRound: number; plans: FilePlan[] }

export type PasteResult =
  | { kind: "answer"; answer: HandoffAnswerView }
  | { kind: "empty" }
  | { kind: "package" }
  | { kind: "foreign"; id: string };

export class HandoffSession {
  /** Was der laufende Gemini-Chat sicher kennt (key → Hash). */
  private known = new Map<string, string>();
  /** Aus diesem Levity-Chat wurde schon ein Gemini-Chat begonnen. */
  private chatActive = false;
  private drafts = new Map<string, Draft>();
  private sent = new Map<string, Sent>();
  private answers = new Map<string, AnswerRec>();
  private lastSentText?: string;
  private answerSeq = 0;

  constructor(private readonly deps: HandoffDeps) { }

  get followUpPossible(): boolean { return this.chatActive; }
  /** Für Tests und Anzeige: wie viele Teile der Gemini-Chat kennt. */
  get knownCount(): number { return this.known.size; }

  private build(d: Draft): BuiltPackage {
    const known = d.newChat || !this.chatActive ? new Map<string, string>() : this.known;
    return buildPackage(d.question, d.sources, {
      id: d.id, level: d.level, mode: d.mode, isMirror: d.isMirror, slim: d.slim,
      maxTokens: this.deps.maxTokens(), excluded: d.excluded, unredacted: d.unredacted, known, needRound: d.needRound,
    });
  }

  private preview(d: Draft): HandoffPreview {
    const b = d.built;
    const root = this.deps.root();
    let agentsMd: HandoffPreview["agentsMd"];
    if (root && !d.needRound && !d.isMirror && !d.slim) {
      const status = agentsFileStatus(root);
      if (!status.file) agentsMd = { state: "missing" };
      else if (status.tokens > KNOWLEDGE_WARN_TOKENS) agentsMd = { state: "large", file: status.file, tokens: status.tokens };
    }
    return {
      id: d.id,
      level: d.level,
      mode: d.mode,
      isMirror: d.isMirror || undefined,
      question: d.question,
      parts: b.parts.filter((p) => p.kind !== "question").map((p) => ({
        key: p.key, kind: p.kind, label: p.rel ?? p.label, tokens: p.tokens, truncated: p.truncated, excluded: p.excluded,
        known: p.known, dropped: p.dropped, removable: true,
      })),
      totalTokens: b.totalTokens,
      budget: b.budget,
      overBudget: b.overBudget,
      findings: b.parts.flatMap((p) => p.excluded ? [] : p.findings.map((f) => ({
        id: f.id, part: p.kind === "question" ? "question" : p.rel ?? p.label, line: f.line, kind: f.kind, sample: f.sample, unredacted: d.unredacted.has(f.id),
      }))),
      skipped: d.skipped,
      canFollowUp: this.chatActive,
      newChat: d.newChat,
      slim: d.slim || undefined,
      needRound: d.needRound,
      agentsMd,
    };
  }

  private async collect(req: CollectRequest): Promise<{ parts: SourcePart[]; skipped: Skipped[] }> {
    return collectSources({ ...req, root: this.deps.root() }, this.deps);
  }

  /** Klick auf "An Gemini": Kontext frisch sammeln und die Vorschau bauen. */
  async prepare(input: PrepareInput, level?: HandoffLevel): Promise<HandoffPreview> {
    const isMirror = !!input.mirror && !input.mirror.first;
    const req: CollectRequest = {
      question: input.question,
      selection: input.selection,
      openFile: input.openFile,
      mentions: input.mentions ?? [],
      chatContext: input.chatContext,
      mirror: input.mirror,
    };
    const chosenLevel: HandoffLevel = level ?? input.level ?? "normal";
    const chosenMode: HandoffMode = input.mode ?? "chat";
    const { parts, skipped } = await this.collect(req);
    const d: Draft = {
      id: newPackageId(), question: input.question, req, level: chosenLevel, mode: chosenMode, isMirror,
      excluded: new Set(), unredacted: new Set(), newChat: !!input.newChat, slim: !!input.slim, needRound: 0,
      sources: parts, skipped, built: undefined as unknown as BuiltPackage,
    };
    d.built = this.build(d);
    this.drafts.set(d.id, d);
    capMap(this.drafts);
    return this.preview(d);
  }

  /** Gemini braucht weitere Dateien: nur diese nachpacken (wieder mit Vorschau und Geheimnisprüfung). */
  async prepareNeed(answerId: string): Promise<HandoffPreview | undefined> {
    const a = this.answers.get(answerId);
    if (!a || a.parsed.status === "plain" || a.parsed.status === "empty" || a.parsed.status === "package" || !a.parsed.needs.length) return undefined;
    const req: CollectRequest = { question: a.question, needFiles: [...new Set([...a.parsed.needs, ...a.plans.filter((p) => p.applied > 0).map((p) => p.rel)])] };
    const { parts, skipped } = await this.collect(req);
    const d: Draft = {
      id: newPackageId(), question: a.question, req, level: "normal", mode: a.mode ?? "edit", isMirror: false,
      excluded: new Set(), unredacted: new Set(), newChat: false, slim: a.slim ?? false, needRound: a.needRound + 1,
      sources: parts, skipped, built: undefined as unknown as BuiltPackage,
    };
    d.built = this.build(d);
    this.drafts.set(d.id, d);
    capMap(this.drafts);
    return this.preview(d);
  }

  /** Änderung in der Vorschau: Stufe, Modus, Teil an/aus, Schwärzung aufheben (nur durch den Nutzer), neuer Gemini-Chat, ganze Dateien. */
  async update(id: string, change: { level?: HandoffLevel; mode?: HandoffMode; toggle?: string; unredact?: string; newChat?: boolean; slim?: boolean; addLarge?: string[] }): Promise<HandoffPreview | undefined> {
    const d = this.drafts.get(id);
    if (!d) return undefined;
    if (change.level) d.level = change.level;
    if (change.mode) d.mode = change.mode;
    if (change.toggle && change.toggle !== "question") { if (d.excluded.has(change.toggle)) d.excluded.delete(change.toggle); else d.excluded.add(change.toggle); }
    if (change.unredact) { if (d.unredacted.has(change.unredact)) d.unredacted.delete(change.unredact); else d.unredacted.add(change.unredact); }
    if (change.newChat !== undefined) d.newChat = change.newChat;
    if (change.slim !== undefined) d.slim = change.slim;
    if (change.addLarge?.length) {
      d.req = { ...d.req, largeFiles: [...new Set([...(d.req.largeFiles ?? []), ...change.addLarge])] };
      d.level = "large";
      const { parts, skipped } = await this.collect(d.req);
      d.sources = parts;
      d.skipped = skipped;
    }
    d.built = this.build(d);
    return this.preview(d);
  }

  /** Rohtext eines Entwurfs oder bereits gesendeten Pakets (für Editor-Vorschau / Neu kopieren). */
  getPackageText(id: string): string | undefined {
    return this.drafts.get(id)?.built.text ?? this.sent.get(id)?.text;
  }

  /** Bereits gesendetes Paket erneut in die Zwischenablage kopieren. */
  async recopy(id: string): Promise<boolean> {
    const text = this.sent.get(id)?.text ?? this.drafts.get(id)?.built.text;
    if (!text) return false;
    await this.deps.writeClipboard(text);
    return true;
  }

  cancel(id: string): void { this.drafts.delete(id); }

  /** Klick auf "Kopieren & Gemini öffnen". */
  async copy(id: string): Promise<{ how: OpenResult; followUp: boolean; tokens: number } | undefined> {
    const d = this.drafts.get(id);
    if (!d) return undefined;
    // Stand beim Kopieren gilt (Dateien könnten sich seit der Vorschau geändert haben → neu bauen ist hier bewusst nicht nötig: die Vorschau zeigte genau das)
    const followUp = this.chatActive && !d.newChat;
    await this.deps.writeClipboard(d.built.text);
    if (!followUp) {
      this.known.clear(); // neuer Gemini-Chat kennt noch nichts
      this.sent.clear();  // Antworten aus dem alten Gemini-Chat dürfen known nicht vergiften
    }
    const how = await openGemini(this.deps.browser, { openIn: this.deps.openIn(), followUp, tabOpen: this.deps.geminiTabOpen() });
    this.chatActive = true;
    this.sent.set(d.id, { id: d.id, question: d.question, mode: d.mode, slim: d.slim, hashes: d.built.hashes, text: d.built.text, needRound: d.needRound });
    capMap(this.sent);
    this.lastSentText = d.built.text;
    this.drafts.delete(id);
    return { how, followUp, tokens: d.built.totalTokens };
  }

  /** Klick auf "Antwort übernehmen": Zwischenablage einmal lesen. force = fremde id trotzdem übernehmen. */
  async paste(force = false): Promise<PasteResult> {
    const raw = await this.deps.readClipboard();
    const parsed = parseAnswer(raw, { knownIds: [...this.sent.keys()], packageText: this.lastSentText });
    if (parsed.status === "empty") return { kind: "empty" };
    if (parsed.status === "package") return { kind: "package" };
    if (parsed.status === "foreign" && !force) return { kind: "foreign", id: parsed.id };
    const answerId = `a${++this.answerSeq}`;
    const last = [...this.sent.values()].at(-1);
    if (parsed.status === "plain") {
      const rec: AnswerRec = { answerId, question: last?.question ?? "", mode: last?.mode ?? "chat", slim: last?.slim ?? false, parsed, needRound: last?.needRound ?? 0, plans: [] };
      this.answers.set(answerId, rec);
      capMap(this.answers);
      return { kind: "answer", answer: { answerId, status: "plain", markdown: parsed.text, edits: [], needs: [], suggestAgy: false, needRound: rec.needRound, mode: rec.mode } };
    }
    const sent = this.sent.get(parsed.id);
    // Paket gilt erst bei vollständiger Antwort als bekannt (nicht bei abgebrochenem incomplete)
    if (sent && parsed.complete) for (const [k, h] of sent.hashes) this.known.set(k, h);
    const rec: AnswerRec = {
      answerId, packageId: parsed.id, question: sent?.question ?? last?.question ?? "",
      mode: sent?.mode ?? last?.mode ?? "edit", slim: sent?.slim ?? last?.slim ?? false,
      parsed, needRound: sent?.needRound ?? 0, plans: [],
    };
    let edits: HandoffEditView[] = [];
    if (parsed.complete) {
      const { plans, invalid } = this.plan(parsed.edits);
      rec.plans = plans;
      edits = [
        ...plans.filter((p) => p.applied > 0).map((p) => {
          const st = lineDiffStats(p.before, p.after);
          return { path: p.rel, ok: true, isNew: p.isNew, added: st.added, removed: st.removed };
        }),
        ...plans.flatMap((p) => p.rejected.map((r) => ({ path: p.rel, ok: false, reason: r.reason }))),
        ...invalid.map((i) => ({ path: i.path || "?", ok: false, reason: i.reason })),
      ];
    }
    this.answers.set(answerId, rec);
    capMap(this.answers);
    return {
      kind: "answer",
      answer: {
        answerId, packageId: parsed.id,
        status: parsed.status === "foreign" ? "foreign" : parsed.complete ? "ok" : "incomplete",
        markdown: parsed.answer, edits, needs: parsed.complete ? parsed.needs : [],
        suggestAgy: parsed.complete && parsed.needs.length > 0 && rec.needRound >= 1,
        needRound: rec.needRound, mode: rec.mode,
      },
    };
  }

  /** Prüffunktion für Zieldateien (Geheimnisse, Ausgeschlossenes, .gitignore, Symlinks nach außen). */
  private checker(): (rel: string) => string | undefined {
    const root = this.deps.root();
    return (rel) => {
      if (!root) return "open a folder to apply changes";
      const ex = excludedReason(rel, ignoreFor(root, rel));
      if (ex) return ex;
      const r = resolveInside(root, rel);
      if (!r.ok) return r.reason;
      // Kurznamen und Symlinks im Projekt: auch der echte Pfad muss erlaubt sein (GIT~1/hooks, ENV~1 …)
      const real = realRelPath(root, r.abs);
      if (!real) return "outside the project folder (via a symbolic link)";
      if (real.split("/").some((s) => s.toLowerCase() === ".git")) return "files under .git are not allowed";
      return real === rel ? undefined : excludedReason(real, ignoreFor(root, real));
    };
  }

  private reader(): (rel: string) => string | undefined {
    const root = this.deps.root();
    return (rel) => (root ? this.deps.readText(path.resolve(root, ...rel.split("/"))) : undefined);
  }

  private plan(edits: Parameters<typeof planEdits>[0]): ReturnType<typeof planEdits> {
    return planEdits(edits, this.reader(), this.checker());
  }

  /** Vor dem Anwenden neu planen – gegen den aktuellen Stand der Datei (auch ungespeichert). */
  planFile(answerId: string, rel: string): { plan?: FilePlan; abs?: string; reason?: string; newlyRejected?: string } {
    const a = this.answers.get(answerId);
    const root = this.deps.root();
    if (!a || a.parsed.status === "plain" || a.parsed.status === "empty" || a.parsed.status === "package" || !a.parsed.complete) return { reason: "this answer offers no changes" };
    if (!root) return { reason: "open a folder to apply changes" };
    const own = a.parsed.edits.filter((e) => {
      const chk = checkEditPath(e.path);
      return chk.ok && chk.rel === rel;
    });
    const { plans, invalid } = this.plan(own);
    const plan = plans.find((p) => p.rel === rel);
    if (!plan || plan.applied === 0) return { reason: plan?.rejected[0]?.reason ?? invalid[0]?.reason ?? "nothing to change" };
    // Passte beim Einfügen noch, jetzt nicht mehr: Die Datei hat sich geändert, nur ein Teil würde ankommen
    const atPaste = a.plans.find((p) => p.rel === rel)?.rejected ?? [];
    const newlyRejected = plan.rejected.length > atPaste.length
      ? (plan.rejected.find((r) => !atPaste.some((x) => x.reason === r.reason)) ?? plan.rejected[0]).reason
      : undefined;
    return { plan, abs: path.resolve(root, ...rel.split("/")), newlyRejected };
  }

  /** "An agy/Claude weitergeben": Frage und Antwort (oder kompaktes Briefing) fürs Eingabefeld (wird nicht gesendet). */
  toAgyText(answerId: string, opts: { brief?: boolean; intro?: string; updateAgents?: boolean } = {}): string | undefined {
    const a = this.answers.get(answerId);
    if (!a) return undefined;
    const answer = a.parsed.status === "plain" ? a.parsed.text : a.parsed.status === "empty" || a.parsed.status === "package" ? "" : a.parsed.answer;
    const intro = opts.intro ?? "Gemini (Web) handoff:";
    const agentsNote = opts.updateAgents
      ? "Only if lasting architecture, commands, or project rules changed, keep AGENTS.md concise (< 100 lines) and update it accordingly; otherwise leave it untouched."
      : undefined;
    if (opts.brief) {
      return [
        intro,
        ...(a.question.trim() ? [`Goal: ${a.question.trim()}`] : []),
        "",
        answer.trim(),
        "",
        "Implement this cleanly in the repository, verify with tests/checks if relevant, and summarize your decisions, changes, and any open issues.",
        ...(agentsNote ? [agentsNote] : []),
      ].join("\n").trim() + "\n";
    }
    return `${a.question.trim() ? `${a.question.trim()}\n\n` : ""}${intro}\n\n${answer.trim()}${agentsNote ? `\n\n${agentsNote}` : ""}\n`;
  }

  /** Eindeutige relative Pfade aller ursprünglich anwendbaren Änderungen dieser Antwort. */
  applicablePaths(answerId: string): string[] {
    const a = this.answers.get(answerId);
    if (!a || a.parsed.status === "plain" || a.parsed.status === "empty" || a.parsed.status === "package" || !a.parsed.complete) return [];
    return [...new Set(a.plans.filter((p) => p.applied > 0).map((p) => p.rel))];
  }

  /** Anzahl offener Entwürfe (Tests). */
  get draftCount(): number { return this.drafts.size; }
  /** Anzahl gemerkter gesendeter Pakete (Tests). */
  get sentCount(): number { return this.sent.size; }
  /** Anzahl gemerkter Antworten (Tests). */
  get answerCount(): number { return this.answers.size; }
}
