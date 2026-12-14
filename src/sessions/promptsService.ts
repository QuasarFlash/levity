// Domänen-Service für die gespeicherte Prompt-Bibliothek.
import * as vscode from "vscode";
import type { SavedPrompt } from "../shared/protocol";
import { tr } from "../l10n";

const PROMPTS_KEY = "levity.savedPrompts";

export class PromptLibraryService {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly onUpdated: (list: SavedPrompt[]) => void,
  ) {}

  list(): SavedPrompt[] {
    return this.context.globalState.get<SavedPrompt[]>(PROMPTS_KEY, []);
  }

  private async store(list: SavedPrompt[]): Promise<void> {
    await this.context.globalState.update(PROMPTS_KEY, list);
    this.onUpdated(list);
  }

  async save(text: string): Promise<void> {
    const body = text.trim();
    if (!body) return;
    const name = await vscode.window.showInputBox({
      title: tr("Save prompt"),
      prompt: tr("Name for the saved prompt"),
      value: body.split(/\r?\n/)[0].slice(0, 40),
      validateInput: (v) => (v.trim() ? undefined : tr("Please enter a name.")),
    });
    if (!name?.trim()) return;
    const list = this.list().filter((p) => p.name !== name.trim());
    await this.store([...list, { id: `p${Date.now().toString(36)}`, name: name.trim(), text: body }].sort((a, b) => a.name.localeCompare(b.name)));
  }

  async remove(id: string): Promise<void> {
    const list = this.list();
    const hit = list.find((p) => p.id === id);
    if (!hit) return;
    const ok = tr("Delete");
    if (await vscode.window.showWarningMessage(tr("Delete the saved prompt \"{0}\"?", hit.name), { modal: true }, ok) !== ok) return;
    await this.store(list.filter((p) => p.id !== id));
  }
}
