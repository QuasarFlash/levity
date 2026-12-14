// Volltextsuche über den Inhalt der Sitzungen (agy's Transcripts im brain-Ordner), nicht nur über die Titel.
// Asynchrone Streaming-Variante (`searchSessionsAsync`) blockiert den Extension Host nicht und unterstützt Abbruchsignale.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { isValidSessionId } from "../util/security";

export interface SearchHit { sessionId: string; snippet: string }

const MAX_BYTES = 8 * 1024 * 1024;
const RADIUS = 48;

/** Ausschnitt um die Fundstelle, Zeilenumbrüche zu Leerzeichen. */
export function snippetAround(text: string, idx: number, len: number): string {
  // wenig Text davor, damit der Treffer auch in der schmalen Seitenleiste sichtbar bleibt
  const from = Math.max(0, idx - Math.round(RADIUS / 2));
  const to = Math.min(text.length, idx + len + RADIUS);
  return `${from > 0 ? "…" : ""}${text.slice(from, to).replace(/\s+/g, " ").trim()}${to < text.length ? "…" : ""}`;
}

function matchLine(line: string, qLower: string): string | undefined {
  if (!line.trim() || !line.toLowerCase().includes(qLower)) return undefined; // schnelle Vorprüfung
  let o: { type?: unknown; content?: unknown };
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object") return undefined;
    o = parsed as { type?: unknown; content?: unknown };
  } catch {
    return undefined;
  }
  if (o.type !== "USER_INPUT" && o.type !== "PLANNER_RESPONSE") return undefined;
  const text = typeof o.content === "string" ? o.content.replace(/<\/?USER_REQUEST>/g, "") : "";
  const i = text.toLowerCase().indexOf(qLower);
  return i >= 0 ? snippetAround(text, i, qLower.length) : undefined;
}

/** Erste Fundstelle in Nutzer- und Agententexten einer Transcript-Datei. */
export function searchTranscript(jsonl: string, query: string): string | undefined {
  const q = query.toLowerCase();
  for (const line of jsonl.split("\n")) {
    const hit = matchLine(line, q);
    if (hit) return hit;
  }
  return undefined;
}

async function searchFileAsync(file: string, qLower: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size === 0) return undefined;
  } catch {
    return undefined;
  }
  if (signal?.aborted) return undefined;
  const stream = fs.createReadStream(file, { encoding: "utf8", start: 0, end: MAX_BYTES - 1 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const onAbort = () => { rl.close(); stream.destroy(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const line of rl) {
      if (signal?.aborted) return undefined;
      const hit = matchLine(line, qLower);
      if (hit) return hit;
    }
  } catch {
    return undefined;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    rl.close();
    stream.destroy();
  }
  return undefined;
}

/** Asynchrone, gestreamte Volltextsuche über Sitzungs-Transcripts mit Abbruchsignal (non-blocking). */
export async function searchSessionsAsync(
  brainRoot: string,
  sessionIds: string[],
  query: string,
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<SearchHit[]> {
  const q = query.trim();
  if (q.length < 3 || opts.signal?.aborted) return [];
  const qLower = q.toLowerCase();
  const limit = opts.limit ?? 50;
  const hits: SearchHit[] = [];
  for (const id of sessionIds) {
    if (opts.signal?.aborted || hits.length >= limit) break;
    if (!isValidSessionId(id)) continue;
    const file = path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
    const snippet = await searchFileAsync(file, qLower, opts.signal);
    if (snippet) hits.push({ sessionId: id, snippet });
  }
  return hits;
}

/** Synchrone Variante (z. B. für kompakte Unit-Tests). */
export function searchSessions(brainRoot: string, sessionIds: string[], query: string, limit = 50): SearchHit[] {
  const q = query.trim();
  if (q.length < 3) return [];
  const hits: SearchHit[] = [];
  for (const id of sessionIds) {
    if (hits.length >= limit) break;
    if (!isValidSessionId(id)) continue;
    const file = path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
    let text: string;
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_BYTES) {
        const buf = Buffer.alloc(MAX_BYTES);
        const fd = fs.openSync(file, "r");
        try { fs.readSync(fd, buf, 0, MAX_BYTES, 0); } finally { fs.closeSync(fd); }
        text = buf.toString("utf8");
      } else text = fs.readFileSync(file, "utf8");
    } catch { continue; }
    const snippet = searchTranscript(text, q);
    if (snippet) hits.push({ sessionId: id, snippet });
  }
  return hits;
}
