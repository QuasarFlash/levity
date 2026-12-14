// Lesbares Protokoll eines Agenten als virtuelles Markdown-Dokument (levity-brain:/<sitzung>/<agent>/<Name>.md).
import * as vscode from "vscode";
import fs from "node:fs";
import path from "node:path";
import { BrainReader } from "../agents/brain";
import { agentMarkdown } from "../agents/project";
import { insideRoot, isValidSessionId } from "../util/security";
import { tr } from "../l10n";

export const TRANSCRIPT_SCHEME = "levity-brain";

export class TranscriptDocs implements vscode.TextDocumentContentProvider {
  constructor(private readonly brainRoot: () => string) {}

  /** Der Name erscheint im Titel der Markdown-Vorschau. */
  uri(sessionId: string, agentId: string, title: string, name = title): vscode.Uri {
    const file = `${name.replace(/[\\/:*?"<>|#%]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "log"}.md`;
    return vscode.Uri.from({ scheme: TRANSCRIPT_SCHEME, path: `/${sessionId}/${agentId}/${file}`, query: new URLSearchParams({ title }).toString() });
  }

  async open(sessionId: string, agentId: string, title: string, name = title): Promise<void> {
    await vscode.commands.executeCommand("markdown.showPreview", this.uri(sessionId, agentId, title, name));
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const [, sessionId, agentId] = uri.path.split("/");
    const title = new URLSearchParams(uri.query).get("title") ?? tr("Main agent");
    const root = this.brainRoot();
    if (!isValidSessionId(sessionId) || !agentId || !isValidSessionId(agentId)) {
      return `# ${title}\n\n${tr("agy has not saved files for this session yet")}\n`;
    }
    const dir = path.join(root, sessionId);
    if (!insideRoot(root, dir) || !fs.existsSync(dir)) return `# ${title}\n\n${tr("agy has not saved files for this session yet")}\n`;
    const nodes = new BrainReader(root, 5000).readTree(sessionId, { rootTitle: title, now: 0 });
    return agentMarkdown(agentId, nodes, (s) => s, tr);
  }
}
