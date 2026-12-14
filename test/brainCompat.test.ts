import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentSupport, BRAIN_TESTED_VERSION, checkLayout, versionStatus } from "../src/agents/brainCompat";

const tmpDirs: string[] = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

function brain(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "levity-brain-"));
  tmpDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, "s1", ".system_generated", rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return root;
}

test("brain: Versionsprüfung", () => {
  assert.equal(versionStatus(BRAIN_TESTED_VERSION), "tested");
  assert.equal(versionStatus("1.5.40"), "tested");
  assert.equal(versionStatus("1.6.0"), "untested");
  assert.equal(versionStatus(undefined), "untested");
});

test("brain: bekannte Struktur ist ok, fehlender Ordner ist leer", () => {
  const root = brain({
    "logs/transcript.jsonl": '{"step_index":0,"type":"USER_INPUT"}\n',
    "subagents/a.json": '{"conversationId":"a","subagentDescriptor":{"typeName":"self"}}',
    "swarm/members.json": '{"members":{}}',
  });
  assert.deepEqual(checkLayout(root, "s1"), { layout: "ok" });
  assert.deepEqual(checkLayout(root, "missing"), { layout: "empty" });
});

test("brain: unbekannte Struktur → Ansichten nicht verfügbar", () => {
  const t1 = checkLayout(brain({ "logs/transcript.jsonl": '{"index":0,"kind":"x"}\n' }), "s1");
  assert.equal(t1.layout, "unknown");
  const t2 = checkLayout(brain({ "subagents/a.json": '{"id":"a"}' }), "s1");
  assert.equal(t2.layout, "unknown");
  const t3 = checkLayout(brain({ "swarm/members.json": '{"people":[]}' }), "s1");
  assert.equal(t3.layout, "unknown");
  assert.equal(agentSupport("2.0.0", t1, 0).status, "unavailable");
  assert.equal(agentSupport("1.5.27", { layout: "ok" }, 0).status, "ok");
  assert.equal(agentSupport("1.6.0", { layout: "ok" }, 0).status, "untested");
  assert.equal(agentSupport("1.5.27", { layout: "ok" }, 3).status, "unavailable");
});
