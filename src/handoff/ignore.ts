// Gemini-Übergabe: welche Dateien nie in ein Paket gehören (Abhängigkeiten, Build-Ausgaben, Lockfiles,
// Binärdateien, .gitignore). Ohne vscode-Abhängigkeit.
import path from "node:path";

/** Ordner, die nie mitgeschickt werden (Abhängigkeiten, Build-Ausgaben, Werkzeug-Caches). */
export const EXCLUDED_DIRS = new Set([
  ".git", "node_modules", "bower_components", "jspm_packages", "dist", "out", "build", ".next", ".nuxt", ".svelte-kit",
  ".output", "target", "obj", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".tox", "coverage", ".nyc_output", ".gradle", ".idea", ".vs", ".turbo", ".cache", ".parcel-cache", "vendor",
  ".vscode-test", ".terraform", "pods", "deriveddata", ".dart_tool",
]);

/** Lockfiles: viel Text, kein Nutzen für eine Frage. */
export const LOCKFILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock", "cargo.lock",
  "poetry.lock", "pipfile.lock", "uv.lock", "composer.lock", "gemfile.lock", "go.sum", "packages.lock.json",
  "flake.lock", "mix.lock", "pubspec.lock", "podfile.lock", "gradle.lockfile",
]);

const BINARY_EXT = new Set([
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "icns", "webp", "avif", "tif", "tiff", "psd", "ai", "heic",
  "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar", "jar", "war", "ear", "nupkg", "vsix", "apk", "ipa",
  "exe", "dll", "so", "dylib", "bin", "o", "a", "lib", "obj", "class", "pyc", "pyo", "pyd", "wasm", "node", "pdb",
  "woff", "woff2", "ttf", "otf", "eot", "mp3", "mp4", "m4a", "wav", "ogg", "oga", "flac", "mov", "avi", "mkv", "webm",
  "db", "sqlite", "sqlite3", "mdb", "iso", "dmg", "msi", "deb", "rpm", "xlsx", "xls", "docx", "doc", "pptx", "ppt",
  "odt", "ods", "blend", "fbx", "glb", "unitypackage", "min.js.map", "map",
]);

/** Dateiendung (klein, mehrteilig für .min.js.map). */
function ext(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".min.js.map")) return "min.js.map";
  const i = lower.lastIndexOf(".");
  return i > 0 ? lower.slice(i + 1) : "";
}

export function isBinaryName(name: string): boolean { return BINARY_EXT.has(ext(name)); }

/** Enthält der Inhalt Nullbytes (typisch für Binärdateien)? */
export function looksBinary(text: string): boolean { return text.slice(0, 8000).includes("\u0000"); }

/** Relativer Pfad (mit "/") in einem ausgeschlossenen Ordner, ein Lockfile oder binär? */
export function isExcludedPath(rel: string): boolean {
  const parts = rel.split("/").filter(Boolean);
  if (!parts.length) return true;
  if (parts.slice(0, -1).some((p) => EXCLUDED_DIRS.has(p.toLowerCase()))) return true;
  const name = parts[parts.length - 1];
  const lower = name.toLowerCase();
  if (lower === ".git") return true;
  return LOCKFILES.has(lower) || isBinaryName(name);
}

// ---------- .gitignore ----------

interface Rule { re: RegExp; negate: boolean; dirOnly: boolean; base: string; basename: boolean }

/** Glob aus .gitignore → regulärer Ausdruck (ohne Anker). */
function globToRegex(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const prevSlash = i === 0 || glob[i - 1] === "/";
        const nextSlash = glob[i + 2] === "/" || i + 2 === glob.length;
        if (prevSlash && nextSlash) {
          if (glob[i + 2] === "/") { out += "(?:.*/)?"; i += 2; } else { out += ".*"; i += 1; }
          continue;
        }
        out += "[^/]*"; i += 1; continue;
      }
      out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) { out += "\\["; continue; }
      let cls = glob.slice(i + 1, end).replace(/\\/g, "\\\\");
      if (cls.startsWith("!")) cls = "^" + cls.slice(1);
      out += `[${cls}]`;
      i = end;
    } else if (c === "\\" && i + 1 < glob.length) { out += "\\" + glob[++i]; }
    else out += /[.+^${}()|/]/.test(c) ? "\\" + c : c;
  }
  return out;
}

// Windows und macOS unterscheiden Groß-/Kleinschreibung nicht (Git dort auch nicht: core.ignorecase)
const FOLD_CASE = process.platform === "win32" || process.platform === "darwin";
const IGNORE_FLAGS = FOLD_CASE ? "i" : "";
const fold = (s: string) => (FOLD_CASE ? s.toLowerCase() : s);

/** Einfacher .gitignore-Abgleich (Negation, Ordner-Regeln, verankerte Muster, **, verschachtelte Dateien). */
export class GitIgnore {
  private rules: Rule[] = [];

  /** Inhalt einer .gitignore; base = Ordner der Datei relativ zur Wurzel ("" = Wurzel). */
  add(content: string, base = ""): void {
    for (let line of content.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      line = line.replace(/(?<!\\)\s+$/, "");
      if (!line) continue;
      let negate = false;
      if (line.startsWith("!")) { negate = true; line = line.slice(1); }
      else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
      let dirOnly = false;
      if (line.endsWith("/")) { dirOnly = true; line = line.slice(0, -1); }
      if (!line) continue;
      const anchored = line.includes("/");
      if (line.startsWith("/")) line = line.slice(1);
      const body = globToRegex(line);
      try {
        this.rules.push({ re: new RegExp(`^${body}$`, IGNORE_FLAGS), negate, dirOnly, base: base.replace(/\/+$/, ""), basename: !anchored });
      } catch { /* ignore invalid regex patterns from .gitignore (e.g. [z-a]) */ }
    }
  }

  get size(): number { return this.rules.length; }

  private match(rel: string, isDir: boolean): boolean | undefined {
    let result: boolean | undefined;
    for (const r of this.rules) {
      if (r.dirOnly && !isDir) continue;
      let sub = rel;
      if (r.base) {
        if (!fold(rel).startsWith(fold(r.base) + "/")) continue;
        sub = rel.slice(r.base.length + 1);
      }
      const target = r.basename ? sub.slice(sub.lastIndexOf("/") + 1) : sub;
      if (r.re.test(target)) result = !r.negate;
    }
    return result;
  }

  /** Ist der Pfad (relativ, mit "/") ignoriert? Ein ignorierter Ordner schließt alles darunter aus. */
  ignores(rel: string, isDir = false): boolean {
    const parts = rel.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      if (this.match(parts.slice(0, i).join("/"), true)) return true;
    }
    return !!this.match(parts.join("/"), isDir);
  }
}

/** Relativer Pfad mit "/" (oder undefined, wenn außerhalb der Wurzel). */
export function relInside(root: string, abs: string): string | undefined {
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join("/");
}
