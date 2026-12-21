// Formatiertes Lese-Overlay für angeklickte Markdown-Dateien (z. B. walkthrough.md) direkt im Chat.
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ChatToHost, MarkdownOverlayDoc } from "../../src/shared/protocol";
import { Icon } from "../shared/Icon";
import { t } from "../shared/i18n";
import { post } from "../shared/vscode";
import { Markdown } from "./Markdown";

export function MarkdownOverlay({
  doc,
  canGoBack,
  onBack,
  onClose,
}: {
  doc: MarkdownOverlayDoc | null;
  canGoBack: boolean;
  onBack: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [copied, setCopied] = useState(false);

  // Native <dialog> per showModal() öffnen/schließen (Top-Layer, Fokus-Falle, Esc, Rücksprung zum Auslöser)
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (doc) {
      if (!dialog.open) dialog.showModal();
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
    } else if (dialog.open) {
      dialog.close();
    }
  }, [doc]);

  // Fallback für Light-Dismiss (Klick auf Backdrop), falls closedby="any" nicht unterstützt wird
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;
    const outside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    const onDown = (e: PointerEvent) => { pressedOutside = outside(e); };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && outside(e) && dialog.open) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, []);

  useEffect(() => { setCopied(false); }, [doc?.path]);

  function handleClose() {
    if (dialogRef.current) dialogRef.current.returnValue = "";
    onClose();
  }

  function copyMarkdown() {
    if (!doc) return;
    navigator.clipboard.writeText(doc.content).catch(() => post<ChatToHost>({ type: "copy", text: doc.content }));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  function openInEditor() {
    if (!doc) return;
    const href = doc.line ? `${doc.path}#L${doc.line}` : doc.path;
    post<ChatToHost>({ type: "openLink", href, forceEditor: true });
    dialogRef.current?.close();
  }

  return (
    <dialog
      ref={dialogRef}
      className="md-overlay"
      aria-labelledby={titleId}
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={handleClose}
    >
      {doc && (
        <>
          <header className="md-overlay-head">
            {canGoBack && (
              <button type="button" className="lv-btn cb-icon" title={t("Back")} aria-label={t("Back")} onClick={onBack}>
                <Icon name="arrow-left" size={13} />
              </button>
            )}
            <Icon name="file" size={14} />
            <div className="md-overlay-title-wrap">
              <h1 id={titleId} className="md-overlay-title">{doc.title}</h1>
              {doc.rel && doc.rel !== doc.title && (
                <span className="md-overlay-path lv-muted" title={doc.path}>{doc.rel}</span>
              )}
            </div>
            <div className="md-overlay-actions">
              <button type="button" className="lv-btn secondary md-overlay-btn" onClick={copyMarkdown} title={t("Copy")}>
                <Icon name={copied ? "check" : "copy"} size={12} />
                <span>{copied ? t("Copied") : t("Copy")}</span>
              </button>
              <button type="button" className="lv-btn secondary md-overlay-btn" onClick={openInEditor} title={t("Open raw Markdown in editor")}>
                <Icon name="edit" size={12} />
                <span>{t("Open in editor")}</span>
              </button>
              <button
                type="button"
                className="lv-btn cb-icon md-overlay-close"
                autoFocus
                title={t("Close")}
                aria-label={t("Close")}
                onClick={() => dialogRef.current?.close()}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          </header>
          <div className="md-overlay-body" ref={bodyRef}>
            <div className="md-overlay-article">
              <Markdown text={doc.content} basePath={doc.path} />
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}
