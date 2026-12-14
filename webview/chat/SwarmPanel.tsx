// Schwarm-Ansicht über dem Eingabefeld: Ziel, Mitglieder mit Status/Modell/Aufgabe und die Pinnwand.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SwarmMember, SwarmPost, SwarmState } from "../../src/shared/protocol";
import { Icon } from "../shared/Icon";
import { t } from "../shared/i18n";

const ACTIVITY_LABEL: Record<SwarmMember["activity"], string> = { working: "working", waiting: "waiting", stopped: "stopped" };
const ACTIVITY_TONE: Record<SwarmMember["activity"], string> = { working: "run", waiting: "muted", stopped: "err" };

/** Kurzer Modellname: "claude-sonnet-4-5-low" → "sonnet 4.5 low". */
export function shortModel(model?: string): string {
  if (!model) return "";
  return model.replace(/^(claude|gemini|gpt)-/, "").replace(/-(\d+)-(\d+)/, " $1.$2").replace(/-/g, " ");
}

/** Feste Farbe je Mitglied (aus dem Namen), damit man Beiträge schnell zuordnet. */
function hue(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function PostText({ text }: { text: string }) {
  const parts = text.split(/(@[\w.-]+|\[done\])/gi);
  return (
    <span className="swarm-text">
      {parts.map((p, i) => /^@/.test(p) ? <span key={i} className="swarm-mention">{p}</span>
        : /^\[done\]$/i.test(p) ? <span key={i} className="lv-pill swarm-done">{t("done")}</span>
        : <span key={i}>{p}</span>)}
    </span>
  );
}

export function SwarmPanel({ swarm }: { swarm: SwarmState }) {
  const [open, setOpen] = useState(true);
  const [filter, setFilter] = useState<string | null>(null);
  const board = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const working = swarm.members.filter((m) => m.activity === "working").length;
  const posts: SwarmPost[] = filter ? swarm.board.filter((p) => p.agent === filter || p.mentions.includes(filter)) : swarm.board;

  useEffect(() => { if (filter && !swarm.members.some((m) => m.name === filter)) setFilter(null); }, [swarm.members, filter]);
  useLayoutEffect(() => {
    const el = board.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [posts.length, open, filter]);

  return (
    <div className={`swarm ${open ? "open" : ""}`}>
      <button className="swarm-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name={open ? "chev-down" : "chev-right"} size={12} />
        <Icon name="agents" size={13} />
        <span className="swarm-title">{t("Swarm")}{swarm.title ? `: ${swarm.title}` : ""}</span>
        <span className="lv-pill exp-pill" title={t("Experimental: based on agy's internal data, tested only briefly.")}>{t("experimental")}</span>
        <span className="swarm-meta">
          {working > 0 && <><span className="lv-dot run" /> {working} {t("working")} · </>}
          {swarm.members.length} {t("members")} · {swarm.totalPosts} {t("posts")}
        </span>
      </button>
      {open && (
        <div className="swarm-body">
          <div className="lv-muted swarm-note">{t("Experimental agy /swarm view. For repeatable multi-stage workflows, use Team presets in Agent Studio.")}</div>
          {swarm.goal && (
            <div className="swarm-goal"><strong>{swarm.goal.title}</strong>{swarm.goal.line && <span className="lv-muted"> — {swarm.goal.line}</span>}</div>
          )}
          <div className="swarm-members">
            {swarm.members.map((m) => (
              <button key={m.name} className={`swarm-member ${filter === m.name ? "on" : ""} ${m.activity}`}
                style={{ ["--member-hue" as string]: hue(m.name) }}
                title={[`${m.name} (${m.role})`, m.task, m.model, m.phase, m.lastActiveAt ? `${t("Last activity")}: ${new Date(m.lastActiveAt).toLocaleTimeString()}` : "", t("Click to show only this member's posts")].filter(Boolean).join("\n")}
                onClick={() => setFilter(filter === m.name ? null : m.name)}>
                <span className={`lv-dot ${ACTIVITY_TONE[m.activity]}`} />
                <span className="swarm-member-name">{m.name}</span>
                {m.role === "coordinator" && <span className="lv-pill">{t("lead")}</span>}
                {m.done && <Icon name="check" size={11} />}
                <span className="swarm-member-sub">{t(ACTIVITY_LABEL[m.activity])}{m.model ? ` · ${shortModel(m.model)}` : ""}</span>
                {m.task && <span className="swarm-member-task">{m.task}</span>}
              </button>
            ))}
          </div>
          {swarm.threads.length > 0 && (
            <div className="swarm-threads">
              {swarm.threads.map((th) => (
                <span key={th.id} className="swarm-thread" title={th.goal}>{th.title} <span className="lv-muted">· {th.tasks.join(", ")}</span></span>
              ))}
            </div>
          )}
          <div className="swarm-board" ref={board}
            onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30; }}>
            {posts.length === 0 && <div className="lv-muted swarm-empty">{t("No posts on the board yet.")}</div>}
            {posts.map((p) => (
              <div key={p.seq} className={`swarm-post ${p.kind === "brief" ? "brief" : ""} ${p.done ? "done" : ""}`}>
                <span className="swarm-seq">#{p.seq}</span>
                <span className="swarm-agent" style={{ ["--member-hue" as string]: hue(p.agent) }}>{p.agent}</span>
                {p.kind === "brief" && <span className="lv-pill">{t("brief")}</span>}
                {p.channel && <span className="lv-pill">#{p.channel}</span>}
                <PostText text={p.text} />
                {p.time && <span className="swarm-time">{p.time.slice(11, 16)}</span>}
              </div>
            ))}
          </div>
          {filter && <button className="lv-btn swarm-clear" onClick={() => setFilter(null)}><Icon name="x" size={11} /> {t("Show all posts")}</button>}
        </div>
      )}
    </div>
  );
}
