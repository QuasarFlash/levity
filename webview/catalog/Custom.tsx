// Katalog-Reiter „Eigene hinzufügen“: MCP-Server per URL oder Befehl, Plugins aus Ordner/GitHub/Marktplatz,
// Skills aus Ordner oder GitHub. Ausgeführt wird im Host (agy mcp add, agy plugin install, Kopieren der Skills).
import { useEffect, useState } from "react";
import type { CatalogToHost, CustomKind } from "../../src/shared/protocol";
import { post } from "../shared/vscode";
import { t } from "../shared/i18n";
import { Icon } from "../shared/Icon";

const send = (m: CatalogToHost) => post(m);
export interface CustomResult { kind: CustomKind; ok: boolean; message: string }

export function CustomTab({ busy, result, picked, hasWorkspace }: {
  busy?: string; result?: CustomResult; picked?: { purpose: "plugin" | "skill"; path: string }; hasWorkspace: boolean;
}) {
  return (
    <div className="cu">
      <p className="cat-sub">{t("Add MCP servers, plugins and skills that are not in the catalog – from a URL, a GitHub address or a folder. Only add sources you trust: they can run code and read your files.")}</p>
      <div className="cu-grid">
        <McpForm busy={busy} result={result?.kind === "mcp" ? result : undefined} />
        <PluginForm busy={busy} result={result?.kind === "plugin" ? result : undefined} picked={picked?.purpose === "plugin" ? picked.path : undefined} />
        <SkillForm busy={busy} result={result?.kind === "skill" ? result : undefined} picked={picked?.purpose === "skill" ? picked.path : undefined} hasWorkspace={hasWorkspace} />
      </div>
    </div>
  );
}

function Card({ icon, title, sub, children }: { icon: string; title: string; sub: string; children: React.ReactNode }) {
  return (
    <section
      className="cu-card"
      onKeyDown={(e) => {
        // Eingabetaste in einem Feld löst den Hauptknopf der Karte aus (gesperrt = keine Wirkung)
        if (e.key !== "Enter" || e.nativeEvent.isComposing || !(e.target instanceof HTMLInputElement)) return;
        e.preventDefault();
        e.currentTarget.querySelector<HTMLButtonElement>(".cu-foot .lv-btn.primary")?.click();
      }}
    >
      <header className="cu-head">
        <span className="cu-badge"><Icon name={icon} size={14} /></span>
        <div><h2>{title}</h2><p>{sub}</p></div>
      </header>
      {children}
    </section>
  );
}

function Result({ r }: { r?: CustomResult }) {
  if (!r) return null;
  return <div className={`cu-result ${r.ok ? "ok" : "err"}`} role="status"><Icon name={r.ok ? "check" : "warn"} size={12} /> <span>{r.message}</span></div>;
}

/** Wechselnde Liste von „Schlüssel: Wert“-Zeilen (Kopfzeilen bzw. Umgebungsvariablen). */
function Pairs({ label, rows, setRows, placeholder }: { label: string; rows: string[]; setRows: (r: string[]) => void; placeholder: string }) {
  return (
    <div className="cu-field">
      <span>{label} <span className="lv-muted">– {t("optional")}</span></span>
      {rows.map((r, i) => (
        <div key={i} className="cu-pair">
          <input value={r} placeholder={placeholder} spellCheck={false} onChange={(e) => setRows(rows.map((x, k) => (k === i ? e.target.value : x)))} />
          <button type="button" className="lv-btn cu-x" title={t("Remove")} aria-label={t("Remove")} onClick={() => setRows(rows.filter((_, k) => k !== i))}><Icon name="x" size={11} /></button>
        </div>
      ))}
      <button type="button" className="cat-link cu-addrow" onClick={() => setRows([...rows, ""])}><Icon name="plus" size={10} /> {t("Add line")}</button>
    </div>
  );
}

function McpForm({ busy, result }: { busy?: string; result?: CustomResult }) {
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [headers, setHeaders] = useState<string[]>([]);
  const [env, setEnv] = useState<string[]>([]);
  const http = /^https?:\/\//i.test(target.trim());
  // Name aus der Adresse vorschlagen (mcp.vuetifyjs.com → vuetifyjs)
  const suggest = (v: string) => {
    if (name) return;
    const host = /^https?:\/\/([^/:]+)/i.exec(v.trim())?.[1];
    const parts = host?.split(".").filter((p) => !/^(mcp|api|www|com|io|dev|org|net|app|ai)$/i.test(p));
    if (parts?.length) setName(parts[0].toLowerCase().replace(/[^\w.-]/g, ""));
  };
  const valid = /^[\w.-]+$/.test(name.trim()) && !!target.trim();
  const running = busy === name.trim() && !!name.trim();
  useEffect(() => { if (result?.ok) { setName(""); setTarget(""); setHeaders([]); setEnv([]); } }, [result]);
  return (
    <Card icon="plug" title={t("MCP server")} sub={t("A remote server (URL) or a local command.")}>
      <label className="cu-field"><span>{t("URL or command")}</span>
        <input value={target} placeholder="https://mcp.vuetifyjs.com/mcp" spellCheck={false}
          onChange={(e) => setTarget(e.target.value)} onBlur={(e) => suggest(e.target.value)} />
        <small className="lv-muted">{t("e.g.")} <code>npx -y @modelcontextprotocol/server-filesystem C:/work</code></small>
      </label>
      <label className="cu-field"><span>{t("Name")}</span>
        <input value={name} placeholder="vuetify" spellCheck={false} onChange={(e) => setName(e.target.value)} />
        {!!name.trim() && !/^[\w.-]+$/.test(name.trim()) && <small className="cu-hint" role="status">{t("Allowed: letters, digits, dots, - and _")}</small>}
      </label>
      {target.trim() && (http
        ? <Pairs label={t("Headers")} rows={headers} setRows={setHeaders} placeholder="Authorization: Bearer …" />
        : <Pairs label={t("Environment variables")} rows={env} setRows={setEnv} placeholder="API_KEY=…" />)}
      <Result r={result} />
      <footer className="cu-foot">
        <span className="lv-muted cu-where">~/.gemini/config/mcp_config.json</span>
        <button className="lv-btn primary" disabled={!valid || !!busy}
          onClick={() => send({ type: "addCustomMcp", name: name.trim(), target: target.trim(), headers, env })}>
          {running ? <><Icon name="refresh" size={12} spin /> {t("Adding…")}</> : <><Icon name="plus" size={11} /> {t("Add")}</>}
        </button>
      </footer>
    </Card>
  );
}

