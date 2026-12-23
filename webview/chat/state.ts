// Übersetzt den Strom aus ACP-Updates in eine Zeitleiste für die Chat-Ansicht.
import type { AgentNode, AgentSupport, AvailableCommand, ChangeSet, ConfigOption, EditorContext, HandoffAnswerView, HandoffNotebookStatus, HandoffOpenResult, HandoffPreview, HostToChat, Mention, PermissionOption, PromptExtras, PromptUsage, ProviderId, QuotaWait, SavedPrompt, SessionUpdate, ToolCall, TurnReceipt, UsageGroup, WatchAlert } from "../../src/shared/protocol";
import { defaultConfigKey } from "../../src/shared/defaultConfig";
import { unpackAgentPayload } from "../../src/shared/agentPayload";
import { collapseClaudeCommand } from "../../src/shared/claudeCommands";
import { isCompactCommand } from "../../src/shared/cacheHealth";

export type Item =
  | { kind: "user"; id: string; text: string; queued?: boolean; attachments?: string[]; images?: string[]; mid?: string }
  // Automatische Zusammenfassung eines langen Gesprächs (kommt beim Laden als Nutzer-Nachricht an)
  | { kind: "compact"; id: string; text: string; mid?: string }
  | { kind: "changes"; id: string; set: ChangeSet; undone: string[] }
  | { kind: "text"; id: string; text: string; mid?: string }
  | { kind: "thought"; id: string; text: string; startedAt: number; endedAt?: number }
  | { kind: "tool"; id: string; call: ToolCall; startedAt: number; endedAt?: number }
  | { kind: "plan"; id: string; entries: { content: string; status: string }[] }
  | { kind: "permission"; id: string; requestId: number; toolCall: ToolCall; options: PermissionOption[]; resolved: boolean; choice?: string }
  | { kind: "notice"; id: string; tone: "error" | "info"; text: string; hint?: boolean }
  | { kind: "usage"; id: string; usage: PromptUsage; ms?: number }
  | { kind: "quota"; id: string; groups?: UsageGroup[]; error?: string; loading?: boolean }
  | { kind: "receipt"; id: string; receipt: TurnReceipt }
  | { kind: "watch"; id: string; alert: WatchAlert; dismissed?: boolean }
  | { kind: "budget"; id: string; used: number; budget: number; autoStopped?: boolean }
  // Gemini-Übergabe: Vorschau bzw. gesendetes Paket, übernommene Antwort, kurzer Hinweis
  | { kind: "handoff"; id: string; preview: HandoffPreview; sent?: { how: HandoffOpenResult; mac: boolean; followUp: boolean }; dismissed?: boolean }
  | { kind: "handoffAnswer"; id: string; answer: HandoffAnswerView; edits: Record<string, { state: "applied" | "rejected" | "failed" | "undone"; reason?: string }>; told?: string[]; discarded?: boolean }
  | { kind: "handoffNotice"; id: string; notice: "empty" | "package" | "foreign"; packageId?: string };

