// Slash-Menü: Levity-eigene Befehle + agy-Befehle + gespeicherte Vorlagen, mit Suchfilter und
// Vervollständigung von Argumenten (z. B. "/model fla" → Modelle). Reine Logik, ohne DOM (testbar).
import type { AvailableCommand, ConfigOption, ProviderId, SavedPrompt } from "../../src/shared/protocol";
import { CLAUDE_EXTRA_COMMANDS } from "../../src/shared/claudeCommands";

export type SlashGroup = "claude" | "levity" | "agy" | "skill" | "prompt";

export interface SlashItem {
  key: string;
  name: string; // ohne "/"
  description: string;
  group: SlashGroup;
  hint?: string; // Argument-Hinweis, z. B. "<model>"
  argOption?: string; // configId, dessen Werte als Argument vervollständigt werden
  needsArg?: boolean; // ohne Argument nur vervollständigen, nicht ausführen
  promptText?: string; // für Vorlagen
}

/** Levity-Befehle (Beschreibungen sind i18n-Schlüssel). */
export const LEVITY_COMMANDS: Omit<SlashItem, "key" | "group">[] = [
  { name: "help", description: "Show all commands" },
  { name: "new", description: "Start a new session" },
  { name: "fork", description: "Branch session: open a copy of this conversation in a new tab" },
  { name: "model", description: "Choose the model", hint: "<model>", argOption: "model" },
  { name: "mode", description: "Choose the mode (default, accept edits, auto, plan)", hint: "<mode>", argOption: "mode" },
  { name: "effort", description: "Choose how much the model thinks", hint: "<level>", argOption: "thought_level" },
  { name: "export", description: "Export the chat as Markdown" },
  { name: "log", description: "Show the commands Antigravity ran in this session" },
  { name: "agents", description: "Open the agent map" },
  { name: "changes", description: "Undo the last changes Antigravity made to files" },
  { name: "prompts", description: "Open the prompt library" },
  { name: "save", description: "Save text as a reusable prompt", hint: "<text>", needsArg: true },
  { name: "queue", description: "Clear the queued messages" },
  { name: "stop", description: "Stop the current answer" },
  { name: "usage", description: "Show account and usage" },
  { name: "analytics", description: "Open usage analytics & quota firewall" },
  { name: "relay", description: "Levity Relay: ask Gemini (Web), no Antigravity quota", hint: "[question]" },
  { name: "relay-plan", description: "Levity Relay: work out a plan with Gemini (Web), no Antigravity quota", hint: "[task]" },
  { name: "relay-grill", description: "Levity Relay: let Gemini (Web) question you until the task is clear, no Antigravity quota", hint: "[task]" },
  { name: "relay-review", description: "Levity Relay: let Gemini (Web) review your code, no Antigravity quota", hint: "[focus]" },
  { name: "relay-opinion", description: "Levity Relay: let Gemini (Web) check the latest changes, no Antigravity quota", hint: "[focus]" },
  { name: "mirror", description: "Mirror Levity results & thoughts back to Gemini (Web)" },
  { name: "mcp", description: "Manage MCP servers and plugins" },
  { name: "plugins", description: "Browse recommended plugins and MCP servers" },
  { name: "login", description: "Sign in to Antigravity" },
  { name: "settings", description: "Open the Levity settings" },
  { name: "whatsnew", description: "What's new in Levity" },
];

/** Gehören zu agy oder Levity Relay und ergeben in Claude-Chats keinen Sinn. */
const NOT_FOR_CLAUDE = new Set(["relay", "relay-plan", "relay-grill", "relay-review", "relay-opinion", "mirror", "mcp", "plugins"]);
const CLAUDE_TEXT: Record<string, string> = {
  log: "Show the commands Claude ran in this session",
  changes: "Undo the last changes Claude made to files",
  login: "Use your own Anthropic API key",
};
/** Claude-Befehle für die tägliche Arbeit, in dieser Reihenfolge; alles andere steht unter „Skills und Plugins“. */
const CLAUDE_MAIN = ["plan", "grill-me", "goal", "teamwork", "boost", "learn", "browser", "code-review", "security-review", "simplify", "verify", "run", "debug", "loop", "batch",
  "compact", "context", "init", "recap", "rename", "advisor", "mcp", "plugin", "config", "output-style", "autocompact", "insights", "schedule", "reload-skills"];

