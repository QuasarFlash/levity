// Kleines `vscode`-Modul für Tests des SessionManagers: nur was gebraucht wird; alles andere ist ein leerer Aufruf.
import Module, { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

class EventEmitter<T> {
  private readonly set = new Set<(e: T) => void>();
  event = (fn: (e: T) => void) => { this.set.add(fn); return { dispose: () => this.set.delete(fn) }; };
  fire(e: T): void { for (const fn of [...this.set]) fn(e); }
  dispose(): void { this.set.clear(); }
}

const uri = (p: string) => ({ scheme: "file", fsPath: p, path: p, toString: () => pathToFileURL(p).href, with: () => uri(p) });
const disposable = { dispose() { /* leer */ } };

/** Objekt, dessen unbekannte Eigenschaften harmlose Funktionen sind. */
const loose = (known: Record<string, unknown>): any => new Proxy(known, {
  get: (t, k) => (k in t ? t[k as string] : k === "then" ? undefined : typeof k === "string" && /^on[A-Z]/.test(k) ? () => disposable : () => undefined),
});

export interface FakePanel { messages: any[]; dispose(): void; visible: boolean; active: boolean }

export function installVscode(opts: { config: Record<string, unknown>; workspace: string }) {
  const panels: FakePanel[] = [];
  const secretsChanged = new EventEmitter<{ key: string }>();
  const secrets = new Map<string, string>();
  const vscode = loose({
    EventEmitter, version: "1.100.0",
    Uri: { file: uri, parse: (s: string) => ({ ...uri(s), scheme: s.split(":")[0] }), joinPath: (u: any, ...p: string[]) => uri(path.join(u.fsPath, ...p)) },
    ViewColumn: { Active: -1, Beside: -2, One: 1 }, StatusBarAlignment: { Left: 1, Right: 2 }, ConfigurationTarget: { Global: 1, Workspace: 2 },
    ProgressLocation: { Notification: 15, Window: 10 }, DiagnosticSeverity: { Error: 0, Warning: 1 }, OverviewRulerLane: { Left: 1 },
    RelativePattern: class { constructor(public base: unknown, public pattern: string) {} },
    CodeActionKind: { QuickFix: "quickfix" }, CodeAction: class {}, CodeLens: class {},
    ThemeColor: class {}, ThemeIcon: class {}, MarkdownString: class {}, Range: class {}, Position: class {},
    l10n: { t: (s: string, ...a: unknown[]) => s.replace(/\{(\d+)\}/g, (_, i) => String(a[Number(i)])) },
    env: loose({ language: "en" }), commands: loose({}), languages: loose({ getDiagnostics: () => [] }),
    workspace: loose({
      workspaceFolders: [{ uri: uri(opts.workspace), name: "ws", index: 0 }], textDocuments: [],
      getConfiguration: () => ({ get: (k: string, d?: unknown) => (k in opts.config ? opts.config[k] : d), update: async () => undefined, inspect: () => undefined }),
      createFileSystemWatcher: () => loose({ ...disposable }), registerTextDocumentContentProvider: () => disposable,
      asRelativePath: (p: any) => String(p?.fsPath ?? p),
    }),
    window: loose({
      activeTextEditor: undefined, activeTerminal: undefined, state: { focused: true }, visibleTextEditors: [], tabGroups: loose({ all: [] }),
      createTextEditorDecorationType: () => disposable,
      showInformationMessage: async () => undefined, showWarningMessage: async () => undefined, showErrorMessage: async () => undefined,
      createWebviewPanel: () => {
        const closed = new EventEmitter<void>();
        const incoming = new EventEmitter<any>();
        const view = new EventEmitter<any>();
        const p: any = {
          messages: [], visible: true, active: false, viewColumn: 1,
          webview: { html: "", cspSource: "x", asWebviewUri: (u: any) => u, onDidReceiveMessage: (fn: any) => incoming.event(fn), postMessage: async (m: any) => { p.messages.push(m); return true; } },
          onDidDispose: (fn: any) => closed.event(fn), onDidChangeViewState: (fn: any) => view.event(fn), focus() { p.active = true; view.fire({ webviewPanel: p }); }, reveal() { /* leer */ },
          dispose() { closed.fire(); },
        };
        panels.push(p);
        setTimeout(() => incoming.fire({ type: "ready" }), 0);
        return p;
      },
    }),
  });
  const M = Module as any;
  const load = M._load;
  M._load = function (id: string, ...rest: unknown[]) { return id === "vscode" ? vscode : load.call(this, id, ...rest); };
  const memento = () => { const m = new Map<string, unknown>(); return { get: (k: string, d?: unknown) => (m.has(k) ? m.get(k) : d), update: async (k: string, v: unknown) => { m.set(k, v); }, keys: () => [...m.keys()] }; };
  const context: any = {
    subscriptions: [], globalState: memento(), workspaceState: memento(),
    extensionUri: uri(path.resolve(import.meta.dirname, "..", "..")), globalStorageUri: uri(path.join(opts.workspace, "storage")),
    extension: { packageJSON: { version: "0.0.0" } },
    secrets: {
      get: async (k: string) => secrets.get(k),
      store: async (k: string, v: string) => { secrets.set(k, v); secretsChanged.fire({ key: k }); },
      delete: async (k: string) => { secrets.delete(k); secretsChanged.fire({ key: k }); },
      onDidChange: secretsChanged.event,
    },
  };
  const output: any = loose({});
  return { context, output, panels, require: createRequire(import.meta.url) };
}
