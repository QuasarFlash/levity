// Tests für Welle 2: Limit-Warnung, Änderungskarte, Kontext-Leiste.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfigOption, EditorContext, UsageGroup } from "../src/shared/protocol";
import { checkModelQuota, groupForModel, isExhausted, isQuotaError, resetTime } from "../src/shared/quota";
import { ChangeTracker, lineDiffStats, restoreFile } from "../src/editor/changes";
import { contextTextBlocks } from "../src/shared/contextText";
import { parseUsage } from "../src/agy/usage";
import { USAGE_JSON } from "./fixtures";

// ---------- Limit-Warnung ----------

const groups: UsageGroup[] = [
  { name: "Gemini Models", description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Orchestrator (Neon)",
    buckets: [
      { id: "g-w", name: "w", window: "weekly", remainingFraction: 0, resetTime: "2099-12-13T19:52:03Z" },
      { id: "g-5", name: "5", window: "5h", remainingFraction: 1, disabled: true },
    ] },
  { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
    buckets: [{ id: "c-w", name: "w", window: "weekly", remainingFraction: 0.75 }] },
];

const modelOpt = (current: string): ConfigOption => ({
  id: "model", name: "Model", type: "select", currentValue: current,
  options: [
    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
    { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  ],
});

test("groupForModel matches by name, ignoring the effort suffix", () => {
  assert.equal(groupForModel("Claude Sonnet 5.5 (Low)", groups)?.name, "Claude and GPT models");
  assert.equal(groupForModel("Gemini 4 Neon", groups)?.name, "Gemini Models");
  assert.equal(groupForModel("Something else", groups), undefined);
});

test("checkModelQuota warns for an exhausted group and suggests a model with quota", () => {
  const c = checkModelQuota(modelOpt("gemini-4-neon"), groups);
  assert.equal(c?.group.name, "Gemini Models");
  assert.deepEqual(c?.alternative, { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" });
  assert.equal(resetTime(c!.group), "2099-12-13T19:52:03Z");
  assert.equal(checkModelQuota(modelOpt("claude-sonnet-5-5"), groups), undefined);
  assert.equal(checkModelQuota(modelOpt("gemini-4-neon"), undefined), undefined);
});

test("disabled buckets do not count as exhausted; real usage JSON parses", () => {
  assert.ok(!isExhausted({ name: "x", buckets: [{ id: "a", name: "a", window: "5h", remainingFraction: 0, disabled: true }] }));
  assert.ok(isExhausted(parseUsage(USAGE_JSON)[0], Date.parse("2026-12-01T00:00:00Z")));
  assert.ok(!isExhausted(groups[0], Date.parse("2099-12-14T00:00:00Z")), "past reset time: data is stale");
});

test("isQuotaError", () => {
  assert.ok(isQuotaError("RESOURCE_EXHAUSTED (429): individual quota used up"));
  assert.ok(!isQuotaError("connect ECONNREFUSED"));
});

// ---------- Änderungskarte ----------

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), "levity-changes-")); }

