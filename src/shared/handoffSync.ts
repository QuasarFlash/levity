// Abgleich zwischen Levity-Chat und Gemini (Web): Was fehlt wem, und was ist der nächste Schritt?
// Levity sieht die Gemini-Seite nicht. "Gesendet" heißt deshalb: Paket kopiert.
import type { HandoffAnswerView, HandoffPreview } from "./protocol";

export interface SyncItem {
  kind: string;
  id?: string;
  text?: string;
  set?: { files: ReadonlyArray<{ rel: string }> };
  undone?: ReadonlyArray<string>;
  preview?: Pick<HandoffPreview, "parts" | "needRound" | "isMirror">;
  sent?: unknown;
  /** Übergabe abgebrochen. */
  dismissed?: boolean;
  /** Eingefügte Antwort zurückgenommen. */
  discarded?: boolean;
  answer?: Pick<HandoffAnswerView, "answerId" | "edits" | "needs"> & Partial<Pick<HandoffAnswerView, "status">>;
  edits?: Readonly<Record<string, { state: "applied" | "rejected" | "failed" | "undone" }>>;
  /** Übernommene Änderungen, von denen der Agent schon weiß. */
  told?: ReadonlyArray<string>;
}

export interface Pending { files: number; turns: number }

export type HandoffStep =
  | { step: "paste" }
  | { step: "review"; answerId: string; paths: string[] }
  | { step: "needs"; answerId: string; count: number }
  | { step: "update" }
  | { step: "synced" };

export type HandoffSync = HandoffStep & {
  /** Letztes gesendetes Paket (zum Ausblenden der Leiste bis zur nächsten Übergabe). */
  sentId: string;
  pending: Pending;
};

function pendingIn(items: ReadonlyArray<SyncItem>, from: number, to = items.length): Pending {
  const files = new Set<string>();
  let turns = 0;
  for (let i = from; i < to; i++) {
    const it = items[i];
    if (it.kind === "user" && it.text?.trim()) turns += 1;
    if (it.kind === "changes") {
      // Rückgängig Gemachtes zählt weiter: Eine frühere Änderung kann Gemini schon kennen
      for (const f of it.set?.files ?? []) files.add(f.rel);
    }
  }
  return { files: files.size, turns };
}

/** Hat das Paket den Stand aus Levity wirklich enthalten (nicht abgewählt, nicht gekürzt)? */
function carriesUpdate(p: NonNullable<SyncItem["preview"]>): boolean {
  const mirror = p.parts.filter((x) => x.key.startsWith("mirror:"));
  if (!mirror.some((x) => !x.excluded && !x.dropped)) return false;
  return !mirror.some((x) => (x.key === "mirror:changes" || x.key === "mirror:summary") && (x.excluded || x.dropped));
}

/**
 * Ab welchem Eintrag fehlt Gemini etwas? Nur wirklich kopierte Pakete zählen, und die Grenze liegt beim
 * Paket selbst: Was der Agent danach getan hat, fehlt auch dann, wenn später eine Antwort eingefügt wurde.
 */
export function syncStart(items: ReadonlyArray<SyncItem>): { index: number; first: boolean } {
  let index = 0;
  let first = true;
  items.forEach((it, i) => {
    if (it.kind !== "handoff" || !it.sent || it.dismissed || !it.preview) return;
    const missing = pendingIn(items, index, i);
    const nothingMissing = first ? missing.files === 0 : missing.files === 0 && missing.turns === 0;
    first = false;
    if (carriesUpdate(it.preview) || nothingMissing) index = i + 1;
  });
  return { index, first };
}

/** Stand und genau ein nächster Schritt; undefined, solange noch nichts an Gemini ging. */
export function handoffSync(items: ReadonlyArray<SyncItem>): HandoffSync | undefined {
  let sentAt = -1;
  let answerAt = -1;
  items.forEach((it, i) => {
    if (it.kind === "handoff" && it.sent && !it.dismissed) sentAt = i;
    if (it.kind === "handoffAnswer" && !it.discarded && it.answer?.status !== "incomplete") answerAt = i;
  });
  if (sentAt < 0) return undefined;
  const base = { sentId: items[sentAt].id ?? String(sentAt), pending: pendingIn(items, syncStart(items).index) };
  if (answerAt < sentAt) return { ...base, step: "paste" };
  const { answer, edits } = items[answerAt];
  const paths = [...new Set((answer?.edits ?? []).filter((e) => e.ok).map((e) => e.path))]
    .filter((p) => edits?.[p]?.state !== "applied" && edits?.[p]?.state !== "rejected");
  if (answer && paths.length) return { ...base, step: "review", answerId: answer.answerId, paths };
  if (answer?.needs.length) return { ...base, step: "needs", answerId: answer.answerId, count: answer.needs.length };
  return { ...base, step: base.pending.files || base.pending.turns ? "update" : "synced" };
}

/** Von Gemini übernommene Dateien, die der Agent noch nicht mitbekommen hat. */
export function untoldEdits(items: ReadonlyArray<SyncItem>): string[] {
  const out = new Set<string>();
  for (const it of items) {
    if (it.kind !== "handoffAnswer") continue;
    for (const [path, e] of Object.entries(it.edits ?? {})) if (e.state === "applied" && !it.told?.includes(path)) out.add(path);
  }
  return [...out];
}

/** Hinweis für den Agenten, der mit der nächsten Nachricht mitgeht. */
export function geminiEditsNote(paths: ReadonlyArray<string>): string {
  const shown = paths.slice(0, 30);
  const rest = paths.length - shown.length;
  return "Note from Levity: since your last answer the user applied changes suggested by Gemini (Web) to these files. "
    + "They are already in the working tree. Re-read them before editing and do not apply them again:\n"
    + shown.map((p) => `- ${p}`).join("\n") + (rest > 0 ? `\n- … and ${rest} more` : "");
}
