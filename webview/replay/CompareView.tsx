// A/B Session Comparison view inside the Swarm Replay webview (browser-pure, offline-safe).
import type { ReplayData, ReplaySessionChoice } from "../../src/shared/protocol";
import type { BetterSide, MetricDelta, RunComparison } from "../../src/shared/runCompare";
import { getLocale, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";

export interface CompareViewProps {
  runA: ReplayData;
  runB: ReplayData | null;
  comparison: RunComparison | null;
  sessions: ReplaySessionChoice[];
  selectedSessionId?: string;
  loading: boolean;
  error: string | null;
  standalone: boolean;
  canOpenFiles?: boolean;
  onSelectSession: (sessionId: string) => void;
  onOpenFile: (path: string) => void;
}

type DeltaUnit = "int" | "duration" | "pp" | "pct" | "usd";

function fmtInt(n: number | undefined, locale: string): string {
  if (n === undefined || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString(locale);
}

function fmtCompact(n: number | undefined, locale: string): string {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return "0";
  if (n >= 999_500) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return Math.round(n).toLocaleString(locale);
}

function fmtRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1).replace(/\.0$/, "")}%`;
}

function fmtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function fmtChoiceDate(iso: string | undefined, locale: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString(locale, { month: "short", day: "numeric" });
}

function betterHint(side: BetterSide): string | undefined {
  if (side === "b") return t("B is better");
  if (side === "a") return t("A is better");
  if (side === "tie") return t("Tie");
  return undefined;
}

function formatDeltaBadge(
  d: MetricDelta,
  unit: DeltaUnit,
  locale: string,
): { text: string; tone: "good" | "worse" | "neutral"; title?: string } {
  const tone: "good" | "worse" | "neutral" = d.better === "b" ? "good" : d.better === "a" ? "worse" : "neutral";
  const title = betterHint(d.better);

  if (d.delta === null || !Number.isFinite(d.delta)) {
    return { text: "—", tone: "neutral", title };
  }

  if (unit === "pp") {
    if (Math.abs(d.delta) < 0.05) return { text: "0 pp", tone, title };
    const sign = d.delta > 0 ? "+" : "";
    return { text: `${sign}${d.delta.toFixed(1).replace(/\.0$/, "")} pp`, tone, title };
  }

  const abs = Math.abs(d.delta);
  const sign = d.delta > 0 ? "+" : d.delta < 0 ? "-" : "";
  let main = "";
  if (unit === "int") {
    main = Math.round(abs) === 0 ? "0" : `${sign}${Math.round(abs).toLocaleString(locale)}`;
  } else if (unit === "duration") {
    main = abs < 1 ? "0s" : `${sign}${fmtDuration(abs)}`;
  } else if (unit === "pct") {
    main = abs < 0.05 ? "0%" : `${sign}${abs.toFixed(1).replace(/\.0$/, "")}%`;
  } else {
    main = abs < 0.005 ? "$0.00" : `${sign}$${abs.toFixed(2)}`;
  }

  if (d.deltaPct !== null && Number.isFinite(d.deltaPct) && abs > 1e-9) {
    const pAbs = Math.abs(d.deltaPct);
    const roundedPct = pAbs < 0.05 ? 0 : pAbs >= 10 ? Math.round(d.deltaPct) : Number(d.deltaPct.toFixed(1));
    const pSign = roundedPct > 0 ? "+" : "";
    const pctNum = roundedPct === 0 ? "0" : pAbs >= 10 ? String(roundedPct) : roundedPct.toFixed(1).replace(/\.0$/, "");
    const pctText = `${pSign}${pctNum}%`;
    return { text: `${pctText} (${main})`, tone, title };
  }

  return { text: main, tone, title };
}

export function CompareView({
  runA,
  runB,
  comparison,
  sessions,
  selectedSessionId,
  loading,
  error,
  standalone,
  canOpenFiles = true,
  onSelectSession,
  onOpenFile,
}: CompareViewProps) {
  const locale = getLocale();
  const choices = sessions.filter((s) => s.sessionId !== runA.sessionId);
  const selectedId = selectedSessionId ?? runB?.sessionId ?? "";
  const hasSelectedInChoices = selectedId !== "" && choices.some((s) => s.sessionId === selectedId);
  const allowOpenFiles = !standalone && canOpenFiles;

  return (
    <div className="cmp-wrap">
      <div className="cmp-picker">
        <div className="cmp-run-chip">
          <span className="cmp-run-tag a">A</span>
          <span className="cmp-run-title" title={runA.title}>{runA.title}</span>
        </div>
        <span className="cmp-vs lv-muted">{t("vs.")}</span>
        <div className="cmp-run-chip cmp-run-b">
          <span className="cmp-run-tag b">B</span>
          {standalone ? (
            <span className="cmp-run-title" title={runB?.title ?? ""}>{runB?.title ?? "—"}</span>
          ) : choices.length === 0 && !runB ? (
            <span className="lv-muted cmp-no-choices">{t("No other sessions available.")}</span>
          ) : (
            <select
              className="cmp-select"
              value={selectedId}
              disabled={loading}
              aria-label={t("Select comparison session")}
              onChange={(e) => {
                const nextId = e.target.value;
                if (nextId) onSelectSession(nextId);
              }}
            >
              {!selectedId && <option value="">{t("Choose a session to compare…")}</option>}
              {selectedId && !hasSelectedInChoices && runB && runB.sessionId === selectedId && (
                <option value={runB.sessionId}>{runB.title}</option>
              )}
              {choices.map((s) => {
                const dt = fmtChoiceDate(s.updatedAt, locale);
                return (
                  <option key={s.sessionId} value={s.sessionId}>
                    {dt ? `${s.title} · ${dt}` : s.title}
                  </option>
                );
              })}
            </select>
          )}
          {loading && (
            <span className="cmp-loading lv-muted">
              <span className="lv-dot run" />
              <span>{t("Loading…")}</span>
            </span>
          )}
        </div>
      </div>

      {error && !loading && (
        <div className="cmp-state err" role="alert">
          <Icon name="warn" size={15} />
          <span>{error}</span>
        </div>
      )}

      {!comparison && loading && (
        <div className="cmp-state" aria-busy="true">
          <span className="lv-dot run" />
          <span className="lv-muted">{t("Loading comparison…")}</span>
        </div>
      )}

      {!comparison && !loading && !error && (
        <div className="cmp-state">
          <Icon name="diff" size={18} />
          <span className="lv-muted">
            {choices.length === 0
              ? t("No other recorded sessions found yet. Run another session to compare metrics and edited files.")
              : t("Select a second session above to compare tokens, cache hit rate, duration, and edited files.")}
          </span>
        </div>
      )}

      {comparison && (
        <div className={`cmp-body ${loading ? "is-loading" : ""}`}>
          <CompareKpiSection cmp={comparison} locale={locale} />
          <CompareBurnCurve cmp={comparison} locale={locale} />
          <CompareFileDiff cmp={comparison} allowOpenFiles={allowOpenFiles} onOpenFile={onOpenFile} />
        </div>
      )}
    </div>
  );
}

interface KpiRowDef {
  key: string;
  label: string;
  valA: string;
  valB: string;
  delta: MetricDelta;
  unit: DeltaUnit;
}

function CompareKpiSection({ cmp, locale }: { cmp: RunComparison; locale: string }) {
  const rows: KpiRowDef[] = [
    {
      key: "totalTokens",
      label: t("Total tokens"),
      valA: fmtInt(cmp.a.totalTokens, locale),
      valB: fmtInt(cmp.b.totalTokens, locale),
      delta: cmp.deltas.totalTokens,
      unit: "int",
    },
    {
      key: "inputTokens",
      label: t("Uncached input"),
      valA: fmtInt(cmp.a.inputTokens, locale),
      valB: fmtInt(cmp.b.inputTokens, locale),
      delta: cmp.deltas.inputTokens,
      unit: "int",
    },
    {
      key: "outputTokens",
      label: t("Output"),
      valA: fmtInt(cmp.a.outputTokens, locale),
      valB: fmtInt(cmp.b.outputTokens, locale),
      delta: cmp.deltas.outputTokens,
      unit: "int",
    },
    {
      key: "cacheHitRate",
      label: t("Cache hit rate"),
      valA: fmtRate(cmp.a.cacheHitRate),
      valB: fmtRate(cmp.b.cacheHitRate),
      delta: cmp.deltas.cacheHitRate,
      unit: "pp",
    },
    {
      key: "durationMs",
      label: t("Duration"),
      valA: fmtDuration(cmp.a.durationMs),
      valB: fmtDuration(cmp.b.durationMs),
      delta: cmp.deltas.durationMs,
      unit: "duration",
    },
    {
      key: "subagentCount",
      label: t("Subagents"),
      valA: fmtInt(cmp.a.subagentCount, locale),
      valB: fmtInt(cmp.b.subagentCount, locale),
      delta: cmp.deltas.subagentCount,
      unit: "int",
    },
    {
      key: "toolCalls",
      label: t("Tool calls"),
      valA: fmtInt(cmp.a.toolCalls, locale),
      valB: fmtInt(cmp.b.toolCalls, locale),
      delta: cmp.deltas.toolCalls,
      unit: "int",
    },
    {
      key: "errorCount",
      label: t("Errors"),
      valA: fmtInt(cmp.a.errorCount, locale),
      valB: fmtInt(cmp.b.errorCount, locale),
      delta: cmp.deltas.errorCount,
      unit: "int",
    },
    {
      key: "editedFiles",
      label: t("Edited files"),
      valA: fmtInt(cmp.a.editedFiles.length, locale),
      valB: fmtInt(cmp.b.editedFiles.length, locale),
      delta: cmp.deltas.editedFiles,
      unit: "int",
    },
  ];

  if (cmp.a.weeklyQuotaPct !== undefined || cmp.b.weeklyQuotaPct !== undefined) {
    rows.push({
      key: "weeklyQuotaPct",
      label: t("Weekly quota %"),
      valA: cmp.a.weeklyQuotaPct !== undefined && Number.isFinite(cmp.a.weeklyQuotaPct) ? `${cmp.a.weeklyQuotaPct.toFixed(1)}%` : "—",
      valB: cmp.b.weeklyQuotaPct !== undefined && Number.isFinite(cmp.b.weeklyQuotaPct) ? `${cmp.b.weeklyQuotaPct.toFixed(1)}%` : "—",
      delta: cmp.deltas.weeklyQuotaPct,
      unit: "pct",
    });
  }

  if (cmp.a.reserveUsd !== undefined || cmp.b.reserveUsd !== undefined) {
    rows.push({
      key: "reserveUsd",
      label: t("Reserve USD"),
      valA: cmp.a.reserveUsd !== undefined && Number.isFinite(cmp.a.reserveUsd) ? `$${cmp.a.reserveUsd.toFixed(2)}` : "—",
      valB: cmp.b.reserveUsd !== undefined && Number.isFinite(cmp.b.reserveUsd) ? `$${cmp.b.reserveUsd.toFixed(2)}` : "—",
      delta: cmp.deltas.reserveUsd,
      unit: "usd",
    });
  }

  return (
    <section className="cmp-card" aria-labelledby="cmp-kpi-heading">
      <div className="cmp-card-head">
        <h2 id="cmp-kpi-heading" className="cmp-card-title">{t("KPI comparison")}</h2>
      </div>
      <div className="cmp-table-wrap" tabIndex={0} role="region" aria-labelledby="cmp-kpi-heading">
        <table className="cmp-table">
          <caption className="visually-hidden">{t("KPI comparison")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("Metric")}</th>
              <th scope="col" className="num">
                <span className="cmp-th-run">
                  <span className="cmp-run-dot a" />
                  <span title={cmp.a.title}>{t("Run A")}</span>
                </span>
              </th>
              <th scope="col" className="num">
                <span className="cmp-th-run">
                  <span className="cmp-run-dot b" />
                  <span title={cmp.b.title}>{t("Run B")}</span>
                </span>
              </th>
              <th scope="col" className="num">{t("Delta")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const badge = formatDeltaBadge(r.delta, r.unit, locale);
              return (
                <tr key={r.key}>
                  <th scope="row">{r.label}</th>
                  <td className="num">{r.valA}</td>
                  <td className="num">{r.valB}</td>
                  <td className="num">
                    <span className={`cmp-delta ${badge.tone}`} title={badge.title}>
                      {badge.text}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CompareBurnCurve({ cmp, locale }: { cmp: RunComparison; locale: string }) {
  const VB_W = 560;
  const VB_H = 152;
  const PAD_L = 46;
  const PAD_R = 14;
  const PAD_T = 12;
  const PAD_B = 24;
  const PLOT_W = VB_W - PAD_L - PAD_R;
  const PLOT_H = VB_H - PAD_T - PAD_B;
  const BASE_Y = PAD_T + PLOT_H;

  const rawMax = Math.max(
    0,
    ...cmp.burnCurves.flatMap((pt) => [
      Number.isFinite(pt.tokensA) ? pt.tokensA : 0,
      Number.isFinite(pt.tokensB) ? pt.tokensB : 0,
    ]),
  );
  const denom = rawMax > 0 ? rawMax : 1;

  const toX = (pct: number) => {
    const safe = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
    return PAD_L + (safe / 100) * PLOT_W;
  };
  const toY = (tok: number) => {
    const safe = Number.isFinite(tok) ? Math.max(0, tok) : 0;
    const ratio = Math.max(0, Math.min(1, safe / denom));
    return PAD_T + PLOT_H - ratio * PLOT_H;
  };

  const ptsA = cmp.burnCurves.map((pt) => `${toX(pt.pct).toFixed(1)},${toY(pt.tokensA).toFixed(1)}`).join(" ");
  const ptsB = cmp.burnCurves.map((pt) => `${toX(pt.pct).toFixed(1)},${toY(pt.tokensB).toFixed(1)}`).join(" ");
  const lastPt = cmp.burnCurves[cmp.burnCurves.length - 1];
  const endX = lastPt ? toX(lastPt.pct) : PAD_L + PLOT_W;
  const endYA = lastPt ? toY(lastPt.tokensA) : BASE_Y;
  const endYB = lastPt ? toY(lastPt.tokensB) : BASE_Y;

  const xTicks = [0, 25, 50, 75, 100];
  const yTicks = [
    { label: rawMax > 0 ? fmtCompact(rawMax, locale) : "", y: PAD_T },
    { label: rawMax > 0 ? fmtCompact(rawMax / 2, locale) : "", y: PAD_T + PLOT_H / 2 },
    { label: "0", y: BASE_Y },
  ];

  return (
    <section className="cmp-card" aria-labelledby="cmp-burn-heading">
      <div className="cmp-card-head">
        <div>
          <h2 id="cmp-burn-heading" className="cmp-card-title">{t("Normalized token burn")}</h2>
          <span className="cmp-burn-sub lv-muted">{t("0% to 100% progress")}</span>
        </div>
        <div className="cmp-legend">
          <span className="cmp-legend-item" title={cmp.a.title}>
            <i className="cmp-run-dot a" />
            <span className="cmp-legend-tag">A</span>
            <span className="cmp-legend-name">{cmp.a.title}</span>
            <span className="lv-mono lv-muted">{fmtCompact(cmp.a.totalTokens, locale)}</span>
          </span>
          <span className="cmp-legend-item" title={cmp.b.title}>
            <i className="cmp-run-dot b" />
            <span className="cmp-legend-tag">B</span>
            <span className="cmp-legend-name">{cmp.b.title}</span>
            <span className="lv-mono lv-muted">{fmtCompact(cmp.b.totalTokens, locale)}</span>
          </span>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${VB_W} ${VB_H}`}
        className="cmp-burn-svg"
        role="img"
        aria-labelledby="cmp-burn-svg-title"
      >
        <title id="cmp-burn-svg-title">{t("Normalized token burn")}</title>
        {yTicks.map((yt, idx) => (
          <g key={idx}>
            <line
              x1={PAD_L}
              x2={PAD_L + PLOT_W}
              y1={yt.y}
              y2={yt.y}
              className={`cmp-burn-grid ${idx === yTicks.length - 1 ? "base" : ""}`}
            />
            {yt.label && (
              <text x={PAD_L - 6} y={yt.y + 3} textAnchor="end" className="cmp-burn-axis">
                {yt.label}
              </text>
            )}
          </g>
        ))}
        {xTicks.map((pct) => {
          const tx = toX(pct);
          return (
            <g key={pct}>
              <line x1={tx} x2={tx} y1={PAD_T} y2={BASE_Y} className="cmp-burn-vgrid" />
              <text
                x={tx}
                y={VB_H - 6}
                textAnchor={pct === 0 ? "start" : pct === 100 ? "end" : "middle"}
                className="cmp-burn-axis"
              >
                {`${pct}%`}
              </text>
            </g>
          );
        })}
        <polyline points={ptsA} className="cmp-burn-line a" />
        <polyline points={ptsB} className="cmp-burn-line b" />
        <circle cx={endX} cy={endYA} r={3.2} className="cmp-burn-dot a">
          <title>{`${cmp.a.title}: ${fmtInt(cmp.a.totalTokens, locale)}`}</title>
        </circle>
        <circle cx={endX} cy={endYB} r={3.2} className="cmp-burn-dot b">
          <title>{`${cmp.b.title}: ${fmtInt(cmp.b.totalTokens, locale)}`}</title>
        </circle>
      </svg>
    </section>
  );
}

