// Schwarm-Replay: Zeitleiste aller Agenten einer Sitzung zum Durchscrollen und Abspielen.
// Läuft in VS Code (Daten per Nachricht) und als exportierte HTML-Datei (Daten in window.__LEVITY_REPLAY__).
import { useEffect, useMemo, useRef, useState } from "react";
import type { HostToReplay, ReplayAgent, ReplayData, ReplayStep, ReplayToHost } from "../../src/shared/protocol";
import { buildPrSummaryFromReplay } from "../../src/shared/prSummary";
import { onHostMessage, post } from "../shared/vscode";
import { setLocale, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";

declare global { interface Window { __LEVITY_REPLAY__?: ReplayData } }

const GITHUB_URL = "https://github.com/YoutscheenDerEchte/levity";
const SPONSOR_URL = "https://ko-fi.com/levity_youtscheen";
const ROW_H = 34;
const LABEL_W = 260;
const PLAY_SECONDS = 24; // so lange dauert ein ganzer Durchlauf bei 1×
const LOD_STEP_THRESHOLD = 600; // ab so vielen Schritten werden überlappende Pixel geclustert

/** Binäre Suche: letzter Schritt mit Zeitpunkt <= now (O(log N) statt O(N) bei 60 fps). */
function lastStepAt(steps: ReplayStep[], times: number[], now: number): ReplayStep | undefined {
  let lo = 0, hi = times.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= now) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans >= 0 ? steps[ans] : undefined;
}

interface DotCluster { sx: number; atMs: number; step: ReplayStep; count: number; kind: ReplayStep["kind"] }

/** Gruppiert Schritte bei sehr großen Timelines in 4px-Buckets, damit SVG auch bei 20.000 Schritten flüssig bleibt. */
function clusterSteps(steps: ReplayStep[], times: number[], t0: number, dur: number, width: number, lod: boolean): DotCluster[] {
  if (!lod) {
    const out: DotCluster[] = [];
    for (let i = 0; i < steps.length; i++) {
      const tm = times[i];
      if (!Number.isFinite(tm)) continue;
      out.push({ sx: ((tm - t0) / dur) * width, atMs: tm, step: steps[i], count: 1, kind: steps[i].kind });
    }
    return out;
  }
  const buckets = new Map<number, DotCluster>();
  for (let i = 0; i < steps.length; i++) {
    const tm = times[i];
    if (!Number.isFinite(tm)) continue;
    const sx = ((tm - t0) / dur) * width;
    const key = Math.round(sx / 4);
    const prev = buckets.get(key);
    if (!prev) {
      buckets.set(key, { sx, atMs: tm, step: steps[i], count: 1, kind: steps[i].kind });
    } else {
      prev.count++;
      if (steps[i].kind === "tool") { prev.kind = "tool"; prev.step = steps[i]; }
    }
  }
  return [...buckets.values()];
}

const send = (m: ReplayToHost) => post(m);
const ms = (iso?: string) => (iso ? Date.parse(iso) : NaN);

