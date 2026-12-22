import { useEffect, useMemo, useRef, useState } from "react";
import { fmtTokens, fmtUsd } from "../shared/format";
import type { HostToSidebar, SessionListItem, SetupInfo, SidebarState, SidebarToHost, StudioFocus, StudioSummary, ToolsState, UsageBucket } from "../../src/shared/protocol";
import { onHostMessage, post, getState, setState } from "../shared/vscode";
import { formatReset, getLocale, relativeTime, setLocale, t } from "../shared/i18n";
import { pathKey } from "../../src/shared/paths";
import { Icon } from "../shared/Icon";
import { TeamRunDialog, type RunnableTeam } from "../shared/TeamRun";
import logo from "../shared/logo.png?inline";
import { Splash } from "./Splash";
import { COMPACT_BUCKET_LIMIT, prepareQuotaGroups, selectCompactBuckets, summarizeQuotaHealth, visibleQuotaGroups, type QuotaBucketView, type QuotaGroupView } from "../../src/shared/sidebarQuota";
import { AGE_HELP_URL } from "../../src/shared/eligibility";
import { fallbackPreview, type FallbackSetting } from "../../src/shared/fallback";
import { groupModelNames } from "../../src/shared/quota";
import { REMOTE_CONTROL_URL } from "../../src/shared/links";
import { initialSidebarUi, SIDEBAR_UI_VERSION, type SidebarUiState } from "../../src/shared/sidebarUi";

/** Treffer der Volltextsuche (in Nachrichten), nach Sitzung. */
interface Hits { query: string; map: Map<string, string> }

const send = (m: SidebarToHost) => post(m);

export function App() {
  const [state, setStateS] = useState<SidebarState | null>(null);
  const [splash, setSplash] = useState<"show" | "leave" | "done" | null>(null);
  const [ui, setUi] = useState<SidebarUiState>(() => initialSidebarUi(getState<Partial<SidebarUiState> & { v?: number }>()));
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

  useEffect(() => { setState({ ...ui, v: SIDEBAR_UI_VERSION }); }, [ui]);

  // Volltextsuche in den Gesprächen (ab 3 Zeichen, entprellt)
  useEffect(() => {
    const q = ui.query.trim();
    if (q.length < 3) { setHits(null); return; }
    const h = setTimeout(() => send({ type: "searchSessions", query: q }), 300);
    return () => clearTimeout(h);
  }, [ui.query]);
  const liveHits = hits && hits.query === ui.query.trim() ? hits.map : undefined;

  const agyGroups = useMemo(() => prepareQuotaGroups(visibleQuotaGroups(state?.usage, state?.hiddenQuotaGroups)), [state?.usage, state?.hiddenQuotaGroups]);
  const claudeGroups = useMemo(() => prepareQuotaGroups(state?.claude?.usage), [state?.claude?.usage]);
  const agyHealth = useMemo(() => summarizeQuotaHealth(agyGroups), [agyGroups]);
  const claudeHealth = useMemo(() => summarizeQuotaHealth(claudeGroups), [claudeGroups]);

  const splashEl = splash === "show" || splash === "leave" ? <Splash onLeave={() => setSplash("leave")} onDone={() => setSplash("done")} /> : null;
  if (!state) return <>{splashEl}<div className="sb-loading"><span className="lv-dot run" /></div></>;

  const ready = state.setup.step === "ready";
  const activeProvider = state.defaultProvider ?? "agy";
  const claudeReady = !!state.claude?.available;
  const canStartNew = activeProvider === "claude" ? claudeReady && !state.claude?.needsAuth : ready;
  // Noch nichts eingerichtet: nur die Einrichtung zeigen, keine leeren Bereiche
  const firstRun = !ready && !claudeReady && !state.agy.checking && !state.sessions.length;
  // Rot erst, wenn wirklich jede Modellgruppe leer ist – sonst geht es ja mit einer anderen weiter
  const allEmpty = agyGroups.length > 0 && agyGroups.every((g) => g.buckets.some((b) => b.level === "empty"));
  const agyTabDot = state.agy.checking ? "run"
    : (!state.agy.found || state.eligibility || allEmpty) ? "err"
    : (!ready || state.usageError || agyHealth.level === "empty" || agyHealth.level === "warn") ? "warn"
    : "";
  const claudeTabDot = state.claude?.installing ? "run"
    : (state.claude?.error || claudeHealth.level === "empty") ? "err"
    : ((state.claude && !claudeReady && state.claude.adapterFound) || state.claude?.needsAuth || claudeHealth.level === "warn") ? "warn"
    : "";
  const status = activeProvider === "claude"
    ? (state.claude?.installing
      ? t("Installing Claude ACP…")
      : state.claude?.needsAuth
        ? t("Not signed in")
      : state.claude?.accountLabel
        ? state.claude.accountLabel
        : claudeReady
          ? t("Claude ACP ready")
          : t("Claude not set up"))
    : state.agy.checking
      ? t("Loading…")
      : !state.agy.found
        ? t("agy not found")
        : !ready
          ? t("Not signed in")
          : `agy ${state.agy.version ?? ""}`.trim();
  const statusDot = activeProvider === "claude"
    ? (state.claude?.installing ? "run" : (state.claude?.error || claudeHealth.level === "empty") ? "err" : (!claudeReady || state.claude?.needsAuth || claudeHealth.level === "warn") ? "warn" : "ok")
    : (state.agy.checking ? "run" : (!state.agy.found || allEmpty) ? "err" : (!ready || agyHealth.level === "empty" || agyHealth.level === "warn") ? "warn" : "ok");
  const tools = state.tools;
  const toolCount = tools ? tools.mcp.length + tools.plugins.length + tools.schedules.length + (tools.skills?.length ?? 0) : 0;
  const agyWorstText = agyHealth.worst ? `${bucketLabel(agyHealth.worst.bucket)} ${agyHealth.worst.usedPct}%` : "";
  const claudeWorstText = claudeHealth.worst ? `${bucketLabel(claudeHealth.worst.bucket)} ${claudeHealth.worst.usedPct}%` : "";

  return (
    <div className={`sb ${splash === "show" ? "sp-hold" : splash ? "sp-enter" : ""}`}>
      {splashEl}
      <header className="sb-brand">
        <img className="sb-logo" src={logo} alt="" />
        <div className="sb-brand-text">
          <div className="sb-wordmark">Levity</div>
          <div className="sb-status" title={status}>
            <span className={`lv-dot ${statusDot}`} />
            <span className="sb-status-text">{status}</span>
          </div>
        </div>
        <button type="button" className="sb-cta" onClick={() => send({ type: "newSession", provider: activeProvider })} disabled={!canStartNew}
          title={activeProvider === "claude" ? t("New Claude session") : t("New session")}>
          <Icon name="plus" size={13} /> <span className="sb-cta-label">{t("New")}</span>
        </button>
      </header>

      <div className="sb-provider-switch" role="radiogroup" aria-label={t("Active backend")}>
        <button type="button" role="radio" aria-checked={activeProvider === "agy"}
          className={`sb-prov-btn ${activeProvider === "agy" ? "on" : ""}`}
          onClick={() => send({ type: "setDefaultProvider", provider: "agy" })}>
          Antigravity
          {agyTabDot && <span className={`lv-dot ${agyTabDot}`} aria-hidden="true" />}
        </button>
        <button type="button" role="radio" aria-checked={activeProvider === "claude"}
          className={`sb-prov-btn ${activeProvider === "claude" ? "on" : ""}`}
          onClick={() => send({ type: "setDefaultProvider", provider: "claude" })}>
          Claude
          {claudeTabDot && <span className={`lv-dot ${claudeTabDot}`} aria-hidden="true" />}
        </button>
      </div>

      {activeProvider === "claude" ? (
        <>
          {state.claude && <ClaudeCard c={state.claude} groups={claudeGroups} health={claudeHealth} />}
          {ready && (
            <InactiveProviderStrip
              icon="user"
              name={state.tier ?? "Antigravity"}
              summary={agyWorstText}
              dot={agyTabDot || undefined}
              onSelect={() => send({ type: "setDefaultProvider", provider: "agy" })}
            />
          )}
        </>
      ) : (
        <>
          {ready
            ? <Quota state={state} groups={agyGroups} open={!!ui.accountOpen} onToggle={() => setUi({ ...ui, accountOpen: !ui.accountOpen })}
                expanded={!!ui.quotasExpanded} onToggleExpanded={() => setUi({ ...ui, quotasExpanded: !ui.quotasExpanded })}
                fallbackOpen={!!ui.fallbackOpen} onToggleFallback={() => setUi({ ...ui, fallbackOpen: !ui.fallbackOpen })} />
            : state.agy.checking
              ? <div className="sb-checking lv-muted"><span className="lv-dot run" /> {t("Loading…")}</div>
              : <div className="sb-setup-wrap"><Account state={state} /></div>}
          {state.claude && (state.claude.available || state.claude.connected) && (
            <InactiveProviderStrip
              icon="bot"
              name={state.claude.accountLabel || "Claude"}
              summary={claudeWorstText}
              dot={claudeTabDot || undefined}
              onSelect={() => send({ type: "setDefaultProvider", provider: "claude" })}
              onNew={claudeReady ? () => send({ type: "newSession", provider: "claude" }) : undefined}
              newTitle={t("New Claude session")}
            />
          )}
        </>
      )}

      {!firstRun && <Section title={t("Sessions")} count={visibleSessions(state, ui, liveHits).length || undefined} open={ui.sessionsOpen} onToggle={() => setUi({ ...ui, sessionsOpen: !ui.sessionsOpen })}>
        <SessionList state={state} ui={ui} setUi={setUi} hits={liveHits} ready={canStartNew} provider={activeProvider} />
      </Section>}

      {state.studio && !(firstRun && !state.studio.agents.length && !state.studio.teams.length) && (
        <Section title={t("Agent Studio")} count={(state.studio.agents.length + state.studio.teams.length) || undefined}
          open={ui.studioOpen !== false} onToggle={() => setUi({ ...ui, studioOpen: ui.studioOpen === false })}
          action={<>
            <button type="button" className="lv-btn sb-icon" title={t("New agent")} aria-label={t("New agent")} onClick={() => send({ type: "openStudio", focus: { tab: "agents", create: true } })}><Icon name="plus" size={13} /></button>
            <button type="button" className="lv-btn sb-icon" title={t("New team")} aria-label={t("New team")} onClick={() => send({ type: "openStudio", focus: { tab: "teams", create: true } })}><Icon name="users" size={13} /></button>
          </>}>
          <Studio studio={state.studio} ready={ready} onRun={setRunTeam} />
        </Section>
      )}

      {state.agy.found && (
        <Section title={t("MCP, plugins & skills")} count={toolCount || undefined} subtle
          open={ui.toolsOpen === true} onToggle={() => setUi({ ...ui, toolsOpen: !ui.toolsOpen })}
          action={<>
            <button type="button" className="lv-btn sb-icon" title={t("Discover plugins & MCP servers")} aria-label={t("Discover plugins & MCP servers")} onClick={() => send({ type: "openCatalog" })}><Icon name="star" size={13} /></button>
            <button type="button" className="lv-btn sb-icon" title={t("Add MCP server, plugin, skill or schedule")} aria-label={t("Add MCP server, plugin, skill or schedule")} onClick={() => send({ type: "toolAdd" })}><Icon name="plus" size={13} /></button>
          </>}>
          <Tools tools={tools} />
        </Section>
      )}

      <div className="sb-spacer" />
      <footer className="sb-footer">
        <button type="button" className="lv-btn sb-support" onClick={() => send({ type: "sponsor" })}>
          <Icon name="heart" size={13} /> {t("Support Levity")}
        </button>
        <button type="button" className="lv-btn sb-icon" title={t("Report a problem")} aria-label={t("Report a problem")} onClick={() => send({ type: "reportIssue" })}><Icon name="bug" size={13} /></button>
        <button type="button" className="lv-btn sb-icon" title={t("What's new")} aria-label={t("What's new")} onClick={() => send({ type: "whatsNew" })}><Icon name="info" size={13} /></button>
        <button type="button" className="lv-btn sb-icon" title={t("Settings")} aria-label={t("Settings")} onClick={() => send({ type: "openSettings" })}><Icon name="gear" size={13} /></button>
      </footer>
      {runTeam && <TeamRunDialog team={runTeam} onClose={() => setRunTeam(null)}
        onRun={(task) => send({ type: "runTeam", teamId: runTeam.id, task })}
        onEdit={() => send({ type: "openStudio", focus: { tab: "teams", teamId: runTeam.id } })} />}
    </div>
  );
}

