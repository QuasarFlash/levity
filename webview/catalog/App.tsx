// Katalog: empfohlene und verfügbare Plugins (aus agy's Katalogen) und MCP-Server.
import { useEffect, useMemo, useState } from "react";
import type { CatalogMcp, CatalogPlugin, CatalogTab, CatalogToHost, HostToCatalog } from "../../src/shared/protocol";
import { onHostMessage, post } from "../shared/vscode";
import { setLocale, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import { CustomTab, type CustomResult } from "./Custom";

const send = (m: CatalogToHost) => post(m);
const ALL = "__all";
/** Kategorien kommen gemischt („research“, „Developer Tools“) – einheitlich mit großem Anfangsbuchstaben. */
const catName = (c: string) => c.charAt(0).toUpperCase() + c.slice(1);

export function App() {
  const [tab, setTab] = useState<CatalogTab>("plugins");
  const [plugins, setPlugins] = useState<CatalogPlugin[]>([]);
  const [mcp, setMcp] = useState<CatalogMcp[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [installed, setInstalled] = useState<{ plugins: string[]; mcp: string[]; busy?: string }>({ plugins: [], mcp: [] });
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState(ALL);
  const [workspace, setWorkspace] = useState<string | undefined>();
  const [result, setResult] = useState<CustomResult | undefined>();
  const [picked, setPicked] = useState<{ purpose: "plugin" | "skill"; path: string } | undefined>();

  useEffect(() => {
    const off = onHostMessage<HostToCatalog>((m) => {
      if (m.type === "init") { setLocale(m.locale); if (m.tab) setTab(m.tab); }
      if (m.type === "catalog") {
        setPlugins(m.plugins.map((p) => ({ ...p, categories: [...new Set(p.categories.map(catName))] })));
        setMcp(m.mcp); setErrors(m.errors); setLoading(m.loading); setWorkspace(m.workspace);
      }
      if (m.type === "installed") setInstalled(m);
      if (m.type === "customResult") setResult({ kind: m.kind, ok: m.ok, message: m.message });
      if (m.type === "picked") setPicked({ purpose: m.purpose, path: m.path });
    });
    send({ type: "ready" });
    return off;
  }, []);

  const categories = useMemo(() => {
    const count = new Map<string, number>();
    for (const p of plugins) for (const c of p.categories) count.set(c, (count.get(c) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  }, [plugins]);

  const q = query.trim().toLowerCase();
  const matches = (p: CatalogPlugin) =>
    (cat === ALL || (cat === "official" ? p.official : p.categories.includes(cat))) &&
    (!q || [p.name, p.displayName, p.description, p.author ?? "", ...p.keywords, ...p.categories].join(" ").toLowerCase().includes(q));
  const shown = plugins.filter(matches);
  const recommended = shown.filter((p) => p.recommended);
  const rest = shown.filter((p) => !p.recommended).sort((a, b) => Number(b.official) - Number(a.official) || a.displayName.localeCompare(b.displayName));
  const mcpShown = mcp.filter((m) => !q || `${m.name} ${m.title} ${m.description}`.toLowerCase().includes(q));

  return (
    <div className="cat">
      <div className="cat-head">
        <h1>{t("Plugins & MCP servers")}</h1>
        <button className="lv-btn secondary" onClick={() => send({ type: "openSidebar" })}><Icon name="list" size={12} /> {t("Manage installed")}</button>
        <button className="lv-btn secondary" title={t("Reload catalog")} aria-label={t("Reload catalog")} onClick={() => send({ type: "reload" })}><Icon name="refresh" size={12} spin={loading} /></button>
      </div>
      <p className="cat-sub">{t("Plugins come from Antigravity's own catalogs and are installed with Antigravity. Levity loads the catalog only when you open this page.")}</p>

      <div className="cat-tabs">
        <button type="button" aria-pressed={tab === "plugins"} className={`cat-tab ${tab === "plugins" ? "on" : ""}`} onClick={() => setTab("plugins")}><Icon name="bolt" size={12} /> {t("Plugins")}<span className="n">{plugins.length || ""}</span></button>
        <button type="button" aria-pressed={tab === "mcp"} className={`cat-tab ${tab === "mcp" ? "on" : ""}`} onClick={() => setTab("mcp")}><Icon name="plug" size={12} /> {t("MCP servers")}<span className="n">{mcp.length}</span></button>
        <button type="button" aria-pressed={tab === "custom"} className={`cat-tab ${tab === "custom" ? "on" : ""}`} onClick={() => setTab("custom")}><Icon name="plus" size={12} /> {t("Add your own")}</button>
      </div>

      {tab !== "custom" && <div className="cat-tools">
        <label className="cat-search"><Icon name="search" size={12} /><input value={query} placeholder={t("Search…")} aria-label={t("Search…")} onChange={(e) => setQuery(e.target.value)} autoFocus /></label>
      </div>}
      {/* bleibt geladen, damit halb ausgefüllte Formulare beim Reiterwechsel nicht verloren gehen */}
      <div hidden={tab !== "custom"}><CustomTab busy={installed.busy} result={result} picked={picked} hasWorkspace={!!workspace} /></div>

      {tab === "plugins" && (
        <>
          <div className="cat-tools">
            <button type="button" aria-pressed={cat === ALL} className={`cat-chip ${cat === ALL ? "on" : ""}`} onClick={() => setCat(ALL)}>{t("All")}</button>
            <button type="button" aria-pressed={cat === "official"} className={`cat-chip ${cat === "official" ? "on" : ""}`} onClick={() => setCat("official")}>{t("Official")}</button>
            {categories.map((c) => <button type="button" key={c} aria-pressed={cat === c} className={`cat-chip ${cat === c ? "on" : ""}`} onClick={() => setCat(c)}>{c}</button>)}
          </div>
          {errors.map((e) => <div key={e} className="cat-error">{t("Could not load catalog")}: {e}</div>)}
          {loading && !plugins.length && <div className="cat-empty"><Icon name="refresh" size={12} spin /> {t("Loading catalog…")}</div>}
          {!loading && !plugins.length && <div className="cat-empty">{t("The catalog could not be loaded. A company firewall may block www.gstatic.com.")} <button type="button" className="lv-btn secondary" onClick={() => send({ type: "reload" })}><Icon name="refresh" size={12} /> {t("Try again")}</button></div>}
          {!!recommended.length && <>
            <div className="cat-h2"><Icon name="star" size={12} /> {t("Recommended for developers")}</div>
            <div className="cat-grid">{recommended.map((p) => <PluginCard key={p.marketplace + p.name} p={p} installed={installed} />)}</div>
          </>}
          {!!rest.length && <>
            <div className="cat-h2">{t("All plugins")} ({rest.length})</div>
            <div className="cat-grid">{rest.map((p) => <PluginCard key={p.marketplace + p.name} p={p} installed={installed} />)}</div>
          </>}
          {!!plugins.length && !shown.length && <div className="cat-empty">{t("No matches.")}</div>}
        </>
      )}

      {tab === "mcp" && (
        <>
          <div className="cat-h2"><Icon name="star" size={12} /> {t("Recommended MCP servers")}</div>
          <div className="cat-grid">{mcpShown.map((m) => <McpCard key={m.name} m={m} installed={installed} workspace={workspace} />)}</div>
          {!mcpShown.length && <div className="cat-empty">{t("No matches.")}</div>}
          <p className="cat-note">{t("Many services (Supabase, Sentry, Figma, Notion, Linear …) bring their MCP server as a plugin – see the Plugins tab.")}</p>
        </>
      )}
    </div>
  );
}

function Logo({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <div className="cat-logo">{name.slice(0, 1).toUpperCase()}</div>;
  return <img className="cat-logo" src={src} alt="" onError={() => setFailed(true)} />;
}

function PluginCard({ p, installed }: { p: CatalogPlugin; installed: { plugins: string[]; busy?: string } }) {
  const [open, setOpen] = useState(false);
  const isIn = installed.plugins.includes(p.name);
  const busy = installed.busy === p.name;
  return (
    <div className={`cat-card ${p.recommended ? "rec" : ""} ${open ? "open" : ""}`}>
      <div className="cat-card-top">
        <Logo src={p.logo} name={p.displayName} />
        <div className="cat-title">
          <div className="cat-name">
            {p.displayName}
            {p.official && <span className="lv-pill">{t("Official")}</span>}
            {p.hasMcp && <span className="lv-pill">MCP</span>}
          </div>
          <div className="cat-meta">{[p.author, p.version && `v${p.version}`, ...p.categories].filter(Boolean).join(" · ")}</div>
        </div>
      </div>
      <div className="cat-desc" onClick={() => setOpen(!open)}>{p.description}</div>
      {open && !!p.prompts.length && <ul className="cat-prompts">{p.prompts.map((x) => <li key={x}><q>{x}</q></li>)}</ul>}
      <div className="cat-actions">
        {p.homepage && <button className="cat-link" aria-label={`${t("Website")}: ${p.displayName}`} onClick={() => send({ type: "openLink", href: p.homepage! })}>{t("Website")}</button>}
        {(p.prompts.length > 0 || p.description.length > 160) && <button className="cat-link" onClick={() => setOpen(!open)}>{open ? t("Less") : t("More")}</button>}
        <span className="spacer" />
        {isIn
          ? <span className="cat-ok"><Icon name="check" size={12} /> {t("Installed")}</span>
          : <button className="lv-btn primary" disabled={!!installed.busy} onClick={() => send({ type: "installPlugin", name: p.name, marketplace: p.marketplace })}>
              {busy ? <><Icon name="refresh" size={12} spin /> {t("Installing…")}</> : t("Install")}
            </button>}
      </div>
    </div>
  );
}

function McpCard({ m, installed, workspace }: { m: CatalogMcp; installed: { mcp: string[]; busy?: string }; workspace?: string }) {
  const isIn = installed.mcp.includes(m.name);
  const busy = installed.busy === m.name;
  return (
    <div className="cat-card">
      <div className="cat-card-top">
        <div className="cat-logo"><Icon name="plug" size={14} /></div>
        <div className="cat-title">
          <div className="cat-name">{m.title} <span className="lv-pill">{m.url ? "http" : "stdio"}</span></div>
          <div className="cat-meta">{m.requires ? `${t("Requires")} ${m.requires}` : t("No installation needed")}</div>
        </div>
      </div>
      <div className="cat-desc">{t(m.description)}</div>
      <div className="cat-cmd">{m.url ?? m.command?.map((a) => a.replace("{workspace}", workspace ?? t("<workspace folder>"))).join(" ")}</div>
      <div className="cat-actions">
        {m.homepage && <button className="cat-link" onClick={() => send({ type: "openLink", href: m.homepage! })}>{t("Website")}</button>}
        <span className="spacer" />
        {isIn
          ? <span className="cat-ok"><Icon name="check" size={12} /> {t("Added")}</span>
          : <button className="lv-btn primary" disabled={!!installed.busy} onClick={() => send({ type: "addMcp", name: m.name })}>
              {busy ? <><Icon name="refresh" size={12} spin /> {t("Adding…")}</> : t("Add")}
            </button>}
      </div>
    </div>
  );
}
