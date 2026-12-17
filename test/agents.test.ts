// Tests für die Agenten-Struktur: brain-Parser, Definitionen, Baumlayout.
// Die brain-Fixture wird anonymisiert in einem Temp-Ordner erzeugt (Aufbau wie agy 1.5.27).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrainReader, applyTranscriptLine, decodeArgs, emptyTranscript, mapState, readTranscriptIncremental } from "../src/agents/brain";
import { customRoots, findAgentFiles, parseFrontmatter } from "../src/agents/definitions";
import { edgePath, layoutTree } from "../webview/agents/layout";

const MAIN = "11111111-aaaa-4000-8000-000000000001";
const SUB = "22222222-bbbb-4000-8000-000000000002";
const SUBSUB = "33333333-cccc-4000-8000-000000000003";
const CALL = "toolu_test_spawn_1";

function write(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

function makeBrain(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "levity-brain-"));
  const sys = (id: string, ...p: string[]) => path.join(root, id, ".system_generated", ...p);
  const line = (o: unknown) => JSON.stringify(o) + "\n";

  // Hauptagent: ein Planer-Schritt, der den Unteragenten startet
  write(sys(MAIN, "logs", "transcript.jsonl"),
    line({ step_index: 0, source: "USER", type: "GENERIC", status: "DONE", created_at: "2026-12-09T10:00:00Z", content: "Delegate please" }) +
    line({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-09T10:00:02Z", model: "claude-sonnet-5-5",
      input_tokens: 100, output_tokens: 20, cache_read_tokens: 50,
      tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Notes Reader\"", TypeName: "\"research\"", Prompt: "\"Read notes.txt\"" } }] }));
  write(sys(MAIN, "subagents", `${SUB}.json`), {
    conversationId: SUB, subagentDescriptor: { typeName: "research", role: "Notes Reader" }, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 1,
  });
  write(sys(MAIN, "messages", "m-back.json"), {
    id: "m-back", sender: SUB, recipient: MAIN, content: "Summary: all good", timestamp: "2026-12-09T10:00:09Z",
    renderDetails: { messageTitle: "Result" },
  });

  // Unteragent: Eingangsnachricht trägt die toolCallId des invoke_subagent-Aufrufs
  write(sys(SUB, "messages", "m-in.json"), {
    id: "m-in", sender: MAIN, recipient: SUB, content: "Read notes.txt", timestamp: "2026-12-09T10:00:03Z",
    sourceMetadata: { tool: { toolCall: { id: CALL, name: "invoke_subagent", argumentsJson: JSON.stringify({ Prompt: "Read notes.txt", Role: "Notes Reader" }) } } },
  });
  write(sys(SUB, "logs", "transcript.jsonl"),
    line({ step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-09T10:00:03Z",
      content: "<SYSTEM_MESSAGE>[Message] sender=" + MAIN + " content=Read notes.txt</SYSTEM_MESSAGE>" }) +
    line({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-09T10:00:05Z", model: "claude-sonnet-5-5",
      input_tokens: 40, output_tokens: 10, tool_calls: [{ name: "view_file", args: { AbsolutePath: "\"C:\\\\ws\\\\notes.txt\"" } }] }) +
    line({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-09T10:00:06Z", content: "Created At: x\nfile contents" }));
  write(sys(SUB, "subagents", `${SUBSUB}.json`), {
    conversationId: SUBSUB, subagentDescriptor: { typeName: "browser", role: "Web Checker" }, state: "SUBAGENT_STATE_DONE", spawnStepIndex: 1,
  });
  write(sys(SUBSUB, "logs", "transcript.jsonl"), "");
  return root;
}

test("readTree builds main → sub → sub-sub with toolCallId mapping", () => {
  const root = makeBrain();
  try {
    const nodes = new BrainReader(root).readTree(MAIN, { rootBusy: true, rootTitle: "My session", now: Date.parse("2026-12-09T11:00:00Z") });
    assert.equal(nodes.length, 3);
    const [main, sub, subsub] = nodes;
    assert.equal(main.parentId, null);
    assert.equal(main.role, "My session");
    assert.equal(main.state, "running");
    assert.deepEqual(main.tokens, { input: 100, output: 20, cache: 50 });
    assert.equal(main.messages[0].from, SUB);

    assert.equal(sub.parentId, MAIN);
    assert.equal(sub.toolCallId, CALL);
    assert.equal(sub.typeName, "research");
    assert.equal(sub.role, "Notes Reader");
    assert.equal(sub.prompt, "Read notes.txt");
    assert.equal(sub.state, "idle"); // ALIVE, aber lange still
    assert.equal(sub.model, "claude-sonnet-5-5");
    assert.deepEqual(sub.steps.map((s) => s.kind), ["message", "tool", "result"]);
    assert.equal(sub.steps[1].tool, "view_file");
    assert.equal(sub.steps[1].args?.AbsolutePath, "C:\\ws\\notes.txt");
    assert.equal(sub.steps[2].text, "file contents");

    assert.equal(subsub.parentId, SUB);
    assert.equal(subsub.state, "done");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("readTree is defensive when the brain folder is missing", () => {
  const nodes = new BrainReader(path.join(os.tmpdir(), "levity-does-not-exist")).readTree("x", {});
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].stepCount, 0);
});

test("readTranscriptIncremental reads only new bytes and handles partial lines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "levity-tr-"));
  const file = path.join(dir, "transcript.jsonl");
  try {
    const a = JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "one" });
    const b = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "RUNNING", content: "two" });
    fs.writeFileSync(file, a + "\n" + b.slice(0, 10));
    let st = readTranscriptIncremental(file, emptyTranscript());
    assert.equal(st.stepCount, 1);
    fs.appendFileSync(file, b.slice(10) + "\n");
    st = readTranscriptIncremental(file, st);
    assert.equal(st.stepCount, 2);
    assert.equal(st.steps[1].text, "two");
    assert.equal(st.lastOpen, true);
    st = readTranscriptIncremental(file, st); // nichts Neues
    assert.equal(st.stepCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mapState and decodeArgs", () => {
  const now = Date.parse("2026-12-09T10:00:10Z");
  assert.equal(mapState("SUBAGENT_STATE_ALIVE", "2026-12-09T10:00:05Z", false, now), "running");
  assert.equal(mapState("SUBAGENT_STATE_ALIVE", "2026-12-09T09:00:00Z", false, now), "idle");
  assert.equal(mapState("SUBAGENT_STATE_FAILED", undefined, false, now), "failed");
  assert.equal(mapState(undefined, undefined, true, now), "running");
  assert.deepEqual(decodeArgs({ a: "\"x\"", b: "not json", c: 3 }), { a: "x", b: "not json", c: 3 });
});