const bucketLabel = (b: UsageBucket) => (b.window === "5h" ? t("5 hours") : b.window === "weekly" ? t("Weekly") : b.name);

/** Schlanke 1-Zeilen-Statusleiste für das gerade inaktive Backend (Klick schaltet um). */
function InactiveProviderStrip({ icon, name, summary, dot, onSelect, onNew, newTitle }: {
  icon: string; name: string; summary?: string; dot?: string;
  onSelect: () => void; onNew?: () => void; newTitle?: string;
}) {
  return (
    <div className="sb-inactive-strip">
      <button type="button" className="sb-inactive-btn" onClick={onSelect} title={name}>
        <Icon name={icon} size={12} />
        <span className="sb-inactive-name">{name}</span>
        {summary && <span className={`sb-inactive-sum ${dot === "err" ? "err" : dot === "warn" ? "warn" : ""}`}>{summary}</span>}
        {dot && <span className={`lv-dot ${dot}`} aria-hidden="true" />}
      </button>
      {onNew && (
        <button type="button" className="lv-btn sb-icon" title={newTitle} aria-label={newTitle} onClick={onNew}>
          <Icon name="plus" size={12} />
        </button>
      )}
    </div>
  );
}

/** Lokale Claude-ACP-Karte: zeigt Konto, 5h-/Wochen-Kontingent und Schnellstart oder 1-Klick-Adapter-Installation. */
function ClaudeCard({ c, groups, health }: {
  c: NonNullable<SidebarState["claude"]>;
  groups: QuotaGroupView[];
  health: ReturnType<typeof summarizeQuotaHealth>;
}) {
  const dot = c.installing ? "run"
    : (c.error || health.level === "empty") ? "err"
    : (!c.available || c.needsAuth || health.level === "warn") ? "warn"
    : "ok";
  const title = c.accountLabel || "Claude";
  return (
    <section className={`sb-quota sb-claude ${c.error || health.level === "empty" ? "has-warn" : ""}`} aria-label="Claude">
      <div className="sb-q-head">
        <div className="sb-claude-head">
          <Icon name="bot" size={12} />
          <span className="sb-q-head-label">{title}</span>
          <span className={`lv-dot ${dot}`} aria-hidden="true" />
        </div>
        <div className="sb-claude-actions">
          {c.available && (
            <button type="button" className="lv-btn sb-icon" title={t("New Claude session")} aria-label={t("New Claude session")}
              onClick={() => send({ type: "newSession", provider: "claude" })}>
              <Icon name="plus" size={12} />
            </button>
          )}
          {c.available && (
            <button type="button" className="lv-btn sb-icon" title={t("Update Claude ACP (new models)")} aria-label={t("Update Claude ACP (new models)")}
              disabled={!!c.installing} onClick={() => send({ type: "installClaudeAcp" })}>
              <Icon name="download" size={12} />
            </button>
          )}
          <button type="button" className="lv-btn sb-icon sb-q-refresh" title={t("Refresh")} aria-label={t("Refresh")}
            onClick={() => send({ type: "refreshClaude" })}>
            <Icon name="refresh" size={12} spin={!!c.installing} />
          </button>
        </div>
      </div>

      {groups.length > 0 && (
        <div className="sb-q-body">
          {groups.map((g) => (
            <div key={g.name} className="sb-q-group">
              {g.buckets.map((item) => <QuotaRow key={item.bucket.id} item={item} />)}
            </div>
          ))}
        </div>
      )}

      {!c.adapterFound && (
        <div className="sb-claude-note">
          <div className="lv-muted sb-small">{t("Runs Claude locally with your own Anthropic API key or an existing Claude Code sign-in (0 agy quota).")}</div>
          <button type="button" className="lv-btn primary" disabled={!!c.installing} onClick={() => send({ type: "installClaudeAcp" })}>
            <Icon name="download" size={12} /> {c.installing ? t("Installing…") : t("Install Claude ACP")}
          </button>
        </div>
      )}

      {c.adapterFound && !c.binaryFound && !c.available && (
        <div className="sb-claude-note">
          <div className="lv-muted sb-small">{t("Claude program file missing or incomplete. Reinstall Claude ACP or set levity.claude.executablePath.")}</div>
          <button type="button" className="lv-btn primary" disabled={!!c.installing} onClick={() => send({ type: "installClaudeAcp" })}>
            <Icon name="download" size={12} /> {c.installing ? t("Installing…") : t("Install Claude ACP")}
          </button>
          <button type="button" className="lv-btn secondary" onClick={() => send({ type: "openSettings" })}>{t("Settings")}</button>
        </div>
      )}

      {c.available && c.needsAuth && (
        <div className="sb-claude-note">
          <div className="lv-muted sb-small">{c.apiKeySet
            ? t("Anthropic did not accept the saved API key.")
            : t("Claude is not signed in. Use your own Anthropic API key.")}</div>
          <button type="button" className="lv-btn primary" onClick={() => send({ type: "claudeKey", action: "setup" })}>{t("Enter API key")}</button>
        </div>
      )}

      {c.available && !c.needsAuth && !c.apiKeySet && groups.length === 0 && !c.error && (
        <div className="sb-claude-note">
          <div className="lv-muted sb-small">{t("Ready · 0 agy quota · live quota appears after the first turn.")}</div>
        </div>
      )}

      {c.available && !c.needsAuth && (
        <div className="sb-claude-note">
          <button type="button" className="sb-link sb-small" onClick={() => send({ type: "claudeKey", action: c.apiKeySet ? "remove" : "setup" })}>
            {c.apiKeySet ? t("Remove API key") : t("Use your own API key")}
          </button>
        </div>
      )}

      {c.error && <div className="sb-claude-note sb-err sb-small">{c.error}</div>}
    </section>
  );
}

