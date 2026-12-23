// Gemini-Übergabe im Chat-Tab: verbindet die vscode-freie Logik (src/handoff) mit Editor, Diagnosen,
// Git, Symbol-Provider, Zwischenablage, eingebautem Browser und Diff-Ansicht.
// Levity steuert, liest oder verändert die Gemini-Seite nie. Die Zwischenablage wird nur direkt nach
// einem Klick gelesen. Es wird weder agy noch eine andere KI aufgerufen und nichts ins Projekt geschrieben,
// außer Änderungen, die der Nutzer je Datei im Diff bestätigt (über WorkspaceEdit, rückgängig machbar).
import * as vscode from "vscode";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import type { ChatToHost, EditorContext, HandoffAnswerView, HandoffNotebookStatus, HandoffPreview, HostToChat } from "../shared/protocol";
import type { DiffContentProvider } from "../editor/diff";
import { HandoffSession, type HandoffDeps } from "../handoff/session";
import { appLaunchCandidates, GEMINI_URL, openInSetting } from "../handoff/browser";
import { GitIgnore } from "../handoff/ignore";
import {
  buildNotebookPack,
  checkNotebookPack,
  DEFAULT_NOTEBOOK_REL,
  readNotebookState,
  resolveNotebookOutputPath,
  writeNotebookPackFile,
  writeNotebookState,
} from "../handoff/notebook";
import { SUGGEST_AGENTS_QUESTION } from "../handoff/project";
import { buildMacDrawerScript, buildWindowsDrawerScript } from "../handoff/windowDock";
import { SymbolCache, type SymbolLike } from "../handoff/symbols";
import type { Problem } from "../handoff/context";
import { pathKey } from "../util/paths";
import { tr } from "../l10n";

/** Höchstens so viel Git-Diff (Zeichen) – der Rest wird ohnehin vom Budget gekürzt. */
const MAX_DIFF = 120_000;
const MAX_READ = 2 * 1024 * 1024;

const symbolCache = new SymbolCache(
  (abs) => vscode.commands.executeCommand<SymbolLike[] | undefined>("vscode.executeDocumentSymbolProvider", vscode.Uri.file(abs)),
  (abs) => { try { return fs.statSync(abs).mtimeMs; } catch { return undefined; } },
);

/** Gründe aus src/handoff (englisch) für die Anzeige übersetzen. */
export function reasonText(r: string): string {
  const times = /^SEARCH text found (\d+) times – it must be unique$/.exec(r);
  if (times) return tr("SEARCH text found {0} times – it must be unique", times[1]);
  switch (r) {
    case "outside the project folder": return tr("outside the project folder");
    case "symbolic link out of the project folder": return tr("symbolic link out of the project folder");
    case "may contain secrets – never shared": return tr("may contain secrets – never shared");
    case "excluded (dependencies, build output, lockfile or binary)": return tr("excluded (dependencies, build output, lockfile or binary)");
    case "ignored by .gitignore": return tr("ignored by .gitignore");
    case "binary file": return tr("binary file");
    case "could not be read": return tr("could not be read");
    case "too large": return tr("too large");
    case "no project folder is open": return tr("no project folder is open");
    case "does not exist": return tr("does not exist");
    case "no file path": return tr("no file path");
    case "invalid characters in path": return tr("invalid characters in path");
    case "network (UNC) paths are not allowed": return tr("network (UNC) paths are not allowed");
    case "absolute paths are not allowed": return tr("absolute paths are not allowed");
    case "paths with ':' are not allowed": return tr("paths with ':' are not allowed");
    case "'..' is not allowed in paths": return tr("'..' is not allowed in paths");
    case "not a file path": return tr("not a file path");
    case "files under .git are not allowed": return tr("files under .git are not allowed");
    case "invalid file name": return tr("invalid file name");
    case "files with secrets are never changed": return tr("files with secrets are never changed");
    case "this file is excluded (dependencies, build output, lockfile or binary)": return tr("this file is excluded (dependencies, build output, lockfile or binary)");
    case "this file is ignored by .gitignore": return tr("this file is ignored by .gitignore");
    case "the project folder is not available": return tr("the project folder is not available");
    case "symbolic link that points outside the project folder": return tr("symbolic link that points outside the project folder");
    case "the Notebook pack must be a .md or .txt file": return tr("the Notebook pack must be a .md or .txt file");
    case "a different file already exists there": return tr("a different file already exists there");
    case "not a file": return tr("not a file");
    case "outside the project folder (via a symbolic link)": return tr("outside the project folder (via a symbolic link)");
    case "empty SEARCH only creates new files, but this file already exists": return tr("empty SEARCH only creates new files, but this file already exists");
    case "the file does not exist": return tr("the file does not exist");
    case "the file's encoding could not be read safely": return tr("the file's encoding could not be read safely");
    case "SEARCH text not found in the file": return tr("SEARCH text not found in the file");
    case "missing @@SEARCH": return tr("missing @@SEARCH");
    case "missing @@REPLACE": return tr("missing @@REPLACE");
    case "missing file path": return tr("missing file path");
    case "open a folder to apply changes": return tr("open a folder to apply changes");
    case "this answer offers no changes": return tr("this answer offers no changes");
    case "nothing to change": return tr("nothing to change");
    default: return r;
  }
}

