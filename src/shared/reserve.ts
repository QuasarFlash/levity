// Gemini-Reserve (Stufe 2): reine Hilfsfunktionen ohne vscode und ohne Dateizugriff.
// Hintergrund und Messungen: docs/acp-capabilities.md, Abschnitt „Gemini-Reserve“.
import type { ConfigOption } from "./protocol";

const modelOpt = (opts: ConfigOption[]) => opts.find((o) => o.id === "model" || o.category === "model");

/**
 * Konfiguration eines Chats in der Reserve: In der Modellauswahl bleibt die Liste des Abos sichtbar
 * (der Nutzer wählt weiter „sein“ Modell), der aktuelle Wert kommt aber aus der Reserve.
 * Denkstufe und Modus zeigen die echten Möglichkeiten der Reserve (z. B. kein „auto“).
 */
export function mergeReserveConfig(abo: ConfigOption[], reserve: ConfigOption[]): ConfigOption[] {
  const aboModel = modelOpt(abo);
  return reserve.map((o) => {
    if ((o.id !== "model" && o.category !== "model") || !aboModel) return o;
    const options = [...aboModel.options];
    for (const r of o.options) if (!options.some((x) => x.value === r.value)) options.push(r);
    return { ...aboModel, currentValue: o.currentValue, options };
  });
}

/** Modell der Reserve: das Wunschmodell, wenn die Reserve es kennt, sonst das bevorzugte, sonst ihr Standard. */
export function pickReserveModel(available: string[], wish?: string, preferred?: string, reserveDefault?: string): string | undefined {
  const has = (v?: string) => !!v && available.includes(v);
  if (has(wish)) return wish;
  const pref = preferred?.trim();
  if (has(pref)) return pref;
  if (has(reserveDefault)) return reserveDefault;
  return available[0];
}

const LEVELS = ["minimal", "low", "medium", "high", "xhigh"];

/** Nächstliegende Denkstufe, die es wirklich gibt (bei Gleichstand die niedrigere, also günstigere). */
export function closestLevel(available: string[], want: string | undefined): string | undefined {
  if (!want || !available.length) return undefined;
  if (available.includes(want)) return want;
  const w = LEVELS.indexOf(want);
  if (w < 0) return undefined;
  let best: string | undefined;
  let dist = Infinity;
  for (const a of available) {
    const i = LEVELS.indexOf(a);
    if (i < 0) continue;
    const d = Math.abs(i - w);
    if (d < dist || (d === dist && i < LEVELS.indexOf(best!))) { best = a; dist = d; }
  }
  return best;
}

/** Lehnt Google den API-Schlüssel ab? (agy meldet das als Chattext oder Fehler) */
export function isKeyRejected(message: string | undefined): boolean {
  return !!message && /API key not valid|API_KEY_INVALID|API key expired|PERMISSION_DENIED|UNAUTHENTICATED|Error 40[013]\b/i.test(message);
}

/** Ersetzt den Schlüssel überall durch einen Platzhalter (Logs, Fehler, Anzeigen). */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 8 || !text) return text;
  return text.split(secret).join("«API key»");
}

/** Monatskennung für die grobe Token-Zählung („2026-12“, Ortszeit). */
export function monthKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export interface MonthlyTokens { month: string; tokens: number }

/** Grobe Zählung der Reserve-Tokens je Monat (kein Kostenrechner). */
export function addTokens(prev: MonthlyTokens | undefined, n: number, now = new Date()): MonthlyTokens {
  const month = monthKey(now);
  const base = prev?.month === month ? prev.tokens : 0;
  return { month, tokens: base + (Number.isFinite(n) && n > 0 ? Math.round(n) : 0) };
}

export function tokensThisMonth(v: MonthlyTokens | undefined, now = new Date()): number {
  return v?.month === monthKey(now) ? v.tokens : 0;
}

// ---------- Guthaben (geschätzte Kosten in Dollar) ----------

/** Standard-Stoppgrenze: 90 % des eingetragenen Guthabens (Puffer, weil Levity nur schätzt). */
export const DEFAULT_STOP_RATIO = 0.9;

