// Schwarm-Replay: Zeitleiste aller Agenten einer Sitzung zum Durchscrollen und Abspielen,
// inkl. Time-Travel-Autopsie (Token/Cache-Kurve, Anomalie-Sprünge, Dateispur, Fork) und A/B-Vergleich.
// Läuft in VS Code (Daten per Nachricht) und als exportierte HTML-Datei (Daten in window.__LEVITY_REPLAY__).
import { useEffect, useMemo, useRef, useState } from "react";
import type { HostToReplay, ReplayAgent, ReplayData, ReplaySessionChoice, ReplayStep, ReplayToHost } from "../../src/shared/protocol";
import { buildPrSummaryFromReplay } from "../../src/shared/prSummary";
import { buildForkPrompt, buildReplayTimelineSeries, filesAtCursor, type ReplayAnomaly, type TimelinePoint } from "../../src/shared/replayInsights";
import { compareRuns, formatComparisonMarkdown } from "../../src/shared/runCompare";
import { onHostMessage, post } from "../shared/vscode";
import { getLocale, setLocale, t } from "../shared/i18n";
import { fmtPct, fmtTokens } from "../shared/format";
import { Icon } from "../shared/Icon";
import { PathLabel } from "../shared/PathLabel";
import { CompareView } from "./CompareView";

declare global {
  interface Window {
    __LEVITY_REPLAY__?: ReplayData;
    __LEVITY_REPLAY_COMPARE__?: ReplayData;
  }
}

const GITHUB_URL = "https://github.com/YoutscheenDerEchte/levity";
const SPONSOR_URL = "https://ko-fi.com/levity_youtscheen";
const ROW_H = 34;
const CURVE_H = 56;
const CURVE_PAD_TOP = 6;
const CURVE_PAD_BOTTOM = 6;
const CURVE_PLOT_H = CURVE_H - CURVE_PAD_TOP - CURVE_PAD_BOTTOM;
const CURVE_BASE_Y = CURVE_H - CURVE_PAD_BOTTOM;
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

interface DotCluster { sx: number; atMs: number; step: ReplayStep; count: number; kind: ReplayStep["kind"]; isError: boolean }

/** Gruppiert Schritte bei sehr großen Timelines in 4px-Buckets, damit SVG auch bei 20.000 Schritten flüssig bleibt. */
function clusterSteps(steps: ReplayStep[], times: number[], t0: number, dur: number, width: number, lod: boolean): DotCluster[] {
  const safeDur = dur > 0 ? dur : 1000;
  const toX = (tm: number) => Math.max(0, Math.min(width, ((tm - t0) / safeDur) * width));
  if (!lod) {
    const out: DotCluster[] = [];
    for (let i = 0; i < steps.length; i++) {
      const tm = times[i];
      if (!Number.isFinite(tm)) continue;
      const sx = toX(tm);
      if (!Number.isFinite(sx)) continue;
      out.push({ sx, atMs: tm, step: steps[i], count: 1, kind: steps[i].kind, isError: !!steps[i].isError });
    }
    return out;
  }
  const buckets = new Map<number, DotCluster>();
  for (let i = 0; i < steps.length; i++) {
    const tm = times[i];
    if (!Number.isFinite(tm)) continue;
    const sx = toX(tm);
    if (!Number.isFinite(sx)) continue;
    const key = Math.round(sx / 4);
    const prev = buckets.get(key);
    const isErr = !!steps[i].isError;
    if (!prev) {
      buckets.set(key, { sx, atMs: tm, step: steps[i], count: 1, kind: steps[i].kind, isError: isErr });
    } else {
      prev.count++;
      if (isErr) {
        prev.isError = true;
        prev.kind = steps[i].kind;
        prev.step = steps[i];
        prev.atMs = tm;
      } else if (!prev.isError && steps[i].kind === "tool") {
        prev.kind = "tool";
        prev.step = steps[i];
      }
    }
  }
  return [...buckets.values()];
}

interface CurveSample { x: number; yTotal: number; yCached: number; atMs: number }

