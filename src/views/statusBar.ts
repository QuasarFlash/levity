// Statusleisten-Eintrag: zeigt den höchsten Kontingent-Verbrauch, Tooltip mit allen Balken, Klick öffnet die Seitenleiste.
import * as vscode from "vscode";
import type { SessionManager } from "../sessions/manager";
import type { UsageGroup } from "../shared/protocol";
import { tr, uiLanguage } from "../l10n";
import { visibleQuotaGroups } from "../shared/sidebarQuota";

export function createStatusBar(manager: SessionManager): vscode.Disposable {
  const item = vscode.window.createStatusBarItem("levity.usage", vscode.StatusBarAlignment.Right, 100);
  item.name = "Levity";
  item.command = "levity.sidebar.focus";

  const render = () => {
    // Wie die Seitenleiste: Kontingent des Anbieters, mit dem gerade gearbeitet wird
    const groups = manager.defaultProvider() === "claude"
      ? manager.quotaGroups("claude")
      : visibleQuotaGroups(manager.usageGroups, manager.hiddenQuotaGroups());
    if (!groups?.length) {
      item.text = "$(sparkle) Levity";
      item.tooltip = "Levity";
      item.backgroundColor = undefined;
      item.color = undefined;
      item.show();
      return;
    }
    const active = groups.flatMap((g) => g.buckets.filter((b) => !b.disabled).map((b) => ({ g, b })));
    const highest = active.sort((a, b) => a.b.remainingFraction - b.b.remainingFraction)[0];
    if (!highest) {
      item.text = "$(sparkle) Levity";
      item.tooltip = tooltip(groups);
      item.backgroundColor = undefined;
      item.color = undefined;
      item.show();
      return;
    }
    const rem = Math.max(0, Math.min(1, highest.b.remainingFraction));
    const used = rem <= 0 ? 100 : rem >= 1 ? 0 : Math.min(99, Math.round((1 - rem) * 100));
    const icon = used >= 90 ? "$(warning)" : "$(sparkle)";
    // „verbraucht“ ausgeschrieben, damit die Zahl nicht als Rest gelesen wird
    item.text = `${icon} Levity ${tr("{0}% used", used)}`;
    item.backgroundColor = used >= 90 ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    item.color = undefined;
    item.tooltip = tooltip(groups);
    item.show();
  };

  render();
  const sub = manager.onDidChange(render);
  return vscode.Disposable.from(item, sub);
}

function tooltip(groups: UsageGroup[]): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = { enabledCommands: ["levity.openAnalytics"] };
  md.appendMarkdown(`**Levity** – ${tr("used quota")}\n\n`);
  for (const g of groups) {
    const active = g.buckets.filter((b) => !b.disabled);
    const list = active.length ? active : g.buckets;
    md.appendMarkdown(`**${g.name}**\n\n`);
    for (const b of list) {
      const label = b.window === "5h" ? tr("5 hours") : b.window === "weekly" ? tr("Weekly") : b.name;
      const rem = Math.max(0, Math.min(1, b.remainingFraction));
      const used = rem <= 0 ? 100 : rem >= 1 ? 0 : Math.min(99, Math.round((1 - rem) * 100));
      const value = b.disabled ? "–" : `${used}%`;
      const reset = b.resetTime && !b.disabled ? ` · ${new Date(b.resetTime).toLocaleString(uiLanguage())}` : "";
      md.appendMarkdown(`- ${label}: ${value}${reset}\n`);
    }
    md.appendMarkdown("\n");
  }
  md.appendMarkdown(`---\n\n[$(graph) ${tr("Open Usage Analytics")}](command:levity.openAnalytics)`);
  return md;
}