export function buildSlashItems(agy: AvailableCommand[], prompts: SavedPrompt[], provider: ProviderId = "agy"): SlashItem[] {
  const claude = provider === "claude";
  const levity: SlashItem[] = LEVITY_COMMANDS.filter((c) => !claude || !NOT_FOR_CLAUDE.has(c.name))
    .map((c) => ({ ...c, description: (claude && CLAUDE_TEXT[c.name]) || c.description, key: `levity:${c.name}`, group: "levity" }));
  let agyItems: SlashItem[] = agy.map((c) => ({
    key: `agy:${c.name}`, name: c.name, description: c.description ?? "", group: "agy",
    hint: c.input?.hint || undefined, needsArg: !!c.input && !/^(\[|<optional)/.test(c.input.hint ?? ""),
  }));
  if (claude) {
    const own = new Set(levity.map((c) => c.name));
    const native = new Set(agyItems.map((c) => c.name));
    const extra = CLAUDE_EXTRA_COMMANDS.filter((c) => !native.has(c.name))
      .map(({ name, description, hint, needsArg }): SlashItem => ({ key: `claude:${name}`, name, description, hint, needsArg, group: "claude" }));
    const rank = (n: string) => CLAUDE_MAIN.indexOf(n);
    // Doppelte Namen (/model, /usage …) führt Levity selbst aus
    agyItems = [...extra, ...agyItems.filter((c) => !own.has(c.name)).map((c) => ({ ...c, group: rank(c.name) >= 0 ? "claude" as const : "skill" as const }))]
      .sort((a, b) => a.group === "claude" && b.group === "claude" ? rank(a.name) - rank(b.name) : 0);
  }
  const promptItems: SlashItem[] = prompts.map((p) => ({
    key: `prompt:${p.id}`, name: p.name.replace(/\s+/g, "-").toLowerCase(), description: p.text.replace(/\s+/g, " ").slice(0, 90),
    group: "prompt", promptText: p.text,
  }));
  return [...levity, ...agyItems, ...promptItems];
}

/** "/name arg…" am Textanfang zerlegen. */
export function parseSlash(text: string): { name: string; arg: string; hasSpace: boolean } | null {
  const m = /^\/(\S*)(\s+([\s\S]*))?$/.exec(text);
  if (!m) return null;
  return { name: m[1], arg: (m[3] ?? "").trimStart(), hasSpace: m[2] !== undefined };
}

/**
 * Sucht ein "/wort" direkt vor dem Cursor – am Textanfang ODER mitten im Text nach Leerzeichen/Zeilenumbruch.
 * Ignoriert URLs (https://…) und Dateipfade (src/foo, /home/user).
 */
export function slashAt(text: string, caret: number): { start: number; query: string; inline: boolean } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)\/([^\s/]*)$/.exec(before);
  if (!m) return null;
  const start = caret - m[2].length - 1;
  return { start, query: m[2], inline: start > 0 };
}

function subsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (const ch of hay) if (ch === needle[i]) i++;
  return i === needle.length;
}

/** Treffer bewerten: Name beginnt mit > Name enthält > Beschreibung enthält > Buchstabenfolge. */
export function scoreSlash(item: SlashItem, query: string): number {
  const q = query.toLowerCase();
  if (!q) return 1;
  const name = item.name.toLowerCase();
  if (name === q) return 100;
  if (name.startsWith(q)) return 80 - Math.min(name.length - q.length, 20);
  if (name.includes(q)) return 50;
  if (item.description.toLowerCase().includes(q)) return 30;
  if (subsequence(q, name)) return 20;
  return 0;
}

const GROUP_ORDER: Record<SlashGroup, number> = { claude: 0, levity: 1, agy: 2, skill: 3, prompt: 4 };

export function filterSlash(items: SlashItem[], query: string): SlashItem[] {
  return items
    .map((item, i) => ({ item, i, s: scoreSlash(item, query) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => query
      ? b.s - a.s || GROUP_ORDER[a.item.group] - GROUP_ORDER[b.item.group] || a.i - b.i
      : GROUP_ORDER[a.item.group] - GROUP_ORDER[b.item.group] || a.i - b.i)
    .map((x) => x.item);
}

/** Werte für Argument-Vervollständigung ("/model fla" → passende Modelle). */
export function argChoices(item: SlashItem | undefined, options: ConfigOption[], arg: string): { value: string; name: string; description?: string; current: boolean }[] {
  if (!item?.argOption) return [];
  const opt = options.find((o) => o.id === item.argOption || o.category === item.argOption);
  if (!opt) return [];
  const q = arg.trim().toLowerCase();
  return opt.options
    .filter((o) => !q || o.name.toLowerCase().includes(q) || o.value.toLowerCase().includes(q))
    .map((o) => ({ value: o.value, name: o.name, description: o.description, current: o.value === opt.currentValue }));
}

/** Argument direkt auflösen (exakter oder eindeutiger Treffer), z. B. bei Enter auf "/model pro". */
export function resolveArg(item: SlashItem, options: ConfigOption[], arg: string): string | undefined {
  const all = argChoices(item, options, "");
  const q = arg.trim().toLowerCase();
  if (!q) return undefined;
  const exact = all.find((c) => c.value.toLowerCase() === q || c.name.toLowerCase() === q);
  if (exact) return exact.value;
  const hits = argChoices(item, options, arg);
  return hits.length === 1 ? hits[0].value : undefined;
}
