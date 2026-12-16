import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { TeamPreset } from "../src/shared/protocol";
import {
  TEAM_ID_RE,
  effectiveTeams,
  listStudioTeams,
  migrateOrSeedTeams,
  resolveTeamSavePath,
  slugifyTeamId,
  teamDir,
  teamFileContent,
  teamFromYaml,
  teamToYaml,
  validateTeam,
} from "../src/agents/teams";

const tmpDirs: string[] = [];
const mkTmp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const writeFile = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
};

test("teamDir resolves workspace and global team directories", () => {
  const home = path.join(os.tmpdir(), "fake-home");
  const ws = path.join(os.tmpdir(), "fake-ws");
  assert.equal(teamDir("global", ws, home), path.join(home, ".gemini", "config", "teams"));
  assert.equal(teamDir("workspace", ws, home), path.join(ws, ".agents", "teams"));
  assert.equal(teamDir("workspace", undefined, home), undefined);
});

test("slugifyTeamId slugifies ASCII, deduplicates case-insensitively, and handles non-ASCII/punctuation", () => {
  assert.equal(slugifyTeamId("Review Squad"), "review-squad");
  assert.equal(slugifyTeamId("  __My_Team-- "), "my_team");
  assert.equal(slugifyTeamId("Review Squad", ["Review-Squad"]), "review-squad-2");
  assert.equal(slugifyTeamId("Review Squad", ["review-squad", "review-squad-2"]), "review-squad-3");

  const longId = slugifyTeamId("a".repeat(80), ["a".repeat(60)]);
  assert.ok(longId.length <= 64);
  assert.ok(longId.endsWith("-2"));
  assert.match(longId, TEAM_ID_RE);

  const nonAscii = slugifyTeamId("代码审查");
  assert.match(nonAscii, TEAM_ID_RE);
  assert.ok(nonAscii.startsWith("team-"));

  const punct = slugifyTeamId("!!!");
  assert.match(punct, TEAM_ID_RE);
  assert.ok(punct.startsWith("team-"));
});

test("teamFromYaml and teamToYaml parse, normalize, and omit empty after", () => {
  const yamlText = [
    "id: review",
    "name: Review Squad",
    "members:",
    "  - id: m1",
    "    agent: ' research '",
    "    model: flash_lite",
    "    brief: Collect context.",
    "    after: []",
    "  - agent: self",
    "    model: invalid_model",
    "    brief: Review changes.",
    "    after: [m1, '', nonexistent]",
    "",
  ].join("\n");

  const file = path.join(os.tmpdir(), "review.yaml");
  const parsed = teamFromYaml(yamlText, file, "workspace");
  assert.ok(parsed);
  assert.equal(parsed.id, "review");
  assert.equal(parsed.name, "Review Squad");
  assert.equal(parsed.scope, "workspace");
  assert.equal(parsed.path, file);
  assert.deepEqual(parsed.members, [
    { id: "m1", agent: "research", model: "flash_lite", brief: "Collect context." },
    { id: "m2", agent: "self", model: "inherit", brief: "Review changes.", after: ["m1"] },
  ]);

  const serialized = teamToYaml(parsed);
  assert.doesNotMatch(serialized, /after:\s*\[\]/);
  const reparsed = teamFromYaml(serialized, file, "workspace");
  assert.deepEqual(reparsed, parsed);
});

test("teamFromYaml falls back to filename stem when id is missing or unsafe", () => {
  const missingIdYaml = [
    "members:",
    "  - agent: self",
    "    brief: Do work",
  ].join("\n");
  const fromStem = teamFromYaml(missingIdYaml, path.join(os.tmpdir(), "my-hand-edited.yml"), "global");
  assert.ok(fromStem);
  assert.equal(fromStem.id, "my-hand-edited");
  assert.equal(fromStem.name, "my-hand-edited");
  assert.equal(fromStem.scope, "global");

  const unsafeIdYaml = [
    "id: ../evil",
    "name: Custom Name",
    "members:",
    "  - agent: research",
  ].join("\n");
  const fromUnsafe = teamFromYaml(unsafeIdYaml, path.join(os.tmpdir(), "My Team!.yaml"), "workspace");
  assert.ok(fromUnsafe);
  assert.match(fromUnsafe.id, TEAM_ID_RE);
  assert.equal(fromUnsafe.id, "my-team");
  assert.equal(fromUnsafe.name, "Custom Name");
});

