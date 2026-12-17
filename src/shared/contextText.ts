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
