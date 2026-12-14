import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { agentMarkdown, ancestorDirs, cleanStepText, findAgyProject, findCustomizations, readBrainContents } from "../src/agents/project";
import type { AgentNode } from "../src/shared/protocol";

const tmpDirs: string[] = [];
function tmp(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), "levity-project-")); tmpDirs.push(d); return d; }
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
function write(file: string, text = "x"): void { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }

test("project: rules, skills, workflows and config from the folder up to the repo root and global", () => {
  const root = tmp(), home = tmp();
  const repo = path.join(root, "repo"), ws = path.join(repo, "packages", "app");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  write(path.join(root, "AGENTS.md")); // oberhalb des Repos → nicht dabei
  write(path.join(repo, "AGENTS.md"));
  write(path.join(ws, "GEMINI.md"));
  write(path.join(ws, ".agents", "rules", "style.md"));
  write(path.join(ws, ".agents", "skills", "release", "SKILL.md"));
  write(path.join(ws, ".agents", "skills", "empty", "notes.txt")); // ohne SKILL.md → kein Skill
  write(path.join(ws, ".agents", "workflows", "deploy.md"));
  write(path.join(ws, ".agents", "hooks.json"), "{}");
  write(path.join(home, ".gemini", "config", "GEMINI.md"));
  write(path.join(home, ".gemini", "config", "mcp_config.json"), "{}");

  assert.deepEqual(ancestorDirs(ws), [ws, path.dirname(ws), repo]);
  const c = findCustomizations(ws, home);
  assert.deepEqual(c.rules.map((f) => [f.label, f.scope, f.detail]), [
    ["GEMINI.md", "project", undefined], ["style.md", "project", ".agents/rules"], ["AGENTS.md", "project", "../.."], ["GEMINI.md", "global", "~/.gemini/config"],
  ]);
  assert.deepEqual(c.skills.map((f) => f.label), ["release"]);
  assert.deepEqual(c.workflows.map((f) => f.label), ["deploy.md"]);
  assert.deepEqual(c.config.map((f) => [f.label, f.scope]), [["hooks.json", "project"], ["mcp_config.json", "global"]]);
  assert.deepEqual(findCustomizations(undefined, tmp()), { rules: [], skills: [], workflows: [], config: [] });
});

test("project: finds the agy project whose folders contain the workspace", () => {
  const home = tmp(), ws = path.join(tmp(), "Shop Cart");
  const dir = path.join(home, ".gemini", "config", "projects");
  // agy schreibt Windows-Laufwerke als "file:///c%3A/…"
  const uri = pathToFileURL(ws).href.replace(/^file:\/\/\/([A-Za-z]):/, (_, d: string) => `file:///${d.toLowerCase()}%3A`);
  write(path.join(dir, "other.json"), JSON.stringify({ id: "other", name: "Other", projectResources: { resources: [{ folderUri: "file:///elsewhere" }] } }));
  write(path.join(dir, "broken.json"), "{ nope");
  write(path.join(dir, "p1.json"), JSON.stringify({
    id: "p1", name: "shop", projectResources: { resources: [{ folderUri: uri }] },
    permissionGrants: { v2Migrated: true, commands: ["npm test"] },
  }));
  const p = findAgyProject(ws, home);
  assert.equal(p?.id, "p1");
  assert.equal(p?.name, "shop");
  assert.deepEqual(p?.grants, [{ key: "commands", value: "[\"npm test\"]" }]);
  assert.equal(findAgyProject(path.join(ws, "sub"), home), undefined);
  assert.equal(findAgyProject(undefined, home), undefined);
});

test("project: brain contents – subagents, messages, step outputs, scratch and uploads", () => {
  const root = tmp(), id = "s1", sys = path.join(root, id, ".system_generated");
  write(path.join(sys, "subagents", "a.json"), JSON.stringify({ conversationId: "a", subagentDescriptor: { typeName: "research", role: "Scout" }, spawnStepIndex: 3 }));
  write(path.join(sys, "messages", "m1.json"), "{}");
  write(path.join(sys, "messages", "read.json"), "{}");
  for (const n of [10, 2]) write(path.join(sys, "steps", String(n), "output.txt"));
  write(path.join(sys, "steps", "3", "other.txt"));
  write(path.join(root, id, "scratch", "notes", "plan.md"));
  write(path.join(root, id, ".user_uploaded", "shot.png"));
  const b = readBrainContents(root, id);
  assert.equal(b.exists, true);
  assert.deepEqual(b.subagents.map((s) => s.role), ["Scout"]);
  assert.equal(b.messages, 1);
  assert.deepEqual(b.steps.map((s) => s.label), ["Step 2", "Step 10"]);
  assert.deepEqual(b.scratch.map((s) => s.label), ["notes/plan.md"]);
  assert.deepEqual(b.uploads.map((s) => s.label), ["shot.png"]);
  assert.equal(readBrainContents(root, "missing").exists, false);
});

test("project: readable agent log with brief, steps, subagents and messages", () => {
  const n = (p: Partial<AgentNode>): AgentNode => ({
    id: "x", parentId: null, typeName: "main", role: "Review", state: "idle", tokens: { input: 1000, output: 234, cache: 0 },
    stepCount: 0, steps: [], messages: [], ...p,
  });
  const nodes = [
    n({ id: "root", stepCount: 2, steps: [
      { index: 0, kind: "tool", tool: "read_file", args: { AbsolutePath: "src/cart.ts" }, at: "2026-12-10T10:00:00Z" },
      { index: 1, kind: "text", text: "# Heading\nAll good." },
    ] }),
    n({ id: "sub", parentId: "root", typeName: "research", role: "Scout", prompt: "Find bugs", model: "gemini-4", stepCount: 1,
      messages: [{ id: "m", from: "root", to: "sub", text: "Find bugs", at: "2026-12-10T10:00:01Z" }] }),
  ];
  const main = agentMarkdown("root", nodes);
  assert.match(main, /^# Review/);
  assert.match(main, /1,234 tokens/);
  assert.match(main, /\*\*read_file src\/cart\.ts\*\*/);
  assert.match(main, /> Heading\n> All good\./); // Überschriften im Text brechen die Gliederung nicht
  assert.match(main, /## Subagents\n\n- \*\*Scout\*\* \(research, gemini-4\)/);
  const sub = agentMarkdown("sub", nodes);
  assert.match(sub, /Started by \*\*Review\*\*/);
  assert.match(sub, /## Brief\n\n> Find bugs/);
  assert.match(sub, /### Review → Scout/);
  assert.match(agentMarkdown("gone", nodes), /Not found/);
});

test("project: user request is taken out of agy's internal tags", () => {
  const raw = "<USER_REQUEST>\nFix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>";
  assert.deepEqual(cleanStepText(raw), { text: "Fix the bug", user: true });
  assert.deepEqual(cleanStepText("Done. <USER_SETTINGS_CHANGE>model</USER_SETTINGS_CHANGE>"), { text: "Done.", user: false });
  assert.deepEqual(cleanStepText("a < b and <b>bold</b>"), { text: "a < b and <b>bold</b>", user: false });
});