/** Konto- & Kontingent-Karte: % übrig, voller Balken mit Zeit-Marker, Reset & Prognose beide sichtbar. */
function Quota({ state, groups, open, onToggle, expanded, onToggleExpanded, fallbackOpen, onToggleFallback }: {
  state: SidebarState; groups: QuotaGroupView[]; open: boolean; onToggle: () => void; expanded: boolean; onToggleExpanded: () => void;
  fallbackOpen: boolean; onToggleFallback: () => void;
}) {
  const totalBuckets = groups.reduce((n, g) => n + g.buckets.length, 0);
  const canCompact = totalBuckets > COMPACT_BUCKET_LIMIT;
  const compact = canCompact && !expanded;
  const compactItems = useMemo(() => (compact ? selectCompactBuckets(groups, 2) : []), [compact, groups]);
  const manyGroups = groups.length > 1;
  const problem = state.eligibility ? t("Account not eligible") : state.usageError ? t("Quota could not be loaded") : undefined;
  const remoteOn = state.remote?.status === "running";
  const showDetails = open || !!problem;
  const headLabel = problem ?? state.tier ?? t("agy account");

  return (
    <section className={`sb-quota ${problem ? "has-warn" : ""}`} aria-label={t("Account & usage")}>
      <div className="sb-q-head">
        <button type="button" className={`sb-q-head-btn ${problem ? "warn" : ""}`} onClick={onToggle} aria-expanded={showDetails} title={t("Account & usage")}>
          <Icon name={problem ? "warn" : "user"} size={12} />
          <span className="sb-q-head-label">{headLabel}</span>
          {remoteOn && <span className="sb-q-remote" title={t("Remote Control is on")}><Icon name="phone" size={11} /></span>}
          <span className={`sb-chev ${showDetails ? "open" : ""}`}><Icon name="chev-right" size={12} /></span>
        </button>
        <button type="button" className="lv-btn sb-icon sb-q-refresh" title={t("Refresh")} aria-label={t("Refresh")} onClick={() => send({ type: "refresh" })}>
          <Icon name="refresh" size={12} spin={state.loading} />
        </button>
      </div>

      {showDetails && (
        <div className="sb-q-drawer">
          <Account state={state} />
        </div>
      )}

      {(groups.length > 0 || state.loading) && (
        <div className="sb-q-body">
          {!groups.length && state.loading && (
            <div className="sb-q-loading lv-muted"><span className="lv-dot run" /> {t("Loading usage…")}</div>
          )}
          {compact ? (
            <div className="sb-q-group">
              {compactItems.map((entry) => (
                <div key={entry.item.bucket.id} className="sb-q-compact-entry">
                  {manyGroups && <div className="sb-q-group-name" title={entry.groupDescription}>{entry.groupName}</div>}
                  <QuotaRow item={entry.item} />
                </div>
              ))}
            </div>
          ) : (
            groups.map((g) => (
              <div key={g.name} className="sb-q-group">
                {manyGroups && <div className="sb-q-group-name" title={g.description}>{g.name}</div>}
                {g.buckets.map((item) => <QuotaRow key={item.bucket.id} item={item} />)}
              </div>
            ))
          )}
          {canCompact && (
            <button type="button" className="sb-q-more-btn" onClick={onToggleExpanded}>
              <span>{expanded ? t("Show fewer") : t("Show all quotas ({0})", totalBuckets)}</span>
              <Icon name={expanded ? "chev-down" : "chev-right"} size={11} />
            </button>
          )}
        </div>
      )}

      {!problem && <Fallback state={state} open={fallbackOpen} onToggle={onToggleFallback} />}

      <button type="button" className="sb-q-analytics-bar" onClick={() => send({ type: "openAnalytics" })}>
        <Icon name="chart" size={12} />
        <span className="sb-q-analytics-label">{t("Usage analytics & firewall")}</span>
        <Icon name="arrow-right" size={11} />
      </button>
    </section>
  );
}

const FALLBACK_MODES: Array<{ mode: FallbackSetting; label: string; help: string }> = [
  { mode: "auto", label: "Other model", help: "Continue on a model of your plan that still has quota – no extra cost. The Gemini reserve is used only when your whole plan is used up." },
  { mode: "sameModel", label: "Stay on Gemini", help: "Gemini stays Gemini: continue in the Gemini reserve with your own API key (billed to your Google Cloud project). Without a reserve, like \"Other model\"." },
  { mode: "off", label: "Off", help: "Don't switch. Before sending, Levity asks what to do when the model's quota is used up." },
];

