// Gemini (Web) handoff cards: package preview (with mode presets, budget bar, grouped parts,
// execution mirror toggles), sent card, accepted/plain answers with diff review and recovery,
// and short clipboard notices. Levity never controls or scrapes the Gemini web page.
import { useEffect, useState } from "react";
import type { ChatToHost, HandoffAnswerView, HandoffLevel, HandoffMode, HandoffNotebookStatus, HandoffOpenResult, HandoffPreview, ProviderId } from "../../src/shared/protocol";
import { post } from "../shared/vscode";
import { t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import { Markdown } from "./Markdown";
import { fmtPct } from "../shared/format";
import { formatTokens } from "./exportMarkdown";

const send = (m: ChatToHost) => post(m);
const fmt = (n: number) => `~${formatTokens(n)}`;

const levels = (): Array<[HandoffLevel, string, string]> => [
  ["question", t("Question only"), t("Question and selection")],
  ["normal", t("Normal"), t("Project map, project knowledge, open file, @-files, imports, problems, git diff")],
  ["large", t("Large"), t("Like Normal, plus whole files you choose")],
];

const modes = (): Array<[HandoffMode, string, string]> => [
  ["chat", t("Chat + /handoff"), t("Natural multi-round Markdown chat. Type /handoff in Gemini when you want a copyable block back for Levity.")],
  ["review", t("Review"), t("Focused bug, edge-case, and test review in a structured block.")],
  ["edit", t("Edit"), t("Structured @@EDIT / @@NEED block for direct diff proposals.")],
];

function kindLabel(kind: string): string {
  switch (kind) {
    case "selection": return t("selection");
    case "openFile": return t("open file");
    case "mention": return t("@-file");
    case "import": return t("import");
    case "problems": return t("problems");
    case "diff": return t("git diff");
    case "knowledge": return t("project knowledge");
    case "map": return t("project map");
    case "chat": return t("recent chat");
    case "summary": return t("execution result");
    case "thoughts": return t("thoughts");
    case "plan": return t("plan status");
    case "changes": return t("changed files");
    case "toolErrors": return t("tool errors");
    case "large": return t("whole file");
    case "need": return t("requested");
    default: return kind;
  }
}

export function HandoffPreviewCard({ preview: p, sent, notebookState, onDismiss }: {
  preview: HandoffPreview;
  sent?: { how: HandoffOpenResult; mac: boolean; followUp: boolean };
  notebookState?: { status: HandoffNotebookStatus | null; error?: string };
  onDismiss: () => void;
}) {
  const [showOther, setShowOther] = useState(false);
  useEffect(() => {
    if (!p.needRound && !sent) send({ type: "handoffNotebookStatus" });
  }, [p.needRound, sent]);
  const update = (change: Omit<Extract<ChatToHost, { type: "handoffUpdate" }>, "type" | "id">) =>
    send({ type: "handoffUpdate", id: p.id, ...change });

  const activeParts = p.parts.filter((x) => !x.known && !x.dropped);
  const otherParts = p.parts.filter((x) => x.known || x.dropped);
  const includedCount = activeParts.filter((x) => !x.excluded).length;
  const hidden = p.findings.filter((f) => !f.unredacted).length;
  const pct = p.budget > 0 ? Math.min(100, Math.round((p.totalTokens / p.budget) * 100)) : 0;

  if (sent) {
    const keys = sent.mac ? "Cmd+V" : t("Ctrl+V");
    const showExternalBtn = sent.how !== "external" && !(sent.followUp && sent.how === "switch");
    return (
      <div className="handoff-card sent">
        <div className="handoff-head">
          <Icon name="sparkles" size={13} />
          <span className="handoff-title">{p.isMirror ? t("Mirrored to Gemini (Web)") : t("Copied for Gemini (Web)")}</span>
          <span className="lv-muted handoff-sub">{p.needRound ? t("requested files") : p.question.slice(0, 80)}</span>
        </div>
        <ol className="handoff-steps">
          <li>
            {sent.how === "switch"
              ? t("Switch to your open Gemini (Web) chat, paste with {0} and send.").replace("{0}", keys)
              : sent.how === "focused"
                ? t("Gemini (Web) brought to front — paste with {0} and send.").replace("{0}", keys)
                : sent.how === "app"
                  ? t("In the Gemini (Web) app window, paste with {0} and send.").replace("{0}", keys)
                  : t("In Gemini (Web), paste with {0} and send.").replace("{0}", keys)}
          </li>
          <li>
            {p.mode === "chat"
              ? t("Copy Gemini's answer. After a longer chat, type /handoff there first and copy the summary block.")
              : t("Copy the code block of the answer.")}
          </li>
          <li>{t("Come back here and click \"Paste answer\".")}</li>
        </ol>
        <div className="handoff-actions">
          <button type="button" className="lv-btn primary" onClick={() => send({ type: "handoffPaste" })}>
            <Icon name="download" size={12} /> {t("Paste answer")}
          </button>
          <button type="button" className="lv-btn" onClick={() => send({ type: "handoffRecopy", id: p.id })}>
            <Icon name="copy" size={12} /> {t("Copy again")}
          </button>
          {showExternalBtn && (
            <button type="button" className="lv-btn" onClick={() => send({ type: "handoffOpenExternal" })}
              title={sent.how === "integrated" ? t("Sign-in problems in the built-in browser? Use your normal browser.") : t("Open Gemini (Web) in a normal browser tab")}>
              <Icon name="globe" size={12} /> {t("Open in normal browser")}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="handoff-card">
      <div className="handoff-head">
        <Icon name="sparkles" size={13} />
        <span className="handoff-title">
          {p.needRound ? t("Gemini (Web) needs more files") : p.isMirror ? t("Mirror to Gemini (Web)") : t("Gemini (Web) · 0 agy quota")}
        </span>
        <span className="lv-spacer" />
        <button type="button" className="lv-btn cb-icon" title={t("Close")} aria-label={t("Close")} onClick={onDismiss}><Icon name="x" size={11} /></button>
      </div>
      {!p.needRound && (
        <div className="handoff-controls">
          <div className="handoff-levels" role="radiogroup" aria-label={t("Mode")}>
            {modes().map(([m, label, tip]) => (
              <button key={m} type="button" role="radio" aria-checked={p.mode === m}
                className={`handoff-level ${p.mode === m ? "on" : ""}`} title={tip} onClick={() => update({ mode: m })}>
                {label}
              </button>
            ))}
          </div>
          <div className="handoff-levels" role="radiogroup" aria-label={t("Context")}>
            {levels().map(([lvl, label, tip]) => (
              <button key={lvl} type="button" role="radio" aria-checked={p.level === lvl}
                className={`handoff-level ${p.level === lvl ? "on" : ""}`} title={tip} onClick={() => update({ level: lvl })}>
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
      {activeParts.length > 0 && (
        <ul className="handoff-parts">
          {activeParts.map((x) => (
            <li key={x.key} className={`handoff-part ${x.excluded ? "off" : ""}`}>
              <label>
                <input type="checkbox" checked={!x.excluded} disabled={!x.removable} onChange={() => update({ toggle: x.key })} />
                <span className="handoff-part-name" title={x.label}>{x.label}</span>
                <span className="handoff-kind">{kindLabel(x.kind)}</span>
              </label>
              <span className="handoff-part-meta">
                {x.excluded ? <span className="lv-muted">–</span>
                  : <>{fmt(x.tokens)}{x.truncated && <span className="handoff-warn"> · {t("truncated")}</span>}</>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {otherParts.length > 0 && (
        <div className="handoff-other">
          <button type="button" className="sb-link handoff-link" onClick={() => setShowOther((v) => !v)}>
            {showOther ? "▾" : "▸"} {t("Already known / omitted")} ({otherParts.length})
          </button>
          {showOther && (
            <ul className="handoff-parts compact">
              {otherParts.map((x) => (
                <li key={x.key} className="handoff-part off">
                  <span className="handoff-part-name" title={x.label}>{x.label}</span>
                  <span className="handoff-kind">{kindLabel(x.kind)}</span>
                  <span className="handoff-part-meta">
                    {x.known ? <span className="lv-muted">{t("already known")}</span>
                      : <span className="handoff-warn">{t("left out (size limit)")}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="handoff-budget">
        <div className={`handoff-budget-bar ${p.overBudget ? "over" : ""}`}>
          <span style={{ width: `${pct}%` }} />
        </div>
        <div className={`handoff-total ${p.overBudget ? "over" : ""}`}>
          {t("Total")}: <strong>{fmt(p.totalTokens)}</strong> / {formatTokens(p.budget)} {t("tokens")} ({fmtPct(pct)})
          {p.overBudget && <span> · {p.level === "large" ? t("over the limit – Gemini may not read everything") : t("over the limit")}</span>}
          <span className="lv-muted"> · {includedCount} {t("parts")}</span>
          {" · "}
          <button type="button" className="sb-link handoff-link" onClick={() => send({ type: "handoffPreviewRaw", id: p.id })}>
            {t("Inspect raw package")}
          </button>
        </div>
      </div>
      {p.findings.length > 0 && (
        <div className="handoff-secrets">
          <div className="handoff-secrets-head"><Icon name="warn" size={12} /> {t("Possible secrets: {0}, of which redacted: {1}", p.findings.length, hidden)}</div>
          {p.findings.map((f) => (
            <div key={f.id} className="handoff-secret">
              <span>{f.part === "question" ? t("Question") : f.part}:{f.line} · {f.kind} · <code>{f.sample}</code></span>
              <button type="button" className="sb-link handoff-link" onClick={() => update({ unredact: f.id })}>
                {f.unredacted ? t("Redact again") : t("Send unredacted")}
              </button>
            </div>
          ))}
        </div>
      )}
      {p.skipped.length > 0 && (
        <div className="handoff-skipped lv-muted">
          {t("Not included")}: {p.skipped.map((s) => `${s.label} (${s.reason})`).join(" · ")}
        </div>
      )}
      {!p.needRound && (
        <div className="handoff-notebook-row">
          <label className="handoff-newchat handoff-slim-toggle" title={t("Omits static project knowledge and project map when your Levity Notebook Pack is attached to this Gemini Notebook.")}>
            <input type="checkbox" checked={!!p.slim} onChange={() => update({ slim: !p.slim })} />
            <span>{t("Slim handoff (use Notebook pack)")}</span>
          </label>
          <span className="lv-spacer" />
          <div className="handoff-notebook-meta">
            <Icon name="book" size={11} />
            <span>{t("Notebook pack")}:</span>
            {notebookState?.error ? (
              <span className="handoff-warn" title={notebookState.error}>{notebookState.error}</span>
            ) : notebookState?.status ? (
              <>
                <span className={`handoff-badge ${notebookState.status.stale ? "warn" : "ok"}`} title={notebookState.status.outputPath}>
                  {notebookState.status.reason === "missing" ? t("missing")
                    : notebookState.status.reason === "changed" ? t("outdated")
                      : t("up to date")}
                </span>
                <span className="lv-muted">{fmt(notebookState.status.estimatedTokens)} {t("tokens")}</span>
                {notebookState.status.external && <span className="handoff-badge">{t("external")}</span>}
                {notebookState.status.redactionCount > 0 && (
                  <span className="handoff-warn">{t("{0} redacted", notebookState.status.redactionCount)}</span>
                )}
              </>
            ) : (
              <span className="lv-muted">…</span>
            )}
            <button type="button" className="sb-link handoff-link" onClick={() => send({ type: "handoffNotebookExport" })}>
              {t("Export Notebook pack")}
            </button>
            {notebookState?.status?.exists && (
              <button type="button" className="sb-link handoff-link" onClick={() => send({ type: "handoffNotebookReveal" })}>
                {t("Show file")}
              </button>
            )}
          </div>
        </div>
      )}
      {p.agentsMd?.state === "missing" && !p.needRound && (
        <div className="handoff-agents-tip">
          <Icon name="info" size={12} />
          <span>{t("Tip: A lean AGENTS.md saves tokens on every handoff and agent run.")}</span>
          <button type="button" className="sb-link handoff-link" onClick={() => send({ type: "handoffSuggestAgents" })}>
            {t("Suggest AGENTS.md")}
          </button>
        </div>
      )}
      {p.agentsMd?.state === "large" && !p.needRound && (
        <div className="handoff-agents-tip warn">
          <Icon name="warn" size={12} />
          <span>{t("{0} is ~{1} tokens – keeping it concise saves tokens every round.", p.agentsMd.file ?? "AGENTS.md", formatTokens(p.agentsMd.tokens ?? 0))}</span>
        </div>
      )}
      {p.canFollowUp && !p.needRound && (
        <label className="handoff-newchat">
          <input type="checkbox" checked={p.newChat} onChange={() => update({ newChat: !p.newChat })} />
          {t("New Gemini (Web) chat (send everything again)")}
        </label>
      )}
      <div className="handoff-actions">
        <button type="button" className="lv-btn primary" onClick={() => send({ type: "handoffCopy", id: p.id })}>
          <Icon name="copy" size={12} /> {p.canFollowUp && !p.newChat ? t("Copy update & focus Gemini") : t("Copy & open Gemini")}
        </button>
        {!p.needRound && (
          <button type="button" className="lv-btn" onClick={() => update({ addFiles: true })} title={t("Add whole files (level Large)")}>
            <Icon name="plus" size={12} /> {t("Add files…")}
          </button>
        )}
      </div>
      <div className="handoff-privacy lv-muted">
        {t("You paste this into Gemini (Web) yourself; Google's terms apply there. Don't share confidential code.")}
      </div>
    </div>
  );
}

export function HandoffAnswerCard({ answer: a, edits, provider, onAskAgy, onAskAgyBrief }: {
  answer: HandoffAnswerView;
  edits: Record<string, { state: "applied" | "rejected" | "failed"; reason?: string }>;
  provider?: ProviderId;
  onAskAgy: (updateAgents?: boolean) => void;
  onAskAgyBrief: (updateAgents?: boolean) => void;
}) {
  const [updateAgents, setUpdateAgents] = useState(false);
  const offered = a.edits.filter((e) => e.ok);
  const refused = a.edits.filter((e) => !e.ok);
  const openApplicable = offered.filter((e) => {
    const st = edits[e.path];
    return st?.state !== "applied" && st?.state !== "rejected";
  });
  // Genau ein hervorgehobener nächster Schritt: Änderungen, sonst fehlende Dateien, sonst Übergabe
  const next = openApplicable.length ? "edits" : a.needs.length ? "needs" : "plan";
  const agentLabel = provider === "claude" ? "Claude" : "agy";
  return (
    <div className="handoff-card answer">
      <div className="handoff-head">
        <Icon name="sparkles" size={13} />
        <span className="handoff-title">{t("Gemini (Web)")}</span>
        {a.status === "incomplete" && <span className="handoff-badge warn">{t("incomplete – no changes offered")}</span>}
        {a.status === "foreign" && <span className="handoff-badge">{t("from another package")}</span>}
        {a.status === "plain" && <span className="handoff-badge">{t("free reply")}</span>}
      </div>
      {a.status === "plain" && (
        <div className="handoff-text lv-muted">
          {t("Free Markdown reply imported. Type /handoff in Gemini (Web) for a structured summary or diff block.")}
        </div>
      )}
      {a.markdown.trim() ? <Markdown text={a.markdown} /> : <div className="lv-muted handoff-text">{t("(no answer text)")}</div>}
      {offered.length > 0 && (
        <div className="handoff-edits">
          <div className="handoff-sec-head">
            <div className="handoff-sec-title">{t("Suggested changes")} <span className="lv-muted">· {t("each one is shown as a diff first")}</span></div>
            <span className="lv-spacer" />
            {openApplicable.length >= 2 && (
              <button
                type="button"
                className="lv-btn primary"
                title={t("Re-plans every open change against the current files, asks once for confirmation, applies and saves them.")}
                onClick={() => send({ type: "handoffApplyAll", answerId: a.answerId })}
              >
                <Icon name="check" size={12} /> {t("Apply & save all ({0})", openApplicable.length)}
              </button>
            )}
          </div>
          {offered.map((e) => {
            const st = edits[e.path];
            return (
              <div key={`ok:${e.path}`} className="handoff-edit">
                <Icon name="file" size={12} />
                <span className="handoff-edit-path" title={e.path}>{e.path}</span>
                {e.isNew && <span className="handoff-badge">{t("new")}</span>}
                <span className="changes-plus">+{e.added ?? 0}</span>
                <span className="changes-minus">−{e.removed ?? 0}</span>
                <span className="lv-spacer" />
                {st?.state === "applied" ? (
                  <span className="handoff-ok"><Icon name="check" size={11} /> {t("Applied")}</span>
                ) : (
                  <>
                    {st?.state === "rejected" && <span className="lv-muted">{t("Rejected")}</span>}
                    <button type="button" className="lv-btn" onClick={() => send({ type: "handoffApply", answerId: a.answerId, path: e.path })}>
                      <Icon name="diff" size={12} /> {st?.state === "failed" ? t("Try again") : st?.state === "rejected" ? t("Review again") : t("Review diff")}
                    </button>
                  </>
                )}
                {st?.state === "failed" && st.reason && <span className="handoff-warn handoff-reason">{st.reason}</span>}
              </div>
            );
          })}
        </div>
      )}
      {refused.length > 0 && (
        <div className="handoff-edits refused">
          {refused.map((e, i) => (
            <div key={`no:${e.path}:${i}`} className="handoff-edit">
              <Icon name="warn" size={12} />
              <span className="handoff-edit-path" title={e.path}>{e.path}</span>
              <span className="handoff-warn handoff-reason">{t("not offered")}: {e.reason ?? ""}</span>
              <button
                type="button"
                className="sb-link handoff-link"
                onClick={() => send({
                  type: "handoffToAgyRaw",
                  text: `Gemini (Web) suggested a change to ${e.path}, but it could not be applied automatically (${e.reason ?? "mismatch"}). Please inspect ${e.path} and apply the intended change cleanly.`,
                })}
              >
                {t("Pass to {0}", agentLabel)}
              </button>
            </div>
          ))}
        </div>
      )}
      {a.needs.length > 0 && (
        <div className="handoff-need">
          <div className="handoff-sec-title">{t("Gemini (Web) needs {0} more files").replace("{0}", String(a.needs.length))}</div>
          <div className="lv-muted handoff-need-list">{a.needs.join(" · ")}</div>
          {a.suggestAgy && <div className="handoff-text">{t("Gemini asked for files a second time. {0} can read the project itself – consider asking {0} instead.", agentLabel)}</div>}
          <div className="handoff-actions">
            <button type="button" className={`lv-btn ${next === "needs" ? "primary" : "secondary"}`} onClick={() => send({ type: "handoffNeed", answerId: a.answerId })}>
              <Icon name="plus" size={12} /> {t("Add these files")}
            </button>
            {a.suggestAgy && <button type="button" className="lv-btn" onClick={() => onAskAgy(false)}>{t("Ask {0} instead", agentLabel)}</button>}
          </div>
        </div>
      )}
      <label className="handoff-newchat handoff-agents-opt">
        <input type="checkbox" checked={updateAgents} onChange={() => setUpdateAgents((v) => !v)} />
        <span>{t("Update AGENTS.md only if architecture/rules changed")}</span>
      </label>
      <div className="handoff-actions">
        <button type="button" className={`lv-btn ${next === "plan" ? "primary" : "secondary"}`} onClick={() => onAskAgyBrief(updateAgents)} title={t("Puts a concise execution briefing into the input field – nothing is sent")}>
          <Icon name="bolt" size={12} /> {t("Send plan to {0}", agentLabel)}
        </button>
        <button type="button" className="lv-btn secondary" onClick={() => onAskAgy(updateAgents)} title={t("Puts question and answer into the input field – nothing is sent")}>
          <Icon name="send" size={12} /> {t("Pass question & answer to {0}", agentLabel)}
        </button>
      </div>
    </div>
  );
}

export function HandoffNotice({ notice, packageId }: { notice: "empty" | "package" | "foreign"; packageId?: string }) {
  return (
    <div className="handoff-notice">
      <Icon name="info" size={12} />
      <span>
        {notice === "empty" ? t("The clipboard is empty. In Gemini (Web), copy the reply or /handoff block first.")
          : notice === "package" ? t("The clipboard still holds the package Levity copied. Send it in Gemini (Web), copy the reply or /handoff block, then click Paste answer again.")
          : t("This answer belongs to another Levity package ({0}). Use it anyway?").replace("{0}", packageId ?? "?")}
      </span>
      {notice === "foreign"
        ? <button type="button" className="lv-btn" onClick={() => send({ type: "handoffPaste", force: true })}>{t("Use anyway")}</button>
        : <button type="button" className="lv-btn" onClick={() => send({ type: "handoffPaste" })}>{t("Paste answer")}</button>}
    </div>
  );
}