test("parseFrontmatter handles lists, booleans and block strings", () => {
  const { data, body } = parseFrontmatter([
    "---", "name: demo", "subagent: true", "tools: [view_file, grep_search]",
    "description: >-", "  Reads files", "  and summarizes.", "extra:", "  - a", "  - b", "---", "# Prompt", "Be brief.",
  ].join("\n"));
  assert.equal(data.name, "demo");
  assert.equal(data.subagent, true);
  assert.deepEqual(data.tools, ["view_file", "grep_search"]);
  assert.equal(data.description, "Reads files and summarizes.");
  assert.deepEqual(data.extra, ["a", "b"]);
  assert.match(body, /# Prompt/);
  assert.deepEqual(parseFrontmatter("no frontmatter").data, {});
});

test("custom agent files are found under .agents/agents and plugins", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "levity-ws-"));
  try {
    write(path.join(ws, ".agents", "agents", "demo.md"), "---\nname: demo\n---\nHi");
    write(path.join(ws, ".agents", "plugins", "p1", "agents", "other.md"), "---\nname: other\n---\nHi");
    const files = findAgentFiles(customRoots(ws, path.join(ws, "nohome")));
    assert.deepEqual(files.map((f) => path.basename(f)).sort(), ["demo.md", "other.md"]);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("layoutTree centers parents over children and survives cycles", () => {
  const o = { nodeW: 100, nodeH: 50, gapX: 10, gapY: 20 };
  const r = layoutTree([
    { id: "m", parentId: null }, { id: "a", parentId: "m" }, { id: "b", parentId: "m" }, { id: "c", parentId: "a" },
  ], o);
  assert.equal(r.pos.get("c")!.y, 140);
  assert.equal(r.pos.get("a")!.x, r.pos.get("c")!.x);
  assert.equal(r.pos.get("m")!.x, (r.pos.get("a")!.x + r.pos.get("b")!.x) / 2);
  assert.equal(r.edges.length, 3);
  assert.equal(r.width, 210);
  assert.equal(r.height, 190);
  const cyc = layoutTree([{ id: "x", parentId: "y" }, { id: "y", parentId: "x" }], o);
  assert.equal(cyc.pos.size, 0); // kein Wurzelknoten → nichts platziert, aber kein Absturz
  assert.match(edgePath({ x: 0, y: 0 }, { x: 0, y: 100 }, o), /^M 50 50 C/);
});

test("layoutTree wraps large flat fan-outs into compact rows", () => {
  const o = { nodeW: 100, nodeH: 50, gapX: 10, gapY: 20, maxRowCols: 4 };
  const nodes = [{ id: "m", parentId: null }, ...Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, parentId: "m" }))];
  const r = layoutTree(nodes, o);
  assert.equal(r.pos.size, 11);
  // Width should be bounded to 4 columns: 4*100 + 3*10 = 430
  assert.equal(r.width, 430);
  // 5th child wraps to row 2 (greater y than 1st child)
  assert.ok(r.pos.get("c4")!.y > r.pos.get("c0")!.y);
  assert.equal(r.pos.get("c4")!.x, r.pos.get("c0")!.x);
  // Root centered over the 4-column block
  assert.equal(r.pos.get("m")!.x, (430 - 100) / 2);
});

