// Schwarm-Wächter: erkennt Unteragenten, die sich im Kreis drehen, hängen oder auffällig viele Tokens verbrauchen.
// Ohne vscode-Abhängigkeit (testbar).
import type { AgentNode, AgentStep, WatchAlert } from "../shared/protocol";
import type { WatchdogThresholds } from "../shared/firewall";

export const LOOP_WINDOW = 8; // die letzten n Werkzeugaufrufe
export const LOOP_REPEATS = 4; // so oft derselbe Aufruf → Schleife
export const STALL_MS = 10 * 60_000;
export const BURN_WINDOW_MS = 5 * 60_000;
/** Ungecachte Input-Tokens (+ Output) pro Fenster, die als übermäßiger Verbrauch gelten. */
export const BURN_TOKENS = 1_500_000;
/** Output-Tokens allein pro Fenster (fängt ausufernde Generierung unabhängig vom Cache ab). */
export const BURN_OUTPUT_TOKENS = 150_000;

/** Derselbe Werkzeugaufruf (Name + Argumente) mehrfach unter den letzten Aufrufen? */
export function detectLoop(steps: AgentStep[], loopWindow = LOOP_WINDOW, loopRepeats = LOOP_REPEATS): string | undefined {
  if (loopWindow <= 0 || loopRepeats <= 0) return undefined;
  const calls = steps.filter((s) => s.kind === "tool").slice(-loopWindow);
  const count = new Map<string, number>();
  for (const c of calls) {
    const key = `${c.tool}:${JSON.stringify(c.args ?? {})}`;
    const n = (count.get(key) ?? 0) + 1;
    count.set(key, n);
    if (n >= loopRepeats) return c.tool;
  }
  return undefined;
}

/** Läuft laut agy noch, aber seit langem kein neuer Schritt (inkl. Start-Hänger vor der ersten Zeile). */
export function isStalled(n: AgentNode, now: number, stallMs = STALL_MS): boolean {
  const since = n.lastActivityAt ?? n.startedAt;
  return n.state === "running" && !!since && now - Date.parse(since) > stallMs;
}

export class Watchdog {
  private fired = new Set<string>();
  private samples = new Map<string, { at: number; effective: number; output: number }[]>();

  /** Neue Warnungen (jede Art je Agent nur einmal). Der Hauptagent wird nicht überwacht. */
  check(nodes: AgentNode[], now = Date.now(), thresholds?: Partial<WatchdogThresholds>): WatchAlert[] {
    const loopWindow = thresholds?.loopWindow ?? LOOP_WINDOW;
    const loopRepeats = thresholds?.loopRepeats ?? LOOP_REPEATS;
    const stallMs = thresholds?.stallMs ?? STALL_MS;
    const burnTokens = thresholds?.burnTokens ?? BURN_TOKENS;
    const burnOutputTokens = thresholds?.burnOutputTokens ?? BURN_OUTPUT_TOKENS;
    const out: WatchAlert[] = [];
    for (const n of nodes) {
      if (!n.parentId || n.replacedBy || n.state === "done" || n.state === "killed" || n.state === "failed") continue;
      // Prompt-Cache-Lesezugriffe abziehen, damit große Codebases keine False-Positives auslösen
      const effective = Math.max(0, n.tokens.input - n.tokens.cache) + n.tokens.output;
      const hist = (this.samples.get(n.id) ?? []).filter((s) => now - s.at <= BURN_WINDOW_MS);
      hist.push({ at: now, effective, output: n.tokens.output });
      this.samples.set(n.id, hist);
      const fire = (kind: WatchAlert["kind"], detail: string) => {
        const key = `${n.id}:${kind}`;
        if (this.fired.has(key)) return;
        this.fired.add(key);
        out.push({ agentId: n.id, role: n.role, model: n.model, kind, detail });
      };
      const loop = n.state === "running" ? detectLoop(n.steps, loopWindow, loopRepeats) : undefined;
      if (loop) fire("loop", loop);
      if (isStalled(n, now, stallMs)) fire("stalled", (n.lastActivityAt ?? n.startedAt)!);
      const burnedEffective = effective - hist[0].effective;
      const burnedOutput = n.tokens.output - hist[0].output;
      if (burnedEffective >= burnTokens || burnedOutput >= burnOutputTokens) {
        fire("burn", String(Math.max(burnedEffective, burnedOutput)));
      }
    }
    return out;
  }

  /** Nach einem Neustart oder für eine neue Antwort: Warnungen wieder zulassen. */
  reset(agentId?: string): void {
    if (!agentId) { this.fired.clear(); this.samples.clear(); return; }
    for (const k of [...this.fired]) if (k.startsWith(`${agentId}:`)) this.fired.delete(k);
    this.samples.delete(agentId);
  }
}
