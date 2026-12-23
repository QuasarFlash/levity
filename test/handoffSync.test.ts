import test from "node:test";
import assert from "node:assert/strict";
import { geminiEditsNote, handoffSync, syncStart, untoldEdits, type SyncItem } from "../src/shared/handoffSync";
import { answerFormat, buildPackage, CHAT_COMMANDS } from "../src/handoff/pack";
import { extractExecutionMirror, withRestoredChanges } from "../src/shared/contextText";
import { initialState, reducer, type ChatState } from "../webview/chat/state";

const part = (key: string, o = {}) => ({ key, kind: "x", label: key, tokens: 1, truncated: false, excluded: false, known: false, dropped: false, removable: true, ...o });
const pkg = (id: string, sent = true, keys: ReturnType<typeof part>[] = [], needRound = 0): SyncItem => ({ kind: "handoff", id, preview: { parts: keys, needRound }, sent: sent ? {} : undefined });
const changes = (...rels: string[]): SyncItem => ({ kind: "changes", id: "c", set: { files: rels.map((rel) => ({ rel })) }, undone: [] });
const user = (text: string): SyncItem => ({ kind: "user", id: text, text });
const answer = (paths: string[] = [], edits: SyncItem["edits"] = {}, needs: string[] = []): SyncItem => ({ kind: "handoffAnswer", id: "a", answer: { answerId: "A", edits: paths.map((path) => ({ path, ok: true })), needs }, edits });

test("handoffSync: one next step per state", () => {
  assert.equal(handoffSync([user("hi"), changes("a.ts")]), undefined, "no bar before the first handoff");
  assert.equal(handoffSync([pkg("p", false)]), undefined, "an open preview is not sent");
  assert.equal(handoffSync([pkg("p")])?.step, "paste");
  assert.equal(handoffSync([pkg("p"), answer()])?.step, "synced");
  const review = handoffSync([pkg("p"), answer(["a.ts", "b.ts", "c.ts"], { "a.ts": { state: "applied" }, "b.ts": { state: "failed" } })]);
  assert.ok(review?.step === "review");
  assert.deepEqual(review.paths, ["b.ts", "c.ts"], "failed edits stay open");
  assert.equal(handoffSync([pkg("p"), answer([], {}, ["x.ts"])])?.step, "needs");
  const behind = handoffSync([pkg("p"), answer(), user("go"), changes("a.ts", "b.ts"), changes("a.ts")]);
  assert.equal(behind?.step, "update");
  assert.deepEqual(behind?.pending, { files: 2, turns: 1 });
});

test("handoffSync: work done before the answer was pasted is not lost", () => {
  const items = [pkg("p"), user("meanwhile"), changes("mid.ts"), answer()];
  assert.equal(handoffSync(items)?.step, "update");
  const m = extractExecutionMirror([
    ...items.slice(0, 2), { kind: "changes", set: { files: [{ rel: "mid.ts", status: "modified", added: 1, removed: 0 }] } }, answer(["g.ts"], { "g.ts": { state: "applied" } }),
  ] as never, { fromIndex: syncStart(items).index });
  assert.match(m.changes ?? "", /mid\.ts/);
  assert.match(m.changes ?? "", /g\.ts \(your suggestion: applied\)/);
});

test("handoffSync: only packages that really carried the update move the boundary", () => {
  const before = [pkg("p"), answer(), user("go"), changes("a.ts")];
  const at = (next: SyncItem) => handoffSync([...before, next, answer()])?.step;
  assert.equal(at(pkg("m", true, [part("mirror:summary"), part("mirror:changes")])), "synced");
  assert.equal(at(pkg("m", true, [part("mirror:summary"), part("mirror:changes", { excluded: true })])), "update");
  assert.equal(at(pkg("m", true, [part("mirror:changes", { dropped: true })])), "update");
  assert.equal(at(pkg("m", true, [])), "update");
  assert.equal(at(pkg("m", false, [part("mirror:changes")])), "update", "opened but never copied");
  assert.equal(at(pkg("n", true, [part("need:x")], 1)), "update", "requested files are no update");
  assert.deepEqual(syncStart([user("a"), changes("a.ts")]), { index: 0, first: true });
});

