// Schwarm (/swarm) aus agy's brain-Ordner lesen:
//   brain/<Koordinator-Gespräch>/.system_generated/swarm/
//     swarm.json    – Kennung, Startzeit
//     members.json  – Titel + Mitglieder (Rolle, Modell, Phase, killed, Gesprächs-ID)
//     board.jsonl   – Pinnwand: {seq, agent, text, time, kind?}
//     plan.json     – optional: Ziel, Aufgaben je Mitglied, Themen (vom Koordinator geschrieben)
// Ob ein Mitglied gerade arbeitet, verrät agy nicht direkt; Levity schaut, wann sein Transcript zuletzt geschrieben wurde.
import fs from "node:fs";
import path from "node:path";
import type { SwarmMember, SwarmPost, SwarmState } from "../shared/protocol";

const BOARD_LIMIT = 300;
const WORKING_WINDOW_MS = 20_000;

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch { return undefined; }
}

function mtime(file: string): number | undefined {
  try { return fs.statSync(file).mtimeMs; } catch { return undefined; }
}

export function parseBoard(text: string): SwarmPost[] {
  const out: SwarmPost[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let p: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      p = parsed as Record<string, unknown>;
    } catch { continue; }
    if (typeof p.seq !== "number" || typeof p.text !== "string") continue;
    const body = p.text;
    out.push({
      seq: p.seq,
      agent: String(p.agent ?? "?"),
      text: body,
      time: p.time ? String(p.time) : undefined,
      kind: p.kind ? String(p.kind) : undefined,
      channel: p.channel ? String(p.channel) : undefined,
      done: /(^|\s)\[done\]/i.test(body),
      mentions: [...new Set([...body.matchAll(/@([\w.-]+)/g)].map((m) => m[1]))],
    });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

export function memberActivity(m: { killed?: boolean; desired_state?: string }, lastWrite: number | undefined, now: number): SwarmMember["activity"] {
  if (m.killed || /STOP|KILL/i.test(String(m.desired_state ?? ""))) return "stopped";
  if (lastWrite && now - lastWrite < WORKING_WINDOW_MS) return "working";
  return "waiting";
}

export function readSwarm(brainRoot: string, sessionId: string, now = Date.now()): SwarmState | null {
  const dir = path.join(brainRoot, sessionId, ".system_generated", "swarm");
  const meta = readJson(path.join(dir, "swarm.json"));
  const roster = readJson(path.join(dir, "members.json"));
  if (!meta && !roster) return null;
  let board: SwarmPost[] = [];
  try { board = parseBoard(fs.readFileSync(path.join(dir, "board.jsonl"), "utf8")); } catch { /* noch leer */ }
  const plan = readJson(path.join(dir, "plan.json"));
  const tasks: Record<string, string> = plan?.tasks && typeof plan.tasks === "object" && !Array.isArray(plan.tasks)
    ? (plan.tasks as Record<string, string>) : {};
  const rawMembers = roster?.members && typeof roster.members === "object" && !Array.isArray(roster.members)
    ? (roster.members as Record<string, unknown>) : {};
  const members: SwarmMember[] = Object.entries(rawMembers).map(([name, raw]) => {
    const m = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const conv = m.conversation_id ? String(m.conversation_id) : undefined;
    const lastWrite = conv ? mtime(path.join(brainRoot, conv, ".system_generated", "logs", "transcript.jsonl")) : undefined;
    const posts = board.filter((p) => p.agent === name);
    const model = m.applied_model ?? m.model ?? m.desired_model;
    return {
      name,
      role: String(m.role ?? "worker"),
      conversationId: conv,
      model: model ? String(model) : undefined,
      phase: m.phase ? String(m.phase) : undefined,
      killed: !!m.killed,
      activity: memberActivity({ killed: !!m.killed, desired_state: m.desired_state ? String(m.desired_state) : undefined }, lastWrite, now),
      lastActiveAt: lastWrite ? new Date(lastWrite).toISOString() : undefined,
      posts: posts.length,
      done: posts.some((p) => p.done),
      task: typeof tasks[name] === "string" ? tasks[name] : undefined,
    };
  }).sort((a, b) => (a.role === "coordinator" ? -1 : b.role === "coordinator" ? 1 : a.name.localeCompare(b.name)));
  const goal = plan?.goal && typeof plan.goal === "object" ? (plan.goal as { title?: unknown; line?: unknown }) : undefined;
  return {
    id: String(meta?.swarm_id ?? sessionId),
    title: roster?.title ? String(roster.title) : undefined,
    createdAt: meta?.created_at ? String(meta.created_at) : undefined,
    members,
    board: board.slice(-BOARD_LIMIT),
    totalPosts: board.length,
    goal: goal?.title ? { title: String(goal.title), line: goal.line ? String(goal.line) : undefined } : undefined,
    threads: Array.isArray(plan?.threads)
      ? plan.threads.map((rawT) => {
        const t = (rawT && typeof rawT === "object" ? rawT : {}) as Record<string, unknown>;
        return {
          id: String(t.id ?? ""),
          title: String(t.title ?? ""),
          goal: t.goal ? String(t.goal) : undefined,
          tasks: Array.isArray(t.tasks) ? t.tasks.map(String) : [],
        };
      })
      : [],
  };
}

/** Schlüssel für "hat sich etwas geändert?" (ohne Zeitstempel, die sich ständig ändern). */
export function swarmKey(s: SwarmState | null): string {
  if (!s) return "";
  return JSON.stringify([s.title, s.totalPosts, s.goal?.title, s.threads.length, s.members.map((m) => [m.name, m.activity, m.model, m.phase, m.killed, m.task])]);
}
