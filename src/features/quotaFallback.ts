// Weiterlaufen, wenn ein Kontingent leer ist: derselbe Chat wechselt ohne Rückfrage auf ein Modell
// einer anderen Kontingent-Gruppe (Stufe 1) oder – ist das ganze Abo leer – in die Gemini-Reserve
// (Stufe 2, eigener API-Schlüssel) und kehrt von selbst zum Wunschmodell zurück, sobald dessen
// Kontingent wieder frei ist. Ohne vscode-Abhängigkeit; manager.ts verdrahtet nur.
import type { ConfigOption, UsageGroup } from "../shared/protocol";
import { groupForModel, isQuotaError } from "../shared/quota";
import { QuotaLocks, RESERVE_POT, route, type FallbackSetting, type Route } from "../shared/fallback";
import { isCreditExhausted, isKeyRejected } from "../shared/reserve";

export interface FallbackTarget { configOptions: ConfigOption[] }

export type FallbackHint =
  | { kind: "switch"; group?: string; to: string }   // Wunschmodell leer → anderes Modell des Abos
  | { kind: "back"; to: string; fromReserve?: boolean } // Kontingent wieder da
  | { kind: "reserve"; to: string };                  // ganzes Abo leer → Gemini-Reserve

/** Die Gemini-Reserve aus Sicht des Ausweichens (Stufe 2). */
export interface FallbackReserve {
  /** Eingerichtet, nicht pausiert, Monatsgrenze nicht erreicht. */
  ready(): boolean;
  /** Läuft dieser Chat gerade in der Reserve? */
  active(target: FallbackTarget): boolean;
  /** Darf der Chat freiwillig zurück? (nicht, solange dort Unteragenten laufen) */
  canLeave(target: FallbackTarget): boolean;
  /** Umzug in die Reserve; false = abgebrochen (Chat ist dann wieder im Abo-Prozess). */
  enter(target: FallbackTarget): Promise<boolean>;
  /** Umzug zurück ins Abo; false = fehlgeschlagen (Chat bleibt in der Reserve). */
  leave(target: FallbackTarget): Promise<boolean>;
  /** Fehler in der Reserve (Kontingent, abgelehnter Schlüssel …): pausieren. */
  failed(target: FallbackTarget, message: string): void;
}

export interface QuotaFallbackDeps {
  usage(): UsageGroup[] | undefined;
  freshUsage(): Promise<UsageGroup[] | undefined>;
  settings(): { mode: FallbackSetting; preferred?: string };
  reserve?: FallbackReserve;
  /** Option der Sitzung setzen (ohne den Wunsch zu ändern); liefert die neuen configOptions. Wirft bei Fehlern. */
  setOption(target: FallbackTarget, configId: string, value: string): Promise<ConfigOption[] | undefined>;
  hint(target: FallbackTarget, hint: FallbackHint): void;
  log(line: string): void;
}

/** Ergebnis eines Sendeversuchs (manager.ts füllt es aus session/prompt). */
export interface Attempt<T> {
  result?: T;
  error?: unknown;
  /** Fehler, den agy als Antworttext geschickt hat. */
  errorText?: string;
  /** agy hat in dieser Antwort schon geschrieben oder Werkzeuge benutzt. */
  started: boolean;
  /** Nicht gesendet, weil inzwischen abgebrochen wurde. */
  skipped?: boolean;
  /** Der Versuch lief in der Reserve. */
  reserve?: boolean;
}

/** Der Chat steckt in der Reserve (dort laufen noch Unteragenten), darf dort aber nichts mehr kosten. */
export class ReserveStuckError extends Error {
  constructor() { super("The Gemini reserve is paused, but this chat cannot leave it yet."); }
}

interface Wish { model?: string; thought?: string }

const modelOpt = (opts: ConfigOption[]) => opts.find((o) => o.id === "model" || o.category === "model");
const optById = (opts: ConfigOption[], id: string) => opts.find((o) => o.id === id || o.category === id);
const nameOf = (opts: ConfigOption[], value: string | undefined) =>
  (value && modelOpt(opts)?.options.find((o) => o.value === value)?.name) || value || "";
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : String((e as { message?: unknown })?.message ?? e));

export class QuotaFallback {
  private wishes = new WeakMap<FallbackTarget, Wish>();
  readonly locks = new QuotaLocks();

  constructor(private readonly deps: QuotaFallbackDeps) {}

