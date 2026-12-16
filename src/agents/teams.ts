// Git-native YAML storage and lossless migration for Agent Studio team presets.
// Workspace teams: <workspace>/.agents/teams/*.yaml|yml
// Global teams:    ~/.gemini/config/teams/*.yaml|yml
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { SubagentModel, TeamMember, TeamPreset } from "../shared/protocol";
import { withIds } from "../shared/team";
import { insideRoot, isUncPath } from "../util/security";

export const TEAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const SUBAGENT_MODELS = new Set<string>(["inherit", "flash_lite", "flash", "pro"]);
const KNOWN_TOP_KEYS = new Set(["id", "name", "members"]);
const KNOWN_MEMBER_KEYS = new Set(["id", "agent", "model", "brief", "after"]);
const YAML_EXT_RE = /\.ya?ml$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseYamlObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = YAML.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function pickUnknown(obj: Record<string, unknown>, known: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!known.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

/** Resolves the directory holding YAML team definitions for a scope. */
export function teamDir(scope: "workspace" | "global", workspace: string | undefined, home = os.homedir()): string | undefined {
  if (scope === "global") return path.join(home, ".gemini", "config", "teams");
  return workspace ? path.join(workspace, ".agents", "teams") : undefined;
}

/** Converts a display name into a valid, case-insensitively deduplicated team slug. */
export function slugifyTeamId(name: string, existingIds: Iterable<string> = []): string {
  const raw = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 60);
  const base = raw && TEAM_ID_RE.test(raw) ? raw : `team-${Date.now().toString(36)}`;
  const taken = new Set<string>();
  for (const id of existingIds) taken.add(id.toLowerCase());
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function parseTeamMember(raw: unknown): TeamMember | null {
  if (!isRecord(raw) || typeof raw.agent !== "string" || !raw.agent.trim()) return null;
  const member: TeamMember = {
    agent: raw.agent.trim(),
    model: typeof raw.model === "string" && SUBAGENT_MODELS.has(raw.model) ? (raw.model as SubagentModel) : "inherit",
    brief: typeof raw.brief === "string" ? raw.brief : "",
  };
  if (typeof raw.id === "string" && raw.id.trim()) member.id = raw.id.trim();
  if (Array.isArray(raw.after)) {
    const after = raw.after
      .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      .map((a) => a.trim());
    if (after.length) member.after = after;
  }
  return member;
}

/** Parses YAML team content into a normalized TeamPreset, or null if invalid or empty. */
export function teamFromYaml(text: string, file: string, scope: "workspace" | "global"): TeamPreset | null {
  const data = parseYamlObject(text);
  if (!data || !Array.isArray(data.members) || data.members.length === 0) return null;

  const members = data.members.map(parseTeamMember).filter((m): m is TeamMember => m !== null);
  if (members.length === 0) return null;

  const stem = path.basename(file, path.extname(file));
  const id =
    typeof data.id === "string" && TEAM_ID_RE.test(data.id)
      ? data.id
      : TEAM_ID_RE.test(stem)
        ? stem
        : slugifyTeamId(stem);
  const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : id;

  return {
    id,
    name,
    members: withIds(members),
    scope,
    path: file,
  };
}

/** Serializes a TeamPreset to clean YAML, preserving optional unknown top-level and member fields. */
export function teamToYaml(
  team: TeamPreset,
  extra?: { top?: Record<string, unknown>; members?: Map<string, Record<string, unknown>> },
): string {
  const members = withIds(team.members).map((m) => {
    const entry: Record<string, unknown> = {
      id: m.id,
      agent: m.agent,
      model: m.model,
      brief: m.brief,
    };
    if (m.after?.length) entry.after = m.after;
    const memberExtra = m.id ? extra?.members?.get(m.id) : undefined;
    if (memberExtra) Object.assign(entry, pickUnknown(memberExtra, KNOWN_MEMBER_KEYS));
    return entry;
  });

  const doc: Record<string, unknown> = {
    id: team.id,
    name: team.name,
    members,
  };
  if (extra?.top) Object.assign(doc, pickUnknown(extra.top, KNOWN_TOP_KEYS));
  return YAML.stringify(doc, { lineWidth: 0 });
}

/** Renders team YAML while preserving unknown top-level and per-member keys from previousPath. */
export function teamFileContent(team: TeamPreset, previousPath?: string): string {
  let prev: Record<string, unknown> | null = null;
  if (previousPath) {
    try {
      prev = parseYamlObject(fs.readFileSync(previousPath, "utf8"));
    } catch {
      prev = null;
    }
  }
  if (!prev) return teamToYaml(team);

  const top = pickUnknown(prev, KNOWN_TOP_KEYS);
  const members = new Map<string, Record<string, unknown>>();
  if (Array.isArray(prev.members)) {
    // Filter to valid members first so implicit m1/m2 IDs align with teamFromYaml's withIds assignment.
    const validPrevMembers = prev.members.filter(
      (raw): raw is Record<string, unknown> => isRecord(raw) && typeof raw.agent === "string" && raw.agent.trim().length > 0,
    );
    validPrevMembers.forEach((raw, i) => {
      const mid = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `m${i + 1}`;
      const unknown = pickUnknown(raw, KNOWN_MEMBER_KEYS);
      if (Object.keys(unknown).length > 0) members.set(mid, unknown);
    });
  }
  return teamToYaml(team, { top, members });
}

/** Loads all valid YAML teams from workspace (first) and global directories, sorted by name per scope. */
export function listStudioTeams(workspace: string | undefined, home = os.homedir()): TeamPreset[] {
  const out: TeamPreset[] = [];
  for (const scope of ["workspace", "global"] as const) {
    const dir = teamDir(scope, workspace, home);
    if (!dir) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const scoped: TeamPreset[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() || !YAML_EXT_RE.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      try {
        const team = teamFromYaml(fs.readFileSync(file, "utf8"), file, scope);
        if (team) scoped.push(team);
      } catch {
        /* unreadable file; skip defensively */
      }
    }
    scoped.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    out.push(...scoped);
  }
  return out;
}

/** Deduplicates teams by ID, keeping the first occurrence so workspace overrides global. */
export function effectiveTeams(teams: TeamPreset[]): TeamPreset[] {
  const seen = new Set<string>();
  const out: TeamPreset[] = [];
  for (const team of teams) {
    if (seen.has(team.id)) continue;
    seen.add(team.id);
    out.push(team);
  }
  return out;
}

/** Validates a TeamPreset and returns a user-facing error message if invalid. */
export function validateTeam(team: TeamPreset): string | undefined {
  if (!team || typeof team !== "object") {
    return "Use letters, digits, - and _ for the team ID (no spaces).";
  }
  if (typeof team.id !== "string" || !TEAM_ID_RE.test(team.id)) {
    return "Use letters, digits, - and _ for the team ID (no spaces).";
  }
  if (typeof team.name !== "string" || !team.name.trim()) {
    return "Enter a name for the team.";
  }
  if (!Array.isArray(team.members) || team.members.length === 0 || !team.members.every((m) => m && typeof m.agent === "string" && m.agent.trim())) {
    return "Add at least one member to the team.";
  }
  return undefined;
}

export type TeamSavePathResult =
  | { ok: true; target: string; removePrevious?: string }
  | { ok: false; error: string };

function sameFilePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** Resolves a safe target YAML file path for saving, renaming, or moving a team preset. */
export function resolveTeamSavePath(opts: {
  id: string;
  targetDir: string;
  previousPath?: string;
  allowedRoots: string[];
}): TeamSavePathResult {
  if (typeof opts.id !== "string" || !TEAM_ID_RE.test(opts.id)) {
    return { ok: false, error: "Invalid team ID." };
  }
  if (!opts.targetDir || isUncPath(opts.targetDir)) {
    return { ok: false, error: "Invalid path." };
  }

  let validPrev: string | undefined;
  if (opts.previousPath !== undefined) {
    if (
      !opts.previousPath ||
      isUncPath(opts.previousPath) ||
      !opts.allowedRoots.some((r) => insideRoot(r, opts.previousPath!))
    ) {
      return { ok: false, error: "Invalid path." };
    }
    validPrev = opts.previousPath;
  }

  if (validPrev && insideRoot(opts.targetDir, validPrev)) {
    const stem = path.basename(validPrev, path.extname(validPrev));
    if (stem.toLowerCase() === opts.id.toLowerCase() && YAML_EXT_RE.test(validPrev)) {
      return { ok: true, target: validPrev };
    }
  }

  const target = path.join(opts.targetDir, `${opts.id}.yaml`);
  const targetInside = fs.existsSync(opts.targetDir)
    ? insideRoot(opts.targetDir, target)
    : path.relative(path.resolve(opts.targetDir), path.resolve(target)) === `${opts.id}.yaml`;
  if (!targetInside) {
    return { ok: false, error: "Invalid path." };
  }

  const alt = path.join(opts.targetDir, `${opts.id}.yml`);
  const collides = (candidate: string) =>
    fs.existsSync(candidate) && (!validPrev || !sameFilePath(candidate, validPrev));
  if (collides(target) || collides(alt)) {
    return { ok: false, error: 'A team with ID "{0}" already exists there.' };
  }

  const removePrevious = validPrev && !sameFilePath(validPrev, target) ? validPrev : undefined;
  return removePrevious ? { ok: true, target, removePrevious } : { ok: true, target };
}

function existingTeamStems(dir: string): Set<string> {
  const stems = new Set<string>();
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() || !YAML_EXT_RE.test(entry.name)) continue;
      stems.add(path.basename(entry.name, path.extname(entry.name)).toLowerCase());
    }
  } catch {
    /* directory does not exist yet */
  }
  return stems;
}

