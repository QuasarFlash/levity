// Automatisches Ausweichen bei leerem Kontingent: reine Entscheidungslogik (ohne vscode, testbar).
//
// Grundsatz: Es wird IMMER vom Wunschmodell aus entschieden, nie vom gerade aktiven Modell.
// Nur so kehrt der Chat von selbst zurück, sobald das Kontingent des Wunschmodells wieder frei ist.
// Fehlen Daten (kein Kontingent bekannt, Modell keiner Gruppe zuzuordnen), wird nicht gewechselt.
import type { ConfigOption, UsageGroup } from "./protocol";
import { groupForModel, isExhausted } from "./quota";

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

  /** Fehlertext, den agy als Antwort geschickt hat (nur wenn die Antwort sonst nichts enthält). */
  get errorText(): string | undefined {
    const t = this.text.trim();
    if (!ERROR_TEXT.test(t)) return undefined;
    return t;
  }

  /** Hat agy schon geschrieben oder Werkzeuge benutzt? Dann darf der Prompt nicht wiederholt werden. */
  get started(): boolean {
    if (this.tools) return true;
    const t = this.text.trim();
    return !!t && !ERROR_TEXT.test(t);
  }
}

/** Statt die Nachricht zu wiederholen: kurz zum Fortsetzen anweisen. */
export const CONTINUE_PROMPT =
  "Your previous answer was interrupted because the model's quota ran out; you are now running on a different model. "
  + "First check the current state of the files you were working on, do not repeat anything that is already done, "
  + "then continue the task where you left off.";
