// SessionManager gegen einen simulierten Claude-Adapter: Neuverbinden, Prozessabbruch, Schließen, Schlüsselwechsel.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installVscode } from "./fixtures/vscode-stub";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "levity-mgr-"));
const store = path.join(dir, "claude");
fs.mkdirSync(store);
process.env.FAKE_CLAUDE_DIR = store;
const config: Record<string, unknown> = {
  "claude.acpPath": path.join(import.meta.dirname, "fixtures", "fake-claude-acp.mjs"),
  "claude.executablePath": process.execPath, "agyPath": path.join(dir, "no-agy.exe"), notifications: false,
};
const vs = installVscode({ config, workspace: dir });
const { SessionManager } = vs.require("../../src/sessions/manager.ts") as typeof import("../src/sessions/manager");
const mgr: any = new SessionManager(vs.context, vs.output);
after(async () => {
  await mgr.shutdown();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const log = (): any[] => { try { return fs.readFileSync(path.join(store, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
const messages = (p: any): any[] => p.panel.messages;
const answers = (p: any) => messages(p).filter((m) => m.type === "update" && m.update.sessionUpdate === "agent_message_chunk").map((m) => m.update.content.text);
const errors = (p: any) => messages(p).filter((m) => m.type === "error").map((m) => m.message);
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), "timed out"); };

test("reconnect does not replay the history into an open chat and keeps the chosen model", async () => {
  const p = await mgr.newSession("claude");
  await mgr.setConfig(p, "model", "haiku");
  assert.equal(await mgr.prompt(p, "one"), true);
  await mgr.reconnect(p);
  assert.deepEqual(answers(p), ["answer to one"]);
  assert.equal(p.configOptions[0].currentValue, "haiku");
  assert.equal(await mgr.prompt(p, "two"), true);
  assert.deepEqual(answers(p), ["answer to one", "answer to two"]);
  p.panel.dispose();
});

test("a chat that was never used survives a restart of the Claude process", async () => {
  const p = await mgr.newSession("claude");
  await mgr.reconnect(p);
  assert.equal(await mgr.prompt(p, "hello"), true);
  assert.deepEqual(errors(p), []);
  p.panel.dispose();
});

test("after a crash the next message loads the session first", async () => {
  const p = await mgr.newSession("claude");
  await mgr.prompt(p, "before");
  assert.equal(await mgr.prompt(p, "crash"), false);
  assert.equal(await mgr.prompt(p, "after"), true);
  assert.deepEqual(answers(p), ["answer to before", "answer to after"]);
  p.panel.dispose();
});

test("reconnect in one chat does not abort the answer of another", async () => {
  const a = await mgr.newSession("claude"), b = await mgr.newSession("claude");
  await mgr.prompt(a, "a1");
  const running = mgr.prompt(b, "slow");
  await until(() => log().some((e) => e.method === "session/prompt" && e.sessionId === b.sessionId));
  await mgr.reconnect(a);
  assert.equal(await running, true);
  assert.deepEqual(answers(b), ["answer to slow"]);
  assert.deepEqual(answers(a), ["answer to a1"]);
  assert.equal(await mgr.prompt(a, "a2"), true);
  a.panel.dispose(); b.panel.dispose();
});

test("closing a Claude tab closes its session", async () => {
  const p = await mgr.newSession("claude");
  const id = p.sessionId;
  p.panel.dispose();
  await until(() => log().some((e) => e.method === "session/close" && e.sessionId === id));
});

test("the command list arrives although a default model is applied first", async () => {
  await mgr.context.globalState.update("levity.defaultConfigs", { claude: { model: "opus" } });
  const probe = mgr.defaultConfigs("claude");
  assert.equal(probe.model, "opus");
  const p = await mgr.newSession("claude");
  await until(() => messages(p).some((m) => m.type === "update" && m.update.sessionUpdate === "available_commands_update"));
  assert.equal(p.configOptions[0].currentValue, "opus");
  await mgr.context.globalState.update("levity.defaultConfigs", {});
  p.panel.dispose();
});

test("a session that failed to open is loaded again, not replaced by an empty one", async () => {
  const id = "11111111-2222-3333-4444-555555555555";
  await mgr.openSession(id, "Old chat", "claude");
  const p = [...mgr.panels].find((x: any) => x.title === "Old chat") as any;
  assert.equal(p.sessionId, null);
  assert.equal(errors(p).length, 1);
  fs.writeFileSync(path.join(store, `${id}.json`), JSON.stringify([{ role: "agent_message_chunk", text: "old answer" }]));
  await mgr.reconnect(p);
  assert.equal(p.sessionId, id);
  assert.deepEqual(answers(p), ["old answer"]);
  p.panel.dispose();
});

test("closing a tab while it loads lets the session open again", async () => {
  const id = "11111111-2222-3333-4444-555555555555";
  const first = mgr.openSession(id, "Twice", "claude");
  await until(() => [...mgr.panels].some((x: any) => x.title === "Twice"));
  ([...mgr.panels].find((x: any) => x.title === "Twice") as any).panel.dispose();
  const second = mgr.openSession(id, "Twice", "claude");
  await Promise.all([first, second]);
  const open = [...mgr.panels].filter((x: any) => x.title === "Twice") as any[];
  assert.equal(open.length, 1);
  assert.equal(await mgr.prompt(open[0], "still there"), true);
  open[0].panel.dispose();
});

test("a key changed in another window reaches Claude with the next message", async () => {
  const p = await mgr.newSession("claude");
  await mgr.prompt(p, "k1");
  await vs.context.secrets.store("levity.claude.apiKey", "sk-ant-api03-test");
  assert.equal(await mgr.prompt(p, "k2"), true);
  const last = log().filter((e) => e.method === "session/prompt").at(-1);
  assert.equal(last.key, (await mgr.context.secrets.get("levity.claude.apiKey")));
  assert.deepEqual(answers(p), ["answer to k1", "answer to k2"]);
  p.panel.dispose();
});

test("sidebar, quota and new sessions follow the opened chat without touching the setting", async () => {
  config.defaultProvider = "agy";
  mgr.followedProvider = undefined;
  const claude = mgr.addPanel("c", false, "claude");
  assert.equal(mgr.sidebarState().defaultProvider, "claude", "opening a chat switches");
  const agy = mgr.addPanel("a", false, "agy");
  assert.equal(mgr.sidebarState().defaultProvider, "agy");
  claude.panel.focus();
  assert.equal(mgr.sidebarState().defaultProvider, "claude", "focusing a chat switches");
  await mgr.setDefaultProvider("agy");
  assert.equal(mgr.defaultProvider(), "agy", "a manual switch wins until another chat is opened");
  assert.equal(config.defaultProvider, "agy");
  claude.panel.dispose();
  agy.panel.dispose();
});

test("chat tabs come back after a reload, unused or broken ones are closed", async () => {
  const p = await mgr.newSession("claude");
  assert.equal(await mgr.prompt(p, "/grill-me login"), true);
  const id = p.sessionId;
  p.panel.dispose();
  const tab = () => { const t = vs.require("vscode").window.createWebviewPanel(); let closed = false; t.onDidDispose(() => { closed = true; }); return { t, closed: () => closed }; };
  const a = tab();
  await mgr.restoreChat(a.t, { sessionId: id, provider: "claude", title: "T" });
  assert.equal(a.closed(), false);
  const back = mgr.bySession.get(id);
  assert.equal(back.panel, a.t);
  await until(() => messages(back).some((m) => m.type === "replayDone"));
  assert.ok(messages(back).some((m) => m.update?.sessionUpdate === "user_message_chunk" && m.update.content.text.includes("levity-command")));
  for (const bad of [undefined, { sessionId: "../x" }, { sessionId: id, provider: "claude" }]) {
    const b = tab();
    await mgr.restoreChat(b.t, bad);
    assert.equal(b.closed(), true);
  }
  back.panel.dispose();
});
