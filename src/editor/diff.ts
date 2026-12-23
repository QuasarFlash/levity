// Zeigt Dateiänderungen des Agenten in der Vergleichsansicht von VS Code (links vorher, rechts nachher).
// "vorher" und "nachher" werden als virtuelle Dokumente bereitgestellt – möglichst die ganze Datei,
// nicht nur der Ausschnitt, den agy mitschickt.
import * as vscode from "vscode";
import { baseName, normalizeAgyPath } from "../util/paths";
import { reconstruct, type Edit } from "./fullDiff";
import { tr } from "../l10n";

export const DIFF_SCHEME = "levity-diff";
/** Rechte Seite eines Vorschlags, über den noch entschieden wird (Knöpfe in der Titelleiste). */
export const PROPOSED_SCHEME = "levity-proposed";
/** Rechte Seite einer schon geschriebenen Änderung (Knopf „Rückgängig“ in der Titelleiste). */
export const APPLIED_SCHEME = "levity-applied";
/** Höchstens so viele virtuelle Dokumente behalten (die ältesten fallen weg). */
const MAX_DOCS = 200;

interface Proposal { key: string; leftKey: string; rightKey: string; decide: (accept: boolean) => void }
interface AppliedEntry { owner?: number; leftKey: string; rightKey: string; undo: () => Promise<boolean> }

