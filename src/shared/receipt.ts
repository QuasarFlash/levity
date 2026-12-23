// Kontingent-Beleg pro Antwort: Was hat die Antwort vom Kontingent verbraucht, und welcher Agent hat die Tokens erzeugt?
// Ohne vscode-Abhängigkeit (testbar).
import type { AgentNode, PromptUsage, TurnReceipt, UsageGroup } from "./protocol";

/** Unter dieser Änderung (Rundung in agy) zählt ein Fenster als unverändert. */
const MIN_DELTA = 0.0005;
const MAX_AGENTS = 6;

/** New input of an answer. Claude reports the part it writes to the cache separately from inputTokens. */
export const newInputTokens = (u: PromptUsage | undefined): number => (u?.inputTokens ?? 0) + (u?.cachedWriteTokens ?? 0);

export type TokenSnapshot = Map<string, number>;

export const agentTokens = (n: AgentNode) => n.tokens.input + n.tokens.output;

export function tokenSnapshot(nodes: AgentNode[]): TokenSnapshot {
  return new Map(nodes.map((n) => [n.id, agentTokens(n)]));
}

/** Verbrauch je Fenster zwischen zwei Messungen (Rücksetzungen dazwischen werden ignoriert). */
export function quotaDelta(before: UsageGroup[] | undefined, after: UsageGroup[] | undefined): TurnReceipt["buckets"] {
  if (!before || !after) return [];
  const out: TurnReceipt["buckets"] = [];
  for (const g of after) {
    const old = before.find((x) => x.name === g.name);
    if (!old) continue;
    for (const b of g.buckets) {
      const ob = old.buckets.find((x) => x.id === b.id);
      if (!ob || b.disabled || ob.disabled) continue;
      const used = ob.remainingFraction - b.remainingFraction;
      if (used > MIN_DELTA) out.push({ group: g.name, window: b.window, used, remaining: b.remainingFraction });
    }
  }
  return out;
}

/** Tokens je Agent seit Beginn der Antwort, absteigend; kleine Anteile werden zusammengefasst. */
export function agentShares(before: TokenSnapshot, nodes: AgentNode[]): { agents: TurnReceipt["agents"]; totalTokens: number } {
  const rows = nodes
    .map((n) => ({ id: n.id, role: n.parentId ? n.role : "Main agent", main: !n.parentId, model: n.model, tokens: Math.max(0, agentTokens(n) - (before.get(n.id) ?? 0)) }))
    .filter((r) => r.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
  const totalTokens = rows.reduce((s, r) => s + r.tokens, 0);
  if (!totalTokens) return { agents: [], totalTokens: 0 };
  const top = rows.slice(0, MAX_AGENTS);
  const rest = rows.slice(MAX_AGENTS);
  if (rest.length) top.push({ id: "_others", role: `+${rest.length}`, main: false, model: undefined, tokens: rest.reduce((s, r) => s + r.tokens, 0) });
  return { agents: top.map((r) => ({ ...r, share: r.tokens / totalTokens })), totalTokens };
}

/** Größter Verbrauch eines Fensters (für das Budget). */
export function maxUsed(buckets: TurnReceipt["buckets"], window?: string): number {
  return buckets.filter((b) => !window || b.window === window).reduce((m, b) => Math.max(m, b.used), 0);
}
