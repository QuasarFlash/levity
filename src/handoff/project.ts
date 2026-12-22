// Gemini-Übergabe, Schicht 1 und 2: Projektkarte (gekürzter Ordnerbaum, Sprachen, Frameworks, Skripte,
// wichtige Symbole) und Projektwissen (AGENTS.md, sonst GEMINI.md, sonst Anfang der README).
// Liest nur; schreibt nichts ins Projekt. Ohne vscode-Abhängigkeit.
import fs from "node:fs";
import path from "node:path";
import { EXCLUDED_DIRS, GitIgnore, isExcludedPath } from "./ignore";
import { isSecretPath } from "./secrets";

export interface ProjectFile { rel: string; size: number; mtimeMs: number }

export interface ProjectScan {
  files: ProjectFile[];
  /** Mehr Dateien als das Limit: der Baum ist unvollständig. */
  truncated: boolean;
  ignore: GitIgnore;
}

const MAX_FILES = 4000;
const MAX_DEPTH = 12;

const readSmall = (file: string, max = 256 * 1024): string | undefined => {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > max) return undefined;
    return fs.readFileSync(file, "utf8");
  } catch { return undefined; }
};

/**
 * Dateien des Projekts: ohne ausgeschlossene Ordner, Lockfiles, Binärdateien, Geheimnis-Dateien,
 * Symlinks und alles, was .gitignore ausschließt (auch verschachtelte .gitignore und .git/info/exclude).
 */
export function scanProject(root: string, maxFiles = MAX_FILES): ProjectScan {
  const ignore = new GitIgnore();
  const top = readSmall(path.join(root, ".gitignore"));
  if (top) ignore.add(top);
  const exclude = readSmall(path.join(root, ".git", "info", "exclude"));
  if (exclude) ignore.add(exclude);
  const files: ProjectFile[] = [];
  let truncated = false;
  const walk = (dir: string, rel: string, depth: number) => {
    if (files.length >= maxFiles) { truncated = true; return; }
    if (rel) {
      const nested = readSmall(path.join(dir, ".gitignore"));
      if (nested) ignore.add(nested, rel);
    }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= maxFiles) { truncated = true; return; }
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue; // Symlinks nie folgen (könnten aus dem Projekt hinausführen)
      if (e.isDirectory()) {
        if (EXCLUDED_DIRS.has(e.name) || depth >= MAX_DEPTH || ignore.ignores(childRel, true)) continue;
        walk(path.join(dir, e.name), childRel, depth + 1);
      } else if (e.isFile()) {
        if (isExcludedPath(childRel) || isSecretPath(childRel) || ignore.ignores(childRel, false)) continue;
        try {
          const st = fs.statSync(path.join(dir, e.name));
          files.push({ rel: childRel, size: st.size, mtimeMs: st.mtimeMs });
        } catch { /* gerade gelöscht */ }
      }
    }
  };
  walk(root, "", 0);
  return { files, truncated, ignore };
}

