// Skills: Ordner mit einer SKILL.md. agy hat dafür keinen eigenen Befehl – Levity kopiert sie selbst
// nach ~/.gemini/config/skills (alle Projekte) bzw. <Arbeitsbereich>/.agents/skills (nur dieses Projekt).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import type { SkillInfo } from "../shared/protocol";
import { parseFrontmatter } from "../agents/definitions";
import { hasLeadingDash, insideRoot } from "../util/security";

export function skillRoot(scope: SkillInfo["scope"], workspace: string | undefined, home = os.homedir()): string | undefined {
  if (scope === "global") return path.join(home, ".gemini", "config", "skills");
  return workspace ? path.join(workspace, ".agents", "skills") : undefined;
}

function readSkill(dir: string, scope: SkillInfo["scope"]): SkillInfo | undefined {
  const file = path.join(dir, "SKILL.md");
  let md: string;
  try { md = fs.readFileSync(file, "utf8"); } catch { return undefined; }
  const { data } = parseFrontmatter(md);
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return { name: str(data.name) || path.basename(dir), description: str(data.description) || undefined, path: file, scope };
}

/** Eigene Skills (ohne die aus Plugins): erst Arbeitsbereich, dann global. */
export function listSkills(workspace: string | undefined, home = os.homedir()): SkillInfo[] {
  const out: SkillInfo[] = [];
  for (const scope of ["workspace", "global"] as const) {
    const root = skillRoot(scope, workspace, home);
    if (!root) continue;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) if (e.isDirectory()) { const s = readSkill(path.join(root, e.name), scope); if (s) out.push(s); }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Skill-Ordner in `dir`: der Ordner selbst, sonst seine Unterordner mit SKILL.md (bzw. die in skills/). */
export function findSkillDirs(dir: string): string[] {
  if (fs.existsSync(path.join(dir, "SKILL.md"))) return [dir];
  for (const base of [dir, path.join(dir, "skills")]) {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    const found = entries.filter((e) => e.isDirectory() && fs.existsSync(path.join(base, e.name, "SKILL.md"))).map((e) => path.join(base, e.name));
    if (found.length) return found;
  }
  return [];
}

/** github.com/<owner>/<repo>[/tree/<branch>/<pfad>] → Klon-Adresse, Zweig und Unterordner. */
export function parseGithubUrl(url: string): { repo: string; branch?: string; sub: string } | undefined {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*?))?)?\/?$/i.exec(url.trim());
  if (!m) return undefined;
  const [, owner, repo, branch, rawSub] = m;
  if (hasLeadingDash(owner) || hasLeadingDash(repo) || owner === "." || owner === ".." || repo === "." || repo === "..") return undefined;
  if (branch && (hasLeadingDash(branch) || branch === "." || branch === "..")) return undefined;
  const sub = (rawSub ?? "").replace(/(^|\/)SKILL\.md$/i, "");
  // Keine Pfadausbrüche (`..`) oder Nullbytes im Unterpfad zulassen
  if (sub && sub.split(/[\\/]/).some((seg) => seg === ".." || seg.includes("\0"))) return undefined;
  return { repo: `https://github.com/${owner}/${repo}.git`, branch, sub };
}

/** Skill-Ordner in das Ziel kopieren. Vorhandene werden nicht überschrieben. */
export function copySkills(dirs: string[], destRoot: string, rootName?: { dir: string; name: string }): { added: string[]; skipped: string[] } {
  fs.mkdirSync(destRoot, { recursive: true });
  const added: string[] = [], skipped: string[] = [];
  for (const d of dirs) {
    // Liegt SKILL.md direkt im Klon, wäre der Ordnername ein zufälliger Temp-Name
    const name = rootName && path.resolve(d) === path.resolve(rootName.dir) ? rootName.name : path.basename(d);
    const target = path.join(destRoot, name);
    if (fs.existsSync(target)) { skipped.push(name); continue; }
    fs.cpSync(d, target, { recursive: true, filter: (src) => !/[\\/]\.git([\\/]|$)/.test(src) });
    added.push(name);
  }
  return { added, skipped };
}

function git(args: string[], timeout = 120_000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { timeout, windowsHide: true }, (err, _out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve()));
  });
}

/** Skills aus einem Ordner oder einer GitHub-Adresse holen und installieren. */
export async function installSkills(source: string, destRoot: string): Promise<{ added: string[]; skipped: string[] }> {
  const gh = parseGithubUrl(source);
  if (!gh) {
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) throw new Error("Not a folder or a GitHub address.");
    const dirs = findSkillDirs(source);
    if (!dirs.length) throw new Error("No SKILL.md found in this folder.");
    return copySkills(dirs, destRoot);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "levity-skill-"));
  try {
    await git(["clone", "--depth", "1", ...(gh.branch ? ["--branch", gh.branch] : []), "--", gh.repo, tmp]);
    const base = path.resolve(tmp, gh.sub);
    if (!insideRoot(tmp, base, { allowEqual: true })) throw new Error("Invalid path in the address.");
    const dirs = findSkillDirs(base);
    if (!dirs.length) throw new Error("No SKILL.md found at this address.");
    return copySkills(dirs, destRoot, { dir: tmp, name: path.posix.basename(gh.repo, ".git") });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
