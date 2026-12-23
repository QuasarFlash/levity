// Typisierte Nachrichten zwischen Extension-Host und den Webviews.
import type { AnalyticsRange, AnalyticsSummary } from "./analytics";
import type { CacheMissReason } from "./cacheHealth";
import type { BudgetAction, WatchdogAction, WatchdogSensitivity } from "./firewall";
import type { MemberLive } from "./team";
import type { FallbackSetting } from "./fallback";
import type { ClaudeProviderStatus, ProviderId } from "./provider";
export type { ClaudeProviderStatus, ProviderId } from "./provider";
// Wird von beiden Seiten importiert – nur Typen, kein Laufzeitcode mit vscode-Abhängigkeit.

// ---------- ACP-Datentypen (so, wie agy 1.5.x sie sendet; siehe docs/acp-capabilities.md) ----------

export interface ConfigSelectOption { value: string; name: string; description?: string }
export interface ConfigOption {
  id: string;
  name: string;
  category?: string;
  type: "select";
  currentValue: string;
  options: ConfigSelectOption[];
}

export interface ToolCallContentText { type: "content"; content: { type: "text"; text: string } }
export interface ToolCallContentDiff { type: "diff"; path: string; oldText?: string | null; newText: string }
export type ToolCallContent = ToolCallContentText | ToolCallContentDiff | { type: string;[k: string]: unknown };

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

export interface ToolCall {
  toolCallId: string;
  name?: string;
  kind?: string; // read | edit | delete | move | search | execute | think | fetch | other
  title?: string;
  status?: ToolStatus;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: { path: string; line?: number }[];
  content?: ToolCallContent[];
}

export interface AvailableCommand { name: string; description?: string; input?: { hint?: string } | null }

