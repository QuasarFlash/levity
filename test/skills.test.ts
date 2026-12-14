import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copySkills, findSkillDirs, installSkills, listSkills, parseGithubUrl } from "../src/agy/skills";
import { mcpAddArgs } from "../src/agy/tools";

const tmpDirs: string[] = [];
const tmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const skill = (dir: string, name: string, desc = "d") => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\nx`); };

test("Skills: GitHub-Adressen, Ordner mit einem oder mehreren Skills, Kopieren ohne Überschreiben", async () => {
  assert.deepEqual(parseGithubUrl("https://github.com/acme/kit"), { repo: "https://github.com/acme/kit.git", branch: undefined, sub: "" });
  assert.deepEqual(parseGithubUrl("https://github.com/acme/kit/tree/main/skills/lint/"), { repo: "https://github.com/acme/kit.git", branch: "main", sub: "skills/lint" });
  assert.deepEqual(parseGithubUrl("https://github.com/acme/kit/blob/dev/skills/lint/SKILL.md")?.sub, "skills/lint");
  assert.equal(parseGithubUrl("https://gitlab.com/acme/kit"), undefined);

  const src = tmp("lv-src-");
  skill(path.join(src, "skills", "lint"), "lint");
  skill(path.join(src, "skills", "deploy"), "deploy");
  assert.deepEqual(findSkillDirs(src).map((d) => path.basename(d)).sort(), ["deploy", "lint"]);
  assert.deepEqual(findSkillDirs(path.join(src, "skills", "lint")), [path.join(src, "skills", "lint")]);
  assert.deepEqual(findSkillDirs(tmp("lv-empty-")), []);

  const home = tmp("lv-home-");
  const ws = tmp("lv-ws-");
  const dest = path.join(home, ".gemini", "config", "skills");
  const r = await installSkills(src, dest);
  assert.deepEqual(r.added.sort(), ["deploy", "lint"]);
  assert.deepEqual(copySkills([path.join(src, "skills", "lint")], dest), { added: [], skipped: ["lint"] });
  skill(path.join(ws, ".agents", "skills", "ws-only"), "ws-only");
  assert.deepEqual(listSkills(ws, home).map((s) => [s.name, s.scope]), [["deploy", "global"], ["lint", "global"], ["ws-only", "workspace"]]);
  await assert.rejects(installSkills(tmp("lv-none-"), dest), /No SKILL\.md/);
});

test("mcpAddArgs: Kopfzeilen für URLs, Umgebungsvariablen für Befehle – vor dem Namen", () => {
  assert.deepEqual(mcpAddArgs("vuetify", "https://mcp.vuetifyjs.com/mcp", { headers: ["Authorization: Bearer x", "kaputt"], env: ["A=1"] }),
    ["mcp", "add", "--header", "Authorization: Bearer x", "vuetify", "https://mcp.vuetifyjs.com/mcp"]);
  assert.deepEqual(mcpAddArgs("gh", "docker run -i ghcr.io/github/mcp", { env: ["GITHUB_TOKEN=abc", "=bad"], headers: ["X: y"] }),
    ["mcp", "add", "--env", "GITHUB_TOKEN=abc", "gh", "--", "docker", "run", "-i", "ghcr.io/github/mcp"]);
  assert.equal(mcpAddArgs("bad name", "https://x"), undefined);
});