export interface ChatState {
  sessionId: string | null;
  provider?: ProviderId;
  title: string;
  items: Item[];
  busy: boolean;
  dispatching?: boolean;
  lastStopReason?: string;
  turnStartedAt?: number;
  lastActivityAt?: number;
  configOptions: ConfigOption[];
  commands: AvailableCommand[];
  context?: { used: number; size: number };
  lastUsage?: PromptUsage;
  replaying: boolean;
  resumed: boolean;
  queue: QueuedPrompt[];
  agents: AgentNode[];
  editorContext: EditorContext | null;
  quota?: UsageGroup[];
  /** Host weicht bei leerem Kontingent selbst aus → keine Limit-Karte vor dem Senden. */
  autoFallback?: boolean;
  /** Gemini-Reserve: eingerichtet/nutzbar? Läuft dieser Chat gerade dort? */
  reserve?: "none" | "ready" | "paused";
  inReserve?: boolean;
  prompts: SavedPrompt[];
  agentSupport?: AgentSupport;
  goalSince?: number; // Start des aktuellen Ziels (nur in dieser Ansicht bekannt)
  quotaWait?: QuotaWait | null; // Nachricht wartet auf freies Kontingent
  lastTurnError?: boolean; // letzte Antwort endete mit Fehler (1-Klick-Recovery)
  supportBanner?: { reason: "subagents" | "watchdog" | "replay"; count?: number } | null;
  dailyGuard?: { usedPct: number; limitPct: number };
  lastTurnEndAt?: number;
  ecoSettings?: { compactHintTokens: number; claudeCacheTtlMs: number; ecoContext: boolean };
  defaultConfigs: Record<string, string>;
  notebookState?: { status: HandoffNotebookStatus | null; error?: string };
  compactingTurn?: boolean;
  compacted?: boolean;
  compactCount?: number;
}

/** Eine abzuschickende Nachricht samt Anhängen (auch für die Warteschlange). */
export interface QueuedPrompt { id?: string; text: string; mentions?: Mention[]; extras?: PromptExtras; attachments?: string[] }

export const initialState: ChatState = {
  sessionId: null, title: "", items: [], busy: false, configOptions: [], commands: [],
  replaying: false, resumed: false, queue: [], agents: [], editorContext: null, prompts: [], defaultConfigs: {},
};

let seq = 0;
const nid = () => `i${++seq}`;

export type Action =
  | { type: "host"; msg: HostToChat }
  | { type: "hostBatch"; msgs: HostToChat[] }
  | { type: "localPrompt"; text: string; attachments?: string[]; images?: string[]; toldEdits?: string[] }
  | { type: "enqueue"; prompt: QueuedPrompt }
  | { type: "dequeue" }
  | { type: "unqueue"; id: string }
  | { type: "prioritizeQueue"; id: string }
  | { type: "clearQueue" }
  | { type: "quotaLoading" }
  | { type: "dismissWatch"; id: string }
  | { type: "dismissSupport" }
  | { type: "dismissHandoff"; id: string }
  | { type: "toggleAnswer"; id: string }
  | { type: "optimisticDefaultConfig"; configId: string; value: string; category?: string }
  | { type: "permissionChoice"; requestId: number; optionId: string | null };

function closeThought(items: Item[], now: number): Item[] {
  const last = items[items.length - 1];
  if (last?.kind === "thought" && !last.endedAt) {
    return [...items.slice(0, -1), { ...last, endedAt: now }];
  }
  return items;
}

/** Hinweise zur Zwischenablage gelten nur bis zum nächsten Schritt – sie sollen sich nicht stapeln. */
const withoutNotices = (items: Item[]) => items.filter((it) => it.kind !== "handoffNotice");

/** Der Agent erfährt mit dieser Nachricht von den übernommenen Gemini-Änderungen. */
function markTold(items: Item[], paths: string[]): Item[] {
  return items.map((it) => it.kind === "handoffAnswer"
    ? { ...it, told: [...new Set([...(it.told ?? []), ...paths.filter((p) => it.edits[p]?.state === "applied")])] } : it);
}

function mergeCall(a: ToolCall, b: Partial<ToolCall>): ToolCall {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v !== undefined && v !== null && k !== "sessionUpdate") out[k] = v;
  }
  return out as unknown as ToolCall;
}

