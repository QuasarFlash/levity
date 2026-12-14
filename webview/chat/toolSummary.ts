// Reine Hilfsfunktionen für die Darstellung von Werkzeugaufrufen (ohne DOM, testbar).
import type { ToolCall, ToolCallContent } from "../../src/shared/protocol";
import { baseName } from "../../src/shared/paths";
import { relPath, relText } from "../shared/paths";

export function fileName(p: string): string {
  return baseName(p);
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const KIND_LABEL: Record<string, string> = {
  execute: "Run", edit: "Edit", read: "Read", search: "Search", fetch: "Fetch",
  delete: "Delete", move: "Move", think: "Think",
};
const KIND_ICON: Record<string, string> = {
  execute: "terminal", edit: "edit", read: "eye", search: "search", fetch: "globe", delete: "x", move: "file", think: "brain",
};

function prettyName(name?: string): string | undefined {
  if (!name) return undefined;
  return name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function toolSummary(call: ToolCall): { label: string; detail: string; icon: string; full: string } {
  const kind = call.kind ?? "other";
  const input = (call.rawInput && typeof call.rawInput === "object" ? call.rawInput : {}) as Record<string, unknown>;
  let label = KIND_LABEL[kind] ?? prettyName(call.name) ?? "Tool";
  if (call.name === "write_file" && kind === "edit") label = "Write";
  let detail = call.title ?? "";
  let full = detail;
  const path = call.locations?.[0]?.path ?? (input.Path || input.path ? String(input.Path ?? input.path) : undefined);
  if (kind === "execute") full = detail = String(input.CommandLine ?? input.command ?? call.title ?? "");
  else if (path) { full = path; detail = shortPath(path); }
  return { label, detail, icon: KIND_ICON[kind] ?? "bolt", full };
}

/** Pfad relativ zum Arbeitsordner, außerhalb davon nur der Dateiname. */
export function shortPath(p: string): string {
  const r = relPath(p);
  return /^[A-Za-z]:\/|^\//.test(r) ? fileName(r) : r;
}

export function inputText(call: ToolCall): string | undefined {
  const input = call.rawInput;
  if (!input || typeof input !== "object") return input ? String(input) : undefined;
  const obj = input as Record<string, unknown>;
  if (call.kind === "execute") return String(obj.CommandLine ?? obj.command ?? "");
  const { Content: _c, content: _c2, toolSummary: _s, WaitMsBeforeAsync: _w, ...rest } = obj;
  const keys = Object.keys(rest);
  if (!keys.length) return undefined;
  if (keys.length === 1) return relText(String(rest[keys[0]]));
  return relText(JSON.stringify(rest, null, 2));
}

export function outputText(call: ToolCall): string | undefined {
  const texts = (call.content ?? [])
    .flatMap((c: ToolCallContent) => {
      if (c.type !== "content" || !c.content || typeof c.content !== "object") return [];
      const text = (c.content as { text?: unknown }).text;
      return typeof text === "string" && text.length > 0 ? [text] : [];
    });
  if (texts.length) return texts.join("\n");
  const raw = call.rawOutput;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && typeof (raw as { output?: unknown }).output === "string") {
    return (raw as { output: string }).output;
  }
  return undefined;
}

/**
 * agy stellt jeder Befehlsausgabe Füllzeilen voran („Command exited with code N.“,
 * „Command output:“, „No output from the command.“). Liefert Exit-Code und reine Ausgabe.
 */
export function commandResult(call: ToolCall): { exitCode?: number; text?: string } {
  const raw = outputText(call);
  const rawCode = call.rawOutput && typeof call.rawOutput === "object" ? (call.rawOutput as { exit_code?: unknown }).exit_code : undefined;
  let exitCode = typeof rawCode === "number" ? rawCode : undefined;
  if (raw === undefined) return { exitCode };
  let text = raw.replace(/\r\n/g, "\n").replace(/^\s*Duration:[^\n]*\n/, "");
  const m = /^\s*Command exited with code (-?\d+)\.?[ \t]*\n?/.exec(text);
  if (m) {
    exitCode ??= Number(m[1]);
    text = text.slice(m[0].length);
  }
  text = text.replace(/^\s*Command output:[ \t]*\n?/, "").replace(/^\s*No output from the command\.?\s*$/, "");
  text = text.replace(/^\n+/, "").replace(/\s+$/, "");
  return { exitCode, text: text || undefined };
}

export function diffs(call: ToolCall): { path: string; oldText?: string | null; newText: string }[] {
  return (call.content ?? []).filter(
    (c): c is { type: "diff"; path: string; oldText?: string | null; newText: string } => c.type === "diff",
  );
}
