// Karte für einen gestarteten Unteragenten (invoke_subagent) mit Live-Schritten aus agy's brain-Ordner.
import { useEffect, useRef, useState } from "react";
import type { AgentNode, SubagentModel, ToolCall } from "../../src/shared/protocol";
import { Icon } from "../shared/Icon";
import { t } from "../shared/i18n";
import { post } from "../shared/vscode";
import { HoverInfo, StepRow, currentActivity, elapsed, stateLabel, stateTone, subagentModelLabel, tokens, typeIcon, useNow } from "../shared/agentKit";
import { Bullet } from "./Blocks";

/** Findet den Knoten zum Werkzeugaufruf: zuerst über die toolCallId, sonst über Rolle und Typ. */
export function findAgentForCall(call: ToolCall, agents: AgentNode[]): AgentNode | undefined {
  const byId = agents.find((a) => a.toolCallId && a.toolCallId === call.toolCallId);
  if (byId) return byId;
  const raw = (call.rawInput ?? {}) as Record<string, unknown>;
  const role = typeof raw.Role === "string" ? raw.Role : undefined;
  const type = typeof raw.TypeName === "string" ? raw.TypeName : undefined;
  if (!role && !type) return undefined;
  return agents.find((a) => a.parentId !== null && !a.toolCallId && (!role || a.role === role) && (!type || a.typeName === type));
}

/** Platzhalter-Knoten aus dem Werkzeugaufruf, solange agy die Dateien noch nicht geschrieben hat. */
function nodeFromCall(call: ToolCall): AgentNode {
  const raw = (call.rawInput ?? {}) as Record<string, unknown>;
  return {
    id: call.toolCallId, parentId: "?", toolCallId: call.toolCallId,
    typeName: typeof raw.TypeName === "string" ? raw.TypeName : "self",
    role: typeof raw.Role === "string" ? raw.Role : t("Subagent"),
    state: call.status === "failed" ? "failed" : "unknown",
    prompt: typeof raw.Prompt === "string" ? raw.Prompt : undefined,
    tokens: { input: 0, output: 0, cache: 0 }, stepCount: 0, steps: [], messages: [],
  };
}

const VISIBLE_EVENTS = 3;

export function SubagentCard({ call, agents, onOpenAgentMap }: { call: ToolCall; agents: AgentNode[]; onOpenAgentMap?: () => void }) {
  const found = findAgentForCall(call, agents);
  const node = found ?? nodeFromCall(call);
  return <AgentCard node={node} agents={agents} live={!!found} depth={0} onOpenAgentMap={onOpenAgentMap} />;
}