/** Gekürzter Ordnerbaum: Ordner zuerst, je Ordner höchstens `perDir` Einträge, Tiefe begrenzt. */
export function renderTree(files: ProjectFile[], maxDepth = 3, perDir = 12, maxLines = 120): string {
  interface Node { dirs: Map<string, Node>; files: string[]; count: number }
  const rootNode: Node = { dirs: new Map(), files: [], count: 0 };
  for (const f of files) {
    const parts = f.rel.split("/");
    let n = rootNode;
    n.count++;
    for (const p of parts.slice(0, -1)) {
      let c = n.dirs.get(p);
      if (!c) { c = { dirs: new Map(), files: [], count: 0 }; n.dirs.set(p, c); }
      c.count++;
      n = c;
    }
    n.files.push(parts[parts.length - 1]);
  }
  const lines: string[] = [];
  const visit = (n: Node, indent: string, depth: number) => {
    const dirs = [...n.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const entries: Array<[string, Node | null]> = [...dirs, ...n.files.sort().map((f) => [f, null] as [string, null])];
    let shown = 0;
    for (const [name, child] of entries) {
      if (lines.length >= maxLines) return;
      if (shown >= perDir) { lines.push(`${indent}… ${entries.length - shown} more`); return; }
      shown++;
      if (child) {
        if (depth + 1 >= maxDepth) lines.push(`${indent}${name}/ (${child.count} files)`);
        else { lines.push(`${indent}${name}/`); visit(child, indent + "  ", depth + 1); }
      } else lines.push(`${indent}${name}`);
    }
  };
  visit(rootNode, "", 0);
  if (lines.length >= maxLines) lines.push("…");
  return lines.join("\n");
}

const LANGUAGES: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript (TSX)", mts: "TypeScript", cts: "TypeScript", js: "JavaScript", jsx: "JavaScript (JSX)",
  mjs: "JavaScript", cjs: "JavaScript", py: "Python", cs: "C#", go: "Go", rs: "Rust", java: "Java", kt: "Kotlin", kts: "Kotlin",
  rb: "Ruby", php: "PHP", swift: "Swift", c: "C", h: "C/C++ header", cpp: "C++", cc: "C++", hpp: "C++", vue: "Vue",
  svelte: "Svelte", dart: "Dart", scala: "Scala", sh: "Shell", ps1: "PowerShell", sql: "SQL", html: "HTML", css: "CSS",
  scss: "SCSS", lua: "Lua", r: "R", ex: "Elixir", exs: "Elixir", fs: "F#", vb: "Visual Basic", m: "Objective-C",
};

export function languageOf(rel: string): string | undefined {
  const e = rel.slice(rel.lastIndexOf(".") + 1).toLowerCase();
  return LANGUAGES[e];
}

/** Sprachen nach Anzahl der Dateien (höchstens sechs). */
export function languages(files: ProjectFile[]): string[] {
  const count = new Map<string, number>();
  for (const f of files) {
    const l = languageOf(f.rel);
    if (l) count.set(l, (count.get(l) ?? 0) + 1);
  }
  const total = [...count.values()].reduce((a, b) => a + b, 0) || 1;
  return [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([l, n]) => `${l} (${Math.round((n / total) * 100)}%)`);
}

const FRAMEWORKS: Record<string, string> = {
  react: "React", next: "Next.js", vue: "Vue", nuxt: "Nuxt", svelte: "Svelte", "@sveltejs/kit": "SvelteKit", "@angular/core": "Angular",
  express: "Express", fastify: "Fastify", "@nestjs/core": "NestJS", electron: "Electron", vite: "Vite", webpack: "webpack",
  esbuild: "esbuild", jest: "Jest", vitest: "Vitest", mocha: "Mocha", typescript: "TypeScript", tailwindcss: "Tailwind CSS",
  prisma: "Prisma", "react-native": "React Native", "@playwright/test": "Playwright", astro: "Astro", "solid-js": "Solid",
  django: "Django", flask: "Flask", fastapi: "FastAPI", pytest: "pytest", numpy: "NumPy", pandas: "pandas", torch: "PyTorch",
  tensorflow: "TensorFlow", sqlalchemy: "SQLAlchemy", pydantic: "Pydantic", streamlit: "Streamlit",
};

export interface Manifest { file: string; lines: string[] }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function packageJson(text: string): string[] {
  let j: Record<string, any>;
  try { j = JSON.parse(text); } catch { return ["(unreadable JSON)"]; }
  const out: string[] = [];
  if (j.name) out.push(`name: ${j.name}${j.version ? ` ${j.version}` : ""}`);
  if (j.engines?.vscode) out.push(`VS Code extension (engines.vscode ${j.engines.vscode})`);
  const deps = { ...(j.dependencies ?? {}), ...(j.devDependencies ?? {}), ...(j.peerDependencies ?? {}) } as Record<string, string>;
  const fw = Object.keys(deps).filter((d) => FRAMEWORKS[d]).map((d) => `${FRAMEWORKS[d]} ${deps[d]}`);
  if (fw.length) out.push(`frameworks/tools: ${fw.join(", ")}`);
  const scripts = Object.entries((j.scripts ?? {}) as Record<string, string>);
  if (scripts.length) out.push(`scripts: ${scripts.slice(0, 15).map(([k, v]) => `${k} = ${clip(String(v), 80)}`).join("; ")}`);
  return out;
}