test("Unteragent mit beendetem Durchlauf gilt sofort als wartend, nicht als laufend", async () => {
  const { applyTranscriptLine } = await import("../src/agents/brain");
  const now = Date.parse("2026-12-09T10:00:10Z");
  const st = emptyTranscript();
  applyTranscriptLine(st, { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-09T10:00:08Z", tool_calls: [{ name: "write_file", args: {} }] });
  assert.equal(st.turnDone, false, "Antwort mit Werkzeugaufruf: es geht weiter");
  assert.equal(mapState("SUBAGENT_STATE_ALIVE", st.lastAt, st.lastOpen, now, st.turnDone), "running");
  applyTranscriptLine(st, { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-09T10:00:09Z", content: "Fertig." });
  assert.equal(st.turnDone, true);
  assert.equal(mapState("SUBAGENT_STATE_ALIVE", st.lastAt, st.lastOpen, now, st.turnDone), "idle");
  assert.equal(mapState(undefined, st.lastAt, st.lastOpen, now, st.turnDone), "done");
  applyTranscriptLine(st, { step_index: 3, type: "SYSTEM_MESSAGE", created_at: "2026-12-09T10:00:10Z", content: "neue Nachricht" });
  assert.equal(st.turnDone, false, "neue Nachricht weckt den Agenten wieder");
});

import { AgentDefinitions } from "../src/agents/definitions";
import fsx from "node:fs";
import osx from "node:os";
import pathx from "node:path";

test("Agenten-Definition: YAML-Kopf wird nicht als Text angezeigt", () => {
  const ws = fsx.mkdtempSync(pathx.join(osx.tmpdir(), "levity-def-"));
  fsx.mkdirSync(pathx.join(ws, ".agents", "agents"), { recursive: true });
  fsx.writeFileSync(pathx.join(ws, ".agents", "agents", "docs.md"), "---\nname: docs-writer\ndescription: Writes docs.\ntools: [read_file]\n---\n# Docs Writer\n\nBe brief.\n");
  const def = new AgentDefinitions(() => ws).definitionFor("docs-writer")!;
  assert.equal(def.markdown, "*Writes docs.*\n\n# Docs Writer\n\nBe brief.");
  assert.ok(!def.markdown.includes("tools:"));
  fsx.rmSync(ws, { recursive: true, force: true });
});

test("brain: hook injections and agy's preamble are not shown as agent messages", () => {
  const st = emptyTranscript();
  applyTranscriptLine(st, { step_index: 0, type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\nYou have superpowers.\n</SYSTEM_MESSAGE>" });
  applyTranscriptLine(st, { step_index: 1, type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nRead src/cart.ts and list bugs.\n</SYSTEM_MESSAGE>" });
  assert.deepEqual(st.steps.map((s) => s.text), ["Read src/cart.ts and list bugs."]);
});