function buildCurveSamples(points: TimelinePoint[], maxCumTokens: number, t0: number, dur: number, width: number): CurveSample[] {
  if (points.length === 0 || maxCumTokens <= 0 || width <= 0) return [];
  const safeDur = dur > 0 ? dur : 1000;
  const maxY = Math.max(1, maxCumTokens);
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const mapPoint = (p: TimelinePoint): CurveSample | null => {
    const x = clamp(((p.atMs - t0) / safeDur) * width, 0, width);
    const ratioT = clamp((Number.isFinite(p.cumTotal) ? p.cumTotal : 0) / maxY, 0, 1);
    const ratioC = clamp((Number.isFinite(p.cumCached) ? p.cumCached : 0) / maxY, 0, 1);
    if (!Number.isFinite(x) || !Number.isFinite(ratioT) || !Number.isFinite(ratioC)) return null;
    return {
      x,
      yTotal: CURVE_BASE_Y - ratioT * CURVE_PLOT_H,
      yCached: CURVE_BASE_Y - ratioC * CURVE_PLOT_H,
      atMs: p.atMs,
    };
  };

  if (points.length <= LOD_STEP_THRESHOLD) {
    return points.map(mapPoint).filter((s): s is CurveSample => s !== null);
  }
  const bins = new Map<number, CurveSample>();
  for (let i = 0; i < points.length; i++) {
    const s = mapPoint(points[i]);
    if (!s) continue;
    const key = i === 0 ? -1 : i === points.length - 1 ? 1_000_000 : Math.round(s.x / 2);
    bins.set(key, s);
  }
  return [...bins.values()];
}

function curveYAtMs(points: TimelinePoint[], maxCumTokens: number, atMs: number): number {
  if (points.length === 0 || maxCumTokens <= 0) return CURVE_BASE_Y - 8;
  let lo = 0, hi = points.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].atMs <= atMs) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (ans < 0) return CURVE_BASE_Y - 8;
  const ratio = Math.max(0, Math.min(1, points[ans].cumTotal / Math.max(1, maxCumTokens)));
  return Number.isFinite(ratio) ? CURVE_BASE_Y - ratio * CURVE_PLOT_H : CURVE_BASE_Y - 8;
}

const send = (m: ReplayToHost) => post(m);
const ms = (iso?: string) => (iso ? Date.parse(iso) : NaN);

function fmtOffset(d: number): string {
  const s = Number.isFinite(d) ? Math.max(0, Math.round(d / 1000)) : 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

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
  const standalone = !!window.__LEVITY_REPLAY__;
  const [data, setData] = useState<ReplayData | null>(window.__LEVITY_REPLAY__ ?? null);
  const [canExport, setCanExport] = useState(false);
  const [canOpenFiles, setCanOpenFiles] = useState(true);
  const [sessions, setSessions] = useState<ReplaySessionChoice[]>([]);
  const [compareData, setCompareData] = useState<ReplayData | null>(window.__LEVITY_REPLAY_COMPARE__ ?? null);
  const [pendingCompareId, setPendingCompareId] = useState<string | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [mode, setMode] = useState<"replay" | "compare">(() =>
    standalone && window.__LEVITY_REPLAY_COMPARE__ ? "compare" : "replay",
  );

  useEffect(() => {
    if (standalone) {
      setLocale(window.__LEVITY_REPLAY__!.locale);
      return;
    }
    const off = onHostMessage<HostToReplay>((m) => {
      if (m.type === "replay") {
        setLocale(m.data.locale);
        setData(m.data);
        setCanExport(m.canExport);
        setCanOpenFiles(m.canOpenFiles !== false);
        setSessions(m.sessions ?? []);
        setCompareData(m.compare ?? null);
        setPendingCompareId(null);
        setCompareLoading(false);
        setCompareError(null);
        setMode(m.initialMode ?? "replay");
      } else if (m.type === "compareData") {
        setPendingCompareId(null);
        setCompareLoading(false);
        setCompareData(m.data);
        setCompareError(m.error ?? null);
      }
    });
    send({ type: "ready" });
    return off;
  }, [standalone]);

  if (!data) return <div className="rp-loading"><span className="lv-dot run" /></div>;

  return (
    <Replay
      data={data}
      canExport={canExport}
      canOpenFiles={canOpenFiles}
      standalone={standalone}
      mode={mode}
      onModeChange={setMode}
      sessions={sessions}
      compareData={compareData}
      selectedCompareId={pendingCompareId ?? compareData?.sessionId ?? ""}
      compareLoading={compareLoading}
      compareError={compareError}
      onSelectCompare={(sessionId) => {
        setPendingCompareId(sessionId);
        setCompareLoading(true);
        setCompareError(null);
        send({ type: "selectCompare", sessionId });
      }}
    />
  );
}

interface ReplayProps {
  data: ReplayData;
  canExport: boolean;
  canOpenFiles: boolean;
  standalone: boolean;
  mode: "replay" | "compare";
  onModeChange: (mode: "replay" | "compare") => void;
  sessions: ReplaySessionChoice[];
  compareData: ReplayData | null;
  selectedCompareId: string;
  compareLoading: boolean;
  compareError: string | null;
  onSelectCompare: (sessionId: string) => void;
}

