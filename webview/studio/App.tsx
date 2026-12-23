// Agent Studio: eigene Subagents per Formular statt Markdown, dazu Team-Vorlagen zum Starten mit einem Klick.
import { useEffect, useRef, useState } from "react";
import type { AgentResources, HostToStudio, StudioAgent, StudioFocus, StudioToHost, SubagentModel, TeamLiveInfo, TeamMember, TeamPreset } from "../../src/shared/protocol";
import { addMember, addParallel, memberId, removeMember, startNow, teamStages, withIds, wouldCycle } from "../../src/shared/team";
import { LiveBar, LiveChip, TeamCanvas, agentLabel, modelLabel, type PaletteItem } from "./TeamCanvas";
import { agentHue } from "../shared/TeamRun";
import { AgentAccess } from "./AgentAccess";
import { onHostMessage, post } from "../shared/vscode";
import { setLocale, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import { TeamRunDialog } from "../shared/TeamRun";
import { isDirty, markSaved, openDraft, syncDrafts, type Draft, type DraftState } from "./drafts";

const send = (m: StudioToHost) => post(m);
const KNOWN_TOOLS = ["read_file", "edit_file", "write_file", "run_command", "send_message"];
const POLICIES: { value: StudioAgent["commandExecutionPolicy"]; label: string }[] = [
  { value: "sandbox", label: "Sandbox (default)" },
  { value: "auto", label: "Auto" },
  { value: "eager", label: "Eager" },
  { value: "off", label: "Off – never run commands" },
];

const MEMBER_MODELS: SubagentModel[] = ["inherit", "flash_lite", "flash", "pro"];

const blank = (scope: StudioAgent["scope"]): StudioAgent => ({
  name: "", description: "", model: "inherit", tools: [], subagent: true, mainAgent: true,
  commandExecutionPolicy: "sandbox", inheritCustomizations: true, mcpServers: [], plugins: [], skills: [], body: "# System Prompt\n\n", scope,
});

interface StarterTemplate {
  id: string;
  label: string;
  agent: Omit<StudioAgent, "scope">;
}

const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    id: "code-reviewer",
    label: "Code Reviewer",
    agent: {
      name: "code-reviewer",
      description: "Reviews diffs and files for bugs, security risks, race conditions, and missing edge cases.",
      model: "pro",
      tools: ["read_file"],
      subagent: true,
      mainAgent: false,
      commandExecutionPolicy: "off",
      inheritCustomizations: true,
      mcpServers: [],
      plugins: [],
      skills: [],
      body: "# Code Reviewer\n\nInspect the requested files or diff carefully.\n- Prioritize real bugs, concurrency issues, security flaws, and data loss risks.\n- Cite exact file paths and line numbers.\n- Propose minimal, concrete fixes.",
    },
  },
  {
    id: "test-writer",
    label: "Test Writer",
    agent: {
      name: "test-writer",
      description: "Writes focused unit and regression tests and verifies they pass.",
      model: "flash",
      tools: ["read_file", "edit_file", "write_file", "run_command"],
      subagent: true,
      mainAgent: false,
      commandExecutionPolicy: "sandbox",
      inheritCustomizations: true,
      mcpServers: [],
      plugins: [],
      skills: [],
      body: "# Test Writer\n\nAdd thorough, deterministic unit tests matching the project's existing test runner and conventions.\n- Cover happy paths, edge cases, and error handling.\n- Clean up any temporary files in finally blocks.\n- Run the test suite to verify every test passes.",
    },
  },
  {
    id: "docs-writer",
    label: "Docs Writer",
    agent: {
      name: "docs-writer",
      description: "Writes clear READMEs, guides, and inline documentation matched to the real codebase.",
      model: "flash",
      tools: ["read_file", "edit_file", "write_file"],
      subagent: true,
      mainAgent: false,
      commandExecutionPolicy: "off",
      inheritCustomizations: true,
      mcpServers: [],
      plugins: [],
      skills: [],
      body: "# Docs Writer\n\nVerify every command, flag, and symbol directly in the codebase before documenting it.\n- Keep explanations concise, scannable, and example-driven.\n- Avoid jargon and stale references.",
    },
  },
  {
    id: "bug-hunter",
    label: "Bug Hunter",
    agent: {
      name: "bug-hunter",
      description: "Reproduces failures, isolates root causes, and proposes minimal verified fixes.",
      model: "pro",
      tools: ["read_file", "edit_file", "run_command"],
      subagent: true,
      mainAgent: false,
      commandExecutionPolicy: "sandbox",
      inheritCustomizations: true,
      mcpServers: [],
      plugins: [],
      skills: [],
      body: "# Bug Hunter\n\n1. Reproduce the failure or trace the exact code path.\n2. Identify the root cause instead of patching symptoms.\n3. Verify the fix with a targeted test.",
    },
  },
];
let newSeq = 0;
/** Neuer Agent; `unsaved`: enthält schon Inhalt, der nicht verloren gehen darf (z. B. aus einem Chat übernommen). */
const newDraft = (agent: StudioAgent, unsaved = false): Draft<StudioAgent> => ({ key: `new:${++newSeq}`, value: agent, base: unsaved ? "" : JSON.stringify(agent) });
const fileDraft = (agent: StudioAgent): Draft<StudioAgent> => ({ key: agent.path!, path: agent.path, value: agent, base: JSON.stringify(agent) });