/** Offener Text (auch ungespeichert) oder Datei auf der Platte. */
function readText(abs: string): string | undefined {
  const key = pathKey(abs);
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && pathKey(d.uri.fsPath) === key);
  if (doc) return doc.getText();
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > MAX_READ) return undefined;
    return fs.readFileSync(abs, "utf8").replace(/^\uFEFF/, "");
  } catch { return undefined; }
}

function problems(abs: string): Problem[] {
  return vscode.languages.getDiagnostics(vscode.Uri.file(abs))
    .filter((d) => d.severity === vscode.DiagnosticSeverity.Error || d.severity === vscode.DiagnosticSeverity.Warning)
    .sort((a, b) => a.severity - b.severity || a.range.start.line - b.range.start.line)
    .slice(0, 20)
    .map((d) => ({ line: d.range.start.line + 1, severity: d.severity === vscode.DiagnosticSeverity.Error ? "error" as const : "warning" as const, message: d.message }));
}

/** `git diff` (gegen HEAD, sonst gegen den Index) dieser Dateien; ohne Git oder Repo: undefined. Keine externen Diff-Programme. */
function gitDiff(root: string, rels: string[]): Promise<string | undefined> {
  if (!rels.length) return Promise.resolve(undefined);
  const run = (args: string[]) => new Promise<string | undefined>((resolve) => {
    execFile("git", ["-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", "--no-textconv", ...args, "--", ...rels],
      { cwd: root, timeout: 4000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) { resolve(undefined); return; }
        if (stdout.length <= MAX_DIFF) { resolve(stdout); return; }
        const cut = stdout.lastIndexOf("\n", MAX_DIFF);
        resolve(`${stdout.slice(0, cut > MAX_DIFF / 2 ? cut : MAX_DIFF)}\n[… git diff truncated by Levity]`);
      });
  });
  return run(["HEAD"]).then((d) => d ?? run([]));
}

/** Aktive Editor-Selektion synchron lesen, um den 200ms-Debounce des Trackers bei Rechtsklick zu umgehen. */
function liveEditorContext(fallback: EditorContext | null): EditorContext | null {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.uri.scheme !== "file") return fallback;
  const fsPath = ed.document.uri.fsPath;
  const sel = ed.selection;
  const hasSel = !sel.isEmpty;
  const liveSel = hasSel ? { startLine: sel.start.line + 1, endLine: sel.end.line + 1, text: ed.document.getText(sel) } : undefined;
  if (fallback && pathKey(fallback.path) === pathKey(fsPath)) {
    return { ...fallback, selection: liveSel };
  }
  const rel = vscode.workspace.asRelativePath(ed.document.uri, false);
  return {
    path: fsPath,
    rel,
    languageId: ed.document.languageId,
    selection: liveSel,
    problems: problems(fsPath),
  };
}