/**
 * Gespeicherter Zähler der Reserve. Mit eingetragenem Guthaben zählt er seit `setAt`,
 * ohne Guthaben je Kalendermonat. Google bietet keinen Weg, das echte Prepaid-Guthaben
 * per API-Schlüssel zu lesen – darum trägt der Nutzer den Wert aus AI Studio ein.
 */
export interface ReserveBudget {
  balanceUsd?: number;
  setAt?: string;
  stopUsd?: number;
  month: string;
  spentUsd: number;
  tokens: number;
  cachedTokens: number;
}

const fin = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);
const cents = (n: number) => Math.round(n * 10_000) / 10_000;

/** Liest einen gespeicherten Zähler robust ein (fehlende/kaputte Felder → leer). */
export function normalizeBudget(v: Partial<ReserveBudget> | undefined, now = new Date()): ReserveBudget {
  const balance = fin(v?.balanceUsd);
  const out: ReserveBudget = {
    month: typeof v?.month === "string" ? v.month : monthKey(now),
    spentUsd: fin(v?.spentUsd),
    tokens: Math.round(fin(v?.tokens)),
    cachedTokens: Math.round(fin(v?.cachedTokens)),
  };
  if (balance) {
    out.balanceUsd = balance;
    out.setAt = typeof v?.setAt === "string" ? v.setAt : now.toISOString();
    const rawStop = typeof v?.stopUsd === "number" && Number.isFinite(v.stopUsd) && v.stopUsd >= 0 ? v.stopUsd : undefined;
    out.stopUsd = rawStop !== undefined ? Math.min(rawStop, balance) : cents(balance * DEFAULT_STOP_RATIO);
  } else if (out.month !== monthKey(now)) {
    // Ohne Guthaben: Monatszählung, neuer Monat → von vorn
    return { month: monthKey(now), spentUsd: 0, tokens: 0, cachedTokens: 0 };
  }
  return out;
}

/** Kosten einer Antwort aufaddieren. */
export function addSpend(
  prev: Partial<ReserveBudget> | undefined,
  turn: { usd: number; tokens: number; cachedTokens?: number },
  now = new Date(),
): ReserveBudget {
  const b = normalizeBudget(prev, now);
  return {
    ...b,
    spentUsd: cents(b.spentUsd + fin(turn.usd)),
    tokens: b.tokens + Math.round(fin(turn.tokens)),
    cachedTokens: b.cachedTokens + Math.round(fin(turn.cachedTokens)),
  };
}

/** Neues Guthaben laut AI Studio: Zähler beginnt bei null, die Stoppgrenze behält ihren Anteil. */
export function setBalance(prev: Partial<ReserveBudget> | undefined, balanceUsd: number, now = new Date()): ReserveBudget {
  const old = normalizeBudget(prev, now);
  const balance = cents(fin(balanceUsd));
  if (!balance) return { month: monthKey(now), spentUsd: 0, tokens: 0, cachedTokens: 0 };
  const ratio = old.balanceUsd && old.stopUsd !== undefined ? Math.min(1, old.stopUsd / old.balanceUsd) : DEFAULT_STOP_RATIO;
  return {
    balanceUsd: balance, setAt: now.toISOString(), stopUsd: cents(balance * ratio),
    month: monthKey(now), spentUsd: 0, tokens: 0, cachedTokens: 0,
  };
}

/** Stoppgrenze verschieben (zwischen 0 und dem Guthaben). Ohne Guthaben ohne Wirkung. */
export function setStop(prev: Partial<ReserveBudget> | undefined, stopUsd: number, now = new Date()): ReserveBudget {
  const b = normalizeBudget(prev, now);
  if (!b.balanceUsd || !Number.isFinite(stopUsd)) return b;
  return { ...b, stopUsd: cents(Math.min(b.balanceUsd, Math.max(0, stopUsd))) };
}

/** Stoppgrenze erreicht? (nur mit eingetragenem Guthaben) */
export function budgetReached(b: ReserveBudget): boolean {
  return !!b.balanceUsd && b.stopUsd !== undefined && b.spentUsd >= b.stopUsd;
}