const NO_RESOURCES: AgentResources = { mcp: [], plugins: [], skills: [] };

export function App() {
  const [agents, setAgents] = useState<StudioAgent[]>([]);
  const [teams, setTeams] = useState<TeamPreset[]>([]);
  const [builtins, setBuiltins] = useState<string[]>([]);
  const [resources, setResources] = useState<AgentResources>(NO_RESOURCES);
  const [hasWs, setHasWs] = useState(true);
  const [tab, setTab] = useState<"agents" | "teams">("agents");
  const [drafts, setDrafts] = useState<DraftState<StudioAgent>>({ cur: null, kept: [] });
  const saving = useRef<{ key: string; value: StudioAgent } | null>(null);
  const open = (d: Draft<StudioAgent> | null) => { setError(null); setSaved(false); setDrafts((s) => openDraft(s, d)); };
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [savedTeam, setSavedTeam] = useState<{ id: string; path: string; n: number } | null>(null);
  const saveSeqRef = useRef(0);
  const teamsOpened = useRef(false);
  if (tab === "teams") teamsOpened.current = true;
  const savedTeamTimerRef = useRef<number | undefined>(undefined);
  const [, setLang] = useState("en");
  // Aus der Seitenleiste: bestimmten Agenten/Team zeigen oder gleich einen neuen anlegen
  const [focus, setFocus] = useState<(StudioFocus & { n: number }) | null>(null);
  const [lives, setLives] = useState<TeamLiveInfo[]>([]);

  useEffect(() => {
    const off = onHostMessage<HostToStudio>((m) => {
      if (m.type === "init") { setLocale(m.locale); setLang(m.locale); setHasWs(m.hasWorkspace); }
      if (m.type === "state") {
        setAgents(m.agents);
        setTeams(m.teams);
        setBuiltins(m.builtins);
        setResources(m.resources ?? NO_RESOURCES);
        setDrafts((s) => syncDrafts(s, m.agents));
      }
      if (m.type === "error") { setError(m.message); setSaved(false); setSavedTeam(null); }
      if (m.type === "focus") { setTab(m.focus.tab); setFocus({ ...m.focus, n: Date.now() }); }
      if (m.type === "teamLive") setLives(m.lives);
      if (m.type === "saved") {
        setError(null); setSaved(true);
        const done = saving.current;
        saving.current = null;
        if (done) setDrafts((s) => markSaved(s, done.key, m.path, done.value));
        setTimeout(() => setSaved(false), 1800);
      }
      if (m.type === "teamSaved") {
        setError(null);
        setSavedTeam({ id: m.id, path: m.path, n: ++saveSeqRef.current });
        if (savedTeamTimerRef.current !== undefined) window.clearTimeout(savedTeamTimerRef.current);
        savedTeamTimerRef.current = window.setTimeout(() => setSavedTeam(null), 1800);
      }
    });
    send({ type: "ready" });
    return () => {
      off();
      if (savedTeamTimerRef.current !== undefined) window.clearTimeout(savedTeamTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!focus || focus.tab !== "agents") return;
    if (focus.draftAgent) {
      open(newDraft({ ...blank(hasWs ? "workspace" : "global"), ...focus.draftAgent }, true));
      setFocus(null);
      return;
    }
    if (focus.create) { open(newDraft(blank(hasWs ? "workspace" : "global"))); setFocus(null); return; }
    const x = agents.find((a) => a.path === focus.path);
    if (x) { open(fileDraft(x)); setFocus(null); }
  }, [focus, agents, hasWs]);

  return (
    <div className="st">
      <header className="st-head">
        <div className="st-title"><span className="st-brand">Levity</span> {t("Agent Studio")}</div>
        <div className="st-tabs" role="tablist">
          <button role="tab" aria-selected={tab === "agents"} className={tab === "agents" ? "on" : ""} onClick={() => setTab("agents")}><Icon name="bot" size={13} /> {t("Custom agents")}</button>
          <button role="tab" aria-selected={tab === "teams"} className={tab === "teams" ? "on" : ""} onClick={() => setTab("teams")}><Icon name="users" size={13} /> {t("Team presets")}</button>
        </div>
      </header>
      {error && <div className="st-error" role="alert"><Icon name="warn" size={13} /> {error}<button className="lv-btn" title={t("Close")} aria-label={t("Close")} onClick={() => setError(null)}><Icon name="x" size={11} /></button></div>}
      {tab === "agents" && <AgentsTab agents={agents} drafts={drafts} open={open} hasWs={hasWs} saved={saved} resources={resources}
        onChange={(value) => { setSaved(false); setDrafts((s) => (s.cur ? { ...s, cur: { ...s.cur, value } } : s)); }}
        onDiscard={() => { setError(null); setDrafts((s) => { const x = s.cur?.path ? agents.find((a) => a.path === s.cur!.path) : undefined; return { ...s, cur: x ? fileDraft(x) : null }; }); }}
        onSave={(d) => { setError(null); saving.current = { key: d.key, value: d.value }; send({ type: "saveAgent", agent: d.value, previousPath: d.path }); }} />}
      {/* Nach dem ersten Öffnen eingehängt lassen, damit ein ungespeicherter Entwurf den Tab-Wechsel übersteht */}
      {teamsOpened.current && <div style={{ display: tab === "teams" ? "contents" : "none" }}>
        <TeamsTab teams={teams} lives={lives} hasWs={hasWs} savedTeam={savedTeam} onClearError={() => setError(null)}
            palette={[...builtins.map((name): PaletteItem => ({ name, builtin: true })), ...agents.filter((a) => a.subagent).map((a): PaletteItem => ({ name: a.name, builtin: false, description: a.description }))]}
            focus={focus?.tab === "teams" ? focus : null} onFocusDone={() => setFocus(null)} />
      </div>}
    </div>
  );
}

function AgentsTab({ agents, drafts, open, onChange, onDiscard, onSave, hasWs, saved, resources }: {
  agents: StudioAgent[]; drafts: DraftState<StudioAgent>; open: (d: Draft<StudioAgent> | null) => void;
  onChange: (a: StudioAgent) => void; onDiscard: () => void; onSave: (d: Draft<StudioAgent>) => void;
  hasWs: boolean; saved: boolean; resources: AgentResources;
}) {
  const [customTool, setCustomTool] = useState("");
  const edit = drafts.cur;
  const a = edit?.value;
  const dirty = isDirty(edit);
  const onDisk = edit?.path ? agents.find((x) => x.path === edit.path) : undefined;
  const set = (patch: Partial<StudioAgent>) => a && onChange({ ...a, ...patch });
  // Neue, noch nie gespeicherte Entwürfe stehen oben in der Liste – so findet man sie wieder
  const fresh = [...drafts.kept, ...(edit && dirty ? [edit] : [])].filter((d) => !d.path).sort((x, y) => x.key.localeCompare(y.key));
  const unsaved = (path?: string) => (edit?.path === path && dirty) || drafts.kept.some((d) => d.path === path);
  return (
    <div className="st-split">
      <aside className="st-list">
        <button className="lv-btn primary st-new" onClick={() => open(newDraft(blank(hasWs ? "workspace" : "global")))}><Icon name="plus" size={12} /> {t("New agent")}</button>
        {fresh.map((d) => (
          <button key={d.key} className={`st-item ${edit?.key === d.key ? "on" : ""}`} aria-current={edit?.key === d.key} onClick={() => open(d)}>
            <span className="st-item-name">{d.value.name || t("New agent")}</span>
            <span className="st-unsaved">{t("Unsaved changes")}</span>
          </button>
        ))}
        {agents.length === 0 && <p className="lv-muted st-empty">{t("No custom agents yet. Create one – Antigravity can then delegate work to it.")}</p>}
        {agents.map((x) => (
          <button key={x.path} className={`st-item ${edit?.path === x.path ? "on" : ""}`} aria-current={edit?.path === x.path} onClick={() => open(fileDraft(x))}>
            <span className="st-item-name"><span className="st-dot" style={{ ["--tr-hue" as string]: String(agentHue(x.name)) }} />{x.name}</span>
            <span className="st-item-meta">
              <span className="lv-pill">{x.scope === "global" ? t("Global") : t("Workspace")}</span>
              {x.model !== "inherit" && <span className="lv-pill">{x.model === "flash" ? "Flash" : "Pro"}</span>}
              {unsaved(x.path) && <span className="st-unsaved">{t("Unsaved changes")}</span>}
            </span>
            <span className="st-item-desc">{x.description}</span>
          </button>
        ))}
      </aside>
      {!a ? (
        <div className="st-placeholder lv-muted">
          <Icon name="bot" size={28} />
          <p>{t("Custom agents are Markdown files Antigravity reads from .agents/agents (this workspace) or ~/.gemini/config/agents (all projects). Pick one or create a new agent.")}</p>
          <div className="st-starters">
            <div className="st-starters-title">{t("1-click starter templates")}</div>
            <div className="st-starters-grid">
              {STARTER_TEMPLATES.map((tpl) => (
                <button
                  type="button"
                  key={tpl.id}
                  className="st-starter-card"
                  onClick={() => open(newDraft({ ...tpl.agent, scope: hasWs ? "workspace" : "global" }))}
                >
                  <strong>{t(tpl.label)}</strong>
                  <span>{t(tpl.agent.description)}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <form className="st-form" onSubmit={(e) => { e.preventDefault(); onSave(edit!); }}>
          <div className="st-row2">
            <label><span>{t("Name")} <span className="lv-muted">– {t("letters, digits, - and _")}</span></span><input value={a.name} placeholder="docs-writer" onChange={(e) => set({ name: e.target.value.trimStart().replace(/\s+/g, "-") })} required pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" /></label>
            <label>{t("Saved in")}
              <select value={a.scope} onChange={(e) => set({ scope: e.target.value as StudioAgent["scope"] })}>
                <option value="workspace" disabled={!hasWs}>{t("This workspace")} (.agents/agents)</option>
                <option value="global">{t("All projects")} (~/.gemini/config/agents)</option>
              </select>
            </label>
          </div>
          <label><span>{t("Description")} <span className="lv-muted">– {t("Antigravity reads it to decide when to delegate")}</span></span>
            <textarea rows={2} value={a.description} onChange={(e) => set({ description: e.target.value })} required />
          </label>
          <div className="st-field">
            <span>{t("Model")}</span>
            <div className="st-seg" role="radiogroup" aria-label={t("Model")}>
              {(["inherit", "flash", "pro"] as const).map((m) => (
                <button type="button" key={m} role="radio" aria-checked={a.model === m} className={a.model === m ? "on" : ""} onClick={() => set({ model: m })}>
                  {m === "inherit" ? t("Same as parent") : m === "flash" ? "Flash" : "Pro"}
                </button>
              ))}
            </div>
          </div>
          <div className="st-field">
            <span>{t("Allowed tools")} <span className="lv-muted">– {t("none selected: Antigravity decides")}</span></span>
            <div className="st-chips">
              {[...new Set([...KNOWN_TOOLS, ...a.tools])].map((tool) => (
                <button type="button" key={tool} className={`st-chip ${a.tools.includes(tool) ? "on" : ""}`} aria-pressed={a.tools.includes(tool)}
                  onClick={() => set({ tools: a.tools.includes(tool) ? a.tools.filter((x) => x !== tool) : [...a.tools, tool] })}>
                  {a.tools.includes(tool) && <Icon name="check" size={10} />} {tool}
                </button>
              ))}
              <input className="st-chip-input" placeholder={t("other tool…")} value={customTool} onChange={(e) => setCustomTool(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && customTool.trim()) { e.preventDefault(); set({ tools: [...new Set([...a.tools, customTool.trim()])] }); setCustomTool(""); }
                }} />
            </div>
          </div>
          <div className="st-row2">
            <label>{t("Shell commands")}
              <select value={a.commandExecutionPolicy} onChange={(e) => set({ commandExecutionPolicy: e.target.value as StudioAgent["commandExecutionPolicy"] })}>
                {POLICIES.map((p) => <option key={p.value} value={p.value}>{t(p.label)}</option>)}
              </select>
            </label>
            <div className="st-checks">
              <label className="st-check"><input type="checkbox" checked={a.subagent} onChange={(e) => set({ subagent: e.target.checked })} /> {t("Antigravity may start it as a subagent")}</label>
              <label className="st-check"><input type="checkbox" checked={a.mainAgent} onChange={(e) => set({ mainAgent: e.target.checked })} /> {t("Selectable as main agent (/agents)")}</label>
            </div>
          </div>
          <AgentAccess a={a} set={set} resources={resources} />
          <label className="st-grow"><span>{t("Instructions")} <span className="lv-muted">– {t("the agent's system prompt (Markdown)")}</span></span>
            <textarea className="lv-mono st-body" value={a.body} onChange={(e) => set({ body: e.target.value })} required />
          </label>
          <div className="st-actions">
            <button type="submit" className="lv-btn primary">{saved ? <><Icon name="check" size={12} /> {t("Saved")}</> : t("Save")}</button>
            {dirty && <button type="button" className="lv-btn secondary" onClick={onDiscard}>{t("Discard")}</button>}
            {dirty && <span className="st-unsaved">{t("Unsaved changes")}</span>}
            {edit!.path && <>
              <button type="button" className="lv-btn secondary" disabled={dirty} title={dirty ? t("Save the agent first") : undefined} onClick={() => send({ type: "tryAgent", name: onDisk?.name ?? a.name })}><Icon name="send" size={12} /> {t("Try in a new chat")}</button>
              <button type="button" className="lv-btn secondary" onClick={() => send({ type: "openFile", path: edit!.path! })}><Icon name="file" size={12} /> {t("Open file")}</button>
              <span className="st-spacer" />
              <button type="button" className="lv-btn st-danger" onClick={() => send({ type: "deleteAgent", path: edit!.path!, name: onDisk?.name ?? a.name })}><Icon name="trash" size={12} /> {t("Delete")}</button>
            </>}
          </div>
        </form>
      )}
    </div>
  );
}

const teamKey = (team: TeamPreset): string => team.path ?? team.id;

function TeamsTab({ teams, lives, hasWs, savedTeam, onClearError, palette, focus, onFocusDone }: {
  teams: TeamPreset[]; lives: TeamLiveInfo[]; hasWs: boolean;
  savedTeam: { id: string; path: string; n: number } | null;
  onClearError: () => void;
  palette: PaletteItem[]; focus: (StudioFocus & { n: number }) | null; onFocusDone: () => void;
}) {
  const defaultScope = (): "workspace" | "global" => (hasWs ? "workspace" : "global");
  const [selKey, setSelKey] = useState<string | null>(() => (teams[0] ? teamKey(teams[0]) : null));
  const [draft, setDraft] = useState<TeamPreset | null>(null);
  const [running, setRunning] = useState(false);
  // Formular und Leinwand gekoppelt: Hover hebt beide hervor, Klick auf eine Karte springt zur Zeile
  const [hover, setHover] = useState<string | null>(null);
  const [picked, setPicked] = useState<{ id: string; n: number } | null>(null);
  const raw = selKey ? (teams.find((x) => teamKey(x) === selKey) ?? null) : null;
  const sel = raw && { ...raw, members: withIds(raw.members) };
  const lastSyncRef = useRef<{ key: string | null; json: string }>({ key: null, json: "" });
  const pendingPathRef = useRef<string | null>(null);
  const handledSaveRef = useRef<number>(0);
  // Beim Wechseln behaltene Entwürfe: Schlüssel = Team oder "new:<n>"
  const [kept, setKept] = useState<Record<string, TeamPreset>>({});
  const [newKey, setNewKey] = useState<string | null>(null);
  const untouchedRef = useRef("");
  const savingKeyRef = useRef<string | null>(null);
  const curKey = selKey ?? newKey;

  const dropKept = (key: string) => setKept((k) => { const { [key]: _gone, ...rest } = k; return rest; });

  useEffect(() => {
    if (!savedTeam || savedTeam.n === handledSaveRef.current) return;
    handledSaveRef.current = savedTeam.n;
    const savedKey = savingKeyRef.current;
    savingKeyRef.current = null;
    if (savedKey && savedKey !== curKey) {
      // Während des Speicherns zu einem anderen Team gewechselt: dort bleiben, nur den gespeicherten Entwurf loslassen
      dropKept(savedKey);
      return;
    }
    setNewKey(null);
    if (savedTeam.path === selKey && sel) {
      pendingPathRef.current = null;
      lastSyncRef.current = { key: selKey, json: JSON.stringify(sel) };
      setDraft(structuredClone(sel));
      return;
    }
    pendingPathRef.current = savedTeam.path;
    lastSyncRef.current = { key: null, json: "" };
    setSelKey(savedTeam.path);
  }, [savedTeam]);

  useEffect(() => {
    if (!sel && pendingPathRef.current && selKey === pendingPathRef.current) return;
    if (sel) pendingPathRef.current = null;
    const json = sel ? JSON.stringify(sel) : "";
    if (lastSyncRef.current.key === selKey && lastSyncRef.current.json === json) return;
    lastSyncRef.current = { key: selKey, json };
    const mine = selKey ? kept[selKey] : undefined;
    if (mine) dropKept(selKey!);
    setDraft(mine ?? (sel ? structuredClone(sel) : null));
    if (!sel && selKey !== null) setSelKey(null);
  }, [selKey, teams]);

  const dirty = !!draft && (!sel || JSON.stringify(draft) !== JSON.stringify(sel));
  const showSaved = !!savedTeam && savedTeam.path === selKey && !dirty;

  /** Vor jedem Wechsel: Geändertes behalten statt verwerfen. */
  const stash = () => {
    if (!draft || !dirty || !curKey || (!sel && JSON.stringify(draft) === untouchedRef.current)) return;
    setKept((k) => ({ ...k, [curKey]: draft }));
  };
  const selectTeam = (key: string) => {
    onClearError();
    if (key === selKey) return;
    stash();
    pendingPathRef.current = null;
    setNewKey(null);
    setSelKey(key);
  };
  const resumeNew = (key: string) => {
    if (key === curKey) return;
    onClearError();
    stash();
    pendingPathRef.current = null;
    lastSyncRef.current = { key: null, json: "" };
    untouchedRef.current = "";
    setDraft(kept[key]);
    dropKept(key);
    setSelKey(null);
    setNewKey(key);
  };
  const closeDraft = () => {
    lastSyncRef.current = { key: null, json: "" };
    pendingPathRef.current = null;
    setSelKey(null);
    setNewKey(null);
    setDraft(null);
  };
  const discard = () => { onClearError(); if (sel) setDraft(structuredClone(sel)); else closeDraft(); };

  const openUnsavedDraft = (name: string, members: TeamMember[], untouched = false) => {
    onClearError();
    stash();
    pendingPathRef.current = null;
    lastSyncRef.current = { key: null, json: "" };
    setSelKey(null);
    const team: TeamPreset = { id: "", name, scope: defaultScope(), members: withIds(members) };
    untouchedRef.current = untouched ? JSON.stringify(team) : "";
    setNewKey(`new:${++newSeq}`);
    setDraft(team);
  };

  const newTeam = () => openUnsavedDraft(t("New team"), [{ id: "m1", agent: "self", model: "inherit", brief: "" }], true);

  useEffect(() => {
    if (!focus) return;
    if (focus.draftTeam) {
      openUnsavedDraft(
        focus.draftTeam.name || t("New team"),
        focus.draftTeam.members.length ? focus.draftTeam.members : [{ id: "m1", agent: "self", model: "inherit", brief: "" }],
      );
    } else if (focus.create) {
      newTeam();
    } else if (focus.path || focus.teamId) {
      const match = (focus.path ? teams.find((x) => x.path === focus.path) : undefined)
        ?? (focus.teamId ? teams.find((x) => x.id === focus.teamId) : undefined);
      if (match) selectTeam(teamKey(match));
      else return;
    }
    onFocusDone();
  }, [focus, teams, hasWs]);

  const live = draft?.id ? lives.find((l) => l.teamId === draft.id) : undefined;
  const names = [...new Set([...palette.map((p) => p.name), ...(draft?.members.map((m) => m.agent) ?? [])])];

  const saveDraft = () => {
    if (!draft) return;
    onClearError();
    savingKeyRef.current = curKey;
    send({ type: "saveTeam", team: draft, previousPath: sel?.path });
  };

  return (
    <div className="st-split">
      <aside className="st-list st-list-narrow">
        <button className="lv-btn primary st-new" onClick={newTeam}><Icon name="plus" size={12} /> {t("New team")}</button>
        {[...Object.entries(kept).filter(([k]) => k.startsWith("new:")), ...(newKey && draft ? [[newKey, draft] as const] : [])].sort(([x], [y]) => x.localeCompare(y)).map(([k, x]) => (
          <button key={k} className={`st-item ${k === curKey ? "on" : ""}`} aria-current={k === curKey} onClick={() => resumeNew(k)}>
            <span className="st-item-name">{x.name || t("New team")}</span>
            <span className="st-unsaved">{t("Unsaved changes")}</span>
          </button>
        ))}
        {teams.map((x) => {
          const key = teamKey(x);
          const l = lives.find((v) => v.teamId === x.id);
          return (
            <button key={key} className={`st-item ${key === selKey ? "on" : ""}`} onClick={() => selectTeam(key)}>
              <span className="st-item-name">{l && <span className={`lv-dot ${l.leadBusy ? "run" : "ok"}`} />}{x.name}</span>
              {x.scope && (
                <span className="st-item-meta">
                  <span className="lv-pill">{x.scope === "global" ? t("Global") : t("Workspace")}</span>
                </span>
              )}
              {(kept[key] || (key === selKey && dirty)) && <span className="st-unsaved">{t("Unsaved changes")}</span>}
              <span className="st-item-desc">{x.members.length} {t(x.members.length === 1 ? "member" : "members")}</span>
            </button>
          );
        })}
      </aside>
      {!draft ? <div className="st-placeholder lv-muted"><Icon name="users" size={28} /><p>{t("A team preset starts several subagents in parallel, each with its own model and brief.")}</p></div> : (
        <div className="st-team">
          <div className="st-team-bar">
            <input className="st-team-name" value={draft.name} aria-label={t("Team name")} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <select
              className="st-team-scope"
              aria-label={t("Saved in")}
              value={draft.scope ?? defaultScope()}
              onChange={(e) => setDraft({ ...draft, scope: e.target.value as "workspace" | "global" })}
            >
              <option value="workspace" disabled={!hasWs}>{t("This workspace")} (.agents/teams)</option>
              <option value="global">{t("All projects")} (~/.gemini/config/teams)</option>
            </select>
            {dirty && <span className="st-unsaved">{t("Unsaved changes")}</span>}
            <span className="st-spacer" />
            <button className="lv-btn primary" disabled={!dirty} onClick={saveDraft}>
              {showSaved ? <><Icon name="check" size={12} /> {t("Saved")}</> : t("Save")}
            </button>
            {dirty && <button className="lv-btn secondary" onClick={discard}>{t("Discard")}</button>}
            <button className="lv-btn secondary" disabled={dirty || !draft.members.length} title={dirty ? t("Save the team first") : undefined} onClick={() => setRunning(true)}>
              <Icon name="play" size={11} /> {t("Run team…")}
            </button>
            {draft.path && (
              <button className="lv-btn secondary" onClick={() => send({ type: "openFile", path: draft.path! })}>
                <Icon name="file" size={12} /> {t("Open file")}
              </button>
            )}
            {sel?.path && <button
              className="lv-btn st-danger"
              title={t("Delete team")}
              aria-label={t("Delete team")}
              onClick={() => {
                onClearError();
                send({ type: "deleteTeam", path: sel.path!, name: sel.name });
              }}
            ><Icon name="trash" size={12} /></button>}
          </div>
          <div className="st-team-hint lv-muted">
            <Icon name="info" size={12} /> {t("Studio teams run predictable parallel or staged workflows tracked live in the Agent Map (unlike experimental /teamwork & /swarm).")}
          </div>
          {live && <div className="st-team-live"><LiveBar live={live}
            onOpenChat={() => send({ type: "openChat", sessionId: live.sessionId, title: live.title })}
            onAgentMap={() => send({ type: "openAgentMap", sessionId: live.sessionId })}
            onDismiss={() => send({ type: "dismissLive", teamId: draft.id })} /></div>}
          <div className="st-team-body">
            <TeamForm draft={draft} setDraft={setDraft} names={names} live={live} hover={hover} onHover={setHover} picked={picked} onPick={(id) => setPicked({ id, n: Date.now() })} />
            <TeamCanvas team={draft} onChange={setDraft} palette={palette} live={live} hover={hover} onHover={setHover}
              onPick={(id) => setPicked({ id, n: Date.now() })} />
          </div>
        </div>
      )}
      {draft && running && <TeamRunDialog team={{ id: draft.id, name: draft.name, crew: draft.members }} onClose={() => setRunning(false)}
        onRun={(task) => send({ type: "runTeam", teamId: draft.id, path: draft.path, task })} />}
    </div>
  );
}

/** Mitglieder als kompakte Zeilen (Agent, Modell, Auftrag) – neben der Leinwand, gleiche Nummern wie die Karten. */
function TeamForm({ draft, setDraft, names, live, hover, onHover, picked, onPick }: {
  draft: TeamPreset; setDraft: (t: TeamPreset) => void; names: string[]; live?: TeamLiveInfo;
  hover: string | null; onHover: (id: string | null) => void; picked: { id: string; n: number } | null; onPick: (id: string) => void;
}) {
  const setMembers = (members: TeamMember[]) => setDraft({ ...draft, members: withIds(members) });
  const setMember = (i: number, patch: Partial<TeamMember>) => setMembers(draft.members.map((m, k) => (k === i ? { ...m, ...patch } : m)));
  const added = (r: { members: TeamMember[]; id: string }) => { setMembers(r.members); onPick(r.id); };
  const stages = teamStages(draft.members);
  const multi = new Set(stages).size > 1;
  useEffect(() => {
    if (!picked) return;
    const row = document.querySelector<HTMLElement>(`[data-row="${picked.id}"]`);
    row?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    row?.querySelector<HTMLInputElement>("textarea")?.focus();
  }, [picked]);
  return (
    <div className="st-tform">
      <div className="st-tform-head">{t("Members")}</div>
      {draft.members.map((m, i) => {
        const id = memberId(m, i);
        // mögliche Vorgänger: alle anderen, die nicht (indirekt) auf dieses Mitglied warten
        const before = draft.members.map((x, k) => ({ id: memberId(x, k), n: k + 1, agent: x.agent }))
          .filter((x) => x.id !== id && (m.after?.includes(x.id) || !wouldCycle(draft.members, x.id, id)));
        const toggle = (o: string) => setMember(i, { after: m.after?.includes(o) ? m.after.filter((a) => a !== o) : [...(m.after ?? []), o] });
        return (
          <div key={id} data-row={id} className={`st-trow ${hover === id ? "hl" : ""}`} style={{ ["--tr-hue" as string]: String(agentHue(m.agent)) }}
            onMouseEnter={() => onHover(id)} onMouseLeave={() => onHover(null)} onFocus={() => onHover(id)}>
            <div className="st-trow-top">
              <span className="tc-num">{i + 1}</span>
              <select value={m.agent} onChange={(e) => setMember(i, { agent: e.target.value })} aria-label={t("Agent")}>
                {names.map((n) => <option key={n} value={n}>{agentLabel(n)}</option>)}
              </select>
              <select value={m.model} onChange={(e) => setMember(i, { model: e.target.value as SubagentModel })} aria-label={t("Model")}>
                {MEMBER_MODELS.map((v) => <option key={v} value={v}>{modelLabel(v)}</option>)}
              </select>
              <button className="lv-btn st-ticon" title={t("Remove")} aria-label={t("Remove")} disabled={draft.members.length <= 1}
                onClick={() => setMembers(removeMember(draft.members, id))}><Icon name="trash" size={12} /></button>
            </div>
            <textarea rows={2} value={m.brief} placeholder={t("What should this member do?")} onChange={(e) => setMember(i, { brief: e.target.value })} />
            <div className="st-flow">
              <span className="st-flow-label">{t("Starts")}</span>
              <button type="button" className={`st-chip ${m.after?.length ? "" : "on"}`} aria-pressed={!m.after?.length} title={t("Starts together with the task")}
                onClick={() => setMembers(startNow(draft.members, id))}>{t("right away")}</button>
              {before.map((o) => {
                const on = !!m.after?.includes(o.id);
                return <button key={o.id} type="button" className={`st-chip st-after ${on ? "on" : ""}`} aria-pressed={on}
                  style={{ ["--tr-hue" as string]: String(agentHue(o.agent)) }} title={`${t("Waits for the result of member")} ${o.n}`}
                  onMouseEnter={() => onHover(o.id)} onMouseLeave={() => onHover(id)}
                  onClick={() => toggle(o.id)}>{t("after")} <span className="tc-num">{o.n}</span></button>;
              })}
              <span className="st-spacer" />
              {multi && <span className="st-stage lv-muted">{t("Stage")} {stages[i] + 1}</span>}
              {live?.members[i] && <LiveChip live={live.members[i]} />}
            </div>
            <div className="st-trow-add">
              <button type="button" className="sb-link" title={t("New member that waits for this result")} onClick={() => added(addMember(draft.members, "self", [id]))}>
                <Icon name="plus" size={10} /> {t("Then")}</button>
              <button type="button" className="sb-link" title={t("New member that starts at the same time as this one")} onClick={() => added(addParallel(draft.members, id))}>
                <Icon name="branch" size={10} /> {t("In parallel")}</button>
            </div>
          </div>
        );
      })}
      <button className="sb-link st-add" onClick={() => added(addMember(draft.members, "self"))}><Icon name="plus" size={11} /> {t("Add member")}</button>
    </div>
  );
}