/** Startet Chrome/Edge/Brave/Chromium als schlankes App-Fenster (--app=...) ohne Shell. */
function spawnDetached(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.once("error", () => finish(false));
      child.once("spawn", () => { child.unref(); finish(true); });
    } catch {
      finish(false);
    }
  });
}

function runDrawerScript(focusOnly: boolean, waitMs?: number, newWindow = false): Promise<boolean> {
  if (process.platform === "win32") {
    const script = buildWindowsDrawerScript({ focusOnly, waitMs, newWindow });
    return new Promise((resolve) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        { timeout: 10_000, windowsHide: true },
        (err, stdout) => resolve(!err && stdout.trim().endsWith("OK")),
      );
    });
  }
  if (process.platform === "darwin") {
    const script = buildMacDrawerScript({ focusOnly });
    return new Promise((resolve) => {
      execFile("osascript", ["-e", script], { timeout: 8_000 }, (err, stdout) => {
        resolve(!err && stdout.trim().endsWith("OK"));
      });
    });
  }
  return Promise.resolve(false);
}

async function launchGeminiApp(url: string): Promise<boolean> {
  if (url !== GEMINI_URL) return false;
  // Neuer Gemini-Chat = neues Fenster: In einem schon offenen läuft vielleicht ein ganz anderes Gespräch.
  for (const c of appLaunchCandidates(GEMINI_URL, process.platform, process.env)) {
    if (c.checkPath && !fs.existsSync(c.checkPath)) continue;
    if (await spawnDetached(c.cmd, c.args)) {
      void runDrawerScript(false, 4500, true);
      return true;
    }
  }
  return false;
}

/** Ist im eingebauten Browser ein Gemini-Tab offen? (Browser-Tabs haben keinen der bekannten Eingabetypen.) */
function geminiTabOpen(): boolean {
  return vscode.window.tabGroups.all.flatMap((g) => g.tabs).some((t) => {
    const i = t.input;
    const known = i instanceof vscode.TabInputText || i instanceof vscode.TabInputTextDiff || i instanceof vscode.TabInputWebview
      || i instanceof vscode.TabInputNotebook || i instanceof vscode.TabInputCustom || i instanceof vscode.TabInputTerminal;
    return !known && /gemini/i.test(t.label);
  });
}

export interface HandoffPanel {
  post(msg: HostToChat): void;
  insertText(text: string): void;
  editorContext(): EditorContext | null;
  viewColumn(): vscode.ViewColumn | undefined;
  uid: number;
  onCopied?: (tokens: number) => void;
  onAnswered?: () => void;
}

function primaryFileFolder(): vscode.WorkspaceFolder | undefined {
  return vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === "file");
}

function configuredNotebookPath(): string {
  return vscode.workspace.getConfiguration("levity").get<string>("gemini.notebookPath", "");
}

function isLevityGitignored(root: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
    const ig = new GitIgnore();
    ig.add(raw);
    return ig.ignores(DEFAULT_NOTEBOOK_REL);
  } catch {
    return false;
  }
}

export function getNotebookPackStatus(): { status: HandoffNotebookStatus | null; error?: string } {
  const root = primaryFileFolder()?.uri.fsPath;
  if (!root) return { status: null, error: tr("Open a folder to export the Notebook pack") };
  try {
    const configured = configuredNotebookPath();
    const state = readNotebookState(root);
    const check = checkNotebookPack(root, state, configured);
    if (!check.target.ok) return { status: null, error: reasonText(check.target.reason) };
    const exists = fs.existsSync(check.target.abs);
    return {
      status: {
        exists,
        stale: check.stale,
        reason: check.reason,
        outputPath: check.target.external ? check.target.abs : (check.target.rel ?? check.target.abs),
        external: check.target.external,
        estimatedTokens: check.pack.estimatedTokens,
        fileCount: check.pack.fileCount,
        indexedFiles: check.pack.indexedFiles,
        redactionCount: check.pack.redactions.length,
        updatedAt: state?.updatedAt || undefined,
      },
    };
  } catch (e) {
    return { status: null, error: String((e as Error)?.message ?? e) };
  }
}

