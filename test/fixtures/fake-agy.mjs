// Simuliertes `agy acp` für Tests (NDJSON über stdio), nachgebaut nach docs/acp-capabilities.md.
//  - zwei Anmeldearten: oauth-personal (Abo, Gemini + Claude) und gemini-api-key (nur Gemini, braucht GEMINI_API_KEY)
//  - gemeinsamer Sitzungsspeicher: Ordner aus FAKE_AGY_STORE (eine JSON-Datei je Sitzung)
//  - Steuerdatei FAKE_AGY_CONTROL (JSON, wird bei jedem Prompt neu gelesen):
//      { empty: ["gemini"|"claude"|"api"], errorStyle: "rpc"|"text", workBeforeError: bool, delayMs: number }
//  - Protokoll aller Prompts und Optionswechsel: FAKE_AGY_LOG (eine JSON-Zeile je Ereignis)
// Aufruf: node fake-agy.mjs acp   |   node fake-agy.mjs conversations clean --yes <id>
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const store = process.env.FAKE_AGY_STORE;
if (!store) { process.stderr.write("FAKE_AGY_STORE missing\n"); process.exit(2); }
fs.mkdirSync(store, { recursive: true });
const file = (id) => path.join(store, `${id}.json`);

if (process.argv[2] === "conversations") {
  fs.rmSync(file(process.argv.at(-1)), { force: true });
  process.exit(0);
}

const control = () => { try { return JSON.parse(fs.readFileSync(process.env.FAKE_AGY_CONTROL, "utf8")); } catch { return {}; } };
const logEvent = (e) => { if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ pid: process.pid, ...e }) + "\n"); };

let api = false;
const MODELS_ABO = [["gemini-4-neon", "Gemini 4 Neon"], ["gemini-3.8-flash", "Gemini 3.8 Flash"], ["claude-sonnet-5-5", "Claude Sonnet 5.5"], ["claude-opus-5-5", "Claude Opus 5.5"]];
const MODELS_API = [["gemini-4-neon", "Gemini 4 Neon"], ["gemini-3.8-flash", "Gemini 3.8 Flash"]];
const models = () => (api ? MODELS_API : MODELS_ABO);
const thoughts = () => (api ? ["low", "high"] : ["low", "medium", "high", "xhigh"]);
const modes = () => (api ? ["default", "accept-edits", "plan"] : ["default", "accept-edits", "auto", "plan"]);
const pot = (model) => (api ? "api" : model.startsWith("claude") ? "claude" : "gemini");

const open = new Map(); // in diesem Prozess geöffnete Sitzungen → { model, thought, mode }
const load = (id) => JSON.parse(fs.readFileSync(file(id), "utf8"));
const save = (s) => fs.writeFileSync(file(s.id), JSON.stringify(s));
const cfg = (st) => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: st.model, options: models().map(([value, name]) => ({ value, name })) },
  { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: st.thought, options: thoughts().map((v) => ({ value: v, name: v })) },
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: st.mode, options: modes().map((v) => ({ value: v, name: v })) },
];
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const update = (sessionId, u) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const pendingPrompts = new Map(); // sessionId → finish(stopReason)

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) void handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));

async function handle(m) {
  if (!m.method) return;
  const p = m.params ?? {};
  const ok = (result) => out({ jsonrpc: "2.0", id: m.id, result });
  const err = (message, code = -32000) => out({ jsonrpc: "2.0", id: m.id, error: { code, message } });
  switch (m.method) {
    case "initialize":
      return ok({
        protocolVersion: 1,
        agentInfo: { name: "Fake ACP", version: "9.9.9" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} }, auth: { logout: {} } },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }, { id: "gemini-api-key", name: "Gemini API key" }],
      });
    case "authenticate":
      if (p.methodId === "gemini-api-key") {
        if (!process.env.GEMINI_API_KEY) return err("GEMINI_API_KEY is not set");
        api = true;
      }
      return ok({});
    case "session/new": {
      const s = { id: randomUUID(), history: [] };
      save(s);
      const st = { model: models()[0][0], thought: "low", mode: "default" };
      open.set(s.id, st);
      return ok({ sessionId: s.id, configOptions: cfg(st) });
    }
    case "session/load":
    case "session/resume": {
      let s;
      try { s = load(p.sessionId); } catch { return err(`session ${p.sessionId} not found`); }
      if (m.method === "session/load") {
        for (const h of s.history) update(s.id, { sessionUpdate: h.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text: h.text } });
      }
      const st = { model: models()[0][0], thought: "low", mode: "default" }; // Modus wird nicht mitgenommen (wie agy 1.5.27)
      open.set(s.id, st);
      return ok({ configOptions: cfg(st) });
    }
    case "session/close":
      open.delete(p.sessionId);
      return ok({});
    case "session/list":
      return ok({ sessions: fs.readdirSync(store).map((f) => ({ sessionId: f.replace(/\.json$/, "") })) });
    case "session/set_config_option": {
      const st = open.get(p.sessionId);
      if (!st) return err("session not loaded");
      if (p.configId === "model") { if (!models().some(([v]) => v === p.value)) return err(`unknown model ${p.value}`); st.model = p.value; }
      else if (p.configId === "thought_level") { if (!thoughts().includes(p.value)) return err(`unknown level ${p.value}`); st.thought = p.value; }
      else if (p.configId === "mode") { if (!modes().includes(p.value)) return err(`unknown mode ${p.value}`); st.mode = p.value; }
      logEvent({ ev: "set", sessionId: p.sessionId, configId: p.configId, value: p.value, api });
      return ok({ configOptions: cfg(st) });
    }
    case "session/cancel": {
      pendingPrompts.get(p.sessionId)?.("cancelled");
      return;
    }
    case "session/prompt": {
      const st = open.get(p.sessionId);
      if (!st) return err("session not loaded");
      const s = load(p.sessionId);
      const text = (p.prompt ?? []).map((b) => b.text ?? "").join(" ");
      const c = control();
      logEvent({ ev: "prompt", sessionId: p.sessionId, model: st.model, thought: st.thought, mode: st.mode, api, text });
      s.history.push({ role: "user", text });
      save(s);
      if (c.delayMs) {
        const stop = await new Promise((resolve) => {
          const t = setTimeout(() => resolve("end_turn"), c.delayMs);
          pendingPrompts.set(p.sessionId, (r) => { clearTimeout(t); resolve(r); });
        });
        pendingPrompts.delete(p.sessionId);
        if (stop === "cancelled") return ok({ stopReason: "cancelled" });
      }
      if ((c.empty ?? []).includes(pot(st.model))) {
        if (c.workBeforeError) {
          update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Starting the task…" } });
          update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: randomUUID(), kind: "edit", title: "Edit file", status: "completed" });
        }
        const msg = "RESOURCE_EXHAUSTED (429): You have exhausted your capacity on this model.";
        if (c.errorStyle === "text") {
          update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n⚠ agent executor error: generating and executing: Error 429, Message: ${msg}` } });
          return ok({ stopReason: "end_turn" });
        }
        return err(msg);
      }
      const answer = `[${st.model}] ${s.history.filter((h) => h.role === "user").map((h) => h.text).join(" | ")}`;
      s.history.push({ role: "agent", text: answer });
      save(s);
      update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
      return ok({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    }
    default:
      return err(`Method not found: ${m.method}`, -32601);
  }
}
