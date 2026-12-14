import * as vscode from "vscode";
import fs from "node:fs";
import crypto from "node:crypto";
import { i18nScript, uiLanguage } from "../l10n";

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Baut das HTML-Gerüst für eine Webview mit strenger CSP. `entry` = "sidebar" | "chat" | ... */
export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, entry: string, title: string): string {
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
  return `<!DOCTYPE html>
<html lang="${uiLanguage()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
${css ? `<link rel="stylesheet" href="${css}">` : ""}
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}">${i18nScript()}</script>
<script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