function fmtOffset(d: number): string {
  const s = Math.max(0, Math.round(d / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}
const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** Agenten in Baumreihenfolge mit Tiefe. */
function ordered(agents: ReplayAgent[]): { a: ReplayAgent; depth: number }[] {
  const out: { a: ReplayAgent; depth: number }[] = [];
  const byParent = new Map<string | null, ReplayAgent[]>();
  for (const a of agents) byParent.set(a.parentId, [...(byParent.get(a.parentId) ?? []), a]);
  const walk = (p: string | null, depth: number) => {
    for (const a of (byParent.get(p) ?? []).sort((x, y) => (ms(x.start) || 0) - (ms(y.start) || 0))) { out.push({ a, depth }); walk(a.id, depth + 1); }
  };
  walk(null, 0);
  for (const a of agents) if (!out.some((o) => o.a === a)) out.push({ a, depth: 0 }); // verwaiste Einträge
  return out;
}

export function App() {
  const [data, setData] = useState<ReplayData | null>(window.__LEVITY_REPLAY__ ?? null);
  const [canExport, setCanExport] = useState(false);
  const standalone = !!window.__LEVITY_REPLAY__;
  useEffect(() => {
    if (standalone) { setLocale(window.__LEVITY_REPLAY__!.locale); return; }
    const off = onHostMessage<HostToReplay>((m) => {
      if (m.type === "replay") { setLocale(m.data.locale); setData(m.data); setCanExport(m.canExport); }
    });
    send({ type: "ready" });
    return off;
  }, []);
  if (!data) return <div className="rp-loading"><span className="lv-dot run" /></div>;
  return <Replay data={data} canExport={canExport} standalone={standalone} />;
}

function Replay({ data, canExport, standalone }: { data: ReplayData; canExport: boolean; standalone: boolean }) {
  const t0 = ms(data.start) || 0;
  const dur = Math.max(1000, (ms(data.end) || t0) - t0);
  const rows = useMemo(() => ordered(data.agents), [data]);
  const rowOf = useMemo(() => new Map(rows.map((r, i) => [r.a.id, i])), [rows]);
  const [cursor, setCursor] = useState(dur);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [picked, setPicked] = useState<{ agent: ReplayAgent; step: ReplayStep } | null>(null);
  const [copiedPr, setCopiedPr] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);

  useEffect(() => { setCursor(dur); setPicked(null); }, [data]);
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(200, el.clientWidth - 28))); // Platz für die letzte Achsenbeschriftung
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Abspielen: in PLAY_SECONDS / speed einmal durch die ganze Sitzung
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      setCursor((c) => {
        const next = c + (dt * dur * speed) / (PLAY_SECONDS * 1000);
        if (next >= dur) { setPlaying(false); return dur; }
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, dur]);

  const x = (iso?: string) => ((ms(iso) - t0) / dur) * width;
  const now = t0 + cursor;
  const totalTokens = useMemo(() => data.agents.reduce((s, a) => s + a.tokens, 0), [data]);
  const totalSteps = useMemo(() => data.agents.reduce((s, a) => s + a.steps.length, 0), [data]);
  const useLod = totalSteps > LOD_STEP_THRESHOLD;
  const stepTimes = useMemo(() => new Map(rows.map(({ a }) => [a.id, a.steps.map((s) => ms(s.at))])), [rows]);
  const clustersByAgent = useMemo(
    () => new Map(rows.map(({ a }) => [a.id, clusterSteps(a.steps, stepTimes.get(a.id) ?? [], t0, dur, width, useLod)])),
    [rows, stepTimes, t0, dur, width, useLod],
  );
  const sub = data.agents.filter((a) => a.parentId).length;

  // Was tat jeder Agent zum gewählten Zeitpunkt? (O(log N) via Binärsuche)
  const activity = rows.map(({ a, depth }) => {
    const times = stepTimes.get(a.id) ?? [];
    const last = lastStepAt(a.steps, times, now);
    const started = (ms(a.start) || times[0] || Infinity) <= now;
    const ended = ms(a.end) < now - 30_000;
    return { a, depth, last, active: started && !ended };
  }).filter((r) => r.last);
  const recentMsgs = data.messages.filter((m) => ms(m.at) <= now).slice(-3).reverse();
  const nameOf = (id: string) => data.agents.find((a) => a.id === id)?.role ?? id.slice(0, 8);
  const axis = Array.from({ length: 6 }, (_, i) => (i / 5) * dur);

  const play = () => { if (cursor >= dur) setCursor(0); setPlaying(!playing); };
  const copyPr = () => {
    const md = buildPrSummaryFromReplay(data);
    if (standalone) {
      void navigator.clipboard?.writeText(md).catch(() => {});
    } else {
      send({ type: "copy", text: md });
    }
    setCopiedPr(true);
    setTimeout(() => setCopiedPr(false), 1800);
  };

  return (
    <div className="rp">
      <header className="rp-head">
        <div className="rp-title">
          <span className="rp-brand">Levity</span>
          <span className="rp-sep">·</span>
          <span className="rp-name" title={data.title}>{data.title}</span>
        </div>
        <div className="rp-meta lv-muted">
          {data.start && <span>{new Date(data.start).toLocaleString()}</span>}
          <span>{fmtOffset(dur)}</span>
          <span>{sub} {t(sub === 1 ? "subagent" : "subagents")}</span>
          <span>{fmtTokens(totalTokens)} {t("tokens")}</span>
          <span>{data.messages.length} {t("messages")}</span>
        </div>
        <span className="rp-spacer" />
        <button type="button" className="lv-btn secondary" onClick={copyPr} title={t("Copy PR summary")}>
          <Icon name={copiedPr ? "check" : "copy"} size={12} /> {copiedPr ? t("Copied") : t("PR summary")}
        </button>
        {canExport && <button className="lv-btn secondary" onClick={() => send({ type: "export" })}><Icon name="download" size={12} /> {t("Export as HTML")}</button>}
        {standalone && (
          <span className="rp-made-links">
            <a className="rp-made" href={GITHUB_URL} target="_blank" rel="noreferrer">{t("Made with Levity for VS Code")}</a>
            <span className="rp-sep">·</span>
            <a className="rp-made" href={SPONSOR_URL} target="_blank" rel="noreferrer">{t("Support Levity")}</a>
          </span>
        )}
      </header>

      <div className="rp-controls">
        <button className="lv-btn primary rp-play" onClick={play} title={playing ? t("Pause") : t("Play")}><Icon name={playing ? "pause" : "play"} size={12} /></button>
        <select className="rp-speed" value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label={t("Speed")}>
          {[0.5, 1, 2, 4].map((v) => <option key={v} value={v}>{v}×</option>)}
        </select>
        <input className="rp-scrub" type="range" min={0} max={dur} step={dur / 1000} value={cursor}
          onChange={(e) => { setPlaying(false); setCursor(Number(e.target.value)); }} aria-label={t("Time")} />
        <span className="rp-time lv-mono">{fmtOffset(cursor)} / {fmtOffset(dur)}</span>
      </div>

      <div className="rp-timeline">
        <div className="rp-labels" style={{ width: LABEL_W }}>
          <div className="rp-axis-pad" />
          {rows.map(({ a, depth }) => (
            <div key={a.id} className="rp-label" style={{ height: ROW_H, paddingLeft: 10 + depth * 14 }} title={`${a.role}\n${a.model ?? ""}`}>
              <span className={`rp-swatch ${a.parentId ? "" : "main"}`} />
              <span className="rp-role">{a.parentId ? a.role : t("Main agent")}</span>
              {a.model && <span className="rp-model">{a.model.replace(/^gemini-/i, "")}</span>}
              <span className="rp-tok lv-muted">{fmtTokens(a.tokens)}</span>
            </div>
          ))}
        </div>
        <div className="rp-track" ref={trackRef}>
          <svg width={width} height={22 + rows.length * ROW_H} className="rp-svg">
            {axis.map((v) => (
              <g key={v} transform={`translate(${(v / dur) * width},0)`}>
                <line y1={16} y2={22 + rows.length * ROW_H} className="rp-grid" />
                <text y={11} className="rp-axis" textAnchor={v === 0 ? "start" : v === dur ? "end" : "middle"}>{fmtOffset(v)}</text>
              </g>
            ))}
            {rows.map(({ a }, i) => {
              const y = 22 + i * ROW_H + ROW_H / 2;
              const s = Number.isFinite(ms(a.start)) ? x(a.start) : x(a.steps[0]?.at);
              const e = Number.isFinite(ms(a.end)) ? x(a.end) : x(a.steps[a.steps.length - 1]?.at);
              return (
                <g key={a.id}>
                  {Number.isFinite(s) && Number.isFinite(e) && <rect x={s} y={y - 5} width={Math.max(3, e - s)} height={10} rx={5} className={`rp-span ${a.parentId ? "" : "main"}`} />}
                  {(clustersByAgent.get(a.id) ?? []).map((cl, k) => {
                    const future = cl.atMs > now;
                    const sel = picked?.step === cl.step;
                    const r = sel ? 5 : cl.count > 1 ? Math.min(5.2, 3.2 + Math.log2(cl.count) * 0.6) : cl.kind === "tool" ? 3.2 : 2.6;
                    return (
                      <circle key={k} cx={cl.sx} cy={y} r={r}
                        className={`rp-step ${cl.kind} ${future ? "future" : ""} ${sel ? "sel" : ""}`}
                        onClick={() => { setPlaying(false); setCursor(cl.atMs - t0); setPicked({ agent: a, step: cl.step }); }}>
                        <title>{cl.count > 1 ? `${fmtOffset(cl.atMs - t0)} · ${cl.count} steps · ${cl.step.label}` : `${fmtOffset(cl.atMs - t0)} · ${cl.step.label}`}</title>
                      </circle>
                    );
                  })}
                </g>
              );
            })}
            {data.messages.map((m, k) => {
              const a = rowOf.get(m.from), b = rowOf.get(m.to);
              const mx = x(m.at);
              if (a === undefined || b === undefined || a === b || !Number.isFinite(mx)) return null;
              const y1 = 22 + a * ROW_H + ROW_H / 2, y2 = 22 + b * ROW_H + ROW_H / 2;
              const future = ms(m.at) > now;
              return (
                <g key={k} className={`rp-msg ${future ? "future" : ""}`}>
                  <line x1={mx} x2={mx} y1={y1} y2={y2 + (y2 > y1 ? -5 : 5)} />
                  <path d={y2 > y1 ? `M${mx - 4},${y2 - 7} L${mx},${y2 - 1} L${mx + 4},${y2 - 7}` : `M${mx - 4},${y2 + 7} L${mx},${y2 + 1} L${mx + 4},${y2 + 7}`} />
                  <title>{`${nameOf(m.from)} → ${nameOf(m.to)}: ${m.title ?? m.text.slice(0, 120)}`}</title>
                </g>
              );
            })}
            <line x1={(cursor / dur) * width} x2={(cursor / dur) * width} y1={14} y2={22 + rows.length * ROW_H} className="rp-cursor" />
          </svg>
        </div>
      </div>

      <div className="rp-detail">
        {picked && (
          <div className="rp-picked">
            <div className="rp-picked-head"><strong>{picked.agent.parentId ? picked.agent.role : t("Main agent")}</strong> · {fmtOffset(ms(picked.step.at) - t0)} · {t(kindLabel(picked.step.kind))}
              <button className="lv-btn rp-x" onClick={() => setPicked(null)} title={t("Close")}><Icon name="x" size={11} /></button>
            </div>
            <pre className="rp-picked-text">{picked.step.label}</pre>
          </div>
        )}
        <div className="rp-cols">
          <section>
            <h3>{t("At")} {fmtOffset(cursor)}</h3>
            {activity.length === 0 && <div className="lv-muted">{t("Nothing happened yet.")}</div>}
            {activity.map(({ a, depth, last, active }) => (
              <div key={a.id} className={`rp-act ${active ? "" : "idle"}`} style={{ paddingLeft: depth * 12 }}>
                <span className={`rp-kind ${last!.kind}`} />
                <span className="rp-act-role">{a.parentId ? a.role : t("Main agent")}</span>
                <span className="rp-act-text" title={last!.label}>{last!.label}</span>
              </div>
            ))}
          </section>
          <section>
            <h3>{t("Messages between agents")}</h3>
            {recentMsgs.length === 0 && <div className="lv-muted">{t("No messages yet.")}</div>}
            {recentMsgs.map((m, i) => (
              <div key={i} className="rp-m">
                <div className="rp-m-head"><strong>{nameOf(m.from)}</strong> → {nameOf(m.to)} <span className="lv-muted">{fmtOffset(ms(m.at) - t0)}</span></div>
                <div className="rp-m-text">{m.title ? `${m.title}: ` : ""}{m.text}</div>
              </div>
            ))}
          </section>
        </div>
        <div className="rp-legend lv-muted">
          <span><i className="rp-kind tool" /> {t("Tool")}</span>
          <span><i className="rp-kind text" /> {t("Answer")}</span>
          <span><i className="rp-kind result" /> {t("Result")}</span>
          <span><i className="rp-kind message" /> {t("Message")}</span>
        </div>
      </div>
    </div>
  );
}

function kindLabel(k: ReplayStep["kind"]): string {
  return k === "tool" ? "Tool" : k === "text" ? "Answer" : k === "result" ? "Result" : k === "message" ? "Message" : "System";
}