  /** Neue oder geladene Sitzung: Wunschmodell festhalten (Standard: das aktuelle). */
  remember(target: FallbackTarget, opts: ConfigOption[], wishModel?: string): void {
    this.wishes.set(target, {
      model: wishModel ?? modelOpt(opts)?.currentValue,
      thought: optById(opts, "thought_level")?.currentValue,
    });
  }

  /** Wunsch eines anderen Chats übernehmen (Verzweigung). */
  copyWish(from: FallbackTarget, to: FallbackTarget): void {
    const w = this.wishes.get(from);
    if (w) this.wishes.set(to, { ...w });
  }

  /** Der Nutzer hat selbst etwas gewählt: Modell = neues Wunschmodell, Denkstufe gehört zum Wunsch. */
  userChose(target: FallbackTarget, configId: string, value: string, opts: ConfigOption[]): void {
    const w = this.wishes.get(target) ?? {};
    const model = modelOpt(opts);
    if (configId === model?.id || configId === "model") {
      this.wishes.set(target, { model: value, thought: optById(opts, "thought_level")?.currentValue ?? w.thought });
    } else if (configId === optById(opts, "thought_level")?.id || configId === "thought_level") {
      if (!w.model || model?.currentValue === w.model || this.deps.reserve?.active(target)) this.wishes.set(target, { ...w, thought: value });
    }
  }

  wish(target: FallbackTarget): Wish | undefined { return this.wishes.get(target); }

  private plan(target: FallbackTarget, tried: ReadonlySet<string>): Route {
    const usage = this.deps.usage();
    const s = this.deps.settings();
    return route({
      model: modelOpt(target.configOptions),
      wish: this.wishes.get(target)?.model,
      groups: usage,
      setting: s.mode,
      preferred: s.preferred,
      reserveReady: !!this.deps.reserve?.ready(),
      extraEmpty: this.locks.active(usage),
      tried,
    });
  }

  /** Kann Levity in diesem Chat selbst ausweichen? Dann braucht die Webview keine Limit-Karte. */
  canFallback(target: FallbackTarget): boolean {
    if (this.deps.settings().mode === "off") return false;
    return this.plan(target, new Set()).kind !== "blocked";
  }

  private inReserve(target: FallbackTarget): boolean { return !!this.deps.reserve?.active(target); }

  /** Modell (und bei Rückkehr die Denkstufe des Wunsches) einstellen. */
  private async apply(target: FallbackTarget, model: string): Promise<void> {
    let opts = target.configOptions;
    if (modelOpt(opts)?.currentValue !== model) {
      opts = (await this.deps.setOption(target, modelOpt(opts)?.id ?? "model", model)) ?? target.configOptions;
    }
    const w = this.wishes.get(target);
    if (w?.thought && model === w.model) {
      const tl = optById(opts, "thought_level");
      if (tl && tl.currentValue !== w.thought && tl.options.some((o) => o.value === w.thought)) {
        await this.deps.setOption(target, tl.id, w.thought);
      }
    }
  }

  private async enterReserve(target: FallbackTarget, tried: Set<string>): Promise<boolean> {
    const ok = await this.deps.reserve!.enter(target).catch((e) => {
      this.deps.log(`[fallback] reserve enter failed: ${errorMessage(e)}`);
      return false;
    });
    if (!ok) { tried.add(RESERVE_POT); return false; }
    this.deps.hint(target, { kind: "reserve", to: nameOf(target.configOptions, modelOpt(target.configOptions)?.currentValue) });
    return true;
  }

  /** Auf eine Planung umschalten. true = der Chat ist jetzt dort, wo die Planung ihn haben will. */
  private async follow(target: FallbackTarget, r: Route, tried: Set<string>, reason?: string): Promise<boolean> {
    if (r.kind === "blocked") {
      // Reserve nicht mehr nutzbar (Grenze, Pause, Schlüssel entfernt): zurück, damit der Fehler aus dem Abo kommt
      if (this.inReserve(target) && this.deps.reserve!.canLeave(target)) await this.deps.reserve!.leave(target).catch(() => false);
      return false;
    }
    if (r.kind === "reserve") {
      if (this.inReserve(target)) return true;
      return this.enterReserve(target, tried);
    }
    // Abo-Modell
    const fromReserve = this.inReserve(target);
    if (fromReserve) {
      if (!this.deps.reserve!.canLeave(target)) return false;
      if (!(await this.deps.reserve!.leave(target).catch(() => false))) return false;
    }
    const current = modelOpt(target.configOptions)?.currentValue;
    if (!r.model || (r.model === current && !fromReserve)) return true;
    try {
      await this.apply(target, r.model);
    } catch (e) {
      this.deps.log(`[fallback] could not switch to ${r.model}: ${errorMessage(e)}`);
      return false;
    }
    const to = nameOf(target.configOptions, r.model);
    this.deps.hint(target, r.switched ? { kind: "switch", group: reason ?? r.group, to } : fromReserve ? { kind: "back", to, fromReserve } : { kind: "back", to });
    return true;
  }

