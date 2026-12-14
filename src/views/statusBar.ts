// Statusleisten-Eintrag: zeigt das knappste Kontingent, Tooltip mit allen Balken, Klick öffnet die Seitenleiste.
import * as vscode from "vscode";
import type { SessionManager } from "../sessions/manager";
import type { UsageGroup } from "../shared/protocol";
import { tr, uiLanguage } from "../l10n";

export function createStatusBar(manager: SessionManager): vscode.Disposable {
  const item = vscode.window.createStatusBarItem("levity.usage", vscode.StatusBarAlignment.Right, 100);
  item.name = "Levity";
  item.command = "levity.sidebar.focus";

  const render = () => {
    const groups = manager.usageGroups;
    if (!groups?.length) {
      item.text = "$(feather) Levity";
      item.tooltip = "Levity";
      item.backgroundColor = undefined;
      item.show();
      return;
    }
    const usable = groups.flatMap((g) => g.buckets.filter((b) => !b.disabled && b.remainingFraction > 0).map((b) => ({ g, b })));
    const min = usable.sort((a, b) => a.b.remainingFraction - b.b.remainingFraction)[0];
    const pct = min ? Math.round(min.b.remainingFraction * 100) : 0;
    item.text = `$(feather) ${tr("{0}% left", pct)}`;
    item.backgroundColor = pct <= 10 ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    item.tooltip = tooltip(groups);
    item.show();
  };

  render();
  const sub = manager.onDidChange(render);
  return vscode.Disposable.from(item, sub);
}

function tooltip(groups: UsageGroup[]): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**Levity** – ${tr("remaining quota")}\n\n`);
  for (const g of groups) {
    md.appendMarkdown(`**${g.name}**\n\n`);
    for (const b of g.buckets) {
      const label = b.window === "5h" ? tr("5 hours") : b.window === "weekly" ? tr("Weekly") : b.name;
      const value = b.disabled ? "–" : `${Math.round(b.remainingFraction * 100)}%`;
      const reset = b.resetTime && !b.disabled ? ` · ${new Date(b.resetTime).toLocaleString(uiLanguage())}` : "";
      md.appendMarkdown(`- ${label}: ${value}${reset}\n`);
    }
    md.appendMarkdown("\n");
  }
  return md;
}
