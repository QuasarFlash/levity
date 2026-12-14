import { Fragment, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { chatMarkdown, formatTokens } from "./exportMarkdown";
import { duration } from "./toolSummary";
import { buildSlashItems, resolveArg } from "./slash";
import { SwarmPanel } from "./SwarmPanel";
import { currentGoal, goalText, stripGoalMarkers, type GoalInfo } from "../../src/shared/goal";
import type { ChatToHost, HostToChat, Mention } from "../../src/shared/protocol";
import { onHostMessage, post } from "../shared/vscode";
import { formatReset, setLocale, t } from "../shared/i18n";
import { Icon } from "../shared/Icon";
import logo from "../shared/logo.png?inline";
import { initialState, reducer, type QueuedPrompt } from "./state";
import { ChangesCard } from "./ChangesCard";
import { QuotaCard } from "./QuotaCard";
import { BudgetCard, QuotaWaitBar, ReceiptCard, WatchCard } from "./TurnCards";
import { AGE_HELP_URL, eligibilityIssue } from "../../src/shared/eligibility";
import { checkModelQuota, isQuotaError, resetTime, type QuotaCheck } from "../../src/shared/quota";
import { Markdown } from "./Markdown";
import { PermissionCard, PlanBlock, ThoughtBlock, ToolBlock, Working, Bullet, type PermissionBadge } from "./Blocks";
import { setWorkspaceRoot } from "../shared/paths";
import { Composer } from "./Composer";
import { AgentsIndicator, SubagentCard } from "./SubagentCard";
import { subagentModelLabel, unavailableText } from "../shared/agentKit";
import { parseRestartPrompt } from "../../src/shared/restart";

const send = (m: ChatToHost) => post(m);

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [insert, setInsert] = useState<{ text: string; mentions?: Mention[]; n: number; replace?: boolean } | null>(null);
  const [quotaHold, setQuotaHold] = useState<{ prompt: QueuedPrompt; check: QuotaCheck } | null>(null);
  const [openPrompts, setOpenPrompts] = useState(0);
  const [supportHidden, setSupportHidden] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [hostSend, setHostSend] = useState<{ p: QueuedPrompt; n: number } | null>(null);
  const itemsRef = useRef(state.items);
  itemsRef.current = state.items;
  const titleRef = useRef(state.title);
  titleRef.current = state.title;
  const scroller = useRef<HTMLDivElement>(null);
  const pinMark = useRef<HTMLDivElement>(null);
  const [pinStuck, setPinStuck] = useState(false);
  const stick = useRef(true);

  useEffect(() => {
    const off = onHostMessage<HostToChat>((msg) => {
      if (msg.type === "init") { setLocale(msg.init.locale); setWorkspaceRoot(msg.init.workspace); }
      if (msg.type === "insertText") setInsert((cur) => ({ text: msg.text, mentions: msg.mentions, n: (cur?.n ?? 0) + 1 }));
      if (msg.type === "requestExport") exportChat();
      if (msg.type === "sendPrompt") setHostSend((cur) => ({ p: { text: msg.text, mentions: msg.mentions }, n: (cur?.n ?? 0) + 1 }));
      dispatch({ type: "host", msg });
    });
    send({ type: "ready" });
    return off;
  }, []);

  // Eingereihte Nachrichten nach Turn-Ende abschicken
  useEffect(() => {
    if (!state.busy && state.queue.length && state.sessionId) {
      const next = state.queue[0];
      dispatch({ type: "dequeue" });
      dispatchPrompt(next);
    }
  }, [state.busy, state.queue.length, state.sessionId]);

  // Vom Host angestoßene Nachrichten (Team starten, „Mit agy beheben“, Kontingent zurück) wie eine Eingabe abschicken
  useEffect(() => {
    if (hostSend && state.sessionId) { onSend(hostSend.p); setHostSend(null); }
  }, [hostSend, state.sessionId]);

  // Am Ende kleben, solange der Nutzer nicht hochgescrollt hat
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [state.items, state.busy]);

  function onScroll() {
    const el = scroller.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    // Aktueller Prompt: oben angeheftet, sobald er aus dem Bild scrollt (dann auf zwei Zeilen gekürzt)
    const mark = pinMark.current;
    const now = !!mark && mark.getBoundingClientRect().top < el.getBoundingClientRect().top - 4;
    if (now !== pinStuck) setPinStuck(now);
  }

  const modelOption = state.configOptions.find((o) => o.id === "model" || o.category === "model");

  function dispatchPrompt(p: QueuedPrompt, switchModel?: { configId: string; value: string }) {
    const images = p.extras?.images?.map((i) => `data:${i.mimeType};base64,${i.data}`);
    dispatch({ type: "localPrompt", text: p.text, attachments: p.attachments, images });
    send({ type: "prompt", text: p.text, mentions: p.mentions, extras: p.extras, switchModel });
  }

  function onSend(p: QueuedPrompt) {
    stick.current = true;
    if (state.busy) { dispatch({ type: "enqueue", prompt: p }); return; }
    // Limit-Warnung: Kontingent des gewählten Modells leer? Erst fragen.
    const check = checkModelQuota(modelOption, state.quota);
    if (check) { setQuotaHold({ prompt: p, check }); return; }
    dispatchPrompt(p);
  }

  /** Nachricht zurückstellen und abschicken, sobald das Kontingent wieder frei ist. */
  function queueForQuota(p: QueuedPrompt) {
    send({ type: "queueForQuota", text: p.text, mentions: p.mentions });
  }
  const lastUserText = () => [...state.items].reverse().find((it): it is Extract<typeof it, { kind: "user" }> => it.kind === "user")?.text;

  function releaseQuotaHold(mode: "switch" | "anyway" | "cancel" | "wait") {
    const hold = quotaHold;
    setQuotaHold(null);
    if (!hold) return;
    if (mode === "wait") { queueForQuota(hold.prompt); return; }
    if (mode === "cancel") { setInsert((cur) => ({ text: hold.prompt.text, mentions: hold.prompt.mentions, n: (cur?.n ?? 0) + 1 })); return; }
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
        you: t("You"), agent: "agy", plan: t("Task plan"), changes: t("Changed files"), error: t("Error"), tokens: t("Tokens"), exportedAt: t("Exported"),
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
      case "agents": send({ type: "openAgentMap" }); return true;
      case "prompts": setOpenPrompts((n) => n + 1); return true;
      case "save": if (!arg.trim()) return fail(t("Write the text after /save.")); send({ type: "savePrompt", text: arg }); return true;
      case "queue": if (!state.queue.length) return fail(t("The queue is empty.")); dispatch({ type: "clearQueue" }); return true;
      case "stop": if (!state.busy) return fail(t("No answer is running right now.")); send({ type: "cancel" }); return true;
      case "usage": dispatch({ type: "quotaLoading" }); send({ type: "runCommand", command: "levity.showUsage" }); return true;
      case "mcp": send({ type: "runCommand", command: "levity.manageMcp" }); return true;
      case "plugins": send({ type: "runCommand", command: "levity.openCatalog" }); return true;
      case "login": send({ type: "runCommand", command: "levity.login" }); return true;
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

  const empty = state.items.every((i) => i.kind === "notice" && i.hint);
  const pinnedId = state.items.findLast((i) => i.kind === "user" && !parseRestartPrompt(i.text))?.id;
  const starting = !state.sessionId && !state.items.some((i) => i.kind === "notice");

  return (
    <div className="chat">
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        <div className="chat-inner">
          {empty && !state.replaying && (
            <div className="hero">
              <img className="hero-mark" src={logo} alt="" />
              <h1>{t("What should we build?")}</h1>
              <p className="lv-muted">{t("Levity talks to the Antigravity CLI (agy). Files, commands and diffs show up right here.")}</p>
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

          {state.items.map((it) => {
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
                return (
                  <Fragment key={it.id}>
                  {pinned && <div ref={pinMark} className="pin-mark" aria-hidden="true" />}
                  <div className={`msg-user ${goalBody !== undefined ? "goal" : ""} ${pinned ? "pinned" : ""} ${pinned && pinStuck ? "stuck" : ""}`}
                    title={pinned && pinStuck ? t("Click to jump to the full prompt") : undefined}
                    onClick={pinned && pinStuck ? () => pinMark.current?.scrollIntoView({ block: "start", behavior: "smooth" }) : undefined}>
                    {goalBody !== undefined && <div className="goal-tag"><Icon name="target" size={12} /> {t("Goal")}</div>}
                    <Markdown text={goalBody !== undefined ? goalBody : it.text} />
                    {(it.attachments?.length || it.images?.length) ? (
                      <div className="msg-attach">
                        {it.images?.map((src, i) => <img key={i} className="msg-thumb" src={src} alt="" />)}
                        {it.attachments?.map((a) => <span key={a} className="mention-chip">{a}</span>)}
                      </div>
                    ) : null}
                  </div>
                  </Fragment>
                );
              }
              case "text": {
                const { text, marker } = stripGoalMarkers(it.text);
                return (
                  <div key={it.id} className="msg-agent">
                    <Markdown text={text} />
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
                  return <SubagentCard key={it.id} call={it.call} agents={state.agents} />;
                return <ToolBlock key={it.id} call={it.call} startedAt={it.startedAt} endedAt={it.endedAt}
                  permission={it.call.toolCallId ? permBadges.get(it.call.toolCallId) : undefined} />;
              case "plan":
                return <PlanBlock key={it.id} entries={it.entries} />;
              case "permission":
                if (it.resolved && it.toolCall.toolCallId && permBadges.has(it.toolCall.toolCallId)) return null;
                return <PermissionCard key={it.id} {...it} onChoose={choosePermission} />;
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
                            <button className="lv-btn secondary" onClick={() => send({ type: "runCommand", command: "levity.switchAccount" })}>{t("Use another account")}</button>
                          </div>
                        );
                      })()}
                      {it.tone === "error" && isQuotaError(it.text) && (quotaAlternative && modelOption || lastUserText()) && (
                        <div className="quota-fix">
                          {quotaAlternative && modelOption && (
                            <button className="lv-btn primary" onClick={() => send({ type: "setConfig", configId: modelOption.id, value: quotaAlternative.value })}>
                              {t("Switch to")} {quotaAlternative.name}
                            </button>
                          )}
                          {lastUserText() && !state.quotaWait && (
                            <button className="lv-btn secondary" onClick={() => queueForQuota({ text: lastUserText()! })}>
                              <Icon name="clock" size={11} /> {t("Retry when quota is back")}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              case "changes":
                return <ChangesCard key={it.id} set={it.set} undone={it.undone} />;
              case "quota":
                return <QuotaCard key={it.id} groups={it.groups} error={it.error} loading={it.loading} />;
              case "receipt":
                return <ReceiptCard key={it.id} receipt={it.receipt} />;
              case "watch":
                return it.dismissed ? null : <WatchCard key={it.id} alert={it.alert} onDismiss={() => dispatch({ type: "dismissWatch", id: it.id })} />;
              case "budget":
                return <BudgetCard key={it.id} used={it.used} budget={it.budget} busy={state.busy} />;
              case "usage":
                return (
                  <div key={it.id} className="usage-line" title={`${t("Input")}: ${(it.usage.inputTokens ?? 0).toLocaleString()} · ${t("Output")}: ${(it.usage.outputTokens ?? 0).toLocaleString()} · ${t("Cache")}: ${(it.usage.cachedReadTokens ?? 0).toLocaleString()}${it.usage.thoughtTokens ? ` · ${t("Thinking")}: ${it.usage.thoughtTokens.toLocaleString()}` : ""}`}>
                    <span>↑ {formatTokens(it.usage.inputTokens)}</span>
                    <span>↓ {formatTokens(it.usage.outputTokens)}</span>
                    {!!it.usage.cachedReadTokens && <span>{t("Cache")} {formatTokens(it.usage.cachedReadTokens)}</span>}
                    {!!it.usage.thoughtTokens && <span>{t("Thinking")} {formatTokens(it.usage.thoughtTokens)}</span>}
                    {it.ms !== undefined && <span>{duration(it.ms)}</span>}
                  </div>
                );
            }
          })}
          {state.busy && <Working since={state.turnStartedAt} />}
          {state.queue.map((q, i) => (
            <div key={q.id} className="msg-user queued">
              <div className="queued-head">
                <Icon name="clock" size={12} />
                <span>{t("Queued")} · {i === 0 ? t("sent when agy is done") : `#${i + 1}`}</span>
                <span className="cb-spacer" />
                <button className="lv-btn cb-icon" title={t("Edit (take back into the input)")}
                  onClick={() => { dispatch({ type: "unqueue", id: q.id! }); setInsert((cur) => ({ text: q.text, mentions: q.mentions, n: (cur?.n ?? 0) + 1 })); }}>
                  <Icon name="edit" size={12} />
                </button>
                <button className="lv-btn cb-icon" title={t("Remove from queue")} onClick={() => dispatch({ type: "unqueue", id: q.id! })}><Icon name="x" size={12} /></button>
              </div>
              <Markdown text={q.text} />
              {q.attachments?.length ? <div className="msg-attach">{q.attachments.map((a) => <span key={a} className="mention-chip">{a}</span>)}</div> : null}
            </div>
          ))}
        </div>
      </div>
      <div className="chat-bottom">
        {state.lastTurnError && !state.busy && (
          <div className="recovery-bar" role="status">
            <Icon name="warn" size={12} />
            <span>{t("The last answer ended with an error.")}</span>
            <span className="cb-spacer" />
            <button type="button" className="lv-btn secondary" onClick={() => send({ type: "reconnect" })}>
              <Icon name="refresh" size={11} /> {t("Reconnect agy")}
            </button>
            {lastUserText() && (
              <button type="button" className="lv-btn primary" onClick={() => onSend({ text: lastUserText()! })}>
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
            <span>{t("Subagent and swarm views are not available with agy {0}.").replace("{0}", state.agentSupport.agyVersion ?? "?")}</span>
            <button className="lv-btn cb-icon" title={t("Hide")} onClick={() => setSupportHidden(true)}><Icon name="x" size={11} /></button>
          </div>
        )}
        {state.swarm && state.swarm.members.length > 0 && <SwarmPanel swarm={state.swarm} />}
        <AgentsIndicator agents={state.agents} />
        {goal && <GoalBar goal={goal} since={state.goalSince} busy={state.busy}
          onStop={() => send({ type: "cancel" })}
          onContinue={() => sendGoalPrompt(t("Continue working on the goal."))}
          onEnd={() => sendGoalPrompt(t("Cancel the goal. Stop working on it."))} />}
        {state.quotaWait && <QuotaWaitBar wait={state.quotaWait} />}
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
              <button className="lv-btn secondary" onClick={() => releaseQuotaHold("wait")}><Icon name="clock" size={11} /> {t("Run when quota is back")}</button>
              <button className="lv-btn" onClick={() => releaseQuotaHold("anyway")}>{t("Send anyway")}</button>
              <button className="lv-btn" onClick={() => releaseQuotaHold("cancel")}>{t("Cancel")}</button>
            </div>
          </div>
        )}
        <Composer
          busy={state.busy}
          disabled={!state.sessionId}
          configOptions={state.configOptions}
          commands={state.commands}
          context={state.context}
          queued={state.queue.length}
          insert={insert}
          onSend={onSend}
          editorContext={state.editorContext}
          onFork={() => send({ type: "forkSession" })}
          onStop={() => send({ type: "cancel" })}
          onConfig={(configId, value) => send({ type: "setConfig", configId, value })}
          prompts={state.prompts}
          onLocal={runLocal}
          onSavePrompt={(text) => send({ type: "savePrompt", text })}
          onDeletePrompt={(id) => send({ type: "deletePrompt", id })}
          openPrompts={openPrompts}
        />
        {hint && <div className="ctx-error slash-hint-line" onClick={() => setHint(null)}>{hint}</div>}
      </div>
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