/** Betrag aus einer Eingabe wie „10“, „12,50“, „$12.50“ oder „12.50 $“ (≥ 0, höchstens 100 000). */
export function parseUsd(input: string): number | undefined {
  const s = input.trim().replace(/^\$\s*|\s*(?:\$|usd)$/gi, "").replace(",", ".");
  if (!/^\d{1,6}(?:\.\d{0,2})?$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 100_000 ? n : undefined;
}

/** Meldet Google, dass das Prepaid-Guthaben leer ist? (HTTP 402) */
export function isCreditExhausted(message: string | undefined): boolean {
  return !!message && /\b402\b|Payment Required|insufficient (?:credits?|balance|funds)|(?:credit|prepay(?:ment)?|prepaid|billing) balance|credits?[_ ]exhausted|out of credits?/i.test(message);
}

/** Ergebnis der einmaligen Schlüsselprüfung (GET …/v1beta/models). */
export type KeyVerdict = "ok" | "rejected" | "unverified";
export function keyVerdict(status: number | undefined): KeyVerdict {
  if (status === 400 || status === 401 || status === 403) return "rejected";
  if (status !== undefined && status >= 200 && status < 300) return "ok";
  return "unverified";
}

// ---------- Übergabe-Notiz für den Rückweg ----------

const MAX_TURNS = 8;
const MAX_TEXT = 1_200;
const MAX_NOTE = 7_000;

interface JournalTurn { user: string; answer: string; files: Set<string>; tools: string[] }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} …` : s);

/**
 * Was in der Reserve passiert ist. Der Abo-Prozess kann den Verlauf der Reserve nicht laden
 * (er hält die Sitzungsdateien offen), darum bekommt agy beim Rückweg eine kurze Zusammenfassung.
 */
export class ReserveJournal {
  private turns: JournalTurn[] = [];

  get empty(): boolean { return this.turns.length === 0; }

  user(text: string): void {
    this.turns.push({ user: text.trim(), answer: "", files: new Set(), tools: [] });
    if (this.turns.length > MAX_TURNS) this.turns.shift();
  }

  observe(update: { sessionUpdate?: string; content?: unknown; title?: unknown; kind?: unknown; locations?: unknown }): void {
    const t = this.turns.at(-1);
    if (!t) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      const c = update.content as { type?: string; text?: string } | undefined;
      if (c?.type === "text" && typeof c.text === "string") t.answer += c.text;
    } else if (update.sessionUpdate === "tool_call") {
      const title = typeof update.title === "string" ? update.title : "";
      if (title && t.tools.length < 12) t.tools.push(clip(title, 120));
      if (update.kind === "edit" && Array.isArray(update.locations)) {
        for (const l of update.locations as Array<{ path?: unknown }>) if (typeof l?.path === "string") t.files.add(l.path);
      }
    }
  }

  clone(): ReserveJournal {
    const j = new ReserveJournal();
    j.turns = this.turns.map((t) => ({ ...t, files: new Set(t.files), tools: [...t.tools] }));
    return j;
  }

  /** Text, der der nächsten Nachricht im Abo vorangestellt wird. */
  handover(): string | undefined {
    if (!this.turns.length) return undefined;
    const parts: string[] = [
      "[Levity handover] While the quota of the user's plan was used up, this conversation continued in a separate "
      + "Gemini session (the user's own Gemini API key). You cannot see those messages in your history, so here is a summary. "
      + "Treat it as part of this conversation. Check the current state of the files before you rely on it.",
    ];
    for (const t of this.turns) {
      parts.push(`User: ${clip(t.user, MAX_TEXT)}`);
      if (t.tools.length) parts.push(`Tools used: ${t.tools.join("; ")}`);
      if (t.files.size) parts.push(`Files edited: ${[...t.files].slice(0, 20).join(", ")}`);
      if (t.answer.trim()) parts.push(`Assistant: ${clip(t.answer.trim(), MAX_TEXT)}`);
    }
    parts.push("[End of handover – the user's new message follows.]");
    let note = parts.join("\n\n");
    if (note.length > MAX_NOTE) note = `${note.slice(0, MAX_NOTE)} …\n\n[End of handover – the user's new message follows.]`;
    return note;
  }
}
