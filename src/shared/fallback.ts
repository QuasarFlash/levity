// Automatisches Ausweichen bei leerem Kontingent: reine Entscheidungslogik (ohne vscode, testbar).
//
// Grundsatz: Es wird IMMER vom Wunschmodell aus entschieden, nie vom gerade aktiven Modell.
// Nur so kehrt der Chat von selbst zurück, sobald das Kontingent des Wunschmodells wieder frei ist.
// Fehlen Daten (kein Kontingent bekannt, Modell keiner Gruppe zuzuordnen), wird nicht gewechselt.
import type { ConfigOption, UsageGroup } from "./protocol";
import { groupForModel, groupModelNames, isExhausted } from "./quota";

/** Einstellung levity.quotaFallback */
export type FallbackSetting = "auto" | "sameModel" | "off";

export function fallbackSetting(v: unknown): FallbackSetting {
  return v === "off" || v === "sameModel" ? v : "auto";
}

/** Kennung des zweiten Topfs (Gemini-Reserve) in der Menge der schon versuchten Töpfe. */
export const RESERVE_POT = "\u0000reserve";

export interface RouteInput {
  /** configOption „model“ der Sitzung (enthält die Liste aller Modelle). */
  model: ConfigOption | undefined;
  /** Wunschmodell (Wert aus model.options); fehlt es, gilt das aktuelle Modell. */
  wish: string | undefined;
  groups: UsageGroup[] | undefined;
  setting: FallbackSetting;
  /** levity.fallbackModel: bevorzugtes Ausweichmodell (Wert oder Anzeigename). */
  preferred?: string;
  /** Gemini-Reserve eingerichtet und gerade nutzbar. */
  reserveReady: boolean;
  /** Gruppen, die zusätzlich als leer gelten (z. B. kurz nach einem Kontingentfehler). */
  extraEmpty?: ReadonlySet<string>;
  /** In dieser Nachricht schon versuchte Töpfe (Gruppennamen bzw. RESERVE_POT). */
  tried?: ReadonlySet<string>;
}

export type Route =
  /** Mit diesem Abo-Modell senden; switched = weicht vom Wunschmodell ab. */
  | { kind: "plan"; model: string; switched: boolean; group?: string }
  /** In der Gemini-Reserve senden. */
  | { kind: "reserve"; group?: string }
  /** Kein Topf frei (oder Ausweichen aus): wie bisher verhalten. */
  | { kind: "blocked"; group?: string };

const optionName = (model: ConfigOption, value: string) => model.options.find((o) => o.value === value)?.name ?? value;

/** Gehört das Modell zu Gemini (nur das kann die Reserve bedienen)? */
export function isGeminiModel(value: string | undefined, name?: string): boolean {
  return /^gemini/i.test(value ?? "") || /^gemini/i.test(name ?? "");
}

export function route(input: RouteInput): Route {
  const { model, groups, setting } = input;
  const wish = input.wish ?? model?.currentValue;
  if (!model || !wish) return { kind: "plan", model: wish ?? "", switched: false };
  const wishGroup = groups?.length ? groupForModel(optionName(model, wish), groups) : undefined;
  // Unbekannte Gruppe oder keine Kontingentdaten: nicht wechseln
  if (!wishGroup) return { kind: "plan", model: wish, switched: false };
  const tried = input.tried ?? new Set<string>();
  const extra = input.extraEmpty ?? new Set<string>();
  const empty = (g: UsageGroup) => isExhausted(g) || extra.has(g.name) || tried.has(g.name);
  if (!empty(wishGroup)) return { kind: "plan", model: wish, switched: false, group: wishGroup.name };
  if (setting === "off") return { kind: "blocked", group: wishGroup.name };

  const reserveOk = input.reserveReady && !tried.has(RESERVE_POT);
  const geminiWish = isGeminiModel(wish, optionName(model, wish));
  if (setting === "sameModel" && geminiWish && reserveOk) return { kind: "reserve", group: wishGroup.name };

  const candidates = model.options.filter((o) => {
    if (o.value === wish) return false;
    const g = groupForModel(o.name, groups);
    return !!g && g.name !== wishGroup.name && !empty(g);
  });
  const pref = input.preferred?.trim().toLowerCase();
  const pick = (pref && candidates.find((o) => o.value.toLowerCase() === pref || o.name.toLowerCase() === pref)) || candidates[0];
  if (pick) return { kind: "plan", model: pick.value, switched: true, group: wishGroup.name };
  // Ganzes Abo leer: Gemini-Reserve (bedient nur Gemini-Modelle, auch wenn der Wunsch Claude ist)
  if (reserveOk) return { kind: "reserve", group: wishGroup.name };
  return { kind: "blocked", group: wishGroup.name };
}

// ---------- Vorschau für die Seitenleiste ----------

export type FallbackPreviewTarget = { kind: "model"; name: string } | { kind: "reserve" } | { kind: "none" };

/**
 * Was passiert gerade mit Nachrichten an eine leere Gruppe? Dieselben Regeln wie route(), nur ohne
 * Sitzung: die Modellliste kommt aus den Gruppenbeschreibungen von `agy usage` (gleiche Reihenfolge).
 * Nur leere Gruppen erscheinen; ist nichts leer, ist die Liste leer.
 */
