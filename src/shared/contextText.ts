// Prompt-Texte für die Kontext-Leiste (ohne vscode-Abhängigkeit).
import type { EditorContext } from "./protocol";

/** Zusätzliche Prompt-Blöcke für Auswahl und Probleme (Datei selbst geht als resource_link). */
export function contextTextBlocks(ctx: EditorContext, opts: { selection?: boolean; problems?: boolean }): string[] {
  const out: string[] = [];
  if (opts.selection && ctx.selection) {
    const s = ctx.selection;
    const lines = s.startLine === s.endLine ? `line ${s.startLine}` : `lines ${s.startLine}-${s.endLine}`;
    out.push(`Selected code in ${ctx.rel} (${lines}):\n\`\`\`${ctx.languageId}\n${s.text}\n\`\`\``);
  }
  if (opts.problems && ctx.problems.length) {
    out.push(`Problems reported by VS Code in ${ctx.rel}:\n` + ctx.problems.map((p) => `- line ${p.line} (${p.severity}): ${p.message}`).join("\n"));
  }
  return out;
}

/**
 * Extracts the most recent user+assistant text turns from a chat timeline so Gemini Handoff
 * understands follow-up references like "explain #3". Omits tool/diff noise and caps total size.
 */
export function extractRecentChatContext(
  items: ReadonlyArray<{ kind: string; text?: string }>,
  maxChars = 4000,
  maxTurns = 2,
): string | undefined {
  const turns: Array<{ user?: string; assistant: string[] }> = [];
  let current: { user?: string; assistant: string[] } | null = null;
  for (const it of items) {
    if (it.kind === "user" && typeof it.text === "string" && it.text.trim()) {
      current = { user: it.text.trim(), assistant: [] };
      turns.push(current);
    } else if (it.kind === "text" && typeof it.text === "string" && it.text.trim()) {
      if (!current) {
        current = { assistant: [] };
        turns.push(current);
      }
      current.assistant.push(it.text.trim());
    }
  }
  const recent = turns.slice(-Math.max(1, maxTurns));
  if (!recent.length) return undefined;
  const parts: string[] = [];
  for (const turn of recent) {
    if (turn.user) parts.push(`User:\n${turn.user}`);
    const reply = turn.assistant.join("\n\n").trim();
    if (reply) parts.push(`Assistant:\n${reply}`);
  }
  const joined = parts.join("\n\n---\n\n").trim();
  if (!joined) return undefined;
  if (joined.length <= maxChars) return joined;
  // Keep the most recent end of the conversation (where "#3" or latest options live)
  const tail = joined.slice(joined.length - Math.max(200, maxChars - 32));
  const nl = tail.indexOf("\n");
  return `[… earlier chat omitted]\n${nl > 0 && nl < 120 ? tail.slice(nl + 1) : tail}`;
}

/** Minimal structural view of a chat timeline item for building a Gemini Execution Mirror. */
export interface MirrorTimelineItem {
  kind: string;
  id?: string;
  text?: string;
  entries?: ReadonlyArray<{ content: string; status: string }>;
  set?: { files: ReadonlyArray<{ rel: string; path?: string; status: string; added: number; removed: number }> };
  undone?: ReadonlyArray<string>;
  edits?: Readonly<Record<string, { state: string }>>;
  call?: { title?: string; status?: string; content?: ReadonlyArray<{ type?: string; text?: string; content?: { type?: string; text?: string } }>; rawOutput?: unknown };
}

/** Läuft bei jedem Textstück mit: einmal gezählte Bearbeitungen nicht erneut vergleichen. */
const statsCache = new WeakMap<object, { added: number; removed: number }>();

/** Grobe Zeilenzahl einer Änderung: gemeinsamer Anfang und gemeinsames Ende zählen nicht. */
function roughStats(before: string | null | undefined, after: string): { added: number; removed: number } {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s += 1;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e += 1;
  return { added: b.length - s - e, removed: a.length - s - e };
}

