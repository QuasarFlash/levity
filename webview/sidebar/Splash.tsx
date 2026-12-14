// Startanimation der Seitenleiste: kurzes Intro beim echten Erststart, per Klick oder Tastatur sofort überspringbar.
import { useEffect, useRef, useState } from "react";
import logo from "../shared/logo.png?inline";
import { t } from "../shared/i18n";

const SHOW_MS = 650;
const LEAVE_MS = 300;

export function Splash({ onLeave, onDone }: { onLeave: () => void; onDone: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => { if (leaving) leave.current(); }, [leaving]);
  useEffect(() => {
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const show = reduced ? 150 : SHOW_MS;
    const out = reduced ? 150 : LEAVE_MS;
    const a = window.setTimeout(() => setLeaving(true), show);
    const b = window.setTimeout(() => done.current(), show + out);
    return () => { window.clearTimeout(a); window.clearTimeout(b); };
  }, []);
  const dismiss = () => {
    setLeaving(true);
    window.setTimeout(() => done.current(), LEAVE_MS);
  };
  return (
    <button
      type="button"
      className={`sp ${leaving ? "leave" : ""}`}
      aria-label={t("Skip intro animation")}
      onClick={dismiss}
    >
      <div className="sp-stage" aria-hidden="true">
        <div className="sp-ring" />
        <div className="sp-glow" />
        <img className="sp-logo" src={logo} alt="" />
      </div>
      <div className="sp-word" aria-hidden="true">Levity</div>
      <div className="sp-line" aria-hidden="true"><span /></div>
    </button>
  );
}
