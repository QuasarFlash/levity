// Kontext-Leiste: beobachtet den zuletzt aktiven Text-Editor (Datei, Auswahl, Probleme).
// Wechselt der Fokus in den Chat, gibt es keinen aktiven Editor mehr – darum gilt der letzte.
import * as vscode from "vscode";
import type { EditorContext } from "../shared/protocol";

const MAX_SELECTION = 20_000;
const MAX_PROBLEMS = 20;

export class EditorContextTracker implements vscode.Disposable {
  private editor?: vscode.TextEditor;
  private timer?: NodeJS.Timeout;
  private disposables: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<EditorContext | null>();
  readonly onDidChange = this.changed.event;
  current: EditorContext | null = null;

  constructor() {
    this.editor = usable(vscode.window.activeTextEditor) ?? vscode.window.visibleTextEditors.find((e) => usable(e));
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((e) => { if (usable(e)) { this.editor = e; this.schedule(0); } }),
      vscode.window.onDidChangeTextEditorSelection((e) => { if (e.textEditor === this.editor) this.schedule(200); }),
      vscode.workspace.onDidChangeTextDocument((e) => { if (this.editor && e.document === this.editor.document) this.schedule(300); }),
      vscode.languages.onDidChangeDiagnostics((e) => {
        if (this.editor && e.uris.some((u) => u.toString() === this.editor!.document.uri.toString())) this.schedule(300);
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (this.editor?.document === d) { this.editor = undefined; this.schedule(0); }
      }),
      this.changed,
    );
    this.current = this.build();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const next = this.build();
      if (JSON.stringify(next) === JSON.stringify(this.current)) return;
      this.current = next;
      this.changed.fire(next);
    }, ms);
  }

  private build(): EditorContext | null {
    const ed = this.editor;
    if (!ed) return null;
    const doc = ed.document;
    const sel = ed.selection;
    const problems = vscode.languages.getDiagnostics(doc.uri)
      .filter((d) => d.severity === vscode.DiagnosticSeverity.Error || d.severity === vscode.DiagnosticSeverity.Warning)
      .sort((a, b) => a.severity - b.severity || a.range.start.line - b.range.start.line)
      .slice(0, MAX_PROBLEMS)
      .map((d) => ({
        line: d.range.start.line + 1,
        severity: d.severity === vscode.DiagnosticSeverity.Error ? "error" as const : "warning" as const,
        message: d.message.split("\n")[0],
      }));
    return {
      path: doc.uri.fsPath,
      rel: vscode.workspace.asRelativePath(doc.uri, false),
      languageId: doc.languageId,
      version: doc.version,
      selection: sel.isEmpty ? undefined : {
        startLine: sel.start.line + 1,
        endLine: sel.end.line + 1 - (sel.end.character === 0 && sel.end.line > sel.start.line ? 1 : 0),
        text: doc.getText(sel).slice(0, MAX_SELECTION),
      },
      problems,
    };
  }
}

function usable(e: vscode.TextEditor | undefined): vscode.TextEditor | undefined {
  return e && e.document.uri.scheme === "file" ? e : undefined;
}