test("the agent hears once about applied Gemini changes", () => {
  let s: ChatState = initialState;
  const host = (msg: unknown) => { s = reducer(s, { type: "host", msg: msg as never }); };
  host({ type: "handoffAnswer", answer: { answerId: "A", status: "ok", markdown: "", edits: [], needs: [], suggestAgy: false, needRound: 0 } });
  host({ type: "handoffEditState", answerId: "A", path: "a.ts", state: "applied" });
  host({ type: "handoffEditState", answerId: "A", path: "b.ts", state: "rejected" });
  assert.deepEqual(untoldEdits(s.items), ["a.ts"]);
  s = reducer(s, { type: "localPrompt", text: "/compact" });
  assert.deepEqual(untoldEdits(s.items), ["a.ts"]);
  s = reducer(s, { type: "localPrompt", text: "next", toldEdits: ["a.ts"] });
  assert.deepEqual(untoldEdits(s.items), []);
  assert.match(geminiEditsNote(["a.ts"]), /Gemini \(Web\)[\s\S]*- a\.ts/);
  assert.match(geminiEditsNote(Array.from({ length: 35 }, (_, i) => `f${i}`)), /and 5 more/);
});

test("handoffSync: undone changes can be applied again", () => {
  const s = handoffSync([pkg("p"), answer(["a.ts"], { "a.ts": { state: "undone" } })]);
  assert.ok(s?.step === "review");
  assert.deepEqual(s.paths, ["a.ts"]);
  assert.deepEqual(untoldEdits([answer(["a.ts"], { "a.ts": { state: "undone" } })]), []);
});

test("a wrong paste or a cancelled handoff goes back one step", () => {
  let s: ChatState = initialState;
  const host = (msg: unknown) => { s = reducer(s, { type: "host", msg: msg as never }); };
  const step = () => handoffSync(s.items)?.step;
  host({ type: "handoffPreview", preview: { id: "p", parts: [], needRound: 0, question: "q" } });
  host({ type: "handoffSent", id: "p", how: "app", mac: false, followUp: false });
  host({ type: "handoffNotice", kind: "package" });
  host({ type: "handoffNotice", kind: "empty" });
  assert.equal(s.items.filter((i) => i.kind === "handoffNotice").length, 1, "notices do not pile up");
  host({ type: "handoffAnswer", answer: { answerId: "A", status: "plain", markdown: "oops", edits: [], needs: [], suggestAgy: false, needRound: 0 } });
  assert.equal(s.items.some((i) => i.kind === "handoffNotice"), false);
  assert.equal(step(), "synced");
  const id = s.items.at(-1)!.id;
  s = reducer(s, { type: "toggleAnswer", id });
  assert.equal(step(), "paste");
  s = reducer(s, { type: "toggleAnswer", id });
  assert.equal(step(), "synced");
  s = reducer(s, { type: "dismissHandoff", id: s.items[0].id });
  assert.equal(handoffSync(s.items), undefined);
  assert.equal(syncStart(s.items).first, true, "the next handoff starts a new Gemini chat");
});

test("Levity Relay: plan and grill stay a conversation and hand over a plan, not edits", () => {
  for (const [mode, needle] of [["plan", /PLAN mode/], ["grill", /exactly ONE question per message/]] as const) {
    const text = answerFormat("abc12345", mode);
    assert.match(text, needle);
    assert.match(text, /ONLY when the user writes `\/handoff`/);
    assert.match(text, /leave out @@EDIT/);
  }
  assert.doesNotMatch(answerFormat("abc12345", "chat"), /PLAN mode|GRILL ME/);
});

test("Levity Relay: every package explains the commands for the Gemini chat", () => {
  for (const mode of ["chat", "plan", "grill", "review", "opinion", "edit"] as const) {
    const text = answerFormat("abc12345", mode);
    for (const cmd of CHAT_COMMANDS) assert.ok(text.includes(`- \`${cmd}\`:`), `${mode} explains ${cmd}`);
  }
});

