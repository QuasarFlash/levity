import { test } from "node:test";
import assert from "node:assert/strict";
import { currentGoal, goalText, stripGoalMarkers } from "../src/shared/goal";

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
