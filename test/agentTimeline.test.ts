import test from "node:test";
import assert from "node:assert/strict";
import type { AgentNode } from "../src/shared/protocol";
import { agentTurnStart, analyzeAgentMap, filterAgentIds } from "../src/shared/agentTimeline";

function mkNode(overrides: Partial<AgentNode> & { id: string }): AgentNode {
  return {
    parentId: "root",
    typeName: "research",
    role: overrides.id,
    state: "done",
    stepCount: 3,
    steps: [],
    messages: [],
    tokens: { input: 1000, output: 200, cache: 0 },
    ...overrides,
  };
}

test("analyzeAgentMap clusters sequential vs overlapping subagents into waves", () => {
  const root = mkNode({ id: "root", parentId: null, role: "Main", startedAt: "2026-12-17T10:00:00Z", lastActivityAt: "2026-12-17T10:10:00Z", tokens: { input: 5000, output: 1000, cache: 4000 } });
  // Wave 1: a1 and a2 overlap in time
  const a1 = mkNode({ id: "a1", role: "Researcher A", startedAt: "2026-12-17T10:01:00Z", lastActivityAt: "2026-12-17T10:02:00Z", tokens: { input: 10_000, output: 2_000, cache: 8_000 } });
  const a2 = mkNode({ id: "a2", role: "Researcher B", startedAt: "2026-12-17T10:01:10Z", lastActivityAt: "2026-12-17T10:02:30Z", tokens: { input: 20_000, output: 5_000, cache: 5_000 } });
  // Wave 2: sequential later agent
  const b1 = mkNode({ id: "b1", role: "Implementer", startedAt: "2026-12-17T10:04:00Z", lastActivityAt: "2026-12-17T10:06:00Z", tokens: { input: 40_000, output: 10_000, cache: 30_000 } });

  const s = analyzeAgentMap([root, b1, a2, a1], Date.parse("2026-12-17T10:10:00Z"));
  assert.equal(s.subagentCount, 3);
  assert.equal(s.waves.length, 2);
  assert.deepEqual(s.waves[0].nodes.map((n) => n.id), ["a1", "a2"]);
  assert.deepEqual(s.waves[1].nodes.map((n) => n.id), ["b1"]);
  assert.equal(s.waves[0].index, 1);
  assert.equal(s.waves[1].index, 2);
  assert.equal(s.topBurner?.id, "b1");
  assert.equal(s.topBurner?.tokens, 50_000);
  // Default view is tree for small counts (<= 5 flat children)
  assert.equal(s.defaultView, "tree");
  // Cache rate = (4000+8000+5000+30000) / (5000+10000+20000+40000 + 47000) = 47000 / 122000
  assert.ok(s.avgCacheRate !== null && Math.abs(s.avgCacheRate - 47_000 / 122_000) < 1e-6);
});

test("analyzeAgentMap keeps tree as default view even when a parent has > 5 direct children", () => {
  const root = mkNode({ id: "root", parentId: null, role: "Main", startedAt: "2026-12-17T10:00:00Z" });
  const kids = Array.from({ length: 6 }, (_, i) => mkNode({
    id: `k${i}`,
    startedAt: `2026-12-17T10:0${i}:00Z`,
    lastActivityAt: `2026-12-17T10:0${i}:30Z`,
  }));
  const s = analyzeAgentMap([root, ...kids], Date.parse("2026-12-17T10:15:00Z"));
  assert.equal(s.defaultView, "tree");
  assert.equal(s.waves.length, 6);
});

test("filterAgentIds supports active, turn, expensive, all, and search query", () => {
  const root = mkNode({ id: "root", parentId: null, role: "Main" });
  const a1 = mkNode({ id: "a1", role: "Code Reviewer", state: "done", startedAt: "2026-12-17T10:00:00Z", lastActivityAt: "2026-12-17T10:01:00Z", tokens: { input: 50_000, output: 5_000, cache: 0 } });
  const a2 = mkNode({ id: "a2", role: "Test Runner", state: "running", startedAt: "2026-12-17T10:05:00Z", lastActivityAt: "2026-12-17T10:06:00Z", tokens: { input: 1_000, output: 100, cache: 0 }, model: "gemini-3-flash" });
  const a3 = mkNode({ id: "a3", role: "Docs Writer", state: "done", startedAt: "2026-12-17T10:05:01Z", lastActivityAt: "2026-12-17T10:05:30Z", tokens: { input: 2_000, output: 200, cache: 0 } });

  const nodes = [root, a1, a2, a3];
  const s = analyzeAgentMap(nodes, Date.parse("2026-12-17T10:06:00Z"));

  assert.deepEqual([...filterAgentIds(nodes, s, "active", "")], ["a2"]);
  assert.deepEqual([...filterAgentIds(nodes, s, "turn", "")].sort(), ["a2", "a3"], "unknown turn: last wave");
  // Two turns: the later one without subagents does not hide the agents of the earlier one
  const turns = ["2026-12-17T09:59:00Z", "2026-12-17T10:05:01Z", "2026-12-17T10:09:00Z"];
  root.turnAt = agentTurnStart(turns, [a1, a2, a3]);
  assert.equal(root.turnAt, turns[1]);
  assert.deepEqual([...filterAgentIds(nodes, s, "turn", "")].sort(), ["a2", "a3"], "a2 started earlier but is still running");
  a2.state = "done";
  assert.deepEqual([...filterAgentIds(nodes, s, "turn", "")], ["a3"]);
  a2.state = "running";
  assert.equal(agentTurnStart(turns, []), undefined);
  assert.deepEqual([...filterAgentIds(nodes, s, "expensive", "", 1)], ["a1"]);
  assert.deepEqual([...filterAgentIds(nodes, s, "all", "flash")], ["a2"]);
  assert.deepEqual([...filterAgentIds(nodes, s, "all", "reviewer")], ["a1"]);
});

test("analyzeAgentMap handles empty nodes and missing timestamps gracefully", () => {
  const empty = analyzeAgentMap([], Date.now());
  assert.equal(empty.totalNodes, 0);
  assert.equal(empty.waves.length, 0);
  assert.equal(empty.topBurner, null);
  assert.equal(empty.avgCacheRate, null);

  const root = mkNode({ id: "root", parentId: null, tokens: { input: 0, output: 0, cache: 0 } });
  const noTime = mkNode({ id: "x", role: "NoTime", tokens: { input: 0, output: 0, cache: 0 } });
  const s = analyzeAgentMap([root, noTime], Date.now());
  assert.equal(s.waves.length, 1);
  assert.equal(s.waves[0].nodes[0].id, "x");
  assert.equal(s.metricsById.get("x")?.cacheRate, null);
});
