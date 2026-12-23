// Agenten-Karte für Claude: Baum aus den lokalen Verlaufsdateien.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeAgentDefinition, ClaudeAgentReader, ClaudeAgentWatcher } from "../src/agents/claudeAgents";
import { canRestart } from "../src/shared/restart";
import type { AgentNode } from "../src/shared/protocol";

const dirs: string[] = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const SID = "11111111-2222-3333-4444-555555555555";
const at = (s: number) => new Date(Date.UTC(2026, 11, 23, 10, 0, s)).toISOString();
const asst = (id: string, s: number, content: object[], usage: object = {}, extra: object = {}) => ({ type: "assistant", uuid: `u-${id}-${s}`, timestamp: at(s), message: { role: "assistant", id, model: "claude-haiku-5-5", stop_reason: "tool_use", content, usage }, ...extra });
const user = (s: number, content: unknown, extra: object = {}) => ({ type: "user", uuid: `u-${s}`, timestamp: at(s), message: { role: "user", content }, ...extra });
const tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
const lines = (...o: object[]) => o.map((x) => JSON.stringify(x)).join("\n") + "\n";

function setup() {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), "levity-claude-"));
  dirs.push(cfg);
  const project = path.join(cfg, "projects", "c--some-project");
  const sub = path.join(project, SID, "subagents");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(project, `${SID}.jsonl`), lines(
    user(0, "Do it"),
    asst("m1", 1, [tool("call-a", "Agent", { description: "Scout", prompt: "Look" })], { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 20 }),
  ));
  return {
    cfg, project,
    agent: (id: string, meta: object | undefined, ...o: object[]) => {
      fs.writeFileSync(path.join(sub, `agent-${id}.jsonl`), lines(...o));
      if (meta) fs.writeFileSync(path.join(sub, `agent-${id}.meta.json`), JSON.stringify(meta));
    },
    append: (id: string, text: string) => fs.appendFileSync(path.join(sub, `agent-${id}.jsonl`), text),
    age: (id: string, min: number) => { const t = new Date(Date.now() - min * 60_000); fs.utimesSync(path.join(sub, `agent-${id}.jsonl`), t, t); },
  };
}
const by = (nodes: AgentNode[], id: string) => nodes.find((n) => n.id === id)!;

test("tree: role, brief, model, tokens once per answer, nesting and reports", () => {
  const s = setup();
  s.agent("aaa", { agentType: "Explore", description: "Scout", toolUseId: "call-a", finished: true },
    user(2, "Look around"),
    asst("m2", 3, [{ type: "thinking", thinking: "" }], { input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 500, output_tokens: 1 }),
    asst("m2", 4, [tool("call-b", "Agent", { description: "Helper" })], { input_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 500, output_tokens: 40 }),
    user(5, "<system-reminder>internal</system-reminder>", { isMeta: true }),
    user(6, "The coordinator sent a message while you were working:\nAlso check tests", { isMeta: true }),
    asst("m3", 7, [tool("h", "SubagentHandback", { message: "All good" })], { input_tokens: 1, output_tokens: 10 }));
  s.agent("bbb", { agentType: "general-purpose", description: "Helper", toolUseId: "call-b", finished: true },
    user(5, "Help"), asst("m4", 6, [{ type: "text", text: "Helped" }], {}, { message: { role: "assistant", id: "m4", model: "claude-opus-5-6", stop_reason: "end_turn", content: [{ type: "text", text: "Helped" }], usage: {} } }));
  s.agent("acompact-1", undefined, user(5, "internal summary"));

  const nodes = new ClaudeAgentReader(SID, s.cfg).readTree({ rootBusy: false, rootTitle: "Chat" });
  assert.deepEqual(nodes.map((n) => [n.id, n.parentId, n.state]), [[SID, null, "idle"], ["aaa", SID, "done"], ["bbb", "aaa", "done"]]);
  assert.deepEqual(nodes[0].tokens, { input: 105, output: 20, cache: 1000 });
  const a = by(nodes, "aaa");
  assert.deepEqual([a.role, a.typeName, a.prompt, a.model, a.toolCallId], ["Scout", "Explore", "Look around", "claude-haiku-5-5", "call-a"]);
  assert.deepEqual(a.tokens, { input: 33, output: 50, cache: 500 });
  assert.deepEqual(a.messages.map((m) => [m.from, m.to, m.text]), [[SID, "aaa", "Look around"], [SID, "aaa", "Also check tests"], ["bbb", "aaa", "Helped"]]);
  assert.deepEqual(nodes[0].messages.map((m) => [m.from, m.text]), [["aaa", "All good"]]);
  assert.equal(canRestart(a, SID), false, "restarting with another model is an Antigravity feature");
});

