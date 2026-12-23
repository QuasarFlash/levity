// Darstellung der einzelnen Zeitleisten-Einträge: Gedanken, Werkzeugaufrufe, Pläne, Erlaubnisse.
import { useEffect, useMemo, useState } from "react";
import type { ChatToHost, ToolCall } from "../../src/shared/protocol";
import { commandResult, diffs, duration, inputText, outputText, shortPath, toolSummary } from "./toolSummary";
import { Icon } from "../shared/Icon";
import { post } from "../shared/vscode";
import { t } from "../shared/i18n";
import { Markdown } from "./Markdown";
import { sideBySide, type Cell } from "./sideDiff";

const send = (m: ChatToHost) => post(m);

// ---------- Komponenten ----------

export function Bullet({ tone }: { tone: "ok" | "err" | "run" | "muted" }) {
  return <span className={`tl-bullet ${tone}`} aria-hidden="true" />;
}

export function ThoughtBlock({ text, startedAt, endedAt }: { text: string; startedAt: number; endedAt?: number }) {
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => {
    if (endedAt) return;
    const h = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(h);
  }, [endedAt]);
  const label = endedAt ? `${t("Thought")} · ${duration(endedAt - startedAt)}` : `${t("Thinking…")} ${duration(Date.now() - startedAt)}`;
  return (
    <div className="tl-row">
      <Bullet tone={endedAt ? "muted" : "run"} />
      <div className="tl-body">
        <button className="thought-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span>{label}</span> {text && <Icon name={open ? "chev-down" : "chev-right"} size={12} />}
        </button>
        {open && text && <div className="thought-text"><Markdown text={text} /></div>}
      </div>
    </div>
  );
}

export type PermissionBadge = "allowed" | "denied" | "cancelled";

export function ToolBlock({ call, startedAt, endedAt, permission }: { call: ToolCall; startedAt: number; endedAt?: number; permission?: PermissionBadge }) {
  const [expanded, setExpanded] = useState(false);
  const { label, detail, icon, full } = toolSummary(call);
  const status = call.status ?? "in_progress";
  const tone = status === "completed" ? "ok" : status === "failed" ? "err" : status === "pending" ? "muted" : "run";
  const inp = inputText(call);
  const cmd = call.kind === "execute" ? commandResult(call) : undefined;
  const out = cmd ? cmd.text : outputText(call);
  const exitCode = cmd?.exitCode;
  const ds = diffs(call);
  const showIn = !!inp && call.kind !== "edit" && call.kind !== "read" && inp !== detail;
  const outLines = out?.replace(/\n+$/, "").split("\n") ?? [];
  const failed = status === "failed" || (exitCode !== undefined && exitCode !== 0);
  const running = status === "in_progress" || status === "pending";
  // Kompakt: erfolgreiche Befehle eingeklappt, laufende zeigen die letzten Zeilen, Fehler die ersten
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? (failed || running || call.kind !== "execute");
  const PREVIEW = 4;
  const preview = expanded || outLines.length <= PREVIEW ? outLines : running ? outLines.slice(-PREVIEW) : outLines.slice(0, PREVIEW);
  const hasIo = showIn || !!out || (call.kind === "execute" && !!inp && inp !== detail);

  const headContent = (
    <>
      <Icon name={icon} size={13} />
      <span className="tool-label">{t(label)}</span>
      <span className="tool-detail lv-mono" title={full}>{detail}</span>
      {permission && (
        <span className={`tool-badge ${permission === "allowed" ? "ok" : "err"}`}>
          <Icon name={permission === "allowed" ? "check" : "x"} size={10} />
          {permission === "allowed" ? t("allowed") : permission === "cancelled" ? t("cancelled") : t("denied")}
        </span>
      )}
      {exitCode !== undefined && (
        <span className={`tool-badge ${exitCode === 0 ? "ok" : "err"}`} title={`${t("Exit code")} ${exitCode}`}>
          {exitCode === 0 ? "✓" : "✗"} {exitCode}
        </span>
      )}
      {hasIo && !shown && !!outLines.length && out && <span className="tool-lines">{outLines.length} {t(outLines.length === 1 ? "line" : "lines")}</span>}
      {hasIo && <span className={`tool-chev ${shown ? "open" : ""}`}><Icon name="chev-right" size={11} /></span>}
      {endedAt && endedAt - startedAt >= 1000 && <span className="tool-time">{duration(endedAt - startedAt)}</span>}
    </>
  );

  return (
    <div className="tl-row">
      <Bullet tone={tone} />
      <div className="tl-body">
        {hasIo ? (
          <button type="button" className="tool-head can-open" aria-expanded={shown} onClick={() => setOpen(!shown)}>
            {headContent}
          </button>
        ) : (
          <div className="tool-head">{headContent}</div>
        )}
        {hasIo && shown && (
          <div className="io">
            {call.kind === "execute" && inp && inp !== detail && <IoRow tag="IN" text={inp} />}
            {showIn && call.kind !== "execute" && <IoRow tag="IN" text={inp!} />}
            {out && (
              <IoRow tag="OUT" text={preview.join("\n")} error={failed}
                more={outLines.length > PREVIEW ? (expanded ? "−" : `+${outLines.length - PREVIEW}`) : undefined}
                onMore={() => setExpanded(!expanded)} />
            )}
          </div>
        )}
        {ds.map((d, i) => <DiffPreview key={i} {...d} applied={status === "completed"} />)}
      </div>
    </div>
  );
}

