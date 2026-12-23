// Reine Hilfsfunktionen für PR-Zusammenfassungen, Agent-Map-Dateisprünge und „Als Agent/Team speichern“.
import type { AgentNode, AgentStep, ChangedFile, ReplayData, StudioAgent, SubagentModel, TeamMember } from "./protocol";
import { normalizeAgyPath } from "./paths";

export interface PrCommandInfo {
  command: string;
  exitCode?: number;
  failed?: boolean;
}

export interface ChatPrInput {
  title: string;
  prompts: string[];
  changes: ChangedFile[];
  commands: PrCommandInfo[];
  agents: AgentNode[];
}

function cleanLine(s: string, max = 140): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** Erzeugt eine kopierfertige Markdown-PR-Zusammenfassung aus dem Chat-Verlauf. */
export function buildPrSummaryFromChat(input: ChatPrInput): string {
  const lines: string[] = [];
  const heading = input.title?.trim() || "Changes";
  lines.push(`## Summary`, "");
  lines.push(`**${heading}**`);
  const meaningful = input.prompts
    .map((p) => cleanLine(p, 180))
    .filter((p) => p && !p.startsWith("/"));
  if (meaningful.length) {
    lines.push("");
    for (const p of meaningful.slice(0, 6)) lines.push(`- ${p}`);
  }

  // Geänderte Dateien (dedupliziert nach rel, Summen aggregiert)
  if (input.changes.length) {
    const byFile = new Map<string, { rel: string; status: ChangedFile["status"]; added: number; removed: number }>();
    for (const f of input.changes) {
      const prev = byFile.get(f.rel);
      if (prev) {
        prev.added += f.added;
        prev.removed += f.removed;
        prev.status = f.status;
      } else {
        byFile.set(f.rel, { rel: f.rel, status: f.status, added: f.added, removed: f.removed });
      }
    }
    const files = [...byFile.values()];
    const totAdd = files.reduce((n, f) => n + f.added, 0);
    const totDel = files.reduce((n, f) => n + f.removed, 0);
    lines.push("", `## Changes (${files.length} files, +${totAdd} / -${totDel})`, "");
    for (const f of files.slice(0, 40)) {
      const tag = f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M";
      lines.push(`- \`[${tag}]\` \`${f.rel}\` (+${f.added} / -${f.removed})`);
    }
    if (files.length > 40) lines.push(`- … and ${files.length - 40} more files`);
  }

  // Ausgeführte Prüfungen / Befehle
  if (input.commands.length) {
    const uniq = new Map<string, PrCommandInfo>();
    for (const c of input.commands) {
      const cmd = cleanLine(c.command, 120);
      if (cmd) uniq.set(cmd, { ...c, command: cmd });
    }
    if (uniq.size) {
      lines.push("", "## Verification", "");
      for (const c of [...uniq.values()].slice(0, 12)) {
        const mark = c.failed || (c.exitCode !== undefined && c.exitCode !== 0)
          ? `✗ (exit ${c.exitCode ?? "failed"})`
          : c.exitCode === 0 ? "✓" : "•";
        lines.push(`- ${mark} \`${c.command}\``);
      }
    }
  }

  // Beteiligte Unteragenten
  const subs = input.agents.filter((a) => a.parentId !== null);
  if (subs.length) {
    lines.push("", `## Agents (${subs.length})`, "");
    for (const a of subs.slice(0, 12)) {
      const model = a.model ? ` · \`${a.model}\`` : "";
      lines.push(`- **${a.role || a.typeName}** (${a.typeName}${model}) – ${a.stepCount} steps`);
    }
  }

  lines.push("", "---", "_Prepared with [Levity](https://github.com/YoutscheenDerEchte/levity)_");
  return lines.join("\n");
}

/** Argument aus einer Schritt-Beschriftung („<werkzeug> <argument>“, ältere Replays „<werkzeug> · <argument>“). */
function stepArg(s: { tool?: string; label: string }): string {
  const rest = s.tool && s.label.startsWith(s.tool) ? s.label.slice(s.tool.length) : s.label;
  return rest.replace(/^\s*[·:]?\s*/, "").trim();
}