function AgentCard({ node, agents, live, depth, onOpenAgentMap }: {
  node: AgentNode; agents: AgentNode[]; live: boolean; depth: number; onOpenAgentMap?: () => void;
}) {
  const [open, setOpen] = useState(node.state === "running");
  const touched = useRef(false); // vom Nutzer auf-/zugeklappt → nicht mehr automatisch ändern
  // Beim ersten Anzeigen ist der Knoten oft noch ein Platzhalter (Zustand "unknown") –
  // darum aufklappen, sobald er tatsächlich läuft.
  useEffect(() => {
    if (node.state === "running" && !touched.current) setOpen(true);
  }, [node.state]);
  const toggle = () => { touched.current = true; setOpen(!open); };
  const openMap = () => { if (onOpenAgentMap) onOpenAgentMap(); else post({ type: "openAgentMap" }); };
  const now = useNow(node.state === "running");
  const children = agents.filter((a) => a.parentId === node.id);
  const runningKids = children.filter((a) => a.state === "running").length;
  const team = node.typeName === "teamwork";
  const tone = stateTone(node.state);
  const time = elapsed(node, now);
  const tok = node.tokens.input + node.tokens.output;
  const activity = currentActivity(node);
  const steps = node.steps.slice(-VISIBLE_EVENTS);
  const hiddenCount = Math.max(0, node.stepCount - steps.length);
  const rootId = agents.find((a) => a.parentId === null)?.id;
  const onRestart = live ? (agentId: string, model: SubagentModel) => post({ type: "restartSubagent", agentId, model }) : undefined;

  return (
    <div className={`tl-row sub-row ${depth ? "nested" : ""}`}>
      {depth === 0 && <Bullet tone={tone} />}
      <div className="tl-body">
        <div className={`sub-card ${node.state} ${team ? "team" : ""}`}>
          <div className="sub-head-wrap">
            <div className="sub-head">
              <button type="button" className="lv-btn sub-toggle" aria-expanded={open} aria-label={node.role} onClick={toggle}>
                <Icon name={open ? "chev-down" : "chev-right"} size={12} />
              </button>
              <HoverInfo node={node} onOpenFile={(path) => post({ type: "openDefinition", path })} rootId={rootId} onRestart={onRestart}>
                <Icon name={typeIcon(node.typeName)} size={14} />
                <span className="sub-role">{node.role}</span>
                {team
                  ? <span className="lv-pill sub-type team" title={t("Antigravity's teamwork: a lead agent plans the work and hands it to team members")}><Icon name="agents" size={10} /> {t("Team")} · {t("experimental")}</span>
                  : <span className="lv-pill sub-type">{node.typeName}</span>}
              </HoverInfo>
              <button type="button" className="sub-meta-btn" aria-expanded={open} onClick={toggle}>
                <span className="sub-meta">
                  <span className={`lv-dot ${tone}`} />
                  <span>{stateLabel(node.state)}</span>
                  {time && <span>· {time}</span>}
                  {tok > 0 && <span title={`${t("Input")} ${node.tokens.input} · ${t("Output")} ${node.tokens.output} · ${t("Cache")} ${node.tokens.cache}`}>· {tokens(tok)} tok</span>}
                  {children.length > 0 && <span title={team ? t("Team members") : t("Subagents")}>· <Icon name="agents" size={11} /> {children.length}{team ? ` ${t("members")}` : ""}</span>}
                </span>
              </button>
            </div>
          </div>
          {node.replacedBy && (
            <div className="sub-replaced"><Icon name="refresh" size={11} /> {t("Restarted with")} {subagentModelLabel(node.replacedBy.model)}</div>
          )}
          {!open && activity && !node.replacedBy && <div className="sub-activity" title={activity}>{activity}</div>}
          {!open && children.length > 0 && (
            <button type="button" className="sub-kids" aria-expanded={open} onClick={toggle}>
              {children.map((c) => <ChildLine key={c.id} node={c} agents={agents} />)}
            </button>
          )}
          {open && (
            <div className="sub-body">
              <div className={`sub-events ${hiddenCount > 0 ? "has-more" : ""}`}>
                {!live && <p className="lv-muted sub-hint">{t("Waiting for agent details…")}</p>}
                {live && steps.length === 0 && <p className="lv-muted sub-hint">{t("No steps yet.")}</p>}
                {steps.map((s) => <StepRow key={s.index} step={s} onOpenFile={(path, line) => post({ type: "openLink", href: line ? `${path}#L${line}` : path })} />)}
              </div>
              <div className="sub-foot">
                <span className="sub-foot-meta lv-muted">
                  {hiddenCount > 0 && <span>+{hiddenCount} {t("earlier steps")}</span>}
                  {children.length > 0 && (
                    <span>
                      {hiddenCount > 0 ? " · " : ""}
                      <Icon name="agents" size={11} /> {runningKids > 0 ? `${runningKids}/${children.length} ${t("running")}` : children.length}
                    </span>
                  )}
                </span>
                {depth === 0 && (
                  <button type="button" className="lv-btn sub-map" onClick={openMap}>
                    <Icon name="agents" size={12} /> {t("Open agent map")}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Kompakte Zeile für einen Kind-Agenten in einer zugeklappten Karte (rekursiv eingerückt). */
function ChildLine({ node, agents, depth = 0 }: { node: AgentNode; agents: AgentNode[]; depth?: number }) {
  const kids = depth < 4 ? agents.filter((a) => a.parentId === node.id) : [];
  const activity = currentActivity(node);
  return (
    <>
      <div className="sub-kid" style={{ paddingLeft: 29 + depth * 14 }} title={activity}>
        <span className="sub-kid-branch">↳</span>
        <Icon name={typeIcon(node.typeName)} size={12} />
        <span className="sub-kid-role">{node.role}</span>
        <span className={`lv-dot ${stateTone(node.state)}`} />
        <span className="lv-muted">{stateLabel(node.state)}</span>
        {activity && <span className="sub-kid-act lv-muted">· {activity}</span>}
      </div>
      {kids.map((k) => <ChildLine key={k.id} node={k} agents={agents} depth={depth + 1} />)}
    </>
  );
}

/** Kleine Anzeige über dem Eingabefeld: zeigt nur aktuell laufende Unteragenten ehrlich an. */
export function AgentsIndicator({ agents, onOpenAgentMap }: { agents: AgentNode[]; onOpenAgentMap?: () => void }) {
  const subs = agents.filter((a) => a.parentId !== null);
  if (!subs.length) return null;
  const running = subs.filter((a) => a.state === "running").length;
  const openMap = () => { if (onOpenAgentMap) onOpenAgentMap(); else post({ type: "openAgentMap" }); };
  return (
    <button type="button" className="agents-indicator" onClick={openMap}>
      <span className={`lv-dot ${running ? "run" : ""}`} />
      <span>
        {running
          ? `${running} ${t(running === 1 ? "agent running" : "agents running")}`
          : `${t("0 running")} · ${subs.length} ${t("total")}`}
      </span>
      <span className="agents-indicator-link"><Icon name="agents" size={12} /> {t("Open agent map")}</span>
    </button>
  );
}
