// Gemeinsame Bausteine für Unteragenten-Karten im Chat und die Agenten-Karte.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { relText } from "./paths";
import type { AgentNode, AgentStep, SubagentModel } from "../../src/shared/protocol";
import { SUBAGENT_MODELS, canRestart } from "../../src/shared/restart";
import { extractStepFileTarget } from "../../src/shared/prSummary";
import { Markdown } from "../chat/Markdown";
import { Icon } from "./Icon";
import { t } from "./i18n";
import { fmtTokens } from "./format";

/** Anzeigename eines Model-Werts von invoke_subagent. */
export function subagentModelLabel(model: string): string {
  return ({ inherit: t("Main agent's model"), flash_lite: "Flash-Lite", flash: "Flash", pro: "Pro" } as Record<string, string>)[model] ?? model;
}

/** Was die Hover-Popover zum Neustarten brauchen. */
export interface RestartProps { rootId?: string; onRestart?: (agentId: string, model: SubagentModel) => void }

export const TYPE_ICONS: Record<string, string> = {
  main: "feather", self: "bot", research: "search", browser: "globe", deepagent: "brain", "review-agent": "eye",
  Explore: "search", Plan: "brain", "web-fetch": "globe",
};
export const typeIcon = (typeName: string) => TYPE_ICONS[typeName] ?? "bot";

export function stateTone(state: AgentNode["state"]): "run" | "ok" | "err" | "muted" {
  return state === "running" ? "run" : state === "done" ? "ok" : state === "failed" ? "err" : "muted";
}

export function stateLabel(state: AgentNode["state"]): string {
  return t({ running: "running", idle: "waiting", done: "done", failed: "failed", killed: "stopped", unknown: "unknown" }[state]);
}

export function tokens(n: number): string {
  return fmtTokens(n);
}