export type SessionUpdate =
  | { sessionUpdate: "agent_message_chunk"; content: { type: string; text?: string }; messageId?: string }
  | { sessionUpdate: "agent_thought_chunk"; content: { type: string; text?: string } }
  | { sessionUpdate: "user_message_chunk"; content: { type: string; text?: string; data?: string; mimeType?: string }; messageId?: string }
  | ({ sessionUpdate: "tool_call" } & ToolCall)
  | ({ sessionUpdate: "tool_call_update" } & ToolCall)
  | { sessionUpdate: "plan"; entries: { content: string; status: string; priority?: string }[] }
  | { sessionUpdate: "usage_update"; used: number; size: number }
  | { sessionUpdate: "available_commands_update"; availableCommands: AvailableCommand[] }
  | { sessionUpdate: "config_option_update"; configOptions: ConfigOption[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "session_info_update"; title?: string }
  | { sessionUpdate: string;[k: string]: unknown };

export interface PermissionOption { optionId: string; name: string; kind: string }

export interface PromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  /** Claude only: new tokens written to the cache. They are not part of inputTokens. */
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

// ---------- Agenten-Struktur (aus agy's brain-Ordner, siehe src/agents/brain.ts) ----------

export type AgentState = "running" | "idle" | "done" | "failed" | "killed" | "unknown";

export interface AgentStep {
  index: number;
  kind: "tool" | "text" | "result" | "message" | "system";
  at?: string;
  text?: string;
  tool?: string;
  args?: Record<string, unknown>;
  tokens?: { input: number; output: number; cache: number };
  isError?: boolean;
}

export interface AgentMessage {
  id: string;
  from: string;
  to: string;
  title?: string;
  text: string;
  at: string;
}

export interface AgentDefinition {
  source: "custom" | "builtin";
  name: string;
  path?: string;
  description?: string;
  markdown: string;
}

export interface AgentNode {
  id: string;
  parentId: string | null; // null = Hauptagent der Sitzung
  toolCallId?: string; // invoke_subagent-Aufruf, der ihn gestartet hat
  typeName: string;
  role: string;
  state: AgentState;
  rawState?: string;
  prompt?: string; // Auftrag vom Elternagenten
  startedAt?: string;
  lastActivityAt?: string;
  turnAt?: string; // nur Hauptagent: Beginn der letzten Antwort, in der Unteragenten starteten
  model?: string; // tatsächlich genutztes Modell (aus dem Transcript)
  requestedModel?: string; // Model-Wert des invoke_subagent-Aufrufs (inherit/flash_lite/flash/pro)
  workspaceMode?: string; // Workspace-Wert des invoke_subagent-Aufrufs (inherit/branch/share)
  noRestart?: boolean; // Neustart mit anderem Modell gibt es nur bei Antigravity
  replacedBy?: { id: string; model: string }; // durch Levity mit anderem Modell neu gestartet
  tokens: { input: number; output: number; cache: number };
  stepCount: number;
  steps: AgentStep[]; // die letzten Schritte
  messages: AgentMessage[]; // an diesen Agenten zugestellte Nachrichten
  definition?: AgentDefinition;
}

/** Kontingent-Beleg einer Antwort (siehe src/shared/receipt.ts). */
export interface TurnReceipt {
  buckets: { group: string; window: string; used: number; remaining: number }[]; // used/remaining: 0..1
  agents: { id: string; role: string; main: boolean; model?: string; tokens: number; share: number }[];
  totalTokens: number;
  ms: number;
  /** Consumption could not be measured (e.g. own API key), so "no change" would be wrong. */
  quotaUnknown?: boolean;
  cache?: {
    hitRate: number;
    cachedTokens: number;
    inputTokens: number;
    isMiss: boolean;
    missReason?: CacheMissReason;
  };
}

/** Warnung des Schwarm-Wächters (siehe src/agents/watchdog.ts). */
export interface WatchAlert {
  agentId: string;
  role: string;
  model?: string;
  kind: "loop" | "stalled" | "burn";
  detail: string; // Werkzeug (loop), letzter Schritt (stalled), Tokens (burn)
  autoStopped?: boolean;
}

/** Nachricht wartet auf freies Kontingent; Levity schickt sie dann automatisch ab. */
export interface QuotaWait {
  text: string;
  group?: string; // Kontingent-Gruppe des Modells, falls bekannt
  resetAt?: string; // nächster Prüfzeitpunkt
}

// ---------- Schwarm-Replay (siehe src/agents/replay.ts) ----------

export interface ReplayStep {
  at: string;
  kind: AgentStep["kind"];
  tool?: string;
  label: string;
  tokens?: { input: number; output: number; cache: number };
  file?: string;
  fileOp?: "read" | "write" | "exec";
  isError?: boolean;
}
export interface ReplayAgent {
  id: string; parentId: string | null; role: string; typeName: string; model?: string;
  tokens: number; inputTokens?: number; outputTokens?: number; cacheTokens?: number;
  start?: string; end?: string; steps: ReplayStep[];
}
export interface ReplayAnalyticsMeta {
  turns: number;
  weeklyQuotaPct: number;
  reserveUsd: number;
  models: string[];
}
export interface ReplaySessionChoice {
  sessionId: string;
  title: string;
  updatedAt?: string;
  model?: string;
  tokens?: number;
}
export interface ReplayData {
  title: string; sessionId: string; start?: string; end?: string;
  agents: ReplayAgent[];
  messages: { from: string; to: string; at: string; title?: string; text: string }[];
  locale: string; version: string; createdAt: string;
  analytics?: ReplayAnalyticsMeta;
}
export type HostToReplay =
  | { type: "replay"; data: ReplayData; canExport: boolean; canOpenFiles?: boolean; sessions?: ReplaySessionChoice[]; compare?: ReplayData; initialMode?: "replay" | "compare" }
  | { type: "compareData"; data: ReplayData | null; error?: string }
  | ThemeMessage;
export type ReplayToHost =
  | { type: "ready" }
  | { type: "export"; compare?: boolean }
  | { type: "openLink"; href: string }
  | { type: "copy"; text: string; kind?: "pr" | "benchmark" }
  | { type: "selectCompare"; sessionId: string }
  | { type: "openFile"; path: string }
  | { type: "forkFromReplay"; prompt: string; title: string };

// ---------- Agent Studio (siehe src/agents/studio.ts) ----------

export interface StudioAgent {
  name: string;
  description: string;
  model: "inherit" | "flash" | "pro";
  tools: string[];
  subagent: boolean;
  mainAgent: boolean;
  commandExecutionPolicy: "sandbox" | "auto" | "eager" | "off";
  /** false: nur die unten gewählten MCP-Server, Plugins und Skills (sonst zusätzlich zu Ihren eigenen). */
  inheritCustomizations: boolean;
  /** Eigene MCP-Server des Agenten – nur zur Anzeige; die Definition (mit Zugangsdaten) bleibt im Host. */
  mcpServers: AgentMcpRef[];
  /** Absolute Pfade (bzw. unverändert, wenn nicht auflösbar) – beim Speichern relativ zur Agentendatei. */
  plugins: string[];
  skills: string[];
  body: string;
  scope: "workspace" | "global";
  path?: string;
}
export interface AgentMcpRef { name: string; target: string; secrets: boolean }
export interface AgentResource { path: string; name: string; origin: "workspace" | "global" | "plugin"; plugin?: string; description?: string }
/** Zur Auswahl im Agenten-Formular: eingerichtete MCP-Server, installierte Plugins und Skills. */
export interface AgentResources { mcp: AgentMcpRef[]; plugins: AgentResource[]; skills: AgentResource[] }
/** Mitglied einer Team-Vorlage. `after`: IDs der Mitglieder, auf deren Ergebnis es aufbaut (startet danach). */
export interface TeamMember { id?: string; agent: string; model: SubagentModel; brief: string; after?: string[] }
export interface TeamPreset { id: string; name: string; members: TeamMember[]; scope?: "workspace" | "global"; path?: string }
/** Was das Studio beim Öffnen zeigen soll (aus der Seitenleiste oder „Als Agent/Team speichern“). */
export interface StudioFocus {
  tab: "agents" | "teams";
  path?: string;
  teamId?: string;
  create?: boolean;
  draftAgent?: Partial<StudioAgent>;
  draftTeam?: { name: string; members: TeamMember[] };
}
/** Kurzfassung für den Abschnitt „Agenten“ in der Seitenleiste. */
/** Laufendes (oder gerade beendetes) Team in einem Chat – für die Live-Ansicht der Team-Leinwand. */
export interface TeamLiveInfo {
  teamId: string; sessionId: string; title: string; startedAt: string;
  leadBusy: boolean; closed: boolean;
  members: MemberLive[];
}
export interface StudioSummary {
  agents: { name: string; scope: StudioAgent["scope"]; model: StudioAgent["model"]; description: string; path: string }[];
  teams: { id: string; name: string; members: string[]; crew: TeamMember[] }[];
}
export type HostToStudio =
  | { type: "init"; locale: string; hasWorkspace: boolean }
  | { type: "state"; agents: StudioAgent[]; teams: TeamPreset[]; builtins: string[]; resources: AgentResources }
  | { type: "saved"; path: string }
  | { type: "teamSaved"; id: string; path: string }
  | { type: "error"; message: string }
  | { type: "focus"; focus: StudioFocus }
  | { type: "teamLive"; lives: TeamLiveInfo[] }
  | ThemeMessage;
export type StudioToHost =
  | { type: "ready" }
  | { type: "saveAgent"; agent: StudioAgent; previousPath?: string }
  | { type: "deleteAgent"; path: string; name: string }
  | { type: "openFile"; path: string }
  | { type: "tryAgent"; name: string }
  | { type: "saveTeam"; team: TeamPreset; previousPath?: string }
  | { type: "deleteTeam"; path: string; name: string }
  | { type: "runTeam"; teamId: string; path?: string; task: string }
  | { type: "openChat"; sessionId: string; title: string }
  | { type: "openAgentMap"; sessionId: string }
  | { type: "dismissLive"; teamId: string };

/** Ob die Agenten-Ansichten (aus dem undokumentierten brain-Ordner) mit dieser agy-Version funktionieren. */
export interface AgentSupport {
  status: "ok" | "untested" | "unavailable";
  testedWith: string;
  agyVersion?: string;
  reason?: string;
}

// ---------- Kontext-Leiste, Bilder, Änderungen ----------

/** Was im zuletzt aktiven Editor offen ist (für die Kontext-Chips über dem Eingabefeld). */
export interface EditorContext {
  path: string;
  rel: string;
  languageId: string;
  version?: number;
  selection?: { startLine: number; endLine: number; text: string };
  problems: { line: number; severity: "error" | "warning"; message: string }[];
}

export interface ImageAttachment { mimeType: string; data: string; name?: string } // data = Base64 ohne Präfix

/** Was zusätzlich zum Text mitgeschickt wird. */
export interface PromptExtras {
  file?: boolean;
  selection?: boolean;
  problems?: boolean;
  images?: ImageAttachment[];
  /** Von Gemini (Web) übernommene Dateien, von denen der Agent noch nichts weiß. */
  geminiEdits?: string[];
}

export interface ChangedFile {
  path: string;
  rel: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
  undoable: boolean; // Ausgangsstand bekannt?
}
export interface ChangeSet { id: string; files: ChangedFile[] }

// ---------- Gemini-Übergabe (src/handoff) ----------

export type HandoffLevel = "question" | "normal" | "large";
export type HandoffMode = "chat" | "plan" | "grill" | "review" | "opinion" | "edit";
/** Freies Gespräch in Gemini (Web), erst /handoff liefert den Block für Levity. */
export const isTalkMode = (m: HandoffMode): boolean => m === "chat" || m === "plan" || m === "grill";
export interface HandoffMirror {
  summary?: string;
  thoughts?: string;
  plan?: string;
  changes?: string;
  toolErrors?: string;
  rels?: string[];
  sinceItemId?: string;
  /** Erstes Paket dieses Chats: Gemini kennt noch nichts, also normal vorstellen. */
  first?: boolean;
}
export interface HandoffPartView {
  key: string;
  kind: string;
  label: string;
  tokens: number;
  truncated: boolean;
  excluded: boolean;
  /** Folgepaket: dem Gemini-Chat schon bekannt und unverändert. */
  known: boolean;
  /** Wegen des Budgets ganz weggelassen. */
  dropped: boolean;
  removable: boolean;
}
export interface HandoffFindingView { id: string; part: string; line: number; kind: string; sample: string; unredacted: boolean }
export interface HandoffPreview {
  id: string;
  level: HandoffLevel;
  mode: HandoffMode;
  isMirror?: boolean;
  question: string;
  parts: HandoffPartView[];
  totalTokens: number;
  budget: number;
  overBudget: boolean;
  findings: HandoffFindingView[];
  skipped: { label: string; reason: string }[];
  /** Es läuft schon ein Gemini-Chat aus diesem Levity-Chat. */
  canFollowUp: boolean;
  newChat: boolean;
  /** Schlankmodus aktiv: Projektwissen und Projektkarte ausgelassen (Notebook-Pack). */
  slim?: boolean;
  needRound: number;
  /** Hinweis für schlanke AGENTS.md / GEMINI.md (nur wenn fehlend oder > KNOWLEDGE_WARN_TOKENS). */
  agentsMd?: { state: "missing" | "large"; file?: string; tokens?: number };
}
export interface HandoffNotebookStatus {
  exists: boolean;
  stale: boolean;
  reason: "missing" | "changed" | "ok";
  outputPath: string;
  external: boolean;
  estimatedTokens: number;
  fileCount: number;
  indexedFiles: number;
  redactionCount: number;
  updatedAt?: string;
}
export type HandoffOpenResult = "app" | "integrated" | "external" | "focused" | "switch";
export interface HandoffEditView {
  path: string;
  ok: boolean;
  reason?: string;
  isNew?: boolean;
  added?: number;
  removed?: number;
  state?: "applied" | "rejected" | "failed" | "undone";
}
export interface HandoffAnswerView {
  answerId: string;
  packageId?: string;
  status: "ok" | "incomplete" | "plain" | "foreign";
  markdown: string;
  edits: HandoffEditView[];
  needs: string[];
  /** Zweite Nachforderung: lieber agy fragen. */
  suggestAgy: boolean;
  needRound: number;
  /** Arbeitsweise des Pakets, auf das geantwortet wurde. */
  mode?: HandoffMode;
}

// ---------- Chat-Webview ----------

/** Im Chat-Overlay formatiert angezeigte Markdown-Datei (z. B. walkthrough.md). */
export interface MarkdownOverlayDoc {
  path: string;
  title: string;
  rel: string;
  content: string;
  line?: number;
}

export interface ChatInit {
  sessionId: string | null; // null = Sitzung wird gerade angelegt
  title: string;
  configOptions: ConfigOption[];
  locale: string;
  resumed: boolean;
  workspace?: string; // Arbeitsordner, für relative Pfade
  notificationSound?: boolean;
  provider?: ProviderId;
}

export type HostToChat =
  | { type: "init"; init: ChatInit }
  | { type: "session"; sessionId: string; configOptions: ConfigOption[] }
  | { type: "update"; update: SessionUpdate }
  | { type: "permission"; requestId: number; toolCall: ToolCall; options: PermissionOption[] }
  | { type: "permissionResolved"; requestId: number; choice?: string }
  | { type: "turnStart" }
  | { type: "turnEnd"; stopReason: string; usage?: PromptUsage }
  | { type: "replayDone" }
  | { type: "error"; message: string }
  | { type: "hint"; message: string } // kurzer Hinweis, z. B. automatisch gewähltes Modell
  | { type: "insertText"; text: string; mentions?: Mention[] }
  | { type: "files"; requestId: number; files: Mention[] }
  | { type: "agents"; nodes: AgentNode[]; definitions?: Record<string, AgentDefinition> }
  | { type: "agentSupport"; support: AgentSupport }
  | { type: "controlPrompt"; text: string } // von Levity selbst an den Hauptagenten gesendet
  | { type: "editorContext"; ctx: EditorContext | null }
  | { type: "quota"; groups: UsageGroup[] }
  | { type: "quotaCard"; groups?: UsageGroup[]; error?: string } // Antwort auf /usage
  | { type: "changes"; set: ChangeSet }
  | { type: "changesUndone"; setId: string; paths: string[] }
  | { type: "prompts"; list: SavedPrompt[] }
  | { type: "requestExport" } // Webview soll den Verlauf als Markdown liefern
  | { type: "receipt"; receipt: TurnReceipt }
  | { type: "watchAlert"; alert: WatchAlert }
  | { type: "quotaWait"; wait: QuotaWait | null }
  /** Levity weicht bei leerem Kontingent selbst aus (dann keine Limit-Karte vor dem Senden). */
  | { type: "autoFallback"; available: boolean; reserve?: ReserveState; inReserve?: boolean }
  | { type: "budgetHit"; used: number; budget: number; autoStopped?: boolean }
  | { type: "dailyGuard"; usedPct: number; limitPct: number }
  | { type: "ecoSettings"; compactHintTokens: number; claudeCacheTtlMs: number; ecoContext: boolean }
  | { type: "defaultConfigs"; defaults: Record<string, string> }
  | { type: "supportBanner"; reason: "subagents" | "watchdog" | "replay"; count?: number }
  | { type: "sendPrompt"; text: string; mentions?: Mention[]; extras?: PromptExtras } // wie vom Nutzer abgeschickt (z. B. „Mit agy beheben“)
  | { type: "sound"; kind: "done" | "approval" }
  /** Gemini-Übergabe: Vorschau (neu oder ersetzt die mit derselben id). */
  | { type: "handoffPreview"; preview: HandoffPreview }
  | { type: "handoffSent"; id: string; how: HandoffOpenResult; mac: boolean; followUp: boolean }
  | { type: "handoffAnswer"; answer: HandoffAnswerView }
  | { type: "handoffNotice"; kind: "empty" | "package" | "foreign"; id?: string }
  | { type: "handoffEditState"; answerId: string; path: string; state: "applied" | "rejected" | "failed" | "undone"; reason?: string }
  | { type: "handoffNotebookState"; status: HandoffNotebookStatus | null; error?: string }
  /** Befehl levity.sendToGemini: Text im Eingabefeld an die Übergabe geben. */
  | { type: "handoffRequest" }
  /** Agenten-Karte als Overlay direkt im Chat öffnen (statt neuem Tab). */
  | { type: "openAgentMapOverlay" }
  /** Markdown-Datei formatiert als Lese-Overlay im Chat anzeigen (statt neuem Editor-Tab). */
  | { type: "openMarkdownOverlay"; doc: MarkdownOverlayDoc }
  | ThemeMessage;

/** Gespeicherte Vorlage aus der Prompt-Bibliothek. */
export interface SavedPrompt { id: string; name: string; text: string }

/** Akzentfarbe (Einstellung levity.accent) – geht an alle Webviews. */
export interface ThemeMessage { type: "theme"; brand: string; brand2: string }

export type HostToAgentMap =
  | { type: "init"; title: string; locale: string; workspace?: string }
  | { type: "agents"; nodes: AgentNode[]; definitions?: Record<string, AgentDefinition>; title: string }
  | { type: "agentSupport"; support: AgentSupport }
  | ThemeMessage;

export type AgentMapToHost =
  | { type: "ready" }
  | { type: "openLink"; href: string }
  | { type: "copy"; text: string }
  | { type: "openDefinition"; path: string }
  | { type: "openFile"; path: string; line?: number }
  | { type: "dockBeside" }
  | { type: "restartSubagent"; agentId: string; model: SubagentModel };

/** Erlaubte Model-Werte von invoke_subagent (agy 1.5.27). */
export type SubagentModel = "inherit" | "flash_lite" | "flash" | "pro";

/** Eine per @ erwähnte Datei: `rel` steht im Text, `path` ist der absolute Pfad. */
export interface Mention { rel: string; path: string }

export type ChatToHost =
  | { type: "ready" }
  | { type: "prompt"; text: string; mentions?: Mention[]; extras?: PromptExtras; switchModel?: { configId: string; value: string } }
  | { type: "findFiles"; requestId: number; query: string }
  | { type: "cancel" }
  | { type: "permissionResponse"; requestId: number; optionId: string | null }
  | { type: "setConfig"; configId: string; value: string }
  | { type: "setDefaultConfig"; configId: string; value: string; category?: string }
  | { type: "openLink"; href: string; basePath?: string; forceEditor?: boolean }
  | { type: "copy"; text: string }
  | { type: "showDiff"; path: string; oldText?: string | null; newText: string; applied?: boolean }
  | { type: "openAgentMap" }
  | { type: "openDefinition"; path: string }
  | { type: "restartSubagent"; agentId: string; model: SubagentModel }
  | { type: "queueForQuota"; text: string; mentions?: Mention[]; extras?: PromptExtras } // senden, sobald das Kontingent zurück ist
  | { type: "cancelQuotaWait" }
  | { type: "openReplay" }
  | { type: "openUrl"; url: string }
  | { type: "showChange"; setId: string; path: string }
  | { type: "undoChanges"; setId: string; paths?: string[] } // ohne paths = alle
  | { type: "restoreCheckpoint"; setIds: string[]; promptPreview?: string }
  | { type: "forkSession"; promptText?: string }
  | { type: "copyPrSummary"; markdown: string }
  | { type: "exportMarkdown"; markdown: string }
  | { type: "savePrompt"; text: string }
  | { type: "deletePrompt"; id: string }
  | { type: "showCommandLog" }
  | { type: "reconnect" }
  | { type: "dismissSupport" }
  | { type: "openSponsor" }
  | { type: "openStudio"; focus?: StudioFocus }
  | { type: "runCommand"; command: LevityCommandId }
  | { type: "handoffPrepare"; question: string; mentions?: Mention[]; extras?: PromptExtras; chatContext?: string; mode?: HandoffMode; level?: HandoffLevel; mirror?: HandoffMirror; quickCopy?: boolean; newChat?: boolean; slim?: boolean }
  | { type: "handoffUpdate"; id: string; level?: HandoffLevel; mode?: HandoffMode; toggle?: string; unredact?: string; newChat?: boolean; slim?: boolean; addFiles?: boolean }
  | { type: "handoffCopy"; id: string }
  | { type: "handoffRecopy"; id: string }
  | { type: "handoffPreviewRaw"; id: string }
  | { type: "handoffPaste"; force?: boolean }
  | { type: "handoffNeed"; answerId: string }
  | { type: "handoffApply"; answerId: string; path: string }
  | { type: "handoffApplyAll"; answerId: string }
  | { type: "handoffUndoAll"; answerId: string }
  | { type: "handoffNotebookStatus" }
  | { type: "handoffNotebookExport" }
  | { type: "handoffNotebookReveal" }
  | { type: "handoffToAgy"; answerId: string; brief?: boolean; updateAgents?: boolean }
  | { type: "handoffToAgyRaw"; text: string }
  | { type: "handoffSuggestAgents" }
  | { type: "handoffOpenExternal" }
  | { type: "continueInClaude"; pendingPrompt?: string; recentContext?: string };

/** Befehle, die das Slash-Menü im Host auslösen darf. */
export type LevityCommandId = "levity.setupClaudeKey" | "levity.setupGeminiReserve" | "levity.newSession" | "levity.newClaudeSession" | "levity.manageMcp" | "levity.openCatalog" | "levity.whatsNew" | "levity.login" | "levity.refresh" | "levity.openSettings" | "levity.showUsage" | "levity.switchAccount" | "levity.openAnalytics";

// ---------- Sidebar-Webview ----------

export interface UsageBucket {
  id: string;
  name: string;
  window: string; // "5h" | "weekly"
  remainingFraction: number; // 0..1
  resetTime?: string;
  disabled?: boolean;
  description?: string;
}
export interface UsageGroup { name: string; description?: string; buckets: UsageBucket[] }

export interface SessionListItem {
  sessionId: string;
  title: string;
  cwd?: string;
  updatedAt?: string;
  provider?: ProviderId;
  open: boolean; // als Tab geöffnet
  busy: boolean; // Turn läuft gerade
  agents?: number; // laufende Unteragenten
  pinned?: boolean; // angepinnt
  waitingApproval?: boolean; // wartet auf Freigabe
  lastError?: boolean; // letzte Antwort endete mit Fehler
}

export interface AgyStatus {
  found: boolean;
  /** Die erste Suche nach agy läuft noch – noch nicht „nicht gefunden“ anzeigen. */
  checking?: boolean;
  path?: string;
  version?: string;
  error?: string;
}

/** Einstiegs-Assistent: was fehlt noch, bis Levity arbeiten kann? */
export type SetupStep = "install" | "update" | "login" | "ready";
export interface SetupInfo {
  step: SetupStep;
  installCommand: string;
  minVersion: string;
  outdatedVersion?: string; // gefundene, zu alte Version
  loginError?: string; // Fehlertext, an dem die fehlende Anmeldung erkannt wurde
  waiting?: "install" | "update" | "login"; // Levity wartet auf das Ende eines Terminal-Schritts (Ausweichweg)
  /** Läuft gerade eine Installation/Aktualisierung im Hintergrund? */
  job?: SetupJobState;
  /** Anmeldewege, die agy anbietet (aus ACP `initialize`). */
  authMethods?: AuthMethodInfo[];
  /** Läuft gerade eine Anmeldung (Methoden-ID)? */
  signingIn?: string;
  /** Anmelde-Link, falls agy den Browser nicht selbst öffnen konnte. */
  authUrl?: string;
}

export interface AuthMethodInfo { id: string; name: string; description?: string }

export interface SetupJobState {
  kind: "install" | "update";
  status?: string;
  progress?: number; // 0–1, wenn bekannt
  log: string[];
  error?: string;
  done?: boolean;
}

/** Angemeldetes Konto, so weit agy es verrät. */
export interface AccountInfo {
  signedIn: boolean;
  method?: string; // Name des Anmeldewegs, z. B. "Log in with Google"
  canLogout: boolean;
  reserve?: ReserveInfo;
}

/** Gemini-Reserve: none = nicht eingerichtet, ready = nutzbar, paused = vorübergehend nicht (Fehler, Grenze). */
export type ReserveState = "none" | "ready" | "paused";

/** Gemini-Reserve (eigener API-Schlüssel) für den Kontobereich der Seitenleiste. */
export interface ReserveInfo {
  state: ReserveState;
  /** Chats, die gerade in der Reserve laufen. */
  chats: number;
  /** Grund einer Pause (credit = Google meldet leeres Prepaid-Guthaben, limit = Stoppgrenze erreicht). */
  paused?: "error" | "key" | "limit" | "credit";
  pausedUntil?: string;
  /** Geschätzte Kosten: seit dem eingetragenen Guthaben, sonst in diesem Monat. */
  budget: ReserveBudgetView;
}

/** Anzeige des Reserve-Zählers (alle Beträge in $, geschätzt). */
export interface ReserveBudgetView {
  /** Guthaben laut AI Studio, vom Nutzer eingetragen. */
  balanceUsd?: number;
  setAt?: string;
  /** Ab hier pausiert Levity die Reserve. */
  stopUsd?: number;
  spentUsd: number;
  tokens: number;
  cachedTokens: number;
}

// ---------- Werkzeuge: MCP-Server, Plugins, Zeitpläne ----------

export interface McpServerInfo { name: string; type: "stdio" | "http"; target: string; disabled: boolean }
export interface PluginInfo { name: string; enabled: boolean; version?: string; source?: string; skills: string[] }
export interface ScheduleInfo {
  id: string;
  name: string;
  description?: string;
  cron: string;
  timeZone?: string;
  prompt: string;
  reuse: boolean;
  path: string;
}
/** Eintrag aus einem Plugin-Katalog (marketplace.json). */
export interface CatalogPlugin {
  name: string;
  marketplace: string;
  official: boolean;
  displayName: string;
  description: string;
  version?: string;
  author?: string;
  categories: string[];
  keywords: string[];
  homepage?: string;
  logo?: string;
  prompts: string[];
  hasMcp: boolean;
  recommended: boolean;
}

/** Empfohlener MCP-Server (feste Liste in src/agy/catalog.ts). */
export interface CatalogMcp {
  name: string;
  title: string;
  description: string;
  command?: string[]; // stdio
  url?: string; // http
  requires?: string;
  needsWorkspace?: boolean;
  homepage?: string;
}

export type HostToCatalog =
  | { type: "init"; locale: string; tab?: CatalogTab }
  | { type: "catalog"; plugins: CatalogPlugin[]; mcp: CatalogMcp[]; errors: string[]; loading: boolean; workspace?: string }
  | { type: "installed"; plugins: string[]; mcp: string[]; busy?: string }
  | { type: "picked"; purpose: "plugin" | "skill"; path: string }
  | { type: "customResult"; kind: CustomKind; ok: boolean; message: string }
  | ThemeMessage;

export type CatalogTab = "plugins" | "mcp" | "custom";
export type CustomKind = "mcp" | "plugin" | "skill";

export type CatalogToHost =
  | { type: "ready" }
  | { type: "reload" }
  | { type: "installPlugin"; name: string; marketplace: string }
  | { type: "addMcp"; name: string }
  | { type: "addCustomMcp"; name: string; target: string; headers: string[]; env: string[] }
  | { type: "installCustomPlugin"; source: string }
  | { type: "addSkill"; source: string; scope: "workspace" | "global" }
  | { type: "pickFolder"; purpose: "plugin" | "skill" }
  | { type: "openLink"; href: string }
  | { type: "openSidebar" };

export interface SkillInfo { name: string; description?: string; /** Pfad der SKILL.md */ path: string; scope: "workspace" | "global" }
export interface ToolsState {
  mcp: McpServerInfo[];
  plugins: PluginInfo[];
  schedules: ScheduleInfo[];
  skills?: SkillInfo[];
  pluginsError?: string;
  busy?: string; // Name des Eintrags, an dem gerade gearbeitet wird
}

export interface SidebarState {
  agy: AgyStatus;
  setup: SetupInfo;
  account: AccountInfo;
  remote?: RemoteControlInfo;
  /** agy lehnt das Konto ab („Eligibility check failed“). */
  eligibility?: { kind: "age" | "verify" | "other"; url?: string; message: string };
  tier?: string;
  usage?: UsageGroup[];
  /** levity.sidebar.hiddenQuotaGroups: Namensteile ausgeblendeter Kontingent-Gruppen. */
  hiddenQuotaGroups?: string[];
  usageError?: string;
  sessions: SessionListItem[];
  sessionsError?: string;
  workspaceCwd?: string;
  loading: boolean;
  locale: string;
  tools?: ToolsState;
  studio?: StudioSummary;
  /** levity.quotaFallback / levity.fallbackModel – in der Seitenleiste einstellbar. */
  fallback?: { mode: FallbackSetting; preferred?: string };
  /** Standard-Provider für „Neu“ in der Seitenleiste (`agy` | `claude`). */
  defaultProvider?: ProviderId;
  /** Status des lokalen Claude-ACP-Backends (`@agentclientprotocol/claude-agent-acp`). */
  claude?: ClaudeProviderStatus;
}

export type HostToSidebar =
  | { type: "state"; state: SidebarState }
  /** Startanimation (einmal pro Fensterstart). */
  | { type: "splash" }
  | { type: "searchResults"; query: string; hits: { sessionId: string; snippet: string }[] }
  | ThemeMessage;

/** Remote Control (agy remote-control): Sitzungen am Handy oder im Web weiterführen. */
export interface RemoteControlInfo { status: "running" | "stopped" | "unregistered" | "unknown"; instance?: string; busy?: boolean; error?: string; text?: string }

export type SidebarToHost =
  | { type: "ready" }
  | { type: "newSession"; provider?: ProviderId }
  | { type: "openSession"; sessionId: string; title: string; provider?: ProviderId }
  | { type: "togglePin"; sessionId: string }
  | { type: "renameSession"; sessionId: string; title: string }
  | { type: "deleteSession"; sessionId: string; title: string; provider?: ProviderId }
  | { type: "setDefaultProvider"; provider: ProviderId }
  | { type: "installClaudeAcp" }
  | { type: "refreshClaude" }
  | { type: "claudeKey"; action: "setup" | "remove" }
  | { type: "refresh" }
  | { type: "login"; methodId?: string }
  | { type: "cancelLogin" }
  | { type: "loginTerminal" }
  | { type: "logout"; switchAccount?: boolean }
  | { type: "reserve"; action: "setup" | "remove" | "balance" | "billing" }
  | { type: "reserveStop"; usd: number }
  /** Ausweichen bei leerem Kontingent einstellen; preferred "" = automatisch. */
  | { type: "setFallback"; mode?: FallbackSetting; preferred?: string }
  | { type: "openUrl"; url: string }
  | { type: "cancelSetupJob" }
  | { type: "installTerminal" }
  | { type: "searchSessions"; query: string }
  | { type: "remoteControl"; action: "start" | "stop" }
  | { type: "openStudio"; focus?: StudioFocus }
  | { type: "runTeam"; teamId: string; task?: string }
  | { type: "toolAdd" }
  | { type: "replaySession"; sessionId: string; title: string }
  | { type: "compareSession"; sessionId: string; title: string }
  | { type: "openSettings" }
  | { type: "installHelp" }
  | { type: "runInstall" }
  | { type: "runUpdate" }
  | { type: "copy"; text: string }
  | { type: "sponsor" }
  | { type: "reportIssue" }
  | { type: "mcpToggle"; name: string; enable: boolean }
  | { type: "mcpAdd" }
  | { type: "openCatalog"; tab?: CatalogTab }
  | { type: "mcpRemove"; name: string }
  | { type: "pluginToggle"; name: string; enable: boolean }
  | { type: "pluginInstall" }
  | { type: "pluginRemove"; name: string }
  | { type: "scheduleNew" }
  | { type: "scheduleOpen"; path: string }
  | { type: "scheduleRemove"; id: string; name: string }
  | { type: "skillOpen"; path: string }
  | { type: "skillRemove"; path: string; name: string }
  | { type: "previewDemoReplay" }
  | { type: "whatsNew" }
  | { type: "openAnalytics" };

// ---------- Analytics & Active Quota Firewall ----------

export interface FirewallStatus {
  watchdogEnabled: boolean;
  watchdogAction: WatchdogAction;
  watchdogSensitivity: WatchdogSensitivity;
  answerBudget: number;
  answerBudgetAction: BudgetAction;
  dailyQuotaLimit: number;
  dailyQuotaUsedPct: number;
}

export type HostToAnalytics =
  | { type: "init"; locale: string }
  | { type: "data"; summary: AnalyticsSummary; firewall: FirewallStatus }
  | ThemeMessage;

export type AnalyticsToHost =
  | { type: "ready" }
  | { type: "setRange"; range: AnalyticsRange }
  | { type: "export"; format: "csv" | "json" }
  | { type: "clear" }
  | { type: "openSettings"; query?: string }
  | { type: "openStudio" };
