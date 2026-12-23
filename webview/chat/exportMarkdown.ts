// Chat-Verlauf als Markdown (für "Als Markdown exportieren"). Reine Funktion, testbar.
import { newInputTokens } from "../../src/shared/receipt";
import type { Item } from "./state";
import { toolSummary } from "./toolSummary";
import { parseRestartPrompt } from "../../src/shared/restart";
import { stripGoalMarkers } from "../../src/shared/goal";
import { fmtTokens } from "../shared/format";

export interface ExportLabels { you: string; agent: string; plan: string; changes: string; error: string; tokens: string; exportedAt: string; gemini?: string }

export function formatTokens(n: number | undefined): string {
  return fmtTokens(n);
}

export function chatMarkdown(title: string, items: Item[], L: ExportLabels, now = new Date()): string {
  const out: string[] = [`# ${title}`, "", `_${L.exportedAt} ${now.toLocaleString()}_`, ""];
  let lastRole: "user" | "agent" | null = null;
  const role = (r: "user" | "agent") => {
    if (lastRole !== r) out.push(`## ${r === "user" ? L.you : L.agent}`, "");
    lastRole = r;
  };
  for (const it of items) {
    switch (it.kind) {
      case "user": {
        const restart = parseRestartPrompt(it.text);
        if (restart) { out.push(`> Levity: restart "${restart.role}" → ${restart.model}`, ""); break; }
        role("user");
        out.push(it.text.trim(), "");
        if (it.attachments?.length) out.push(`_${it.attachments.join(" · ")}_`, "");
        break;
      }
      case "text": {
        role("agent");
        const { text, marker } = stripGoalMarkers(it.text);
        out.push(text.trim(), "");
        if (marker) out.push(marker === "done" ? "> ✓ Goal reached" : "> ✗ Goal cancelled", "");
        break;
      }
      case "tool": {
        role("agent");
        const s = toolSummary(it.call);
        const failed = it.call.status === "failed" ? " ✗" : "";
        out.push(`- **${s.label}** ${s.detail ? `\`${s.detail.replace(/`/g, "'").split("\n")[0]}\`` : ""}${failed}`, "");
        break;
      }
      case "plan":
        role("agent");
        out.push(`**${L.plan}**`, "", ...it.entries.map((e) => `- [${e.status === "completed" ? "x" : " "}] ${e.content}`), "");
        break;
      case "changes":
        out.push(`**${L.changes}**`, "", ...it.set.files.map((f) => `- ${f.rel} (+${f.added} −${f.removed})${it.undone.includes(f.path) ? " ↶" : ""}`), "");
        break;
      case "notice":
        out.push(it.tone === "error" ? `> **${L.error}:** ${it.text}` : `> ${it.text}`, "");
        break;
      case "usage":
        out.push(`<sub>${L.tokens}: ↑${formatTokens(newInputTokens(it.usage))} ↓${formatTokens(it.usage.outputTokens)}${it.usage.cachedReadTokens ? ` · cache ${formatTokens(it.usage.cachedReadTokens)}` : ""}</sub>`, "");
        break;
      case "handoffAnswer":
        // Gemini-Antworten kamen über die Zwischenablage – im Export klar als extern markiert.
        out.push(`### ${L.gemini ?? "Gemini (external)"}`, "", it.answer.markdown.trim(), "");
        lastRole = null;
        break;
      case "thought":
      case "permission":
        break;
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