export function reducer(state: ChatState, action: Action): ChatState {
  const now = Date.now();
  switch (action.type) {
    case "localPrompt":
      return {
        ...state,
        dispatching: true,
        lastTurnError: false,
        compactingTurn: isCompactCommand(action.text),
        compacted: false,
        goalSince: /^\s*\/goal\b/.test(action.text) ? now : state.goalSince,
        items: [...closeThought(action.toldEdits?.length ? markTold(state.items, action.toldEdits) : state.items, now), { kind: "user", id: nid(), text: action.text, attachments: action.attachments, images: action.images }],
      };
    case "enqueue":
      return { ...state, queue: [...state.queue, { ...action.prompt, id: action.prompt.id ?? `q${++seq}` }] };
    case "dequeue":
      return { ...state, queue: state.queue.slice(1) };
    case "unqueue":
      return { ...state, queue: state.queue.filter((q) => q.id !== action.id) };
    case "prioritizeQueue": {
      const target = state.queue.find((q) => q.id === action.id);
      if (!target) return state;
      return { ...state, queue: [target, ...state.queue.filter((q) => q.id !== action.id)] };
    }
    case "clearQueue":
      return { ...state, queue: [] };
    case "quotaLoading":
      return { ...state, items: [...state.items, { kind: "quota", id: nid(), loading: true }] };
    case "dismissWatch":
      return { ...state, items: state.items.map((it) => it.kind === "watch" && it.id === action.id ? { ...it, dismissed: true } : it) };
    case "dismissSupport":
      return { ...state, supportBanner: null };
    case "toggleAnswer":
      return { ...state, items: state.items.map((it) => it.kind === "handoffAnswer" && it.id === action.id ? { ...it, discarded: !it.discarded } : it) };
    case "dismissHandoff":
      return { ...state, items: withoutNotices(state.items).map((it) => it.kind === "handoff" && it.id === action.id ? { ...it, dismissed: true } : it) };
    case "optimisticDefaultConfig": {
      const next = { ...state.defaultConfigs };
      const key = defaultConfigKey({ id: action.configId, category: action.category });
      if (action.value) next[key] = action.value;
      else { delete next[key]; delete next[action.configId]; }
      return { ...state, defaultConfigs: next };
    }
    case "permissionChoice":
      return {
        ...state,
        items: state.items.map((it) => it.kind === "permission" && it.requestId === action.requestId
          ? { ...it, resolved: true, choice: action.optionId ?? "cancelled" } : it),
      };
    case "host":
      return hostReducer(state, action.msg, now);
    case "hostBatch":
      return action.msgs.reduce((s, m) => hostReducer(s, m, now), state);
  }
}

