// Agenten-Karte: Timeline-Wellen + kompakter Baum aus Haupt- und Unteragenten mit Live-Status, Token/Cache-KPIs, Filtern und Protokoll.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { setWorkspaceRoot } from "../shared/paths";
import type { AgentSupport } from "../../src/shared/protocol";
import { unavailableText } from "../shared/agentKit";
import type { AgentMapToHost, AgentMessage, AgentNode, HostToAgentMap, SubagentModel } from "../../src/shared/protocol";
import { unpackAgentPayload } from "../../src/shared/agentPayload";
import { analyzeAgentMap, filterAgentIds, type AgentMapFilter, type AgentMapViewMode } from "../../src/shared/agentTimeline";
import { onHostMessage, post } from "../shared/vscode";
import { setLocale, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import { AgentInfo, HoverInfo, StepRow, currentActivity, elapsed, stateLabel, stateTone, tokens, typeIcon, useNow } from "../shared/agentKit";
import { DEFAULT_LAYOUT as L, edgePath, layoutTree } from "./layout";
import { agentHue } from "../shared/TeamRun";

/** Aktivität als Fließtext: Markdown-Zeichen stören auf der kleinen Karte. */
const plain = (s: string) => s.replace(/\*\*|__|`/g, "").replace(/^#+\s*/gm, "");
const fmtClock = (ms: number | null) => {
  if (ms === null) return "";
  const d = new Date(ms);
  return isNaN(+d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
};
const cacheTone = (rate: number | null) => (rate === null ? "muted" : rate >= 0.6 ? "ok" : rate >= 0.25 ? "warn" : "err");

const send = (m: AgentMapToHost) => post(m);
const PAD = 40;
const PULSE_MS = 1600;

interface View { x: number; y: number; k: number }
interface Pulse { key: string; path: string; reverse: boolean; until: number }

export function App() {
  const [nodes, setNodes] = useState<AgentNode[]>([]);
  const [title, setTitle] = useState("");
  const [support, setSupport] = useState<AgentSupport | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>({ x: PAD, y: PAD, k: 1 });
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const [manualMode, setManualMode] = useState<AgentMapViewMode | null>(null);
  const [filter, setFilter] = useState<AgentMapFilter>("all");
  const [query, setQuery] = useState("");
  const seenMsgs = useRef<Set<string> | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const autoFit = useRef(true);

  useEffect(() => {
    const off = onHostMessage<HostToAgentMap>((m) => {
      if (m.type === "init") { setLocale(m.locale); setTitle(m.title); setWorkspaceRoot(m.workspace); }
      if (m.type === "agents") { setNodes(unpackAgentPayload(m.nodes, m.definitions)); setTitle(m.title); }
      if (m.type === "agentSupport") setSupport(m.support);
    });
    send({ type: "ready" });
    return off;
  }, []);

  const anyRunning = nodes.some((n) => n.state === "running");
  const now = useNow(anyRunning);
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const summary = useMemo(() => analyzeAgentMap(nodes, now), [nodes, now]);
  const viewMode: AgentMapViewMode = manualMode ?? summary.defaultView;

  const matchedSubIds = useMemo(
    () => filterAgentIds(nodes, summary, filter, query),
    [nodes, summary, filter, query],
  );

  // Für die Baumansicht: Wurzel + passende Unteragenten + deren Vorfahren behalten
  const treeNodes = useMemo(() => {
    if (filter === "all" && !query.trim()) return nodes;
    const keep = new Set<string>();
    for (const n of nodes) if (n.parentId === null) keep.add(n.id);
    for (const id of matchedSubIds) {
      let cur: string | null | undefined = id;
      while (cur && !keep.has(cur)) {
        keep.add(cur);
        cur = byId.get(cur)?.parentId;
      }
    }
    return nodes.filter((n) => keep.has(n.id));
  }, [nodes, filter, query, matchedSubIds, byId]);

  const lay = useMemo(() => layoutTree(treeNodes), [treeNodes]);
  const hasKids = useMemo(() => new Set(lay.edges.map((e) => e.from)), [lay]);
  const rootNode = useMemo(() => nodes.find((n) => n.parentId === null), [nodes]);
  const rootId = rootNode?.id;
  const onRestart = (agentId: string, model: SubagentModel) => send({ type: "restartSubagent", agentId, model });

  // Neue Nachrichten → Punkt läuft entlang der Kante (Elternteil ↔ Kind)
  useEffect(() => {
    const all = nodes.flatMap((n) => n.messages.map((m) => ({ m, to: n.id })));
    if (!seenMsgs.current) { seenMsgs.current = new Set(all.map((x) => x.m.id)); return; } // Verlauf nicht animieren
    const fresh: Pulse[] = [];
    for (const { m, to } of all) {
      if (seenMsgs.current.has(m.id)) continue;
      seenMsgs.current.add(m.id);
      const a = lay.pos.get(m.from), b = lay.pos.get(to);
      if (!a || !b) continue;
      const down = byId.get(to)?.parentId === m.from;
      const up = byId.get(m.from)?.parentId === to;
      if (!down && !up) continue;
      fresh.push({ key: m.id, path: down ? edgePath(a, b) : edgePath(b, a), reverse: up, until: Date.now() + PULSE_MS });
    }
    if (fresh.length) setPulses((p) => [...p.filter((x) => x.until > Date.now()), ...fresh]);
  }, [nodes, lay, byId]);

  useEffect(() => {
    if (!pulses.length) return;
    const h = setTimeout(() => setPulses((p) => p.filter((x) => x.until > Date.now())), PULSE_MS + 50);
    return () => clearTimeout(h);
  }, [pulses]);

  function fit() {
    const el = stage.current;
    if (!el || !lay.width) return;
    const r = el.getBoundingClientRect();
    const k = Math.min(1.2, Math.max(0.25, Math.min((r.width - PAD * 2) / lay.width, (r.height - PAD * 2) / lay.height)));
    setView({ k, x: (r.width - lay.width * k) / 2, y: Math.max(PAD, (r.height - lay.height * k) / 2) });
  }

  // Solange der Nutzer nicht selbst verschoben/gezoomt hat, immer einpassen
  useLayoutEffect(() => { if (viewMode === "tree" && autoFit.current) fit(); }, [viewMode, lay.width, lay.height]);
  useEffect(() => {
    const onResize = () => { if (viewMode === "tree" && autoFit.current) fit(); };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  });

  function onWheel(e: React.WheelEvent) {
    autoFit.current = false;
    const r = stage.current!.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    setView((v) => {
      const k = Math.min(2.5, Math.max(0.2, v.k * Math.exp(-e.deltaY * 0.0015)));
      return { k, x: mx - ((mx - v.x) * k) / v.k, y: my - ((my - v.y) * k) / v.k };
    });
  }
  function onPointerDown(e: React.PointerEvent) {
    if ((e.target as HTMLElement).closest(".map-node, .ag-pop, .map-drawer, .map-toolbar, .map-kpi-bar, .map-messages")) return;
    drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d) return;
    autoFit.current = false;
    setView((v) => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y }));
  }

  const subs = nodes.filter((n) => n.parentId !== null);
  const runningSubs = subs.filter((n) => n.state === "running").length;
  const messages = useMemo(() => nodes.flatMap((n) => n.messages.map((m) => ({ ...m, toNode: n.id })))
    .sort((a, b) => a.at.localeCompare(b.at)).slice(-30), [nodes]);
  const sel = selected ? byId.get(selected) : undefined;
  const name = (id: string) => { const n = byId.get(id); return n ? (n.parentId === null ? t("Main agent") : n.role) : id.slice(0, 8); };

  // Gefilterte Wellen (neueste Welle zuerst, damit aktuelle Aktivität sofort sichtbar ist)
  const visibleWaves = useMemo(() => summary.waves
    .map((w) => ({ ...w, nodes: w.nodes.filter((n) => matchedSubIds.has(n.id)) }))
    .filter((w) => w.nodes.length > 0)
    .reverse(), [summary.waves, matchedSubIds]);

  const maxSubTokens = useMemo(
    () => Math.max(1, ...subs.map((n) => summary.metricsById.get(n.id)?.totalTokens ?? 0)),
    [subs, summary.metricsById],
  );

  if (support?.status === "unavailable") {
    return (
      <div className="map map-unavailable">
        <Icon name="warn" size={22} />
        <h2>{t("Not available with this agy version")}</h2>
        <p className="lv-muted">{unavailableText(support)}</p>
      </div>
    );
  }

  const switchMode = (mode: AgentMapViewMode) => {
    setManualMode(mode);
    if (mode === "tree") autoFit.current = true;
  };

  return (
    <div className="map">
      <div className="map-toolbar">
        <Icon name="agents" size={15} />
        <strong className="map-title">{title || t("Agents")}</strong>
        <span className="lv-muted map-counts">
          {subs.length} {t(subs.length === 1 ? "subagent" : "subagents")}
          {anyRunning && <> · <span className="lv-dot run inline" /> {summary.runningCount} {t("running")}</>}
        </span>

        {subs.length > 0 && (
          <div className="map-seg" role="tablist" aria-label={t("Agents")}>
            <button type="button" role="tab" aria-selected={viewMode === "timeline"}
              className={`map-seg-btn ${viewMode === "timeline" ? "on" : ""}`}
              onClick={() => switchMode("timeline")}>
              <Icon name="list" size={12} /> {t("Timeline")}
            </button>
            <button type="button" role="tab" aria-selected={viewMode === "tree"}
              className={`map-seg-btn ${viewMode === "tree" ? "on" : ""}`}
              onClick={() => switchMode("tree")}>
              <Icon name="agents" size={12} /> {t("Tree")}
            </button>
          </div>
        )}

        <button type="button" className="lv-btn map-dock" onClick={() => send({ type: "dockBeside" })} title={t("Dock beside chat")}>
          <Icon name="dock" size={13} /> {t("Dock beside")}
        </button>
        {viewMode === "tree" && (
          <button type="button" className="lv-btn map-fit" onClick={() => { autoFit.current = true; fit(); }} title={t("Fit to view")}>
            <Icon name="fit" size={13} /> {t("Fit")}
          </button>
        )}
      </div>

      {subs.length > 0 && (
        <div className="map-kpi-bar">
          <div className="map-kpis">
            {summary.totalTokens > 0 && (
              <span className="map-kpi lv-mono">
                <Icon name="bolt" size={11} /> {tokens(summary.totalTokens)} tok
              </span>
            )}
            {summary.avgCacheRate !== null && (
              <span className={`map-kpi lv-mono tone-${cacheTone(summary.avgCacheRate)}`}>
                {t("Cache")} {Math.round(summary.avgCacheRate * 100)}%
              </span>
            )}
            {summary.topBurner && (
              <button type="button" className="map-kpi map-kpi-btn"
                onClick={() => setSelected(summary.topBurner!.id)}
                title={`${summary.topBurner.role} · ${tokens(summary.topBurner.tokens)} tok (${Math.round(summary.topBurner.share * 100)}%)`}>
                <Icon name="chart" size={11} />
                <span className="map-kpi-label">{t("Top")}:</span>
                <span className="map-kpi-name">{summary.topBurner.role}</span>
                <span className="lv-mono">{tokens(summary.topBurner.tokens)}</span>
              </button>
            )}
          </div>

          <div className="map-filters">
            <button type="button" className={`map-fbtn ${filter === "all" ? "on" : ""}`} onClick={() => setFilter("all")}>
              {t("All")} ({subs.length})
            </button>
            <button type="button" className={`map-fbtn ${filter === "active" ? "on" : ""} ${runningSubs > 0 ? "live" : ""}`}
              onClick={() => setFilter("active")}>
              {t("Active")}{runningSubs > 0 ? ` (${runningSubs})` : ""}
            </button>
            {summary.waves.length > 1 && (
              <button type="button" className={`map-fbtn ${filter === "latest" ? "on" : ""}`} onClick={() => setFilter("latest")}>
                {t("Latest wave")}
              </button>
            )}
            {summary.subagentTokens > 0 && (
              <button type="button" className={`map-fbtn ${filter === "expensive" ? "on" : ""}`} onClick={() => setFilter("expensive")}>
                {t("Most expensive")}
              </button>
            )}
            <label className="map-search">
              <Icon name="search" size={11} />
              <input type="text" value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder={t("Search role or model…")} aria-label={t("Search role or model…")} />
              {query && (
                <button type="button" className="map-search-x" onClick={() => setQuery("")} aria-label={t("Close")}>
                  <Icon name="x" size={10} />
                </button>
              )}
            </label>
          </div>
        </div>
      )}

      {viewMode === "timeline" && subs.length > 0 ? (
        <div className="map-timeline">
          {rootNode && (() => {
            const rm = summary.metricsById.get(rootNode.id);
            const rTone = stateTone(rootNode.state);
            return (
              <div className={`map-root-card ${selected === rootNode.id ? "sel" : ""} ${rootNode.state}`}
                onClick={() => setSelected(selected === rootNode.id ? null : rootNode.id)}>
                <span className="map-avatar root"><Icon name="bot" size={12} /></span>
                <div className="map-root-info">
                  <div className="map-root-top">
                    <strong>{rootNode.role || t("Main agent")}</strong>
                    <span className={`map-state ${rTone}`}>{rTone === "run" && <span className="lv-dot run" />}{stateLabel(rootNode.state)}</span>
                    {rootNode.model && <span className="map-chip">{rootNode.model.replace(/^gemini-/i, "")}</span>}
                  </div>
                  <div className="map-root-act">{plain(currentActivity(rootNode)) || t("Main agent")}</div>
                </div>
                <div className="map-root-meta lv-mono">
                  {rm && rm.totalTokens > 0 && <span>{tokens(rm.totalTokens)} tok</span>}
                  {rm && rm.cacheRate !== null && (
                    <span className={`map-cache-pill tone-${cacheTone(rm.cacheRate)}`}>{Math.round(rm.cacheRate * 100)}% {t("cache")}</span>
                  )}
                </div>
              </div>
            );
          })()}

          {visibleWaves.length === 0 ? (
            <div className="map-filter-empty">
              <p className="lv-muted">{t("No agents match this filter.")}</p>
              <button type="button" className="lv-btn" onClick={() => { setFilter("all"); setQuery(""); }}>
                {t("Show all")}
              </button>
            </div>
          ) : (
            <div className="map-waves">
              {visibleWaves.map((wave) => (
                <section key={wave.index} className={`map-wave ${wave.runningCount > 0 ? "live" : ""}`}>
                  <header className="map-wave-head">
                    <span className="map-wave-title">{t("Wave {0}", wave.index)}</span>
                    {wave.startMs !== null && <span className="map-wave-time lv-mono">{fmtClock(wave.startMs)}</span>}
                    {wave.nodes.length > 1 && <span className="map-wave-badge">{t("{0} parallel", wave.nodes.length)}</span>}
                    {wave.runningCount > 0 && <span className="map-wave-live"><span className="lv-dot run inline" /> {wave.runningCount} {t("running")}</span>}
                    {wave.totalTokens > 0 && <span className="map-wave-tok lv-mono">{tokens(wave.totalTokens)} tok</span>}
                  </header>
                  <div className="map-wave-rows">
                    {wave.nodes.map((n) => {
                      const m = summary.metricsById.get(n.id);
                      const tone = stateTone(n.state);
                      const time = elapsed(n, now);
                      const tok = m?.totalTokens ?? 0;
                      const heatPct = Math.round((tok / maxSubTokens) * 100);
                      const barLeft = summary.minStartMs !== null && m && m.startMs !== null && summary.spanMs > 0
                        ? Math.max(0, Math.min(96, ((m.startMs - summary.minStartMs) / summary.spanMs) * 100))
                        : 0;
                      const barWidth = summary.minStartMs !== null && m && m.startMs !== null && m.endMs !== null && summary.spanMs > 0
                        ? Math.max(3, Math.min(100 - barLeft, ((m.endMs - m.startMs) / summary.spanMs) * 100))
                        : 6;
                      return (
                        <div key={n.id}
                          className={`map-trow ${n.state} ${selected === n.id ? "sel" : ""} ${anyRunning && n.state !== "running" ? "dim" : ""}`}
                          style={{ ["--tr-hue" as string]: String(agentHue(n.typeName)) }}
                          onClick={() => setSelected(selected === n.id ? null : n.id)}>
                          <div className="map-trow-main">
                            <div className="map-trow-top">
                              <HoverInfo node={n} onOpenFile={(path) => send({ type: "openDefinition", path })} rootId={rootId} onRestart={onRestart}>
                                <span className="map-avatar"><Icon name={typeIcon(n.typeName)} size={11} /></span>
                                <span className="map-node-role">{n.role}</span>
                              </HoverInfo>
                              <span className={`map-state ${tone}`}>{tone === "run" && <span className="lv-dot run" />}{stateLabel(n.state)}</span>
                              {n.model && <span className="map-chip" title={n.model}>{n.model.replace(/^gemini-/i, "")}</span>}
                            </div>
                            <div className="map-trow-act" title={currentActivity(n)}>
                              {plain(currentActivity(n)) || <span className="lv-muted">{n.typeName}</span>}
                            </div>
                          </div>

                          <div className="map-trow-gantt" title={time ? `${fmtClock(m?.startMs ?? null)} · ${time}` : undefined}>
                            <div className="map-gantt-track">
                              <div className={`map-gantt-bar ${tone}`} style={{ left: `${barLeft}%`, width: `${barWidth}%` }} />
                            </div>
                            <span className="map-trow-dur lv-mono">{time || "–"} · {n.stepCount} {t("steps")}</span>
                          </div>

                          <div className="map-trow-metrics">
                            <div className="map-trow-toks lv-mono">
                              <span>{tok > 0 ? `${tokens(tok)} tok` : "–"}</span>
                              {m && m.cacheRate !== null && (
                                <span className={`map-cache-pill tone-${cacheTone(m.cacheRate)}`}>
                                  {Math.round(m.cacheRate * 100)}%
                                </span>
                              )}
                            </div>
                            <div className="map-heat-track" aria-hidden="true">
                              <div className={`map-heat-fill ${heatPct >= 75 ? "hot" : ""}`} style={{ width: `${tok > 0 ? Math.max(4, heatPct) : 0}%` }} />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="map-stage" ref={stage} onWheel={onWheel} onPointerDown={onPointerDown} onPointerMove={onPointerMove}
          onPointerUp={() => (drag.current = null)} onPointerCancel={() => (drag.current = null)}>
          {nodes.length === 0 && (
            <div className="map-empty">
              <Icon name="agents" size={30} />
              <p>{t("No agents yet. When agy starts subagents, they appear here live.")}</p>
            </div>
          )}
          <div className="map-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
            <svg className="map-edges" width={lay.width + 2} height={lay.height + 2} style={{ overflow: "visible" }}>
              {lay.edges.map((e) => {
                const a = lay.pos.get(e.from)!, b = lay.pos.get(e.to)!;
                const live = byId.get(e.to)?.state === "running";
                const activeSel = selected === e.to || selected === e.from;
                return <path key={`${e.from}-${e.to}`} d={edgePath(a, b)} className={`map-edge ${live ? "live" : ""} ${activeSel ? "sel" : ""}`} />;
              })}
              {pulses.map((p) => (
                <circle key={p.key} r={5} className="map-pulse">
                  <animateMotion dur={`${PULSE_MS}ms`} path={p.path} keyPoints={p.reverse ? "1;0" : "0;1"} keyTimes="0;1" calcMode="linear" fill="freeze" />
                </circle>
              ))}
            </svg>
            {treeNodes.map((n) => {
              const p = lay.pos.get(n.id);
              if (!p) return null;
              const m = summary.metricsById.get(n.id);
              const tone = stateTone(n.state);
              const tok = m?.totalTokens ?? 0;
              const time = elapsed(n, now);
              return (
                <div key={n.id}
                  className={`map-node ${n.state} ${n.parentId === null ? "root" : ""} ${selected === n.id ? "sel" : ""} ${anyRunning && n.parentId !== null && n.state !== "running" ? "dim" : ""}`}
                  style={{ left: p.x, top: p.y, width: L.nodeW, height: L.nodeH, ["--tr-hue" as string]: String(agentHue(n.typeName)) }}
                  onClick={() => setSelected(selected === n.id ? null : n.id)}>
                  {n.parentId !== null && <span className="map-port in" aria-hidden="true" />}
                  <div className="map-node-head">
                    <HoverInfo node={n} onOpenFile={(path) => send({ type: "openDefinition", path })} rootId={rootId} onRestart={onRestart}>
                      <span className="map-avatar"><Icon name={n.parentId === null ? "bot" : typeIcon(n.typeName)} size={12} /></span>
                      <span className="map-node-role">{n.parentId === null ? (n.role || t("Main agent")) : n.role}</span>
                    </HoverInfo>
                  </div>
                  <div className="map-node-act" title={currentActivity(n)}>{plain(currentActivity(n)) || <span className="lv-muted">{n.typeName}</span>}</div>
                  <div className="map-node-foot" title={`${n.stepCount} ${t("steps")}`}>
                    <span className={`map-state ${tone}`}>{tone === "run" && <span className="lv-dot run" />}{stateLabel(n.state)}</span>
                    {n.model && <span className="map-chip" title={n.model}>{n.model.replace(/^gemini-/i, "")}</span>}
                    <span className="map-foot-meta">
                      {time && <span>{time}</span>}
                      {tok > 0 && <span>{tokens(tok)}</span>}
                    </span>
                  </div>
                  {hasKids.has(n.id) && <span className="map-port out" aria-hidden="true" />}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {messages.length > 0 && (
        <div className="map-messages">
          <div className="map-sec-title"><Icon name="message" size={12} /> {t("Messages")}</div>
          <div className="map-msg-list">
            {messages.toReversed().map((m) => <MessageRow key={m.id} m={m} name={name} toNode={m.toNode} />)}
          </div>
        </div>
      )}

      {sel && (
        <aside className="map-drawer">
          <div className="map-drawer-head">
            <Icon name={typeIcon(sel.typeName)} size={15} />
            <strong>{sel.parentId === null ? t("Main agent") : sel.role}</strong>
            <span className={`lv-dot ${stateTone(sel.state)}`} />
            <button className="lv-btn map-close" onClick={() => setSelected(null)} title={t("Close")}><Icon name="x" size={13} /></button>
          </div>
          <div className="map-drawer-body">
            <AgentInfo node={sel} onOpenFile={(path) => send({ type: "openDefinition", path })} rootId={rootId} onRestart={onRestart} />
            <div className="map-sec-title">{t("Transcript")} · {sel.stepCount} {t("steps")}</div>
            {sel.stepCount > sel.steps.length && <div className="lv-muted map-more">+{sel.stepCount - sel.steps.length} {t("earlier steps")}</div>}
            {sel.steps.map((s) => <StepRow key={s.index} step={s} onOpenFile={(path, line) => send({ type: "openFile", path, line })} />)}
            {sel.steps.length === 0 && <p className="lv-muted">{t("No steps yet.")}</p>}
          </div>
        </aside>
      )}
    </div>
  );
}

function MessageRow({ m, name, toNode }: { m: AgentMessage; name: (id: string) => string; toNode: string }) {
  const [open, setOpen] = useState(false);
  const time = new Date(m.at);
  return (
    <button type="button" className={`map-msg ${open ? "open" : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="map-msg-time lv-mono">{isNaN(+time) ? "" : time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
      <span className="map-msg-who">{name(m.from)} → {name(toNode)}</span>
      <span className="map-msg-text">{m.title || m.text.split("\n")[0]}</span>
      {open && <div className="map-msg-full">{m.text}</div>}
    </button>
  );
}