function writeTeamsIfAbsent(dir: string, teams: TeamPreset[]): number {
  if (teams.length === 0) return 0;
  fs.mkdirSync(dir, { recursive: true });
  const existingOnDisk = existingTeamStems(dir);
  const seenBatchIds = new Set<string>();
  let written = 0;

  for (const raw of teams) {
    if (!isRecord(raw) || !Array.isArray(raw.members)) continue;
    const members = raw.members.map(parseTeamMember).filter((m): m is TeamMember => m !== null);
    if (members.length === 0) continue;

    const trimmedName = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "";
    const id = typeof raw.id === "string" && TEAM_ID_RE.test(raw.id) ? raw.id : slugifyTeamId(trimmedName || "team", seenBatchIds);
    seenBatchIds.add(id.toLowerCase());

    if (existingOnDisk.has(id.toLowerCase())) continue;
    const target = path.join(dir, `${id}.yaml`);
    if (fs.existsSync(target) || fs.existsSync(path.join(dir, `${id}.yml`))) continue;

    const normalized: TeamPreset = {
      id,
      name: trimmedName || id,
      members,
    };
    fs.writeFileSync(target, teamFileContent(normalized), "utf8");
    existingOnDisk.add(id.toLowerCase());
    written++;
  }
  return written;
}

/**
 * Migrates legacy globalState teams or seeds default teams into global YAML files once,
 * never overwriting existing YAML files on disk.
 */
export function migrateOrSeedTeams(opts: {
  legacy: TeamPreset[] | undefined;
  migrated: boolean;
  globalDir: string;
  defaults: () => TeamPreset[];
}): { migratedNow: boolean; written: number } {
  if (opts.migrated) return { migratedNow: false, written: 0 };

  if (Array.isArray(opts.legacy)) {
    if (opts.legacy.length === 0) return { migratedNow: true, written: 0 };
    return { migratedNow: true, written: writeTeamsIfAbsent(opts.globalDir, opts.legacy) };
  }

  if (existingTeamStems(opts.globalDir).size > 0) {
    return { migratedNow: true, written: 0 };
  }
  return { migratedNow: true, written: writeTeamsIfAbsent(opts.globalDir, opts.defaults()) };
}
