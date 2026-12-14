// Agenten-Formular: eigene MCP-Server, Plugins und Skills eines Agenten (Felder mcpServers, plugins, skills
// und inheritCustomizations der Agentendatei). Eingeklappt, solange nichts gewählt ist.
import type { AgentMcpRef, AgentResource, AgentResources, StudioAgent } from "../../src/shared/protocol";
import { baseName, pathKey } from "../../src/shared/paths";
import { Icon } from "../shared/Icon";
import { t } from "../shared/i18n";

const same = (a: string, b: string) => pathKey(a) === pathKey(b);
const base = (p: string) => baseName(p);

export function AgentAccess({ a, set, resources }: { a: StudioAgent; set: (p: Partial<StudioAgent>) => void; resources: AgentResources }) {
  const chosen = a.mcpServers.length + a.plugins.length + a.skills.length;
  // Gewählte Einträge, die (nicht mehr) eingerichtet sind, trotzdem zeigen
  const mcp: AgentMcpRef[] = [...resources.mcp, ...a.mcpServers.filter((m) => !resources.mcp.some((r) => r.name === m.name))];
  const extra = (list: string[], known: AgentResource[]): AgentResource[] =>
    list.filter((p) => !known.some((r) => same(r.path, p))).map((p) => ({ path: p, name: base(p), origin: "global" }));
  const plugins = [...resources.plugins, ...extra(a.plugins, resources.plugins)];
  const skills = [...resources.skills, ...extra(a.skills, resources.skills)];
  const has = (list: string[], p: string) => list.some((x) => same(x, p));
  const toggle = (list: string[], p: string) => (has(list, p) ? list.filter((x) => !same(x, p)) : [...list, p]);
  const secret = a.mcpServers.filter((m) => m.secrets || resources.mcp.find((r) => r.name === m.name)?.secrets);
  const outside = a.scope === "workspace" && [...plugins, ...skills].some((r) => r.origin !== "workspace" && has([...a.plugins, ...a.skills], r.path));

  return (
    <details className="st-access" open={chosen > 0 || !a.inheritCustomizations}>
      <summary>
        <Icon name="plug" size={12} /> {t("MCP servers, plugins & skills")}
        <span className="lv-muted st-access-sum">
          {a.inheritCustomizations ? t("uses all of yours") : t("only the selected ones")}{chosen > 0 && ` · ${chosen} ${t("selected")}`}
        </span>
      </summary>
      <div className="st-seg" role="radiogroup" aria-label={t("Access")}>
        <button type="button" role="radio" aria-checked={a.inheritCustomizations} className={a.inheritCustomizations ? "on" : ""} onClick={() => set({ inheritCustomizations: true })}>
          {t("Yours plus the selection")}</button>
        <button type="button" role="radio" aria-checked={!a.inheritCustomizations} className={!a.inheritCustomizations ? "on" : ""} onClick={() => set({ inheritCustomizations: false })}>
          {t("Only the selection")}</button>
      </div>
      <p className="lv-muted st-access-hint">{a.inheritCustomizations
        ? t("The agent uses every MCP server, plugin, skill and rule you have set up – plus what you select here.")
        : t("The agent gets nothing of yours – only what you select here. Good for lean, focused specialists.")}</p>

      <Group label={t("MCP servers")} empty={t("No MCP servers set up yet.")}>
        {mcp.map((m) => {
          const on = a.mcpServers.some((x) => x.name === m.name);
          return <Chip key={m.name} on={on} title={m.target} onClick={() => set({ mcpServers: on ? a.mcpServers.filter((x) => x.name !== m.name) : [...a.mcpServers, m] })}>{m.name}</Chip>;
        })}
      </Group>
      <Group label={t("Plugins")} empty={t("No plugins installed.")}>
        {plugins.map((p) => <Chip key={p.path} on={has(a.plugins, p.path)} title={`${p.description ?? ""}\n${p.path}`.trim()} onClick={() => set({ plugins: toggle(a.plugins, p.path) })}>{p.name}</Chip>)}
      </Group>
      <Group label={t("Skills")} empty={t("No skills found.")}>
        {skills.map((s) => (
          <Chip key={s.path} on={has(a.skills, s.path)} title={`${s.description ?? ""}\n${s.path}`.trim()} onClick={() => set({ skills: toggle(a.skills, s.path) })}>
            {s.name}{s.plugin && s.plugin !== s.name && <span className="lv-muted"> · {s.plugin}</span>}
          </Chip>
        ))}
      </Group>

      {secret.length > 0 && (
        <p className="st-access-warn"><Icon name="warn" size={12} /> {secret.map((m) => m.name).join(", ")}: {t("contains credentials (env or headers); they are copied into the agent file.")}
          {a.scope === "workspace" && ` ${t("The file is in the project – do not commit it.")}`}</p>
      )}
      {outside && <p className="lv-muted st-access-hint"><Icon name="info" size={11} /> {t("Plugins and skills outside this workspace are written with their full path – that only works on this computer.")}</p>}
    </details>
  );
}

function Group({ label, empty, children }: { label: string; empty: string; children: React.ReactNode[] }) {
  return (
    <div className="st-access-group">
      <span className="st-access-label">{label}</span>
      <div className="st-chips">{children.length ? children : <span className="lv-muted st-access-empty">{empty}</span>}</div>
    </div>
  );
}

function Chip({ on, title, onClick, children }: { on: boolean; title?: string; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" className={`st-chip st-chip-plain ${on ? "on" : ""}`} aria-pressed={on} title={title} onClick={onClick}>{on && <Icon name="check" size={10} />} {children}</button>;
}