function hostReducer(state: ChatState, msg: HostToChat, now: number): ChatState {
  switch (msg.type) {
    case "init":
      return {
        ...state,
        sessionId: msg.init.sessionId,
        provider: msg.init.provider ?? "agy",
        title: msg.init.title,
        configOptions: msg.init.configOptions,
        resumed: msg.init.resumed,
        replaying: msg.init.resumed,
      };
    case "session":
      return { ...state, sessionId: msg.sessionId, lastTurnError: false, compactingTurn: false, compacted: false, configOptions: msg.configOptions.length ? msg.configOptions : state.configOptions };
    case "replayDone":
      return { ...state, replaying: false, lastTurnError: false, items: closeThought(state.items, now) };
    case "turnStart":
      return { ...state, busy: true, dispatching: false, compacted: false, turnStartedAt: now, lastActivityAt: now, lastTurnError: false };
    case "turnEnd": {
      let items = closeThought(state.items, now);
      items = items.map((it) => it.kind === "tool" && !it.endedAt ? { ...it, endedAt: now } : it);
      if (msg.stopReason === "cancelled") items = [...items, { kind: "notice", id: nid(), tone: "info", text: "Cancelled" }];
      if (msg.usage && (msg.usage.totalTokens || msg.usage.inputTokens || msg.usage.outputTokens)) {
        items = [...items, { kind: "usage", id: nid(), usage: msg.usage, ms: state.turnStartedAt ? now - state.turnStartedAt : undefined }];
      }
      const didCompact = !!state.compactingTurn && msg.stopReason !== "error" && msg.stopReason !== "cancelled";
      return {
        ...state,
        busy: false,
        dispatching: false,
        lastStopReason: msg.stopReason,
        turnStartedAt: undefined,
        lastActivityAt: undefined,
        lastTurnError: msg.stopReason === "error",
        context: didCompact ? undefined : state.context,
        lastTurnEndAt: didCompact ? undefined : (msg.stopReason === "error" ? state.lastTurnEndAt : now),
        compactingTurn: false,
        compacted: didCompact,
        compactCount: didCompact ? (state.compactCount ?? 0) + 1 : state.compactCount,
        items,
        lastUsage: msg.usage ?? state.lastUsage,
      };
    }
    case "hint":
      return { ...state, items: [...state.items, { kind: "notice", id: nid(), tone: "info", text: msg.message, hint: true }] };
    case "error":
      return { ...state, dispatching: false, compactingTurn: false, items: [...closeThought(state.items, now), { kind: "notice", id: nid(), tone: "error", text: msg.message }] };
    case "permission":
      return {
        ...state,
        lastActivityAt: now,
        items: [...closeThought(state.items, now), {
          kind: "permission", id: nid(), requestId: msg.requestId, toolCall: msg.toolCall, options: msg.options, resolved: false,
        }],
      };
    case "permissionResolved":
      return {
        ...state,
        lastActivityAt: now,
        items: state.items.map((it) => it.kind === "permission" && it.requestId === msg.requestId && !it.resolved
          ? { ...it, resolved: true, choice: it.choice ?? msg.choice ?? "cancelled" } : it),
      };
    case "agents":
      return { ...state, lastActivityAt: state.busy ? now : state.lastActivityAt, agents: unpackAgentPayload(msg.nodes, msg.definitions) };
    case "agentSupport":
      return { ...state, agentSupport: msg.support };
    case "editorContext":
      return { ...state, editorContext: msg.ctx };
    case "quota":
      return { ...state, quota: msg.groups };
    case "autoFallback":
      return { ...state, autoFallback: msg.available, reserve: msg.reserve, inReserve: !!msg.inReserve };
    case "quotaCard": {
      // die zuletzt angelegte Ladekarte füllen, sonst eine neue anhängen
      const card: Item = { kind: "quota", id: nid(), groups: msg.groups, error: msg.error };
      let idx = -1;
      state.items.forEach((it, i) => { if (it.kind === "quota" && it.loading) idx = i; });
      const items = idx >= 0 ? state.items.map((it, i) => i === idx ? { ...card, id: it.id } : it) : [...state.items, card];
      return { ...state, items, quota: msg.groups ?? state.quota };
    }
    case "changes":
      return { ...state, items: [...closeThought(state.items, now), { kind: "changes", id: nid(), set: msg.set, undone: [] }] };
    case "changesUndone":
      return {
        ...state,
        items: state.items.map((it) => it.kind === "changes" && it.set.id === msg.setId
          ? { ...it, undone: [...new Set([...it.undone, ...msg.paths])] } : it),
      };
    case "controlPrompt": // wird als kompakte Levity-Zeile angezeigt (siehe App)
      return { ...state, items: [...closeThought(state.items, now), { kind: "user", id: nid(), text: msg.text }] };
    case "prompts":
      return { ...state, prompts: msg.list };
    case "receipt":
      return { ...state, items: [...state.items, { kind: "receipt", id: nid(), receipt: msg.receipt }] };
    case "watchAlert":
      return { ...state, items: [...closeThought(state.items, now), { kind: "watch", id: nid(), alert: msg.alert }] };
    case "budgetHit":
      return { ...state, items: [...closeThought(state.items, now), { kind: "budget", id: nid(), used: msg.used, budget: msg.budget, autoStopped: msg.autoStopped }] };
    case "supportBanner":
      return { ...state, supportBanner: { reason: msg.reason, count: msg.count } };
    case "quotaWait":
      return { ...state, quotaWait: msg.wait };
    case "handoffPreview": {
      const idx = state.items.findIndex((it) => it.kind === "handoff" && it.preview.id === msg.preview.id);
      if (idx >= 0) return { ...state, items: state.items.map((it, i) => i === idx && it.kind === "handoff" ? { ...it, preview: msg.preview } : it) };
      return { ...state, items: [...closeThought(withoutNotices(state.items), now), { kind: "handoff", id: nid(), preview: msg.preview }] };
    }
    case "handoffSent":
      return {
        ...state,
        items: withoutNotices(state.items).map((it) => it.kind === "handoff" && it.preview.id === msg.id ? { ...it, sent: { how: msg.how, mac: msg.mac, followUp: msg.followUp } } : it),
      };
    case "handoffAnswer":
      return { ...state, items: [...closeThought(withoutNotices(state.items), now)
        // Halb kopierte Antwort: die neue ersetzt sie
        .filter((it) => !(it.kind === "handoffAnswer" && it.answer.status === "incomplete" && it.answer.packageId === msg.answer.packageId)), { kind: "handoffAnswer", id: nid(), answer: msg.answer, edits: {} }] };
    case "handoffNotice":
      return { ...state, items: [...withoutNotices(state.items), { kind: "handoffNotice", id: nid(), notice: msg.kind, packageId: msg.id }] };
    case "handoffEditState":
      return {
        ...state,
        items: state.items.map((it) => it.kind === "handoffAnswer" && it.answer.answerId === msg.answerId
          ? { ...it, edits: { ...it.edits, [msg.path]: { state: msg.state, reason: msg.reason } }, told: it.told?.filter((p) => p !== msg.path) } : it),
      };
    case "handoffNotebookState":
      return { ...state, notebookState: { status: msg.status, error: msg.error } };
    case "handoffRequest": // Composer gibt seinen Text an die Übergabe
    case "openAgentMapOverlay": // Agenten-Karte als Overlay in Chat App
    case "openMarkdownOverlay": // Markdown-Lese-Overlay in Chat App
    case "sendPrompt": // wird in App wie eine Nutzereingabe abgeschickt
    case "insertText":
    case "files":
    case "requestExport":
    case "sound":
    case "theme":
      return state; // wird im Composer/App behandelt
    case "dailyGuard":
      return { ...state, dailyGuard: { usedPct: msg.usedPct, limitPct: msg.limitPct } };
    case "ecoSettings":
      return { ...state, ecoSettings: { compactHintTokens: msg.compactHintTokens, claudeCacheTtlMs: msg.claudeCacheTtlMs, ecoContext: msg.ecoContext } };
    case "defaultConfigs":
      return { ...state, defaultConfigs: msg.defaults };
    case "update":
      return applyUpdate({ ...state, lastActivityAt: state.busy ? now : state.lastActivityAt }, msg.update, now);
  }
}