/** Exportiert das Notebook-Pack (auch ohne offenen Chat-Tab über levity.exportNotebookPack nutzbar). */
export async function exportNotebookPackCommand(interactive = true): Promise<{ status: HandoffNotebookStatus | null; error?: string }> {
  const root = primaryFileFolder()?.uri.fsPath;
  if (!root) {
    const error = tr("Open a folder to export the Notebook pack");
    if (interactive) void vscode.window.showWarningMessage(error);
    return { status: null, error };
  }
  const configured = configuredNotebookPath();
  try {
    const target = resolveNotebookOutputPath(root, configured);
    if (!target.ok) {
      const error = reasonText(target.reason);
      if (interactive) void vscode.window.showWarningMessage(tr("Notebook pack export failed: {0}", error));
      return { status: null, error };
    }
    const pack = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: tr("Preparing the Gemini package…") },
      async () => buildNotebookPack(root, target.rel ? { excludeRel: target.rel } : {}),
    );
    const written = writeNotebookPackFile(root, pack, configured);
    if (!written.ok) {
      const error = reasonText(written.reason);
      if (interactive) void vscode.window.showWarningMessage(tr("Notebook pack export failed: {0}", error));
      return { status: null, error };
    }
    const updatedAt = new Date().toISOString();
    writeNotebookState(root, {
      version: pack.version,
      hash: pack.hash,
      outputPath: written.abs,
      updatedAt,
      fileCount: pack.fileCount,
      estimatedTokens: pack.estimatedTokens,
    });
    const status: HandoffNotebookStatus = {
      exists: true,
      stale: false,
      reason: "ok",
      outputPath: written.external ? written.abs : (written.rel ?? written.abs),
      external: written.external,
      estimatedTokens: pack.estimatedTokens,
      fileCount: pack.fileCount,
      indexedFiles: pack.indexedFiles,
      redactionCount: pack.redactions.length,
      updatedAt,
    };
    const parts = [tr("Notebook pack exported ({0} files, ~{1} tokens).", String(pack.fileCount), String(pack.estimatedTokens))];
    if (pack.redactions.length > 0) parts.push(tr("{0} possible secrets redacted.", String(pack.redactions.length)));
    if (written.external) parts.push(tr("Saved outside the repository: {0}", written.abs));
    else if (written.rel?.startsWith(".levity/") && !isLevityGitignored(root)) {
      parts.push(tr("Tip: add .levity/ to .gitignore so this local file stays out of Git."));
    }
    const showBtn = tr("Show file");
    const openBtn = tr("Open");
    void vscode.window.showInformationMessage(parts.join(" "), showBtn, openBtn).then((pick) => {
      if (pick === showBtn) void vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(written.abs));
      else if (pick === openBtn) {
        void vscode.workspace.openTextDocument(vscode.Uri.file(written.abs))
          .then((doc) => vscode.window.showTextDocument(doc, { preview: true }));
      }
    });
    return { status };
  } catch (e) {
    const error = String((e as Error)?.message ?? e);
    if (interactive) void vscode.window.showWarningMessage(tr("Notebook pack export failed: {0}", error));
    return { status: null, error };
  }
}

export async function revealNotebookPack(): Promise<string | undefined> {
  const root = primaryFileFolder()?.uri.fsPath;
  if (!root) return tr("Open a folder to export the Notebook pack");
  const target = resolveNotebookOutputPath(root, configuredNotebookPath());
  if (!target.ok) return reasonText(target.reason);
  if (!fs.existsSync(target.abs)) return tr("Notebook pack file does not exist yet");
  await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(target.abs));
  return undefined;
}

