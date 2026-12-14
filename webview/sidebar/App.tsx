import { useEffect, useMemo, useRef, useState } from "react";
import type { HostToSidebar, SessionListItem, SetupInfo, SidebarState, SidebarToHost, StudioFocus, StudioSummary, ToolsState, UsageBucket, UsageGroup } from "../../src/shared/protocol";
import { onHostMessage, post, getState, setState } from "../shared/vscode";
import { formatReset, relativeTime, setLocale, t } from "../shared/i18n";
import { pathKey } from "../../src/shared/paths";
import { Icon } from "../shared/Icon";
import { TeamRunDialog, type RunnableTeam } from "../shared/TeamRun";
import logo from "../shared/logo.png?inline";
import { Splash } from "./Splash";
import { forecastExhaustion } from "../../src/shared/forecast";
import { AGE_HELP_URL } from "../../src/shared/eligibility";
import { REMOTE_CONTROL_URL } from "../../src/shared/links";

/** Treffer der Volltextsuche (in Nachrichten), nach Sitzung. */
interface Hits { query: string; map: Map<string, string> }

const send = (m: SidebarToHost) => post(m);

interface UiState { accountOpen?: boolean; quotasExpanded?: boolean; studioOpen?: boolean; sessionsOpen: boolean; toolsOpen?: boolean; showAll?: boolean; scope: "workspace" | "all"; query: string }

export function App() {
  const [state, setStateS] = useState<SidebarState | null>(null);
  const [splash, setSplash] = useState<"show" | "leave" | "done" | null>(null);
  const [ui, setUi] = useState<UiState>(() => {
    const saved = getState<UiState & { v?: number }>();
    return saved?.v === 3 ? saved : { sessionsOpen: true, scope: saved?.scope ?? "workspace", query: "" };
  });
  const [hits, setHits] = useState<Hits | null>(null);
  const [runTeam, setRunTeam] = useState<RunnableTeam | null>(null);

  useEffect(() => {
    const off = onHostMessage<HostToSidebar>((m) => {
      if (m.type === "state") { setLocale(m.state.locale); setStateS(m.state); }
      if (m.type === "splash") setSplash("show");
      if (m.type === "searchResults") setHits({ query: m.query, map: new Map(m.hits.map((h) => [h.sessionId, h.snippet])) });
    });
    send({ type: "ready" });
    return off;
  }, []);

  useEffect(() => { setState({ ...ui, v: 3 }); }, [ui]);

  // Volltextsuche in den Gesprächen (ab 3 Zeichen, entprellt)
  useEffect(() => {
    const q = ui.query.trim();
    if (q.length < 3) { setHits(null); return; }
    const h = setTimeout(() => send({ type: "searchSessions", query: q }), 300);
    return () => clearTimeout(h);
  }, [ui.query]);
  const liveHits = hits && hits.query === ui.query.trim() ? hits.map : undefined;

  const splashEl = splash === "show" || splash === "leave" ? <Splash onLeave={() => setSplash("leave")} onDone={() => setSplash("done")} /> : null;
  if (!state) return <>{splashEl}<div className="sb-loading"><span className="lv-dot run" /></div></>;

  const ready = state.setup.step === "ready";
  const status = state.agy.checking ? t("Loading…") : !state.agy.found ? t("agy not found") : !ready ? t("Not signed in") : `agy ${state.agy.version ?? ""}${state.tier ? ` · ${state.tier}` : ""}`;
  const tools = state.tools;
  const toolCount = tools ? tools.mcp.length + tools.plugins.length + tools.schedules.length + (tools.skills?.length ?? 0) : 0;
  return (
    <div className={`sb ${splash === "show" ? "sp-hold" : splash ? "sp-enter" : ""}`}>
      {splashEl}
      <header className="sb-brand">
        <img className="sb-logo" src={logo} alt="" />
        <div className="sb-brand-text">
          <div className="sb-wordmark">Levity</div>
          <div className="sb-status" title={status}><span className={`lv-dot ${ready ? "ok" : state.agy.checking ? "run" : state.agy.found ? "warn" : "err"}`} /> <span className="sb-status-text">{status}</span></div>
        </div>
        <button className="sb-cta" onClick={() => send({ type: "newSession" })} disabled={!ready} title={t("New session")}>
          <Icon name="plus" /> <span className="sb-cta-label">{t("New")}</span>
        </button>
      </header>

      {ready
        ? <Quota state={state} open={!!ui.accountOpen} onToggle={() => setUi({ ...ui, accountOpen: !ui.accountOpen })}
            expanded={!!ui.quotasExpanded} onToggleExpanded={() => setUi({ ...ui, quotasExpanded: !ui.quotasExpanded })} />
        : state.agy.checking
          ? <div className="sb-checking lv-muted"><span className="lv-dot run" /> {t("Loading…")}</div>
          : <div className="sb-setup-wrap"><Account state={state} /></div>}

      {state.studio && (
        <Section title={t("Agent Studio")} count={(state.studio.agents.length + state.studio.teams.length) || undefined}
          open={ui.studioOpen !== false} onToggle={() => setUi({ ...ui, studioOpen: ui.studioOpen === false })}
          action={<>
            <button className="lv-btn sb-icon" title={t("New agent")} aria-label={t("New agent")} onClick={() => send({ type: "openStudio", focus: { tab: "agents", create: true } })}><Icon name="plus" /></button>
            <button className="lv-btn sb-icon" title={t("New team")} aria-label={t("New team")} onClick={() => send({ type: "openStudio", focus: { tab: "teams", create: true } })}><Icon name="users" /></button>
          </>}>
          <Studio studio={state.studio} ready={ready} onRun={setRunTeam} />
        </Section>
      )}

      <Section title={t("Sessions")} count={visibleSessions(state, ui, liveHits).length || undefined} open={ui.sessionsOpen} onToggle={() => setUi({ ...ui, sessionsOpen: !ui.sessionsOpen })}>
        <SessionList state={state} ui={ui} setUi={setUi} hits={liveHits} ready={ready} />
      </Section>

      {state.agy.found && (
        <Section title={t("MCP, plugins & skills")} count={toolCount || undefined} subtle
          open={ui.toolsOpen !== false} onToggle={() => setUi({ ...ui, toolsOpen: ui.toolsOpen === false })}
          action={<>
            <button className="lv-btn sb-icon" title={t("Discover plugins & MCP servers")} aria-label={t("Discover plugins & MCP servers")} onClick={() => send({ type: "openCatalog" })}><Icon name="star" /></button>
            <button className="lv-btn sb-icon" title={t("Add MCP server, plugin, skill or schedule")} aria-label={t("Add MCP server, plugin, skill or schedule")} onClick={() => send({ type: "toolAdd" })}><Icon name="plus" /></button>
          </>}>
          <Tools tools={tools} />
        </Section>
      )}

      <div className="sb-spacer" />
      <footer className="sb-footer">
        <button className="lv-btn sb-support" onClick={() => send({ type: "sponsor" })}>
          <Icon name="heart" /> {t("Support Levity")}
        </button>
        <button className="lv-btn sb-icon" title={t("Report a problem")} aria-label={t("Report a problem")} onClick={() => send({ type: "reportIssue" })}><Icon name="bug" /></button>
        <button className="lv-btn sb-icon" title={t("What's new")} aria-label={t("What's new")} onClick={() => send({ type: "whatsNew" })}><Icon name="info" /></button>
        <button className="lv-btn sb-icon" title={t("Settings")} aria-label={t("Settings")} onClick={() => send({ type: "openSettings" })}><Icon name="gear" /></button>
      </footer>
      {runTeam && <TeamRunDialog team={runTeam} onClose={() => setRunTeam(null)}
        onRun={(task) => send({ type: "runTeam", teamId: runTeam.id, task })}
        onEdit={() => send({ type: "openStudio", focus: { tab: "teams", teamId: runTeam.id } })} />}
    </div>
  );
}

