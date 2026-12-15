// Gemini-Übergabe: wichtige Funktionen und Klassen einer Datei (über den Symbol-Provider des Editors),
// mit kurzem Zeitlimit und Zwischenspeicher nach Änderungszeit. Ohne vscode-Abhängigkeit.

/** Teilmenge von vscode.DocumentSymbol / SymbolInformation. */
export interface SymbolLike { name: string; kind: number; children?: SymbolLike[] }

// vscode.SymbolKind (Zahlenwerte sind Teil der stabilen API)
const KIND: Record<number, string> = { 1: "module", 2: "namespace", 4: "class", 5: "method", 8: "constructor", 9: "enum", 10: "interface", 11: "function", 22: "struct", 25: "type" };
const TOP = new Set([1, 2, 4, 9, 10, 11, 22, 25]);

/** Klassen, Funktionen, Schnittstellen … (Methoden als Klasse.methode), höchstens max Einträge. */
export function flattenSymbols(symbols: readonly SymbolLike[] | undefined, max = 30): string[] {
  const out: string[] = [];
  const visit = (list: readonly SymbolLike[], parent?: string) => {
    for (const s of list) {
      if (out.length >= max) return;
      if (!parent && TOP.has(s.kind)) out.push(`${KIND[s.kind]} ${s.name}`);
      else if (parent && (s.kind === 5 || s.kind === 11)) out.push(`${parent}.${s.name}`);
      if (s.children?.length && (s.kind === 4 || s.kind === 10 || s.kind === 22 || s.kind === 2 || s.kind === 1)) visit(s.children, s.kind === 1 || s.kind === 2 ? undefined : s.name);
    }
  };
  visit(symbols ?? []);
  return out;
}

export function withTimeout<T>(p: PromiseLike<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

export class SymbolCache {
  private cache = new Map<string, { mtimeMs: number; symbols: string[] }>();

  constructor(
    private readonly fetch: (abs: string) => PromiseLike<readonly SymbolLike[] | undefined>,
    private readonly mtime: (abs: string) => number | undefined,
    private readonly timeoutMs = 1500,
  ) {}

  async get(abs: string): Promise<string[]> {
    const m = this.mtime(abs);
    const hit = this.cache.get(abs);
    if (hit && m !== undefined && hit.mtimeMs === m) return hit.symbols;
    const symbols = flattenSymbols(await withTimeout(this.fetch(abs), this.timeoutMs, undefined));
    if (m !== undefined && symbols.length) this.cache.set(abs, { mtimeMs: m, symbols });
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    return symbols;
  }
}