export class GeminiHandoff {
  private readonly session: HandoffSession;
  private readonly previewTokens = new Map<string, number>();
  private readonly decidedEdits = new Map<string, Set<string>>();

  constructor(
    private readonly panel: HandoffPanel,
    private readonly diff: DiffContentProvider,
    private readonly onCopied?: (tokens: number) => void,
    private readonly onAnswered?: () => void,
  ) {
    const cfg = () => vscode.workspace.getConfiguration("levity");
    const includeProblems = () => this.allowProblems;
    const deps: HandoffDeps = {
      root: () => primaryFileFolder()?.uri.fsPath,
      readText,
      problems: (abs) => (includeProblems() ? problems(abs) : []),
      gitDiff,
      symbols: (abs) => symbolCache.get(abs),
      maxTokens: () => Math.max(1000, Number(cfg().get<number>("gemini.maxTokens", 15000)) || 15000),
      writeClipboard: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
      readClipboard: () => Promise.resolve(vscode.env.clipboard.readText()),
      browser: {
        commands: () => Promise.resolve(vscode.commands.getCommands(true)),
        execute: (command, arg) => Promise.resolve(vscode.commands.executeCommand(command, arg)),
        openExternal: (url) => Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
        openApp: launchGeminiApp,
        focusApp: () => runDrawerScript(true, 0),
      },
      openIn: () => openInSetting(cfg().get<string>("gemini.openIn", "app")),
      geminiTabOpen,
    };
    this.session = new HandoffSession(deps);
  }

  private allowProblems = true;
  /** Im Editor eingefügt, aber nicht gespeichert (Text danach): beim nächsten Versuch nur noch speichern. */
  private readonly unsaved = new Map<string, string>();
  /** Stand vor und nach jeder übernommenen Änderung (before fehlt = neue Datei). */
  private readonly undo = new Map<string, { abs: string; before?: string; after: string }>();