/** Erzeugt eine kopierfertige Markdown-PR-Zusammenfassung aus einem Swarm-Replay. */
export function buildPrSummaryFromReplay(data: ReplayData): string {
  const lines: string[] = ["## Summary", "", `**${data.title || "Session"}**`];
  const edited = new Set<string>();
  const cmds: string[] = [];

  for (const a of data.agents) {
    for (const s of a.steps) {
      if (s.kind !== "tool" || !s.tool) continue;
      if (/edit|write|replace|create/i.test(s.tool)) {
        const file = s.file ?? stepArg(s);
        if (file) edited.add(cleanLine(file, 100));
      } else if (/command|run|exec|shell/i.test(s.tool)) {
        const cmd = stepArg(s);
        if (cmd) cmds.push(cleanLine(cmd, 100));
      }
    }
  }

  if (edited.size) {
    lines.push("", `## Touched files (${edited.size})`, "");
    for (const f of [...edited].slice(0, 30)) lines.push(`- \`${f}\``);
  }

  const uniqCmds = [...new Set(cmds)];
  if (uniqCmds.length) {
    lines.push("", "## Commands run", "");
    for (const c of uniqCmds.slice(0, 12)) lines.push(`- \`${c}\``);
  }

  if (data.agents.length) {
    lines.push("", `## Agents (${data.agents.length})`, "");
    for (const a of data.agents.slice(0, 15)) {
      const model = a.model ? ` · \`${a.model}\`` : "";
      lines.push(`- **${a.role || a.typeName}** (${a.typeName}${model}) – ${a.steps.length} steps`);
    }
  }

  lines.push("", "---", "_Prepared with [Levity](https://github.com/YoutscheenDerEchte/levity)_");
  return lines.join("\n");
}

/** Extrahiert einen klickbaren Dateipfad + optionale Zeilennummer aus den Argumenten eines AgentStep. */
export function extractStepFileTarget(step: AgentStep): { path: string; line?: number } | undefined {
  if (step.kind !== "tool" || !step.args) return undefined;
  const pathKeys = ["AbsolutePath", "TargetFile", "FilePath", "Path", "File", "path", "file", "file_path", "notebook_path"];
  let raw: string | undefined;
  for (const k of pathKeys) {
    const v = step.args[k];
    if (typeof v === "string" && v.trim()) { raw = v.trim(); break; }
  }
  if (!raw) return undefined;
  // URLs oder offensichtliche Suchmuster ohne Pfadtrenner überspringen
  if (/^https?:\/\//i.test(raw)) return undefined;
  if (!/[\\/]/.test(raw) && !/\.[a-z0-9]{1,8}$/i.test(raw)) return undefined;
  const normalized = normalizeAgyPath(raw);
  const lineKeys = ["StartLine", "Line", "line", "startLine", "StartLineNumber", "offset"];
  let line: number | undefined;
  for (const k of lineKeys) {
    const v = step.args[k];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) { line = Math.floor(v); break; }
    if (typeof v === "string" && /^\d+$/.test(v.trim())) { line = parseInt(v.trim(), 10); break; }
  }
  return { path: normalized, line };
}

function slugName(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  return s || "custom-agent";
}

function toSubModel(raw?: string): SubagentModel {
  if (raw === "flash_lite" || raw === "flash" || raw === "pro" || raw === "inherit") return raw;
  if (raw && /lite/i.test(raw)) return "flash_lite";
  if (raw && /flash/i.test(raw)) return "flash";
  if (raw && /pro/i.test(raw)) return "pro";
  return "inherit";
}

/** Erzeugt einen Entwurf für Agent Studio (Team bei Subagenten, sonst Custom Agent) aus einem Chat. */
export function extractChatWorkflowDraft(input: {
  title: string;
  prompts: string[];
  agents: AgentNode[];
}): { tab: "teams"; draftTeam: { name: string; members: TeamMember[] } } | { tab: "agents"; draftAgent: Partial<StudioAgent> } {
  const subs = input.agents.filter((a) => a.parentId !== null);
  if (subs.length > 0) {
    const members: TeamMember[] = subs.slice(0, 8).map((s, idx) => ({
      id: `m${idx + 1}`,
      agent: s.typeName || "self",
      model: toSubModel(s.requestedModel ?? s.model),
      brief: cleanLine(s.prompt || s.role || `Handle ${s.typeName} tasks`, 260),
    }));
    return {
      tab: "teams",
      draftTeam: {
        name: cleanLine(input.title || "Custom team", 48),
        members,
      },
    };
  }

  const meaningful = input.prompts.map((p) => p.trim()).filter((p) => p && !p.startsWith("/"));
  const first = meaningful[0] ?? input.title ?? "Reusable specialist agent";
  const bodyLines = [
    `# ${input.title || "Custom Agent"}`,
    "",
    "Follow this workflow derived from a successful session:",
    "",
    ...meaningful.slice(0, 4).map((p, i) => `${i + 1}. ${cleanLine(p, 240)}`),
  ];
  return {
    tab: "agents",
    draftAgent: {
      name: slugName(input.title || first),
      description: cleanLine(first, 140),
      model: "inherit",
      tools: ["read_file", "edit_file", "run_command"],
      subagent: true,
      mainAgent: true,
      commandExecutionPolicy: "sandbox",
      body: bodyLines.join("\n"),
    },
  };
}
