// Karten rund um Kontingent und Schwarm: Beleg pro Antwort, Wächter-Warnung, Budget, Warten auf Kontingent.
import { useEffect, useState } from "react";
import type { ChatToHost, QuotaWait, TurnReceipt, WatchAlert } from "../../src/shared/protocol";
import { post } from "../shared/vscode";
import { formatReset, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import { fmtNumber } from "../shared/format";
import { formatTokens } from "./exportMarkdown";
import { duration } from "./toolSummary";

const send = (m: ChatToHost) => post(m);
const pct = (x: number) => (x * 100 < 0.1 ? `<${fmtNumber(0.1, 1)}` : fmtNumber(x * 100, x * 100 < 10 ? 1 : 0));
const windowLabel = (w: string) => (w === "5h" ? t("5 hours") : w === "weekly" ? t("Weekly") : w);

/** Kontingent-Beleg: was diese Antwort gekostet hat und welcher Agent die Tokens erzeugt hat. */
export function ReceiptCard({ receipt }: { receipt: TurnReceipt }) {
  const [open, setOpen] = useState(false);
  const top = [...receipt.buckets].sort((a, b) => b.used - a.used)[0];
  const cache = receipt.cache && receipt.cache.cachedTokens + receipt.cache.inputTokens > 0 ? receipt.cache : undefined;
  const cachePct = cache ? Math.round(cache.hitRate * 100) : 0;
  const cacheTone = cache ? (cache.isMiss ? "miss" : cachePct >= 50 ? "hit" : "mid") : "";
  const cacheReason = cache?.isMiss
    ? cache.missReason === "idle_gap"
      ? t("Likely cause: the cache expired during a break")
      : cache.missReason === "model_switch"
        ? t("Likely cause: model changed mid-session")
        : t("Likely cause: context/prefix changed or upstream cache miss")
    : undefined;
  const cacheTip = cache
    ? [
        t("Prompt cache: {0}% ({1} cached, {2} uncached)", String(cachePct), formatTokens(cache.cachedTokens), formatTokens(cache.inputTokens)),
        cacheReason,
      ].filter(Boolean).join(" · ")
    : undefined;
  return (
    <div className={`receipt ${open ? "open" : ""}`}>
      <button className="receipt-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name="list" size={11} />
        <span className="receipt-title">{t("Quota receipt")}</span>
        {top
          ? <span className="receipt-main">{top.group} · {windowLabel(top.window)} <strong>+{pct(top.used)} %</strong></span>
          : !receipt.quotaUnknown && <span className="receipt-main lv-muted">{t("no measurable quota change")}</span>}
        {receipt.buckets.length > 1 && <span className="lv-muted">+{receipt.buckets.length - 1}</span>}
        {receipt.totalTokens > 0 && <span className="lv-muted">· {formatTokens(receipt.totalTokens)} {t("Tokens")}</span>}
        {cache && (
          <span className={`receipt-cache ${cacheTone}`} title={cacheTip}>
            {cache.isMiss ? "❄" : "⚡"} {t("{0}% cached", String(cachePct))}
          </span>
        )}
        <span className="lv-muted">· {duration(receipt.ms)}</span>
        <Icon name={open ? "chev-down" : "chev-right"} size={11} />
      </button>
      {open && (
        <div className="receipt-body">
          {cache && (
            <div className={`receipt-sec receipt-cache-detail ${cacheTone}`}>
              <span>{cacheTip}</span>
            </div>
          )}
          {receipt.buckets.length > 0 && <div className="receipt-sec">
            {receipt.buckets.map((b) => (
              <div key={b.group + b.window} className="receipt-row">
                <span className="receipt-label">{b.group} · {windowLabel(b.window)}</span>
                <span className="receipt-bar" title={`${t("used by this answer")}: ${pct(b.used)} % · ${t("used")}: ${pct(1 - b.remaining)} %`}>
                  <span className="rb-before" style={{ width: `${Math.max(0, 1 - b.remaining - b.used) * 100}%` }} />
                  <span className="rb-used" style={{ width: `${b.used * 100}%` }} />
                </span>
                <span className="receipt-val">+{pct(b.used)} %</span>
                <span className="receipt-val lv-muted">{pct(1 - b.remaining)} % {t("used")}</span>
              </div>
            ))}
          </div>}
          {receipt.agents.length > 0 && <div className="receipt-sec">
            <div className="receipt-sub lv-muted">{t("Tokens by agent")}</div>
            {receipt.agents.map((a) => (
              <div key={a.id} className="receipt-row">
                <span className="receipt-label" title={a.model}>{a.main ? t("Main agent") : a.id === "_others" ? `${a.role} ${t("more")}` : a.role}{a.model && <span className="lv-muted"> · {a.model}</span>}</span>
                <span className="receipt-bar"><span className={`rb-share ${a.main ? "main" : ""}`} style={{ width: `${a.share * 100}%` }} /></span>
                <span className="receipt-val">{Math.round(a.share * 100)} %</span>
                <span className="receipt-val lv-muted">{formatTokens(a.tokens)}</span>
              </div>
            ))}
          </div>}
          <div className="receipt-foot">
            <button type="button" className="sb-link receipt-analytics" onClick={() => send({ type: "runCommand", command: "levity.openAnalytics" })}>
              <Icon name="chart" size={11} /> {t("Usage analytics & firewall")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Warnung des Schwarm-Wächters mit direkten, modellbewussten Gegenmaßnahmen. */
export function WatchCard({ alert, onDismiss }: { alert: WatchAlert; onDismiss: () => void }) {
  const alreadyLite = /flash[-_]?lite/i.test(alert.model ?? "");
  const targetModel = alreadyLite ? "flash" : "flash_lite";
  const restartLabel = alreadyLite ? t("Restart on Flash") : t("Restart on Flash Lite");
  const stopped = !!alert.autoStopped;
  const text = stopped
    ? alert.kind === "loop"
      ? t("Levity stopped this turn because \"{0}\" kept repeating {1} with the same input.", alert.role, alert.detail)
      : alert.kind === "stalled"
        ? t("Levity stopped this turn because \"{0}\" stopped making progress.", alert.role)
        : t("Levity stopped this turn because \"{0}\" was burning tokens too fast ({1} in 5 minutes).", alert.role, alert.detail)
    : alert.kind === "loop"
      ? t("\"{0}\" seems stuck in a loop – it keeps calling {1} with the same input.", alert.role, alert.detail)
      : alert.kind === "stalled"
        ? t("\"{0}\" has shown no activity for over 10 minutes.", alert.role)
        : t("\"{0}\" is burning tokens fast ({1} in 5 minutes).", alert.role, alert.detail);
  return (
    <div className={`watch-card${stopped ? " firewall" : ""}`} role="alert">
      <div className="watch-head">
        <Icon name={stopped ? "shield" : "warn"} size={13} />
        <strong>{stopped ? t("Quota Firewall · Turn stopped") : t("Swarm watchdog")}</strong>
        <span className="cb-spacer" />
        <button type="button" className="lv-btn cb-icon" title={t("Hide")} aria-label={t("Hide")} onClick={onDismiss}><Icon name="x" size={11} /></button>
      </div>
      <div className="watch-text">{text}</div>
      <div className="watch-actions">
        <button type="button" className="lv-btn primary" onClick={() => { send({ type: "restartSubagent", agentId: alert.agentId, model: targetModel }); onDismiss(); }}>
          <Icon name="refresh" size={11} /> {restartLabel}
        </button>
        {!stopped && <button type="button" className="lv-btn secondary" onClick={() => send({ type: "cancel" })}><Icon name="stop" size={11} /> {t("Stop answer")}</button>}
        <button type="button" className="lv-btn" onClick={() => send({ type: "openAgentMap" })}><Icon name="agents" size={11} /> {t("Open agent map")}</button>
        {stopped && <button type="button" className="lv-btn" onClick={() => send({ type: "runCommand", command: "levity.openAnalytics" })}><Icon name="chart" size={11} /> {t("Usage analytics")}</button>}
      </div>
    </div>
  );
}

/** Budget pro Antwort überschritten. */
export function BudgetCard({ used, budget, busy, autoStopped }: { used: number; budget: number; busy: boolean; autoStopped?: boolean }) {
  return (
    <div className={`watch-card budget${autoStopped ? " firewall" : ""}`} role={autoStopped ? "alert" : undefined}>
      <div className="watch-head">
        <Icon name={autoStopped ? "shield" : "target"} size={13} />
        <strong>{autoStopped ? t("Quota Firewall · Answer budget reached") : t("Answer budget reached")}</strong>
      </div>
      <div className="watch-text">
        {autoStopped
          ? t("Levity stopped this turn after it used {0} % of a weekly quota (budget: {1} %).", fmtNumber(used, 1), String(budget))
          : t("This answer has used {0} % of a weekly quota – your budget is {1} %.", fmtNumber(used, 1), String(budget))}
      </div>
      <div className="watch-actions">
        {busy && !autoStopped && <>
          <button type="button" className="lv-btn primary" onClick={() => send({ type: "cancel" })}><Icon name="stop" size={11} /> {t("Stop answer")}</button>
          <span className="lv-muted">{t("or let it continue")}</span>
        </>}
        <button type="button" className="lv-btn" onClick={() => send({ type: "runCommand", command: "levity.openAnalytics" })}><Icon name="chart" size={11} /> {t("Usage analytics")}</button>
      </div>
    </div>
  );
}

/** Tageslimit erreicht: vor dem Senden anhalten und Wahl zwischen Gemini (Web), Claude (ACP) oder Ausnahme heute anbieten. */
export function DailyLimitCard({ usedPct, limitPct, onAllowToday, onToGemini, onContinueInClaude, onCancel }: {
  usedPct: number; limitPct: number; onAllowToday: () => void; onToGemini: () => void; onContinueInClaude?: () => void; onCancel: () => void;
}) {
  return (
    <div className="watch-card firewall daily-hold" role="alert">
      <div className="watch-head">
        <Icon name="shield" size={13} />
        <strong>{t("Daily quota limit reached")}</strong>
      </div>
      <div className="watch-text">
        {t("Today's sessions have used {0} % of a weekly quota (daily limit: {1} %).", fmtNumber(usedPct, 1), String(limitPct))}
      </div>
      <div className="watch-actions">
        <button type="button" className="lv-btn primary" onClick={onToGemini}>
          <Icon name="sparkles" size={11} /> {t("Gemini (Web · 0 quota)")}
        </button>
        {onContinueInClaude && (
          <button type="button" className="lv-btn secondary" onClick={onContinueInClaude}>
            <Icon name="bot" size={11} /> {t("Continue in Claude")}
          </button>
        )}
        <button type="button" className="lv-btn" onClick={onAllowToday}>
          {t("Send anyway today")}
        </button>
        <button type="button" className="lv-btn" onClick={onCancel}>
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}

/** Leiste über dem Eingabefeld: Nachricht wartet auf freies Kontingent. */
export function QuotaWaitBar({ wait }: { wait: QuotaWait }) {
  const [, tick] = useState(0);
  useEffect(() => { const h = setInterval(() => tick((x) => x + 1), 30_000); return () => clearInterval(h); }, []);
  return (
    <div className="quota-wait">
      <Icon name="clock" size={13} />
      <div className="qw-text">
        <strong>{t("Waiting for quota")}{wait.group ? ` · ${wait.group}` : ""}</strong>
        <span className="lv-muted">{wait.resetAt ? `${t("next check")}: ${formatReset(wait.resetAt)}` : t("Levity checks regularly and sends it automatically.")}</span>
        <span className="qw-msg" title={wait.text}>„{wait.text}“</span>
      </div>
      <button className="lv-btn" onClick={() => send({ type: "cancelQuotaWait" })}>{t("Cancel")}</button>
    </div>
  );
}