test("Second opinion: verdict first, and the diff is cut last", () => {
  const src = (kind: "diff" | "knowledge", n: number) => ({ key: kind, kind, label: kind, text: `${kind} line\n`.repeat(n) });
  const build = (mode: "opinion" | "chat") => buildPackage("", [src("diff", 900), src("knowledge", 900)] as never, { id: "abc12345", level: "normal", maxTokens: 4200, mode } as never);
  const text = build("opinion").text;
  assert.match(text, /SECOND OPINION/);
  assert.match(text, /should the user keep the latest changes/);
  const lines = (t: string) => t.split("diff line").length - 1;
  assert.ok(lines(text) > lines(build("chat").text), "the diff survives longer than in a chat package");
});

test("reopened chat: the agent's edits are restored for Gemini (Web); undone files are reported as undone", () => {
  const rel = (p: string) => (p.startsWith("/w/") ? p.slice(3) : undefined);
  const edit = (path: string, oldText: string | null, newText: string, status = "completed") =>
    ({ kind: "tool", id: `t:${path}`, call: { status, content: [{ type: "diff", path, oldText, newText }] } });
  const items = [
    { kind: "user", id: "u1", text: "fix it" },
    edit("/w/src/a.ts", "one\ntwo\nthree", "one\nTWO\n2b\nthree"),
    edit("/w/new.ts", null, "x"),
    edit("/w/failed.ts", "a", "b", "failed"),
    edit("/elsewhere/b.ts", "a", "b"),
    { kind: "text", id: "x1", text: "done" },
    { kind: "user", id: "u2", text: "and now?" },
  ];
  const full = withRestoredChanges(items, rel);
  assert.deepEqual(full.map((i) => i.kind), ["user", "tool", "tool", "tool", "tool", "text", "changes", "user"]);
  const mirror = extractExecutionMirror(full as never, { fromIndex: 0 });
  assert.deepEqual(mirror.rels, ["src/a.ts", "new.ts"]);
  assert.match(mirror.changes!, /src\/a\.ts \(modified: \+2 -1\)/);
  assert.match(mirror.changes!, /new\.ts \(added: \+1 -0\)/);

  const live = [...items.slice(0, 6), { kind: "changes", id: "c", set: { files: [{ rel: "src/a.ts", path: "/w/src/a.ts", status: "modified", added: 2, removed: 1 }] }, undone: ["/w/src/a.ts"] }];
  assert.equal(withRestoredChanges(live, rel).length, live.length, "a live card is never doubled");
  const undone = extractExecutionMirror(live as never, { fromIndex: 0 });
  assert.deepEqual(undone.rels, []);
  assert.match(undone.changes!, /modified, undone/);
});

test("sync: a half-copied answer keeps waiting and is replaced by the finished one", () => {
  const half = answer(); half.answer!.status = "incomplete";
  assert.equal(handoffSync([pkg("p1"), half])?.step, "paste");
  const view = (answerId: string, status: "ok" | "incomplete", packageId = "p1") => ({ type: "handoffAnswer" as const, answer: { answerId, packageId, status, markdown: "", edits: [], needs: [], suggestAgy: false, needRound: 0 } });
  const ids = (s: ChatState) => s.items.flatMap((it) => (it.kind === "handoffAnswer" ? [it.answer.answerId] : []));
  const run = (...msgs: ReturnType<typeof view>[]) => msgs.reduce((s, msg) => reducer(s, { type: "host", msg } as never), initialState);
  assert.deepEqual(ids(run(view("a1", "incomplete"), view("a2", "ok"))), ["a2"]);
  assert.deepEqual(ids(run(view("a1", "ok"), view("a2", "ok"))), ["a1", "a2"]);
  assert.deepEqual(ids(run(view("a1", "incomplete", "p0"), view("a2", "ok"))), ["a1", "a2"]);
});