test("the last turn with subagents starts at what the user typed, not at notifications", () => {
  const s = setup();
  s.agent("aaa", { finished: true }, user(20, "Go"));
  fs.appendFileSync(path.join(s.project, `${SID}.jsonl`), lines(
    user(10, "Second task", { origin: { kind: "human" } }),
    user(15, "<task-notification>done</task-notification>"),
    user(16, "note", { origin: { kind: "task-notification" } }),
    user(30, "Just a question", { origin: { kind: "human" } })));
  assert.equal(new ClaudeAgentReader(SID, s.cfg).readTree({ rootBusy: false })[0].turnAt, at(10));
});

test("states: running, stopped, failed; background agents outlive the answer", () => {
  const s = setup();
  const work = [user(2, "Go"), asst("m", 3, [tool("t", "Bash", { command: "ls" })])];
  s.agent("fg", { requestShape: "foreground" }, ...work);
  s.agent("bg", { requestShape: "background" }, ...work);
  s.agent("old", { requestShape: "background" }, ...work);
  s.age("old", 20);
  s.agent("err", { finished: true }, user(2, "Go"), { ...asst("x", 4, [{ type: "text", text: "Limit reached" }]), apiError: "usage_limit_reached" });
  const states = (rootBusy: boolean) => Object.fromEntries(new ClaudeAgentReader(SID, s.cfg).readTree({ rootBusy }).slice(1).map((n) => [n.id, n.state]));
  assert.deepEqual(states(true), { fg: "running", bg: "running", old: "killed", err: "failed" });
  assert.deepEqual(states(false), { fg: "killed", bg: "running", old: "killed", err: "failed" });
});

test("reads on incrementally, also when a line arrives in two parts, and ignores broken lines", () => {
  const s = setup();
  s.agent("aaa", {}, user(2, "Go"));
  const r = new ClaudeAgentReader(SID, s.cfg);
  assert.equal(by(r.readTree({ rootBusy: true }), "aaa").stepCount, 0);
  const next = JSON.stringify(asst("m", 3, [{ type: "text", text: "Grüße" }]));
  const cut = Buffer.from(next).indexOf("ü") + 1; // mitten im Zeichen
  fs.appendFileSync(path.join(s.project, SID, "subagents", "agent-aaa.jsonl"), Buffer.from(next).subarray(0, cut));
  assert.equal(by(r.readTree({ rootBusy: true }), "aaa").stepCount, 0);
  fs.appendFileSync(path.join(s.project, SID, "subagents", "agent-aaa.jsonl"), Buffer.from(next).subarray(cut));
  s.append("aaa", '\n{"type":"assistant", broken\n{"type":"user","message":null}\n');
  assert.deepEqual(by(r.readTree({ rootBusy: true }), "aaa").steps.map((x) => x.text), ["Grüße"]);
});

test("unknown sessions and unsafe ids give only the main agent", () => {
  const s = setup();
  for (const id of ["does-not-exist", "../../x"]) assert.equal(new ClaudeAgentReader(id, s.cfg).readTree({ rootBusy: false }).length, 1);
  assert.equal(claudeAgentDefinition("../secret", s.cfg, s.cfg), undefined);
  fs.mkdirSync(path.join(s.cfg, "agents"));
  fs.writeFileSync(path.join(s.cfg, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews code\n---\nBe strict.");
  assert.deepEqual([claudeAgentDefinition("reviewer", undefined, s.cfg)?.description, claudeAgentDefinition("reviewer", undefined, s.cfg)?.markdown], ["Reviews code", "Be strict."]);
});

test("watcher reports changes once and stops after dispose", async () => {
  const s = setup();
  s.agent("aaa", { finished: true }, user(2, "Go"), asst("m", 3, [{ type: "text", text: "Hi" }]));
  const seen: number[] = [];
  const w = new ClaudeAgentWatcher(new ClaudeAgentReader(SID, s.cfg), () => ({ busy: false, title: "T" }), (n) => seen.push(n.length), () => {});
  const wait = () => new Promise((r) => setTimeout(r, 60));
  await wait();
  w.poke();
  await wait();
  assert.deepEqual(seen, [2]);
  assert.equal(w.current.length, 2);
  w.dispose();
  s.append("aaa", lines(user(9, "More")));
  w.poke();
  await wait();
  assert.deepEqual(seen, [2]);
});
