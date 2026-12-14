import { test } from "node:test";
import assert from "node:assert/strict";
import { baseName, normalizeAgyPath, pathKey, relativeToRoot } from "../src/shared/paths";
import { packAgentPayload, unpackAgentPayload } from "../src/shared/agentPayload";
import { reconstruct } from "../src/editor/fullDiff";
import { sideBySide } from "../webview/chat/sideDiff";
import { buildRestartPrompt, findReplacement } from "../src/shared/restart";
import { Watchdog, isStalled } from "../src/agents/watchdog";
import { initialState, reducer } from "../webview/chat/state";
import type { AgentNode } from "../src/shared/protocol";

test("shared paths: POSIX leading slash, %20 decoding, literal %, and drive-only case folding", () => {
  assert.equal(normalizeAgyPath("file:///home/user/my%20file.ts"), "/home/user/my file.ts");
  assert.equal(normalizeAgyPath("file:///C:/Work/100%done.txt"), "C:/Work/100%done.txt");
  assert.equal(relativeToRoot("file:///home/user/app/src/a.ts", "/home/user/app"), "src/a.ts");
  assert.equal(pathKey("/Home/User/A.ts"), "/Home/User/A.ts"); // POSIX case preserved
  assert.equal(pathKey("C:\\Work\\A.ts"), "c:/work/a.ts"); // Windows case folded
  assert.equal(baseName("file:///home/user/app/index.ts"), "index.ts");
});

test("agentPayload: deduplicates definitions by typeName and unpacks cleanly", () => {
  const def = { source: "custom" as const, name: "reviewer", markdown: "# Long markdown\n".repeat(100) };
  const nodes: AgentNode[] = [
    { id: "1", parentId: null, typeName: "reviewer", role: "R1", state: "running", tokens: { input: 0, output: 0, cache: 0 }, stepCount: 0, steps: [], messages: [], definition: def },
    { id: "2", parentId: "1", typeName: "reviewer", role: "R2", state: "running", tokens: { input: 0, output: 0, cache: 0 }, stepCount: 0, steps: [], messages: [], definition: def },
  ];
  const packed = packAgentPayload(nodes);
  assert.equal(packed.nodes[0].definition, undefined);
  assert.equal(packed.nodes[1].definition, undefined);
  assert.equal(Object.keys(packed.definitions).length, 1);
  const unpacked = unpackAgentPayload(packed.nodes, packed.definitions);
  assert.deepEqual(unpacked[0].definition, def);
  assert.deepEqual(unpacked[1].definition, def);
});

test("fullDiff.reconstruct: returns undefined on ambiguous duplicate lines", () => {
  const disk = "const x = 1;\nreturn x;\nconst x = 1;\n";
  assert.equal(reconstruct(disk, [{ oldText: "const x = 1;", newText: "const x = 2;" }], false), undefined);
  assert.ok(reconstruct(disk, [{ oldText: "return x;", newText: "return x + 1;" }], false));
});

test("sideDiff: prefix/suffix trimming avoids total-replace fallback on large files with local edits", () => {
  const prefix = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
  const suffix = Array.from({ length: 1000 }, (_, i) => `tail ${i}`);
  const oldText = [...prefix, "const a = 1;", ...suffix].join("\n");
  const newText = [...prefix, "const a = 2;", ...suffix].join("\n");
  const res = sideBySide(oldText, newText, 2);
  assert.equal(res.added, 1);
  assert.equal(res.removed, 1);
  assert.ok(res.rows.some((r) => r.type === "skip"));
});

test("restart: escapes colliding delimiter and requires startedAt in findReplacement", () => {
  const prompt = buildRestartPrompt({
    id: "old", role: "Audit", typeName: "self", model: "flash",
    brief: "Do not break on LEVITY_BRIEF>>> markers!",
  });
  assert.match(prompt, /<<<LEVITY_BRIEF_1\nDo not break on LEVITY_BRIEF>>> markers!\nLEVITY_BRIEF_1>>>/);

  const base: AgentNode = {
    id: "new-1", parentId: "root", typeName: "self", role: "Audit", state: "running",
    tokens: { input: 0, output: 0, cache: 0 }, stepCount: 0, steps: [], messages: [],
  };
  assert.equal(findReplacement([base], { oldId: "old", parentId: "root", role: "Audit", typeName: "self", model: "flash", since: 10_000 }), undefined);
  assert.equal(findReplacement([{ ...base, startedAt: new Date(11_000).toISOString() }], { oldId: "old", parentId: "root", role: "Audit", typeName: "self", model: "flash", since: 10_000 })?.id, "new-1");
});

test("Watchdog: ignores cached context re-reads, detects start-hangs, ignores idle loops", () => {
  const now = Date.now();
  const base = (p: Partial<AgentNode>): AgentNode => ({
    id: "s1", parentId: "root", typeName: "self", role: "W", state: "running",
    tokens: { input: 0, output: 0, cache: 0 }, stepCount: 0, steps: [], messages: [], ...p,
  });
  // Start-Hänger vor der ersten Transcript-Zeile (lastActivityAt fehlt, startedAt alt)
  assert.equal(isStalled(base({ startedAt: new Date(now - 11 * 60_000).toISOString() }), now), true);

  // Cached context re-read (2M input, davon 1.9M cache) darf KEINEN Burn-Fehlalarm auslösen
  const w = new Watchdog();
  assert.deepEqual(w.check([base({ tokens: { input: 100_000, output: 100, cache: 90_000 } })], now), []);
  assert.deepEqual(w.check([base({ tokens: { input: 2_000_000, output: 2_000, cache: 1_900_000 } })], now + 60_000), []);

  // Idle-Agenten mit alten Wiederholungen dürfen keinen Loop-Alarm mehr auslösen
  const call = { index: 0, kind: "tool" as const, tool: "read_file", args: { Path: "a.ts" } };
  assert.deepEqual(w.check([base({ id: "idle1", state: "idle", steps: [call, call, call, call] })], now), []);
});

test("chat reducer: unpacks definitions, tracks lastTurnError, and handles supportBanner", () => {
  let st = reducer(initialState, { type: "host", msg: { type: "turnEnd", stopReason: "error" } });
  assert.equal(st.lastTurnError, true);
  st = reducer(st, { type: "host", msg: { type: "turnStart" } });
  assert.equal(st.lastTurnError, false);
  st = reducer(st, { type: "host", msg: { type: "supportBanner", reason: "watchdog" } });
  assert.deepEqual(st.supportBanner, { reason: "watchdog", count: undefined });
  st = reducer(st, { type: "dismissSupport" });
  assert.equal(st.supportBanner, null);
});
