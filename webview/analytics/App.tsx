// Usage Analytics & Active Quota Firewall dashboard webview (browser-safe, zero telemetry).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AnalyticsRange,
  AnalyticsSummary,
  AnalyticsTip,
  DailyPoint,
} from "../../src/shared/analytics";
import type {
  AnalyticsToHost,
  FirewallStatus,
  HostToAnalytics,
} from "../../src/shared/protocol";
import { onHostMessage, post } from "../shared/vscode";
import { getLocale, setLocale, t } from "../shared/i18n";
import { fmtPct, fmtTokens, fmtUsd } from "../shared/format";
import { Icon } from "../shared/Icon";

const send = (m: AnalyticsToHost) => post(m);

const RANGE_IDS: AnalyticsRange[] = ["today", "7d", "30d", "all"];

function rangeLabel(id: AnalyticsRange): string {
  switch (id) {
    case "today": return t("Today");
    case "7d": return t("7 days");
    case "30d": return t("30 days");
    case "all": return t("All time");
  }
}

type ChartMetric = "quota" | "tokens";

function parseLocalDate(dateKey: string): Date | null {
  const parts = dateKey.split("-");
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  return new Date(y, m - 1, d);
}

function formatShortDate(dateKey: string, locale: string): string {
  const d = parseLocalDate(dateKey);
  if (!d) return dateKey;
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(d);
}

function windowLabel(w: string): string {
  if (w === "5h") return t("5 hours");
  if (w === "weekly") return t("Weekly");
  return w;
}

function shouldShowTick(index: number, total: number, width: number): boolean {
  const fits = width > 0 ? Math.max(2, Math.floor(width / 58)) : 8;
  if (total <= 1 || total <= Math.min(8, fits)) return true;
  const step = Math.max(1, Math.ceil(total / Math.min(width > 1000 ? 16 : 8, fits)));
  if (index === 0 || index === total - 1) return true;
  return index % step === 0 && total - 1 - index >= step;
}

function tipContent(
  tip: AnalyticsTip,
  locale: string,
): { title: string; detail: string; ctaLabel: string; icon: string; action: () => void } {
  switch (tip.kind) {
    case "expensive_role": {
      const role = String(tip.params.role ?? "");
      const sharePct = String(tip.params.sharePct ?? 0);
      const model = String(tip.params.model ?? "");
      return {
        title: t("Subagent \"{0}\" uses {1}% of subagent tokens", role, sharePct),
        detail: t("Top model: {0}. Consider switching this role to Flash or Flash Lite in Agent Studio.", model),
        ctaLabel: t("Open Agent Studio"),
        icon: "users",
        action: () => send({ type: "openStudio" }),
      };
    }
    case "repeated_loops": {
      const count = String(tip.params.count ?? 0);
      return {
        title: t("Quota Firewall stopped {0} agent loops", count),
        detail: t("Tighten watchdog sensitivity to catch loops earlier and preserve weekly quota."),
        ctaLabel: t("Configure Firewall"),
        icon: "shield",
        action: () => send({ type: "openSettings", query: "levity.watchdog" }),
      };
    }
    case "low_cache": {
      const avgTokens = fmtTokens(Number(tip.params.avgTokens ?? 0), locale);
      const cachePct = String(tip.params.cachePct ?? 0);
      return {
        title: t("Low cache hit rate ({0}%) on large turns", cachePct),
        detail: t("Average {0} tokens per turn. Compact long chats with /compact or review settings.", avgTokens),
        ctaLabel: t("Open settings"),
        icon: "gear",
        action: () => send({ type: "openSettings", query: "levity" }),
      };
    }
    case "high_reserve": {
      const usd = fmtUsd(Number(tip.params.usd ?? 0));
      return {
        title: t("Estimated Gemini Reserve usage reached {0}", usd),
        detail: t("Adjust your Reserve stop limit in the sidebar or offload quick questions via Gemini clipboard handoff."),
        ctaLabel: t("Open settings"),
        icon: "gear",
        action: () => send({ type: "openSettings", query: "levity.quotaFallback" }),
      };
    }
  }
}