function PluginForm({ busy, result, picked }: { busy?: string; result?: CustomResult; picked?: string }) {
  const [source, setSource] = useState("");
  useEffect(() => { if (picked) setSource(picked); }, [picked]);
  useEffect(() => { if (result?.ok) setSource(""); }, [result]);
  const running = !!source.trim() && busy === source.trim();
  return (
    <Card icon="bolt" title={t("Plugin")} sub={t("Bundles skills, MCP servers, agents and rules.")}>
      <div className="cu-field"><span>{t("Source")}</span>
        <div className="cu-pair">
          <input aria-label={t("Source")} value={source} placeholder="https://github.com/owner/repo/tree/main/plugins/name" spellCheck={false} onChange={(e) => setSource(e.target.value)} />
          <button type="button" className="lv-btn secondary" onClick={() => send({ type: "pickFolder", purpose: "plugin" })}><Icon name="folder" size={12} /> {t("Folder…")}</button>
        </div>
        <small className="lv-muted">{t("GitHub address, local folder or name@marketplace.")}</small>
      </div>
      <Result r={result} />
      <footer className="cu-foot">
        <span className="lv-muted cu-where">agy plugin install</span>
        <button className="lv-btn primary" disabled={!source.trim() || !!busy} onClick={() => send({ type: "installCustomPlugin", source: source.trim() })}>
          {running ? <><Icon name="refresh" size={12} spin /> {t("Installing…")}</> : <><Icon name="download" size={11} /> {t("Install")}</>}
        </button>
      </footer>
    </Card>
  );
}

function SkillForm({ busy, result, picked, hasWorkspace }: { busy?: string; result?: CustomResult; picked?: string; hasWorkspace: boolean }) {
  const [source, setSource] = useState("");
  const [scope, setScope] = useState<"global" | "workspace">("global");
  useEffect(() => { if (picked) setSource(picked); }, [picked]);
  useEffect(() => { if (result?.ok) setSource(""); }, [result]);
  return (
    <Card icon="book" title={t("Skill")} sub={t("A folder with a SKILL.md – instructions Antigravity loads when they fit the task.")}>
      <div className="cu-field"><span>{t("Source")}</span>
        <div className="cu-pair">
          <input aria-label={t("Source")} value={source} placeholder="https://github.com/owner/repo/tree/main/skills/name" spellCheck={false} onChange={(e) => setSource(e.target.value)} />
          <button type="button" className="lv-btn secondary" onClick={() => send({ type: "pickFolder", purpose: "skill" })}><Icon name="folder" size={12} /> {t("Folder…")}</button>
        </div>
        <small className="lv-muted">{t("A folder with several skills adds all of them. GitHub needs git on this computer.")}</small>
      </div>
      <div className="cu-field"><span>{t("Available in")}</span>
        <div className="cu-seg" role="radiogroup" aria-label={t("Available in")}>
          <button type="button" role="radio" aria-checked={scope === "global"} className={scope === "global" ? "on" : ""} onClick={() => setScope("global")}>{t("All projects")}</button>
          <button type="button" role="radio" aria-checked={scope === "workspace"} className={scope === "workspace" ? "on" : ""} disabled={!hasWorkspace} onClick={() => setScope("workspace")}>{t("This project")}</button>
        </div>
      </div>
      <Result r={result} />
      <footer className="cu-foot">
        <span className="lv-muted cu-where">{scope === "global" ? "~/.gemini/config/skills" : ".agents/skills"}</span>
        <button className="lv-btn primary" disabled={!source.trim() || !!busy} onClick={() => send({ type: "addSkill", source: source.trim(), scope })}>
          {busy === "skill" ? <><Icon name="refresh" size={12} spin /> {t("Adding…")}</> : <><Icon name="plus" size={11} /> {t("Add")}</>}
        </button>
      </footer>
    </Card>
  );
}