export function elapsed(node: AgentNode, now: number): string | undefined {
  if (!node.startedAt) return undefined;
  const start = Date.parse(node.startedAt);
  const end = node.state === "running" ? now : Date.parse(node.lastActivityAt ?? node.startedAt);
  const s = Math.max(0, Math.round((end - start) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** Sekundentakt, solange `active` – für laufende Zeiten. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, [active]);
  return now;
}

const TOOL_ICONS: [RegExp, string][] = [
  [/invoke_subagent|^(Agent|Task)$/, "agents"], [/search|grep|find/i, "search"], [/read|view|list/i, "eye"],
  [/write|edit|replace|create/i, "edit"], [/command|shell|run|exec/i, "terminal"], [/browser|url|fetch|web/i, "globe"],
  [/message|send|notify/i, "message"],
];
const toolIcon = (name: string) => TOOL_ICONS.find(([re]) => re.test(name))?.[1] ?? "bolt";

function argSummary(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  const pref = ["CommandLine", "Query", "SearchPath", "AbsolutePath", "TargetFile", "Url", "Path", "Role", "Prompt", "Message", "file_path", "command", "pattern", "query", "url", "description", "prompt", "message"];
  for (const k of pref) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const first = Object.values(args).find((v) => typeof v === "string" && v.trim());
  return typeof first === "string" ? first.trim() : "";
}

export function StepRow({ step, onOpenFile }: { step: AgentStep; onOpenFile?: (path: string, line?: number) => void }) {
  if (step.kind === "tool") {
    const sum = argSummary(step.args);
    const target = onOpenFile ? extractStepFileTarget(step) : undefined;
    return (
      <div className={`ag-step ${target ? "clickable" : ""}`}>
        <Icon name={toolIcon(step.tool ?? "")} size={12} />
        <span className="ag-step-tool">{step.tool}</span>
        {sum && (target ? (
          <button type="button" className="ag-step-arg ag-step-link lv-mono"
            title={`${target.path}${target.line ? `:${target.line}` : ""}\n${t("Click to open in editor")}`}
            onClick={() => onOpenFile!(target.path, target.line)}>
            {relText(sum.split("\n")[0])}{target.line ? `:${target.line}` : ""}
          </button>
        ) : (
          <span className="ag-step-arg lv-mono" title={sum}>{relText(sum.split("\n")[0])}</span>
        ))}
      </div>
    );
  }
  const icon = step.kind === "message" ? "message" : step.kind === "result" ? "check" : step.kind === "system" ? "gear" : "list";
  return (
    <div className={`ag-step ${step.kind}`}>
      <Icon name={icon} size={12} />
      <span className="ag-step-text" title={step.text}>{relText((step.text ?? "").split("\n").find((l) => l.trim()) ?? "")}</span>
    </div>
  );
}

/** Was tut der Agent gerade? (letzter Schritt in einer Zeile) */
export function currentActivity(node: AgentNode): string {
  const s = node.steps[node.steps.length - 1];
  if (!s) return node.prompt?.split("\n")[0] ?? "";
  if (s.kind === "tool") return `${s.tool}${argSummary(s.args) ? ` · ${relText(argSummary(s.args).split("\n")[0])}` : ""}`;
  return relText((s.text ?? "").split("\n").find((l) => l.trim()) ?? "");
}

/** Inhalt des Hover-Popovers: Definition (Markdown) und Auftrag. */
export function AgentInfo({ node, onOpenFile, rootId, onRestart }: { node: AgentNode; onOpenFile?: (path: string) => void } & RestartProps) {
  const def = node.definition;
  const isSub = node.parentId !== null;
  return (
    <div className="ag-info">
      <div className="ag-info-head">
        <Icon name={typeIcon(node.typeName)} size={14} />
        <strong>{node.role || node.typeName}</strong>
        <span className="lv-pill">{node.typeName}</span>
        {def?.source === "custom" && def.path && onOpenFile && (
          <button className="lv-btn ag-info-open" onClick={() => onOpenFile(def.path!)} title={def.path}>
            <Icon name="file" size={12} /> {t("Open file")}
          </button>
        )}
      </div>
      <div className="ag-info-model">
        <span className="ag-info-label">{t("Model")}</span>
        {node.model
          ? <span className="lv-pill lv-mono" title={node.model}>{node.model}</span>
          : <span className="lv-muted">{t("Not known yet")}</span>}
        {isSub && node.requestedModel && (
          <span className="lv-muted ag-info-req">{t("requested")}: {subagentModelLabel(node.requestedModel)}</span>
        )}
      </div>
      {isSub && onRestart && <RestartSection node={node} rootId={rootId} onRestart={onRestart} />}
      {def && (
        <div className="ag-info-sec">
          <div className="ag-info-label">{def.source === "custom" ? t("Agent definition") : t("Built-in agent")}</div>
          <div className="ag-info-md"><Markdown text={def.markdown} /></div>
        </div>
      )}
      {node.prompt && (
        <div className="ag-info-sec">
          <div className="ag-info-label">{t("Brief")}</div>
          <div className="ag-info-md"><Markdown text={node.prompt} /></div>
        </div>
      )}
      {!def && !node.prompt && <p className="lv-muted">{t("No definition available.")}</p>}
    </div>
  );
}

/** Neustart mit anderem Modell (nur die von invoke_subagent erlaubten Werte). */
function RestartSection({ node, rootId, onRestart }: { node: AgentNode; rootId?: string; onRestart: NonNullable<RestartProps["onRestart"]> }) {
  if (node.replacedBy) {
    return <div className="ag-info-restart lv-muted"><Icon name="refresh" size={12} /> {t("Restarted with")} {subagentModelLabel(node.replacedBy.model)}</div>;
  }
  if (node.noRestart || node.state === "killed") return null;
  if (!canRestart(node, rootId)) {
    return <div className="ag-info-restart lv-muted">{t("Only subagents started directly by the main agent can be restarted.")}</div>;
  }
  return (
    <div className="ag-info-sec">
      <div className="ag-info-label">{t("Restart with model")}</div>
      <div className="ag-info-models">
        {SUBAGENT_MODELS.map((m) => (
          <button key={m} className="lv-btn ag-model-btn" onClick={() => onRestart(node.id, m)}
            title={t("Stops this subagent and starts it again with the same brief")}>
            {subagentModelLabel(m)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Hover-Bereich mit verzögert erscheinendem Popover, das beim Überfahren offen bleibt. */
export function HoverInfo({ node, children, onOpenFile, className, rootId, onRestart }: {
  node: AgentNode; children: React.ReactNode; onOpenFile?: (path: string) => void; className?: string;
} & RestartProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean }>({ left: 0, top: 0, up: false });
  const ref = useRef<HTMLSpanElement>(null);
  const iconRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const place = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    // Nach oben öffnen, wenn darunter kein Platz für das Popover ist
    const below = window.innerHeight - r.bottom;
    const up = below < 360 && r.top > below;
    setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 440)), top: up ? r.top - 6 : r.bottom + 6, up });
  };
  const show = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { place(); setOpen(true); }, 280);
  };
  const keep = () => window.clearTimeout(timer.current);
  const hide = () => { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setOpen(false), 200); };
  // Tastatur: Enter/Leertaste öffnet sofort und setzt den Fokus ins Popover, Escape schließt wieder
  const openByKey = () => {
    window.clearTimeout(timer.current);
    place();
    setOpen(true);
    requestAnimationFrame(() => popRef.current?.focus());
  };
  const closeByKey = () => { window.clearTimeout(timer.current); setOpen(false); iconRef.current?.focus(); };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <span ref={ref} className={`ag-hover ${className ?? ""}`} onMouseEnter={show} onMouseLeave={hide}>
      {children}
      <span ref={iconRef} className="ag-hover-i" role="button" tabIndex={0} aria-label={t("Agent details")} aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); if (open) setOpen(false); else openByKey(); }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); openByKey(); }
          if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); }
        }}>
        <Icon name="info" size={12} />
      </span>
      {open && createPortal(
        // An <body> hängen: in der Agentenkarte liegt der Knoten in einer verschobenen/gezoomten Fläche
        // (transform + overflow: hidden) – ein fixed-Popover würde dort abgeschnitten.
        <div ref={popRef} className={`ag-pop ${pos.up ? "up" : ""}`} style={{ left: pos.left, top: pos.top }}
          role="dialog" aria-label={t("Agent details")} tabIndex={-1}
          onMouseEnter={keep} onMouseLeave={hide} onClick={(e) => e.stopPropagation()}
          onFocus={keep}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) hide(); }}
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); closeByKey(); } }}
          onPointerDown={(e) => e.stopPropagation()}>
          <AgentInfo node={node} onOpenFile={onOpenFile} rootId={rootId} onRestart={onRestart} />
        </div>,
        document.body,
      )}
    </span>
  );
}

/** Erklärung, warum die Agenten-Ansichten mit dieser agy-Version ausgeblendet sind. */
export function unavailableText(s: { agyVersion?: string; testedWith: string; reason?: string }): string {
  return `${t("Levity reads Antigravity CLI's internal agent data, which is not officially documented. With Antigravity CLI {0} its format is not recognized, so this view is hidden. Tested with Antigravity CLI {1}.")
    .replace("{0}", s.agyVersion ?? "?").replace("{1}", s.testedWith)}${s.reason ? ` (${s.reason})` : ""}`;
}