export function fallbackPreview(input: {
  groups: UsageGroup[] | undefined; setting: FallbackSetting; preferred?: string; reserveReady: boolean;
}): Array<{ group: string; to: FallbackPreviewTarget }> {
  const groups = input.groups ?? [];
  const out: Array<{ group: string; to: FallbackPreviewTarget }> = [];
  for (const g of groups) {
    if (!isExhausted(g)) continue;
    const models = groupModelNames(g);
    const fakeWish = models[0] ?? g.name;
    const options = groups.flatMap((x) => groupModelNames(x)).map((name) => ({ value: name, name }));
    if (!options.some((o) => o.value === fakeWish)) options.unshift({ value: fakeWish, name: fakeWish });
    const model: ConfigOption = { id: "model", name: "Model", type: "select", currentValue: fakeWish, options };
    const r = route({ model, wish: fakeWish, groups, setting: input.setting, preferred: input.preferred, reserveReady: input.reserveReady });
    out.push({ group: g.name, to: r.kind === "plan" && r.switched ? { kind: "model", name: r.model } : r.kind === "reserve" ? { kind: "reserve" } : { kind: "none" } });
  }
  return out;
}

// ---------- Sperre nach Kontingentfehlern ----------

/** `agy usage` kann einem Fehler hinterherhinken: so lange gilt eine Gruppe nach einem Fehler als leer. */
export const QUOTA_LOCK_MS = 5 * 60_000;

/**
 * Merkt sich Gruppen, die gerade mit einem Kontingentfehler gescheitert sind.
 * Die Sperre endet nach QUOTA_LOCK_MS oder sobald `agy usage` die Gruppe selbst als leer meldet
 * (dann ist die Anzeige wieder verlässlich und entscheidet allein).
 */
export class QuotaLocks {
  private locks = new Map<string, number>();

  lock(group: string, now = Date.now()): void { this.locks.set(group, now + QUOTA_LOCK_MS); }

  active(groups: UsageGroup[] | undefined, now = Date.now()): Set<string> {
    for (const [name, until] of [...this.locks]) {
      const g = groups?.find((x) => x.name === name);
      if (until <= now || (g && isExhausted(g))) this.locks.delete(name);
    }
    return new Set(this.locks.keys());
  }

  clear(): void { this.locks.clear(); }
}

// ---------- Was ist in dieser Antwort schon passiert? ----------

/** agy meldet Modellfehler teils als Chattext („⚠ agent executor error: … Error 429 …“) statt als JSON-RPC-Fehler. */
const ERROR_TEXT = /^\s*⚠?\s*agent executor error\b/i;
/**
 * Leeres Kontingent meldet agy (1.5.x) über ACP als letzte Antwortzeile mit stopReason end_turn, z. B.
 * „⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 78h6m38s.“ oder
 * „⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h42m48s.“
 * – allein oder angehängt, wenn das Kontingent mitten in der Arbeit ausgeht. Nur eine ⚠-Schlusszeile mit
 * eindeutigem Wortlaut zählt, damit eine Antwort, die bloß über Kontingente spricht, kein Fehler wird.
 */
const QUOTA_NOTICE = /(?:^|\n)[ \t]*⚠[ \t]*([^\n]*(?:(?:quota|usage limit) (?:reached|exceeded|exhausted)|RESOURCE_EXHAUSTED|\b429\b|rate limit(?:ed| reached| exceeded)?)[^\n]*)\s*$/i;

export class TurnActivity {
  private text = "";
  private tools = false;

  reset(): void { this.text = ""; this.tools = false; }

  observe(update: { sessionUpdate?: string; content?: unknown }): void {
    if (update.sessionUpdate === "tool_call") this.tools = true;
    else if (update.sessionUpdate === "agent_message_chunk") {
      const c = update.content as { type?: string; text?: string } | undefined;
      if (c?.type === "text" && typeof c.text === "string") this.text += c.text;
    }
  }

  /**
   * Fehlertext, den agy als Antwort geschickt hat: eine reine Fehlerantwort („agent executor error“)
   * oder eine Kontingent-Meldung als letzte Zeile (auch nach schon geleisteter Arbeit).
   */
  get errorText(): string | undefined {
    const t = this.text.trim();
    if (ERROR_TEXT.test(t)) return t;
    return QUOTA_NOTICE.exec(t)?.[1].trim();
  }

  /** Hat agy schon geschrieben oder Werkzeuge benutzt? Dann darf der Prompt nicht wiederholt werden. */
  get started(): boolean {
    if (this.tools) return true;
    const t = this.text.trim();
    if (!t || ERROR_TEXT.test(t)) return false;
    return !!t.replace(QUOTA_NOTICE, "").trim();
  }
}

/** Statt die Nachricht zu wiederholen: kurz zum Fortsetzen anweisen. */
export const CONTINUE_PROMPT =
  "Your previous answer was interrupted because the model's quota ran out; you are now running on a different model. "
  + "First check the current state of the files you were working on, do not repeat anything that is already done, "
  + "then continue the task where you left off.";