  /**
   * Planen gegen den Text, wie VS Code ihn liest (Kodierung, BOM): Die Datei wird dafür geöffnet.
   * Von der Platte als UTF-8 gelesen gingen sonst Umlaute in Windows-1252-Dateien verloren.
   */
  private async planFresh(answerId: string, rel: string): Promise<ReturnType<HandoffSession["planFile"]>> {
    const first = this.session.planFile(answerId, rel);
    if (!first.plan || !first.abs || first.plan.isNew) return first;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(first.abs));
    if (doc.getText().includes("\uFFFD")) return { reason: "the file's encoding could not be read safely" };
    return this.session.planFile(answerId, rel);
  }

  private markDecided(answerId: string, rel: string): void {
    let set = this.decidedEdits.get(answerId);
    if (!set) {
      while (this.decidedEdits.size >= 50) {
        const oldest = this.decidedEdits.keys().next().value;
        if (oldest === undefined) break;
        this.decidedEdits.delete(oldest);
      }
      set = new Set<string>();
      this.decidedEdits.set(answerId, set);
    }
    set.add(rel);
  }

  private postPreview(p: HandoffPreview | undefined): void {
    if (!p) return;
    while (this.previewTokens.size > 50) {
      const oldest = this.previewTokens.keys().next().value;
      if (oldest === undefined) break;
      this.previewTokens.delete(oldest);
    }
    this.previewTokens.set(p.id, p.totalTokens);
    this.panel.post({ type: "handoffPreview", preview: { ...p, skipped: p.skipped.map((s) => ({ label: s.label, reason: reasonText(s.reason) })) } });
  }

  private postAnswer(a: HandoffAnswerView): void {
    this.panel.post({ type: "handoffAnswer", answer: { ...a, edits: a.edits.map((e) => (e.reason ? { ...e, reason: reasonText(e.reason) } : e)) } });
  }

  async handle(m: ChatToHost): Promise<void> {
    switch (m.type) {
      case "handoffPrepare": return this.prepare(m);
      case "handoffUpdate": {
        if (m.addFiles) {
          const root = primaryFileFolder()?.uri;
          const picked = await vscode.window.showOpenDialog({ canSelectMany: true, canSelectFolders: false, defaultUri: root, openLabel: tr("Add to the Gemini package") });
          const files = (picked ?? []).filter((u) => u.scheme === "file").map((u) => u.fsPath);
          if (files.length) this.postPreview(await this.session.update(m.id, { addLarge: files }));
          return;
        }
        this.postPreview(await this.session.update(m.id, { level: m.level, mode: m.mode, toggle: m.toggle, unredact: m.unredact, newChat: m.newChat, slim: m.slim }));
        return;
      }
      case "handoffCopy": {
        const r = await this.session.copy(m.id);
        if (r) {
          this.panel.post({ type: "handoffSent", id: m.id, how: r.how, mac: process.platform === "darwin", followUp: r.followUp });
          const tokens = this.previewTokens.get(m.id) ?? r.tokens ?? 0;
          this.previewTokens.delete(m.id);
          try {
            (this.onCopied ?? this.panel.onCopied)?.(tokens);
          } catch { /* best-effort */ }
        }
        return;
      }
      case "handoffRecopy": {
        const ok = await this.session.recopy(m.id);
        if (ok) void vscode.window.setStatusBarMessage(tr("Gemini package copied again"), 2500);
        return;
      }
      case "handoffPreviewRaw": {
        const raw = this.session.getPackageText(m.id);
        if (!raw) return;
        const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: raw });
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: this.panel.viewColumn() });
        return;
      }
      case "handoffPaste": {
        const r = await this.session.paste(!!m.force);
        if (r.kind === "answer") {
          this.postAnswer(r.answer);
          try { (this.onAnswered ?? this.panel.onAnswered)?.(); } catch { /* best-effort */ }
        } else {
          this.panel.post({ type: "handoffNotice", kind: r.kind, id: r.kind === "foreign" ? r.id : undefined });
        }
        return;
      }
      case "handoffNeed":
        this.postPreview(await this.session.prepareNeed(m.answerId));
        return;
      case "handoffApply":
        return this.apply(m.answerId, m.path);
      case "handoffApplyAll":
        return this.applyAll(m.answerId);
      case "handoffUndoAll":
        return this.undoAll(m.answerId);
      case "handoffNotebookStatus": {
        const res = getNotebookPackStatus();
        this.panel.post({ type: "handoffNotebookState", status: res.status, error: res.error });
        return;
      }
      case "handoffNotebookExport": {
        const res = await exportNotebookPackCommand(true);
        this.panel.post({ type: "handoffNotebookState", status: res.status, error: res.error });
        return;
      }
      case "handoffNotebookReveal": {
        const error = await revealNotebookPack();
        if (error) void vscode.window.showWarningMessage(error);
        return;
      }
      case "handoffToAgy": {
        const text = this.session.toAgyText(m.answerId, { brief: m.brief, intro: tr("Gemini (Web) handoff:"), updateAgents: m.updateAgents });
        if (text) this.panel.insertText(text);
        return;
      }
      case "handoffToAgyRaw": {
        if (typeof m.text === "string" && m.text.trim()) this.panel.insertText(m.text.trim() + "\n");
        return;
      }
      case "handoffSuggestAgents":
        return this.prepare({
          type: "handoffPrepare",
          question: SUGGEST_AGENTS_QUESTION,
          mode: "edit",
          level: "normal",
        });
      case "handoffOpenExternal":
        await vscode.env.openExternal(vscode.Uri.parse(GEMINI_URL));
        return;
    }
  }

  private async prepare(m: Extract<ChatToHost, { type: "handoffPrepare" }>): Promise<void> {
    const ctx = liveEditorContext(this.panel.editorContext());
    const useSel = !!(m.extras?.selection && ctx?.selection);
    let question = (m.question ?? "").trim();
    if (!question && !useSel && !m.mirror) {
      question = (await vscode.window.showInputBox({ title: "Levity Relay", prompt: tr("What should Gemini answer? Levity adds the project context.") }))?.trim() ?? "";
      if (!question) return;
    }
    this.allowProblems = m.extras ? m.extras.problems !== false : true;
    const preview = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: tr("Preparing the Gemini package…") },
      () => this.session.prepare({
        question,
        selection: useSel ? { abs: ctx!.path, startLine: ctx!.selection!.startLine, endLine: ctx!.selection!.endLine, text: ctx!.selection!.text, lang: ctx!.languageId } : undefined,
        openFile: m.extras?.file && ctx ? ctx.path : undefined,
        mentions: (m.mentions ?? []).map((x) => x.path).filter((p) => typeof p === "string"),
        chatContext: typeof m.chatContext === "string" && m.chatContext.trim() ? m.chatContext : undefined,
        mirror: m.mirror,
        mode: m.mode,
        level: m.level,
        newChat: m.newChat,
        slim: m.slim ?? vscode.workspace.getConfiguration("levity").get<boolean>("gemini.slimHandoff", false),
      }),
    );
    this.postPreview(preview);
    // Schnellpfad (Shift+Klick): Vorschau nur überspringen, wenn 0 Secrets gefunden wurden und das Budget passt
    if (m.quickCopy && preview.findings.length === 0 && !preview.overBudget) {
      const r = await this.session.copy(preview.id);
      if (r) {
        this.panel.post({ type: "handoffSent", id: preview.id, how: r.how, mac: process.platform === "darwin", followUp: r.followUp });
        this.previewTokens.delete(preview.id);
        try { (this.onCopied ?? this.panel.onCopied)?.(preview.totalTokens); } catch { /* best-effort */ }
      }
    }
  }

  /** Änderung zeigen (Diff mit Übernehmen/Ablehnen); erst nach Bestätigung über WorkspaceEdit anwenden. */
  private async apply(answerId: string, rel: string): Promise<void> {
    const fail = (reason: string) => this.panel.post({ type: "handoffEditState", answerId, path: rel, state: "failed", reason });
    const first = await this.planFresh(answerId, rel);
    if (!first.plan || !first.abs) { fail(reasonText(first.reason ?? "nothing to change")); return; }
    const key = `handoff:${this.panel.uid}:${answerId}:${rel}`;
    const shown = first.plan;
    await this.diff.proposeSides(key, first.abs, shown.before ?? "", shown.after, tr("{0} – Gemini's suggested change", rel), this.panel.viewColumn(), (accept) => {
      this.diff.closeProposal(key);
      if (!accept) {
        this.markDecided(answerId, rel);
        this.panel.post({ type: "handoffEditState", answerId, path: rel, state: "rejected" });
        return;
      }
      void (async () => {
        // Seit der Anzeige geändert? Dann nicht blind anwenden.
        const now = await this.planFresh(answerId, rel);
        if (!now.plan || now.plan.before !== shown.before || now.plan.after !== shown.after) { fail(tr("the file changed in the meantime – review the diff again")); return; }
        const uri = vscode.Uri.file(now.abs!);
        const error = await this.write(answerId, rel, now.abs!, now.plan);
        if (error) { fail(error); return; }
        const targetCol = geminiTabOpen() ? this.panel.viewColumn() : vscode.ViewColumn.Beside;
        await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true, viewColumn: targetCol });
      })().catch((e) => fail(String((e as Error)?.message ?? e)));
    });
  }

  /** Geplante Änderung schreiben und speichern; Rückgabe = Fehlertext. Merkt sich den Stand davor für "Rückgängig". */
  private async write(answerId: string, rel: string, abs: string, plan: { isNew: boolean; after: string }): Promise<string | undefined> {
    const uri = vscode.Uri.file(abs);
    const key = `${answerId}\n${rel}`;
    const edit = new vscode.WorkspaceEdit();
    let before: string | undefined;
    if (plan.isNew) {
      edit.createFile(uri, { ignoreIfExists: false, contents: Buffer.from(plan.after, "utf8") });
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      before = doc.getText();
      edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(before.length)), plan.after);
    }
    if (!(await vscode.workspace.applyEdit(edit))) return tr("the change could not be applied");
    const doc = await vscode.workspace.openTextDocument(uri);
    while (this.undo.size >= 200) this.undo.delete(this.undo.keys().next().value!);
    this.undo.set(key, { abs, before, after: doc.getText() });
    if (doc.isDirty && !(await doc.save())) {
      this.unsaved.set(key, doc.getText());
      return tr("the change could not be saved");
    }
    // Formatieren beim Speichern gehört zur Änderung
    this.undo.set(key, { abs, before, after: doc.getText() });
    this.markDecided(answerId, rel);
    this.panel.post({ type: "handoffEditState", answerId, path: rel, state: "applied" });
    return undefined;
  }

  /** Übernommene Änderungen dieser Antwort zurücknehmen – nur Dateien, die seitdem niemand verändert hat. */
  private async undoAll(answerId: string): Promise<void> {
    const kept: string[] = [];
    for (const [key, u] of [...this.undo]) {
      if (!key.startsWith(`${answerId}\n`)) continue;
      const rel = key.slice(answerId.length + 1);
      try {
        const uri = vscode.Uri.file(u.abs);
        const doc = await vscode.workspace.openTextDocument(uri);
        if (doc.getText() !== u.after) { kept.push(rel); continue; }
        if (u.before === undefined) {
          await vscode.workspace.fs.delete(uri, { useTrash: true });
        } else {
          const edit = new vscode.WorkspaceEdit();
          edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), u.before);
          if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) { kept.push(rel); continue; }
        }
        this.undo.delete(key);
        this.unsaved.delete(key);
        this.decidedEdits.get(answerId)?.delete(rel);
        this.panel.post({ type: "handoffEditState", answerId, path: rel, state: "undone" });
      } catch {
        kept.push(rel);
      }
    }
    if (kept.length) void vscode.window.showWarningMessage(tr("Not undone, because these files changed in the meantime: {0}", kept.join(", ")));
  }

  /** Alle noch offenen Änderungen frisch gegen den aktuellen Stand planen, anwenden und speichern. Der Klick ist die Zustimmung. */
  private async applyAll(answerId: string): Promise<void> {
    const decided = this.decidedEdits.get(answerId);
    const rels = this.session.applicablePaths(answerId).filter((rel) => !decided?.has(rel));
    if (!rels.length) {
      void vscode.window.showInformationMessage(tr("No suggested changes are left to apply."));
      return;
    }
    for (const rel of rels) {
      const fail = (reason: string) => this.panel.post({ type: "handoffEditState", answerId, path: rel, state: "failed", reason });
      try {
        // Letztes Mal eingefügt, aber nicht gespeichert: nicht noch einmal einfügen
        const key = `${answerId}\n${rel}`;
        const waiting = this.unsaved.get(key);
        const root = primaryFileFolder()?.uri.fsPath;
        if (waiting !== undefined && root) {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.resolve(root, ...rel.split("/"))));
          if (doc.getText() === waiting) {
            if (doc.isDirty && !(await doc.save())) { fail(tr("the change could not be saved")); continue; }
            this.unsaved.delete(key);
            this.markDecided(answerId, rel);
            this.panel.post({ type: "handoffEditState", answerId, path: rel, state: "applied" });
            continue;
          }
          this.unsaved.delete(key);
        }
        const now = await this.planFresh(answerId, rel);
        if (now.newlyRejected) {
          fail(tr("the file changed in the meantime – review the diff again"));
          continue;
        }
        if (!now.plan || !now.abs || now.plan.applied === 0) {
          fail(reasonText(now.reason ?? "nothing to change"));
          continue;
        }
        const error = await this.write(answerId, rel, now.abs, now.plan);
        if (error) fail(error);
      } catch (e) {
        fail(String((e as Error)?.message ?? e));
      }
    }
  }
}
