import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memberActivity, parseBoard, readSwarm, swarmKey } from "../src/agents/swarm";
import { currentGoal, goalText, stripGoalMarkers } from "../src/shared/goal";

const tmpDirs: string[] = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// Aufbau wie in agy 1.5.27 gemessen (Schwarm "Testaufgabe")
function fixture(): { root: string; lead: string; worker: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "levity-swarm-"));
  tmpDirs.push(root);
  const lead = "lead-conv", worker = "worker-conv";
  const dir = path.join(root, lead, ".system_generated", "swarm");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "swarm.json"), JSON.stringify({ version: 1, backend: "local", swarm_id: lead, created_at: "2026-12-10T08:17:58Z" }));
  fs.writeFileSync(path.join(dir, "members.json"), JSON.stringify({
    title: "Testaufgabe",
    members: {
      coordinator: { conversation_id: lead, role: "coordinator", applied_model: "claude-sonnet-5-5-low", phase: "RUNNING", killed: false },
      tester: { conversation_id: worker, role: "worker", applied_model: "claude-sonnet-5-5-low", phase: "RUNNING", killed: false },
    },
  }));
  fs.writeFileSync(path.join(dir, "board.jsonl"), [
    { seq: 1, agent: "coordinator", text: "@tester Zähle die Dateien und poste an @coordinator mit \"[done]\".", time: "2026-12-10 09:17:58", kind: "brief" },
    { seq: 2, agent: "tester", text: "@coordinator [done] 0 Dateien.", time: "2026-12-10 09:18:08" },
    { seq: 3, agent: "coordinator", text: "[done] Testaufgabe abgeschlossen.", time: "2026-12-10 09:18:13" },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n{kaputt\n");
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ goal: { title: "Dateien zählen", line: "Nur lesen." }, tasks: { tester: "Dateien zählen" }, threads: [{ id: "t1", title: "Zählen", tasks: ["tester"] }] }));
  const logs = path.join(root, worker, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), "{}\n");
  return { root, lead, worker };
}

test("Schwarm: Mitglieder, Pinnwand, Plan aus dem brain-Ordner", () => {
  const { root, lead } = fixture();
  const s = readSwarm(root, lead)!;
  assert.equal(s.title, "Testaufgabe");
  assert.deepEqual(s.members.map((m) => m.name), ["coordinator", "tester"]);
  const tester = s.members[1];
  assert.equal(tester.activity, "working"); // Transcript gerade geschrieben
  assert.equal(s.members[0].activity, "waiting"); // kein Transcript
  assert.equal(tester.posts, 1);
  assert.equal(tester.done, true);
  assert.equal(tester.task, "Dateien zählen");
  assert.equal(s.totalPosts, 3); // kaputte Zeile übersprungen
  assert.deepEqual(s.board[0].mentions, ["tester", "coordinator"]);
  assert.equal(s.board[0].kind, "brief");
  assert.equal(s.goal?.title, "Dateien zählen");
  assert.equal(s.threads[0].tasks[0], "tester");
  assert.equal(readSwarm(root, "other"), null);
  assert.notEqual(swarmKey(s), "");
});

test("Schwarm: Aktivität und Pinnwand-Zeilen", () => {
  assert.equal(memberActivity({ killed: true }, Date.now(), Date.now()), "stopped");
  assert.equal(memberActivity({}, Date.now() - 60_000, Date.now()), "waiting");
  assert.equal(parseBoard('{"seq":1,"agent":"a","text":"hi"}\n').length, 1);
});

test("Ziel-Modus: Erkennung und Status", () => {
  assert.equal(goalText("/goal Build it"), "Build it");
  assert.equal(goalText("/goals"), undefined);
  assert.equal(goalText("please /goal"), undefined);
  const done = stripGoalMarkers("All set.\n\n<!-- GOAL_COMPLETE -->");
  assert.deepEqual(done, { text: "All set.", marker: "done" });
  assert.equal(stripGoalMarkers("plain").marker, undefined);
  const items = [{ kind: "user", text: "/goal Build it" }, { kind: "text", text: "Working…" }];
  assert.equal(currentGoal(items, true)?.status, "running");
  assert.equal(currentGoal(items, false)?.status, "paused");
  assert.equal(currentGoal([...items, { kind: "text", text: "Done <!-- GOAL_COMPLETE -->" }], false)?.status, "done");
  assert.equal(currentGoal([...items, { kind: "text", text: "<!--GOAL_CANCELLED-->" }], false)?.status, "cancelled");
  assert.equal(currentGoal([{ kind: "user", text: "hello" }], false), undefined);
});