function CompareFileDiff({
  cmp,
  allowOpenFiles,
  onOpenFile,
}: {
  cmp: RunComparison;
  allowOpenFiles: boolean;
  onOpenFile: (path: string) => void;
}) {
  const columns: Array<{ key: string; title: string; files: string[] }> = [
    { key: "shared", title: t("Shared ({0})", cmp.fileDiff.shared.length), files: cmp.fileDiff.shared },
    { key: "onlyA", title: t("Only in A ({0})", cmp.fileDiff.onlyA.length), files: cmp.fileDiff.onlyA },
    { key: "onlyB", title: t("Only in B ({0})", cmp.fileDiff.onlyB.length), files: cmp.fileDiff.onlyB },
  ];

  return (
    <section className="cmp-card" aria-labelledby="cmp-files-heading">
      <div className="cmp-card-head">
        <h2 id="cmp-files-heading" className="cmp-card-title">{t("Edited file diff")}</h2>
      </div>
      <div className="cmp-files-grid">
        {columns.map((col) => (
          <div key={col.key} className="cmp-file-col">
            <h3 className="cmp-file-col-title">{col.title}</h3>
            {col.files.length === 0 ? (
              <div className="lv-muted cmp-file-empty">{t("None")}</div>
            ) : (
              <ul className="cmp-file-list">
                {col.files.map((filePath) => (
                  <li key={filePath} className="cmp-file-item">
                    {allowOpenFiles ? (
                      <button
                        type="button"
                        className="rp-file-btn"
                        onClick={() => onOpenFile(filePath)}
                        title={t("Click to open in editor")}
                      >
                        <span className="rp-file-path">{filePath}</span>
                      </button>
                    ) : (
                      <span className="rp-file-text" title={filePath}>{filePath}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