test("teamFromYaml rejects malformed YAML, non-objects, and empty or invalid members", () => {
  const file = path.join(os.tmpdir(), "bad.yaml");
  assert.equal(teamFromYaml("id: [unclosed", file, "workspace"), null);
  assert.equal(teamFromYaml("- just a list", file, "workspace"), null);
  assert.equal(teamFromYaml("just a string", file, "workspace"), null);
  assert.equal(teamFromYaml("id: empty\nname: Empty", file, "workspace"), null);
  assert.equal(teamFromYaml("id: empty\nmembers: []", file, "workspace"), null);
  assert.equal(teamFromYaml("id: invalid\nmembers:\n  - agent: '   '\n    brief: x", file, "workspace"), null);
});

test("teamFileContent preserves unknown top-level and per-member YAML keys verbatim on round-trip", () => {
  const dir = mkTmp("levity-team-rt-");
  const file = path.join(dir, "gated.yaml");
  const initialYaml = [
    "id: gated",
    "name: Gated Review",
    "gates:",
    "  - command: npm test",
    "customFlag: true",
    "members:",
    "  - id: m1",
    "    agent: research",
    "    model: flash_lite",
    "    brief: Gather context.",
    "    timeoutSec: 120",
    "  - id: m2",
    "    agent: self",
    "    model: pro",
    "    brief: Review code.",
    "    after:",
    "      - m1",
    "",
  ].join("\n");
  writeFile(file, initialYaml);

  const loaded = teamFromYaml(fs.readFileSync(file, "utf8"), file, "workspace")!;
  assert.ok(loaded);

  const updated: TeamPreset = {
    ...loaded,
    name: "Gated Review v2",
    members: [
      { ...loaded.members[0], brief: "Gather updated context." },
      loaded.members[1],
    ],
  };

  const nextYaml = teamFileContent(updated, file);
  const raw = YAML.parse(nextYaml) as {
    id: string;
    name: string;
    gates?: unknown;
    customFlag?: unknown;
    members: Array<Record<string, unknown>>;
  };
  assert.equal(raw.id, "gated");
  assert.equal(raw.name, "Gated Review v2");
  assert.deepEqual(raw.gates, [{ command: "npm test" }]);
  assert.equal(raw.customFlag, true);
  assert.equal(raw.members[0].brief, "Gather updated context.");
  assert.equal(raw.members[0].timeoutSec, 120);
  assert.equal("after" in raw.members[0], false);
  assert.deepEqual(raw.members[1].after, ["m1"]);

  // Also verify implicit member IDs (no explicit id in hand-edited YAML) preserve unknown keys
  const implicitFile = path.join(dir, "implicit.yaml");
  writeFile(implicitFile, [
    "name: Implicit",
    "members:",
    "  - agent: research",
    "    timeoutSec: 90",
  ].join("\n"));
  const implicitLoaded = teamFromYaml(fs.readFileSync(implicitFile, "utf8"), implicitFile, "workspace")!;
  const implicitSaved = YAML.parse(teamFileContent(implicitLoaded, implicitFile)) as { members: Array<Record<string, unknown>> };
  assert.equal(implicitSaved.members[0].id, "m1");
  assert.equal(implicitSaved.members[0].timeoutSec, 90);

  // Missing or unreadable previousPath gracefully falls back without throwing
  const noPrev = YAML.parse(teamFileContent(implicitLoaded, path.join(dir, "missing.yaml"))) as { id: string };
  assert.equal(noPrev.id, "implicit");
});

