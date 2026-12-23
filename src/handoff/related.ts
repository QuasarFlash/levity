// Gemini-Übergabe: Welche Projektdateien passen zur Frage? Rein lokal über Wörter im Pfad und im Inhalt,
// ohne KI und ohne Index. Damit ein Paket auch ohne offene Datei schon Code enthält. Ohne vscode-Abhängigkeit.
import { languageOf, type ProjectFile } from "./project";

const MAX_SCAN_FILES = 800;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 120 * 1024;
const TEST_FILE = /(^|\/)(tests?|__tests__|spec|fixtures?|examples?)\/|[._-](test|spec)\.[a-z]+$/i;

/** Wörter, die in Fragen ständig vorkommen und nichts über die Datei sagen. */
const STOP = new Set((
  "about after again all also always and any anything are because been before being both but can cannot could did does doing done "
  + "each else ever every everything explain file files find first fix for from get gets give good had has have help here how into "
  + "just keep know last like look looks made make makes many maybe more most much must need needs never new next not now off once one only open other our out over "
  + "please problem project really right same see seems should show since some something still such sure take tell than that the their them then there these "
  + "they thing this those through too two under until use used using very want was way well were what when where whether which while who why will with without work working works would write "
  + "wrong you your code change changes changed bug bugs error errors issue review plan test tests add return function class value true false null string number import export const "
  + "aber alle alles als also andere auch auf aus bei beim bitte brauche code damit dann das dass datei dateien dem den der des die dies diese dieser doch dort durch ein eine einem einen einer eines "
  + "erst etwas falsch fehler für ganz geht gibt haben hat hier ich immer ist jede jeder jetzt kann kannst kein keine können könnte machen macht mal man mehr mein meine mit muss müssen nach nicht nichts noch nur oder "
  + "ohne projekt schon sehr sein seine sich sie sind soll sollte sollten über und uns unser vom von vor wann warum was weil welche wenn werden wie wieder wieso will wir wird wo wurde zu zum zur zwei"
).split(" "));

/** Wortteile: camelCase, snake_case und Pfade getrennt, klein. */
const words = (s: string): string[] =>
  s.replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").toLowerCase().match(/\p{L}{3,}/gu) ?? [];

/** Grobe Grundform, damit "vouchers" auch voucher.ts und "expired" auch expires findet. */
const stem = (w: string): string => {
  const s = w.replace(/(ings?|ies|ied|ers?|ed|es|en|s|e|y)$/, "");
  return s.length >= 4 ? s : w;
};

/** Suchwörter einer Frage (Grundformen, ohne Füllwörter). */
export function questionTerms(question: string): string[] {
  return [...new Set(words(question).filter((w) => !STOP.has(w)).map(stem))].slice(0, 24);
}

/**
 * Bis zu `max` Quelldateien, die am besten zur Frage passen, die beste zuerst.
 * Seltene Wörter zählen mehr; ein Treffer im Dateinamen zählt mehr als einer im Inhalt.
 */
export function relatedFiles(question: string, files: readonly ProjectFile[], read: (rel: string) => string | undefined, max: number): string[] {
  const terms = questionTerms(question);
  if (!terms.length || max <= 0) return [];
  const lowerQuestion = question.toLowerCase();
  // Bei großen Projekten zuerst Dateien, deren Pfad passt, dann die zuletzt geänderten
  const pathHits = new Map<string, Set<string>>();
  const candidates = files.filter((f) => languageOf(f.rel) && f.size > 0 && f.size <= MAX_FILE_BYTES);
  for (const f of candidates) {
    const stems = new Set(words(f.rel).map(stem));
    pathHits.set(f.rel, new Set(terms.filter((t) => stems.has(t))));
  }
  const queue = [...candidates].sort((a, b) => pathHits.get(b.rel)!.size - pathHits.get(a.rel)!.size || b.mtimeMs - a.mtimeMs).slice(0, MAX_SCAN_FILES);

  const wanted = new Set(terms);
  const contentHits = new Map<string, Set<string>>();
  let bytes = 0;
  for (const f of queue) {
    if ((bytes += f.size) > MAX_SCAN_BYTES) break;
    const text = read(f.rel);
    if (!text) continue;
    const hits = new Set<string>();
    for (const w of words(text)) { const s = stem(w); if (wanted.has(s)) { hits.add(s); if (hits.size === wanted.size) break; } }
    contentHits.set(f.rel, hits);
  }
  const total = Math.max(1, contentHits.size);
  const weight = new Map(terms.map((t) => {
    const df = [...contentHits.values()].filter((h) => h.has(t)).length;
    return [t, Math.log(1 + total / (1 + df))] as const;
  }));

  const scored = queue.map((f) => {
    const inPath = pathHits.get(f.rel)!;
    const inText = contentHits.get(f.rel) ?? new Set<string>();
    const base = f.rel.slice(f.rel.lastIndexOf("/") + 1).toLowerCase();
    let score = 0;
    for (const t of terms) score += (inPath.has(t) ? 2.5 : 0) * weight.get(t)! + (inText.has(t) ? weight.get(t)! : 0);
    const named = lowerQuestion.includes(base);
    if (named) score += 20;
    else if (TEST_FILE.test(f.rel)) score *= 0.5;
    // Ein einziges Allerweltswort im Inhalt reicht nicht
    const enough = named || inPath.size > 0 || inText.size >= 2;
    return { rel: f.rel, score: enough ? score : 0 };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const best = scored[0]?.score ?? 0;
  return scored.filter((x) => x.score >= best * 0.45).slice(0, max).map((x) => x.rel);
}