/** Ausweichen bei leerem Kontingent: Modus, bevorzugtes Modell und Gemini-Reserve – zugeklappt nur die Wirkung. */
function Fallback({ state, open, onToggle }: { state: SidebarState; open: boolean; onToggle: () => void }) {
  const mode = state.fallback?.mode ?? "auto";
  const preferred = state.fallback?.preferred ?? "";
  const reserve = state.account.reserve;
  const reserveReady = reserve?.state === "ready" && !reserve.paused;
  const preview = useMemo(() => fallbackPreview({ groups: state.usage, setting: mode, preferred: preferred || undefined, reserveReady }),
    [state.usage, mode, preferred, reserveReady]);
  const models = useMemo(() => [...new Set((state.usage ?? []).flatMap((g) => groupModelNames(g)))], [state.usage]);
  const target = (to: (typeof preview)[number]["to"]) => to.kind === "model" ? to.name : to.kind === "reserve" ? t("Gemini reserve") : t("nothing free");
  const active = preview[0];
  const label = FALLBACK_MODES.find((m) => m.mode === mode)!;
  const summary = active ? `→ ${target(active.to)}` : mode === "off" ? t("Off") : preferred ? `${t(label.label)} · ${preferred}` : t(label.label);
  const summaryTip = active ? preview.map((p) => `${p.group} ${t("used up")} → ${target(p.to)}`).join("\n") : summary;
  return (
    <div className={`sb-fb ${active ? (active.to.kind === "none" ? "blocked" : "active") : ""}`}>
      <button type="button" className="sb-fb-head" onClick={onToggle} aria-expanded={open} title={`${t("When a quota runs out")}\n${summaryTip}`}>
        <Icon name="swap" size={12} />
        <span className="sb-fb-title">{t("When a quota runs out")}</span>
        <span className="sb-fb-sum">{summary}</span>
        <span className={`sb-chev ${open ? "open" : ""}`}><Icon name="chev-right" size={11} /></span>
      </button>
      {open && (
        <div className="sb-fb-body">
          <div className="sb-seg" role="radiogroup" aria-label={t("When a quota runs out")}>
            {FALLBACK_MODES.map((m) => (
              <button key={m.mode} type="button" role="radio" aria-checked={mode === m.mode} className={mode === m.mode ? "on" : ""}
                title={t(m.help)}
                onClick={() => mode !== m.mode && send({ type: "setFallback", mode: m.mode })}>{t(m.label)}</button>
            ))}
          </div>
          {mode !== "off" && models.length > 0 && (
            <label className="sb-fb-row">
              <span>{t("Prefer")}</span>
              <select value={models.includes(preferred) || !preferred ? preferred : "__custom"} onChange={(e) => send({ type: "setFallback", preferred: e.target.value === "__custom" ? preferred : e.target.value })}>
                <option value="">{t("Automatic (first model with quota)")}</option>
                {models.map((m) => <option key={m} value={m}>{m}</option>)}
                {preferred && !models.includes(preferred) && <option value="__custom">{preferred}</option>}
              </select>
            </label>
          )}
          {preview.map((p) => (
            <div key={p.group} className={`sb-fb-now ${p.to.kind === "none" ? "blocked" : ""}`}>
              <Icon name={p.to.kind === "none" ? "warn" : "arrow-right"} size={11} />
              <span>{p.group} {t("used up")} → <strong>{target(p.to)}</strong></span>
            </div>
          ))}
          {reserve && <Reserve r={reserve} />}
        </div>
      )}
    </div>
  );
}

