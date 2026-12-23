// Neustart eines Unteragenten mit anderem Modell: Steuer-Prompt an den Hauptagenten und
// Zuordnung alter → neuer Agent. Ohne vscode-Abhängigkeit (Host, Webview und Tests nutzen es).
// Hintergrund und Messungen: Plan "levity-unteragent-modellwechsel" (agy 1.5.27).
import type { AgentNode, SubagentModel } from "./protocol";

export const SUBAGENT_MODELS: SubagentModel[] = ["inherit", "flash_lite", "flash", "pro"];

export const isSubagentModel = (v: unknown): v is SubagentModel =>
  typeof v === "string" && (SUBAGENT_MODELS as string[]).includes(v);

/** Erste Zeile des Steuer-Prompts – daran erkennt der Chat ihn (auch beim Wiederladen). */
const HEADER = /^\[Levity\] Restart subagent ("(?:[^"\\]|\\.)*") with model ([a-z_]+)\./;

export interface RestartRequest {
  id: string;
  role: string;
  typeName: string;
  model: SubagentModel;
  workspace?: string;
  brief: string;
}

export function buildRestartPrompt(r: RestartRequest): string {
  const args = [`TypeName ${JSON.stringify(r.typeName)}`, `Role ${JSON.stringify(r.role)}`, `Model "${r.model}"`];
  if (r.workspace && r.workspace !== "inherit") args.push(`Workspace ${JSON.stringify(r.workspace)}`);
  // Delimiter eindeutig wählen, falls der Brief selbst "LEVITY_BRIEF>>>" enthält
  let tag = "LEVITY_BRIEF";
  let suffix = 1;
  while (r.brief.includes(`${tag}>>>`) || r.brief.includes(`<<<${tag}`)) {
    tag = `LEVITY_BRIEF_${suffix++}`;
  }
  return [
    `[Levity] Restart subagent ${JSON.stringify(r.role)} with model ${r.model}.`,
    "This is an automated request from the Levity extension on behalf of the user. Do exactly this:",
    `1. Call manage_subagents with Action "kill" and ConversationIds [${JSON.stringify(r.id)}].`,
    `2. Call invoke_subagent with ${args.join(", ")} and Prompt set to the exact text between the markers below (without the markers).`,
    "3. Then carry on with that subagent as you normally would. Do not start anything else.",
    `<<<${tag}`,
    r.brief,
    `${tag}>>>`,
  ].join("\n");
}

export function parseRestartPrompt(text: string): { role: string; model: string } | undefined {
  const m = HEADER.exec(text.trimStart());
  if (!m) return undefined;
  try { return { role: JSON.parse(m[1]), model: m[2] }; } catch { return undefined; }
}

export interface PendingRestart {
  oldId: string;
  parentId: string;
  role: string;
  typeName: string;
  model: SubagentModel;
  since: number; // ms, Zeitpunkt der Anfrage
}

/** Sucht den neu gestarteten Agenten: gleiche Eltern, Rolle und Typ, nach der Anfrage gestartet. */
export function findReplacement(nodes: AgentNode[], p: PendingRestart, taken: Set<string> = new Set()): AgentNode | undefined {
  return nodes.find((n) =>
    n.id !== p.oldId && !taken.has(n.id) && n.parentId === p.parentId && n.role === p.role && n.typeName === p.typeName &&
    !!n.startedAt && Date.parse(n.startedAt) >= p.since - 2000);
}

/** Darf dieser Knoten neu gestartet werden? (nur direkte Kinder des Hauptagenten, nicht beendet/ersetzt) */
export function canRestart(node: AgentNode, rootId: string | undefined): boolean {
  return !node.noRestart && !!rootId && node.parentId === rootId && node.state !== "killed" && !node.replacedBy && !!node.prompt;
}
