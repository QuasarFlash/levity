// Gemini (Web) handoff cards: package preview (with mode presets, budget bar, grouped parts,
// execution mirror toggles), sent card, accepted/plain answers with diff review and recovery,
// and short clipboard notices. Levity never controls or scrapes the Gemini web page.
import { useEffect, useState } from "react";
import { isTalkMode, type ChatToHost, type HandoffAnswerView, type HandoffLevel, type HandoffMode, type HandoffNotebookStatus, type HandoffOpenResult, type HandoffPreview, type ProviderId } from "../../src/shared/protocol";
import type { HandoffSync } from "../../src/shared/handoffSync";
import { post } from "../shared/vscode";
import { t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import { Markdown } from "./Markdown";
import { fmtPct } from "../shared/format";
import { formatTokens } from "./exportMarkdown";

const send = (m: ChatToHost) => post(m);
const applyLabel = (n: number) => n === 1 ? t("Apply change") : t("Apply all {0} changes", n);
const fmt = (n: number) => `~${formatTokens(n)}`;

const levels = (): Array<[HandoffLevel, string, string]> => [
  ["question", t("Question only"), t("Question and selection")],
  ["normal", t("Normal"), t("Project map, project knowledge, open file, @-files, imports, problems, git diff")],
  ["large", t("Large"), t("Like Normal, plus whole files you choose")],
];

/** Arbeitsweisen von Levity Relay: Name und was sie tut. */
export const relayModes = (): Array<[HandoffMode, string, string]> => [
  ["chat", t("Ask"), t("Talk freely with Gemini (Web) about your question.")],
  ["plan", t("Plan"), t("Gemini (Web) works out a plan with you. Your agent carries it out later.")],
  ["grill", t("Grill me"), t("Gemini (Web) asks you one question at a time until the task is clear.")],
  ["review", t("Review"), t("Gemini (Web) looks for bugs, edge cases and missing tests.")],
  ["opinion", t("Second opinion"), t("Gemini (Web) checks the latest changes: keep, fix or undo.")],
  ["edit", t("Edit"), t("Gemini (Web) suggests changes right away, without a conversation.")],
];
/** Befehle, die im Gemini-Gespräch selbst funktionieren (die Anweisung dazu steckt im Paket). */
const GEMINI_COMMANDS: Array<[string, () => string]> = [
  ["/plan", () => t("Gemini (Web) works out a plan with you. Your agent carries it out later.")],
  ["/grill-me", () => t("Gemini (Web) asks you one question at a time until the task is clear.")],
  ["/review", () => t("Gemini (Web) looks for bugs, edge cases and missing tests.")],
  ["/ask", () => t("Back to a normal conversation")],
  ["/handoff", () => t("Sums everything up as a block for Levity")],
];
const modeName = (m: HandoffMode) => relayModes().find(([x]) => x === m)?.[1] ?? "";

function kindLabel(kind: string): string {
  switch (kind) {
    case "selection": return t("selection");
    case "openFile": return t("open file");
    case "mention": return t("@-file");
    case "import": return t("import");
    case "related": return t("matches your question");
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

/** Teile ohne Dateinamen heißen in der Sprache der Oberfläche, Dateien behalten ihren Namen. */
const partLabel = (x: { key: string; kind: string; label: string }) =>
  x.key.startsWith("mirror:") || x.kind === "map" || x.kind === "diff" ? kindLabel(x.kind) : x.label;

/** Kennzeichnet Bedienflächen und Hinweise von Levity selbst (kein KI-Text). */
const LevityTag = () => <span className="levity-tag">Levity</span>;

export function HandoffPreviewCard({ preview: p, sent, answered, notebookState, onChat, onDismiss }: {
  preview: HandoffPreview;
  sent?: { how: HandoffOpenResult; mac: boolean; followUp: boolean };
  notebookState?: { status: HandoffNotebookStatus | null; error?: string };
  /** Antwort liegt vor → Karte auf eine Zeile einklappen. */
  answered: boolean;
  onChat: (newChat: boolean) => void;
  onDismiss: () => void;
}) {
  const [showOther, setShowOther] = useState(false);
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (!p.needRound && !sent) send({ type: "handoffNotebookStatus" });
  }, [p.needRound, sent]);
  const update = (change: Omit<Extract<ChatToHost, { type: "handoffUpdate" }>, "type" | "id">) =>
    send({ type: "handoffUpdate", id: p.id, ...change });

  const activeParts = p.parts.filter((x) => !x.known && !x.dropped);
  const otherParts = p.parts.filter((x) => x.known || x.dropped);
  const includedCount = activeParts.filter((x) => !x.excluded).length;
  const hidden = p.findings.filter((f) => !f.unredacted).length;
  const included = activeParts.filter((x) => !x.excluded && x.kind !== "question").map((x) => partLabel(x));
  const names = included.length ? included.slice(0, 4).join(", ") + (included.length > 4 ? ` +${included.length - 4}` : "") : t("only your question");
  const pct = p.budget > 0 ? Math.min(100, Math.round((p.totalTokens / p.budget) * 100)) : 0;

  if (sent && answered) return (
    <div className="handoff-notice">
      <LevityTag />
      <Icon name="check" size={12} />
      <span className="handoff-notice-text">{t("Handed to Gemini (Web)")}{p.question.trim() && `: ${p.question.slice(0, 120)}`}</span>
    </div>
  );
  if (sent) {
    const keys = sent.mac ? "Cmd+V" : t("Ctrl+V");
    const showExternalBtn = sent.how !== "external" && !(sent.followUp && sent.how === "switch");
    return (
      <div className="handoff-card sent">
        <div className="handoff-head">
        <LevityTag />
          <Icon name="sparkles" size={13} />
          <span className="handoff-title">{p.mode === "opinion" ? `${t("Second opinion")} · ${t("Copied for Gemini (Web)")}` : p.isMirror && !p.question ? t("Mirrored to Gemini (Web)") : t("Copied for Gemini (Web)")}</span>
          <span className="lv-muted handoff-sub">{p.needRound ? t("requested files") : p.question.slice(0, 240)}</span>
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
            {p.mode === "grill" ? t("Answer Gemini's questions there. When everything is clear, type /handoff and copy the block.")
              : p.mode === "plan" ? t("Discuss the plan there. When you agree, type /handoff and copy the block.")
              : isTalkMode(p.mode)
              ? t("Want the changes in your code? Type /handoff there and copy the block. Otherwise just copy the answer.")
              : t("Copy the answer with the copy button below it.")}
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
          <button type="button" className="lv-btn" title={t("Takes the handoff back and puts your question into the input field again")} onClick={onDismiss}>
            <Icon name="x" size={12} /> {t("Cancel")}
          </button>
        </div>
        {sent.how === "integrated" && !sent.followUp && (
          <div className="handoff-text">{t("Sign in to Gemini there, otherwise it forgets the conversation after your first message.")}</div>
        )}
        <div className="handoff-text lv-muted">{t("With long thinking, Gemini can take several minutes before the first word appears. Don't reload the page while you wait.")}</div>
        <div className="handoff-text lv-muted">
          {t("Also works inside the Gemini chat:")} {GEMINI_COMMANDS.map(([cmd, tip]) => <code key={cmd} className="handoff-cmd" title={tip()}>{cmd}</code>)}
        </div>
        <div className="handoff-text lv-muted">
          {t("Wrong or closed Gemini chat?")}{" "}
          {!p.needRound && <button type="button" className="sb-link handoff-link" onClick={() => onChat(true)}>{t("Start a new Gemini chat")}</button>}
          {showExternalBtn && <>
            {!p.needRound && " · "}
            <button type="button" className="sb-link handoff-link" onClick={() => send({ type: "handoffOpenExternal" })}
              title={sent.how === "integrated" ? t("Sign-in problems in the built-in browser? Use your normal browser.") : t("Open Gemini (Web) in a normal browser tab")}>
              {t("Open in normal browser")}
            </button>
          </>}
        </div>
      </div>
    );
  }

  return (
    <div className="handoff-card">
      <div className="handoff-head">
        <Icon name="sparkles" size={13} />
        <span className="handoff-title">
          {p.needRound ? t("Gemini (Web) needs more files") : p.isMirror && !p.question && p.mode !== "opinion" ? t("Mirror to Gemini (Web)") : `Levity Relay · ${modeName(p.mode)}`}
        </span>
        <span className="lv-spacer" />
        <button type="button" className="lv-btn cb-icon" title={t("Close")} aria-label={t("Close")} onClick={onDismiss}><Icon name="x" size={11} /></button>
      </div>
      {p.question.trim() && !p.needRound && <div className="handoff-question">{p.question}</div>}
      <div className="handoff-text lv-muted">
        {p.question.trim() || p.needRound || p.mode === "opinion" ? t("Goes along: {0}", names) : t("No question yet – Gemini (Web) gets: {0}", names)}
      </div>
      {p.overBudget && <div className="handoff-warn">{p.level === "large" ? t("over the limit – Gemini may not read everything") : t("over the limit")}</div>}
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
      {p.canFollowUp && !p.needRound && (
        <div className="handoff-levels" role="radiogroup" aria-label={t("Gemini chat")}>
          {[false, true].map((fresh) => (
            <button key={String(fresh)} type="button" role="radio" aria-checked={p.newChat === fresh} className={`handoff-level ${p.newChat === fresh ? "on" : ""}`}
              title={fresh ? t("Opens a new Gemini chat and sends the whole state again") : t("Continues in the Gemini chat of this Levity chat and sends only what is new")}
              onClick={() => { if (p.newChat !== fresh) onChat(fresh); }}>
              {fresh ? t("New Gemini chat") : t("Continue Gemini chat")}
            </button>
          ))}
        </div>
      )}
      <div className="handoff-actions">
        <button type="button" className="lv-btn primary" onClick={() => send({ type: "handoffCopy", id: p.id })}>
          <Icon name="copy" size={12} /> {p.canFollowUp && !p.newChat ? t("Copy update & focus Gemini") : t("Copy & open Gemini")}
        </button>
        <button type="button" className="lv-btn" aria-expanded={more} onClick={() => setMore((v) => !v)}>
          <Icon name={more ? "chev-down" : "chev-right"} size={12} /> {t("More")}
        </button>
      </div>
      <div className="handoff-privacy lv-muted">
        {t("You paste this into Gemini (Web) yourself; Google's terms apply there. Don't share confidential code.")}
      </div>
      {more && (
        <div className="handoff-more">
      {!p.needRound && (
        <div className="handoff-controls">
          <div className="handoff-levels" role="radiogroup" aria-label={t("Mode")}>
            {relayModes().filter(([m]) => m !== "opinion" || p.mode === m).map(([m, label, tip]) => (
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
                <span className="handoff-part-name" title={partLabel(x)}>{partLabel(x)}</span>
                {partLabel(x) !== kindLabel(x.kind) && <span className="handoff-kind">{kindLabel(x.kind)}</span>}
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
      {p.skipped.length > 0 && (
        <div className="handoff-skipped lv-muted">
          {t("Not included")}: {p.skipped.map((s) => `${s.label} (${s.reason})`).join(" · ")}
        </div>
      )}
      {/* Nur für Nutzer mit Notebook-Pack; der Export steht auch in der Befehlspalette */}
      {!p.needRound && (p.slim || notebookState?.status?.exists) && (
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
        <div className="handoff-actions">
        {!p.needRound && (
          <button type="button" className="lv-btn" onClick={() => update({ addFiles: true })} title={t("Add whole files (level Large)")}>
            <Icon name="plus" size={12} /> {t("Add files…")}
          </button>
        )}
        </div>
        </div>
      )}
    </div>
  );
}

const needsLabel = (n: number) => n === 1 ? t("Gemini (Web) needs 1 more file") : t("Gemini (Web) needs {0} more files", n);

export function HandoffAnswerCard({ answer: a, edits, provider, discarded, onToggle, onAskAgy, onAskAgyBrief }: {
  answer: HandoffAnswerView;
  edits: Record<string, { state: "applied" | "rejected" | "failed" | "undone"; reason?: string }>;
  provider?: ProviderId;
  discarded: boolean;
  onToggle: () => void;
  onAskAgy: (updateAgents?: boolean) => void;
  onAskAgyBrief: (updateAgents?: boolean) => void;
}) {
  const [updateAgents, setUpdateAgents] = useState(false);
  const [more, setMore] = useState(false);
  const offered = a.edits.filter((e) => e.ok);
  const refused = a.edits.filter((e) => !e.ok);
  const openApplicable = offered.filter((e) => {
    const st = edits[e.path];
    return st?.state !== "applied" && st?.state !== "rejected";
  });
  // Eine zweite Meinung ohne Änderungen ist ein Urteil, kein Auftrag.
  // Genau ein hervorgehobener nächster Schritt: Änderungen, sonst fehlende Dateien, sonst Übergabe (nach dem Übernehmen keiner, sonst würde der Agent alles doppelt umsetzen)
  const next = a.status === "incomplete" ? "again" : openApplicable.length ? "edits" : a.needs.length ? "needs" : offered.length || a.mode === "opinion" ? "done" : "plan";
  const anyApplied = offered.some((e) => edits[e.path]?.state === "applied");
  const agentLabel = provider === "claude" ? "Claude" : "Antigravity";
  if (discarded) return (
    <div className="handoff-notice">
      <LevityTag />
      <span className="handoff-notice-text">{t("Pasted answer taken back. Copy the right one in Gemini (Web) and paste it again.")}</span>
      <button type="button" className="lv-btn" onClick={onToggle}><Icon name="refresh" size={12} /> {t("Restore")}</button>
    </div>
  );
  return (
    <div className="handoff-answer">
    <section className="gemini-reply" aria-label={t("Answer from Gemini (Web)")}>
      <div className="handoff-head">
        <Icon name="sparkles" size={14} />
        <span className="handoff-title">{t("Answer from Gemini (Web)")}</span>
        <span className="lv-muted handoff-sub">{t("pasted by you")}</span>
        {!anyApplied && (
          <button type="button" className="sb-link handoff-link" title={t("Pasted the wrong text? Take it back and paste again.")} onClick={onToggle}>{t("Take back")}</button>
        )}
        {a.status === "incomplete" && <span className="handoff-badge warn">{t("not finished")}</span>}
        {a.status === "foreign" && <span className="handoff-badge">{t("from another package")}</span>}
        {a.status === "plain" && <span className="handoff-badge">{t("free reply")}</span>}
      </div>
      {a.markdown.trim() ? <Markdown text={a.markdown} /> : <div className="lv-muted handoff-text">{t("(no answer text)")}</div>}
    </section>
    <div className="handoff-card">
      <LevityTag />
      {next === "again" && <div className="handoff-text">{t("Gemini was probably still writing when you copied. Wait until the answer is finished, copy it again and paste it here.")}</div>}
      {a.status === "plain" && (
        <div className="handoff-text lv-muted">
          {t("Free Markdown reply imported. Type /handoff in Gemini (Web) for a structured summary or diff block.")}
        </div>
      )}
      {offered.length > 0 && (
        <div className="handoff-edits">
          <div className="handoff-sec-title">{t("Suggested changes")}</div>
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
                  <span className="handoff-ok"><Icon name="check" size={11} /> {t("Applied and saved")}</span>
                ) : (
                  <>
                    {st?.state === "rejected" && <span className="lv-muted">{t("Rejected")}</span>}
                    {st?.state === "undone" && <span className="lv-muted">{t("Undone")}</span>}
                    <button type="button" className="sb-link handoff-link" onClick={() => send({ type: "handoffApply", answerId: a.answerId, path: e.path })}>
                      {t("View")}
                    </button>
                  </>
                )}
                {st?.state === "failed" && st.reason && <span className="handoff-warn handoff-reason">{st.reason}</span>}
              </div>
            );
          })}
          <div className="handoff-actions">
            {openApplicable.length > 0 && (
              <button type="button" className="lv-btn primary" title={t("Applies and saves everything. You can undo it afterwards.")} onClick={() => send({ type: "handoffApplyAll", answerId: a.answerId })}>
                <Icon name="check" size={12} /> {openApplicable.every((e) => edits[e.path]?.state === "undone") ? t("Redo") : applyLabel(openApplicable.length)}
              </button>
            )}
            {anyApplied && (
              <button type="button" className="lv-btn" onClick={() => send({ type: "handoffUndoAll", answerId: a.answerId })}>
                <Icon name="refresh" size={12} /> {t("Undo")}
              </button>
            )}
          </div>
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
          <div className="handoff-sec-title">{needsLabel(a.needs.length)}</div>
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
      <div className="handoff-actions">
        {next === "again" && (
          <button type="button" className="lv-btn primary" onClick={() => send({ type: "handoffPaste" })}>
            <Icon name="download" size={12} /> {t("Paste again")}
          </button>
        )}
        {next === "plan" && (
          <button type="button" className="lv-btn primary" onClick={() => onAskAgyBrief(updateAgents)} title={t("Puts a concise execution briefing into the input field – nothing is sent")}>
            <Icon name="bolt" size={12} /> {t("Let {0} do it", agentLabel)}
          </button>
        )}
        <button type="button" className="lv-btn" aria-expanded={more} onClick={() => setMore((v) => !v)}>
          <Icon name={more ? "chev-down" : "chev-right"} size={12} /> {t("More")}
        </button>
      </div>
      {more && (
        <div className="handoff-more">
          <div className="handoff-actions">
            {next !== "plan" && (
              <button type="button" className="lv-btn secondary" onClick={() => onAskAgyBrief(updateAgents)} title={t("Puts a concise execution briefing into the input field – nothing is sent")}>
                <Icon name="bolt" size={12} /> {t("Let {0} do it", agentLabel)}
              </button>
            )}
            <button type="button" className="lv-btn secondary" onClick={() => onAskAgy(updateAgents)} title={t("Puts question and answer into the input field – nothing is sent")}>
              <Icon name="send" size={12} /> {t("Pass question & answer to {0}", agentLabel)}
            </button>
          </div>
          <label className="handoff-newchat handoff-agents-opt">
            <input type="checkbox" checked={updateAgents} onChange={() => setUpdateAgents((v) => !v)} />
            <span>{t("Update AGENTS.md only if architecture/rules changed")}</span>
          </label>
        </div>
      )}
    </div>
    </div>
  );
}

export function HandoffNotice({ notice, packageId }: { notice: "empty" | "package" | "foreign"; packageId?: string }) {
  return (
    <div className="handoff-notice">
      <LevityTag />
      <Icon name="info" size={12} />
      <span className="handoff-notice-text">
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

/** Eine Zeile über dem Eingabefeld: Wer ist auf welchem Stand, und was ist der eine nächste Schritt? */
export function HandoffSyncBar({ sync, busy, onUpdate, onHide }: { sync: HandoffSync; busy: boolean; onUpdate: () => void; onHide: () => void }) {
  const { files, turns } = sync.pending;
  const behind = files === 1 ? t("Gemini (Web) is missing 1 changed file")
    : files ? t("Gemini (Web) is missing {0} changed files", files)
      : t("Gemini (Web) is missing the latest messages");
  const [text, label, act] = ((): [string, string?, (() => void)?] => {
    switch (sync.step) {
      case "paste": return [t("Waiting for the answer from Gemini (Web)"), t("Paste answer"), () => send({ type: "handoffPaste" })];
      case "review": return [
        sync.paths.length === 1 ? t("Gemini (Web) suggests 1 change") : t("Gemini (Web) suggests {0} changes", sync.paths.length),
        applyLabel(sync.paths.length), () => send({ type: "handoffApplyAll", answerId: sync.answerId }),
      ];
      case "needs": return [needsLabel(sync.count), t("Add these files"), () => send({ type: "handoffNeed", answerId: sync.answerId })];
      // Mitten in einer Antwort wäre der Stand halb fertig
      case "update": return busy ? [t("Gemini (Web) can be updated after this answer")] : [behind, t("Update Gemini (Web)"), onUpdate];
      case "synced": return [t("Gemini (Web) has the latest state of this chat")];
    }
  })();
  const alsoBehind = sync.step !== "update" && !busy && (files > 0 || turns > 0);
  return (
    <div className={`handoff-sync ${sync.step}`} role="status">
      <Icon name={sync.step === "synced" ? "check" : "sparkles"} size={12} />
      <span className="handoff-sync-text">{text}{alsoBehind && <span className="lv-muted"> · {behind}</span>}</span>
      {alsoBehind && <button type="button" className="sb-link handoff-link" onClick={onUpdate}>{t("Update Gemini (Web)")}</button>}
      {label && act && <button type="button" className="lv-btn primary" onClick={act}>{label}</button>}
      <button type="button" className="lv-btn cb-icon" title={t("Hide until the next handoff")} aria-label={t("Hide until the next handoff")} onClick={onHide}><Icon name="x" size={11} /></button>
    </div>
  );
}