export class DiffContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private contents = new Map<string, string>();
  private counter = 0;
  private proposals = new Map<string, Proposal>(); // rechte URI → Vorschlag
  private applied = new Map<string, AppliedEntry>(); // rechte URI → Rückgängig
  private readonly tabSub: vscode.Disposable;

  constructor() {
    this.tabSub = vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const tab of e.closed) {
        if (!(tab.input instanceof vscode.TabInputTextDiff)) continue;
        const modUri = tab.input.modified.toString();
        const app = this.applied.get(modUri);
        if (app) {
          this.applied.delete(modUri);
          this.contents.delete(app.leftKey);
          this.contents.delete(app.rightKey);
        }
      }
    });
  }

  dispose(): void {
    this.tabSub.dispose();
    this.proposals.clear();
    this.applied.clear();
    this.contents.clear();
  }

  /** Bereinigt alle Einträge eines geschlossenen Chat-Tabs (verhindert Closure-Leaks). */
  clearOwner(owner: number): void {
    for (const [uri, entry] of [...this.applied.entries()]) {
      if (entry.owner !== owner) continue;
      this.applied.delete(uri);
      this.contents.delete(entry.leftKey);
      this.contents.delete(entry.rightKey);
    }
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.query) ?? "";
  }

  private pinnedKeys(): Set<string> {
    const pinned = new Set<string>();
    for (const p of this.proposals.values()) { pinned.add(p.leftKey); pinned.add(p.rightKey); }
    for (const a of this.applied.values()) { pinned.add(a.leftKey); pinned.add(a.rightKey); }
    return pinned;
  }

  private put(text: string, fileName: string, scheme = DIFF_SCHEME): vscode.Uri {
    const key = String(++this.counter);
    this.contents.set(key, text);
    // Nur ungeschützte (nicht aktive Proposal-/Applied-) Einträge per FIFO verdrängen
    if (this.contents.size > MAX_DOCS) {
      const pinned = this.pinnedKeys();
      for (const k of this.contents.keys()) {
        if (this.contents.size <= MAX_DOCS) break;
        if (!pinned.has(k)) this.contents.delete(k);
      }
    }
    // Dateiname im Pfad, damit VS Code die Sprache (Syntaxfarben) erkennt
    return vscode.Uri.from({ scheme, path: "/" + fileName, query: key });
  }

  private async readDisk(file: string): Promise<string | undefined> {
    try { return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(file))); }
    catch { return undefined; }
  }

  /** Ganze Datei vorher/nachher; sonst nur die Ausschnitte. */
  private async sides(file: string, edits: Edit[], applied?: boolean): Promise<{ before: string; after: string }> {
    const full = reconstruct(await this.readDisk(file), edits, applied);
    if (full) return full;
    return { before: edits.map((e) => e.oldText ?? "").join("\n…\n"), after: edits.map((e) => e.newText).join("\n…\n") };
  }

  /** „Diff anzeigen“ im Chat. applied: Änderung ist schon auf der Platte (Werkzeug fertig). */
  async show(path: string, oldText: string | null | undefined, newText: string, applied?: boolean): Promise<void> {
    const file = normalizeAgyPath(path);
    const name = baseName(file);
    const { before, after } = await this.sides(file, [{ oldText, newText }], applied);
    await vscode.commands.executeCommand("vscode.diff", this.put(before, name), this.put(after, name), `${name} (Levity)`, { preview: true });
  }

  /**
   * agy möchte Dateien ändern: Vergleichsansicht je Datei öffnen, mit „Übernehmen“/„Ablehnen“ in der Titelleiste.
   * Wird in der Gruppe des Chats geöffnet – dort ist genug Platz für die Ansicht nebeneinander.
   */
  async propose(key: string, diffs: { path: string; oldText?: string | null; newText: string }[], viewColumn: vscode.ViewColumn | undefined, decide: (accept: boolean) => void): Promise<void> {
    const byFile = new Map<string, Edit[]>();
    for (const d of diffs) {
      const file = normalizeAgyPath(d.path);
      byFile.set(file, [...(byFile.get(file) ?? []), { oldText: d.oldText, newText: d.newText }]);
    }
    for (const [file, edits] of byFile) {
      const name = baseName(file);
      const { before, after } = await this.sides(file, edits, false);
      const left = this.put(before, name);
      const right = this.put(after, name, PROPOSED_SCHEME);
      this.proposals.set(right.toString(), { key, leftKey: left.query, rightKey: right.query, decide });
      await vscode.commands.executeCommand("vscode.diff", left, right,
        tr("{0} – Antigravity's proposed change", name), { preview: false, viewColumn });
    }
  }

  /**
   * Vorschlag mit fertigem Vorher/Nachher (z. B. Gemini-Übergabe): Vergleichsansicht mit
   * „Übernehmen“/„Ablehnen“ in der Titelleiste. Ein älterer Vorschlag mit demselben key wird vorher geschlossen.
   */
  async proposeSides(key: string, file: string, before: string, after: string, title: string, viewColumn: vscode.ViewColumn | undefined, decide: (accept: boolean) => void): Promise<void> {
    this.closeProposal(key);
    const name = baseName(file);
    const left = this.put(before, name);
    const right = this.put(after, name, PROPOSED_SCHEME);
    this.proposals.set(right.toString(), { key, leftKey: left.query, rightKey: right.query, decide });
    await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: false, viewColumn });
  }

  /**
   * Nach einer Antwort: geschriebene Änderung als ganze Datei vorher/nachher zeigen,
   * mit „Rückgängig“ in der Titelleiste. `undo` liefert true, wenn die Datei zurückgesetzt wurde.
   */
  async showApplied(file: string, before: string | null, after: string, viewColumn: vscode.ViewColumn | undefined, undo: () => Promise<boolean>, owner?: number): Promise<void> {
    const name = baseName(file);
    const left = this.put(before ?? "", name);
    const right = this.put(after, name, APPLIED_SCHEME);
    this.applied.set(right.toString(), { owner, leftKey: left.query, rightKey: right.query, undo });
    await vscode.commands.executeCommand("vscode.diff", left, right,
      tr("{0} – changed by Antigravity", name), { preview: false, preserveFocus: true, viewColumn });
  }

  /** Knopf „Rückgängig“: Datei zurücksetzen und den Vergleich schließen. */
  async undoApplied(uri: vscode.Uri | undefined): Promise<void> {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const target = uri?.scheme === APPLIED_SCHEME ? uri
      : input instanceof vscode.TabInputTextDiff && input.modified.scheme === APPLIED_SCHEME ? input.modified : undefined;
    const entry = target && this.applied.get(target.toString());
    if (!entry || !(await entry.undo())) return;
    this.applied.delete(target.toString());
    this.contents.delete(entry.leftKey);
    this.contents.delete(entry.rightKey);
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === target.toString());
    if (tabs.length) void vscode.window.tabGroups.close(tabs, true);
  }

  /** Knopf in der Titelleiste (oder Befehl): Entscheidung an den Chat weitergeben. */
  decide(uri: vscode.Uri | undefined, accept: boolean): void {
    const target = uri?.scheme === PROPOSED_SCHEME ? uri : this.activeProposalUri();
    const p = target && this.proposals.get(target.toString());
    if (p) p.decide(accept); // der Chat ruft danach closeProposal auf
  }

  private activeProposalUri(): vscode.Uri | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input instanceof vscode.TabInputTextDiff && input.modified.scheme === PROPOSED_SCHEME ? input.modified : undefined;
  }

  /** Vorschlag erledigt (im Chat oder im Editor entschieden): Tabs schließen. */
  closeProposal(key: string): void {
    const matched = [...this.proposals.entries()].filter(([, p]) => p.key === key);
    if (!matched.length) return;
    const uris = new Set<string>();
    for (const [u, p] of matched) {
      uris.add(u);
      this.proposals.delete(u);
      this.contents.delete(p.leftKey);
      this.contents.delete(p.rightKey);
    }
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputTextDiff && uris.has(t.input.modified.toString()));
    if (tabs.length) void vscode.window.tabGroups.close(tabs, true);
  }
}
