// Gemeinsame, plattformunabhängige Pfad-Helfer für Host und Webview (ohne node:/vscode-Abhängigkeit).

function safeDecodeUri(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Normalisiert gemischte agy-Pfade:
 * - `file:///C:/a%20b` → `C:/a b`
 * - `file:///home/user/a.ts` → `/home/user/a.ts` (POSIX-führender Slash bleibt erhalten!)
 * - `/C:/a/b` → `C:/a/b`
 * - literale `%`-Zeichen werfen keinen URIError.
 */
export function normalizeAgyPath(p: string): string {
  let s = p.trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, "");
    // file://localhost/path → /path
    if (/^localhost\//i.test(s)) s = s.slice("localhost".length);
    s = safeDecodeUri(s);
  }
  if (/^\/[A-Za-z]:[\\/]/.test(s)) s = s.slice(1);
  return s;
}

/** Slashes vereinheitlichen (`/`), Windows-Laufwerksbuchstaben erkennen. */
export function toPosixSlashes(p: string): string {
  return normalizeAgyPath(p).replace(/\\/g, "/");
}

/** Vergleichbarer Schlüssel (Case-Folding nur für Windows-Laufwerkspfade `C:/...`, nicht für POSIX). */
export function pathKey(p: string | undefined): string {
  if (!p) return "";
  let s = toPosixSlashes(p).replace(/\/+$/, "");
  if (/^[A-Za-z]:(?:\/|$)/.test(s)) s = s.toLowerCase();
  return s;
}

export function baseName(p: string): string {
  const s = toPosixSlashes(p).replace(/\/+$/, "");
  return s.slice(s.lastIndexOf("/") + 1) || s;
}

/** Prüft, ob ein Dateipfad auf ein Markdown-Dokument zeigt (für das Lese-Overlay im Chat). */
export function isMarkdownPath(p: string): boolean {
  const s = toPosixSlashes(p).replace(/[?#].*$/, "");
  return /\.(md|markdown|mdx)$/i.test(s);
}

/** Dekodiert den Pfad eines Markdown-Links (`%C3%9C` → `Ü`). URLs mit Schema und kodierte `#`/`?` bleiben unverändert. */
export function decodeFileHref(href: string): string {
  if (/^[a-z][a-z0-9+.-]+:/i.test(href)) return href;
  try { return decodeURI(href); } catch { return href; }
}

/** Zerlegt "file:///C:/a.ts#L12" bzw. "...#L12-L20" in Pfad + Zeile. */
export function parseFileLink(href: string): { path: string; line?: number } {
  const hashIdx = href.indexOf("#");
  const raw = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const hash = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";
  const m = hash ? /^L(\d+)/.exec(hash) : null;
  return { path: normalizeAgyPath(raw), line: m ? parseInt(m[1], 10) : undefined };
}

/** Kürzt einen Pfad im Basisordner auf den relativen Teil; sonst normalisiert. */
export function relativeToRoot(p: string, base: string): string {
  const s = toPosixSlashes(p);
  if (!base) return s;
  const b = toPosixSlashes(base).replace(/\/+$/, "");
  const win = /^[A-Za-z]:/.test(b);
  const hay = win ? s.toLowerCase() : s;
  const needle = win ? b.toLowerCase() : b;
  if (hay === needle) return ".";
  if (hay.startsWith(needle + "/")) return s.slice(b.length + 1);
  return s;
}

/** Ersetzt absolute Vorkommen des Basisordners in einem Text durch relative Pfade. */
export function replaceRootInText(text: string, base: string): string {
  if (!base || !text) return text;
  const b = toPosixSlashes(base).replace(/\/+$/, "");
  const variants = new Set([b, b.replace(/\//g, "\\"), "/" + b]);
  let out = text;
  for (const v of variants) {
    const esc = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(esc + "[\\\\/]", /^[A-Za-z]:/.test(b) ? "gi" : "g"), "");
  }
  return out;
}
