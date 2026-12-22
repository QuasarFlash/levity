// Simulierter Claude-ACP-Adapter (NDJSON über stdio), nachgebaut nach @agentclientprotocol/claude-agent-acp 0.119:
//  - eine Sitzung wird erst mit der ersten Nachricht gespeichert; vorher scheitert session/load
//  - session/load spielt den Verlauf ab; die Befehlsliste kommt gleich nach session/new
//  - Prompt "crash" beendet den Prozess, "slow" braucht 400 ms
// FAKE_CLAUDE_DIR: Ordner für Sitzungen und log.jsonl
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const dir = process.env.FAKE_CLAUDE_DIR;
const file = (id) => path.join(dir, `${id}.json`);
const log = (e) => fs.appendFileSync(path.join(dir, "log.jsonl"), JSON.stringify({ pid: process.pid, key: process.env.ANTHROPIC_API_KEY, ...e }) + "\n");
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (sessionId, u) => out({ method: "session/update", params: { sessionId, update: u } });
const open = new Map();
const cfg = (s) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: s.model, options: ["default", "opus", "haiku"].map((v) => ({ value: v, name: v })) }];

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\n")) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) void handle(JSON.parse(line)); }
});
async function handle(m) {
  const p = m.params ?? {};
  const ok = (result) => out({ id: m.id, result });
  const err = (message) => out({ id: m.id, error: { code: -32002, message } });
  if (m.method !== "initialize") log({ method: m.method, sessionId: p.sessionId });
  switch (m.method) {
    case "initialize": return ok({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, fork: {}, list: {} } } });
    case "session/list": return ok({ sessions: [] });
    case "session/new": {
      const id = randomUUID();
      open.set(id, { model: "default", history: [] });
      ok({ sessionId: id, configOptions: cfg(open.get(id)) });
      return setTimeout(() => update(id, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "" }] }), 0);
    }
    case "session/load": {
      let history;
      try { history = JSON.parse(fs.readFileSync(file(p.sessionId), "utf8")); } catch { return err(`Session not found: ${p.sessionId}`); }
      open.set(p.sessionId, { model: "default", history });
      for (const h of history) update(p.sessionId, { sessionUpdate: h.role, content: { type: "text", text: h.text } });
      return ok({ configOptions: cfg(open.get(p.sessionId)) });
    }
    case "session/set_config_option": {
      const s = open.get(p.sessionId);
      if (!s) return err(`Session not found: ${p.sessionId}`);
      return setTimeout(() => { s.model = p.value; ok({ configOptions: cfg(s) }); }, 30);
    }
    case "session/close": open.delete(p.sessionId); return ok({});
    case "session/prompt": {
      const s = open.get(p.sessionId);
      if (!s) return err(`Session not found: ${p.sessionId}`);
      const text = p.prompt[0].text;
      if (text === "crash") process.exit(3);
      if (text === "slow") await new Promise((r) => setTimeout(r, 400));
      s.history.push({ role: "user_message_chunk", text }, { role: "agent_message_chunk", text: `answer to ${text}` });
      fs.writeFileSync(file(p.sessionId), JSON.stringify(s.history));
      update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer to ${text}` } });
      return ok({ stopReason: "end_turn" });
    }
    default: if (m.id !== undefined) err(`unknown ${m.method}`);
  }
}