const bucketLabel = (b: UsageBucket) => (b.window === "5h" ? t("5 hours") : b.window === "weekly" ? t("Weekly") : b.name);

/** Kontingente: kompakt (bei >2 Kontingenten standardmäßig nur der kritischste Balken, aufklappbar). */
function Quota({ state, open, onToggle, expanded, onToggleExpanded }: {
  state: SidebarState; open: boolean; onToggle: () => void; expanded: boolean; onToggleExpanded: () => void;
}) {
  const groups = (state.usage ?? []).filter((g) => g.buckets.length);
  const allBuckets = groups.flatMap((g) => g.buckets.map((b) => ({ group: g, bucket: b })));
  const canCompact = allBuckets.length > 2;
  const compact = canCompact && !expanded;
  const top = compact
    ? [...allBuckets].sort((a, b) => (a.bucket.disabled ? 1 : 0) - (b.bucket.disabled ? 1 : 0) || a.bucket.remainingFraction - b.bucket.remainingFraction)[0]
    : undefined;
  const many = groups.length > 1;
  const problem = state.eligibility ? t("Account not eligible") : state.usageError ? t("Sign-in needed") : undefined;
  const remoteOn = state.remote?.status === "running";
  const showDetails = open || !!problem;
  return (
    <div className="sb-quota">
      {compact && top ? (
        <div className="sb-q-group">
          {many && <div className="sb-q-group-name" title={top.group.description}>{top.group.name}</div>}
          <QuotaRow b={top.bucket} />
          <button type="button" className="sb-link sb-small sb-q-more" onClick={onToggleExpanded}>
            {t("Show all quotas ({0})", allBuckets.length)}
          </button>
        </div>
      ) : (
        <>
          {groups.map((g) => (
            <div key={g.name} className="sb-q-group">
              {many && <div className="sb-q-group-name" title={g.description}>{g.name}</div>}
              {g.buckets.map((b) => <QuotaRow key={b.id} b={b} />)}
            </div>
          ))}
          {canCompact && (
            <button type="button" className="sb-link sb-small sb-q-more" onClick={onToggleExpanded}>
              {t("Compact quotas")}
            </button>
          )}
        </>
      )}
      {!groups.length && state.loading && <div className="sb-q-row lv-muted"><span className="lv-dot run" /> {t("Loading…")}</div>}
      <button className={`sb-acc-line ${problem ? "warn" : ""}`} onClick={onToggle} aria-expanded={showDetails} title={t("Account & usage")}>
        <Icon name={problem ? "warn" : "user"} size={12} />
        <span className="sb-acc-text">{problem ?? `${state.tier ?? t("agy account")}${state.account.method ? ` · ${methodLabel(state.account.method)}` : ""}`}</span>
        {remoteOn && <span className="sb-sl-remote" title={t("Remote Control is on")}><Icon name="phone" size={11} /></span>}
        <span className={`sb-chev ${showDetails ? "open" : ""}`}><Icon name="chev-right" /></span>
      </button>
      {showDetails && (
        <div className="sb-sl-details">
          <Account state={state} usage={false} />
          <button className="sb-link sb-small sb-sl-refresh" onClick={() => send({ type: "refresh" })}><Icon name="refresh" size={11} spin={state.loading} /> {t("Refresh")}</button>
        </div>
      )}
    </div>
  );
}