function IoRow({ tag, text, error, more, onMore }: { tag: string; text: string; error?: boolean; more?: string; onMore?: () => void }) {
  return (
    <div className={`io-row ${error ? "err" : ""}`}>
      <span className="io-tag">{tag}</span>
      <pre className="io-text lv-mono">{text}</pre>
      {more && <button className="io-more" onClick={onMore}>{more}</button>}
    </div>
  );
}

const DIFF_ROWS = 24;

export function DiffPreview({ path, oldText, newText, applied }: { path: string; oldText?: string | null; newText: string; applied?: boolean }) {
  const [all, setAll] = useState(false);
  const { rows, added, removed } = useMemo(() => sideBySide(oldText ?? "", newText), [oldText, newText]);
  const isNew = !oldText;
  const shown = all ? rows : rows.slice(0, DIFF_ROWS);
  return (
    <div className="diff">
      <div className="diff-head">
        <Icon name="file" size={12} />
        <span className="lv-mono" title={path}>{shortPath(path)}</span>
        <span className="diff-add">+{added}</span>
        {removed > 0 && <span className="diff-del">−{removed}</span>}
        <span className="diff-spacer" />
        <button className="lv-btn diff-open" onClick={() => send({ type: "showDiff", path, oldText, newText, applied })}>
          <Icon name="diff" size={12} /> {t("Show diff")}
        </button>
      </div>
      {rows.length > 0 && (
        <div className={`sbs lv-mono ${isNew ? "single" : ""}`}>
          {shown.map((r, i) => r.type === "skip"
            ? <div key={i} className="sbs-skip">⋯ {r.count} {t("unchanged lines")}</div>
            : <div key={i} className="sbs-row">
                {!isNew && <DiffCell cell={r.left} />}
                <DiffCell cell={r.right} />
              </div>)}
          {rows.length > DIFF_ROWS && (
            <button className="sbs-more" onClick={() => setAll(!all)}>
              {all ? t("Show less") : `+${rows.length - DIFF_ROWS} ${t("more lines")}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DiffCell({ cell }: { cell?: Cell }) {
  if (!cell) return <><span className="sbs-gut fill" /><span className="sbs-code fill" /></>;
  const sign = cell.kind === "del" ? "−" : cell.kind === "add" ? "+" : "";
  return (
    <>
      <span className={`sbs-gut ${cell.kind}`}>{sign}</span>
      <span className={`sbs-code ${cell.kind}`}>
        {cell.segs.map((s, i) => s.changed ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>)}
        {cell.segs.every((s) => !s.text) && "\u200b"}
      </span>
    </>
  );
}

export function PlanBlock({ entries }: { entries: { content: string; status: string }[] }) {
  return (
    <div className="tl-row">
      <Bullet tone="muted" />
      <div className="tl-body">
        <div className="tool-head"><Icon name="list" size={13} /><span className="tool-label">{t("Plan")}</span></div>
        <ul className="plan">
          {entries.map((e, i) => (
            <li key={i} className={`plan-item ${e.status}`}>
              <span className="plan-box">{e.status === "completed" ? <Icon name="check" size={11} /> : e.status === "in_progress" ? <span className="lv-dot run" /> : null}</span>
              <span>{e.content}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function PermissionCard(props: {
  requestId: number; toolCall: ToolCall; options: { optionId: string; name: string; kind: string }[];
  resolved: boolean; choice?: string; agentName?: string; onChoose: (requestId: number, optionId: string | null) => void;
}) {
  const { label, detail, full } = toolSummary(props.toolCall);
  const agent = props.agentName ?? "Antigravity";
  const kind = props.toolCall.kind;
  const verb = kind === "execute" ? t("wants to run") : kind === "edit" ? t("wants to edit") : t("needs permission");
  const ds = diffs(props.toolCall);
  const allow = props.options.filter((o) => o.kind.startsWith("allow"));
  const reject = props.options.filter((o) => !o.kind.startsWith("allow"));

  if (props.resolved) {
    const ok = props.choice && props.options.find((o) => o.optionId === props.choice)?.kind.startsWith("allow");
    return (
      <div className="tl-row">
        <Bullet tone={ok ? "ok" : "err"} />
        <div className="tl-body perm-done lv-muted">
          {label} <span className="lv-mono" title={full}>{detail}</span> · {ok ? t("Allow") : props.choice === "cancelled" ? t("Cancelled") : t("Deny")}
        </div>
      </div>
    );
  }

  return (
    <div className="perm" role="alertdialog" aria-label={`${agent} ${verb}`}>
      <div className="perm-title"><Icon name="warn" size={13} /> {agent} {verb}</div>
      <div className="perm-detail lv-mono" title={full}>{kind === "execute" ? detail : `${label}: ${detail}`}</div>
      {ds.map((d, i) => <DiffPreview key={i} {...d} applied={false} />)}
      <div className="perm-actions">
        {/* Kein autoFocus: Wer gerade tippt, würde mit Leertaste oder Enter ungewollt zustimmen */}
        {allow.map((o, i) => (
          <button key={o.optionId} className={`lv-btn ${i === 0 ? "primary" : "secondary"}`}
            onClick={() => props.onChoose(props.requestId, o.optionId)}>
            <Icon name="check" size={12} /> {t(o.name || "Allow")}
          </button>
        ))}
        {reject.map((o) => (
          <button key={o.optionId} className="lv-btn secondary" onClick={() => props.onChoose(props.requestId, o.optionId)}>
            <Icon name="x" size={12} /> {t(o.name || "Deny")}
          </button>
        ))}
      </div>
    </div>
  );
}

const VERBS = ["Levitating", "Floating", "Drifting", "Hovering", "Gliding", "Soaring", "Pondering", "Weaving", "Untangling"];
const QUIET_MS = 45_000;

export function Working({ since, lastActivityAt, phase, waitingApproval, onCancel }: {
  since?: number; lastActivityAt?: number; phase?: string; waitingApproval?: boolean; onCancel?: () => void;
}) {
  const [i, setI] = useState(() => Math.floor(Math.random() * VERBS.length));
  const [, tick] = useState(0);
  useEffect(() => {
    const a = setInterval(() => setI((x) => (x + 1) % VERBS.length), 3200);
    const b = setInterval(() => tick((x) => x + 1), 1000);
    return () => { clearInterval(a); clearInterval(b); };
  }, []);
  const now = Date.now();
  const quietMs = lastActivityAt ? now - lastActivityAt : 0;
  const quiet = !waitingApproval && quietMs >= QUIET_MS;
  return (
    <div className={`working ${quiet ? "quiet" : ""}`} aria-live="polite">
      <span className="working-dots"><i /><i /><i /></span>
      <span className="working-verb">{phase || `${t(VERBS[i])}…`}</span>
      {since && <span className="working-time">{duration(now - since)}</span>}
      {quiet && (
        <span className="working-quiet">
          · {t("Still active, quiet for {0}", duration(quietMs))}
          {onCancel && (
            <button type="button" className="working-cancel" onClick={onCancel}>{t("Cancel")}</button>
          )}
        </span>
      )}
    </div>
  );
}
