import { Fragment, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { chatMarkdown, formatTokens } from "./exportMarkdown";
import { commandResult, duration, toolSummary } from "./toolSummary";
import { buildPrSummaryFromChat, extractChatWorkflowDraft, type PrCommandInfo } from "../../src/shared/prSummary";
import { playChime } from "../shared/sound";
import { buildSlashItems, resolveArg } from "./slash";
import { currentGoal, goalText, stripGoalMarkers, type GoalInfo } from "../../src/shared/goal";
import type { ChatToHost, HostToChat, MarkdownOverlayDoc, Mention, PromptExtras } from "../../src/shared/protocol";
import { onHostMessage, post } from "../shared/vscode";
import { getLocale, formatReset, setLocale, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import logo from "../shared/logo.png?inline";
import { initialState, reducer, type QueuedPrompt } from "./state";
import { ChangesCard } from "./ChangesCard";
import { QuotaCard } from "./QuotaCard";
import { BudgetCard, DailyLimitCard, QuotaWaitBar, ReceiptCard, WatchCard } from "./TurnCards";
import { localDateKey } from "../../src/shared/analytics";
import { extractExecutionMirror, extractRecentChatContext } from "../../src/shared/contextText";
import { AGE_HELP_URL, eligibilityIssue } from "../../src/shared/eligibility";
import { checkModelQuota, isQuotaError, resetTime, type QuotaCheck } from "../../src/shared/quota";
import { Markdown } from "./Markdown";
import { MarkdownOverlay } from "./MarkdownOverlay";
import { PermissionCard, PlanBlock, ThoughtBlock, ToolBlock, Working, Bullet, type PermissionBadge } from "./Blocks";
import { setWorkspaceRoot } from "../shared/paths";
import { Composer } from "./Composer";
import { HandoffAnswerCard, HandoffNotice, HandoffPreviewCard } from "./HandoffCards";
import { AgentsIndicator, SubagentCard } from "./SubagentCard";
import { AgentMapView } from "../agents/AgentMapView";
import { subagentModelLabel, unavailableText } from "../shared/agentKit";
import { parseRestartPrompt } from "../../src/shared/restart";

const send = (m: ChatToHost) => post(m);

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [insert, setInsert] = useState<{ text: string; mentions?: Mention[]; extras?: PromptExtras; n: number; replace?: boolean } | null>(null);
  const [quotaHold, setQuotaHold] = useState<{ prompt: QueuedPrompt; check: QuotaCheck } | null>(null);
  const [dailyHold, setDailyHold] = useState<QueuedPrompt | null>(null);
  const [dailyOverrideDate, setDailyOverrideDate] = useState<string | null>(null);
  const [openPrompts, setOpenPrompts] = useState(0);
  const [supportHidden, setSupportHidden] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [hostSend, setHostSend] = useState<{ p: QueuedPrompt; n: number } | null>(null);
  const itemsRef = useRef(state.items);
  itemsRef.current = state.items;
  const lastHandoffItemIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    for (let i = state.items.length - 1; i >= 0; i--) {
      const it = state.items[i];
      if (it.kind === "handoff" || it.kind === "handoffAnswer") {
        lastHandoffItemIdRef.current = it.id;
        break;
      }
    }
  }, [state.items]);

  function mirrorToGemini(question = "") {
    const mirror = extractExecutionMirror(itemsRef.current, { sinceItemId: lastHandoffItemIdRef.current });
    const hasData = !!(mirror.summary || mirror.thoughts || mirror.plan || mirror.changes || mirror.toolErrors);
    send({
      type: "handoffPrepare",
      question,
      mode: "chat",
      level: "normal",
      mirror: hasData ? mirror : undefined,
      chatContext: hasData ? undefined : (extractRecentChatContext(itemsRef.current) || undefined),
    });
  }

  const lastHandoffRef = useRef<{ text: string; mentions?: Mention[] } | null>(null);
  function dismissHandoff(id: string, question?: string) {
    dispatch({ type: "dismissHandoff", id });
    if (question?.trim()) {
      // Erwähnte Dateien mit zurückgeben, sonst wäre „@datei“ nur noch Text
      const last = lastHandoffRef.current;
      setInsert((cur) => ({ text: question, mentions: last?.text === question.trim() ? last.mentions : undefined, n: (cur?.n ?? 0) + 1 }));
    }
  }
  const titleRef = useRef(state.title);
  titleRef.current = state.title;
  const scroller = useRef<HTMLDivElement>(null);
  const pinMsg = useRef<HTMLDivElement>(null);
  const [pinStuck, setPinStuck] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [unread, setUnread] = useState(false);
  const [activePromptId, setActivePromptId] = useState<string | null>(null);
  const [railHover, setRailHover] = useState<{ id: string; index: number; text: string; top: number; left: number } | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [mdStack, setMdStack] = useState<MarkdownOverlayDoc[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const stick = useRef(true);
  const prioritizedRef = useRef(false);

  useEffect(() => {
    const off = onHostMessage<HostToChat>((msg) => {
      if (msg.type === "init") { setLocale(msg.init.locale); setWorkspaceRoot(msg.init.workspace); }
      if (msg.type === "insertText") setInsert((cur) => ({ text: msg.text, mentions: msg.mentions, n: (cur?.n ?? 0) + 1 }));
      if (msg.type === "requestExport") exportChat();
      if (msg.type === "sendPrompt") setHostSend((cur) => ({ p: { text: msg.text, mentions: msg.mentions, extras: msg.extras }, n: (cur?.n ?? 0) + 1 }));
      if (msg.type === "sound") playChime(msg.kind);
      if (msg.type === "openAgentMapOverlay") setMapOpen(true);
      if (msg.type === "openMarkdownOverlay") {
        setMdStack((cur) => {
          const top = cur[cur.length - 1];
          if (top && top.path === msg.doc.path) return [...cur.slice(0, -1), msg.doc];
          return [...cur.slice(-11), msg.doc];
        });
      }
      dispatch({ type: "host", msg });
    });
    send({ type: "ready" });
    return off;
  }, []);

  // Eingereihte Nachrichten nach Turn-Ende einzeln abschicken (nie mehrere gleichzeitig, nicht nach Fehler oder manuellem Stopp)
  useEffect(() => {
    if (state.busy || state.dispatching || quotaHold || dailyHold || !state.queue.length || !state.sessionId) return;
    const forced = prioritizedRef.current;
    prioritizedRef.current = false;
    if (state.lastStopReason === "error") return;
    if (state.lastStopReason === "cancelled" && !forced) return;
    const next = state.queue[0];
    dispatch({ type: "dequeue" });
    dispatchOrHold(next);
  }, [state.busy, state.dispatching, quotaHold, dailyHold, state.queue.length, state.sessionId, state.lastStopReason]);

  // Vom Host angestoßene Nachrichten (Team starten, „Mit agy beheben“, Kontingent zurück) wie eine Eingabe abschicken
  useEffect(() => {
    if (hostSend && state.sessionId) { onSend(hostSend.p); setHostSend(null); }
  }, [hostSend, state.sessionId]);

  // Am Ende kleben, solange der Nutzer nicht hochgescrollt hat
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) {
      el.scrollTop = el.scrollHeight;
    } else if (el && !stick.current && state.busy) {
      setUnread(true);
    }
  }, [state.items, state.busy]);

  function onScroll() {
    const el = scroller.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    stick.current = atBottom;
    if (atBottom !== !scrolledUp) setScrolledUp(!atBottom);
    if (atBottom && unread) setUnread(false);
    // Aktueller Prompt: erst wenn er ganz aus dem Bild gescrollt ist, zeigt eine schwebende Leiste oben
    // seine ersten zwei Zeilen. Die Nachricht selbst bleibt im Verlauf – kein Sprung, lange Prompts bleiben lesbar.
    const msg = pinMsg.current;
    const now = !!msg && msg.getBoundingClientRect().bottom < el.getBoundingClientRect().top + 2;
    if (now !== pinStuck) setPinStuck(now);
    // Aktiven Prompt für die linke Sprungmarken-Punktliste bestimmen
    const topLine = el.getBoundingClientRect().top + Math.min(140, el.clientHeight * 0.28);
    const nodes = el.querySelectorAll<HTMLElement>("[data-msg-id]");
    let current: string | null = null;
    for (const n of nodes) {
      if (n.getBoundingClientRect().top <= topLine) current = n.dataset.msgId ?? null;
      else break;
    }
    if (!current && nodes.length) current = nodes[0].dataset.msgId ?? null;
    if (current !== activePromptId) setActivePromptId(current);
  }

  function jumpBottom() {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    setScrolledUp(false);
    setUnread(false);
    el.scrollTop = el.scrollHeight;
  }

  function jumpToItem(id: string) {
    setActivePromptId(id);
    setRailHover(null);
    const el = scroller.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const agentName = state.provider === "claude" ? "Claude" : "agy";
  const modelOption = state.configOptions.find((o) => o.id === "model" || o.category === "model");

  function dispatchPrompt(p: QueuedPrompt, switchModel?: { configId: string; value: string }) {
    const images = p.extras?.images?.map((i) => `data:${i.mimeType};base64,${i.data}`);
    dispatch({ type: "localPrompt", text: p.text, attachments: p.attachments, images });
    send({ type: "prompt", text: p.text, mentions: p.mentions, extras: p.extras, switchModel });
  }

  const dailyExceeded = () =>
    !!state.dailyGuard &&
    state.dailyGuard.limitPct > 0 &&
    state.dailyGuard.usedPct >= state.dailyGuard.limitPct &&
    dailyOverrideDate !== localDateKey();

  function dispatchOrHold(p: QueuedPrompt) {
    if (state.provider !== "claude") {
      if (dailyExceeded()) { setDailyHold(p); return; }
      // Limit-Warnung: Kontingent des gewählten Modells leer? Erst fragen – außer Levity weicht selbst aus.
      const check = state.autoFallback ? undefined : checkModelQuota(modelOption, state.quota);
      if (check) { setQuotaHold({ prompt: p, check }); return; }
    }
    dispatchPrompt(p);
  }

  function onSend(p: QueuedPrompt) {
    stick.current = true;
    if (state.busy || state.dispatching || quotaHold || dailyHold) { dispatch({ type: "enqueue", prompt: p }); return; }
    dispatchOrHold(p);
  }

  function releaseDailyHold(mode: "allowToday" | "toGemini" | "cancel") {
    const hold = dailyHold;
    setDailyHold(null);
    if (!hold) return;
    if (mode === "cancel") {
      setInsert((cur) => ({ text: hold.text, mentions: hold.mentions, extras: hold.extras, n: (cur?.n ?? 0) + 1 }));
      return;
    }
    if (mode === "toGemini") {
      const chatContext = extractRecentChatContext(itemsRef.current) || undefined;
      send({ type: "handoffPrepare", question: hold.text, mentions: hold.mentions, extras: hold.extras, mode: "chat", chatContext });
      return;
    }
    setDailyOverrideDate(localDateKey());
    const check = state.autoFallback ? undefined : checkModelQuota(modelOption, state.quota);
    if (check) { setQuotaHold({ prompt: hold, check }); return; }
    dispatchPrompt(hold);
  }

  /** Nachricht zurückstellen und abschicken, sobald das Kontingent wieder frei ist. */
  function queueForQuota(p: QueuedPrompt) {
    send({ type: "queueForQuota", text: p.text, mentions: p.mentions, extras: p.extras });
  }
  const lastUserText = () => [...state.items].reverse().find(
    (it): it is Extract<typeof it, { kind: "user" }> => it.kind === "user" && !parseRestartPrompt(it.text),
  )?.text;

  function releaseQuotaHold(mode: "switch" | "anyway" | "cancel" | "wait") {
    const hold = quotaHold;
    setQuotaHold(null);
    if (!hold) return;
    if (mode === "wait") { queueForQuota(hold.prompt); return; }
    if (mode === "cancel") { setInsert((cur) => ({ text: hold.prompt.text, mentions: hold.prompt.mentions, extras: hold.prompt.extras, n: (cur?.n ?? 0) + 1 })); return; }
    const alt = hold.check.alternative;
    dispatchPrompt(hold.prompt, mode === "switch" && alt && modelOption ? { configId: modelOption.id, value: alt.value } : undefined);
  }

  /** Nach einem Kontingent-Fehler: anderes Modell mit freiem Kontingent vorschlagen. */
  const quotaAlternative = (() => {
    if (!modelOption || !state.quota) return undefined;
    return checkModelQuota(modelOption, state.quota)?.alternative;
  })();

  function exportChat() {
    send({
      type: "exportMarkdown",
      markdown: chatMarkdown(titleRef.current || "Levity", itemsRef.current, {
        you: t("You"), agent: agentName, plan: t("Task plan"), changes: t("Changed files"), error: t("Error"), tokens: t("Tokens"), exportedAt: t("Exported"), gemini: t("Gemini (external)"),
      }),
    });
  }

  /** Levity-Befehle aus dem Slash-Menü. false = nicht ausgeführt (Text bleibt stehen). */
  function runLocal(name: string, arg: string): boolean {
    setHint(null);
    const fail = (msg: string) => { setHint(msg); return false; };
    switch (name) {
      case "help": setInsertText("/"); return false;
      case "new": send({ type: "runCommand", command: "levity.newSession" }); return true;
      case "fork": if (state.busy) return fail(t("Wait until the answer is finished.")); send({ type: "forkSession" }); return true;
      case "export": exportChat(); return true;
      case "log": send({ type: "showCommandLog" }); return true;
      case "agents": setMapOpen(true); return true;
      case "prompts": setOpenPrompts((n) => n + 1); return true;
      case "save": if (!arg.trim()) return fail(t("Write the text after /save.")); send({ type: "savePrompt", text: arg }); return true;
      case "queue": if (!state.queue.length) return fail(t("The queue is empty.")); dispatch({ type: "clearQueue" }); return true;
      case "stop": if (!state.busy) return fail(t("No answer is running right now.")); send({ type: "cancel" }); return true;
      case "usage": dispatch({ type: "quotaLoading" }); send({ type: "runCommand", command: "levity.showUsage" }); return true;
      case "analytics": send({ type: "runCommand", command: "levity.openAnalytics" }); return true;
      case "gemini": {
        const chatContext = extractRecentChatContext(itemsRef.current) || undefined;
        send({ type: "handoffPrepare", question: arg.trim(), mode: "chat", chatContext });
        return true;
      }
      case "mirror": {
        mirrorToGemini(arg.trim());
        return true;
      }
      case "mcp": send({ type: "runCommand", command: "levity.manageMcp" }); return true;
      case "plugins": send({ type: "runCommand", command: "levity.openCatalog" }); return true;
      case "login": send({ type: "runCommand", command: state.provider === "claude" ? "levity.setupClaudeKey" : "levity.login" }); return true;
      case "settings": send({ type: "runCommand", command: "levity.openSettings" }); return true;
      case "whatsnew": send({ type: "runCommand", command: "levity.whatsNew" }); return true;

      case "changes": {
        const last = state.items.findLast((i) => i.kind === "changes" && i.set.files.some((f) => f.undoable && !i.undone.includes(f.path)));
        if (!last || last.kind !== "changes") return fail(t("No changes to undo."));
        send({ type: "undoChanges", setId: last.set.id });
        return true;
      }
      case "model": case "mode": case "effort": {
        const item = buildSlashItems([], []).find((i) => i.name === name)!;
        const opt = state.configOptions.find((o) => o.id === item.argOption || o.category === item.argOption);
        if (!opt) return fail(t("Not available in this session."));
        if (!arg.trim()) { setInsertText(`/${name} `); return false; }
        const value = resolveArg(item, state.configOptions, arg);
        if (!value) return fail(`${t("Unknown value")}: ${arg}`);
        send({ type: "setConfig", configId: opt.id, value });
        return true;
      }
    }
    return false;
  }

  function setInsertText(text: string) {
    setInsert((cur) => ({ text, n: (cur?.n ?? 0) + 1, replace: true }));
  }

  function choosePermission(requestId: number, optionId: string | null) {
    dispatch({ type: "permissionChoice", requestId, optionId });
    send({ type: "permissionResponse", requestId, optionId });
  }

  const goal = currentGoal(state.items as { kind: string; text?: string }[], state.busy);
  const sendGoalPrompt = (text: string) => onSend({ text, attachments: [] });

  // Erledigte Erlaubnisse als Abzeichen an der passenden Werkzeugzeile statt als eigene Zeile.
  const toolIds = new Set(state.items.flatMap((i) => (i.kind === "tool" && i.call.toolCallId ? [i.call.toolCallId] : [])));
  const permBadges = new Map<string, PermissionBadge>();
  for (const i of state.items) {
    if (i.kind !== "permission" || !i.resolved || !i.toolCall.toolCallId || !toolIds.has(i.toolCall.toolCallId)) continue;
    const allowed = !!i.choice && !!i.options.find((o) => o.optionId === i.choice)?.kind.startsWith("allow");
    permBadges.set(i.toolCall.toolCallId, allowed ? "allowed" : i.choice === "cancelled" ? "cancelled" : "denied");
  }

  function copyPrSummary() {
    const prompts = state.items
      .filter((i): i is Extract<typeof i, { kind: "user" }> => i.kind === "user" && !parseRestartPrompt(i.text))
      .map((i) => i.text);
    const changes = state.items
      .filter((i): i is Extract<typeof i, { kind: "changes" }> => i.kind === "changes")
      .flatMap((i) => i.set.files.filter((f) => !i.undone.includes(f.path)));
    const commands: PrCommandInfo[] = state.items
      .filter((i): i is Extract<typeof i, { kind: "tool" }> => i.kind === "tool" && i.call.kind === "execute")
      .map((i) => {
        const s = toolSummary(i.call);
        const r = commandResult(i.call);
        return { command: s.full || s.detail || i.call.title || "", exitCode: r.exitCode, failed: i.call.status === "failed" };
      })
      .filter((c) => !!c.command);
    const md = buildPrSummaryFromChat({ title: state.title, prompts, changes, commands, agents: state.agents });
    send({ type: "copyPrSummary", markdown: md });
    setCopiedId("pr");
    setTimeout(() => setCopiedId((cur) => (cur === "pr" ? null : cur)), 1800);
  }

  function saveAsWorkflow() {
    const prompts = state.items
      .filter((i): i is Extract<typeof i, { kind: "user" }> => i.kind === "user" && !parseRestartPrompt(i.text))
      .map((i) => i.text);
    const draft = extractChatWorkflowDraft({ title: state.title, prompts, agents: state.agents });
    send({ type: "openStudio", focus: draft });
  }

  function copyResponse(id: string, text: string) {
    send({ type: "copy", text });
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
  }

  function checkpointSetIdsAfter(itemIndex: number): string[] {
    const ids: string[] = [];
    for (let i = itemIndex + 1; i < state.items.length; i++) {
      const it = state.items[i];
      if (it.kind === "changes" && it.set.files.some((f) => f.undoable && !it.undone.includes(f.path))) {
        ids.push(it.set.id);
      }
    }
    return ids;
  }

  // Aktuelle Aktivitätsphase für die lebendige Statuszeile
  const waitingApproval = state.items.some((i) => i.kind === "permission" && !i.resolved);
  const livePhase = (() => {
    if (!state.busy) return undefined;
    if (waitingApproval) return t("Waiting for approval…");
    const runningSubs = state.agents.filter((a) => a.parentId !== null && a.state === "running").length;
    const runningTool = [...state.items].reverse().find(
      (i): i is Extract<typeof i, { kind: "tool" }> => i.kind === "tool" && !i.endedAt,
    );
    if (runningTool && runningSubs > 0 && /invoke_subagent/.test(`${runningTool.call.name ?? ""} ${runningTool.call.title ?? ""}`)) {
      return t(runningSubs === 1 ? "1 subagent active…" : "{0} subagents active…", runningSubs);
    }
    if (runningTool) {
      const s = toolSummary(runningTool.call);
      const piece = s.detail ? `${t(s.label)}: ${s.detail.slice(0, 48)}` : `${t(s.label)}…`;
      return runningSubs > 0 ? `${piece} · ${runningSubs === 1 ? t("1 subagent active") : t("{0} subagents active", runningSubs)}` : piece;
    }
    if (runningSubs > 0) return t(runningSubs === 1 ? "1 subagent active…" : "{0} subagents active…", runningSubs);
    const openThought = state.items[state.items.length - 1];
    if (openThought?.kind === "thought" && !openThought.endedAt) return t("Thinking…");
    return undefined;
  })();

  const userPrompts = state.items.filter((i): i is Extract<typeof i, { kind: "user" }> => i.kind === "user" && !parseRestartPrompt(i.text));
  const currentActivePromptId = activePromptId ?? userPrompts[userPrompts.length - 1]?.id ?? null;
  const lastTurnCacheHitRate = state.items.findLast((i): i is Extract<typeof i, { kind: "receipt" }> => i.kind === "receipt")?.receipt.cache?.hitRate;

  // Bei leerem Kontingent hilft Wiederholen nicht – dann die Auswege hervorheben
  const lastError = state.items.findLast((i): i is Extract<typeof i, { kind: "notice" }> => i.kind === "notice" && i.tone === "error");
  const lastErrorIsQuota = !!lastError && isQuotaError(lastError.text);

  const empty = state.items.every((i) => i.kind === "notice" && i.hint);
  const hasRail = !empty && !state.replaying && userPrompts.length >= 2;
  const pinnedItem = state.items.findLast((i): i is Extract<typeof i, { kind: "user" }> => i.kind === "user" && !parseRestartPrompt(i.text));
  const pinnedId = pinnedItem?.id;
  const pinSb = scroller.current ? scroller.current.offsetWidth - scroller.current.clientWidth : 0;
  const starting = !state.sessionId && !state.items.some((i) => i.kind === "notice");

  return (
    <div className="chat">
      {!empty && !state.replaying && (
        <div className="chat-tools" role="toolbar" aria-label={t("Session tools")}>
          <span className="cb-spacer" />
          <button type="button" className="lv-btn chat-tool-btn" title={t("Copy PR summary")} aria-label={t("Copy PR summary")} onClick={copyPrSummary}>
            <Icon name={copiedId === "pr" ? "check" : "copy"} size={12} /> <span>{copiedId === "pr" ? t("Copied") : t("PR summary")}</span>
          </button>
          <button type="button" className="lv-btn chat-tool-btn" title={t("Save this workflow as an agent or team in Agent Studio")} aria-label={t("Save as agent")} onClick={saveAsWorkflow}>
            <Icon name="sparkles" size={12} /> <span>{t("Save as agent")}</span>
          </button>
        </div>
      )}
      <div className={`chat-stage ${hasRail ? "has-rail" : ""}`}>
      {hasRail && (
        <nav className="prompt-rail" aria-label={t("Prompts in this chat")}
          onMouseLeave={() => setRailHover(null)}>
          <div className="prompt-rail-track">
            {userPrompts.map((u, idx) => {
              const preview = u.text.replace(/\s+/g, " ").trim().slice(0, 96);
              const isAct = u.id === currentActivePromptId;
              const onShow = (el: HTMLElement) => {
                const r = el.getBoundingClientRect();
                setRailHover({ id: u.id, index: idx + 1, text: preview, top: r.top + r.height / 2, left: r.right + 10 });
              };
              return (
                <button
                  key={u.id}
                  type="button"
                  className={`prompt-rail-dot ${isAct ? "on" : ""}`}
                  aria-label={`${idx + 1}: ${preview}`}
                  aria-current={isAct ? "location" : undefined}
                  onMouseEnter={(e) => onShow(e.currentTarget)}
                  onFocus={(e) => onShow(e.currentTarget)}
                  onBlur={() => setRailHover((cur) => (cur?.id === u.id ? null : cur))}
                  onClick={() => jumpToItem(u.id)}
                >
                  <i aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </nav>
      )}
      {railHover && (
        <div className="prompt-rail-tip" style={{ top: railHover.top, left: railHover.left }} role="tooltip">
          <span className="prompt-rail-num">{railHover.index}</span>
          <span className="prompt-rail-text">{railHover.text}</span>
        </div>
      )}
      {pinStuck && pinnedItem && (
        <div className="pin-bar-wrap" style={{ right: pinSb }}>
          <button type="button" className="pin-bar" title={t("Click to jump to the full prompt")}
            onClick={() => pinMsg.current?.scrollIntoView({ block: "start", behavior: "smooth" })}>
            <Markdown text={goalText(pinnedItem.text) ?? pinnedItem.text} breaks />
          </button>
        </div>
      )}
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat-inner">
          {empty && !state.replaying && (
            <div className="hero">
              <img className="hero-mark" src={logo} alt="" />
              <h1>{t("What should we build?")}</h1>
              <p className="lv-muted">{state.provider === "claude"
                ? t("Levity talks to Claude on your computer. Files, commands and diffs show up right here.")
                : t("Levity talks to the Antigravity CLI (agy). Files, commands and diffs show up right here.")}</p>
              {!starting && (
                <>
                  <div className="hero-starters">
                    <button type="button" className="lv-btn secondary hero-chip" onClick={() => onSend({ text: t("Explain the architecture and key entry points of this workspace.") })}>
                      {t("Explain this codebase")}
                    </button>
                    <button type="button" className="lv-btn secondary hero-chip" onClick={() => onSend({ text: t("Review my recent changes for bugs, risks, and missing tests.") })}>
                      {t("Review recent changes")}
                    </button>
                    <button type="button" className="lv-btn secondary hero-chip" onClick={() => send({ type: "openStudio", focus: { tab: "teams" } })}>
                      <Icon name="agents" size={12} /> {t("Run a team preset…")}
                    </button>
                    <button type="button" className="lv-btn secondary hero-chip" onClick={() => send({ type: "runCommand", command: "levity.openAnalytics" })}>
                      <Icon name="chart" size={12} /> {t("Usage analytics")}
                    </button>
                  </div>
                  <div className="hero-shortcuts lv-muted">
                    <span><code>@</code> {t("file")}</span>
                    <span>·</span>
                    <span><code>/</code> {t("commands")}</span>
                    <span>·</span>
                    <span>{t("drag image")}</span>
                  </div>
                </>
              )}
              {starting && <p className="hero-status"><span className="lv-dot run" /> {t("Starting session…")}</p>}
            </div>
          )}
          {state.replaying && empty && <p className="hero-status center"><span className="lv-dot run" /> {t("Loading conversation…")}</p>}

          {state.items.map((it, itemIdx) => {
            switch (it.kind) {
              case "user": {
                const restart = parseRestartPrompt(it.text);
                if (restart) return (
                  <div key={it.id} className="tl-row notice system">
                    <Bullet tone="muted" />
                    <div className="tl-body" title={it.text}>
                      <Icon name="refresh" size={12} />
                      <span>Levity: {t("Restarting subagent")} „{restart.role}“ {t("with")} {subagentModelLabel(restart.model)}</span>
                    </div>
                  </div>
                );
                const goalBody = goalText(it.text);
                const pinned = it.id === pinnedId;
                const cpSets = checkpointSetIdsAfter(itemIdx);
                return (
                  <Fragment key={it.id}>
                  <div data-msg-id={it.id} ref={pinned ? pinMsg : undefined} className={`msg-user ${goalBody !== undefined ? "goal" : ""}`}>
                    {goalBody !== undefined && <div className="goal-tag"><Icon name="target" size={12} /> {t("Goal")}</div>}
                    <Markdown text={goalBody !== undefined ? goalBody : it.text} breaks />
                    {(it.attachments?.length || it.images?.length) ? (
                      <div className="msg-attach">
                        {it.images?.map((src, i) => <img key={i} className="msg-thumb" src={src} alt="" />)}
                        {it.attachments?.map((a) => <span key={a} className="mention-chip">{a}</span>)}
                      </div>
                    ) : null}
                    <div className="msg-actions" onClick={(e) => e.stopPropagation()}>
                      <button type="button" className="lv-btn cb-icon" title={t("Edit and resend")} onClick={() => setInsertText(it.text)}>
                        <Icon name="edit" size={11} />
                      </button>
                      <button type="button" className="lv-btn cb-icon" title={t("Save as prompt")} onClick={() => send({ type: "savePrompt", text: it.text })}>
                        <Icon name="book" size={11} />
                      </button>
                      <button type="button" className="lv-btn cb-icon" title={t("Branch session from here")} disabled={state.busy}
                        onClick={() => send({ type: "forkSession", promptText: it.text })}>
                        <Icon name="branch" size={11} />
                      </button>
                      {cpSets.length > 0 && (
                        <button type="button" className="lv-btn cb-icon" title={t("Restore code to before this prompt")} disabled={state.busy}
                          onClick={() => send({ type: "restoreCheckpoint", setIds: cpSets, promptPreview: it.text })}>
                          <Icon name="history" size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                  </Fragment>
                );
              }
              case "text": {
                const { text, marker } = stripGoalMarkers(it.text);
                return (
                  <div key={it.id} className="msg-agent">
                    <Markdown text={text} />
                    {text.trim() && (
                      <div className="msg-agent-actions">
                        <button type="button" className="lv-btn cb-icon" title={t("Copy response")} onClick={() => copyResponse(it.id, text)}>
                          <Icon name={copiedId === it.id ? "check" : "copy"} size={11} />
                        </button>
                      </div>
                    )}
                    {marker && (
                      <div className={`goal-result ${marker}`}>
                        <Icon name={marker === "done" ? "check" : "x"} size={12} />
                        {marker === "done" ? t("Goal reached") : t("Goal cancelled")}
                      </div>
                    )}
                  </div>
                );
              }
              case "thought":
                return <ThoughtBlock key={it.id} text={it.text} startedAt={it.startedAt} endedAt={it.endedAt} />;
              case "tool":
                if (it.call.name === "invoke_subagent" || /invoke_subagent/.test(it.call.title ?? ""))
                  return <SubagentCard key={it.id} call={it.call} agents={state.agents} onOpenAgentMap={() => setMapOpen(true)} />;
                return <ToolBlock key={it.id} call={it.call} startedAt={it.startedAt} endedAt={it.endedAt}
                  permission={it.call.toolCallId ? permBadges.get(it.call.toolCallId) : undefined} />;
              case "plan":
                return <PlanBlock key={it.id} entries={it.entries} />;
              case "permission":
                if (it.resolved && it.toolCall.toolCallId && permBadges.has(it.toolCall.toolCallId)) return null;
                return <PermissionCard key={it.id} {...it} agentName={agentName} onChoose={choosePermission} />;
              case "notice":
                return (
                  <div key={it.id} className={`tl-row notice ${it.tone}`}>
                    <Bullet tone={it.tone === "error" ? "err" : "muted"} />
                    <div className="tl-body">
                      {it.tone === "error" ? <><strong>{t("Error")}:</strong> {it.text}</> : t(it.text)}
                      {it.tone === "error" && (() => {
                        const e = eligibilityIssue(it.text);
                        if (!e) return null;
                        return (
                          <div className="quota-fix">
                            {e.url
                              ? <button className="lv-btn primary" onClick={() => send({ type: "openUrl", url: e.url! })}>{t("Verify account")}</button>
                              : e.kind === "age" && <button className="lv-btn primary" onClick={() => send({ type: "openUrl", url: AGE_HELP_URL })}>{t("Open Google account")}</button>}
                          </div>
                        );
                      })()}
                      {it.tone === "error" && isQuotaError(it.text) && (
                        <div className="quota-fix">
                          {quotaAlternative && modelOption && (
                            <button className="lv-btn primary" onClick={() => send({ type: "setConfig", configId: modelOption.id, value: quotaAlternative.value })}>
                              {t("Switch to")} {quotaAlternative.name}
                            </button>
                          )}
                          <button className={`lv-btn ${quotaAlternative && modelOption ? "secondary" : "primary"}`} onClick={() => {
                            const chatContext = extractRecentChatContext(itemsRef.current) || undefined;
                            send({ type: "handoffPrepare", question: lastUserText() ?? "", mode: "chat", chatContext });
                          }}>
                            <Icon name="sparkles" size={11} /> {t("Gemini (Web · 0 quota)")}
                          </button>
                          {state.provider !== "claude" && <button className="lv-btn secondary" onClick={() => {
                            send({ type: "continueInClaude", pendingPrompt: lastUserText(), recentContext: extractRecentChatContext(itemsRef.current) || undefined });
                          }}>
                            <Icon name="bot" size={11} /> {t("Continue in Claude")}
                          </button>}
                          {/* Die Warteschlange kennt nur agys Kontingent, nicht das von Claude */}
                          {state.provider !== "claude" && lastUserText() && !state.quotaWait && (
                            <button className="lv-btn" onClick={() => queueForQuota({ text: lastUserText()! })}>
                              <Icon name="clock" size={11} /> {t("Retry when quota is back")}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              case "changes":
                return <ChangesCard key={it.id} set={it.set} undone={it.undone} onCopyPr={copyPrSummary} onMirrorToGemini={() => mirrorToGemini()} />;
              case "quota":
                return <QuotaCard key={it.id} groups={it.groups} error={it.error} loading={it.loading} />;
              case "receipt":
                return <ReceiptCard key={it.id} receipt={it.receipt} />;
              case "watch":
                return it.dismissed ? null : <WatchCard key={it.id} alert={it.alert} onDismiss={() => dispatch({ type: "dismissWatch", id: it.id })} />;
              case "budget":
                return <BudgetCard key={it.id} used={it.used} budget={it.budget} busy={state.busy} autoStopped={it.autoStopped} />;
              case "handoff":
                return it.dismissed ? null : <HandoffPreviewCard key={it.id} preview={it.preview} sent={it.sent} notebookState={state.notebookState} onDismiss={() => dismissHandoff(it.id, it.sent ? undefined : it.preview.question)} />;
              case "handoffAnswer":
                return (
                  <HandoffAnswerCard
                    key={it.id}
                    answer={it.answer}
                    edits={it.edits}
                    provider={state.provider}
                    onAskAgy={(updateAgents) => {
                      send({ type: "handoffToAgy", answerId: it.answer.answerId, updateAgents });
                      setHint(t("Inserted into the input field – review and press Enter to send."));
                    }}
                    onAskAgyBrief={(updateAgents) => {
                      send({ type: "handoffToAgy", answerId: it.answer.answerId, brief: true, updateAgents });
                      setHint(t("Execution briefing inserted into the input field – review and press Enter to send."));
                    }}
                  />
                );
              case "handoffNotice":
                return <HandoffNotice key={it.id} notice={it.notice} packageId={it.packageId} />;
              case "usage":
                return (
                  <div key={it.id} className="usage-line" title={`${t("Input")}: ${(it.usage.inputTokens ?? 0).toLocaleString(getLocale())} · ${t("Output")}: ${(it.usage.outputTokens ?? 0).toLocaleString(getLocale())} · ${t("Cache")}: ${(it.usage.cachedReadTokens ?? 0).toLocaleString(getLocale())}${it.usage.thoughtTokens ? ` · ${t("Thought tokens")}: ${it.usage.thoughtTokens.toLocaleString(getLocale())}` : ""}`}>
                    <span>↑ {formatTokens(it.usage.inputTokens)}</span>
                    <span>↓ {formatTokens(it.usage.outputTokens)}</span>
                    {!!it.usage.cachedReadTokens && <span>{t("Cache")} {formatTokens(it.usage.cachedReadTokens)}</span>}
                    {!!it.usage.thoughtTokens && <span>{t("Thought tokens")} {formatTokens(it.usage.thoughtTokens)}</span>}
                    {it.ms !== undefined && <span>{duration(it.ms)}</span>}
                  </div>
                );
            }
          })}
          {state.busy && (
            <Working
              since={state.turnStartedAt}
              lastActivityAt={state.lastActivityAt}
              phase={livePhase}
              waitingApproval={waitingApproval}
              onCancel={() => send({ type: "cancel" })}
            />
          )}
          {state.queue.map((q, i) => (
            <div key={q.id} className="msg-user queued">
              <div className="queued-head">
                <Icon name="clock" size={12} />
                <span>{t("Queued")} · {i > 0 ? `#${i + 1}` : !state.busy ? t("paused") : state.provider === "claude" ? t("sent when Claude is done") : t("sent when agy is done")}</span>
                <span className="cb-spacer" />
                {state.busy && (
                  <button type="button" className="lv-btn cb-icon" title={t("Cancel current answer and send this now")}
                    onClick={() => { prioritizedRef.current = true; dispatch({ type: "prioritizeQueue", id: q.id! }); send({ type: "cancel" }); }}>
                    <Icon name="bolt" size={12} />
                  </button>
                )}
                {!state.busy && !state.dispatching && !quotaHold && !dailyHold && state.sessionId && (
                  <button type="button" className="lv-btn cb-icon" title={t("Send now")} aria-label={t("Send now")}
                    onClick={() => { dispatch({ type: "unqueue", id: q.id! }); onSend(q); }}>
                    <Icon name="send" size={12} />
                  </button>
                )}
                <button type="button" className="lv-btn cb-icon" title={t("Edit (take back into the input)")}
                  onClick={() => { dispatch({ type: "unqueue", id: q.id! }); setInsert((cur) => ({ text: q.text, mentions: q.mentions, extras: q.extras, n: (cur?.n ?? 0) + 1 })); }}>
                  <Icon name="edit" size={12} />
                </button>
                <button type="button" className="lv-btn cb-icon" title={t("Remove from queue")} onClick={() => dispatch({ type: "unqueue", id: q.id! })}><Icon name="x" size={12} /></button>
              </div>
              <Markdown text={q.text} breaks />
              {q.extras?.images?.length ? <div className="msg-attach">{q.extras.images.map((im, k) => <span key={k} className="mention-chip"><Icon name="eye" size={10} /> {im.name || t("Image")}</span>)}</div> : null}
              {q.attachments?.length ? <div className="msg-attach">{q.attachments.map((a) => <span key={a} className="mention-chip">{a}</span>)}</div> : null}
            </div>
          ))}
        </div>
      </div>
      {scrolledUp && (
        <button type="button" className={`jump-bottom ${unread ? "unread" : ""}`} onClick={jumpBottom} title={t("Scroll to bottom")}>
          <Icon name="arrow-down" size={13} />
          {unread && <span>{t("New output")}</span>}
        </button>
      )}
      </div>
      <div className="chat-bottom">
        {state.lastTurnError && !state.busy && (
          <div className="recovery-bar" role="status">
            <Icon name="warn" size={12} />
            <span>{t("The last answer ended with an error.")}</span>
            <span className="cb-spacer" />
            <button type="button" className="lv-btn secondary" onClick={() => send({ type: "reconnect" })}>
              <Icon name="refresh" size={11} /> {state.provider === "claude" ? t("Reconnect Claude") : t("Reconnect agy")}
            </button>
            {lastUserText() && (
              <button type="button" className={`lv-btn ${lastErrorIsQuota ? "secondary" : "primary"}`} onClick={() => onSend({ text: lastUserText()! })}>
                {t("Retry last message")}
              </button>
            )}
          </div>
        )}
        {state.supportBanner && (
          <div className="support-banner" role="status">
            <Icon name="heart" size={12} />
            <span>
              {state.supportBanner.reason === "watchdog"
                ? t("Swarm watchdog caught an issue early. Levity stays 100% free & zero-telemetry – keep agy compatibility funded?")
                : state.supportBanner.reason === "replay"
                  ? t("Swarm Replay exported! Levity stays 100% free & zero-telemetry – keep agy compatibility funded?")
                  : t("Levity helped inspect {0} subagent sessions – 100% free & zero-telemetry. Keep agy compatibility funded?", state.supportBanner.count ?? 10)}
            </span>
            <button type="button" className="lv-btn primary" onClick={() => { send({ type: "openSponsor" }); send({ type: "dismissSupport" }); dispatch({ type: "dismissSupport" }); }}>
              {t("Support on Ko-fi")}
            </button>
            <button type="button" className="lv-btn cb-icon" title={t("Dismiss")} aria-label={t("Dismiss")} onClick={() => { send({ type: "dismissSupport" }); dispatch({ type: "dismissSupport" }); }}>
              <Icon name="x" size={11} />
            </button>
          </div>
        )}
        {state.agentSupport?.status === "unavailable" && !supportHidden && (
          <div className="support-note" title={unavailableText(state.agentSupport)}>
            <Icon name="warn" size={12} />
            <span>{t("Subagent views are not available with agy {0}.").replace("{0}", state.agentSupport.agyVersion ?? "?")}</span>
            <button className="lv-btn cb-icon" title={t("Hide")} onClick={() => setSupportHidden(true)}><Icon name="x" size={11} /></button>
          </div>
        )}
        <AgentsIndicator agents={state.agents} onOpenAgentMap={() => setMapOpen(true)} />
        {goal && <GoalBar goal={goal} since={state.goalSince} busy={state.busy}
          onStop={() => send({ type: "cancel" })}
          onContinue={() => sendGoalPrompt(t("Continue working on the goal."))}
          onEnd={() => sendGoalPrompt(t("Cancel the goal. Stop working on it."))} />}
        {state.quotaWait && <QuotaWaitBar wait={state.quotaWait} />}
        {state.provider === "claude" && (
          <div className="provider-bar claude" title={t("Connected directly via local Claude ACP (uses your Claude login or API key, zero Antigravity quota).")}>
            <Icon name="bot" size={12} />
            <span><strong>Claude</strong> <span className="lv-muted">· {t("local ACP · 0 agy quota")}</span></span>
          </div>
        )}
        {state.inReserve && (
          <div className="reserve-bar" title={t("Your plan's quota is used up. This chat runs on your own Gemini API key and switches back by itself as soon as your plan has quota again.")}>
            <Icon name="bolt" size={12} />
            <span><strong>{t("Gemini reserve")}</strong> <span className="lv-muted">· {t("own API key · switches back automatically")}</span></span>
          </div>
        )}
        {dailyHold && state.dailyGuard && (
          <DailyLimitCard
            usedPct={state.dailyGuard.usedPct}
            limitPct={state.dailyGuard.limitPct}
            onAllowToday={() => releaseDailyHold("allowToday")}
            onToGemini={() => releaseDailyHold("toGemini")}
            onContinueInClaude={() => {
              const pending = dailyHold.text;
              setDailyHold(null);
              send({ type: "continueInClaude", pendingPrompt: pending, recentContext: extractRecentChatContext(itemsRef.current) || undefined });
            }}
            onCancel={() => releaseDailyHold("cancel")}
          />
        )}
        {quotaHold && (
          <div className="quota-card">
            <div className="quota-title"><Icon name="warn" size={13} /> {t("Quota used up")}: {quotaHold.check.group.name}</div>
            <div className="lv-muted quota-text">
              {t("The selected model has no quota left.")}
              {resetTime(quotaHold.check.group) && <> {t("Available again")}: {formatReset(resetTime(quotaHold.check.group))}.</>}
            </div>
            <div className="quota-actions">
              {quotaHold.check.alternative && (
                <button className="lv-btn primary" onClick={() => releaseQuotaHold("switch")}>
                  {t("Switch to")} {quotaHold.check.alternative.name} {t("and send")}
                </button>
              )}
              <button className="lv-btn secondary" onClick={() => {
                const hold = quotaHold;
                setQuotaHold(null);
                const chatContext = extractRecentChatContext(itemsRef.current) || undefined;
                send({ type: "handoffPrepare", question: hold.prompt.text, mentions: hold.prompt.mentions, extras: hold.prompt.extras, mode: "chat", chatContext });
              }}>
                <Icon name="sparkles" size={11} /> {t("Gemini (Web · 0 quota)")}
              </button>
              <button className="lv-btn secondary" onClick={() => {
                const pending = quotaHold.prompt.text;
                setQuotaHold(null);
                send({ type: "continueInClaude", pendingPrompt: pending, recentContext: extractRecentChatContext(itemsRef.current) || undefined });
              }}>
                <Icon name="bot" size={11} /> {t("Continue in Claude")}
              </button>
              <button className={`lv-btn ${quotaHold.check.alternative ? "secondary" : "primary"}`} onClick={() => releaseQuotaHold("wait")}><Icon name="clock" size={11} /> {t("Run when quota is back")}</button>
              {state.reserve === "none" && (
                <button className="lv-btn" title={t("Continue with your own Gemini API key when every quota of your plan is used up")}
                  onClick={() => send({ type: "runCommand", command: "levity.setupGeminiReserve" })}>
                  <Icon name="bolt" size={11} /> {t("Gemini Reserve (API)")}
                </button>
              )}
              <button className="lv-btn" onClick={() => releaseQuotaHold("anyway")}>{t("Send anyway")}</button>
              <button className="lv-btn" onClick={() => releaseQuotaHold("cancel")}>{t("Cancel")}</button>
            </div>
          </div>
        )}
        <Composer
          sessionId={state.sessionId}
          provider={state.provider}
          busy={state.busy}
          disabled={!state.sessionId}
          configOptions={state.configOptions}
          commands={state.commands}
          context={state.context}
          lastTurnEndAt={state.lastTurnEndAt}
          lastTurnCacheHitRate={lastTurnCacheHitRate}
          compacted={state.compacted}
          compactCount={state.compactCount}
          ecoSettings={state.ecoSettings}
          defaultConfigs={state.defaultConfigs}
          queued={state.queue.length}
          insert={insert}
          onSend={onSend}
          onHandoff={(h) => {
            const chatContext = extractRecentChatContext(itemsRef.current) || undefined;
            lastHandoffRef.current = { text: h.text, mentions: h.mentions };
            send({ type: "handoffPrepare", question: h.text, mentions: h.mentions, extras: h.extras, chatContext, mode: "chat", quickCopy: h.quickCopy });
          }}
          editorContext={state.editorContext}
          onFork={() => send({ type: "forkSession" })}
          onStop={() => send({ type: "cancel" })}
          onConfig={(configId, value) => send({ type: "setConfig", configId, value })}
          onSetDefaultConfig={(configId, value, category) => {
            dispatch({ type: "optimisticDefaultConfig", configId, value, category });
            send({ type: "setDefaultConfig", configId, value, category });
          }}
          prompts={state.prompts}
          onLocal={runLocal}
          onSavePrompt={(text) => send({ type: "savePrompt", text })}
          onDeletePrompt={(id) => send({ type: "deletePrompt", id })}
          openPrompts={openPrompts}
        />
        {hint && <div className="ctx-error slash-hint-line" onClick={() => setHint(null)}>{hint}</div>}
      </div>
      {mapOpen && (
        <div
          className="map-overlay-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t("Agent map")}
          onMouseDown={(e) => { if (e.target === e.currentTarget) setMapOpen(false); }}
        >
          <AgentMapView
            nodes={state.agents}
            title={state.title}
            support={state.agentSupport ?? null}
            isOverlay
            defaultFilter="active"
            onClose={() => setMapOpen(false)}
            onOpenDefinition={(path) => send({ type: "openDefinition", path })}
            onOpenFile={(path, line) => send({ type: "openLink", href: line ? `${path}#L${line}` : path })}
            onRestart={(agentId, model) => send({ type: "restartSubagent", agentId, model })}
          />
        </div>
      )}
      <MarkdownOverlay
        doc={mdStack[mdStack.length - 1] ?? null}
        canGoBack={mdStack.length > 1}
        onBack={() => setMdStack((cur) => cur.slice(0, -1))}
        onClose={() => setMdStack([])}
      />
    </div>
  );
}

/** Leiste für den Ziel-Modus (/goal): Ziel, Status, Laufzeit, Anhalten/Fortsetzen/Beenden. */
function GoalBar({ goal, since, busy, onStop, onContinue, onEnd }: {
  goal: GoalInfo; since?: number; busy: boolean; onStop: () => void; onContinue: () => void; onEnd: () => void;
}) {
  const [, tick] = useState(0);
  const [hidden, setHidden] = useState<number | null>(null);
  useEffect(() => {
    if (goal.status !== "running") return;
    const h = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(h);
  }, [goal.status]);
  if (hidden === goal.index) return null;
  const label: Record<GoalInfo["status"], string> = {
    running: t("working on it"), paused: t("paused"), done: t("reached"), cancelled: t("cancelled"),
  };
  const finished = goal.status === "done" || goal.status === "cancelled";
  return (
    <div className={`goal-bar ${goal.status}`}>
      <Icon name="target" size={13} />
      <span className="goal-label">{t("Goal")}:</span>
      <span className="goal-text" title={goal.text}>{goal.text || "…"}</span>
      <span className="lv-pill goal-status">{label[goal.status]}</span>
      {goal.status === "running" && since && <span className="goal-time">{duration(Date.now() - since)}</span>}
      {goal.status === "running" && <button className="lv-btn" onClick={onStop} title={t("Stop the current answer")}>{t("Pause")}</button>}
      {goal.status === "paused" && !busy && <>
        <button className="lv-btn primary" onClick={onContinue}>{t("Continue")}</button>
        <button className="lv-btn" onClick={onEnd}>{t("End goal")}</button>
      </>}
      {finished && <button className="lv-btn cb-icon" title={t("Hide")} onClick={() => setHidden(goal.index)}><Icon name="x" size={11} /></button>}
    </div>
  );
}