function QuotaRow({ b }: { b: UsageBucket }) {
  const used = Math.round((1 - b.remainingFraction) * 100);
  const at = b.disabled ? undefined : forecastExhaustion(b);
  const level = b.disabled ? "" : used >= 100 ? "err" : used >= 80 || at ? "warn" : "";
  const sub = b.disabled ? "" : used >= 100 ? (b.resetTime ? `${t("resets")} ${formatReset(b.resetTime)}` : t("limit reached"))
    : at ? `${t("empty")} ${formatReset(new Date(at).toISOString())}` : b.resetTime ? `${t("resets")} ${formatReset(b.resetTime)}` : "";
  const tip = [b.description, at ? t("Projected from your average pace in this window") : ""].filter(Boolean).join("\n");
  return (
    <div className={`sb-q-row ${level} ${b.disabled ? "disabled" : ""}`} title={tip || undefined}>
      <span className="sb-q-label">{bucketLabel(b)}</span>
      <span className="sb-bar sb-sl-bar"><span className={`sb-bar-fill ${used >= 100 ? "full" : used >= 80 ? "high" : ""}`} style={{ width: `${b.disabled ? 0 : Math.min(100, used)}%` }} /></span>
      <span className="sb-sl-pct">{b.disabled ? "–" : `${used}%`}</span>
      <span className="sb-sl-sub">{sub}</span>
    </div>
  );
}

