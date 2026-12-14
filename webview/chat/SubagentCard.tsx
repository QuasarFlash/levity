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

export function SubagentCard({ call, agents }: { call: ToolCall; agents: AgentNode[] }) {
  const found = findAgentForCall(call, agents);
  const node = found ?? nodeFromCall(call);
  return <AgentCard node={node} agents={agents} live={!!found} depth={0} />;
}

function AgentCard({ node, agents, live, depth }: { node: AgentNode; agents: AgentNode[]; live: boolean; depth: number }) {
  const [open, setOpen] = useState(node.state === "running");
  const touched = useRef(false); // vom Nutzer auf-/zugeklappt → nicht mehr automatisch ändern
  // Beim ersten Anzeigen ist der Knoten oft noch ein Platzhalter (Zustand "unknown") –
  // darum aufklappen, sobald er tatsächlich läuft.
  useEffect(() => {
    if (node.state === "running" && !touched.current) setOpen(true);
  }, [node.state]);
  const toggle = () => { touched.current = true; setOpen(!open); };
  const now = useNow(node.state === "running");
  const children = agents.filter((a) => a.parentId === node.id);
  const team = node.typeName === "teamwork";
  const tone = stateTone(node.state);
  const time = elapsed(node, now);
  const tok = node.tokens.input + node.tokens.output;
  const activity = currentActivity(node);
  const steps = node.steps.slice(-12);
  const rootId = agents.find((a) => a.parentId === null)?.id;
  const onRestart = live ? (agentId: string, model: SubagentModel) => post({ type: "restartSubagent", agentId, model }) : undefined;

  return (
    <div className={`tl-row sub-row ${depth ? "nested" : ""}`}>
      {depth === 0 && <Bullet tone={tone} />}
      <div className="tl-body">
        <div className={`sub-card ${node.state} ${team ? "team" : ""}`}>
          <div className="sub-head-wrap">
            <button type="button" className="sub-head" aria-expanded={open} onClick={toggle}>
              <Icon name={open ? "chev-down" : "chev-right"} size={12} />
              <HoverInfo node={node} onOpenFile={(path) => post({ type: "openDefinition", path })} rootId={rootId} onRestart={onRestart}>
                <Icon name={typeIcon(node.typeName)} size={14} />
                <span className="sub-role">{node.role}</span>
                {team
                  ? <span className="lv-pill sub-type team" title={t("agy's teamwork: a lead agent plans the work and hands it to team members")}><Icon name="agents" size={10} /> {t("Team")} · {t("experimental")}</span>
                  : <span className="lv-pill sub-type">{node.typeName}</span>}
              </HoverInfo>
              <span className="sub-meta">
                <span className={`lv-dot ${tone}`} />
                <span>{stateLabel(node.state)}</span>
                {time && <span>· {time}</span>}
                {tok > 0 && <span title={`${t("Input")} ${node.tokens.input} · ${t("Output")} ${node.tokens.output} · ${t("Cache")} ${node.tokens.cache}`}>· {tokens(tok)} tok</span>}
                {children.length > 0 && <span title={team ? t("Team members") : t("Subagents")}>· <Icon name="agents" size={11} /> {children.length}{team ? ` ${t("members")}` : ""}</span>}
              </span>
            </button>
          </div>
          {node.replacedBy && (
            <div className="sub-replaced"><Icon name="refresh" size={11} /> {t("Restarted with")} {subagentModelLabel(node.replacedBy.model)}</div>
          )}
          {!open && activity && !node.replacedBy && <div className="sub-activity" title={activity}>{activity}</div>}
          {!open && children.length > 0 && (
            <div className="sub-kids" onClick={toggle}>
              {children.map((c) => <ChildLine key={c.id} node={c} agents={agents} />)}
            </div>
          )}
          {open && (
            <div className="sub-body">
              {!live && <p className="lv-muted sub-hint">{t("Waiting for agent details…")}</p>}
              {node.stepCount > steps.length && <div className="sub-more lv-muted">+{node.stepCount - steps.length} {t("earlier steps")}</div>}
              {steps.map((s) => <StepRow key={s.index} step={s} onOpenFile={(path, line) => post({ type: "openLink", href: line ? `${path}#L${line}` : path })} />)}
              {live && steps.length === 0 && <p className="lv-muted sub-hint">{t("No steps yet.")}</p>}
              {children.map((c) => <AgentCard key={c.id} node={c} agents={agents} live depth={depth + 1} />)}
              {depth === 0 && (
                <button className="lv-btn sub-map" onClick={() => post({ type: "openAgentMap" })}>
                  <Icon name="agents" size={12} /> {t("Open agent map")}
                </button>
              )}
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

/** Kleine Anzeige über dem Eingabefeld: „2 Agenten aktiv · Agenten-Karte öffnen“. */
export function AgentsIndicator({ agents }: { agents: AgentNode[] }) {
  const subs = agents.filter((a) => a.parentId !== null);
  if (!subs.length) return null;
  const running = subs.filter((a) => a.state === "running").length;
  return (
    <button className="agents-indicator" onClick={() => post({ type: "openAgentMap" })}>
      <span className={`lv-dot ${running ? "run" : "ok"}`} />
      <span>{running ? `${running} ${t(running === 1 ? "agent running" : "agents running")}` : `${subs.length} ${t(subs.length === 1 ? "subagent" : "subagents")}`}</span>
      <span className="agents-indicator-link"><Icon name="agents" size={12} /> {t("Open agent map")}</span>
    </button>
  );
}