const COMPACT_SUMMARY = /^\s*This session is being continued from a previous conversation that ran out of context\b/;

function applyUpdate(state: ChatState, u: SessionUpdate, now: number): ChatState {
  const items = state.items;
  const last = items[items.length - 1];
  const contentText = (v: unknown) =>
    v && typeof v === "object" && typeof (v as { text?: unknown }).text === "string" ? (v as { text: string }).text : "";
  switch (u.sessionUpdate) {
    case "user_message_chunk": {
      const text = state.provider === "claude" ? collapseClaudeCommand(contentText(u.content)) : contentText(u.content);
      if (!state.replaying) return state; // eigene Prompts haben wir lokal schon eingetragen
      const mid = typeof u.messageId === "string" ? u.messageId : undefined;
      const { type, data, mimeType } = (u.content ?? {}) as { type?: string; data?: string; mimeType?: string };
      const image = type === "image" && data && /^image\/[\w.+-]+$/.test(mimeType ?? "") ? `data:${mimeType};base64,${data}` : undefined;
      if (!text && !image) return state;
      // Nur Teile derselben Nachricht zusammenfügen; ohne Kennung (agy) gilt direkt Aufeinanderfolgendes als eine
      if ((last?.kind === "user" || last?.kind === "compact") && last.mid === mid) {
        const next = last.kind === "user" && image ? { ...last, images: [...(last.images ?? []), image] } : { ...last, text: last.text + text };
        return { ...state, items: [...items.slice(0, -1), next] };
      }
      const item: Item = COMPACT_SUMMARY.test(text) ? { kind: "compact", id: nid(), text, mid }
        : { kind: "user", id: nid(), text, mid, images: image ? [image] : undefined };
      return { ...state, items: [...closeThought(items, now), item] };
    }
    case "agent_message_chunk": {
      const text = contentText(u.content);
      const mid = typeof u.messageId === "string" ? u.messageId : undefined;
      if (last?.kind === "text") {
        const gap = state.replaying && mid && last.mid && mid !== last.mid ? "\n\n" : "";
        return { ...state, items: [...items.slice(0, -1), { ...last, text: last.text + gap + text, mid: mid ?? last.mid }] };
      }
      return { ...state, items: [...closeThought(items, now), { kind: "text", id: nid(), text, mid }] };
    }
    case "agent_thought_chunk": {
      const text = contentText(u.content);
      if (last?.kind === "thought" && !last.endedAt) return { ...state, items: [...items.slice(0, -1), { ...last, text: last.text + text }] };
      return { ...state, items: [...items, { kind: "thought", id: nid(), text, startedAt: now }] };
    }
    case "tool_call":
    case "tool_call_update": {
      const tc = u as ToolCall;
      const idx = items.findIndex((it) => it.kind === "tool" && it.call.toolCallId === tc.toolCallId);
      const done = tc.status === "completed" || tc.status === "failed";
      if (idx >= 0) {
        const it = items[idx] as Extract<Item, { kind: "tool" }>;
        const next = { ...it, call: mergeCall(it.call, tc), endedAt: done ? (it.endedAt ?? now) : it.endedAt };
        return { ...state, items: [...items.slice(0, idx), next, ...items.slice(idx + 1)] };
      }
      return { ...state, items: [...closeThought(items, now), { kind: "tool", id: nid(), call: mergeCall({ toolCallId: tc.toolCallId }, tc), startedAt: now, endedAt: done ? now : undefined }] };
    }
    case "plan": {
      const entries = Array.isArray(u.entries) ? (u.entries as { content: string; status: string }[]) : [];
      const pIdx = items.map((i) => i.kind).lastIndexOf("plan");
      const lastUser = items.map((i) => i.kind).lastIndexOf("user");
      if (pIdx > lastUser && pIdx >= 0) {
        const p = items[pIdx] as Extract<Item, { kind: "plan" }>;
        return { ...state, items: [...items.slice(0, pIdx), { ...p, entries }, ...items.slice(pIdx + 1)] };
      }
      return { ...state, items: [...closeThought(items, now), { kind: "plan", id: nid(), entries }] };
    }
    case "usage_update":
      return { ...state, context: { used: Number(u.used ?? 0), size: Number(u.size ?? 0) }, compacted: state.compactingTurn ? state.compacted : false };
    case "available_commands_update":
      return { ...state, commands: Array.isArray(u.availableCommands) ? (u.availableCommands as AvailableCommand[]) : [] };
    case "config_option_update":
      return { ...state, configOptions: Array.isArray(u.configOptions) ? (u.configOptions as ConfigOption[]) : state.configOptions };
    case "current_mode_update":
      return {
        ...state,
        configOptions: state.configOptions.map((o) => o.id === "mode" ? { ...o, currentValue: String(u.currentModeId ?? o.currentValue) } : o),
      };
    case "session_info_update":
      return typeof u.title === "string" && u.title ? { ...state, title: u.title } : state;
    default:
      return state;
  }
}
