// Kuratierte, lokalisierte „Was ist neu“-Ansicht mit direkten Deep-Links zu Levitys Kern-Funktionen.
import * as vscode from "vscode";
import crypto from "node:crypto";
import { tr, uiLanguage } from "../l10n";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export interface WhatsNewDeps {
  extensionUri: vscode.Uri;
  version: string;
  accent: () => { brand: string; brand2: string };
  openStudio: () => void;
  openCatalog: () => void;
  openDemoReplay: () => void;
  openChangelog: () => Promise<void>;
  openSponsor: () => Promise<void>;
}

export class WhatsNewPanel {
  private static current?: WhatsNewPanel;
  readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];

  static show(deps: WhatsNewDeps): void {
    if (WhatsNewPanel.current) {
      WhatsNewPanel.current.panel.reveal();
      return;
    }
    WhatsNewPanel.current = new WhatsNewPanel(deps);
  }

  private constructor(private readonly deps: WhatsNewDeps) {
    this.panel = vscode.window.createWebviewPanel(
      "levity.whatsNew",
      tr("What's new in Levity {0}", deps.version),
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [deps.extensionUri] },
    );
    this.panel.iconPath = vscode.Uri.joinPath(deps.extensionUri, "media", "icon.png");
    this.panel.webview.html = this.html();
    this.panel.webview.onDidReceiveMessage((m: unknown) => {
      if (!m || typeof m !== "object") return;
      const action = (m as { action?: unknown }).action;
      if (action === "studio") deps.openStudio();
      else if (action === "catalog") deps.openCatalog();
      else if (action === "demo") deps.openDemoReplay();
      else if (action === "changelog") void deps.openChangelog();
      else if (action === "sponsor") void deps.openSponsor();
      // Kontingent- & 0.9.0-Funktionen: vorhandene Befehle bzw. Ansichten öffnen
      else if (action === "claude") void vscode.commands.executeCommand("levity.newClaudeSession");
      else if (action === "analytics") void vscode.commands.executeCommand("levity.openAnalytics");
      else if (action === "usage") void vscode.commands.executeCommand("workbench.view.extension.levity");
      else if (action === "fallback") void vscode.commands.executeCommand("workbench.action.openSettings", "levity.quotaFallback");
      else if (action === "reserve") void vscode.commands.executeCommand("levity.setupGeminiReserve");
      else if (action === "gemini") void vscode.commands.executeCommand("levity.sendToGemini");
    }, null, this.disposables);
    this.panel.onDidDispose(() => {
      WhatsNewPanel.current = undefined;
      for (const d of this.disposables) d.dispose();
    }, null, this.disposables);
  }

  private html(): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    const { brand, brand2 } = this.deps.accent();
    const csp = [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      `style-src 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");

    // Unter dem Dach „Black Box öffnen“: erst Einblick, dann Kontingent, dann Gestalten.
    const highlights = [
      {
        title: tr("Claude without Antigravity CLI or the Claude Code extension"),
        desc: tr("Start with your own Anthropic API key or an existing Claude Code sign-in. The key stays in VS Code's secret storage and goes only to the local Claude process."),
        action: "claude",
        cta: tr("New Claude session"),
      },
      {
        title: tr("Usage Analytics & Active Quota Firewall"),
        desc: tr("Track weekly quota, cache hit rate, estimated Reserve spend, and Watchdog interventions 100% locally – with auto-stop for tool loops, answer budgets, and daily limits."),
        action: "analytics",
        cta: tr("Open Usage Analytics"),
      },
      {
        title: tr("Time-Travel Replay & A/B Run Compare"),
        desc: tr("Scrub synchronized token & prompt-cache burn curves, jump to anomalies, fork from any moment, and compare two sessions side by side with KPI deltas and file diffs."),
        action: "demo",
        cta: tr("Preview Swarm Replay demo"),
      },
      {
        title: tr("Prompt Cache Optimizer & Eco-Context"),
        desc: tr("See live per-turn cache hit rates, an honest probabilistic cache warmth indicator, smart /compact hints on 1M-token chats, and automatic Eco-Context deduplication."),
        action: "usage",
        cta: tr("Show usage"),
      },
      {
        title: tr("Polished from first start to narrow windows"),
        desc: tr("Studio drafts survive switching, errors say what to do, the Gemini (Web) handoff shows its three steps, and every view fits narrow windows."),
        action: "gemini",
        cta: tr("Ask Gemini (Web)"),
      },
      {
        title: tr("Agent Studio & Git-Native YAML Teams"),
        desc: tr("Store team presets as Git-friendly YAML files (.agents/teams/*.yaml), build multi-stage teams visually, and start custom subagents from 1-click templates."),
        action: "studio",
        cta: tr("Open Agent Studio"),
      },
    ];

    return `<!DOCTYPE html>
<html lang="${esc(uiLanguage())}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(tr("What's new in Levity {0}", this.deps.version))}</title>
<style nonce="${nonce}">
  :root { --brand: ${esc(brand)}; --brand2: ${esc(brand2)}; }
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 28px 24px 40px; line-height: 1.5; }
  .wrap { max-width: 760px; margin: 0 auto; }
  header { margin-bottom: 22px; }
  .badge { display: inline-block; font-size: 11px; padding: 2px 8px; border-radius: 999px; background: color-mix(in srgb, var(--brand) 20%, transparent); color: var(--brand); font-weight: 600; margin-bottom: 8px; }
  h1 { margin: 0 0 6px; font-size: 22px; font-weight: 600; }
  .sub { margin: 0; color: var(--vscode-descriptionForeground); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; margin: 20px 0 24px; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 10px; padding: 16px; background: var(--vscode-sideBar-background); display: flex; flex-direction: column; justify-content: space-between; gap: 12px; }
  .card h2 { margin: 0 0 6px; font-size: 14px; font-weight: 600; }
  .card p { margin: 0; font-size: 12.5px; color: var(--vscode-descriptionForeground); }
  button { font: inherit; cursor: pointer; border-radius: 6px; padding: 6px 12px; font-size: 12px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); align-self: flex-start; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { background: color-mix(in srgb, var(--brand) 78%, #000); color: #fff; border-color: transparent; }
  button.primary:hover { filter: brightness(1.08); }
  button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  .footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-top: 16px; border-top: 1px solid var(--vscode-panel-border); font-size: 12.5px; color: var(--vscode-descriptionForeground); }
  .footer-actions { display: flex; gap: 8px; flex-wrap: wrap; }
</style>
</head>
<body>
<main class="wrap">
  <header>
    <span class="badge">Levity v${esc(this.deps.version)}</span>
    <h1>${esc(tr("What's new in Levity {0}", this.deps.version))}</h1>
    <p class="sub">${esc(tr("Open Antigravity's black box. Keep your quota under control. Then shape it. 100% open source, MIT-licensed & zero telemetry."))}</p>
  </header>
  <section class="grid">
    ${highlights.map((h) => `
      <article class="card">
        <div>
          <h2>${esc(h.title)}</h2>
          <p>${esc(h.desc)}</p>
        </div>
        <button type="button" data-action="${esc(h.action)}">${esc(h.cta)}</button>
      </article>`).join("")}
  </section>
  <footer class="footer">
    <span>${esc(tr("Levity stays free, zero-telemetry, and tracks Antigravity updates fast. Voluntary support keeps it maintained."))}</span>
    <div class="footer-actions">
      <button type="button" data-action="changelog">${esc(tr("Full changelog"))}</button>
      <button type="button" class="primary" data-action="sponsor">${esc(tr("Support on Ko-fi"))}</button>
    </div>
  </footer>
</main>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  document.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("button[data-action]") : null;
    if (btn) vscode.postMessage({ action: btn.getAttribute("data-action") });
  });
</script>
</body>
</html>`;
  }
}
