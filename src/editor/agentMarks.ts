// Randmarkierung „von agy geändert“: Zeilen, die agy in dieser VS-Code-Sitzung geschrieben hat,
// solange die Datei noch genau so aussieht. Plus „Mit agy beheben“ an Problemen.
import * as vscode from "vscode";
import { changedLines } from "./lineChanges";
import { pathKey } from "../util/paths";
import { tr } from "../l10n";

interface Mark { after: string; bytes: number; lines: number[]; title: string; at: number }

const MAX_MARKS = 50;
const MAX_MARK_BYTES = 10 * 1024 * 1024;
const norm = (s: string) => s.replace(/\r\n/g, "\n");

export class AgentMarks implements vscode.Disposable {
  private marks = new Map<string, Mark>();
  private totalBytes = 0;
  private readonly deco: vscode.TextEditorDecorationType;
  private readonly subs: vscode.Disposable[] = [];

  constructor(extensionUri: vscode.Uri) {
    this.deco = vscode.window.createTextEditorDecorationType({
      gutterIconPath: vscode.Uri.joinPath(extensionUri, "media", "agent-line.svg"),
      gutterIconSize: "contain",
      overviewRulerColor: "#8b7cf6aa",
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    });
    this.subs.push(
      vscode.window.onDidChangeVisibleTextEditors(() => this.refreshAll()),
      vscode.workspace.onDidChangeTextDocument((e) => this.refreshDoc(e.document)),
      vscode.workspace.onDidSaveTextDocument((d) => {
        // Gespeichert und anders als agys Fassung: Markierungen dieser Datei verwerfen
        const k = pathKey(d.uri.fsPath);
        const m = this.marks.get(k);
        if (m && norm(d.getText()) !== norm(m.after)) { this.deleteMark(k); this.refreshDoc(d); }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration("levity.highlightAgentChanges")) this.refreshAll(); }),
    );
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration("levity").get<boolean>("highlightAgentChanges", true);
  }

  private deleteMark(key: string): void {
    const prev = this.marks.get(key);
    if (!prev) return;
    this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
    this.marks.delete(key);
  }

  /** Nach einer Antwort: geänderte Dateien merken (mit LRU- & Byte-Obergrenze). */
  record(changes: { file: string; before: string | null | undefined; after: string | null }[], title: string): void {
    for (const c of changes) {
      const key = pathKey(c.file);
      if (c.after === null) { this.deleteMark(key); continue; }
      const bytes = Buffer.byteLength(c.after, "utf8");
      if (bytes > MAX_MARK_BYTES / 2) { this.deleteMark(key); continue; }
      const lines = changedLines(c.before ?? null, c.after);
      if (!lines.length) continue;
      this.deleteMark(key);
      this.marks.set(key, { after: c.after, bytes, lines, title, at: Date.now() });
      this.totalBytes += bytes;
      while (this.marks.size > MAX_MARKS || this.totalBytes > MAX_MARK_BYTES) {
        const oldest = this.marks.keys().next().value;
        if (!oldest) break;
        this.deleteMark(oldest);
      }
    }
    this.refreshAll();
  }

  clear(): void {
    this.marks.clear();
    this.totalBytes = 0;
    this.refreshAll();
  }

  private refreshAll(): void {
    for (const e of vscode.window.visibleTextEditors) this.apply(e);
  }

  private refreshDoc(doc: vscode.TextDocument): void {
    for (const e of vscode.window.visibleTextEditors) if (e.document === doc) this.apply(e);
  }

  private apply(editor: vscode.TextEditor): void {
    const m = this.enabled && editor.document.uri.scheme === "file" ? this.marks.get(pathKey(editor.document.uri.fsPath)) : undefined;
    if (!m || norm(editor.document.getText()) !== norm(m.after)) { editor.setDecorations(this.deco, []); return; }
    const hover = new vscode.MarkdownString(tr("Changed by Antigravity in \"{0}\" · {1}", m.title, new Date(m.at).toLocaleTimeString()));
    editor.setDecorations(this.deco, m.lines.filter((l) => l < editor.document.lineCount)
      .map((l) => ({ range: new vscode.Range(l, 0, l, 0), hoverMessage: hover })));
  }

  dispose(): void {
    this.deco.dispose();
    for (const s of this.subs) s.dispose();
  }
}

/** Glühbirne an Problemen: „Mit agy beheben“. */
export class FixWithAgyProvider implements vscode.CodeActionProvider {
  static readonly metadata: vscode.CodeActionProviderMetadata = { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] };

  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range, ctx: vscode.CodeActionContext): vscode.CodeAction[] {
    if (!vscode.workspace.getConfiguration("levity").get<boolean>("fixWithAgy", true)) return [];
    return ctx.diagnostics.slice(0, 3).map((d) => {
      const title = ctx.diagnostics.length > 1 ? tr("Fix with Antigravity: {0}", d.message.split("\n")[0].slice(0, 60)) : tr("Fix with Antigravity");
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.command = { command: "levity.fixWithAgy", title, arguments: [doc.uri, d.range.start.line, d.message, d.source] };
      action.diagnostics = [d];
      return action;
    });
  }
}

/** Auftragstext für „Mit agy beheben“. */
export function fixPrompt(rel: string, line: number, message: string, source?: string): { text: string; ref: string } {
  const ref = `${rel}#L${line + 1}`;
  return { ref, text: `Fix this problem in @${ref}${source ? ` (reported by ${source})` : ""}:\n\n${message.trim()}` };
}
