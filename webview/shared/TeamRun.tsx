// Startmaske für Team-Vorlagen: Mitglieder als kleine Agentenkarten, darunter der Auftrag.
// Gemeinsam genutzt von Seitenleiste und Agent Studio. Die Stile (teamRun.css) bindet jede Seite per @import ein.
import { useEffect, useRef, useState } from "react";
import type { TeamMember } from "../../src/shared/protocol";
import { Icon } from "./Icon";
import { t } from "./i18n";
import { teamStages } from "../../src/shared/team";

export interface RunnableTeam { id: string; name: string; crew: TeamMember[] }

const MODEL: Record<string, string> = { flash_lite: "Flash-Lite", flash: "Flash", pro: "Pro" };
/** Feste Farbe je Agentenname (gleicher Name → gleiche Farbe). */
export function agentHue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

export function MemberCard({ m, stage }: { m: TeamMember; stage?: number }) {
  const self = m.agent === "self";
  const name = self ? t("Helper (Antigravity itself)") : m.agent;
  return (
    <div className="tr-card" style={{ ["--tr-hue" as string]: String(agentHue(m.agent)) }}>
      <span className="tr-avatar" aria-hidden="true"><Icon name={self ? "bot" : "user"} size={13} /></span>
      <div className="tr-card-text">
        <div className="tr-card-head">
          <span className="tr-card-name">{name}</span>
          <span className="tr-chip">{MODEL[m.model] ?? t("Same as parent")}</span>
          {stage !== undefined && <span className="tr-chip tr-stage">{t("Stage")} {stage + 1}</span>}
        </div>
        <div className="tr-card-brief">{m.brief || t("No brief – Antigravity decides what this member does.")}</div>
      </div>
    </div>
  );
}

export function TeamRunDialog({ team, onRun, onClose, onEdit }: { team: RunnableTeam; onRun: (task: string) => void; onClose: () => void; onEdit?: () => void }) {
  const [task, setTask] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Fokus bleibt im Dialog, Escape schließt immer, danach geht der Fokus zurück
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    area.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeRef.current(); return; }
      if (e.key !== "Tab" || !dialog.current) return;
      const f = [...dialog.current.querySelectorAll<HTMLElement>("button:not(:disabled), textarea, input, select")];
      if (!f.length) return;
      const inside = dialog.current.contains(document.activeElement);
      if (!inside || (e.shiftKey && document.activeElement === f[0])) { e.preventDefault(); f[e.shiftKey ? f.length - 1 : 0].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("keydown", onKey, true); if (before?.isConnected) before.focus(); };
  }, []);
  const stages = teamStages(team.crew);
  const staged = Math.max(0, ...stages) > 0;
  const run = () => { if (task.trim()) { onRun(task.trim()); onClose(); } };
  return (
    <div className="tr-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialog} className="tr-dialog" role="dialog" aria-modal="true" aria-labelledby="tr-title">
        <header className="tr-head">
          <span className="tr-badge"><Icon name="users" size={15} /></span>
          <div className="tr-head-text">
            <span className="tr-kicker">{t("Run team")}</span>
            <h2 id="tr-title">{team.name}</h2>
          </div>
          <button className="lv-btn tr-x" onClick={onClose} title={t("Cancel")} aria-label={t("Cancel")}><Icon name="x" size={14} /></button>
        </header>

        <div className="tr-flow" aria-label={t("Members")}>
          <div className="tr-lead"><Icon name="message" size={11} /> {t("Your task")} <span className="tr-arrow">→</span> Antigravity <span className="tr-arrow">→</span> {team.crew.length} {t(team.crew.length === 1 ? "member" : "members")}
            {staged && <> · {Math.max(...stages) + 1} {t("stages")}</>}</div>
          <div className="tr-crew">{team.crew.map((m, i) => <MemberCard key={i} m={m} stage={staged ? stages[i] : undefined} />)}</div>
        </div>

        <label className="tr-task">
          <span>{t("What should the team work on?")}</span>
          <textarea ref={area} rows={4} value={task} placeholder={t("e.g. Review the changes in src/payments and suggest fixes")}
            onChange={(e) => setTask(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(); } }} />
        </label>
        <p className="tr-note">{staged ? t("Antigravity starts the members stage by stage in a new chat – each stage in parallel, with the results of the stage before – and combines everything at the end.") : t("Antigravity starts the members as subagents in parallel in a new chat and collects their results.")}</p>

        <footer className="tr-foot">
          {onEdit && <button className="sb-link tr-edit" onClick={() => { onEdit(); onClose(); }}><Icon name="edit" size={11} /> {t("Edit team")}</button>}
          <span className="tr-spacer" />
          <span className="tr-hint">Ctrl+Enter</span>
          <button className="lv-btn secondary" onClick={onClose}>{t("Cancel")}</button>
          <button className="lv-btn primary tr-run" disabled={!task.trim()} onClick={run}><Icon name="play" size={11} /> {t("Run in a new chat")}</button>
        </footer>
      </div>
    </div>
  );
}