function pyproject(text: string): string[] {
  const out: string[] = [];
  const name = /^\s*name\s*=\s*["']([^"']+)/m.exec(text);
  if (name) out.push(`name: ${name[1]}`);
  const py = /requires-python\s*=\s*["']([^"']+)/.exec(text);
  if (py) out.push(`python: ${py[1]}`);
  const names = new Set<string>();
  const deps = /dependencies\s*=\s*\[([\s\S]*?)\]/.exec(text);
  if (deps) for (const m of deps[1].matchAll(/["']([A-Za-z0-9_.-]+)/g)) names.add(m[1].toLowerCase());
  const poetry = /\[tool\.poetry\.dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(text);
  if (poetry) for (const m of poetry[1].matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)) names.add(m[1].toLowerCase());
  names.delete("python");
  const fw = [...names].filter((n) => FRAMEWORKS[n]).map((n) => FRAMEWORKS[n]);
  if (fw.length) out.push(`frameworks/tools: ${fw.join(", ")}`);
  if (names.size) out.push(`dependencies: ${clip([...names].slice(0, 30).join(", "), 400)}`);
  const scripts = /\[project\.scripts\]([\s\S]*?)(?:\n\[|$)/.exec(text);
  if (scripts) out.push(`scripts: ${clip(scripts[1].trim().split(/\r?\n/).join("; "), 300)}`);
  return out;
}

function requirements(text: string): string[] {
  const names = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("-"))
    .map((l) => l.split(/[<>=!~;\[ ]/)[0].toLowerCase()).filter(Boolean);
  const fw = names.filter((n) => FRAMEWORKS[n]).map((n) => FRAMEWORKS[n]);
  return [fw.length ? `frameworks/tools: ${fw.join(", ")}` : "", `packages: ${clip(names.slice(0, 30).join(", "), 400)}`].filter(Boolean);
}

function csproj(text: string): string[] {
  const out: string[] = [];
  const sdk = /<Project\s+Sdk="([^"]+)"/.exec(text);
  if (sdk) out.push(`SDK: ${sdk[1]}`);
  const tf = /<TargetFrameworks?>([^<]+)</.exec(text);
  if (tf) out.push(`target: ${tf[1]}`);
  const refs = [...text.matchAll(/<PackageReference\s+Include="([^"]+)"/g)].map((m) => m[1]);
  if (refs.length) out.push(`packages: ${clip(refs.slice(0, 30).join(", "), 400)}`);
  return out;
}

function cargo(text: string): string[] {
  const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(text);
  const deps = /\[dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(text);
  const names = deps ? [...deps[1].matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gm)].map((m) => m[1]) : [];
  return [name ? `name: ${name[1]}` : "", names.length ? `crates: ${clip(names.slice(0, 30).join(", "), 400)}` : ""].filter(Boolean);
}

function gomod(text: string): string[] {
  const mod = /^module\s+(\S+)/m.exec(text);
  const go = /^go\s+(\S+)/m.exec(text);
  const req = [...text.matchAll(/^\s*([a-z0-9.-]+\.[a-z]{2,}\/\S+)\s+v/gm)].map((m) => m[1]);
  return [mod ? `module: ${mod[1]}` : "", go ? `go: ${go[1]}` : "", req.length ? `requires: ${clip(req.slice(0, 20).join(", "), 400)}` : ""].filter(Boolean);
}

const MANIFESTS: Array<[RegExp, (t: string) => string[]]> = [
  [/(^|\/)package\.json$/, packageJson],
  [/(^|\/)pyproject\.toml$/, pyproject],
  [/(^|\/)requirements(-[a-z]+)?\.txt$/, requirements],
  [/\.(csproj|fsproj|vbproj)$/, csproj],
  [/(^|\/)Cargo\.toml$/, cargo],
  [/(^|\/)go\.mod$/, gomod],
];

/** Manifeste (flachste zuerst, höchstens sechs) zusammengefasst. */
export function manifests(root: string, files: ProjectFile[]): Manifest[] {
  const found = files.filter((f) => MANIFESTS.some(([re]) => re.test(f.rel)))
    .sort((a, b) => a.rel.split("/").length - b.rel.split("/").length || a.rel.localeCompare(b.rel))
    .slice(0, 6);
  const out: Manifest[] = [];
  for (const f of found) {
    const text = readSmall(path.join(root, f.rel));
    if (text === undefined) continue;
    const parse = MANIFESTS.find(([re]) => re.test(f.rel))![1];
    const lines = parse(text);
    if (lines.length) out.push({ file: f.rel, lines });
  }
  return out;
}

/** Projektkarte als Text. symbols: relativer Pfad → Namen wichtiger Funktionen/Klassen. */
export function renderProjectMap(root: string, scan: ProjectScan, symbols: ReadonlyMap<string, string[]> = new Map()): string {
  const parts: string[] = [];
  const name = path.basename(root);
  parts.push(`Project folder: ${name} (${scan.files.length}${scan.truncated ? "+" : ""} files)`);
  const langs = languages(scan.files);
  if (langs.length) parts.push(`Languages: ${langs.join(", ")}`);
  for (const m of manifests(root, scan.files)) parts.push(`${m.file}:\n${m.lines.map((l) => `  ${l}`).join("\n")}`);
  parts.push(`Folder tree (shortened):\n${renderTree(scan.files)}`);
  const sym = [...symbols.entries()].filter(([, s]) => s.length);
  if (sym.length) parts.push(`Important symbols:\n${sym.map(([rel, s]) => `  ${rel}: ${clip(s.join(", "), 300)}`).join("\n")}`);
  return parts.join("\n\n");
}

const KNOWLEDGE_FILES = ["AGENTS.md", "GEMINI.md"];
const README = /^readme(\.(md|markdown|rst|txt))?$/i;
/** Etwa eine Seite. */
export const KNOWLEDGE_CHARS = 3500;
/** Ab dieser Größe warnen wir, weil AGENTS.md / GEMINI.md in jeder Runde erneut Tokens kostet. */
export const KNOWLEDGE_WARN_TOKENS = 2000;

/** Focused prompt for Gemini (Web) to draft a lean AGENTS.md via safe @@EDIT diff review. */
export const SUGGEST_AGENTS_QUESTION =
  "Create a concise AGENTS.md (< 100 lines) for this repository based on the project map and README. " +
  "Include only durable, verified facts: purpose, build/test/lint commands, top-level layout, hard rules/constraints, and key conventions. " +
  "Do not invent missing details or include a changelog/journal. Return it as a single @@EDIT for AGENTS.md with an empty @@SEARCH.";

/** Prüft, ob AGENTS.md oder GEMINI.md existiert und wie groß die volle Datei (geschätzte Tokens) ist. */
export function agentsFileStatus(root: string): { file?: string; tokens: number } {
  const file = KNOWLEDGE_FILES.find((f) => {
    const full = path.join(root, f);
    try { return fs.existsSync(full) && !fs.lstatSync(full).isSymbolicLink(); } catch { return false; }
  });
  if (!file) return { tokens: 0 };
  const text = readSmall(path.join(root, file), 2 * 1024 * 1024);
  if (!text?.trim()) return { file, tokens: 0 };
  return { file, tokens: Math.ceil(text.length / 4) };
}

/** Projektwissen: AGENTS.md, sonst GEMINI.md, sonst Anfang der README – gekürzt auf etwa eine Seite. */
export function projectKnowledge(root: string): { file: string; text: string; truncated: boolean } | undefined {
  let file: string | undefined = KNOWLEDGE_FILES.find((f) => fs.existsSync(path.join(root, f)));
  if (!file) {
    try { file = fs.readdirSync(root).find((f) => README.test(f)); } catch { file = undefined; }
  }
  if (!file) return undefined;
  const full = path.join(root, file);
  try { if (fs.lstatSync(full).isSymbolicLink()) return undefined; } catch { return undefined; }
  const text = readSmall(full, 2 * 1024 * 1024);
  if (!text?.trim()) return undefined;
  if (text.length <= KNOWLEDGE_CHARS) return { file, text: text.trim(), truncated: false };
  const cut = text.lastIndexOf("\n", KNOWLEDGE_CHARS);
  return { file, text: text.slice(0, cut > KNOWLEDGE_CHARS / 2 ? cut : KNOWLEDGE_CHARS).trimEnd(), truncated: true };
}

// ---------- direkte Importe (eine Ebene) ----------

const TS_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"];

/** Projektdateien, die eine Datei direkt importiert (nur relative bzw. projektinterne Importe). */
export function directImports(rel: string, content: string, exists: (rel: string) => boolean, max = 10): string[] {
  const dir = path.posix.dirname(rel);
  const out: string[] = [];
  const add = (r: string | undefined) => { if (r && r !== rel && !out.includes(r) && out.length < max) out.push(r); };
  const norm = (p: string) => {
    const n = path.posix.normalize(p);
    return n.startsWith("../") || n === ".." || path.posix.isAbsolute(n) ? undefined : n.replace(/^\.\//, "");
  };
  const lower = rel.toLowerCase();
  if (/\.(m|c)?[jt]sx?$|\.vue$|\.svelte$/.test(lower)) {
    const specs = new Set<string>();
    for (const m of content.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\sfrom\s+)?["']([^"']+)["']/g)) specs.add(m[1]);
    for (const m of content.matchAll(/\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.add(m[1]);
    for (const spec of specs) {
      if (!spec.startsWith(".")) continue;
      const base = norm(path.posix.join(dir, spec));
      if (!base) continue;
      const stem = base.replace(/\.(m|c)?js$/, "");
      const cands = [base, ...TS_EXT.map((e) => stem + e), ...TS_EXT.map((e) => `${base}/index${e}`)];
      add(cands.find((c) => exists(c)));
    }
  } else if (lower.endsWith(".py")) {
    for (const m of content.matchAll(/^\s*from\s+(\.*)([A-Za-z0-9_.]*)\s+import\s+([A-Za-z0-9_., ()]+)/gm)) {
      const dots = m[1].length;
      const mod = m[2].replace(/\./g, "/");
      const bases = dots ? [norm(path.posix.join(dir, ...Array(dots - 1).fill(".."), mod))] : [mod, `src/${mod}`, norm(path.posix.join(dir, mod))];
      for (const b of bases) {
        if (b === undefined) continue;
        if (!mod) {
          // from . import name → name.py im Ordner (sonst das Paket selbst)
          const names = m[3].split(",").map((s) => s.replace(/[()\s]/g, "").split(/\s+as\s+/)[0]).filter(Boolean);
          const hits = names.map((n) => norm(path.posix.join(b || ".", `${n}.py`))).filter((c): c is string => !!c && exists(c));
          if (hits.length) { hits.forEach(add); break; }
        }
        const hit = [`${b}.py`, `${b}/__init__.py`].map((c) => c.replace(/^\//, "")).find((c) => exists(c));
        if (hit) { add(hit); break; }
      }
    }
    for (const m of content.matchAll(/^\s*import\s+([A-Za-z0-9_.]+)/gm)) {
      const mod = m[1].replace(/\./g, "/");
      add([`${mod}.py`, `${mod}/__init__.py`, `src/${mod}.py`].find((c) => exists(c)));
    }
  }
  return out;
}