/** Agent Studio: Teams mit einem Klick starten, eigene Agenten öffnen, Studio prominent erreichbar. */
function Studio({ studio, ready, onRun }: { studio: StudioSummary; ready: boolean; onRun: (team: RunnableTeam) => void }) {
  const open = (focus?: StudioFocus) => send({ type: "openStudio", focus });
  const model = (m: string) => (m === "pro" ? "Pro" : m === "flash" ? "Flash" : "");
  return (
    <div className="sb-studio">
      {studio.teams.length > 0 && (
        <ul className="sb-quick">
          {studio.teams.map((tm) => (
            <li key={tm.id} className="sb-quick-row">
              <button className="sb-quick-name" title={`${tm.members.join(" · ")}\n${t("Edit in Agent Studio")}`} onClick={() => open({ tab: "teams", teamId: tm.id })}>
                <Icon name="users" size={12} /> <span>{tm.name}</span> <em>{tm.members.length}</em>
              </button>
              <button className="lv-btn sb-run" disabled={!ready} title={t("Run this team in a new chat")} onClick={() => onRun(tm)}>
                <Icon name="play" size={10} /> {t("Run")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {studio.agents.length > 0 ? (
        <ul className="sb-quick">
          {studio.agents.map((a) => (
            <li key={a.path} className="sb-quick-row">
              <button className="sb-quick-name" title={[a.description, t("Edit in Agent Studio")].filter(Boolean).join("\n")} onClick={() => open({ tab: "agents", path: a.path })}>
                <Icon name="bot" size={12} /> <span>{a.name}</span>
                <em>{[model(a.model), a.scope === "global" ? t("Global") : ""].filter(Boolean).join(" · ")}</em>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="sb-quick-empty lv-muted sb-small">
          {t("Custom agents are specialists agy can hand work to – a reviewer, a test writer, a docs writer …")}{" "}
          <button className="sb-link" onClick={() => open({ tab: "agents", create: true })}>{t("Create your first agent")}</button>
        </div>
      )}
      <button className="sb-studio-open" onClick={() => open()}>
        <Icon name="users" size={13} /> <span>{t("Open Agent Studio")}</span>
      </button>
    </div>
  );
}

function Toggle({ on, busy, label, onChange }: { on: boolean; busy?: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <button className={`sb-toggle sb-toggle-sm ${on ? "on" : ""}`} role="switch" aria-checked={on} aria-label={label} title={on ? t("Enabled – click to disable") : t("Disabled – click to enable")}
      disabled={busy} onClick={() => onChange(!on)}><i /></button>
  );
}

/** MCP-Server, Plugins und Zeitpläne – dezent, eine Zeile je Eintrag. */
function Tools({ tools }: { tools?: ToolsState }) {
  if (!tools) return <div className="lv-muted sb-small sb-tl-empty"><span className="lv-dot run" /> {t("Loading…")}</div>;
  const busy = tools.busy;
  const skills = tools.skills ?? [];
  const empty = !tools.mcp.length && !tools.plugins.length && !tools.schedules.length && !skills.length;
  return (
    <ul className="sb-tl">
      {tools.mcp.map((s) => (
        <li key={`m-${s.name}`} className={`sb-tl-row ${s.disabled ? "off" : ""}`} title={`${t("MCP server")} · ${s.target}`}>
          <Toggle on={!s.disabled} busy={busy === s.name} label={s.name} onChange={(v) => send({ type: "mcpToggle", name: s.name, enable: v })} />
          <span className="sb-tl-name">{s.name}</span>
          <span className="sb-tl-meta">{t("MCP")}</span>
          <button className="lv-btn sb-icon sb-tl-x" title={t("Remove")} aria-label={`${t("Remove")}: ${s.name}`} onClick={() => send({ type: "mcpRemove", name: s.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {tools.plugins.map((p) => (
        <li key={`p-${p.name}`} className={`sb-tl-row ${p.enabled ? "" : "off"}`} title={[t("Plugin"), p.source, p.skills.length ? `${t("Skills")}: ${p.skills.join(", ")}` : ""].filter(Boolean).join("\n")}>
          <Toggle on={p.enabled} busy={busy === p.name} label={p.name} onChange={(v) => send({ type: "pluginToggle", name: p.name, enable: v })} />
          <span className="sb-tl-name">{p.name}</span>
          <span className="sb-tl-meta">{p.version ? `v${p.version}` : t("Plugin")}</span>
          <button className="lv-btn sb-icon sb-tl-x" title={t("Uninstall")} aria-label={`${t("Uninstall")}: ${p.name}`} onClick={() => send({ type: "pluginRemove", name: p.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {skills.map((s) => (
        <li key={`k-${s.path}`} className="sb-tl-row" title={[t("Skill"), s.description, s.scope === "global" ? t("All projects") : t("This project")].filter(Boolean).join("\n")}>
          <span className="sb-tl-icon"><Icon name="book" size={11} /></span>
          <button className="sb-tl-name sb-tl-open" onClick={() => send({ type: "skillOpen", path: s.path })}>{s.name}</button>
          <span className="sb-tl-meta">{t("Skill")}</span>
          <button className="lv-btn sb-icon sb-tl-x" title={t("Delete")} aria-label={`${t("Delete")}: ${s.name}`} onClick={() => send({ type: "skillRemove", path: s.path, name: s.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {tools.schedules.map((s) => (
        <li key={`s-${s.id}`} className="sb-tl-row" title={[s.description, s.prompt, t("Schedules are switched on in agy's Automations dashboard.")].filter(Boolean).join("\n\n")}>
          <span className="sb-tl-icon"><Icon name="clock" size={11} /></span>
          <button className="sb-tl-name sb-tl-open" onClick={() => send({ type: "scheduleOpen", path: s.path })}>{s.name}</button>
          <span className="sb-tl-meta lv-mono">{s.cron}</span>
          <button className="lv-btn sb-icon sb-tl-x" title={t("Delete")} aria-label={`${t("Delete")}: ${s.name}`} onClick={() => send({ type: "scheduleRemove", id: s.id, name: s.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {tools.pluginsError && <li className="sb-error sb-small">{tools.pluginsError}</li>}
      {empty && (
        <li className="lv-muted sb-small sb-tl-empty">
          {t("No MCP servers or plugins yet.")}{" "}
          <button className="sb-link" onClick={() => send({ type: "openCatalog" })}>{t("Discover")}</button>
        </li>
      )}
    </ul>
  );
}

function Section(props: { title: string; open: boolean; onToggle: () => void; count?: number; subtle?: boolean; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className={`sb-section ${props.open ? "open" : ""} ${props.subtle ? "subtle" : ""}`}>
      <header className="sb-section-head">
        <button className="sb-section-toggle" onClick={props.onToggle} aria-expanded={props.open}>
          <span className="sb-chev"><Icon name="chev-right" /></span> <span>{props.title}</span>
          {props.count !== undefined && <span className="sb-count">{props.count}</span>}
        </button>
        {props.action}
      </header>
      {props.open && <div className="sb-section-body">{props.children}</div>}
    </section>
  );
}

function Account({ state, usage = true }: { state: SidebarState; usage?: boolean }) {
  const elig = state.eligibility && <Eligibility e={state.eligibility} canSwitch={state.account.canLogout} />;
  if (state.setup.step !== "ready") return <>{elig}<Setup state={state} /></>;
  const acc = state.account;
  return (
    <div className="sb-account">
      <div className="sb-who">
        <span className="sb-avatar"><Icon name="user" size={14} /></span>
        <div className="sb-who-text">
          <span className="sb-who-name">{state.tier ?? t("agy account")}</span>
          <span className="sb-who-sub">{acc.method ? `${t("Signed in")} ${methodLabel(acc.method)}` : t("Signed in")}</span>
        </div>
        {acc.canLogout && <>
          <button className="lv-btn sb-icon" title={t("Switch account")} onClick={() => send({ type: "logout", switchAccount: true })}><Icon name="swap" size={13} /></button>
          <button className="lv-btn sb-icon" title={t("Sign out")} onClick={() => send({ type: "logout" })}><Icon name="logout" size={13} /></button>
        </>}
      </div>
      {elig}
      {usage && state.usage?.map((g) => <UsageGroupView key={g.name} group={g} />)}
      {state.remote && <Remote r={state.remote} />}
      {state.usageError && !state.eligibility && (
        <div className="sb-card warn sb-small">
          <div>{state.usageError}</div>
          <button className="lv-btn primary" onClick={() => send({ type: "login" })}>{t("Sign in")}</button>
        </div>
      )}
    </div>
  );
}

/** agy lehnt das Konto ab: verständlich erklären und den passenden Ausweg anbieten. */
function Eligibility({ e, canSwitch }: { e: NonNullable<SidebarState["eligibility"]>; canSwitch: boolean }) {
  const text = e.kind === "age"
    ? t("Google could not confirm that this account belongs to someone 18 or older. Check the birthday in your Google account or verify your age, then try again.")
    : e.kind === "verify"
      ? t("Google wants you to verify this account before it can use Antigravity.")
      : t("This Google account is not eligible for Antigravity.");
  return (
    <div className="sb-card warn sb-elig" role="alert">
      <div className="sb-elig-title"><Icon name="warn" size={13} /> {t("Account not eligible")}</div>
      <div className="sb-small">{text}</div>
      <div className="sb-elig-actions">
        {e.url && <button className="lv-btn primary" onClick={() => send({ type: "openUrl", url: e.url! })}>{t("Verify account")}</button>}
        {!e.url && e.kind === "age" && <button className="lv-btn primary" onClick={() => send({ type: "openUrl", url: AGE_HELP_URL })}>{t("Open Google account")}</button>}
        {canSwitch && <button className="lv-btn secondary" onClick={() => send({ type: "logout", switchAccount: true })}><Icon name="swap" size={11} /> {t("Use another account")}</button>}
        <button className="lv-btn" onClick={() => send({ type: "refresh" })}>{t("Check again")}</button>
      </div>
      <details className="sb-elig-raw"><summary>{t("agy's message")}</summary><div className="lv-mono">{e.message}</div></details>
    </div>
  );
}

/** Remote Control: agy-Sitzungen am Handy oder im Web weiterführen. */
function Remote({ r }: { r: NonNullable<SidebarState["remote"]> }) {
  const on = r.status === "running";
  const sub = r.busy ? t("Working…")
    : on ? `${t("Connected")}${r.instance ? ` · ${r.instance}` : ""}`
    : t("Continue sessions in your browser – also on your phone");
  return (
    <div className={`sb-remote ${on ? "on" : ""}`} title={r.error ?? (on ? r.text : t("Starts a background service. Then continue at antigravity.google.com with the same Google account."))}>
      <span className="sb-remote-icon"><Icon name="phone" size={13} /></span>
      <div className="sb-who-text">
        <span className="sb-remote-name">{t("Remote Control")}{on && <span className="lv-dot ok" />}</span>
        <span className={`sb-who-sub ${r.error ? "sb-err" : ""}`}>{r.error ? r.error : sub}</span>
        {on && !r.busy && (
          <button className="sb-link sb-small sb-remote-link" title={t("Sign in with the same Google account and pick this computer")} onClick={() => send({ type: "openUrl", url: REMOTE_CONTROL_URL })}>
            <Icon name="link" size={11} /> antigravity.google.com
          </button>
        )}
      </div>
      <button className={`lv-btn ${on ? "" : "secondary"}`} disabled={r.busy} onClick={() => send({ type: "remoteControl", action: on ? "stop" : "start" })}>
        {on ? t("Stop") : t("Start")}
      </button>
    </div>
  );
}

/** "Log in with Google" → "Google" usw. für die Kontozeile. */
function methodLabel(name: string): string {
  const m = /^log ?in with (.+)$/i.exec(name);
  return m ? t("via {0}").replace("{0}", m[1]) : name;
}

function GoogleMark() {
  return (
    <svg className="sb-g" viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.33-1.58-5.04-3.7H.96v2.33A9 9 0 0 0 9 18z" />
      <path fill="#FBBC05" d="M3.96 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.28-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3-2.33z" />
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3 2.33C4.67 5.16 6.66 3.58 9 3.58z" />
    </svg>
  );
}

/** Fortschritt einer Installation/Aktualisierung im Hintergrund. */
function JobProgress({ job }: { job: NonNullable<SetupInfo["job"]> }) {
  const [details, setDetails] = useState(false);
  const running = !job.error;
  const pct = job.progress !== undefined ? Math.round(job.progress * 100) : undefined;
  return (
    <div className={`sb-job ${job.error ? "failed" : ""}`}>
      {running && (
        <>
          <div className="sb-job-head">
            <span className="lv-dot run" />
            <span>{job.kind === "update" ? t("Updating agy…") : t("Installing agy…")}</span>
            {pct !== undefined && <span className="sb-job-pct">{pct}%</span>}
          </div>
          <div className={`sb-progress ${pct === undefined ? "indeterminate" : ""}`}><div style={pct !== undefined ? { width: `${pct}%` } : undefined} /></div>
          <div className="sb-job-status lv-muted" title={job.status}>{job.status ?? t("Downloading from Google…")}</div>
        </>
      )}
      {job.error && (
        <div className="sb-job-error">
          <div className="sb-job-head"><Icon name="warn" size={13} /> <span>{job.kind === "update" ? t("Update failed") : t("Installation failed")}</span></div>
          <div className="sb-small sb-setup-error" title={job.error}>{job.error}</div>
        </div>
      )}
      {job.log.length > 0 && (
        <>
          <button className="sb-link sb-small" onClick={() => setDetails(!details)}>{details ? t("Hide details") : t("Show details")}</button>
          {details && <pre className="sb-log lv-mono">{job.log.slice(-40).join("\n")}</pre>}
        </>
      )}
      <div className="sb-row-gap">
        {running
          ? <button className="lv-btn secondary" onClick={() => send({ type: "cancelSetupJob" })}>{t("Cancel")}</button>
          : <>
              <button className="lv-btn primary" onClick={() => send({ type: job.kind === "update" ? "runUpdate" : "runInstall" })}><Icon name="refresh" size={12} /> {t("Try again")}</button>
              <button className="lv-btn secondary" onClick={() => send({ type: "cancelSetupJob" })}>{t("Close")}</button>
            </>}
      </div>
    </div>
  );
}

/** Einstiegs-Assistent: installieren / aktualisieren → anmelden → fertig. */
function Setup({ state }: { state: SidebarState }) {
  const s = state.setup;
  const installDone = s.step === "login";
  const waiting = (kind: SetupInfo["waiting"]) => s.waiting === kind && (
    <div className="sb-setup-wait sb-small"><span className="lv-dot run" /> {t("Waiting… Levity checks automatically.")}</div>
  );
  const methods = s.authMethods ?? [];
  const google = methods.find((m) => m.id === "oauth-personal");
  const others = methods.filter((m) => m.id !== "oauth-personal");
  return (
    <div className="sb-setup">
      <ol className="sb-steps">
        <li className={installDone ? "done" : "active"}>
          <div className="sb-step-head">
            <span className="sb-step-num">{installDone ? <Icon name="check" size={11} /> : 1}</span>
            {s.step === "update" ? t("Update agy") : installDone ? t("agy installed") : t("Install agy")}
            {installDone && state.agy.version && <span className="lv-muted sb-small sb-step-meta">{state.agy.version}</span>}
          </div>
          {s.step === "install" && (
            <div className="sb-step-body">
              {s.job ? <JobProgress job={s.job} /> : <>
                <div className="lv-muted sb-small">{t("Levity works with Google's Antigravity CLI (agy). It installs in about a minute.")}</div>
                <button className="lv-btn primary sb-big" disabled={!!s.waiting} onClick={() => send({ type: "runInstall" })}>
                  <Icon name="download" size={14} /> {t("Install agy")}
                </button>
                {waiting("install")}
                <details className="sb-more sb-small">
                  <summary>{t("More options")}</summary>
                  <div className="sb-more-body">
                    <button className="sb-link" onClick={() => send({ type: "openSettings" })}>{t("Already installed? Set the path to agy")}</button>
                    <button className="sb-link" onClick={() => send({ type: "installTerminal" })}>{t("Install in a terminal instead")}</button>
                    <button className="sb-link" onClick={() => send({ type: "installHelp" })}>{t("Install guide")}</button>
                    <div className="sb-cmd">
                      <code className="lv-mono">{s.installCommand}</code>
                      <button className="lv-btn sb-icon" title={t("Copy")} onClick={() => send({ type: "copy", text: s.installCommand })}><Icon name="copy" size={12} /></button>
                    </div>
                    <p className="lv-muted">{t("Behind a company proxy, set the HTTPS_PROXY environment variable. Some company firewalls block downloading .exe files – then ask your IT to allow the download from storage.googleapis.com.")}</p>
                  </div>
                </details>
              </>}
            </div>
          )}
          {s.step === "update" && (
            <div className="sb-step-body">
              {s.job ? <JobProgress job={s.job} /> : <>
                <div className="lv-muted sb-small">{t("agy {0} is too old – Levity needs {1} or newer.").replace("{0}", s.outdatedVersion ?? "?").replace("{1}", s.minVersion)}</div>
                <button className="lv-btn primary sb-big" disabled={!!s.waiting} onClick={() => send({ type: "runUpdate" })}>
                  <Icon name="download" size={14} /> {t("Update agy")}
                </button>
                {waiting("update")}
              </>}
            </div>
          )}
        </li>
        <li className={installDone ? "active" : "todo"}>
          <div className="sb-step-head"><span className="sb-step-num">2</span>{t("Sign in")}</div>
          {installDone && (
            <div className="sb-step-body">
              {s.signingIn ? (
                <div className="sb-signin-wait">
                  <div className="sb-job-head"><span className="lv-dot run" /> {t("Waiting for your browser…")}</div>
                  <div className="lv-muted sb-small">{t("Finish signing in on the page that just opened. Levity continues automatically.")}</div>
                  <div className="sb-row-gap">
                    {s.authUrl && <button className="lv-btn secondary" onClick={() => send({ type: "openUrl", url: s.authUrl! })}>{t("Open sign-in page")}</button>}
                    <button className="lv-btn secondary" onClick={() => send({ type: "cancelLogin" })}>{t("Cancel")}</button>
                  </div>
                </div>
              ) : <>
                <div className="lv-muted sb-small">{t("Sign in with the Google account you use for Antigravity.")}</div>
                {s.loginError && <div className="sb-err sb-small sb-setup-error" title={s.loginError}>{s.loginError}</div>}
                <button className="sb-google" disabled={!!s.waiting} onClick={() => send({ type: "login", methodId: google?.id })}>
                  <GoogleMark /> {t("Continue with Google")}
                </button>
                {waiting("login")}
                <details className="sb-more sb-small">
                  <summary>{t("Other sign-in options")}</summary>
                  <div className="sb-more-body">
                    {others.map((m) => (
                      <button key={m.id} className="sb-link" title={m.description} onClick={() => send({ type: "login", methodId: m.id })}>{m.name}</button>
                    ))}
                    <button className="sb-link" onClick={() => send({ type: "loginTerminal" })}>{t("Sign in in a terminal")}</button>
                  </div>
                </details>
              </>}
            </div>
          )}
        </li>
        <li className="todo">
          <div className="sb-step-head"><span className="sb-step-num">3</span>{t("Start your first session")}</div>
        </li>
      </ol>
      <button className="sb-link sb-small sb-recheck" onClick={() => send({ type: "refresh" })}><Icon name="refresh" size={11} spin={state.loading} /> {t("Check again")}</button>
      <div className="sb-demo-card">
        <div className="sb-demo-card-title">{t("Explore Levity right away")}</div>
        <div className="lv-muted sb-small">{t("Try the Swarm Replay timeline or build custom agents even before finishing setup.")}</div>
        <div className="sb-demo-actions">
          <button type="button" className="lv-btn secondary" onClick={() => send({ type: "previewDemoReplay" })}>
            <Icon name="history" size={12} /> {t("Preview Swarm Replay demo")}
          </button>
          <button type="button" className="lv-btn secondary" onClick={() => send({ type: "openStudio" })}>
            <Icon name="bot" size={12} /> {t("Explore Agent Studio")}
          </button>
        </div>
      </div>
    </div>
  );
}

function UsageGroupView({ group }: { group: UsageGroup }) {
  return (
    <div className="sb-usage-group">
      <div className="sb-usage-group-name" title={group.description}>{group.name}</div>
      {group.buckets.map((b) => {
        const used = Math.round((1 - b.remainingFraction) * 100);
        const label = b.window === "5h" ? t("5 hours") : b.window === "weekly" ? t("Weekly") : b.name;
        const level = used >= 100 ? "full" : used >= 80 ? "high" : "";
        return (
          <div key={b.id} className={`sb-usage ${b.disabled ? "disabled" : ""}`} title={b.description}>
            <div className="sb-usage-head">
              <span>{label}</span>
              <span className={level === "full" ? "sb-err" : ""}>{b.disabled ? "–" : used >= 100 ? t("limit reached") : `${used}%`}</span>
            </div>
            <div className="sb-bar"><div className={`sb-bar-fill ${level}`} style={{ width: `${b.disabled ? 0 : Math.min(100, used)}%` }} /></div>
            {b.resetTime && !b.disabled && <div className="sb-usage-reset">{t("Resets")} {formatReset(b.resetTime)}</div>}
            {(() => {
              const at = forecastExhaustion(b);
              return at ? <div className="sb-usage-forecast" title={t("Projected from your average pace in this window")}><Icon name="clock" size={10} /> {t("At this pace: empty")} {formatReset(new Date(at).toISOString())}</div> : null;
            })()}
          </div>
        );
      })}
    </div>
  );
}

/** Die Sitzungen, die die Liste gerade zeigt (Bereich + Suche) – auch für die Zahl im Abschnittskopf. */
function visibleSessions(state: SidebarState, ui: UiState, hits?: Map<string, string>): SessionListItem[] {
  let list = state.sessions;
  if (ui.scope === "workspace" && state.workspaceCwd) list = list.filter((s) => s.open || pathKey(s.cwd) === pathKey(state.workspaceCwd));
  if (ui.query) list = list.filter((s) => s.title.toLowerCase().includes(ui.query.toLowerCase()) || hits?.has(s.sessionId));
  return list;
}

const LIMIT = 8;
type DayGroup = "pinned" | "open" | "today" | "yesterday" | "week" | "earlier";
function dayGroup(s: SessionListItem, now = new Date()): DayGroup {
  if (s.pinned) return "pinned";
  if (s.open || s.busy) return "open";
  const d = s.updatedAt ? new Date(s.updatedAt) : undefined;
  if (!d || !Number.isFinite(d.getTime())) return "earlier";
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 86_400_000;
  if (d.getTime() >= start) return "today";
  if (d.getTime() >= start - day) return "yesterday";
  if (d.getTime() >= start - 6 * day) return "week";
  return "earlier";
}
const GROUP_LABEL: Record<DayGroup, string> = { pinned: "Pinned", open: "Open now", today: "Today", yesterday: "Yesterday", week: "This week", earlier: "Earlier" };

function SessionList({ state, ui, setUi, hits, ready }: { state: SidebarState; ui: UiState; setUi: (u: UiState) => void; hits?: Map<string, string>; ready: boolean }) {
  const sessions = useMemo(() => visibleSessions(state, ui, hits), [state, ui, hits]);
  const searching = !!ui.query.trim();
  const pinnedList = sessions.filter((s) => s.pinned);
  const restList = sessions.filter((s) => !s.pinned);
  const shown = searching || ui.showAll ? sessions : [...pinnedList, ...restList.slice(0, Math.max(0, LIMIT - pinnedList.length))];
  const groups: { key: DayGroup; items: SessionListItem[] }[] = [];
  for (const s of shown) {
    const key = dayGroup(s);
    const g = groups.find((x) => x.key === key);
    if (g) g.items.push(s); else groups.push({ key, items: [s] });
  }
  const order: DayGroup[] = ["pinned", "open", "today", "yesterday", "week", "earlier"];
  groups.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  const all = ui.scope === "all";

  return (
    <>
      <div className="sb-find">
        <span className="sb-find-icon"><Icon name="search" size={12} /></span>
        <input className="sb-search" placeholder={t("Search sessions")} aria-label={t("Search titles and messages")} value={ui.query}
          onChange={(e) => setUi({ ...ui, query: e.target.value })}
          onKeyDown={(e) => { if (e.key === "Escape") setUi({ ...ui, query: "" }); }} />
        <button className={`lv-btn sb-scope ${all ? "all" : ""}`} onClick={() => setUi({ ...ui, scope: all ? "workspace" : "all" })}
          title={all ? t("Showing sessions from all folders – click for this folder only") : t("Showing sessions from this folder – click for all folders")}>
          <Icon name={all ? "globe" : "folder"} size={12} /> <span>{all ? t("All") : t("This folder")}</span>
        </button>
      </div>
      {state.sessionsError && <div className="sb-card warn sb-small">{state.sessionsError}</div>}
      {sessions.length === 0 && !state.sessionsError && (
        <div className="sb-empty">
          <div>{searching ? t("No matches.") : t("No sessions yet")}</div>
          {!searching && ui.scope === "workspace" && state.sessions.length > 0 ? (
            <>
              <div className="lv-muted sb-small">{t("No sessions in this folder yet.")}</div>
              <div className="sb-empty-actions">
                <button type="button" className="lv-btn secondary" onClick={() => setUi({ ...ui, scope: "all" })}>
                  {t("Show {0} sessions from all folders", state.sessions.length)}
                </button>
                <button type="button" className="lv-btn primary" disabled={!ready} onClick={() => send({ type: "newSession" })}>
                  <Icon name="plus" size={12} /> {t("New session")}
                </button>
              </div>
            </>
          ) : (
            !searching && (
              <>
                <div className="lv-muted sb-small">{t("Start a new session to talk to agy.")}</div>
                <div className="sb-empty-actions">
                  <button type="button" className="lv-btn primary" disabled={!ready} onClick={() => send({ type: "newSession" })}>
                    <Icon name="plus" size={12} /> {t("New session")}
                  </button>
                </div>
              </>
            )
          )}
        </div>
      )}
      {groups.map((g) => (
        <div key={g.key} className="sb-day">
          <div className="sb-day-label">{t(GROUP_LABEL[g.key])}</div>
          <ul className="sb-list">
            {g.items.map((s) => <SessionRow key={s.sessionId} s={s} snippet={hits?.get(s.sessionId)} query={ui.query.trim()} />)}
          </ul>
        </div>
      ))}
      {!searching && sessions.length > LIMIT && (
        <button className="sb-link sb-small sb-more-sessions" onClick={() => setUi({ ...ui, showAll: !ui.showAll })}>
          {ui.showAll ? t("Show fewer") : t("Show all ({0})").replace("{0}", String(sessions.length))}
        </button>
      )}
    </>
  );
}

/** Fundstelle mit hervorgehobenem Suchbegriff. */
function Snippet({ text, query }: { text: string; query: string }) {
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) return <span className="sb-snippet">{text}</span>;
  return <span className="sb-snippet">{text.slice(0, i)}<mark>{text.slice(i, i + query.length)}</mark>{text.slice(i + query.length)}</span>;
}

function SessionRow({ s, snippet, query }: { s: SessionListItem; snippet?: string; query: string }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => { if (!rowRef.current?.contains(e.target as Node)) setMenuOpen(false); };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [menuOpen]);
  const pin = () => { setMenuOpen(false); send({ type: "togglePin", sessionId: s.sessionId }); };
  const rename = () => { setMenuOpen(false); send({ type: "renameSession", sessionId: s.sessionId, title: s.title }); };
  const remove = () => { setMenuOpen(false); send({ type: "deleteSession", sessionId: s.sessionId, title: s.title }); };
  const openProject = () => { setMenuOpen(false); send({ type: "openProject", sessionId: s.sessionId, cwd: s.cwd }); };
  const openReplay = () => { setMenuOpen(false); send({ type: "replaySession", sessionId: s.sessionId, title: s.title }); };
  const dotClass = s.waitingApproval ? "warn" : s.lastError ? "err" : s.busy ? "run" : s.open ? "ok" : "";
  return (
    <li ref={rowRef} className={`sb-row ${s.open ? "open" : ""} ${s.pinned ? "pinned" : ""} ${s.waitingApproval ? "approval" : ""} ${menuOpen ? "menu-open" : ""}`} data-session={s.sessionId}
      onMouseLeave={() => setMenuOpen(false)}
      onKeyDown={(e) => { if (e.key === "Escape" && menuOpen) { e.preventDefault(); setMenuOpen(false); } }}>
      <button type="button" className="sb-item" onClick={() => send({ type: "openSession", sessionId: s.sessionId, title: s.title })} title={s.cwd}
        onKeyDown={(e) => {
          if (e.key === "F2") { e.preventDefault(); rename(); }
          if (e.key === "Delete" && !s.busy) { e.preventDefault(); remove(); }
        }}>
        <span className={`lv-dot ${dotClass}`} />
        <span className="sb-item-title">{s.title}</span>
        {s.waitingApproval && (
          <span className="sb-badge warn" title={t("Waiting for approval")}><Icon name="warn" size={10} /></span>
        )}
        {!s.waitingApproval && s.lastError && (
          <span className="sb-badge err" title={t("The last answer ended with an error.")}>!</span>
        )}
        {!!s.agents && <span className="sb-agents" title={`${s.agents} ${t(s.agents === 1 ? "agent running" : "agents running")}`}><Icon name="agents" size={11} />{s.agents}</span>}
        <span className="sb-item-time">{relativeTime(s.updatedAt)}</span>
        {snippet && <Snippet text={snippet} query={query} />}
      </button>
      <span className="sb-row-actions">
        <button type="button" className={`lv-btn sb-icon sb-row-inline ${s.pinned ? "pin-on" : ""}`} title={s.pinned ? t("Unpin") : t("Pin")} aria-label={`${s.pinned ? t("Unpin") : t("Pin")}: ${s.title}`} onClick={pin}><Icon name="pin" size={12} /></button>
        <button type="button" className="lv-btn sb-icon sb-row-inline" title={t("Open project")} aria-label={`${t("Open project")}: ${s.title}`} onClick={openProject}><Icon name="folder" size={13} /></button>
        <button type="button" className="lv-btn sb-icon sb-row-inline" title={t("Swarm replay")} aria-label={`${t("Swarm replay")}: ${s.title}`} onClick={openReplay}><Icon name="history" size={13} /></button>
        <button type="button" className="lv-btn sb-icon sb-row-inline" title={`${t("Rename")} (F2)`} aria-label={`${t("Rename")}: ${s.title}`} onClick={rename}><Icon name="edit" size={13} /></button>
        <button type="button" className="lv-btn sb-icon sb-row-inline" title={`${t("Delete")} (Del)`} aria-label={`${t("Delete")}: ${s.title}`} onClick={remove} disabled={s.busy}><Icon name="trash" size={13} /></button>
        <button type="button" className="lv-btn sb-icon sb-row-more" title={t("More actions")} aria-label={`${t("More actions")}: ${s.title}`} aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>⋯</button>
      </span>
      {menuOpen && (
        <div className="sb-row-menu" role="menu">
          <button type="button" role="menuitem" onClick={pin}><Icon name="pin" size={12} /> {s.pinned ? t("Unpin") : t("Pin")}</button>
          <button type="button" role="menuitem" onClick={openProject}><Icon name="folder" size={12} /> {t("Open project")}</button>
          <button type="button" role="menuitem" onClick={openReplay}><Icon name="history" size={12} /> {t("Swarm replay")}</button>
          <button type="button" role="menuitem" onClick={rename}><Icon name="edit" size={12} /> {t("Rename")}</button>
          <button type="button" role="menuitem" onClick={remove} disabled={s.busy}><Icon name="trash" size={12} /> {t("Delete")}</button>
        </div>
      )}
    </li>
  );
}
