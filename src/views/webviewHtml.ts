import * as vscode from "vscode";
import fs from "node:fs";
import crypto from "node:crypto";
import { i18nScript, uiLanguage } from "../l10n";

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

let loaderParts: { css: string; logo: string } | undefined;

/** Ladebildschirm als fertiges HTML: steht ab dem ersten Bild da, lange bevor das Skript des Chats läuft. */
function loaderHtml(base: vscode.Uri, text: string): string {
  try {
    loaderParts ??= {
      css: fs.readFileSync(vscode.Uri.joinPath(base, "loader.css").fsPath, "utf8"),
      logo: fs.readFileSync(vscode.Uri.joinPath(base, "logo.png").fsPath).toString("base64"),
    };
  } catch { return ""; }
  return `<style>${loaderParts.css}</style>
<div id="lv-loader" class="lv-loader" role="status">
<div class="sp-stage" aria-hidden="true"><div class="sp-ring"></div><div class="sp-glow"></div><img class="sp-logo" src="data:image/png;base64,${loaderParts.logo}" alt=""></div>
<div class="lv-loader-text">${escapeHtml(text)}</div>
</div>`;
}

/**
 * Baut das HTML-Gerüst für eine Webview mit strenger CSP. `entry` = "sidebar" | "chat" | ...
 * Mit `loading` zeigt die Seite sofort den Ladebildschirm; die Oberfläche nimmt ihn selbst wieder weg.
 */
export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, entry: string, title: string, loading?: string): string {
  const base = vscode.Uri.joinPath(extensionUri, "dist", "webview");
  const script = webview.asWebviewUri(vscode.Uri.joinPath(base, `${entry}.js`));
  const cssPath = vscode.Uri.joinPath(base, `${entry}.css`);
  const css = fs.existsSync(cssPath.fsPath) ? webview.asWebviewUri(cssPath) : undefined;
  const nonce = crypto.randomBytes(16).toString("base64");
  // Externe HTTPS-Bilder nur im Katalog (Marketplace-Icons), nicht im Chat (verhindert Tracking-Pixel).
  const imgSrc = entry === "catalog"
    ? `img-src ${webview.cspSource} https: data:`
    : `img-src ${webview.cspSource} data:`;
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    imgSrc,
  ].join("; ");
  const styles = css ? `<link rel="stylesheet" href="${css}">` : "";
  const loader = loading ? loaderHtml(base, loading) : "";
  // Ein <link> hält das erste Bild auf, bis die Datei da ist; per Skript eingefügt tut er das nicht
  const lateStyles = css
    ? `<script nonce="${nonce}">{const l=document.createElement("link");l.rel="stylesheet";l.href=${JSON.stringify(String(css)).replace(/</g, "\\u003c")};document.head.append(l)}</script>`
    : "";
  return `<!DOCTYPE html>
<html lang="${uiLanguage()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
${loader ? "" : styles}
</head>
<body>
${loader ? `${loader}\n${lateStyles}\n` : ""}<div id="root"></div>
<script nonce="${nonce}">${i18nScript()}</script>
<script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