function QuotaRow({ item }: { item: QuotaBucketView }) {
  const { bucket: b, usedPct, windowElapsedPct, forecastAt, level } = item;
  const label = bucketLabel(b);
  const showPace = windowElapsedPct !== undefined && windowElapsedPct > 2 && windowElapsedPct < 98 && level !== "disabled" && level !== "empty";
  const tip = [
    b.description,
    showPace ? t("Time elapsed in this window: {0}%", windowElapsedPct) : "",
    forecastAt ? t("Projected from your average pace in this window") : "",
  ].filter(Boolean).join("\n");

  return (
    <div className={`sb-q-item ${level}`} title={tip || undefined}>
      <div className="sb-q-top">
        <span className="sb-q-label">{label}</span>
        <span className="sb-q-val">
          {level === "disabled" ? (
            <span className="lv-muted">–</span>
          ) : level === "empty" ? (
            <span className="sb-q-empty">100% · {t("limit reached")}</span>
          ) : (
            <strong>{usedPct}%</strong>
          )}
        </span>
      </div>
      <div
        className="sb-meter"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={level === "disabled" ? 0 : usedPct}
        aria-valuetext={level === "disabled" ? t("disabled") : level === "empty" ? t("limit reached") : `${usedPct}%`}
      >
        <div className="sb-meter-fill" style={{ width: `${level === "disabled" ? 0 : usedPct}%` }} />
        {showPace && <span className="sb-meter-pace" style={{ left: `${windowElapsedPct}%` }} aria-hidden="true" />}
      </div>
      {(b.resetTime || forecastAt) && level !== "disabled" && (
        <div className="sb-q-meta">
          {b.resetTime && (
            <span className="sb-q-reset" title={`${level === "empty" ? t("Available again") : t("Resets")}: ${formatReset(b.resetTime)}`}>
              <Icon name="refresh" size={9} />
              <span>{formatReset(b.resetTime)}</span>
            </span>
          )}
          {forecastAt && (
            <span className="sb-q-forecast" title={t("Projected from your average pace in this window")}>
              <Icon name="clock" size={9} />
              <span>{t("empty")} {formatReset(new Date(forecastAt).toISOString())}</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Agent Studio: Teams mit einem Klick starten, eigene Agenten öffnen, Studio dezent erreichbar. */
function Studio({ studio, ready, onRun }: { studio: StudioSummary; ready: boolean; onRun: (team: RunnableTeam) => void }) {
  const open = (focus?: StudioFocus) => send({ type: "openStudio", focus });
  const model = (m: string) => (m === "pro" ? "Pro" : m === "flash" ? "Flash" : "");
  const hasTeams = studio.teams.length > 0;
  const hasAgents = studio.agents.length > 0;
  return (
    <div className="sb-studio">
      {hasTeams && (
        <div className="sb-sub-group">
          {hasAgents && <div className="sb-sub-label">{t("Teams")}</div>}
          <ul className="sb-quick">
            {studio.teams.map((tm) => (
              <li key={tm.id} className="sb-quick-row">
                <button type="button" className="sb-quick-name" title={`${tm.members.join(" · ")}\n${t("Edit in Agent Studio")}`} onClick={() => open({ tab: "teams", teamId: tm.id })}>
                  <Icon name="users" size={12} /> <span>{tm.name}</span> <em>{tm.members.length}</em>
                </button>
                <button type="button" className="lv-btn sb-run" disabled={!ready} title={t("Run this team in a new chat")} onClick={() => onRun(tm)}>
                  <Icon name="play" size={9} /> {t("Run")}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {hasAgents ? (
        <div className="sb-sub-group">
          {hasTeams && <div className="sb-sub-label">{t("Agents")}</div>}
          <ul className="sb-quick">
            {studio.agents.map((a) => (
              <li key={a.path} className="sb-quick-row">
                <button type="button" className="sb-quick-name" title={[a.description, t("Edit in Agent Studio")].filter(Boolean).join("\n")} onClick={() => open({ tab: "agents", path: a.path })}>
                  <Icon name="bot" size={12} /> <span>{a.name}</span>
                  <em>{[model(a.model), a.scope === "global" ? t("Global") : ""].filter(Boolean).join(" · ")}</em>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : !hasTeams && (
        <div className="sb-quick-empty sb-small">
          <button type="button" className="sb-link" onClick={() => open({ tab: "agents", create: true })}>{t("Create your first agent")}</button>
        </div>
      )}
      <button type="button" className="sb-studio-open" onClick={() => open()}>
        <Icon name="users" size={12} />
        <span>{t("Open Agent Studio")}</span>
        <Icon name="arrow-right" size={11} />
      </button>
    </div>
  );
}

function Toggle({ on, busy, label, onChange }: { on: boolean; busy?: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <button type="button" className={`sb-toggle ${on ? "on" : ""}`} role="switch" aria-checked={on} aria-label={label} title={on ? t("Enabled – click to disable") : t("Disabled – click to enable")}
      disabled={busy} onClick={() => onChange(!on)}><i /></button>
  );
}

/** MCP-Server, Plugins, Skills und Zeitpläne – dezent, einheitliche Spaltenflucht. */
function Tools({ tools }: { tools?: ToolsState }) {
  if (!tools) return <div className="lv-muted sb-small sb-tl-empty"><span className="lv-dot run" /> {t("Loading…")}</div>;
  const busy = tools.busy;
  const skills = tools.skills ?? [];
  const empty = !tools.mcp.length && !tools.plugins.length && !tools.schedules.length && !skills.length;
  return (
    <ul className="sb-tl">
      {tools.mcp.map((s) => (
        <li key={`m-${s.name}`} className={`sb-tl-row ${s.disabled ? "off" : ""}`} title={`${t("MCP server")} · ${s.target}`}>
          <span className="sb-tl-lead"><Toggle on={!s.disabled} busy={busy === s.name} label={s.name} onChange={(v) => send({ type: "mcpToggle", name: s.name, enable: v })} /></span>
          <span className="sb-tl-name">{s.name}</span>
          <span className="sb-tl-meta">{t("MCP")}</span>
          <button type="button" className="lv-btn sb-icon sb-tl-x" title={t("Remove")} aria-label={`${t("Remove")}: ${s.name}`} onClick={() => send({ type: "mcpRemove", name: s.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {tools.plugins.map((p) => (
        <li key={`p-${p.name}`} className={`sb-tl-row ${p.enabled ? "" : "off"}`} title={[t("Plugin"), p.source, p.skills.length ? `${t("Skills")}: ${p.skills.join(", ")}` : ""].filter(Boolean).join("\n")}>
          <span className="sb-tl-lead"><Toggle on={p.enabled} busy={busy === p.name} label={p.name} onChange={(v) => send({ type: "pluginToggle", name: p.name, enable: v })} /></span>
          <span className="sb-tl-name">{p.name}</span>
          <span className="sb-tl-meta">{p.version ? `v${p.version}` : t("Plugin")}</span>
          <button type="button" className="lv-btn sb-icon sb-tl-x" title={t("Uninstall")} aria-label={`${t("Uninstall")}: ${p.name}`} onClick={() => send({ type: "pluginRemove", name: p.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {skills.map((s) => (
        <li key={`k-${s.path}`} className="sb-tl-row" title={[t("Skill"), s.description, s.scope === "global" ? t("All projects") : t("This project")].filter(Boolean).join("\n")}>
          <span className="sb-tl-lead sb-tl-icon"><Icon name="book" size={11} /></span>
          <button type="button" className="sb-tl-name sb-tl-open" onClick={() => send({ type: "skillOpen", path: s.path })}>{s.name}</button>
          <span className="sb-tl-meta">{t("Skill")}</span>
          <button type="button" className="lv-btn sb-icon sb-tl-x" title={t("Delete")} aria-label={`${t("Delete")}: ${s.name}`} onClick={() => send({ type: "skillRemove", path: s.path, name: s.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {tools.schedules.map((s) => (
        <li key={`s-${s.id}`} className="sb-tl-row" title={[s.description, s.prompt, t("Schedules are switched on in agy's Automations dashboard.")].filter(Boolean).join("\n\n")}>
          <span className="sb-tl-lead sb-tl-icon"><Icon name="clock" size={11} /></span>
          <button type="button" className="sb-tl-name sb-tl-open" onClick={() => send({ type: "scheduleOpen", path: s.path })}>{s.name}</button>
          <span className="sb-tl-meta lv-mono">{s.cron}</span>
          <button type="button" className="lv-btn sb-icon sb-tl-x" title={t("Delete")} aria-label={`${t("Delete")}: ${s.name}`} onClick={() => send({ type: "scheduleRemove", id: s.id, name: s.name })}><Icon name="trash" size={11} /></button>
        </li>
      ))}
      {tools.pluginsError && <li className="sb-error sb-small">{tools.pluginsError}</li>}
      {empty && (
        <li className="lv-muted sb-small sb-tl-empty">
          {t("No MCP servers or plugins yet.")}{" "}
          <button type="button" className="sb-link" onClick={() => send({ type: "openCatalog" })}>{t("Discover")}</button>
        </li>
      )}
    </ul>
  );
}

function Section(props: { title: string; open: boolean; onToggle: () => void; count?: number; subtle?: boolean; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className={`sb-section ${props.open ? "open" : ""} ${props.subtle ? "subtle" : ""}`}>
      <header className="sb-section-head">
        <button type="button" className="sb-section-toggle" onClick={props.onToggle} aria-expanded={props.open}>
          <span className="sb-chev"><Icon name="chev-right" size={12} /></span>
          <span className="sb-section-title">{props.title}</span>
          {props.count !== undefined && <span className="sb-count">{props.count}</span>}
        </button>
        {props.action && <span className="sb-section-actions">{props.action}</span>}
      </header>
      {props.open && <div className="sb-section-body">{props.children}</div>}
    </section>
  );
}

function Account({ state }: { state: SidebarState }) {
  const elig = state.eligibility && <Eligibility e={state.eligibility} />;
  if (state.setup.step !== "ready") return <>{elig}<Setup state={state} /></>;
  const acc = state.account;
  return (
    <div className="sb-account">
      <div className="sb-who">
        <div className="sb-who-text">
          <span className="sb-who-sub">{acc.method ? `${t("Signed in")} ${methodLabel(acc.method)}` : t("Signed in")}</span>
        </div>
        {acc.canLogout && <>
          <button type="button" className="lv-btn sb-icon" title={t("Switch account")} aria-label={t("Switch account")} onClick={() => send({ type: "logout", switchAccount: true })}><Icon name="swap" size={13} /></button>
          <button type="button" className="lv-btn sb-icon" title={t("Sign out")} aria-label={t("Sign out")} onClick={() => send({ type: "logout" })}><Icon name="logout" size={13} /></button>
        </>}
      </div>
      {elig}
      {state.remote && <Remote r={state.remote} />}
      {state.usageError && !state.eligibility && (
        <div className="sb-card warn sb-small">
          <div>{t("Levity could not reach agy's quota service. Check your network or proxy, then try again. You can keep chatting.")}</div>
          <div className="sb-elig-actions">
            <button type="button" className="lv-btn primary" disabled={state.loading} onClick={() => send({ type: "refresh" })}>{t("Check again")}</button>
            <button type="button" className="lv-btn" onClick={() => send({ type: "login" })}>{t("Sign in again")}</button>
          </div>
          <details className="sb-elig-raw"><summary>{t("Details")}</summary><div className="lv-mono">{state.usageError}</div></details>
        </div>
      )}
    </div>
  );
}

/** agy lehnt das Konto ab: verständlich erklären und den passenden Ausweg anbieten. */
// Bewusst kein „anderes Konto verwenden“: eine Ablehnung durch Google wird nicht umgangen.
function Eligibility({ e }: { e: NonNullable<SidebarState["eligibility"]> }) {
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
        {e.url && <button type="button" className="lv-btn primary" onClick={() => send({ type: "openUrl", url: e.url! })}>{t("Verify account")}</button>}
        {!e.url && e.kind === "age" && <button type="button" className="lv-btn primary" onClick={() => send({ type: "openUrl", url: AGE_HELP_URL })}>{t("Open Google account")}</button>}
        <button type="button" className="lv-btn" onClick={() => send({ type: "refresh" })}>{t("Check again")}</button>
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
      <span className="sb-remote-icon"><Icon name="phone" size={12} /></span>
      <div className="sb-who-text">
        <span className="sb-remote-name">{t("Remote Control")}{on && <span className="lv-dot ok" />}</span>
        <span className={`sb-who-sub ${r.error ? "sb-err" : ""}`}>{r.error ? r.error : sub}</span>
        {on && !r.busy && (
          <button type="button" className="sb-link sb-small sb-remote-link" title={t("Sign in with the same Google account and pick this computer")} onClick={() => send({ type: "openUrl", url: REMOTE_CONTROL_URL })}>
            <Icon name="link" size={11} /> antigravity.google.com
          </button>
        )}
      </div>
      <button type="button" className={`lv-btn ${on ? "" : "secondary"}`} disabled={r.busy} onClick={() => send({ type: "remoteControl", action: on ? "stop" : "start" })}>
        {on ? t("Stop") : t("Start")}
      </button>
    </div>
  );
}

/** Gemini-Reserve: eigener API-Schlüssel, wenn das ganze Abo leer ist – mit Guthaben-Balken und Stopp-Regler. */
function Reserve({ r }: { r: NonNullable<SidebarState["account"]["reserve"]> }) {
  const b = r.budget;
  const bal = b.balanceUsd && b.balanceUsd > 0 ? b.balanceUsd : undefined;
  const defaultStop = bal !== undefined ? (b.stopUsd ?? Math.round(bal * 0.9 * 100) / 100) : 0;
  const [dragStop, setDragStop] = useState<number | null>(null);
  const pendingStop = useRef<number | null>(null);
  const defaultStopRef = useRef(defaultStop);
  defaultStopRef.current = defaultStop;

  useEffect(() => {
    setDragStop(null);
    pendingStop.current = null;
  }, [bal]);

  const commitStop = () => {
    if (pendingStop.current === null) return;
    const next = pendingStop.current;
    pendingStop.current = null;
    setDragStop(null);
    if (Math.abs(next - defaultStopRef.current) >= 0.005) send({ type: "reserveStop", usd: next });
  };
  const commitStopRef = useRef(commitStop);
  commitStopRef.current = commitStop;

  useEffect(() => {
    if (dragStop === null) return;
    const onUp = () => commitStopRef.current();
    window.addEventListener("pointerup", onUp);
    return () => window.removeEventListener("pointerup", onUp);
  }, [dragStop !== null]);

  if (r.state === "none") {
    return (
      <div className="sb-remote" title={t("Used when your plan's quota is used up – see \"When a quota runs out\". Billed to your own Google Cloud project; set a spending limit in AI Studio.")}>
        <span className="sb-remote-icon"><Icon name="bolt" size={12} /></span>
        <div className="sb-who-text">
          <span className="sb-remote-name">{t("Gemini reserve")}</span>
          <span className="sb-who-sub">{t("Keep going with your own Gemini API key when every quota is used up")}</span>
        </div>
        <button type="button" className="lv-btn secondary" onClick={() => send({ type: "reserve", action: "setup" })}>{t("Set up")}</button>
      </div>
    );
  }

  const fmtTok = (n: number) => fmtTokens(n);
  const on = r.state === "ready";
  const stopVal = dragStop ?? defaultStop;
  const spent = b.spentUsd;
  const spentPct = bal ? Math.min(100, (spent / bal) * 100) : 0;
  const stopPct = bal ? Math.min(100, Math.max(0, (stopVal / bal) * 100)) : 0;
  const step = bal !== undefined ? (bal >= 50 ? 0.5 : bal >= 5 ? 0.1 : 0.05) : 0.1;
  const barTone = r.paused === "limit" || r.paused === "credit" || (bal !== undefined && (spent >= bal || spent >= stopVal))
    ? "empty"
    : bal !== undefined && stopVal > 0 && spent >= stopVal * 0.85
      ? "warn"
      : "";
  const iconTone = r.paused === "key" || r.paused === "credit" ? "err"
    : r.paused === "limit" || r.paused === "error" ? "warn"
    : on && r.chats > 0 ? "on"
    : "";
  const setDate = b.setAt ? new Date(b.setAt).toLocaleDateString(getLocale(), { day: "numeric", month: "short" }) : "";
  const cachePct = b.tokens > 0 && b.cachedTokens > 0 ? Math.min(100, Math.round((b.cachedTokens / b.tokens) * 100)) : 0;
  const tokenNote = b.tokens > 0
    ? (cachePct > 0
      ? t("estimated · {0} tokens, {1}% from cache", fmtTok(b.tokens), cachePct)
      : t("estimated · {0} tokens", fmtTok(b.tokens)))
    : t("estimated");
  const statusLine = r.paused === "key" || r.paused === "credit" ? null
    : r.paused === "limit" ? t("Stop limit reached – drag higher or enter a new balance")
    : r.paused === "error" ? `${t("Paused after an error until")} ${r.pausedUntil ? formatReset(r.pausedUntil) : ""}`.trim()
    : r.chats > 0 ? t("Active in {0} chats", r.chats)
    : undefined;
  const fullTip = [
    t("Used when your plan's quota is used up – see \"When a quota runs out\". Billed to your own Google Cloud project; set a spending limit in AI Studio."),
    bal !== undefined ? (setDate ? t("Balance per AI Studio: {0} ({1})", fmtUsd(bal), setDate) : t("Balance per AI Studio: {0}", fmtUsd(bal))) : "",
    tokenNote,
    statusLine ?? "",
  ].filter(Boolean).join("\n");

  return (
    <div className={`sb-res ${iconTone}`} title={fullTip}>
      <div className="sb-res-head">
        <span className="sb-res-icon"><Icon name="bolt" size={11} /></span>
        <span className="sb-res-title">{t("Reserve")}</span>
        {bal !== undefined ? (
          <span className="sb-res-inline-val">{fmtUsd(spent)} / {fmtUsd(bal)}</span>
        ) : (
          <span className="sb-res-inline-val">{t("~{0} this month", fmtUsd(spent))}</span>
        )}
        {on && r.chats > 0 && <span className="lv-dot ok" aria-hidden="true" />}
        <span className="sb-res-spacer" />
        <div className="sb-res-actions">
          <button type="button" className="lv-btn sb-icon" title={t("Open AI Studio billing")} aria-label={t("Open AI Studio billing")}
            onClick={() => send({ type: "reserve", action: "billing" })}><Icon name="external" size={11} /></button>
          <button type="button" className="lv-btn sb-icon" title={t("Enter or update prepaid balance")} aria-label={t("Enter or update prepaid balance")}
            onClick={() => send({ type: "reserve", action: "balance" })}><Icon name="edit" size={11} /></button>
          <button type="button" className="lv-btn sb-icon danger" title={t("Remove the Gemini reserve and its API key")} aria-label={t("Remove the Gemini reserve and its API key")}
            onClick={() => send({ type: "reserve", action: "remove" })}><Icon name="trash" size={11} /></button>
        </div>
      </div>

      {r.paused === "key" && (
        <div className="sb-res-alert">
          <span className="sb-err">{t("Google rejected the API key – set it up again")}</span>
          <button type="button" className="lv-btn secondary" onClick={() => send({ type: "reserve", action: "setup" })}>{t("Set up")}</button>
        </div>
      )}

      {r.paused === "credit" && (
        <div className="sb-res-alert">
          <span className="sb-err">{t("Prepaid balance used up – top up in AI Studio")}</span>
          <div className="sb-res-alert-btns">
            <button type="button" className="lv-btn secondary" onClick={() => send({ type: "reserve", action: "billing" })}>{t("Open AI Studio")}</button>
            <button type="button" className="lv-btn" onClick={() => send({ type: "reserve", action: "balance" })}>{t("Enter balance")}</button>
          </div>
        </div>
      )}

      {r.paused !== "key" && r.paused !== "credit" && statusLine && (
        <div className={`sb-res-status ${r.paused ? "sb-res-warn" : ""}`}>{statusLine}</div>
      )}

      {bal !== undefined ? (
        <div className="sb-res-bar-row">
          <div className={`sb-res-bar-wrap ${barTone} ${dragStop !== null ? "dragging" : ""}`} title={t("Drag to set the stop limit (currently {0})", fmtUsd(stopVal))}>
            <div className="sb-res-track">
              <div className="sb-res-fill" style={{ width: `${spentPct}%` }} />
            </div>
            <span className="sb-res-stop-mark" style={{ left: `${stopPct}%` }} aria-hidden="true" />
            <input
              type="range"
              className="sb-res-slider"
              min={0}
              max={bal}
              step={step}
              value={Math.min(bal, Math.max(0, stopVal))}
              aria-label={t("Stop limit in US dollars")}
              aria-valuetext={t("Stop at {0}", fmtUsd(stopVal))}
              onChange={(e) => {
                const v = Math.round(Number(e.target.value) * 100) / 100;
                pendingStop.current = v;
                setDragStop(v);
              }}
              onKeyUp={commitStop}
              onBlur={commitStop}
            />
          </div>
          <span className={`sb-res-stop ${dragStop !== null || r.paused === "limit" ? "hl" : ""}`}>{t("Stop {0}", fmtUsd(stopVal))}</span>
        </div>
      ) : r.paused !== "key" && r.paused !== "credit" && (
        <div className="sb-res-empty">
          <span className="sb-res-note">{tokenNote}</span>
          <button type="button" className="lv-btn secondary" onClick={() => send({ type: "reserve", action: "balance" })}>{t("Enter balance")}</button>
        </div>
      )}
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
          <button type="button" className="sb-link sb-small" onClick={() => setDetails(!details)}>{details ? t("Hide details") : t("Show details")}</button>
          {details && <pre className="sb-log lv-mono">{job.log.slice(-40).join("\n")}</pre>}
        </>
      )}
      <div className="sb-row-gap">
        {running
          ? <button type="button" className="lv-btn secondary" onClick={() => send({ type: "cancelSetupJob" })}>{t("Cancel")}</button>
          : <>
              <button type="button" className="lv-btn primary" onClick={() => send({ type: job.kind === "update" ? "runUpdate" : "runInstall" })}><Icon name="refresh" size={12} /> {t("Try again")}</button>
              <button type="button" className="lv-btn secondary" onClick={() => send({ type: "cancelSetupJob" })}>{t("Close")}</button>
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
                <button type="button" className="lv-btn primary sb-big" disabled={!!s.waiting} onClick={() => send({ type: "runInstall" })}>
                  <Icon name="download" size={14} /> {t("Install agy")}
                </button>
                {waiting("install")}
                <details className="sb-more sb-small">
                  <summary>{t("More options")}</summary>
                  <div className="sb-more-body">
                    <button type="button" className="sb-link" onClick={() => send({ type: "openSettings" })}>{t("Already installed? Set the path to agy")}</button>
                    <button type="button" className="sb-link" onClick={() => send({ type: "installTerminal" })}>{t("Install in a terminal instead")}</button>
                    <button type="button" className="sb-link" onClick={() => send({ type: "installHelp" })}>{t("Install guide")}</button>
                    <div className="sb-cmd">
                      <code className="lv-mono">{s.installCommand}</code>
                      <button type="button" className="lv-btn sb-icon" title={t("Copy")} onClick={() => send({ type: "copy", text: s.installCommand })}><Icon name="copy" size={12} /></button>
                    </div>
                    <p className="lv-muted">{t("Behind a company proxy, set the HTTPS_PROXY environment variable. Some company firewalls block downloading .exe files – then ask your IT to allow the download from storage.googleapis.com.")}</p>
                  </div>
                </details>
                {state.claude && (
                  <div className="sb-alt-start">
                    <div className="lv-muted sb-small">{t("Prefer Claude? You can start without agy.")}</div>
                    <button type="button" className="lv-btn secondary" onClick={() => send({ type: "setDefaultProvider", provider: "claude" })}>
                      <Icon name="bot" size={12} /> {t("Use Claude instead")}
                    </button>
                  </div>
                )}
              </>}
            </div>
          )}
          {s.step === "update" && (
            <div className="sb-step-body">
              {s.job ? <JobProgress job={s.job} /> : <>
                <div className="lv-muted sb-small">{t("agy {0} is too old – Levity needs {1} or newer.").replace("{0}", s.outdatedVersion ?? "?").replace("{1}", s.minVersion)}</div>
                <button type="button" className="lv-btn primary sb-big" disabled={!!s.waiting} onClick={() => send({ type: "runUpdate" })}>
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
                    {s.authUrl && <button type="button" className="lv-btn secondary" onClick={() => send({ type: "openUrl", url: s.authUrl! })}>{t("Open sign-in page")}</button>}
                    <button type="button" className="lv-btn secondary" onClick={() => send({ type: "cancelLogin" })}>{t("Cancel")}</button>
                  </div>
                </div>
              ) : <>
                <div className="lv-muted sb-small">{t("Sign in with the Google account you use for Antigravity.")}</div>
                {s.loginError && <div className="sb-err sb-small sb-setup-error" title={s.loginError}>{s.loginError}</div>}
                <button type="button" className="sb-google" disabled={!!s.waiting} onClick={() => send({ type: "login", methodId: google?.id })}>
                  <GoogleMark /> {t("Continue with Google")}
                </button>
                {waiting("login")}
                <details className="sb-more sb-small">
                  <summary>{t("Other sign-in options")}</summary>
                  <div className="sb-more-body">
                    {others.map((m) => (
                      <button type="button" key={m.id} className="sb-link" title={m.description} onClick={() => send({ type: "login", methodId: m.id })}>{m.name}</button>
                    ))}
                    <button type="button" className="sb-link" onClick={() => send({ type: "loginTerminal" })}>{t("Sign in in a terminal")}</button>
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
      <button type="button" className="sb-link sb-small sb-recheck" onClick={() => send({ type: "refresh" })}><Icon name="refresh" size={11} spin={state.loading} /> {t("Check again")}</button>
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

/** Die Sitzungen, die die Liste gerade zeigt (Bereich + Suche) – auch für die Zahl im Abschnittskopf. */
function visibleSessions(state: SidebarState, ui: SidebarUiState, hits?: Map<string, string>): SessionListItem[] {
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

function SessionList({ state, ui, setUi, hits, ready, provider }: { provider: "agy" | "claude"; state: SidebarState; ui: SidebarUiState; setUi: (u: SidebarUiState) => void; hits?: Map<string, string>; ready: boolean }) {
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
        <div className="sb-search-box">
          <span className="sb-find-icon"><Icon name="search" size={12} /></span>
          <input className="sb-search" placeholder={t("Search sessions")} aria-label={t("Search titles and messages")} value={ui.query}
            onChange={(e) => setUi({ ...ui, query: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Escape") setUi({ ...ui, query: "" }); }} />
          {ui.query && (
            <button type="button" className="sb-search-clear" title={t("Clear search")} aria-label={t("Clear search")} onClick={() => setUi({ ...ui, query: "" })}>
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
        <button type="button" className={`sb-scope ${all ? "all" : ""}`} onClick={() => setUi({ ...ui, scope: all ? "workspace" : "all" })}
          title={all ? t("Showing sessions from all folders – click for this folder only") : t("Showing sessions from this folder – click for all folders")}>
          <Icon name={all ? "globe" : "folder"} size={12} />
          <span className="sb-scope-label">{all ? t("All") : t("This folder")}</span>
        </button>
      </div>
      {state.sessionsError && <div className="sb-card warn sb-small">{state.sessionsError}</div>}
      {sessions.length === 0 && !state.sessionsError && (
        <div className="sb-empty">
          {(searching || !(ui.scope === "workspace" && state.sessions.length > 0)) && <div>{searching ? t("No matches.") : t("No sessions yet")}</div>}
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
                <div className="lv-muted sb-small">{provider === "claude" ? t("Start a new session to talk to Claude.") : t("Start a new session to talk to agy.")}</div>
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
        <button type="button" className="sb-link sb-small sb-more-sessions" onClick={() => setUi({ ...ui, showAll: !ui.showAll })}>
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
  // Menü per "⋯", Rechtsklick oder Menütaste. Es schließt nur bei Klick daneben, Escape oder nach der Auswahl –
  // nicht beim Verlassen der Zeile (sonst geht es auf dem Weg von "⋯" ins Menü zu).
  const [menuAt, setMenuAt] = useState<{ x: number; y: number; keyboard?: boolean } | null>(null);
  const menuOpen = menuAt !== null;
  const setMenuOpen = (open: boolean) => { if (!open) setMenuAt(null); };
  const rowRef = useRef<HTMLLIElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      // Klick auf "⋯" schaltet selbst um (openFromButton), Klick ins Menü wählt aus
      if (menuRef.current?.contains(t) || rowRef.current?.querySelector(".sb-row-more")?.contains(t)) return;
      setMenuAt(null);
    };
    const onBlur = () => setMenuAt(null);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("blur", onBlur);
    return () => { window.removeEventListener("mousedown", onDown, true); window.removeEventListener("blur", onBlur); };
  }, [menuOpen]);
  useEffect(() => { if (menuAt?.keyboard) menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }, [menuAt]);
  /** Öffnet das Menü an einer Bildschirmstelle; am rechten/unteren Rand klappt es nach links/oben. */
  const openMenuAt = (clientX: number, clientY: number, keyboard?: boolean) => {
    const row = rowRef.current?.getBoundingClientRect();
    if (!row) return;
    const W = 176, H = 200;
    const x = Math.max(4, Math.min(clientX, window.innerWidth - W - 4));
    const y = clientY + H > window.innerHeight - 4 ? Math.max(4, clientY - H) : clientY;
    setMenuAt({ x: x - row.left, y: y - row.top, keyboard });
  };
  const openFromButton = (el: HTMLElement, keyboard?: boolean) => {
    if (menuOpen) { setMenuAt(null); return; }
    const b = el.getBoundingClientRect();
    openMenuAt(b.right - 176, b.bottom + 2, keyboard);
  };
  const pin = () => { setMenuOpen(false); send({ type: "togglePin", sessionId: s.sessionId }); };
  const rename = () => { setMenuOpen(false); send({ type: "renameSession", sessionId: s.sessionId, title: s.title }); };
  const remove = () => { setMenuOpen(false); send({ type: "deleteSession", sessionId: s.sessionId, title: s.title, provider: s.provider }); };
  const openReplay = () => { setMenuOpen(false); send({ type: "replaySession", sessionId: s.sessionId, title: s.title }); };
  const compare = () => { setMenuOpen(false); send({ type: "compareSession", sessionId: s.sessionId, title: s.title }); };
  const isClaude = s.provider === "claude";
  const dotClass = s.waitingApproval ? "warn" : s.lastError ? "err" : s.busy ? "run" : s.open ? "ok" : "";
  return (
    <li ref={rowRef} className={`sb-row ${s.open ? "open" : ""} ${s.pinned ? "pinned" : ""} ${s.waitingApproval ? "approval" : ""} ${menuOpen ? "menu-open" : ""}`} data-session={s.sessionId}
      onContextMenu={(e) => { e.preventDefault(); openMenuAt(e.clientX, e.clientY); }}
      onKeyDown={(e) => { if (e.key === "Escape" && menuOpen) { e.preventDefault(); setMenuOpen(false); rowRef.current?.querySelector<HTMLButtonElement>(".sb-item")?.focus(); } }}>
      <button type="button" className="sb-item" onClick={() => send({ type: "openSession", sessionId: s.sessionId, title: s.title, provider: s.provider })} title={s.cwd}
        onKeyDown={(e) => {
          if (e.key === "F2") { e.preventDefault(); rename(); }
          if (e.key === "Delete" && !s.busy) { e.preventDefault(); remove(); }
          if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) { e.preventDefault(); openFromButton(e.currentTarget, true); }
        }}>
        <span className={`lv-dot ${dotClass}`} />
        <span className="sb-item-title">{s.title}</span>
        {isClaude && <span className="sb-provider-tag" title="Claude ACP">Claude</span>}
        {s.waitingApproval && (
          <span className="sb-badge warn" role="img" aria-label={t("Waiting for approval")} title={t("Waiting for approval")}><Icon name="warn" size={10} /><span className="sb-badge-text">{t("Approval")}</span></span>
        )}
        {!s.waitingApproval && s.lastError && (
          <span className="sb-badge err" title={t("The last answer ended with an error.")}>!</span>
        )}
        {!!s.agents && <span className="sb-agents" title={`${s.agents} ${t(s.agents === 1 ? "agent running" : "agents running")}`}><Icon name="agents" size={11} />{s.agents}</span>}
        <span className="sb-item-time">{relativeTime(s.updatedAt)}</span>
        {snippet && <Snippet text={snippet} query={query} />}
      </button>
      <span className="sb-row-actions">
        <button type="button" className={`lv-btn sb-icon ${s.pinned ? "pin-on" : ""}`} title={s.pinned ? t("Unpin") : t("Pin")} aria-label={`${s.pinned ? t("Unpin") : t("Pin")}: ${s.title}`} onClick={pin}><Icon name="pin" size={12} /></button>
        <button type="button" className="lv-btn sb-icon sb-row-more" title={t("More actions")} aria-label={`${t("More actions")}: ${s.title}`} aria-haspopup="menu" aria-expanded={menuOpen} onClick={(e) => openFromButton(e.currentTarget, e.detail === 0)}>⋯</button>
      </span>
      {menuOpen && (
        <div ref={menuRef} className="sb-row-menu" role="menu"
          onKeyDown={(e) => {
            const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
            const i = items.indexOf(document.activeElement as HTMLButtonElement);
            const go = (n: number) => { e.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
            if (e.key === "ArrowDown") go(i + 1);
            else if (e.key === "ArrowUp") go(i - 1);
            else if (e.key === "Home") go(0);
            else if (e.key === "End") go(items.length - 1);
            else if (e.key === "Tab") setMenuOpen(false);
          }} style={{ left: menuAt.x, top: menuAt.y }}>
          <button type="button" role="menuitem" onClick={pin}><Icon name="pin" size={12} /> {s.pinned ? t("Unpin") : t("Pin")}</button>
          {!isClaude && <button type="button" role="menuitem" onClick={openReplay}><Icon name="history" size={12} /> {t("Swarm replay")}</button>}
          {!isClaude && <button type="button" role="menuitem" onClick={compare}><Icon name="swap" size={12} /> {t("Compare runs")}</button>}
          <button type="button" role="menuitem" onClick={rename}><Icon name="edit" size={12} /> {t("Rename")}</button>
          <button type="button" role="menuitem" className="danger" onClick={remove} disabled={s.busy}><Icon name="trash" size={12} /> {t("Delete")}</button>
        </div>
      )}
    </li>
  );
}
