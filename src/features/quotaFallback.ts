// Weiterlaufen, wenn ein Kontingent leer ist: derselbe Chat wechselt ohne Rückfrage auf ein Modell
// einer anderen Kontingent-Gruppe und kehrt von selbst zum Wunschmodell zurück, sobald dessen
// Kontingent wieder frei ist. Ohne vscode-Abhängigkeit; manager.ts verdrahtet nur.
import type { ConfigOption, UsageGroup } from "../shared/protocol";
import { groupForModel, isQuotaError } from "../shared/quota";
import { QuotaLocks, route, type FallbackSetting, type Route } from "../shared/fallback";

export interface FallbackTarget { configOptions: ConfigOption[] }

export type FallbackHint =
  | { kind: "switch"; group?: string; to: string }   // Wunschmodell leer → anderes Modell
  | { kind: "back"; to: string };                      // Kontingent des Wunschmodells wieder da

export interface QuotaFallbackDeps {
  usage(): UsageGroup[] | undefined;
  freshUsage(): Promise<UsageGroup[] | undefined>;
  settings(): { mode: FallbackSetting; preferred?: string };
  /** Gemini-Reserve nutzbar? (Stufe 2; ohne Reserve immer false) */
  reserveReady(): boolean;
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

  /** Der Nutzer hat selbst etwas gewählt: Modell = neues Wunschmodell, Denkstufe gehört zum Wunsch. */
  userChose(target: FallbackTarget, configId: string, value: string, opts: ConfigOption[]): void {
    const w = this.wishes.get(target) ?? {};
    const model = modelOpt(opts);
    if (configId === model?.id || configId === "model") {
      this.wishes.set(target, { model: value, thought: optById(opts, "thought_level")?.currentValue });
    } else if (configId === optById(opts, "thought_level")?.id && (!w.model || model?.currentValue === w.model)) {
      this.wishes.set(target, { ...w, thought: value });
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
      reserveReady: this.deps.reserveReady(),
      extraEmpty: this.locks.active(usage),
      tried,
    });
  }

  /** Kann Levity in diesem Chat selbst ausweichen? Dann braucht die Webview keine Limit-Karte. */
  canFallback(target: FallbackTarget): boolean {
    if (this.deps.settings().mode === "off") return false;
    return this.plan(target, new Set()).kind !== "blocked";
  }

  /** Modell (und bei Rückkehr die Denkstufe des Wunsches) einstellen. */
  private async apply(target: FallbackTarget, model: string): Promise<void> {
    const mo = modelOpt(target.configOptions);
    let opts = (await this.deps.setOption(target, mo?.id ?? "model", model)) ?? target.configOptions;
    const w = this.wishes.get(target);
    if (w?.thought && model === w.model) {
      const tl = optById(opts, "thought_level");
      if (tl && tl.currentValue !== w.thought && tl.options.some((o) => o.value === w.thought)) {
        opts = (await this.deps.setOption(target, tl.id, w.thought)) ?? opts;
      }
    }
  }

  /** Vor dem Senden: das richtige Modell einstellen (Ausweichen oder Rückkehr). */
  private async prepare(target: FallbackTarget, tried: Set<string>): Promise<void> {
    const r = this.plan(target, tried);
    const current = modelOpt(target.configOptions)?.currentValue;
    if (r.kind !== "plan" || !r.model || r.model === current) return;
    try {
      await this.apply(target, r.model);
      this.deps.hint(target, r.switched
        ? { kind: "switch", group: r.group, to: nameOf(target.configOptions, r.model) }
        : { kind: "back", to: nameOf(target.configOptions, r.model) });
    } catch (e) {
      this.deps.log(`[fallback] could not switch to ${r.model}: ${errorMessage(e)}`);
    }
  }

  /**
   * Eine Nachricht senden. Scheitert sie am Kontingent: Kontingent neu laden, auf einen anderen Topf
   * ausweichen und weitermachen. Jeder Topf wird je Nachricht höchstens einmal versucht; geht nichts
   * mehr, kommt der ursprüngliche Fehler zurück. Hat agy schon gearbeitet, wird nicht wiederholt,
   * sondern zum Fortsetzen angewiesen (send(true)).
   */
  async run<T>(target: FallbackTarget, send: (continuation: boolean) => Promise<Attempt<T>>, cancelled: () => boolean): Promise<Attempt<T>> {
    if (this.deps.settings().mode === "off") return send(false);
    const tried = new Set<string>();
    await this.prepare(target, tried);
    if (cancelled()) return { started: false, skipped: true };
    let continuation = false;
    let first: Attempt<T> | undefined;
    for (;;) {
      const a = await send(continuation);
      first ??= a;
      const msg = a.error !== undefined ? errorMessage(a.error) : a.errorText;
      if (!msg || !isQuotaError(msg)) return a;
      const usage = this.deps.usage();
      const used = modelOpt(target.configOptions)?.currentValue;
      const group = groupForModel(nameOf(target.configOptions, used), usage);
      if (!group) return first; // unbekannte Gruppe: nicht wechseln
      this.locks.lock(group.name);
      tried.add(group.name);
      if (cancelled()) return a;
      await this.deps.freshUsage().catch(() => undefined);
      if (cancelled()) return a;
      const next = this.plan(target, tried);
      const current = modelOpt(target.configOptions)?.currentValue;
      if (next.kind !== "plan" || !next.model || next.model === current) return first;
      try {
        await this.apply(target, next.model);
      } catch (e) {
        this.deps.log(`[fallback] could not switch to ${next.model}: ${errorMessage(e)}`);
        return first;
      }
      if (cancelled()) return { ...a, skipped: true };
      this.deps.hint(target, next.switched
        ? { kind: "switch", group: group.name, to: nameOf(target.configOptions, next.model) }
        : { kind: "back", to: nameOf(target.configOptions, next.model) });
      continuation ||= a.started;
    }
  }
}