test("src/agents/teams.ts has zero vscode imports", () => {
  const src = fs.readFileSync(path.resolve("src/agents/teams.ts"), "utf8");
  assert.doesNotMatch(src, /from\s+["']vscode["']|require\(["']vscode["']\)/);
});

test("listStudioTeams skips malformed files, loads .yaml/.yml in workspace-then-global order, and effectiveTeams overrides global", () => {
  const root = mkTmp("levity-teams-list-");
  const ws = path.join(root, "ws");
  const home = path.join(root, "home");
  const wsDir = teamDir("workspace", ws, home)!;
  const globalDir = teamDir("global", ws, home)!;

  writeFile(path.join(wsDir, "zeta.yaml"), "id: shared\nname: Zeta WS\nmembers:\n  - agent: self\n");
  writeFile(path.join(wsDir, "alpha.yml"), "id: alpha\nname: Alpha WS\nmembers:\n  - agent: research\n");
  writeFile(path.join(wsDir, "broken.yaml"), "id: [broken\n");
  writeFile(path.join(wsDir, "empty.yml"), "id: empty\nmembers: []\n");
  writeFile(path.join(wsDir, "notes.txt"), "not yaml");

  writeFile(path.join(globalDir, "shared.yml"), "id: shared\nname: Shared Global\nmembers:\n  - agent: browser\n");
  writeFile(path.join(globalDir, "beta.YAML"), "id: beta\nname: Beta Global\nmembers:\n  - agent: self\n");

  const all = listStudioTeams(ws, home);
  assert.deepEqual(
    all.map((t) => ({ id: t.id, name: t.name, scope: t.scope })),
    [
      { id: "alpha", name: "Alpha WS", scope: "workspace" },
      { id: "shared", name: "Zeta WS", scope: "workspace" },
      { id: "beta", name: "Beta Global", scope: "global" },
      { id: "shared", name: "Shared Global", scope: "global" },
    ],
  );
  assert.equal(all[1].path, path.join(wsDir, "zeta.yaml"));
  assert.equal(all[3].path, path.join(globalDir, "shared.yml"));

  const eff = effectiveTeams(all);
  assert.deepEqual(
    eff.map((t) => ({ id: t.id, name: t.name, scope: t.scope })),
    [
      { id: "alpha", name: "Alpha WS", scope: "workspace" },
      { id: "shared", name: "Zeta WS", scope: "workspace" },
      { id: "beta", name: "Beta Global", scope: "global" },
    ],
  );
});

test("validateTeam rejects unsafe IDs, blank names, and empty members", () => {
  const valid: TeamPreset = {
    id: "review_1",
    name: "Review",
    members: [{ id: "m1", agent: "self", model: "inherit", brief: "" }],
  };
  assert.equal(validateTeam(valid), undefined);
  assert.equal(validateTeam({ ...valid, id: "../evil" }), "Use letters, digits, - and _ for the team ID (no spaces).");
  assert.equal(validateTeam({ ...valid, id: "bad space" }), "Use letters, digits, - and _ for the team ID (no spaces).");
  assert.equal(validateTeam({ ...valid, name: "   " }), "Enter a name for the team.");
  assert.equal(validateTeam({ ...valid, members: [] }), "Add at least one member to the team.");
  assert.equal(
    validateTeam({ ...valid, members: [{ id: "m1", agent: "  ", model: "inherit", brief: "" }] }),
    "Add at least one member to the team.",
  );
  assert.equal(
    validateTeam({ ...valid, members: [null as unknown as TeamPreset["members"][number]] }),
    "Add at least one member to the team.",
  );
});

test("migrateOrSeedTeams: migrates legacy without overwriting existing, respects empty legacy, seeds new users once, and no-ops when migrated", () => {
  const makeDefault = (): TeamPreset[] => [
    { id: "review", name: "Review squad", members: [{ agent: "research", model: "flash_lite", brief: "Context" }] },
    { id: "research", name: "Research team", members: [{ agent: "research", model: "flash", brief: "Search" }] },
  ];

  // 1. legacy: [custom, existing] + pre-existing custom.yaml -> writes new only, does not overwrite existing
  const dir1 = path.join(mkTmp("levity-mig-1-"), "teams");
  writeFile(path.join(dir1, "custom.yaml"), "id: custom\nname: Existing On Disk\nmembers:\n  - agent: self\n");
  writeFile(path.join(dir1, "other.yml"), "id: other\nname: Existing YML\nmembers:\n  - agent: self\n");
  const res1 = migrateOrSeedTeams({
    legacy: [
      { id: "custom", name: "Legacy Overwrite Attempt", members: [{ agent: "research", model: "pro", brief: "Old" }] },
      { id: "other", name: "Legacy YML Attempt", members: [{ agent: "research", model: "pro", brief: "Old" }] },
      { id: "../bad", name: "Fresh Legacy", members: [{ agent: "self", model: "flash", brief: "Run" }] },
    ],
    migrated: false,
    globalDir: dir1,
    defaults: makeDefault,
  });
  assert.deepEqual(res1, { migratedNow: true, written: 1 });
  assert.match(fs.readFileSync(path.join(dir1, "custom.yaml"), "utf8"), /Existing On Disk/);
  assert.match(fs.readFileSync(path.join(dir1, "other.yml"), "utf8"), /Existing YML/);
  assert.ok(fs.existsSync(path.join(dir1, "fresh-legacy.yaml")));

  // 2. legacy: [] -> user intentionally deleted all teams, writes 0 files
  const dir2 = path.join(mkTmp("levity-mig-2-"), "teams");
  const res2 = migrateOrSeedTeams({
    legacy: [],
    migrated: false,
    globalDir: dir2,
    defaults: makeDefault,
  });
  assert.deepEqual(res2, { migratedNow: true, written: 0 });
  assert.equal(fs.existsSync(dir2), false);

  // 3. legacy: undefined on empty dir -> seeds defaults() once
  const dir3 = path.join(mkTmp("levity-mig-3-"), "teams");
  const res3 = migrateOrSeedTeams({
    legacy: undefined,
    migrated: false,
    globalDir: dir3,
    defaults: makeDefault,
  });
  assert.deepEqual(res3, { migratedNow: true, written: 2 });
  assert.ok(fs.existsSync(path.join(dir3, "review.yaml")));
  assert.ok(fs.existsSync(path.join(dir3, "research.yaml")));

  // 3b. legacy: undefined when globalDir already has yaml -> does not seed defaults
  const dir3b = path.join(mkTmp("levity-mig-3b-"), "teams");
  writeFile(path.join(dir3b, "custom.yml"), "id: custom\nname: Custom\nmembers:\n  - agent: self\n");
  const res3b = migrateOrSeedTeams({
    legacy: undefined,
    migrated: false,
    globalDir: dir3b,
    defaults: makeDefault,
  });
  assert.deepEqual(res3b, { migratedNow: true, written: 0 });
  assert.equal(fs.existsSync(path.join(dir3b, "review.yaml")), false);

  // 4. migrated: true -> complete no-op even on empty dir
  const dir4 = path.join(mkTmp("levity-mig-4-"), "teams");
  let defaultsCalled = false;
  const res4 = migrateOrSeedTeams({
    legacy: undefined,
    migrated: true,
    globalDir: dir4,
    defaults: () => {
      defaultsCalled = true;
      return makeDefault();
    },
  });
  assert.deepEqual(res4, { migratedNow: false, written: 0 });
  assert.equal(defaultsCalled, false);
  assert.equal(fs.existsSync(dir4), false);
});

test("migrateOrSeedTeams skips corrupt legacy teams with null or empty members while migrating valid siblings", () => {
  const dir = path.join(mkTmp("levity-mig-corrupt-"), "teams");
  const makeDefault = (): TeamPreset[] => [
    { id: "review", name: "Review squad", members: [{ agent: "research", model: "flash_lite", brief: "Context" }] },
  ];
  const res = migrateOrSeedTeams({
    legacy: [
      { id: "corrupt-null", name: "Corrupt Null", members: [null as unknown as TeamPreset["members"][number]] },
      { id: "corrupt-empty", name: "Corrupt Empty", members: [] },
      { id: "corrupt-blank", name: "Corrupt Blank", members: [{ agent: "  ", model: "inherit", brief: "ignored" }] },
      { id: "valid-sibling", name: "Valid Sibling", members: [{ agent: "self", model: "flash", brief: "Run checks" }] },
    ],
    migrated: false,
    globalDir: dir,
    defaults: makeDefault,
  });
  assert.deepEqual(res, { migratedNow: true, written: 1 });
  assert.equal(fs.existsSync(path.join(dir, "corrupt-null.yaml")), false);
  assert.equal(fs.existsSync(path.join(dir, "corrupt-empty.yaml")), false);
  assert.equal(fs.existsSync(path.join(dir, "corrupt-blank.yaml")), false);
  assert.equal(fs.existsSync(path.join(dir, "valid-sibling.yaml")), true);
});

test("resolveTeamSavePath rejects invalid IDs, UNC paths, and outside-root previousPath", () => {
  const root = mkTmp("levity-save-sec-");
  const wsDir = teamDir("workspace", path.join(root, "ws"), path.join(root, "home"))!;
  const globalDir = teamDir("global", path.join(root, "ws"), path.join(root, "home"))!;
  const outsideDir = path.join(root, "outside");
  const allowedRoots = [wsDir, globalDir];

  assert.deepEqual(
    resolveTeamSavePath({ id: "../evil", targetDir: wsDir, allowedRoots }),
    { ok: false, error: "Invalid team ID." },
  );
  assert.deepEqual(
    resolveTeamSavePath({ id: "review", targetDir: "\\\\server\\share\\teams", allowedRoots }),
    { ok: false, error: "Invalid path." },
  );
  assert.deepEqual(
    resolveTeamSavePath({ id: "review", targetDir: wsDir, previousPath: "\\\\server\\share\\a.yaml", allowedRoots }),
    { ok: false, error: "Invalid path." },
  );
  assert.deepEqual(
    resolveTeamSavePath({ id: "review", targetDir: wsDir, previousPath: path.join(outsideDir, "a.yaml"), allowedRoots }),
    { ok: false, error: "Invalid path." },
  );
});

test("resolveTeamSavePath keeps previousPath (including .yml) when editing in-place", () => {
  const root = mkTmp("levity-save-inplace-");
  const wsDir = teamDir("workspace", path.join(root, "ws"), path.join(root, "home"))!;
  const globalDir = teamDir("global", path.join(root, "ws"), path.join(root, "home"))!;
  const prevYml = path.join(wsDir, "Review.yml");
  writeFile(prevYml, "id: review\nname: Review\nmembers:\n  - agent: self\n");

  const res = resolveTeamSavePath({
    id: "review",
    targetDir: wsDir,
    previousPath: prevYml,
    allowedRoots: [wsDir, globalDir],
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.target, prevYml);
    assert.equal(res.removePrevious, undefined);
  }
});

test("resolveTeamSavePath rejects Global -> Workspace move on collision without touching either file", () => {
  const root = mkTmp("levity-save-collision-");
  const wsDir = teamDir("workspace", path.join(root, "ws"), path.join(root, "home"))!;
  const globalDir = teamDir("global", path.join(root, "ws"), path.join(root, "home"))!;
  const globalFile = path.join(globalDir, "review.yaml");
  const wsFile = path.join(wsDir, "review.yaml");
  writeFile(globalFile, "id: review\nname: Global Review\nmembers:\n  - agent: self\n");
  writeFile(wsFile, "id: review\nname: Existing WS Review\nmembers:\n  - agent: research\n");

  const res = resolveTeamSavePath({
    id: "review",
    targetDir: wsDir,
    previousPath: globalFile,
    allowedRoots: [wsDir, globalDir],
  });
  assert.equal(res.ok, false);
  assert.match(fs.readFileSync(globalFile, "utf8"), /Global Review/);
  assert.match(fs.readFileSync(wsFile, "utf8"), /Existing WS Review/);

  const rootYml = mkTmp("levity-save-collision-yml-");
  const wsDirYml = teamDir("workspace", path.join(rootYml, "ws"), path.join(rootYml, "home"))!;
  const globalDirYml = teamDir("global", path.join(rootYml, "ws"), path.join(rootYml, "home"))!;
  const globalFile2 = path.join(globalDirYml, "review.yaml");
  const wsFileYml = path.join(wsDirYml, "review.yml");
  writeFile(globalFile2, "id: review\nname: Global 2\nmembers:\n  - agent: self\n");
  writeFile(wsFileYml, "id: review\nname: Existing YML\nmembers:\n  - agent: research\n");

  const resYml = resolveTeamSavePath({
    id: "review",
    targetDir: wsDirYml,
    previousPath: globalFile2,
    allowedRoots: [wsDirYml, globalDirYml],
  });
  assert.equal(resYml.ok, false);
  assert.equal(fs.existsSync(globalFile2), true);
  assert.match(fs.readFileSync(wsFileYml, "utf8"), /Existing YML/);
});

test("resolveTeamSavePath moves Global -> Workspace when target does not exist", () => {
  const root = mkTmp("levity-save-move-");
  const wsDir = teamDir("workspace", path.join(root, "ws"), path.join(root, "home"))!;
  const globalDir = teamDir("global", path.join(root, "ws"), path.join(root, "home"))!;
  const globalFile = path.join(globalDir, "review.yaml");
  writeFile(globalFile, "id: review\nname: Global Review\nmembers:\n  - agent: self\n");

  const res = resolveTeamSavePath({
    id: "review",
    targetDir: wsDir,
    previousPath: globalFile,
    allowedRoots: [wsDir, globalDir],
  });
  assert.deepEqual(res, {
    ok: true,
    target: path.join(wsDir, "review.yaml"),
    removePrevious: globalFile,
  });
});