export interface RestoredChanges { kind: "changes"; id: string; restored: true; set: { files: Array<{ rel: string; path: string; status: "added" | "modified"; added: number; removed: number }> }; undone: string[] }

/**
 * Nach dem Wiederöffnen eines Chats fehlen die Änderungskarten (es gibt sie nur live). Damit Gemini (Web) die
 * Änderungen des Agenten trotzdem bekommt, werden sie je Antwort aus den gespeicherten Bearbeitungen abgeleitet.
 * `rel` liefert den Pfad im Projekt oder undefined, wenn die Datei nicht dazugehört.
 */
export function withRestoredChanges<T extends { kind: string; id?: string }>(items: ReadonlyArray<T>, rel: (path: string) => string | undefined): Array<T | RestoredChanges> {
  const out: Array<T | RestoredChanges> = [];
  let files = new Map<string, RestoredChanges["set"]["files"][number]>();
  let tracked = false;
  let first = "";
  const close = () => {
    if (files.size && !tracked) out.push({ kind: "changes", id: `restored:${first}`, restored: true, set: { files: [...files.values()] }, undone: [] });
    files = new Map();
    tracked = false;
  };
  for (const it of items) {
    // Eine Übergabe enthält alles davor
    if (it.kind === "user" || it.kind === "handoff") close();
    if (it.kind === "changes") tracked = true;
    const call = it.kind === "tool" ? (it as unknown as MirrorTimelineItem).call : undefined;
    if (call?.status === "completed") {
      for (const c of (call.content ?? []) as ReadonlyArray<{ type?: string; path?: string; oldText?: string | null; newText?: string }>) {
        if (c.type !== "diff" || typeof c.path !== "string" || typeof c.newText !== "string") continue;
        const r = rel(c.path);
        if (!r) continue;
        if (!files.size) first = it.id ?? r;
        const stats = statsCache.get(c) ?? roughStats(c.oldText, c.newText);
        statsCache.set(c, stats);
        const had = files.get(r);
        files.set(r, {
          rel: r, path: c.path, status: had?.status ?? (typeof c.oldText === "string" ? "modified" : "added"),
          added: (had?.added ?? 0) + stats.added, removed: (had?.removed ?? 0) + stats.removed,
        });
      }
    }
    out.push(it);
  }
  close();
  return out;
}

export interface ExecutionMirrorData {
  summary?: string;
  thoughts?: string;
  plan?: string;
  changes?: string;
  toolErrors?: string;
  rels: string[];
  lastItemId?: string;
  turnCount: number;
}

function capBlock(text: string, maxChars: number, fromTail = false): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (fromTail) {
    const tail = trimmed.slice(trimmed.length - Math.max(120, maxChars - 24));
    const nl = tail.indexOf("\n");
    return `[… earlier omitted]\n${nl > 0 && nl < 120 ? tail.slice(nl + 1) : tail}`;
  }
  const head = trimmed.slice(0, Math.max(120, maxChars - 24));
  const nl = head.lastIndexOf("\n");
  return `${nl > head.length / 2 ? head.slice(0, nl) : head}\n[… truncated]`;
}

function toolOutputText(call: NonNullable<MirrorTimelineItem["call"]>): string {
  const chunks: string[] = [];
  if (Array.isArray(call.content)) {
    for (const c of call.content) {
      if (typeof c?.text === "string" && c.text.trim()) chunks.push(c.text.trim());
      else if (typeof c?.content?.text === "string" && c.content.text.trim()) chunks.push(c.content.text.trim());
    }
  }
  if (!chunks.length && call.rawOutput !== undefined && call.rawOutput !== null) {
    const raw = typeof call.rawOutput === "string" ? call.rawOutput : JSON.stringify(call.rawOutput);
    if (raw?.trim()) chunks.push(raw.trim());
  }
  return chunks.join("\n").trim();
}

/**
 * Extracts what happened in Levity since `sinceItemId` (results, thoughts, plan status,
 * changed files, and failed tool outputs) so the user can mirror it back into the same
 * Gemini (Web) chat without losing decisions or reasoning.
 */