function Replay({
  data,
  canExport,
  canOpenFiles,
  standalone,
  mode,
  onModeChange,
  sessions,
  compareData,
  selectedCompareId,
  compareLoading,
  compareError,
  onSelectCompare,
}: ReplayProps) {
  const { t0, realDur, dur } = useMemo(() => {
    let minTs: number | null = null;
    let maxTs: number | null = null;
    const track = (iso?: string) => {
      const v = ms(iso);
      if (!Number.isFinite(v)) return;
      minTs = minTs === null ? v : Math.min(minTs, v);
      maxTs = maxTs === null ? v : Math.max(maxTs, v);
    };
    track(data.start);
    track(data.end);
    for (const a of data.agents) {
      track(a.start);
      track(a.end);
      for (const s of a.steps) track(s.at);
    }
    for (const m of data.messages) track(m.at);
    let startMs = Number.isFinite(ms(data.start)) ? ms(data.start) : (minTs ?? 0);
    let endMs = Number.isFinite(ms(data.end)) ? ms(data.end) : (maxTs ?? startMs);
    if (minTs !== null) startMs = Math.min(startMs, minTs);
    if (maxTs !== null) endMs = Math.max(endMs, maxTs);
    const span = Math.max(0, endMs - startMs);
    return { t0: startMs, realDur: span, dur: Math.max(1000, span) };
  }, [data]);

  const rows = useMemo(() => ordered(data.agents), [data]);
  const rowOf = useMemo(() => new Map(rows.map((r, i) => [r.a.id, i])), [rows]);
  const [cursor, setCursor] = useState(dur);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [picked, setPicked] = useState<{ agent: ReplayAgent; step: ReplayStep } | null>(null);
  const [copiedPr, setCopiedPr] = useState(false);
  const [copiedBench, setCopiedBench] = useState(false);
  const [copiedFork, setCopiedFork] = useState(false);
  const prTimerRef = useRef<number | undefined>(undefined);
  const benchTimerRef = useRef<number | undefined>(undefined);
  const forkTimerRef = useRef<number | undefined>(undefined);
  const trackRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);

  useEffect(() => { setCursor(dur); setPicked(null); setPlaying(false); }, [data, dur]);
  useEffect(() => {
    if (mode !== "replay") return;
    const el = trackRef.current;
    if (!el) return;
    const update = () => setWidth(Math.max(200, el.clientWidth - 28)); // Platz für die letzte Achsenbeschriftung
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode, data]);

  useEffect(() => () => {
    window.clearTimeout(prTimerRef.current);
    window.clearTimeout(benchTimerRef.current);
    window.clearTimeout(forkTimerRef.current);
  }, []);

  // Abspielen: in PLAY_SECONDS / speed einmal durch die ganze Sitzung
  useEffect(() => {
    if (!playing || mode !== "replay") return;
    let last = performance.now();
    let raf = 0;
    const tick = (nowTick: number) => {
      const dt = nowTick - last;
      last = nowTick;
      setCursor((c) => {
        const next = c + (dt * dur * speed) / (PLAY_SECONDS * 1000);
        if (next >= dur) { setPlaying(false); return dur; }
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, dur, mode]);

  const x = (iso?: string) => {
    const tVal = ms(iso);
    if (!Number.isFinite(tVal)) return NaN;
    return Math.max(0, Math.min(width, ((tVal - t0) / dur) * width));
  };
  const now = t0 + cursor;
  const displayCursor = realDur === 0 ? 0 : cursor;
  const displayDur = realDur === 0 ? 0 : dur;
  const effectiveNow = t0 + displayCursor;
  const allowOpenFiles = !standalone && canOpenFiles;
  const totalTokens = useMemo(() => data.agents.reduce((s, a) => s + (Number.isFinite(a.tokens) ? a.tokens : 0), 0), [data]);
  const totalSteps = useMemo(() => data.agents.reduce((s, a) => s + a.steps.length, 0), [data]);
  const useLod = totalSteps > LOD_STEP_THRESHOLD;
  const stepTimes = useMemo(() => new Map(rows.map(({ a }) => [a.id, a.steps.map((s) => ms(s.at))])), [rows]);
  const clustersByAgent = useMemo(
    () => new Map(rows.map(({ a }) => [a.id, clusterSteps(a.steps, stepTimes.get(a.id) ?? [], t0, dur, width, useLod)])),
    [rows, stepTimes, t0, dur, width, useLod],
  );
  const sub = data.agents.filter((a) => a.parentId).length;

  const insights = useMemo(() => buildReplayTimelineSeries(data), [data]);
  const errorAnomalies = useMemo(() => insights.anomalies.filter((a) => a.kind === "error"), [insights.anomalies]);
  const cacheDropAnomalies = useMemo(() => insights.anomalies.filter((a) => a.kind === "cache_drop"), [insights.anomalies]);
  const spikeAnomalies = useMemo(() => insights.anomalies.filter((a) => a.kind === "spike"), [insights.anomalies]);
  const showCurve = insights.points.length > 0 && insights.maxCumTokens > 0;
  const curveSamples = useMemo(
    () => (showCurve ? buildCurveSamples(insights.points, insights.maxCumTokens, t0, dur, width) : []),
    [showCurve, insights.points, insights.maxCumTokens, t0, dur, width],
  );

  const comparison = useMemo(() => (compareData ? compareRuns(data, compareData) : null), [data, compareData]);

  // Was tat jeder Agent zum gewählten Zeitpunkt? (O(log N) via Binärsuche)
  const activity = rows.map(({ a, depth }) => {
    const times = stepTimes.get(a.id) ?? [];
    const last = lastStepAt(a.steps, times, now);
    const started = (ms(a.start) || times[0] || Infinity) <= now;
    const ended = ms(a.end) < now - 30_000;
    return { a, depth, last, active: started && !ended };
  }).filter((r) => r.last);
  const recentMsgs = data.messages.filter((m) => ms(m.at) <= now).slice(-3).reverse();
  const traceNow = realDur === 0 ? t0 : (playing ? Math.min(t0 + dur, Math.floor(now / 200) * 200) : now);
  const fileTrace = useMemo(() => filesAtCursor(data, traceNow), [data, traceNow]);
  const nameOf = (id: string) => {
    const a = data.agents.find((x) => x.id === id);
    return a ? (a.parentId ? a.role : t("Main agent")) : id.slice(0, 8);
  };
  const anomalyTip = (an: ReplayAnomaly) => {
    const label = data.agents.find((a) => a.id === an.agentId)?.steps[an.stepIndex]?.label ?? "";
    const what = an.kind === "cache_drop" ? t("Cache drop: only {0} from cache", fmtPct((an.hitRate ?? 0) * 100))
      : an.kind === "spike" ? t("Unusually many tokens: {0}", fmtTokens(an.tokens)) : t("Error");
    return `${nameOf(an.agentId)} · ${what}${label ? ` · ${label}` : ""}`;
  };
  // Pfeiltasten auf der Zeitleiste: Schritt für Schritt durch alle Agenten
  const allSteps = useMemo(() => data.agents
    .flatMap((agent) => agent.steps.map((step) => ({ agent, step, at: ms(step.at) })))
    .filter((s) => Number.isFinite(s.at)).sort((a, b) => a.at - b.at), [data]);
  const stepBy = (dir: 1 | -1) => {
    const cur = picked ? allSteps.findIndex((s) => s.step === picked.step) : -1;
    const next = cur >= 0 ? allSteps[cur + dir]
      : dir > 0 ? allSteps.find((s) => s.at >= now) : allSteps.findLast((s) => s.at <= now);
    if (!next) return;
    setPlaying(false);
    setCursor(Math.max(0, Math.min(dur, next.at - t0)));
    setPicked({ agent: next.agent, step: next.step });
  };
  const axis = Array.from({ length: 6 }, (_, i) => (i / 5) * dur);
  const cursorX = Number.isFinite(cursor) && dur > 0 ? Math.max(0, Math.min(width, (cursor / dur) * width)) : 0;

  const copyText = (text: string, kind: "pr" | "benchmark") => {
    if (standalone) {
      void navigator.clipboard?.writeText(text).catch(() => {});
    } else {
      send({ type: "copy", text, kind });
    }
  };

  const play = () => { if (cursor >= dur) setCursor(0); setPlaying(!playing); };
  const copyPr = () => {
    copyText(buildPrSummaryFromReplay(data), "pr");
    setCopiedPr(true);
    window.clearTimeout(prTimerRef.current);
    prTimerRef.current = window.setTimeout(() => setCopiedPr(false), 1800);
  };
  const copyBenchmark = () => {
    if (!comparison) return;
    copyText(formatComparisonMarkdown(comparison), "benchmark");
    setCopiedBench(true);
    window.clearTimeout(benchTimerRef.current);
    benchTimerRef.current = window.setTimeout(() => setCopiedBench(false), 1800);
  };
  const handleForkFromHere = () => {
    const prompt = buildForkPrompt(data, effectiveNow);
    if (!prompt) return;
    if (standalone) {
      void navigator.clipboard?.writeText(prompt).catch(() => {});
      setCopiedFork(true);
      window.clearTimeout(forkTimerRef.current);
      forkTimerRef.current = window.setTimeout(() => setCopiedFork(false), 1800);
    } else {
      send({ type: "forkFromReplay", prompt, title: data.title });
    }
  };

  const jumpToAnomaly = (anomaly: ReplayAnomaly) => {
    setPlaying(false);
    const nextCursor = Math.max(0, Math.min(dur, anomaly.atMs - t0));
    setCursor(Number.isFinite(nextCursor) ? nextCursor : 0);
    const agent = data.agents.find((a) => a.id === anomaly.agentId);
    const step = agent?.steps[anomaly.stepIndex];
    if (agent && step) setPicked({ agent, step });
  };

  const cycleAnomaly = (list: ReplayAnomaly[]) => {
    if (list.length === 0) return;
    if (picked) {
      const curIdx = list.findIndex((a) => a.agentId === picked.agent.id && picked.agent.steps[a.stepIndex] === picked.step);
      if (curIdx >= 0 && list[curIdx].atMs === now && list[curIdx + 1]?.atMs === now) {
        jumpToAnomaly(list[curIdx + 1]);
        return;
      }
    }
    const next = list.find((a) => a.atMs > now) ?? list[0];
    jumpToAnomaly(next);
  };

  const switchMode = (next: "replay" | "compare") => {
    if (next === "compare") setPlaying(false);
    onModeChange(next);
  };

  const startValid = data.start && Number.isFinite(ms(data.start));
  const showModeToggle = !standalone || !!compareData;
  const cachePct = insights.overallCacheHitRate !== null ? Math.round(insights.overallCacheHitRate * 100) : null;
  const cacheTone = cachePct === null ? "" : cachePct >= 50 ? "is-ok" : cachePct < 20 ? "is-warn" : "";

  const curveEndPt = curveSamples[curveSamples.length - 1];
  const curveEndX = curveEndPt ? (curveEndPt.x < width ? width : curveEndPt.x) : 0;
  const totalLinePts = curveSamples.length > 0
    ? [`0,${CURVE_BASE_Y}`, ...curveSamples.map((p) => `${p.x.toFixed(1)},${p.yTotal.toFixed(1)}`), ...(curveEndPt && curveEndPt.x < width ? [`${width.toFixed(1)},${curveEndPt.yTotal.toFixed(1)}`] : [])].join(" ")
    : "";
  const cachedLinePts = curveSamples.length > 0
    ? [`0,${CURVE_BASE_Y}`, ...curveSamples.map((p) => `${p.x.toFixed(1)},${p.yCached.toFixed(1)}`), ...(curveEndPt && curveEndPt.x < width ? [`${width.toFixed(1)},${curveEndPt.yCached.toFixed(1)}`] : [])].join(" ")
    : "";
  const totalAreaD = curveSamples.length > 0
    ? `M0,${CURVE_BASE_Y} ${curveSamples.map((p) => `L${p.x.toFixed(1)},${p.yTotal.toFixed(1)}`).join(" ")}${curveEndPt && curveEndPt.x < width ? ` L${width.toFixed(1)},${curveEndPt.yTotal.toFixed(1)}` : ""} L${curveEndX.toFixed(1)},${CURVE_BASE_Y} Z`
    : "";
  const cachedAreaD = curveSamples.length > 0
    ? `M0,${CURVE_BASE_Y} ${curveSamples.map((p) => `L${p.x.toFixed(1)},${p.yCached.toFixed(1)}`).join(" ")}${curveEndPt && curveEndPt.x < width ? ` L${width.toFixed(1)},${curveEndPt.yCached.toFixed(1)}` : ""} L${curveEndX.toFixed(1)},${CURVE_BASE_Y} Z`
    : "";

  const sortedAnomalies = useMemo(() => {
    const rank = { spike: 0, cache_drop: 1, error: 2 };
    return [...insights.anomalies].sort((a, b) => rank[a.kind] - rank[b.kind]);
  }, [insights.anomalies]);

  return (
    <div className="rp">
      <header className="rp-head">
        <div className="rp-title">
          <span className="rp-brand">Levity</span>
          <span className="rp-sep">·</span>
          <span className="rp-name" title={data.title}>{data.title}</span>
        </div>
        <div className="rp-meta lv-muted">
          {startValid && <span>{new Date(data.start!).toLocaleString(getLocale())}</span>}
          <span>{fmtOffset(realDur)}</span>
          <span>{sub} {t(sub === 1 ? "subagent" : "subagents")}</span>
          <span>{fmtTokens(totalTokens)} {t("tokens")}</span>
          <span>{data.messages.length} {t("messages")}</span>
          {cachePct !== null && (
            <span className={`lv-pill rp-cache-pill ${cacheTone}`} title={t("Prompt cache hit rate")}>
              {t("{0}% cache hit", cachePct)}
            </span>
          )}
        </div>
        {showModeToggle && (
          <div className="rp-seg" role="group" aria-label={t("View mode")}>
            <button type="button" aria-pressed={mode === "replay"} onClick={() => switchMode("replay")}>
              {t("Replay")}
            </button>
            <button type="button" aria-pressed={mode === "compare"} onClick={() => switchMode("compare")}>
              {t("Compare")}
            </button>
          </div>
        )}
        <span className="rp-spacer" />
        {mode === "replay" ? (
          <>
            <button type="button" className="lv-btn secondary" onClick={copyPr} title={t("Copy PR summary")}>
              <Icon name={copiedPr ? "check" : "copy"} size={12} /> {copiedPr ? t("Copied") : t("PR summary")}
            </button>
            {canExport && (
              <button type="button" className="lv-btn secondary" onClick={() => send({ type: "export" })}>
                <Icon name="download" size={12} /> {t("Export as HTML")}
              </button>
            )}
          </>
        ) : (
          <>
            <button
              type="button"
              className="lv-btn secondary"
              disabled={!comparison}
              onClick={copyBenchmark}
              title={t("Copy comparison benchmark as Markdown")}
            >
              <Icon name={copiedBench ? "check" : "copy"} size={12} /> {copiedBench ? t("Copied") : t("Copy benchmark")}
            </button>
            {canExport && (
              <button
                type="button"
                className="lv-btn secondary"
                onClick={() => send({ type: "export", compare: Boolean(compareData) })}
              >
                <Icon name="download" size={12} /> {t("Export as HTML")}
              </button>
            )}
          </>
        )}
        {standalone && (
          <span className="rp-made-links">
            <a className="rp-made" href={GITHUB_URL} target="_blank" rel="noreferrer">{t("Made with Levity for VS Code")}</a>
            <span className="rp-sep">·</span>
            <a className="rp-made" href={SPONSOR_URL} target="_blank" rel="noreferrer">{t("Support Levity")}</a>
          </span>
        )}
      </header>

      {mode === "compare" ? (
        <CompareView
          runA={data}
          runB={compareData}
          comparison={comparison}
          sessions={sessions}
          selectedSessionId={selectedCompareId}
          loading={compareLoading}
          error={compareError}
          standalone={standalone}
          canOpenFiles={canOpenFiles}
          onSelectSession={onSelectCompare}
          onOpenFile={(filePath) => { if (allowOpenFiles) send({ type: "openFile", path: filePath }); }}
        />
      ) : (
        <>
          <div className="rp-controls">
            <button type="button" className="lv-btn primary rp-play" onClick={play} title={playing ? t("Pause") : t("Play")}>
              <Icon name={playing ? "pause" : "play"} size={12} />
            </button>
            <select className="rp-speed" value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label={t("Speed")}>
              {[0.5, 1, 2, 4].map((v) => <option key={v} value={v}>{v}×</option>)}
            </select>
            <input
              className="rp-scrub"
              type="range"
              min={0}
              max={dur}
              step={dur / 1000}
              value={cursor}
              onChange={(e) => { setPlaying(false); setCursor(Number(e.target.value)); }}
              aria-label={t("Time")}
              aria-valuetext={`${fmtOffset(displayCursor)} / ${fmtOffset(displayDur)}`}
            />
            <span className="rp-time lv-mono">{fmtOffset(displayCursor)} / {fmtOffset(displayDur)}</span>
          </div>

          <div className="rp-triage">
            <div className="rp-triage-pills">
              <button
                type="button"
                className="rp-triage-pill error"
                disabled={errorAnomalies.length === 0}
                onClick={() => cycleAnomaly(errorAnomalies)}
              >
                <Icon name="warn" size={11} />
                <span>{t("Errors")}</span>
                <span className="rp-triage-cnt">{errorAnomalies.length}</span>
              </button>
              <button
                type="button"
                className="rp-triage-pill cache_drop"
                disabled={cacheDropAnomalies.length === 0}
                onClick={() => cycleAnomaly(cacheDropAnomalies)}
              >
                <Icon name="bolt" size={11} />
                <span>{t("Cache drops")}</span>
                <span className="rp-triage-cnt">{cacheDropAnomalies.length}</span>
              </button>
              <button
                type="button"
                className="rp-triage-pill spike"
                disabled={spikeAnomalies.length === 0}
                onClick={() => cycleAnomaly(spikeAnomalies)}
              >
                <Icon name="chart" size={11} />
                <span>{t("Spikes")}</span>
                <span className="rp-triage-cnt">{spikeAnomalies.length}</span>
              </button>
            </div>
            <button
              type="button"
              className="lv-btn secondary rp-fork-btn"
              onClick={handleForkFromHere}
              title={standalone ? t("Copy a continuation prompt from this point") : t("Start a new chat continuing from this point")}
            >
              <Icon name={standalone && copiedFork ? "check" : "branch"} size={12} />
              <span>{standalone && copiedFork ? t("Copied") : t("Fork from here")}</span>
            </button>
          </div>

          <div
            className="rp-timeline"
            tabIndex={0}
            role="region"
            aria-label={t("Replay timeline – step through with the arrow keys")}
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              stepBy(e.key === "ArrowRight" ? 1 : -1);
            }}
          >
            <div className="rp-labels">
              {showCurve && (
                <div className="rp-curve-label" style={{ height: CURVE_H }}>
                  <span className="rp-curve-title">{t("Tokens & cache")}</span>
                  <span className="rp-curve-legend">
                    <span className="rp-curve-key"><i className="rp-curve-sw total" />{t("Total")}</span>
                    <span className="rp-curve-key"><i className="rp-curve-sw cached" />{t("Cached")}</span>
                    <span className="rp-curve-max lv-mono">{fmtTokens(insights.maxCumTokens)}</span>
                  </span>
                </div>
              )}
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
              {showCurve && (
                <svg
                  width={width}
                  height={CURVE_H}
                  className="rp-curve-svg"
                  role="group"
                  aria-label={t("Token & cache timeline")}
                  onClick={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    if (!rect.width) return;
                    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                    setPlaying(false);
                    setCursor(ratio * dur);
                  }}
                >
                  {axis.map((v) => {
                    const gx = Number.isFinite((v / dur) * width) ? (v / dur) * width : 0;
                    return <line key={v} x1={gx} x2={gx} y1={0} y2={CURVE_H} className="rp-grid" />;
                  })}
                  <line x1={0} x2={width} y1={CURVE_BASE_Y} y2={CURVE_BASE_Y} className="rp-grid" />
                  <path d={totalAreaD} className="rp-curve-area total" />
                  <path d={cachedAreaD} className="rp-curve-area cached" />
                  <polyline points={totalLinePts} className="rp-curve-line total" />
                  <polyline points={cachedLinePts} className="rp-curve-line cached" />
                  {sortedAnomalies.map((anom, idx) => {
                    const ax = Math.max(0, Math.min(width, ((anom.atMs - t0) / dur) * width));
                    const ay = curveYAtMs(insights.points, insights.maxCumTokens, anom.atMs);
                    if (!Number.isFinite(ax) || !Number.isFinite(ay)) return null;
                    const tip = `${fmtOffset(anom.atMs - t0)} · ${anomalyTip(anom)}`;
                    return (
                      <g
                        key={`${anom.kind}-${anom.agentId}-${anom.stepIndex}-${idx}`}
                        className={`rp-anom-g ${anom.kind}`}
                        role="button"
                        tabIndex={0}
                        aria-label={tip}
                        onClick={(e) => { e.stopPropagation(); jumpToAnomaly(anom); }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            jumpToAnomaly(anom);
                          }
                        }}
                      >
                        <title>{tip}</title>
                        {anom.kind === "cache_drop" ? (
                          <polygon
                            points={`${ax.toFixed(1)},${(ay - 4.4).toFixed(1)} ${(ax + 4.4).toFixed(1)},${ay.toFixed(1)} ${ax.toFixed(1)},${(ay + 4.4).toFixed(1)} ${(ax - 4.4).toFixed(1)},${ay.toFixed(1)}`}
                            className="rp-anom cache_drop"
                          />
                        ) : (
                          <circle cx={ax} cy={ay} r={anom.kind === "error" ? 4.2 : 3.8} className={`rp-anom ${anom.kind}`} />
                        )}
                      </g>
                    );
                  })}
                  <line x1={cursorX} x2={cursorX} y1={2} y2={CURVE_H} className="rp-cursor" />
                  <line x1={0} x2={width} y1={CURVE_H - 0.5} y2={CURVE_H - 0.5} className="rp-curve-border" />
                </svg>
              )}
              <svg
                width={width}
                height={22 + rows.length * ROW_H}
                className="rp-svg"
                role="group"
                aria-label={t("Replay timeline")}
              >
                {axis.map((v) => {
                  const ax = Number.isFinite((v / dur) * width) ? (v / dur) * width : 0;
                  return (
                    <g key={v} transform={`translate(${ax},0)`}>
                      <line y1={16} y2={22 + rows.length * ROW_H} className="rp-grid" />
                      <text y={11} className="rp-axis" textAnchor={v === 0 ? "start" : v === dur ? "end" : "middle"}>{fmtOffset(v)}</text>
                    </g>
                  );
                })}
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
                        const r = sel ? 5.2 : cl.isError ? 4.2 : cl.count > 1 ? Math.min(5.2, 3.2 + Math.log2(cl.count) * 0.6) : cl.kind === "tool" ? 3.2 : 2.6;
                        return (
                          <circle
                            key={k}
                            cx={cl.sx}
                            cy={y}
                            r={r}
                            className={`rp-step ${cl.kind} ${cl.isError ? "err" : ""} ${future ? "future" : ""} ${sel ? "sel" : ""}`}
                            onClick={() => {
                              setPlaying(false);
                              const nextCursor = Math.max(0, Math.min(dur, cl.atMs - t0));
                              setCursor(Number.isFinite(nextCursor) ? nextCursor : 0);
                              setPicked({ agent: a, step: cl.step });
                            }}
                          >
                            <title>{cl.count > 1 ? `${fmtOffset(cl.atMs - t0)} · ${cl.count} ${t("steps")} · ${cl.step.label}` : `${fmtOffset(cl.atMs - t0)} · ${cl.step.label}`}</title>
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
                <line x1={cursorX} x2={cursorX} y1={14} y2={22 + rows.length * ROW_H} className="rp-cursor" />
              </svg>
            </div>
          </div>

          <div className="rp-detail">
            {picked && (
              <div className={`rp-picked ${picked.step.isError ? "err" : ""}`}>
                <div className="rp-picked-head">
                  <strong>{picked.agent.parentId ? picked.agent.role : t("Main agent")}</strong>
                  <span>·</span>
                  <span>{fmtOffset(ms(picked.step.at) - t0)}</span>
                  <span>·</span>
                  <span>{kindLabel(picked.step.kind)}</span>
                  {picked.step.isError && <span className="rp-err-badge">{t("Error")}</span>}
                  <button type="button" className="lv-btn rp-x" onClick={() => setPicked(null)} title={t("Close")} aria-label={t("Close")}>
                    <Icon name="x" size={11} />
                  </button>
                </div>
                <pre className="rp-picked-text">{picked.step.label}</pre>
              </div>
            )}
            <div className="rp-cols">
              <section>
                <h3>{t("At")} {fmtOffset(displayCursor)}</h3>
                {activity.length === 0 && <div className="lv-muted">{t("Nothing happened yet.")}</div>}
                {activity.map(({ a, depth, last, active }) => (
                  <div key={a.id} className={`rp-act ${active ? "" : "idle"} ${last!.isError ? "err" : ""}`} style={{ paddingLeft: depth * 12 }}>
                    <span className={`rp-kind ${last!.isError ? "err" : last!.kind}`} />
                    <span className="rp-act-role">{a.parentId ? a.role : t("Main agent")}</span>
                    {last!.isError && <span className="rp-err-badge">{t("Error")}</span>}
                    <span className="rp-act-text" title={last!.label}>{last!.label}</span>
                  </div>
                ))}
              </section>
              <section>
                <h3>
                  {t("Files touched")}
                  {fileTrace.before.length > 0 && <span className="rp-sec-count"> ({fileTrace.before.length})</span>}
                </h3>
                {fileTrace.before.length === 0 && <div className="lv-muted">{t("No files touched yet.")}</div>}
                {fileTrace.before.length > 0 && (
                  <ul className="rp-file-list">
                    {fileTrace.before.map((entry) => (
                      <li key={entry.path} className="rp-file-row">
                        <span className={`rp-fop ${entry.op}`} title={entry.op === "write" ? t("Write") : t("Read")}>
                          {entry.op === "write" ? "W" : "R"}
                        </span>
                        {allowOpenFiles ? (
                          <button
                            type="button"
                            className="rp-file-btn"
                            onClick={() => send({ type: "openFile", path: entry.path })}
                            title={`${entry.path} · ${entry.agentRole}`}
                          >
                            <PathLabel path={entry.path} />
                          </button>
                        ) : (
                          <span className="rp-file-text" title={`${entry.path} · ${entry.agentRole}`}><PathLabel path={entry.path} /></span>
                        )}
                        {entry.count > 1 && <span className="rp-file-count lv-muted">×{entry.count}</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {fileTrace.afterCount > 0 && (
                  <div className="rp-files-later lv-muted">{t("+{0} later", fileTrace.afterCount)}</div>
                )}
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
              <span><i className="rp-kind err" /> {t("Error")}</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function kindLabel(k: ReplayStep["kind"]): string {
  switch (k) {
    case "tool": return t("Tool");
    case "text": return t("Answer");
    case "result": return t("Result");
    case "message": return t("Message");
    default: return t("System");
  }
}