export function App() {
  const [locale, setLocaleState] = useState(() => getLocale());
  const [summary, setSummary] = useState<AnalyticsSummary | null>(null);
  const [firewall, setFirewall] = useState<FirewallStatus | null>(null);
  const [range, setRange] = useState<AnalyticsRange>("7d");
  const [chartMetric, setChartMetric] = useState<ChartMetric>("quota");
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);

  useEffect(() => {
    const off = onHostMessage<HostToAnalytics>((m) => {
      if (m.type === "init") {
        setLocale(m.locale);
        setLocaleState(m.locale);
      } else if (m.type === "data") {
        setSummary(m.summary);
        setFirewall(m.firewall);
        setRange(m.summary.range);
      }
    });
    send({ type: "ready" });
    return off;
  }, []);

  const selectRange = (next: AnalyticsRange) => {
    setRange(next);
    setHoveredDate(null);
    send({ type: "setRange", range: next });
  };

  // „Leer“ heißt nur im Gesamtzeitraum, dass es gar keine Daten gibt
  const nothingEver = !!summary && summary.range === "all" && summary.turnCount === 0 && summary.savings.total === 0;
  const isEmpty = !summary || (summary.turnCount === 0 && summary.savings.total === 0);

  const primaryQuota = useMemo(() => {
    if (!summary || summary.quotaByWindow.length === 0) return undefined;
    return summary.quotaByWindow.find((q) => q.window === "weekly") ?? summary.quotaByWindow[0];
  }, [summary]);

  const maxRoleTokens = useMemo(() => {
    if (!summary || summary.byRole.length === 0) return 1;
    return Math.max(1, ...summary.byRole.map((r) => r.tokens));
  }, [summary]);

  const totalRoleTokens = useMemo(() => {
    if (!summary || summary.byRole.length === 0) return 0;
    return summary.byRole.reduce((sum, r) => sum + r.tokens, 0);
  }, [summary]);

  const activeDay = useMemo<DailyPoint | undefined>(() => {
    if (!summary || !hoveredDate) return undefined;
    return summary.daily.find((d) => d.date === hoveredDate);
  }, [summary, hoveredDate]);

  return (
    <div className="an">
      <header className="an-head">
        <div className="an-title-wrap">
          <h1>
            <Icon name="chart" size={16} />
            <span>{t("Usage Analytics")}</span>
          </h1>
          <span className="lv-pill an-local-pill">
            <Icon name="shield" size={11} />
            <span>{t("Zero telemetry · 100% local")}</span>
          </span>
        </div>

        <div className="an-head-controls">
          <div className="an-seg" role="group" aria-label={t("Time range")}>
            {RANGE_IDS.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={range === id}
                onClick={() => selectRange(id)}
              >
                {rangeLabel(id)}
              </button>
            ))}
          </div>

          <div className="an-actions">
            <button
              type="button"
              className="lv-btn secondary"
              aria-label={t("Export CSV")}
              title={`${t("Export CSV")} – ${t("all recorded data")}`}
              onClick={() => send({ type: "export", format: "csv" })}
            >
              <Icon name="download" size={13} />
              <span>CSV</span>
            </button>
            <button
              type="button"
              className="lv-btn secondary"
              aria-label={t("Export JSON")}
              title={`${t("Export JSON")} – ${t("all recorded data")}`}
              onClick={() => send({ type: "export", format: "json" })}
            >
              <Icon name="download" size={13} />
              <span>JSON</span>
            </button>
            <button
              type="button"
              className="lv-btn secondary an-clear-btn"
              disabled={!summary || nothingEver}
              aria-label={t("Clear")}
              title={t("Clear local analytics")}
              onClick={() => send({ type: "clear" })}
            >
              <Icon name="trash" size={13} />
              <span>{t("Clear")}</span>
            </button>
          </div>
        </div>
      </header>

      <main className="an-main">
        {firewall && <FirewallStrip firewall={firewall} />}

        {!summary ? (
          <section className="an-card an-loading" aria-busy="true">
            <span className="lv-muted">{t("Loading analytics…")}</span>
          </section>
        ) : isEmpty ? (
          <section className="an-card an-empty" aria-labelledby="an-empty-title">
            <div className="an-empty-icon" aria-hidden="true">
              <Icon name="chart" size={22} />
            </div>
            <h2 id="an-empty-title">{range === "all" ? t("No local usage recorded yet") : t("No usage in this period")}</h2>
            <p className="lv-muted">
              {t(
                "Levity records turn counts, token totals, quota deltas, and Quota Firewall savings locally as you chat. Zero telemetry is sent and prompts are never stored.",
              )}
            </p>
            <div className="an-empty-actions">
              <button
                type="button"
                className={`lv-btn ${range === "all" ? "primary" : "secondary"}`}
                onClick={() => send({ type: "openSettings", query: "levity.watchdog" })}
              >
                <Icon name="shield" size={13} />
                <span>{t("Configure Firewall")}</span>
              </button>
              {range !== "all" && (
                <button type="button" className="lv-btn primary" onClick={() => selectRange("all")}>
                  <span>{t("View all time")}</span>
                </button>
              )}
            </div>
          </section>
        ) : (
          <>
            <section className="an-kpis" aria-label={t("Key metrics")}>
              <article className="an-card an-kpi">
                <div className="an-kpi-label" title={t("Sum of all answers in the selected period – can exceed 100 % over several weeks.")}>{t("Quota used")} · {rangeLabel(range)}</div>
                <div className="an-kpi-value">{primaryQuota ? fmtPct(primaryQuota.usedPct) : "0%"}</div>
                <div className="an-kpi-sub">
                  {primaryQuota
                    ? `${primaryQuota.group} · ${windowLabel(primaryQuota.window)} · ${t("{0} turns", summary.turnCount.toLocaleString(locale))}`
                    : t("{0} turns", summary.turnCount.toLocaleString(locale))}
                </div>
                {summary.quotaByWindow.length > 1 && (
                  <div className="an-kpi-chips">
                    {summary.quotaByWindow.slice(0, 4).map((q) => (
                      <span key={`${q.group}\0${q.window}`} className="lv-pill">
                        {q.group} · {windowLabel(q.window)} {fmtPct(q.usedPct)}
                      </span>
                    ))}
                  </div>
                )}
              </article>

              <article className="an-card an-kpi">
                <div className="an-kpi-label">{t("Tokens & cache")}</div>
                <div className="an-kpi-value" title={summary.totalTokens.toLocaleString(locale)}>
                  {fmtTokens(summary.totalTokens, locale)}
                </div>
                <div className="an-kpi-sub">
                  {t("{0}% cache hit rate", Math.round(summary.cacheHitRate * 100))}
                </div>
              </article>

              <article className="an-card an-kpi">
                <div className="an-kpi-label an-kpi-label-row">
                  <span>{t("Est. Reserve API cost")}</span>
                  <span
                    className="an-info-icon"
                    title={t("Approximate estimate based on public Gemini API rates. Actual billing comes from Google Cloud.")}
                  >
                    <Icon name="info" size={12} />
                  </span>
                </div>
                <div
                  className="an-kpi-value"
                  title={t("Approximate estimate based on public Gemini API rates. Actual billing comes from Google Cloud.")}
                >
                  {fmtUsd(summary.reserveUsd)}
                </div>
                <div className="an-kpi-sub">
                  {t("{0} Reserve turns", summary.reserveTurns.toLocaleString(locale))}
                </div>
              </article>

              <article className="an-card an-kpi">
                <div className="an-kpi-label">{t("Saved by Levity")}</div>
                <div className="an-kpi-value">{summary.savings.total.toLocaleString(locale)}</div>
                <div className="an-kpi-sub">{t("interventions")}</div>
                {summary.savings.total > 0 && <SavingsChips savings={summary.savings} locale={locale} />}
              </article>
            </section>

            {summary.tips.length > 0 && (
              <section className="an-section" aria-labelledby="an-tips-heading">
                <h2 id="an-tips-heading" className="an-sec-title">
                  <Icon name="sparkles" size={13} />
                  <span>{t("Savings tips")}</span>
                </h2>
                <ul className="an-tips">
                  {summary.tips.map((tip) => {
                    const c = tipContent(tip, locale);
                    return (
                      <li key={tip.id} className="an-card an-tip">
                        <div className="an-tip-body">
                          <div className="an-tip-title">{c.title}</div>
                          <div className="an-tip-detail lv-muted">{c.detail}</div>
                        </div>
                        <button type="button" className="lv-btn secondary an-tip-cta" onClick={c.action}>
                          <Icon name={c.icon} size={12} />
                          <span>{c.ctaLabel}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            <CacheHealthCard cacheHealth={summary.cacheHealth} locale={locale} />

            <DailyChartCard
              daily={summary.daily}
              metric={chartMetric}
              onMetricChange={setChartMetric}
              locale={locale}
              activeDay={activeDay}
              onHoverDate={setHoveredDate}
            />

            <div className="an-tables">
              <section className="an-card an-table-card">
                <h2 id="an-model-heading" className="an-card-title">{t("By model")}</h2>
                <div className="an-table-wrap" tabIndex={0} role="region" aria-labelledby="an-model-heading">
                  {summary.byModel.length === 0 ? (
                    <p className="lv-muted an-table-empty">{t("No data in this range.")}</p>
                  ) : (
                    <table>
                      <caption className="visually-hidden">{t("By model")}</caption>
                      <thead>
                        <tr>
                          <th scope="col">{t("Model")}</th>
                          <th scope="col" className="num">{t("Turns")}</th>
                          <th scope="col" className="num">{t("Tokens")}</th>
                          <th scope="col" className="num">{t("Weekly %")}</th>
                          <th scope="col" className="num">{t("Est. Reserve $")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.byModel.map((m) => (
                          <tr key={m.model}>
                            <th scope="row" className="an-cell-name" title={m.model}>
                              {m.model === "unknown" ? t("Unknown") : m.model}
                            </th>
                            <td className="num">{m.turns.toLocaleString(locale)}</td>
                            <td className="num" title={m.tokens.toLocaleString(locale)}>
                              {fmtTokens(m.tokens, locale)}
                            </td>
                            <td className="num">{fmtPct(m.weeklyQuotaPct)}</td>
                            <td className="num">{m.reserveUsd > 0 ? fmtUsd(m.reserveUsd) : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>

              <section className="an-card an-table-card">
                <h2 id="an-role-heading" className="an-card-title">{t("By subagent role")}</h2>
                <div className="an-table-wrap" tabIndex={0} role="region" aria-labelledby="an-role-heading">
                  {summary.byRole.length === 0 ? (
                    <p className="lv-muted an-table-empty">{t("No data in this range.")}</p>
                  ) : (
                    <table>
                      <caption className="visually-hidden">{t("By subagent role")}</caption>
                      <thead>
                        <tr>
                          <th scope="col">{t("Role")}</th>
                          <th scope="col">{t("Top model")}</th>
                          <th scope="col" className="num">{t("Turns")}</th>
                          <th scope="col" className="num">{t("Tokens")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.byRole.map((r) => {
                          const barPct = Math.round((r.tokens / maxRoleTokens) * 100);
                          const sharePct = totalRoleTokens > 0 ? Math.round((r.tokens / totalRoleTokens) * 100) : 0;
                          const displayRole = r.role === "Main agent" ? t("Main agent") : r.role;
                          return (
                            <tr key={r.role}>
                              <th scope="row" className="an-cell-role">
                                <span className="an-role-wrap">
                                  <span className="an-role-name" title={displayRole}>{displayRole}</span>
                                  <span className={`lv-pill an-role-badge ${r.main ? "main" : "sub"}`}>
                                    {r.main ? t("Main") : t("Subagent")}
                                  </span>
                                </span>
                              </th>
                              <td className="an-cell-name lv-muted" title={r.topModel}>
                                {r.topModel ?? "—"}
                              </td>
                              <td className="num">{r.turns.toLocaleString(locale)}</td>
                              <td className="num an-cell-share">
                                <div className="an-share-wrap" title={`${r.tokens.toLocaleString(locale)} (${fmtPct(sharePct)})`}>
                                  <span>{fmtTokens(r.tokens, locale)}</span>
                                  <span className="an-share-track" aria-hidden="true">
                                    <span
                                      className={`an-share-fill ${r.main ? "main" : ""}`}
                                      style={{ width: `${Math.max(r.tokens > 0 ? 4 : 0, barPct)}%` }}
                                    />
                                  </span>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>

              <section className="an-card an-table-card">
                <h2 id="an-proj-heading" className="an-card-title">{t("By project")}</h2>
                <div className="an-table-wrap" tabIndex={0} role="region" aria-labelledby="an-proj-heading">
                  {summary.byWorkspace.length === 0 ? (
                    <p className="lv-muted an-table-empty">{t("No workspace folder recorded in this range.")}</p>
                  ) : (
                    <table>
                      <caption className="visually-hidden">{t("By project")}</caption>
                      <thead>
                        <tr>
                          <th scope="col">{t("Workspace")}</th>
                          <th scope="col" className="num">{t("Turns")}</th>
                          <th scope="col" className="num">{t("Tokens")}</th>
                          <th scope="col" className="num">{t("Weekly %")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.byWorkspace.map((w) => (
                          <tr key={w.workspace}>
                            <th scope="row" className="an-cell-name" title={w.workspace}>{w.workspace}</th>
                            <td className="num">{w.turns.toLocaleString(locale)}</td>
                            <td className="num" title={w.tokens.toLocaleString(locale)}>
                              {fmtTokens(w.tokens, locale)}
                            </td>
                            <td className="num">{fmtPct(w.weeklyQuotaPct)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>
            </div>
          </>
        )}
      </main>
    </div>
  );
}

function FirewallStrip({ firewall }: { firewall: FirewallStatus }) {
  const wdDot = !firewall.watchdogEnabled ? "" : firewall.watchdogAction === "warn" ? "warn" : "ok";
  const wdAction = firewall.watchdogAction === "autoStopLoops"
    ? t("Auto-stop loops")
    : firewall.watchdogAction === "autoStopAll"
      ? t("Auto-stop all")
      : t("Warn only");
  const wdSens = firewall.watchdogSensitivity === "strict"
    ? t("Strict")
    : firewall.watchdogSensitivity === "relaxed"
      ? t("Relaxed")
      : t("Balanced");

  const budgetDot = firewall.answerBudget <= 0 ? "" : firewall.answerBudgetAction === "autoStop" ? "ok" : "warn";
  const dailyExceeded = firewall.dailyQuotaLimit > 0 && firewall.dailyQuotaUsedPct >= firewall.dailyQuotaLimit;
  const dailyNear = firewall.dailyQuotaLimit > 0 && !dailyExceeded && firewall.dailyQuotaUsedPct >= firewall.dailyQuotaLimit * 0.85;
  const dailyDot = firewall.dailyQuotaLimit <= 0 ? "" : dailyExceeded ? "err" : dailyNear ? "warn" : "ok";

  return (
    <section className="an-firewall" aria-labelledby="an-fw-heading">
      <div className="an-fw-left">
        <div className="an-fw-label">
          <Icon name="shield" size={14} />
          <span id="an-fw-heading">{t("Quota Firewall")}</span>
        </div>
        <div className="an-fw-pills">
          <span className="lv-pill an-fw-pill">
            <span className={`lv-dot ${wdDot}`} />
            <span>
              {firewall.watchdogEnabled
                ? `${t("Watchdog")}: ${wdAction} · ${wdSens}`
                : `${t("Watchdog")}: ${t("Off")}`}
            </span>
          </span>
          <span className="lv-pill an-fw-pill">
            <span className={`lv-dot ${budgetDot}`} />
            <span>
              {firewall.answerBudget > 0
                ? `${t("Answer budget")}: ${fmtPct(firewall.answerBudget)} · ${firewall.answerBudgetAction === "autoStop" ? t("Auto-stop") : t("Warn")}`
                : `${t("Answer budget")}: ${t("Off")}`}
            </span>
          </span>
          <span className={`lv-pill an-fw-pill ${dailyExceeded ? "is-err" : dailyNear ? "is-warn" : ""}`}>
            <span className={`lv-dot ${dailyDot}`} />
            <span>
              {firewall.dailyQuotaLimit > 0
                ? `${t("Daily limit")}: ${fmtPct(firewall.dailyQuotaUsedPct)} / ${fmtPct(firewall.dailyQuotaLimit)} ${t("today")}${dailyExceeded ? ` · ${t("exceeded")}` : ""}`
                : `${t("Daily limit")}: ${t("Off")}`}
            </span>
          </span>
        </div>
      </div>

      <button
        type="button"
        className="lv-btn secondary an-fw-cta"
        onClick={() => send({ type: "openSettings", query: "levity.watchdog" })}
      >
        <Icon name="gear" size={13} />
        <span>{t("Configure Firewall")}</span>
      </button>
    </section>
  );
}

function SavingsChips({ savings, locale }: { savings: AnalyticsSummary["savings"]; locale: string }) {
  const stops = savings.watchdogStops + savings.budgetStops;
  return (
    <div className="an-kpi-chips">
      {stops > 0 && <span className="lv-pill">{t("{0} loops/budgets stopped", stops)}</span>}
      {savings.modelDowngrades > 0 && <span className="lv-pill">{t("{0} downgrades", savings.modelDowngrades)}</span>}
      {savings.quotaFallbacks > 0 && <span className="lv-pill">{t("{0} fallbacks", savings.quotaFallbacks)}</span>}
      {savings.geminiHandoffs > 0 && (
        <span
          className="lv-pill"
          title={t("Copied to Gemini (Web) vs. answers pasted back into Levity")}
        >
          {t("{0} Gemini (Web) copied · {1} answered", savings.geminiHandoffs, savings.geminiHandoffsAnswered ?? 0)}
        </span>
      )}
    </div>
  );
}

function CacheHealthCard({
  cacheHealth,
  locale,
}: {
  cacheHealth: AnalyticsSummary["cacheHealth"];
  locale: string;
}) {
  const totalIn = cacheHealth.cachedTokens + cacheHealth.uncachedInputTokens;
  const hitPct = totalIn > 0 ? Math.round((cacheHealth.cachedTokens / totalIn) * 100) : 0;
  return (
    <section className="an-card an-cache-card" aria-labelledby="an-cache-heading">
      <div className="an-cache-head">
        <div className="an-cache-title-wrap">
          <Icon name="bolt" size={14} />
          <h2 id="an-cache-heading" className="an-card-title">{t("Prompt Cache Health & Diagnostics")}</h2>
        </div>
        {totalIn > 0 && (
          <span className={`lv-pill an-cache-rate ${hitPct >= 50 ? "is-ok" : hitPct >= 20 ? "" : "is-warn"}`}>
            {t("{0}% cache hit rate", String(hitPct))}
          </span>
        )}
      </div>
      {totalIn === 0 ? (
        <p className="lv-muted an-table-empty">{t("No input/cache token telemetry recorded in this range yet.")}</p>
      ) : (
        <>
          <div className="an-cache-bar-wrap">
            <div className="an-cache-bar" role="img" aria-label={t("{0}% cache hit rate", String(hitPct))}>
              <span className="an-cache-bar-hit" style={{ width: `${hitPct}%` }} />
            </div>
            <div className="an-cache-bar-meta">
              <span>{t("Cached input")}: <strong>{fmtTokens(cacheHealth.cachedTokens, locale)}</strong></span>
              <span className="lv-muted">{t("Uncached input")}: <strong>{fmtTokens(cacheHealth.uncachedInputTokens, locale)}</strong></span>
            </div>
          </div>
          <div className="an-cache-causes">
            <span className={`lv-pill ${cacheHealth.misses > 0 ? "is-warn" : ""}`}>
              {t("{0} cache misses", cacheHealth.misses.toLocaleString(locale))}
            </span>
            <span className="lv-pill">{t("Idle > 5 min")}: {cacheHealth.missesByReason.idleGap.toLocaleString(locale)}</span>
            <span className="lv-pill">{t("Model switch")}: {cacheHealth.missesByReason.modelSwitch.toLocaleString(locale)}</span>
            <span className="lv-pill">{t("Upstream / context")}: {cacheHealth.missesByReason.upstream.toLocaleString(locale)}</span>
          </div>
          <p className="lv-muted an-cache-note">
            {t("Pauses over 5 minutes or switching models mid-chat invalidate ephemeral prompt caches. Use /compact on long chats before resuming.")}
          </p>
        </>
      )}
    </section>
  );
}

function DailyChartCard({
  daily,
  metric,
  onMetricChange,
  locale,
  activeDay,
  onHoverDate,
}: {
  daily: DailyPoint[];
  metric: ChartMetric;
  onMetricChange: (m: ChartMetric) => void;
  locale: string;
  activeDay: DailyPoint | undefined;
  onHoverDate: (date: string | null) => void;
}) {
  const values = daily.map((d) => (metric === "quota" ? d.weeklyQuotaPct : d.tokens));
  const rawMax = values.length ? Math.max(...values) : 0;
  const maxVal = rawMax > 0 ? rawMax : 1;

  const formatY = (val: number) => (metric === "quota" ? fmtPct(val) : fmtTokens(val, locale));
  const readoutText = activeDay
    ? `${formatShortDate(activeDay.date, locale)} · ${t("{0} turns", activeDay.turns.toLocaleString(locale))} · ${t("{0} tokens", fmtTokens(activeDay.tokens, locale))} · ${fmtPct(activeDay.weeklyQuotaPct)} · ${t("{0} saved", activeDay.savings)}`
    : t("Hover or focus a bar to inspect daily details");

  const scrollable = daily.length > 35;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [plotW, setPlotW] = useState(0);
  // Neueste Tage zuerst sehen; Beschriftung so dicht, wie die Breite es zulässt
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
    const measure = () => setPlotW(el.scrollWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [daily.length]);
  // Ein Tab-Stopp für das ganze Diagramm, Pfeiltasten wechseln den Tag
  const [focusDate, setFocusDate] = useState<string | null>(null);
  const tabDate = daily.some((d) => d.date === focusDate) ? focusDate : daily[daily.length - 1]?.date;
  const moveDay = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const to = e.key === "ArrowLeft" ? idx - 1 : e.key === "ArrowRight" ? idx + 1 : e.key === "Home" ? 0 : e.key === "End" ? daily.length - 1 : -1;
    if (to < 0 || to >= daily.length) return;
    e.preventDefault();
    e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(".an-bar-col")[to]?.focus();
  };

  return (
    <section className="an-card an-chart-card" aria-labelledby="an-chart-heading">
      <div className="an-chart-head">
        <div className="an-chart-title-wrap">
          <h2 id="an-chart-heading" className="an-card-title">{t("Daily activity")}</h2>
        </div>
        <div className="an-seg" role="group" aria-label={t("Chart metric")}>
          <button type="button" aria-pressed={metric === "quota"} onClick={() => onMetricChange("quota")}>
            {t("Weekly Quota %")}
          </button>
          <button type="button" aria-pressed={metric === "tokens"} onClick={() => onMetricChange("tokens")}>
            {t("Tokens")}
          </button>
        </div>
      </div>

      {daily.length === 0 ? (
        <p className="lv-muted an-table-empty">{t("No daily activity in this range yet.")}</p>
      ) : (
        <figure className="an-chart-figure">
          <div className="an-chart-body">
            <div className="an-y-axis" aria-hidden="true">
              <span>{rawMax > 0 ? formatY(rawMax) : formatY(0)}</span>
              <span>{rawMax > 0 ? formatY(rawMax / 2) : ""}</span>
              <span>0</span>
            </div>

            <div ref={scrollRef} className={`an-chart-scroll ${scrollable ? "is-scroll" : ""}`}>
              <div
                className="an-chart-canvas"
                style={{ gridTemplateColumns: `repeat(${daily.length}, minmax(${scrollable ? "16px" : "4px"}, 1fr))` }}
              >
                <svg className="an-gridlines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <line x1="0" y1="0" x2="100" y2="0" />
                  <line x1="0" y1="50" x2="100" y2="50" />
                  <line x1="0" y1="100" x2="100" y2="100" />
                </svg>

                {daily.map((d, idx) => {
                  const v = metric === "quota" ? d.weeklyQuotaPct : d.tokens;
                  const pctHeight = rawMax > 0 && v > 0 ? Math.max(3, (v / maxVal) * 100) : 0;
                  const tooltip = `${formatShortDate(d.date, locale)} · ${t("{0} turns", d.turns.toLocaleString(locale))} · ${t("{0} tokens", fmtTokens(d.tokens, locale))} · ${fmtPct(d.weeklyQuotaPct)} · ${t("{0} saved", d.savings)}`;
                  const isActive = activeDay?.date === d.date;
                  return (
                    <button
                      key={d.date}
                      type="button"
                      className={`an-bar-col ${isActive ? "is-active" : ""}`}
                      aria-label={tooltip}
                      title={tooltip}
                      onMouseEnter={() => onHoverDate(d.date)}
                      onMouseLeave={() => onHoverDate(null)}
                      tabIndex={d.date === tabDate ? 0 : -1}
                      onKeyDown={(e) => moveDay(e, idx)}
                      onFocus={() => { setFocusDate(d.date); onHoverDate(d.date); }}
                      onBlur={() => onHoverDate(null)}
                    >
                      {d.savings > 0 && <span className="an-bar-saving-dot" aria-hidden="true" />}
                      <span
                        className={`an-bar-fill ${v <= 0 ? "is-zero" : ""}`}
                        style={{ height: `${pctHeight}%` }}
                      />
                    </button>
                  );
                })}
              </div>

              <div
                className="an-x-axis"
                style={{ gridTemplateColumns: `repeat(${daily.length}, minmax(${scrollable ? "16px" : "4px"}, 1fr))` }}
                aria-hidden="true"
              >
                {daily.map((d, idx) => (
                  <div key={d.date} className="an-x-cell">
                    {shouldShowTick(idx, daily.length, plotW) && (
                      <span className={`an-x-tick ${idx === 0 ? "first" : idx === daily.length - 1 ? "last" : ""}`}>
                        {formatShortDate(d.date, locale)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
          <figcaption className={`an-chart-caption ${activeDay ? "is-live" : "lv-muted"}`}>
            {readoutText}
            {daily.some((d) => d.savings > 0) && <span className="an-legend-dot"><i className="an-bar-saving-dot" aria-hidden="true" /> {t("Levity stepped in")}</span>}
          </figcaption>
        </figure>
      )}
    </section>
  );
}
