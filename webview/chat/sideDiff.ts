// Gegenüberstellung alt/neu für die Anzeige im Chat (wie in Claude Code): Zeilen-Diff, gepaarte
// Änderungszeilen mit Wort-Hervorhebung, Füllzeilen, eingeklappte unveränderte Abschnitte.
// Reine Logik ohne DOM (testbar).

export interface Seg { text: string; changed: boolean }
export interface Cell { kind: "ctx" | "del" | "add"; segs: Seg[] }
export type Row =
  | { type: "line"; left?: Cell; right?: Cell } // fehlende Seite = Füllzeile
  | { type: "skip"; count: number };            // eingeklappte unveränderte Zeilen

type Op = { op: "eq" | "del" | "add"; a?: string; b?: string };

const MAX_CELLS = 400_000;

/** Längste gemeinsame Teilfolge mit Prefix-/Suffix-Trimming → Folge aus eq/del/add. */
function lcsOps<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): { op: "eq" | "del" | "add"; i: number; j: number }[] {
  // Gemeinsamen Anfang und gemeinsames Ende vorab abspalten: reduziert N×M bei lokalen Edits drastisch
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && eq(a[start], b[start])) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && eq(a[endA], b[endB])) { endA--; endB--; }

  const out: { op: "eq" | "del" | "add"; i: number; j: number }[] = [];
  for (let p = 0; p < start; p++) out.push({ op: "eq", i: p, j: p });

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const n = midA.length, m = midB.length;
  if (n > 0 && m > 0) {
    if (n * m > MAX_CELLS) {
      for (let i = 0; i < n; i++) out.push({ op: "del", i: start + i, j: -1 });
      for (let j = 0; j < m; j++) out.push({ op: "add", i: -1, j: start + j });
    } else {
      const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        dp[i][j] = eq(midA[i], midB[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      let i = 0, j = 0;
      while (i < n && j < m) {
        if (eq(midA[i], midB[j])) { out.push({ op: "eq", i: start + i, j: start + j }); i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ op: "del", i: start + i, j: -1 }); i++; }
        else { out.push({ op: "add", i: -1, j: start + j }); j++; }
      }
      while (i < n) out.push({ op: "del", i: start + i++, j: -1 });
      while (j < m) out.push({ op: "add", i: -1, j: start + j++ });
    }
  } else {
    for (let i = 0; i < n; i++) out.push({ op: "del", i: start + i, j: -1 });
    for (let j = 0; j < m; j++) out.push({ op: "add", i: -1, j: start + j });
  }

  for (let s = 1; endA + s < a.length; s++) out.push({ op: "eq", i: endA + s, j: endB + s });
  return out;
}

const tokens = (s: string) => s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];

/** Wortweiser Vergleich zweier gepaarter Zeilen. */
export function wordDiff(a: string, b: string): { left: Seg[]; right: Seg[] } {
  const ta = tokens(a), tb = tokens(b);
  if (ta.length * tb.length > 40_000) return { left: [{ text: a, changed: true }], right: [{ text: b, changed: true }] };
  const ops = lcsOps(ta, tb, (x, y) => x === y);
  const left: Seg[] = [], right: Seg[] = [];
  const push = (arr: Seg[], text: string, changed: boolean) => {
    const last = arr[arr.length - 1];
    if (last && last.changed === changed) last.text += text; else arr.push({ text, changed });
  };
  for (const o of ops) {
    if (o.op === "eq") { push(left, ta[o.i], false); push(right, tb[o.j], false); }
    else if (o.op === "del") push(left, ta[o.i], true);
    else push(right, tb[o.j], true);
  }
  // Nur Leerraum als Änderung markiert? Nicht hervorheben.
  for (const s of [...left, ...right]) if (s.changed && !s.text.trim()) s.changed = false;
  return { left, right };
}

const plain = (text: string, changed = false): Seg[] => [{ text, changed }];

/**
 * @param context unveränderte Zeilen rund um Änderungen; längere Abschnitte werden eingeklappt
 */
export function sideBySide(oldText: string, newText: string, context = 3): { rows: Row[]; added: number; removed: number } {
  const split = (s: string) => { const l = s.replace(/\r\n/g, "\n").split("\n"); if (l.length > 1 && l[l.length - 1] === "") l.pop(); return l; };
  const a = oldText ? split(oldText) : [];
  const b = split(newText);
  const ops: Op[] = lcsOps(a, b, (x, y) => x === y).map((o) => ({ op: o.op, a: o.i >= 0 ? a[o.i] : undefined, b: o.j >= 0 ? b[o.j] : undefined }));

  const lines: Row[] = [];
  let added = 0, removed = 0;
  for (let k = 0; k < ops.length;) {
    if (ops[k].op === "eq") { lines.push({ type: "line", left: { kind: "ctx", segs: plain(ops[k].a!) }, right: { kind: "ctx", segs: plain(ops[k].b!) } }); k++; continue; }
    const dels: string[] = [], adds: string[] = [];
    while (k < ops.length && ops[k].op !== "eq") { if (ops[k].op === "del") dels.push(ops[k].a!); else adds.push(ops[k].b!); k++; }
    removed += dels.length; added += adds.length;
    for (let r = 0; r < Math.max(dels.length, adds.length); r++) {
      const d = dels[r], ad = adds[r];
      if (d !== undefined && ad !== undefined) {
        const w = wordDiff(d, ad);
        lines.push({ type: "line", left: { kind: "del", segs: w.left }, right: { kind: "add", segs: w.right } });
      } else if (d !== undefined) lines.push({ type: "line", left: { kind: "del", segs: plain(d) } });
      else lines.push({ type: "line", right: { kind: "add", segs: plain(ad!) } });
    }
  }

  // Unveränderte Abschnitte einklappen (Kontext rund um Änderungen bleibt sichtbar)
  const isCtx = (r: Row) => r.type === "line" && r.left?.kind === "ctx";
  const keep = lines.map((r) => !isCtx(r));
  lines.forEach((r, idx) => {
    if (isCtx(r)) return;
    for (let d = 1; d <= context; d++) { if (idx - d >= 0) keep[idx - d] = true; if (idx + d < lines.length) keep[idx + d] = true; }
  });
  const rows: Row[] = [];
  for (let idx = 0; idx < lines.length;) {
    if (keep[idx]) { rows.push(lines[idx++]); continue; }
    let n = 0;
    while (idx < lines.length && !keep[idx]) { n++; idx++; }
    if (n === 1) rows.push(lines[idx - 1]); else rows.push({ type: "skip", count: n });
  }
  return { rows, added, removed };
}
