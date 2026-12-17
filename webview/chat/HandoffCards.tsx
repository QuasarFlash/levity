// Gemini-Übergabe im Chat: Vorschau des Pakets, Hinweis nach dem Kopieren, übernommene Antwort
// ("Gemini (extern)") mit Änderungen und Nachforderungen. Levity öffnet nur die Seite – einfügen,
// absenden und kopieren macht der Nutzer.
import type { ChatToHost, HandoffAnswerView, HandoffLevel, HandoffOpenResult, HandoffPreview } from "../../src/shared/protocol";
import { post } from "../shared/vscode";
import { t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import { Markdown } from "./Markdown";
import { formatTokens } from "./exportMarkdown";

const send = (m: ChatToHost) => post(m);
const fmt = (n: number) => `~${formatTokens(n)}`;

const levels = (): Array<[HandoffLevel, string, string]> => [
  ["question", t("Question only"), t("Question and selection")],
  ["normal", t("Normal"), t("Project map, project knowledge, open file, @-files, imports, problems, git diff")],
  ["large", t("Large"), t("Like Normal, plus whole files you choose")],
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
    case "large": return t("whole file");
    case "need": return t("requested");
    default: return kind;
  }
}

export function HandoffPreviewCard({ preview: p, sent, onDismiss }: {
  preview: HandoffPreview; sent?: { how: HandoffOpenResult; mac: boolean; followUp: boolean }; onDismiss: () => void;
}) {
  const update = (change: Omit<Extract<ChatToHost, { type: "handoffUpdate" }>, "type" | "id">) => send({ type: "handoffUpdate", id: p.id, ...change });
  const included = p.parts.filter((x) => !x.excluded && !x.known && !x.dropped);
  const hidden = p.findings.filter((f) => !f.unredacted).length;
  if (sent) {
    const keys = sent.mac ? "Cmd+V" : "Ctrl+V";
    return (
      <div className="handoff-card sent">
        <div className="handoff-head">
          <Icon name="sparkles" size={13} />
          <span className="handoff-title">{t("Question for Gemini")}</span>
          <span className="lv-muted handoff-sub">{p.needRound ? t("requested files") : p.question.slice(0, 80)}</span>
        </div>
        <div className="handoff-text">
          {sent.how === "switch"
            ? t("Copied. Switch to your Gemini tab, paste with {0} and send. Then copy the code block there.").replace("{0}", keys)
            : t("Copied. In Gemini, paste with {0} and send. Then copy the code block there.").replace("{0}", keys)}
        </div>
        <div className="handoff-actions">
          <button type="button" className="lv-btn primary" onClick={() => send({ type: "handoffPaste" })}>
            <Icon name="download" size={12} /> {t("Paste answer")}
          </button>
          <button type="button" className="lv-btn" onClick={() => send({ type: "handoffOpenExternal" })} title={t("Sign-in problems in the built-in browser? Use your normal browser.")}>
            <Icon name="globe" size={12} /> {t("Open in normal browser")}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="handoff-card">
      <div className="handoff-head">
        <Icon name="sparkles" size={13} />
        <span className="handoff-title">{p.needRound ? t("Gemini needs more files") : t("Ask Gemini (via clipboard)")}</span>
        <span className="lv-spacer" />
        <button type="button" className="lv-btn cb-icon" title={t("Close")} onClick={onDismiss}><Icon name="x" size={11} /></button>
      </div>
      {!p.needRound && (
        <div className="handoff-levels" role="radiogroup" aria-label={t("Context")}>
          {levels().map(([lvl, label, tip]) => (
            <button key={lvl} type="button" role="radio" aria-checked={p.level === lvl} className={`handoff-level ${p.level === lvl ? "on" : ""}`}
              title={tip} onClick={() => update({ level: lvl })}>{label}</button>
          ))}
        </div>
      )}
      {p.parts.length > 0 && (
        <ul className="handoff-parts">
          {p.parts.map((x) => (
            <li key={x.key} className={`handoff-part ${x.excluded ? "off" : ""}`}>
              <label>
                <input type="checkbox" checked={!x.excluded} disabled={!x.removable} onChange={() => update({ toggle: x.key })} />
                <span className="handoff-part-name" title={x.label}>{x.label}</span>
                <span className="handoff-kind">{kindLabel(x.kind)}</span>
              </label>
              <span className="handoff-part-meta">
                {x.known ? <span className="lv-muted">{t("already known")}</span>
                  : x.dropped ? <span className="handoff-warn">{t("left out (size limit)")}</span>
                  : x.excluded ? <span className="lv-muted">–</span>
                  : <>{fmt(x.tokens)}{x.truncated && <span className="handoff-warn"> · {t("truncated")}</span>}</>}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className={`handoff-total ${p.overBudget ? "over" : ""}`}>
        {t("Total")}: <strong>{fmt(p.totalTokens)}</strong> {t("tokens")} · {t("limit")} {formatTokens(p.budget)}
        {p.overBudget && <span> · {p.level === "large" ? t("over the limit – Gemini may not read everything") : t("over the limit")}</span>}
        <span className="lv-muted"> · {included.length} {t("parts")}</span>
      </div>
      {p.findings.length > 0 && (
        <div className="handoff-secrets">
          <div className="handoff-secrets-head"><Icon name="warn" size={12} /> {t("Redacted {0} possible secrets").replace("{0}", String(hidden))}</div>
          {p.findings.map((f) => (
            <div key={f.id} className="handoff-secret">
              <span>{f.part}:{f.line} · {f.kind} · <code>{f.sample}</code></span>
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
      {p.canFollowUp && !p.needRound && (
        <label className="handoff-newchat">
          <input type="checkbox" checked={p.newChat} onChange={() => update({ newChat: !p.newChat })} />
          {t("New Gemini chat (send everything again)")}
        </label>
      )}
      <div className="handoff-actions">
        <button type="button" className="lv-btn primary" onClick={() => send({ type: "handoffCopy", id: p.id })}>
          <Icon name="copy" size={12} /> {t("Copy & open Gemini")}
        </button>
        {!p.needRound && (
          <button type="button" className="lv-btn" onClick={() => update({ addFiles: true })} title={t("Add whole files (level Large)")}>
            <Icon name="plus" size={12} /> {t("Add files…")}
          </button>
        )}
      </div>
      <div className="handoff-privacy lv-muted">
        {t("You paste this into the Gemini web app yourself; Google's terms apply there. Don't share confidential code.")}
      </div>
    </div>
  );
}

export function HandoffAnswerCard({ answer: a, edits, onAskAgy }: {
  answer: HandoffAnswerView;
  edits: Record<string, { state: "applied" | "rejected" | "failed"; reason?: string }>;
  onAskAgy: () => void;
}) {
  const offered = a.edits.filter((e) => e.ok);
  const refused = a.edits.filter((e) => !e.ok);
  return (
    <div className="handoff-card answer">
      <div className="handoff-head">
        <Icon name="sparkles" size={13} />
        <span className="handoff-title">{t("Gemini (external)")}</span>
        {a.status === "incomplete" && <span className="handoff-badge warn">{t("incomplete – no changes offered")}</span>}
        {a.status === "foreign" && <span className="handoff-badge">{t("from another package")}</span>}
        {a.status === "plain" && <span className="handoff-badge">{t("plain text")}</span>}
      </div>
      {a.markdown.trim() ? <Markdown text={a.markdown} /> : <div className="lv-muted handoff-text">{t("(no answer text)")}</div>}
      {offered.length > 0 && (
        <div className="handoff-edits">
          <div className="handoff-sec-title">{t("Suggested changes")} <span className="lv-muted">· {t("each one is shown as a diff first")}</span></div>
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
                {st?.state === "applied" ? <span className="handoff-ok"><Icon name="check" size={11} /> {t("Applied")}</span>
                  : st?.state === "rejected" ? <span className="lv-muted">{t("Rejected")}</span>
                  : <button type="button" className="lv-btn" onClick={() => send({ type: "handoffApply", answerId: a.answerId, path: e.path })}>
                      <Icon name="diff" size={12} /> {st?.state === "failed" ? t("Try again") : t("Review diff")}
                    </button>}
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
            </div>
          ))}
        </div>
      )}
      {a.needs.length > 0 && (
        <div className="handoff-need">
          <div className="handoff-sec-title">{t("Gemini needs {0} more files").replace("{0}", String(a.needs.length))}</div>
          <div className="lv-muted handoff-need-list">{a.needs.join(" · ")}</div>
          {a.suggestAgy && <div className="handoff-text">{t("Gemini asked for files a second time. agy can read the project itself – consider asking agy instead.")}</div>}
          <div className="handoff-actions">
            <button type="button" className="lv-btn primary" onClick={() => send({ type: "handoffNeed", answerId: a.answerId })}>
              <Icon name="plus" size={12} /> {t("Add these files")}
            </button>
            {a.suggestAgy && <button type="button" className="lv-btn" onClick={onAskAgy}>{t("Ask agy instead")}</button>}
          </div>
        </div>
      )}
      <div className="handoff-actions">
        <button type="button" className="lv-btn" onClick={onAskAgy} title={t("Puts question and answer into the input field – nothing is sent")}>
          <Icon name="send" size={12} /> {t("Pass to agy")}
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
        {notice === "empty" ? t("The clipboard is empty. In Gemini, copy the code block of the answer first.")
          : notice === "package" ? t("The clipboard still holds the package Levity copied. Send it in Gemini, copy the code block of the answer, then click Paste answer again.")
          : t("This answer belongs to another Levity package ({0}). Use it anyway?").replace("{0}", packageId ?? "?")}
      </span>
      {notice === "foreign"
        ? <button type="button" className="lv-btn" onClick={() => send({ type: "handoffPaste", force: true })}>{t("Use anyway")}</button>
        : <button type="button" className="lv-btn" onClick={() => send({ type: "handoffPaste" })}>{t("Paste answer")}</button>}
    </div>
  );
}