  /** Vor dem Senden: richtiges Modell bzw. richtigen Prozess einstellen (Ausweichen oder Rückkehr). */
  private async prepare(target: FallbackTarget, tried: Set<string>): Promise<void> {
    let r = this.plan(target, tried);
    if (r.kind === "reserve") {
      // Die Reserve kostet Geld: nie auf Grund veralteter Zahlen benutzen
      await this.deps.freshUsage().catch(() => undefined);
      r = this.plan(target, tried);
    }
    // Im Abo und schon richtig: nichts tun
    if (r.kind === "plan" && !this.inReserve(target) && r.model === modelOpt(target.configOptions)?.currentValue) return;
    if (r.kind === "reserve" && this.inReserve(target)) return;
    if (r.kind === "blocked" && !this.inReserve(target)) return;
    const ok = await this.follow(target, r, tried);
    if (!ok && r.kind === "reserve") {
      // Umzug in die Reserve abgebrochen: zweite Wahl (falls es eine gibt)
      r = this.plan(target, tried);
      if (r.kind === "plan") await this.follow(target, r, tried);
    }
  }

  /**
   * Eine Nachricht senden. Scheitert sie am Kontingent: Kontingent neu laden, auf einen anderen Topf
   * ausweichen und weitermachen. Jeder Topf wird je Nachricht höchstens einmal versucht; geht nichts
   * mehr, kommt der ursprüngliche Fehler zurück. Hat agy schon gearbeitet, wird nicht wiederholt,
   * sondern zum Fortsetzen angewiesen (send(true)).
   */
  async run<T>(target: FallbackTarget, send: (continuation: boolean) => Promise<Attempt<T>>, cancelled: () => boolean): Promise<Attempt<T>> {
    if (this.deps.settings().mode === "off" && !this.inReserve(target)) return send(false);
    const tried = new Set<string>();
    await this.prepare(target, tried);
    if (cancelled()) return { started: false, skipped: true };
    if (this.inReserve(target) && (this.deps.settings().mode === "off" || !this.deps.reserve!.ready())) {
      return { started: false, reserve: true, error: new ReserveStuckError() };
    }
    let continuation = false;
    let first: Attempt<T> | undefined;
    for (;;) {
      const inReserve = this.inReserve(target);
      const a: Attempt<T> = { ...(await send(continuation)), reserve: inReserve };
      const original: Attempt<T> = (first ??= a);
      const msg = a.error !== undefined ? errorMessage(a.error) : a.errorText;
      if (!msg) return a;
      let reason: string | undefined;
      if (inReserve) {
        if (!isQuotaError(msg) && !isKeyRejected(msg) && !isCreditExhausted(msg)) return a;
        this.deps.reserve!.failed(target, msg);
        tried.add(RESERVE_POT);
      } else {
        if (!isQuotaError(msg)) return a;
        const usage = this.deps.usage();
        const used = modelOpt(target.configOptions)?.currentValue;
        const group = groupForModel(nameOf(target.configOptions, used), usage);
        if (!group) return original; // unbekannte Gruppe: nicht wechseln
        this.locks.lock(group.name);
        tried.add(group.name);
        reason = group.name;
      }
      if (cancelled()) return a;
      await this.deps.freshUsage().catch(() => undefined);
      if (cancelled()) return a;
      const next = this.plan(target, tried);
      if (next.kind === "blocked") {
        if (inReserve) await this.follow(target, next, tried); // Reserve aufgeben, Chat zurück ins Abo
        return original;
      }
      if (next.kind === "plan" && !inReserve && next.model === modelOpt(target.configOptions)?.currentValue) return original;
      if (!(await this.follow(target, next, tried, reason))) return original;
      if (cancelled()) return { ...a, skipped: true };
      continuation ||= a.started;
    }
  }
}