test("ChangeTracker follows agy's event order: snapshot before write, stats after", () => {
  const dir = tmp();
  try {
    const a = path.join(dir, "a.txt"), c = path.join(dir, "c.txt");
    fs.writeFileSync(a, "line1\nline2\nline3\nline4\n");
    const tr = new ChangeTracker();
    // wie agy 1.5.27: tool_call (in_progress, locations) → Schreiben → completed mit vollem Diff
    tr.observe({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "edit", status: "in_progress", locations: [{ path: a }] });
    tr.observe({ sessionUpdate: "tool_call_update", toolCallId: "t1", kind: "edit", status: "pending", locations: [{ path: a.replace(/\\/g, "/") }] });
    fs.writeFileSync(a, "line1\nLINE TWO\nline3\nline4\n");
    tr.observe({ sessionUpdate: "tool_call_update", toolCallId: "t1", kind: "edit", status: "completed",
      locations: [{ path: "/" + a.replace(/\\/g, "/") }],
      content: [{ type: "diff", path: "/" + a.replace(/\\/g, "/"), oldText: "line1\nline2\nline3\nline4\n", newText: "line1\nLINE TWO\nline3\nline4\n" }] });
    tr.observe({ sessionUpdate: "tool_call", toolCallId: "t2", kind: "edit", status: "in_progress", locations: [{ path: c }] });
    fs.writeFileSync(c, "new");
    tr.observe({ sessionUpdate: "tool_call", toolCallId: "t3", kind: "execute", status: "completed" }); // Shell: ignoriert

    const res = tr.finish((f) => path.basename(f))!;
    assert.equal(res.set.files.length, 2);
    const fa = res.set.files.find((f) => f.rel === "a.txt")!;
    assert.deepEqual([fa.status, fa.added, fa.removed, fa.undoable], ["modified", 1, 1, true]);
    const fc = res.set.files.find((f) => f.rel === "c.txt")!;
    assert.deepEqual([fc.status, fc.added, fc.removed, fc.undoable], ["added", 1, 0, true]);

    // Rückgängig: a zurück, c entfernen
    for (const r of res.records.values()) restoreFile(r.file, r.before as string | null);
    assert.equal(fs.readFileSync(a, "utf8"), "line1\nline2\nline3\nline4\n");
    assert.ok(!fs.existsSync(c));
    assert.equal(tr.finish(() => ""), undefined); // geleert
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ChangeTracker seen late uses oldText, and marks unknown origins as not undoable", () => {
  const dir = tmp();
  try {
    const a = path.join(dir, "a.txt"), b = path.join(dir, "b.txt");
    fs.writeFileSync(a, "new\n");
    fs.writeFileSync(b, "changed\n");
    const tr = new ChangeTracker();
    tr.observe({ sessionUpdate: "tool_call_update", kind: "edit", status: "completed", content: [{ type: "diff", path: a, oldText: "old\n", newText: "new\n" }] });
    tr.observe({ sessionUpdate: "tool_call_update", kind: "edit", status: "completed", locations: [{ path: b }] });
    const res = tr.finish((f) => path.basename(f))!;
    assert.deepEqual(res.set.files.map((f) => [f.rel, f.undoable]).sort(), [["a.txt", true], ["b.txt", false]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ChangeTracker skips files that ended up unchanged", () => {
  const dir = tmp();
  try {
    const a = path.join(dir, "a.txt");
    fs.writeFileSync(a, "same\n");
    const tr = new ChangeTracker();
    tr.observe({ sessionUpdate: "tool_call", kind: "edit", status: "in_progress", locations: [{ path: a }] });
    assert.equal(tr.finish(() => ""), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lineDiffStats", () => {
  assert.deepEqual(lineDiffStats("a\nb\nc\n", "a\nx\nc\nd\n"), { added: 2, removed: 1 });
  assert.deepEqual(lineDiffStats(null, "a\nb"), { added: 2, removed: 0 });
  assert.deepEqual(lineDiffStats("a\r\nb\r\n", null), { added: 0, removed: 2 });
  assert.deepEqual(lineDiffStats("same", "same"), { added: 0, removed: 0 });
});

// ---------- Kontext-Leiste ----------

test("contextTextBlocks builds selection and problem texts only when switched on", () => {
  const ctx: EditorContext = {
    path: "C:/ws/src/a.ts", rel: "src/a.ts", languageId: "typescript",
    selection: { startLine: 3, endLine: 5, text: "const x = 1;" },
    problems: [{ line: 4, severity: "error", message: "Cannot find name 'y'." }],
  };
  const [sel, prob] = contextTextBlocks(ctx, { selection: true, problems: true });
  assert.equal(sel, "Selected code in src/a.ts (lines 3-5):\n```typescript\nconst x = 1;\n```");
  assert.equal(prob, "Problems reported by VS Code in src/a.ts:\n- line 4 (error): Cannot find name 'y'.");
  assert.deepEqual(contextTextBlocks(ctx, {}), []);
  assert.deepEqual(contextTextBlocks({ ...ctx, selection: { startLine: 7, endLine: 7, text: "x" } }, { selection: true })[0].split("\n")[0],
    "Selected code in src/a.ts (line 7):");
});
