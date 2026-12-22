// Änderungskarte am Ende einer Antwort: welche Dateien agy geändert hat, mit Diff, geführtem Review und Rückgängig.
import { useState } from "react";
import type { ChangeSet, ChatToHost } from "../../src/shared/protocol";
import { Icon } from "../shared/Icon";
import { t } from "../shared/i18n";
import { post } from "../shared/vscode";
import { Bullet } from "./Blocks";

const send = (m: ChatToHost) => post(m);

export function ChangesCard({ set, undone, onCopyPr, onMirrorToGemini }: {
  set: ChangeSet; undone: string[]; onCopyPr?: () => void; onMirrorToGemini?: () => void;
}) {
  const [reviewIdx, setReviewIdx] = useState<number | null>(null);
  const [reviewed, setReviewed] = useState<string[]>([]);
  const isUndone = (p: string) => undone.includes(p);
  const isReviewed = (p: string) => reviewed.includes(p);
  const added = set.files.reduce((n, f) => n + f.added, 0);
  const removed = set.files.reduce((n, f) => n + f.removed, 0);
  const open = set.files.filter((f) => f.undoable && !isUndone(f.path));
  const label = set.files.length === 1 ? t("1 file changed") : `${set.files.length} ${t("files changed")}`;
  const current = reviewIdx !== null ? set.files[Math.min(reviewIdx, set.files.length - 1)] : undefined;

  function openAt(idx: number) {
    const clamped = ((idx % set.files.length) + set.files.length) % set.files.length;
    setReviewIdx(clamped);
    const f = set.files[clamped];
    if (f) send({ type: "showChange", setId: set.id, path: f.path });
  }

  function markReviewedAndNext(path: string) {
    setReviewed((cur) => (cur.includes(path) ? cur : [...cur, path]));
    if (reviewIdx !== null && reviewIdx + 1 < set.files.length) {
      openAt(reviewIdx + 1);
    } else {
      setReviewIdx(null);
    }
  }

  return (
    <div className="tl-row">
      <Bullet tone="ok" />
      <div className="tl-body">
        <div className="changes-card">
          <div className="changes-head">
            <Icon name="diff" size={13} />
            <strong>{label}</strong>
            <span className="changes-plus">+{added}</span>
            <span className="changes-minus">−{removed}</span>
            {reviewed.length > 0 && (
              <span className="lv-pill changes-reviewed-pill">{reviewed.length}/{set.files.length} {t("reviewed")}</span>
            )}
            <span className="cb-spacer" />
            {set.files.length >= 2 && (
              <button type="button" className={`lv-btn ${reviewIdx !== null ? "primary" : "secondary"} changes-review-btn`}
                onClick={() => (reviewIdx !== null ? setReviewIdx(null) : openAt(0))}>
                <Icon name="eye" size={12} /> {reviewIdx !== null ? t("Done reviewing") : t("Review changes")}
              </button>
            )}
            {onMirrorToGemini && (
              <button type="button" className="lv-btn changes-mirror-btn" title={t("Mirror results, thoughts, and changes back to your Gemini (Web) chat")} aria-label={t("Mirror to Gemini (Web)")} onClick={onMirrorToGemini}>
                <Icon name="sparkles" size={12} /> <span>{t("Mirror to Gemini (Web)")}</span>
              </button>
            )}
            {onCopyPr && (
              <button type="button" className="lv-btn changes-pr-btn" title={t("Copy PR summary")} aria-label={t("Copy PR summary")} onClick={onCopyPr}>
                <Icon name="copy" size={12} /> <span>{t("PR summary")}</span>
              </button>
            )}
            {open.length > 1 && (
              <button type="button" className="lv-btn changes-undo-all" onClick={() => send({ type: "undoChanges", setId: set.id })}>
                <Icon name="refresh" size={12} /> {t("Undo all")}
              </button>
            )}
          </div>
          {current && reviewIdx !== null && (
            <div className="changes-review-bar" role="region" aria-label={t("Guided diff review")}>
              <span className="changes-review-step">{t("File {0} of {1}", reviewIdx + 1, set.files.length)}</span>
              <span className="changes-review-name lv-mono" title={current.path}>{current.rel}</span>
              <span className="cb-spacer" />
              <button type="button" className="lv-btn cb-icon" title={t("Previous file")} onClick={() => openAt(reviewIdx - 1)}>
                <Icon name="arrow-left" size={12} />
              </button>
              <button type="button" className="lv-btn cb-icon" title={t("Next file")} onClick={() => openAt(reviewIdx + 1)}>
                <Icon name="arrow-right" size={12} />
              </button>
              <button type="button" className="lv-btn primary" onClick={() => markReviewedAndNext(current.path)}>
                <Icon name="check" size={12} /> {reviewIdx + 1 < set.files.length ? t("Keep & next") : t("Keep")}
              </button>
              {current.undoable && !isUndone(current.path) && (
                <button type="button" className="lv-btn secondary" onClick={() => send({ type: "undoChanges", setId: set.id, paths: [current.path] })}>
                  <Icon name="refresh" size={12} /> {t("Undo")}
                </button>
              )}
            </div>
          )}
          {set.files.map((f, idx) => {
            const done = isUndone(f.path);
            const rev = isReviewed(f.path);
            const active = reviewIdx === idx;
            const name = f.rel.slice(f.rel.lastIndexOf("/") + 1);
            const dir = f.rel.includes("/") ? f.rel.slice(0, f.rel.lastIndexOf("/")) : "";
            return (
              <div key={f.path} className={`changes-row ${done ? "undone" : ""} ${active ? "reviewing" : ""}`}>
                <span className={`changes-status ${f.status}`} title={t(f.status === "added" ? "new file" : f.status === "deleted" ? "deleted" : "modified")}>
                  {f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"}
                </span>
                <button type="button" className="changes-file" onClick={() => { if (reviewIdx !== null) setReviewIdx(idx); send({ type: "showChange", setId: set.id, path: f.path }); }} title={f.path}>
                  <span className="changes-name">{name}</span>
                  {dir && <span className="changes-dir lv-muted">{dir}</span>}
                </button>
                {rev && !done && <span className="changes-rev-mark" title={t("Reviewed")}><Icon name="check" size={11} /></span>}
                {f.undoable && <span className="changes-stat"><span className="changes-plus">+{f.added}</span> <span className="changes-minus">−{f.removed}</span></span>}
                {done ? (
                  <span className="lv-muted changes-note">{t("undone")}</span>
                ) : f.undoable ? (
                  <button type="button" className="lv-btn changes-undo" title={t("Undo this file")} onClick={() => send({ type: "undoChanges", setId: set.id, paths: [f.path] })}>
                    <Icon name="refresh" size={12} />
                  </button>
                ) : (
                  <span className="lv-muted changes-note" title={t("The original state of this file is unknown.")}>{t("no undo")}</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