export function extractExecutionMirror(
  items: ReadonlyArray<MirrorTimelineItem>,
  opts: { sinceItemId?: string; fromIndex?: number; maxSummaryChars?: number; maxThoughtChars?: number; maxErrorChars?: number } = {},
): ExecutionMirrorData {
  const maxSummary = opts.maxSummaryChars ?? 4500;
  const maxThoughts = opts.maxThoughtChars ?? 2500;
  const maxErrors = opts.maxErrorChars ?? 2500;

  let startIdx = 0;
  if (opts.fromIndex !== undefined) {
    startIdx = opts.fromIndex;
  } else if (opts.sinceItemId) {
    const found = items.findIndex((it) => it.id === opts.sinceItemId);
    if (found >= 0) startIdx = found + 1;
  } else {
    // Fallback: start right after the most recent Gemini answer in the timeline
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === "handoffAnswer" || items[i].kind === "handoff") {
        startIdx = i + 1;
        break;
      }
    }
  }

  const slice = items.slice(startIdx);
  const summaryParts: string[] = [];
  const thoughtParts: string[] = [];
  let latestPlan: ReadonlyArray<{ content: string; status: string }> | undefined;
  const changeMap = new Map<string, { rel: string; status: string; added: number; removed: number; undone: boolean }>();
  const errParts: string[] = [];
  const decided: string[] = [];
  let turnCount = 0;

  for (const it of slice) {
    if (it.kind === "user" && typeof it.text === "string" && it.text.trim()) {
      turnCount += 1;
      summaryParts.push(`User:\n${it.text.trim()}`);
    } else if (it.kind === "text" && typeof it.text === "string" && it.text.trim()) {
      summaryParts.push(`Assistant:\n${it.text.trim()}`);
    } else if (it.kind === "thought" && typeof it.text === "string" && it.text.trim()) {
      thoughtParts.push(it.text.trim());
    } else if (it.kind === "plan" && Array.isArray(it.entries) && it.entries.length) {
      latestPlan = it.entries;
    } else if (it.kind === "changes" && it.set?.files?.length) {
      const undone = new Set(it.undone ?? []);
      for (const f of it.set.files) {
        changeMap.set(f.rel, { rel: f.rel, status: f.status, added: f.added, removed: f.removed, undone: undone.has(f.path ?? f.rel) || undone.has(f.rel) });
      }
    } else if (it.kind === "handoffAnswer" && it.edits) {
      for (const [rel, e] of Object.entries(it.edits)) decided.push(`- ${rel} (your suggestion: ${e.state === "failed" ? "could not be applied" : e.state})`);
    } else if (it.kind === "tool" && it.call && (it.call.status === "failed" || it.call.status === "error")) {
      const title = (it.call.title ?? "tool").trim();
      const out = toolOutputText(it.call);
      errParts.push(out ? `- ${title}\n${capBlock(out, 700, true)}` : `- ${title} (failed)`);
    }
  }

  const rels = [...changeMap.values()].filter((c) => !c.undone && c.status !== "deleted").map((c) => c.rel);
  const plan = latestPlan
    ? latestPlan.map((e) => `- [${e.status === "completed" ? "x" : e.status === "in_progress" ? "~" : " "}] ${e.content}`).join("\n")
    : undefined;
  const changeLines = [...changeMap.values()].map((c) => `- ${c.rel} (${c.status}${c.undone ? ", undone" : ""}: +${c.added} -${c.removed})`);
  const changes = [...decided, ...changeLines].join("\n") || undefined;

  const lastItemId = items.length ? items[items.length - 1].id : undefined;
  return {
    summary: summaryParts.length ? capBlock(summaryParts.join("\n\n---\n\n"), maxSummary, true) : undefined,
    thoughts: thoughtParts.length ? capBlock(thoughtParts.join("\n\n---\n\n"), maxThoughts, true) : undefined,
    plan,
    changes,
    toolErrors: errParts.length ? capBlock(errParts.join("\n\n"), maxErrors, true) : undefined,
    rels,
    lastItemId,
    turnCount,
  };
}
