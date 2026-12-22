// Eingabefeld unten: mehrzeilig, Slash-Befehle, @-Dateien, Modell/Modus/Denkstufe, Senden/Stopp, Einreihen,
// Kontext-Leiste (aktive Datei, Auswahl, Probleme), Bilder per Einfügen/Ziehen, Verzweigen.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AvailableCommand, ChatToHost, ConfigOption, EditorContext, HostToChat, ImageAttachment, Mention, PromptExtras, ProviderId, SavedPrompt } from "../../src/shared/protocol";
import { CACHE_COLD_COMPACT_TOKENS, cacheWarmth, type CacheWarmth, DEFAULT_COMPACT_HINT_TOKENS, shouldSuggestCompact } from "../../src/shared/cacheHealth";
import { lookupDefaultConfig, matchConfigOptionValue } from "../../src/shared/defaultConfig";
import { argChoices, buildSlashItems, filterSlash, parseSlash, slashAt, type SlashGroup, type SlashItem } from "./slash";
import { formatTokens } from "./exportMarkdown";
import type { QueuedPrompt } from "./state";
import { Icon } from "../shared/Icon";
import { getLocale, t } from "../shared/i18n";
import { onHostMessage, post } from "../shared/vscode";

interface Props {
  sessionId: string | null;
  provider?: ProviderId;
  busy: boolean;
  disabled: boolean;
  configOptions: ConfigOption[];
  commands: AvailableCommand[];
  context?: { used: number; size: number };
  lastTurnEndAt?: number;
  lastTurnCacheHitRate?: number;
  compacted?: boolean;
  compactCount?: number;
  ecoSettings?: { compactHintTokens: number; ecoContext: boolean };
  defaultConfigs?: Record<string, string>;
  queued: number;
  insert: { text: string; mentions?: Mention[]; extras?: PromptExtras; n: number; replace?: boolean } | null;
  onSend: (prompt: QueuedPrompt) => void;
  /** Gemini (Web) handoff: pass text and selected context to preview (or quick copy on Shift+Click). */
  onHandoff: (prompt: { text: string; mentions: Mention[]; extras: PromptExtras; quickCopy?: boolean }) => void;
  editorContext: EditorContext | null;
  onFork: () => void;
  onStop: () => void;
  onConfig: (configId: string, value: string) => void;
  onSetDefaultConfig: (configId: string, value: string, category?: string) => void;
  prompts: SavedPrompt[];
  /** Levity-Befehl ausführen; false = nicht erledigt (Text bleibt stehen). */
  onLocal: (name: string, arg: string) => boolean;
  onSavePrompt: (text: string) => void;
  onDeletePrompt: (id: string) => void;
  openPrompts: number; // Zähler: Prompt-Bibliothek von außen öffnen (/prompts)
}

const GROUP_LABEL: Record<SlashGroup, string> = { levity: "Levity", agy: "agy", prompt: "Saved prompts" };

/** Sucht ein "@wort" direkt vor dem Cursor. */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  return m ? { start: caret - m[2].length - 1, query: m[2] } : null;
}

let fileReq = 0;

const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
interface PendingImage extends ImageAttachment { id: number; url: string }
let imageSeq = 0;

function warmthTooltip(w: CacheWarmth): string {
  const mins = Math.floor(w.elapsedMs / 60_000);
  const idleText = mins < 1 ? t("< 1 min idle") : t("~{0} min idle", mins);
  const lines: string[] = [];
  if (w.state === "warm") {
    lines.push(t("Prompt cache is likely warm ({0}).", idleText));
  } else if (w.state === "uncertain" && w.reason === "low_hit") {
    lines.push(t("Cache state uncertain: last turn had a low cache hit ({0}).", idleText));
  } else if (w.state === "uncertain") {
    lines.push(t("Cache state uncertain after {0} – upstream eviction is possible.", idleText));
  } else {
    lines.push(t("Prompt cache is likely cold ({0}) – next turn will likely rebuild the cache.", idleText));
  }
  if (w.lastHitRate !== undefined) {
    lines.push(t("Last turn measured cache hit: {0}%.", Math.round(w.lastHitRate * 100)));
  }
  lines.push(t("Implicit prompt caching has no fixed TTL; switching model or thinking resets it. Consider /compact before long pauses on large chats."));
  return lines.join("\n");
}

function readImage(file: File): Promise<PendingImage> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result);
      resolve({ id: ++imageSeq, url, mimeType: file.type, data: url.slice(url.indexOf(",") + 1), name: file.name });
    };
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export function Composer(p: Props) {
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [menu, setMenu] = useState<string | null>(null); // geöffnete Auswahl (configId)
  const [idx, setIdx] = useState(0);
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [files, setFiles] = useState<{ query: string; list: Mention[] } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [ctxOn, setCtxOn] = useState({ file: true, selection: true, problems: false });
  const [fileOverride, setFileOverride] = useState<{ key: string; on: boolean } | null>(null);
  const sentFilesRef = useRef(new Map<string, number>());
  const [compactDismissedAt, setCompactDismissedAt] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [images, setImages] = useState<PendingImage[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null);
  const [library, setLibrary] = useState(false);
  const [libQuery, setLibQuery] = useState("");
  const slashList = useRef<HTMLUListElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Höhe des Eingabefelds, damit Menüs darüber nie oben aus dem Fenster ragen
  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => el.style.setProperty("--composer-top", `${Math.max(120, Math.round(el.getBoundingClientRect().top))}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const pendingCaret = useRef<number | null>(null);
  const lastReq = useRef(0);

  // Dateitreffer vom Host
  const handoffRef = useRef<() => void>(() => {});
  useEffect(() => onHostMessage<HostToChat>((m) => {
    if (m.type === "files" && m.requestId === lastReq.current) {
      setFiles((cur) => ({ query: cur?.query ?? "", list: m.files }));
    }
    if (m.type === "handoffRequest") handoffRef.current();
  }), []);

  // Text von außen einfügen (z. B. "Auswahl zum Chat hinzufügen")
  useEffect(() => {
    if (!p.insert) return;
    if (p.insert.replace) { setText(p.insert.text); pendingCaret.current = p.insert.text.length; setSlashDismissed(null); }
    else setText((cur) => (cur ? cur.replace(/\s*$/, "\n") : "") + p.insert!.text);
    if (p.insert.mentions?.length) setMentions((cur) => [...cur, ...p.insert!.mentions!]);
    // Zurückgenommene Nachricht: Bilder und Kontext-Auswahl wiederherstellen
    const ex = p.insert.extras;
    if (ex?.images?.length) {
      const back = ex.images.map((im) => ({ ...im, id: ++imageSeq, url: `data:${im.mimeType};base64,${im.data}` }));
      setImages((cur) => [...cur, ...back].slice(0, MAX_IMAGES));
    }
    if (ex?.selection || ex?.problems) setCtxOn((cur) => ({ ...cur, selection: cur.selection || !!ex.selection, problems: cur.problems || !!ex.problems }));
    ta.current?.focus();
  }, [p.insert?.n]);

  // Höhe automatisch anpassen + Cursor nach Einfügen setzen
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 260) + "px";
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      setCaret(pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [text]);

  useEffect(() => { ta.current?.focus(); }, []);
  useEffect(() => { if (p.openPrompts) { setLibrary(true); setLibQuery(""); } }, [p.openPrompts]);
  useEffect(() => {
    sentFilesRef.current.clear();
    setFileOverride(null);
    setCompactDismissedAt(null);
  }, [p.sessionId, p.compactCount]);

  const warmth = cacheWarmth(p.lastTurnEndAt, p.context?.used, nowTick, p.lastTurnCacheHitRate);
  useEffect(() => {
    const now0 = Date.now();
    setNowTick(now0);
    if (!p.lastTurnEndAt || p.busy) return;
    const initial = cacheWarmth(p.lastTurnEndAt, p.context?.used, now0, p.lastTurnCacheHitRate);
    if (!initial || initial.state === "cold") return;
    const h = setInterval(() => {
      const now = Date.now();
      setNowTick(now);
      const next = cacheWarmth(p.lastTurnEndAt, p.context?.used, now, p.lastTurnCacheHitRate);
      if (!next || next.state === "cold") clearInterval(h);
    }, 15_000);
    return () => clearInterval(h);
  }, [p.lastTurnEndAt, p.context?.used, p.lastTurnCacheHitRate, p.busy]);

  // ---- Slash-Menü (am Anfang ODER mitten im Text nach Leerzeichen): Befehle, am Anfang auch Argumente ----
  const allSlash = useMemo(() => buildSlashItems(p.commands, p.prompts), [p.commands, p.prompts]);
  const parsed = parseSlash(text);
  const activeSlash = slashAt(text, caret);
  const slashKey = activeSlash ? `${activeSlash.start}:${activeSlash.query}` : parsed ? `arg:${text}` : null;
  const isInlineSlash = !!activeSlash?.inline;
  const slashQuery = activeSlash ? activeSlash.query : (parsed && !parsed.hasSpace ? parsed.name : null);
  const slashPool = useMemo(
    () => (isInlineSlash ? allSlash.filter((i) => i.group !== "levity") : allSlash),
    [allSlash, isInlineSlash],
  );
  const slashOpen = !!(activeSlash || (parsed && parsed.hasSpace)) && slashDismissed !== slashKey && (!isInlineSlash || slashPool.length > 0);
  const slash: SlashItem[] = useMemo(
    () => (slashQuery !== null ? filterSlash(slashPool, slashQuery) : []),
    [slashPool, slashQuery],
  );
  const argItem = !activeSlash && parsed?.hasSpace ? allSlash.find((i) => i.group === "levity" && i.name === parsed.name.toLowerCase()) : undefined;
  const args = argItem ? argChoices(argItem, p.configOptions, parsed!.arg) : [];
  const slashLen = slashOpen ? (slash.length || args.length) : 0;

  // ---- @-Dateien ----
  const mention = mentionAt(text, caret);
  const mentionKey = mention ? `${mention.start}:${mention.query}` : null;
  const mentionOpen = !!mention && dismissed !== mentionKey;
  useEffect(() => {
    if (!mentionOpen || !mention) { setFiles(null); return; }
    const h = setTimeout(() => {
      lastReq.current = ++fileReq;
      setFiles((cur) => ({ query: mention.query, list: cur?.list ?? [] }));
      post<ChatToHost>({ type: "findFiles", requestId: lastReq.current, query: mention.query });
    }, 90);
    return () => clearTimeout(h);
  }, [mentionKey, mentionOpen]);
  const fileList = mentionOpen ? files?.list ?? [] : [];

  const listLen = slashLen || fileList.length;
  const activeIdx = listLen ? Math.min(idx, listLen - 1) : 0;

  // Markierten Eintrag im Slash-Menü sichtbar halten
  useEffect(() => {
    slashList.current?.querySelector<HTMLElement>("li.on")?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, slashLen]);

  function pickFile(f: Mention) {
    if (!mention) return;
    const before = text.slice(0, mention.start);
    const after = text.slice(caret);
    const insert = `@${f.rel} `;
    setText(before + insert + after.replace(/^\s/, ""));
    pendingCaret.current = before.length + insert.length;
    setMentions((cur) => cur.some((m) => m.path === f.path && m.rel === f.rel) ? cur : [...cur, f]);
    setIdx(0);
    ta.current?.focus();
  }

  function setInput(v: string) {
    setText(v);
    pendingCaret.current = v.length;
    setIdx(0);
    setSlashDismissed(null);
  }

  /** Eintrag übernehmen. complete=true (Tab): nur vervollständigen, nie ausführen. */
  function pickSlash(item: SlashItem, complete = false) {
    if (activeSlash?.inline) {
      const before = text.slice(0, activeSlash.start);
      const after = text.slice(caret);
      const inserted = item.group === "prompt" ? (item.promptText ?? "") : `/${item.name}`;
      const suffix = after.startsWith(" ") ? "" : " ";
      setText(before + inserted + suffix + after);
      pendingCaret.current = before.length + inserted.length + suffix.length;
      setIdx(0);
      setSlashDismissed(null);
      ta.current?.focus();
      return;
    }
    if (item.group === "prompt") { setInput(item.promptText ?? ""); return; }
    if (complete || item.argOption || item.needsArg) { setInput(`/${item.name} `); return; }
    if (item.group === "levity") { if (p.onLocal(item.name, "")) setInput(""); return; }
    sendText(`/${item.name}`); // agy-Befehl ohne Argument: gleich senden
  }

  function pickArg(value: string) {
    if (!argItem) return;
    if (p.onLocal(argItem.name, value)) setInput("");
  }

  function sendText(v: string) {
    if (p.disabled) return;
    p.onSend({ text: v, attachments: [] });
    setInput("");
  }

  // ---- Kontext-Leiste & Bilder ----
  const ctx = p.editorContext;
  const ecoEnabled = p.ecoSettings?.ecoContext ?? true;
  const fileKey = ctx ? `${ctx.path}:${ctx.version ?? ""}` : "";
  const alreadyShared = !!(ecoEnabled && ctx && ctx.version !== undefined && sentFilesRef.current.get(ctx.path) === ctx.version);
  const fileAttached = fileOverride?.key === fileKey ? fileOverride.on : (ctxOn.file && !alreadyShared);
  const errors = ctx?.problems.filter((x) => x.severity === "error").length ?? 0;
  const warnings = (ctx?.problems.length ?? 0) - errors;
  const ctxName = ctx ? ctx.rel.slice(ctx.rel.lastIndexOf("/") + 1) : "";
  const selLabel = ctx?.selection
    ? (ctx.selection.startLine === ctx.selection.endLine ? `${t("Line")} ${ctx.selection.startLine}` : `${t("Lines")} ${ctx.selection.startLine}–${ctx.selection.endLine}`)
    : "";
  const probLabel = [errors ? `${errors} ${t(errors === 1 ? "error" : "errors")}` : "", warnings ? `${warnings} ${t(warnings === 1 ? "warning" : "warnings")}` : ""].filter(Boolean).join(", ");

  async function addImages(files: File[]) {
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (!imgs.length) return false;
    setImageError(null);
    const room = MAX_IMAGES - images.length;
    if (room <= 0) { setImageError(t("At most 5 images per message.")); return true; }
    const ok = imgs.slice(0, room).filter((f) => f.size <= MAX_IMAGE_BYTES);
    if (ok.length < imgs.length) setImageError(imgs.length > room ? t("At most 5 images per message.") : t("Images may be at most 8 MB."));
    const read = await Promise.all(ok.map(readImage));
    setImages((cur) => [...cur, ...read].slice(0, MAX_IMAGES));
    return true;
  }

  function onPaste(e: React.ClipboardEvent) {
    const files = [...e.clipboardData.items].filter((i) => i.kind === "file" && i.type.startsWith("image/")).map((i) => i.getAsFile()).filter((f): f is File => !!f);
    if (files.length) { e.preventDefault(); void addImages(files); }
  }

  function onDrop(e: React.DragEvent) {
    setDragging(false);
    const files = [...e.dataTransfer.files];
    if (files.some((f) => f.type.startsWith("image/"))) { e.preventDefault(); void addImages(files); }
  }

  function submit() {
    const v = text.trim();
    if ((!v && !images.length) || p.disabled) return;
    // Levity-Befehl? Lokal ausführen statt an agy zu schicken.
    const cmd = parseSlash(v);
    if (cmd && !images.length && allSlash.some((i) => i.group === "levity" && i.name === cmd.name.toLowerCase())) {
      if (p.onLocal(cmd.name.toLowerCase(), cmd.arg)) setInput("");
      return;
    }
    const extras: PromptExtras = {};
    const attachments: string[] = [];
    if (ctx && fileAttached) {
      extras.file = true;
      attachments.push(ctxName);
      if (ctx.version !== undefined) sentFilesRef.current.set(ctx.path, ctx.version);
      setFileOverride(null);
    }
    if (ctx?.selection && ctxOn.selection) { extras.selection = true; attachments.push(`${ctxName} · ${selLabel}`); }
    if (ctx?.problems.length && ctxOn.problems) { extras.problems = true; attachments.push(probLabel); }
    if (images.length) extras.images = images.map(({ mimeType, data, name }) => ({ mimeType, data, name }));
    p.onSend({ text: v, mentions: mentions.filter((m) => v.includes(`@${m.rel}`)), extras, attachments });
    setText("");
    setMentions([]);
    setImages([]);
    setImageError(null);
  }

  /** "Gemini (Web)": Frage + Kontext-Auswahl an die Übergabe-Vorschau geben (Shift+Klick = Schnellkopie bei 0 Secrets). */
  function handoff(quickCopy = false) {
    const v = text.trim();
    const extras: PromptExtras = {};
    if (ctx && fileAttached) extras.file = true;
    if (ctx?.selection && ctxOn.selection) extras.selection = true;
    if (ctx?.problems.length && ctxOn.problems) extras.problems = true;
    p.onHandoff({ text: v, mentions: mentions.filter((m) => v.includes(`@${m.rel}`)), extras, quickCopy });
    if (images.length) setImageError(t("Images are not copied to Gemini (Web) – add them there yourself."));
    setText("");
    setMentions([]);
  }
  handoffRef.current = () => handoff(false);

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return; // Eingabemethode (z. B. Chinesisch) nutzt Enter und Esc selbst
    if (e.key === "Escape") {
      if (slashOpen) { e.preventDefault(); setSlashDismissed(slashKey); return; }
      if (mentionOpen) { e.preventDefault(); setDismissed(mentionKey); return; }
      if (p.busy) { e.preventDefault(); p.onStop(); }
      return;
    }
    if (listLen) {
      if (e.key === "ArrowDown") { e.preventDefault(); setIdx((activeIdx + 1) % listLen); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setIdx((activeIdx - 1 + listLen) % listLen); return; }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        const tab = e.key === "Tab";
        if (slashLen && slash.length) pickSlash(slash[activeIdx], tab);
        else if (slashLen && args.length) { if (tab) setInput(`/${argItem!.name} ${args[activeIdx].value}`); else pickArg(args[activeIdx].value); }
        else pickFile(fileList[activeIdx]);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
  }

  function insertToken(ch: "@" | "/") {
    const el = ta.current;
    const pos = el?.selectionStart ?? text.length;
    const needsSpace = pos > 0 && !/\s/.test(text[pos - 1]);
    const ins = (needsSpace ? " " : "") + ch;
    setText(text.slice(0, pos) + ins + text.slice(pos));
    pendingCaret.current = pos + ins.length;
    if (ch === "@") setDismissed(null);
    else setSlashDismissed(null);
    el?.focus();
  }

  const opt = (id: string) => p.configOptions.find((o) => o.id === id || o.category === id);
  const model = opt("model");
  const mode = opt("mode");
  const thought = opt("thought_level");
  const knownIds = new Set([mode?.id, model?.id, thought?.id].filter(Boolean));
  const extraOptions = p.configOptions.filter((o) => !knownIds.has(o.id) && o.options.length > 0);
  const defaultFor = (o: ConfigOption) => matchConfigOptionValue(o, lookupDefaultConfig(o, p.defaultConfigs));
  const ctxPct = p.context && p.context.size ? Math.round((p.context.used / p.context.size) * 100) : undefined;
  const compactHintTokens = p.ecoSettings?.compactHintTokens ?? DEFAULT_COMPACT_HINT_TOKENS;
  const compactCheck = shouldSuggestCompact(p.context, compactHintTokens);
  const compactSuggested = compactCheck.suggest;
  const coldLarge = warmth?.state === "cold" && (p.context?.used ?? 0) >= CACHE_COLD_COMPACT_TOKENS;
  const warnDismissed = compactDismissedAt !== null && (p.context?.used ?? 0) < compactDismissedAt + 30_000;
  const showCompactWarn = !p.busy && !warnDismissed && (compactSuggested || coldLarge);
  const modeClass = mode ? `mode-${mode.currentValue.replace(/[^\w-]/g, "")}` : "";
  const libList = p.prompts.filter((x) => !libQuery || `${x.name} ${x.text}`.toLowerCase().includes(libQuery.toLowerCase()));

  return (
    <div ref={root} className={`composer ${modeClass} ${p.busy ? "busy" : ""} ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => { if ([...e.dataTransfer.items].some((i) => i.type.startsWith("image/"))) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}>
      {showCompactWarn && p.context && (
        <div className="ctx-meter-warn" role="status">
          <Icon name="warn" size={12} />
          <span>
            {ctxPct !== undefined && ctxPct >= 75
              ? t("Context is {0}% full", ctxPct)
              : coldLarge && !compactSuggested
                ? t("Cache expired at {0} tokens – compacting saves quota", formatTokens(p.context.used))
                : t("Context is at {0} tokens – compacting saves quota", formatTokens(p.context.used))}
          </span>
          <span className="cb-spacer" />
          <button type="button" className="lv-btn secondary" disabled={p.disabled} onClick={() => p.onSend({ text: "/compact", attachments: [] })}>
            {t("Compact (/compact)")}
          </button>
          <button type="button" className="lv-btn" title={t("Offload a question or planning round to Gemini (Web) with 0 agy quota")} onClick={() => handoff(false)}>
            <Icon name="sparkles" size={11} /> {t("Gemini (Web)")}
          </button>
          <button type="button" className="lv-btn" onClick={() => post<ChatToHost>({ type: "runCommand", command: p.provider === "claude" ? "levity.newClaudeSession" : "levity.newSession" })}>
            {t("New session")}
          </button>
          <button type="button" className="lv-btn cb-icon" title={t("Close")} aria-label={t("Close")} onClick={() => setCompactDismissedAt(p.context!.used)}>
            <Icon name="x" size={11} />
          </button>
        </div>
      )}
      {(ctx || images.length > 0) && (
        <div className="ctx-bar">
          {ctx && (
            <button
              className={`ctx-chip ${fileAttached ? "on" : ""} ${alreadyShared && !fileAttached ? "eco-shared" : ""}`}
              title={`${ctx.rel}\n${alreadyShared && !fileAttached ? t("Already shared unchanged in this chat – click to attach again") : t("Click to include or leave out")}`}
              onClick={() => {
                const next = !fileAttached;
                setFileOverride({ key: fileKey, on: next });
                if (!alreadyShared) setCtxOn({ ...ctxOn, file: next });
              }}>
              <Icon name="file" size={11} /> <span className="ctx-chip-name">{ctxName}</span>
              {alreadyShared && !fileAttached && <span className="ctx-eco-tag">{t("shared")}</span>}
            </button>
          )}
          {ctx?.selection && (
            <button className={`ctx-chip ${ctxOn.selection ? "on" : ""}`} title={t("Selected code")}
              onClick={() => setCtxOn({ ...ctxOn, selection: !ctxOn.selection })}>
              <Icon name="list" size={11} /> {selLabel}
            </button>
          )}
          {ctx && ctx.problems.length > 0 && (
            <button className={`ctx-chip ${ctxOn.problems ? "on" : ""} ${errors ? "err" : "warn"}`}
              title={ctx.problems.slice(0, 8).map((x) => `${x.line}: ${x.message}`).join("\n")}
              onClick={() => setCtxOn({ ...ctxOn, problems: !ctxOn.problems })}>
              <Icon name="warn" size={11} /> {probLabel}
            </button>
          )}
          {images.map((img) => (
            <span key={img.id} className="ctx-image" title={img.name}>
              <img src={img.url} alt={img.name ?? ""} />
              <button className="ctx-image-x" title={t("Remove")} aria-label={`${t("Remove")}: ${img.name ?? t("Image")}`} onClick={() => { setImageError(null); setImages((cur) => cur.filter((x) => x.id !== img.id)); }}><Icon name="x" size={10} /></button>
            </span>
          ))}
        </div>
      )}
      {imageError && <div className="ctx-error">{imageError}</div>}
      {slashOpen && slashQuery !== null && (
        <div className="popover slash-menu">
          <div className="slash-head">
            <Icon name="search" size={12} />
            <span>{slashQuery ? <>{t("Commands matching")} „{slashQuery}“</> : t("Commands")}</span>
            <span className="slash-count">{slash.length}</span>
          </div>
          {slash.length === 0 && <div className="popover-empty">{t("No matching command")}</div>}
          <ul id="lv-ac" ref={slashList} role="listbox" aria-label={t("Commands")}>
            {slash.map((c, i) => (
              <SlashRow key={c.key} id={`lv-ac-${i}`} item={c} on={i === activeIdx} header={i === 0 || slash[i - 1].group !== c.group}
                query={slashQuery} onPick={() => { pickSlash(c); ta.current?.focus(); }} onHover={() => setIdx(i)} />
            ))}
          </ul>
          <div className="slash-foot">↑↓ {t("navigate")} · Tab {t("complete")} · Enter {t("run")} · Esc {t("close")}</div>
        </div>
      )}
      {slashOpen && argItem && args.length > 0 && (
        <div className="popover slash-menu">
          <div className="slash-head"><span>/{argItem.name} — {t(argItem.description)}</span></div>
          <ul id="lv-ac" ref={slashList} role="listbox" aria-label={argItem.name}>
            {args.map((a, i) => (
              <li key={a.value} id={`lv-ac-${i}`} role="option" aria-selected={i === activeIdx} className={`slash-row ${i === activeIdx ? "on" : ""}`}
                onMouseEnter={() => setIdx(i)} onMouseDown={(e) => { e.preventDefault(); pickArg(a.value); }}>
                <span className="popover-check">{a.current && <Icon name="check" size={12} />}</span>
                <span className="slash-name">{a.name}</span>
                <span className="slash-desc">{a.description ?? a.value}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {library && (
        <PromptLibrary list={libList} query={libQuery} setQuery={setLibQuery} canSave={!!text.trim()}
          onClose={(refocus) => { setLibrary(false); if (refocus) ta.current?.focus(); }}
          onInsert={(x) => { setInput(x.text); setLibrary(false); ta.current?.focus(); }}
          onSave={() => { p.onSavePrompt(text); }}
          onDelete={p.onDeletePrompt} />
      )}
      {mentionOpen && !slashLen && (
        <ul id="lv-ac" className="popover slash files" role="listbox" aria-label={t("Mention a file")}>
          <li className="popover-title">{t("Mention a file")}</li>
          {fileList.length === 0 && <li className="popover-empty">{t("No matching files")}</li>}
          {fileList.map((f, i) => {
            const cut = f.rel.lastIndexOf("/");
            return (
              <li key={f.path + f.rel} id={`lv-ac-${i}`} role="option" aria-selected={i === activeIdx} className={i === activeIdx ? "on" : ""}
                onMouseDown={(e) => { e.preventDefault(); pickFile(f); }} title={f.path}>
                <Icon name="file" size={13} />
                <span className="file-name">{f.rel.slice(cut + 1)}</span>
                <span className="slash-desc">{cut > 0 ? f.rel.slice(0, cut) : ""}</span>
              </li>
            );
          })}
        </ul>
      )}
      <textarea
        ref={ta}
        rows={1}
        value={text}
        placeholder={p.busy ? t("Queue another message…") : p.provider === "claude" ? t("Ask Claude anything…") : t("Ask agy anything…")}
        onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart); setIdx(0); setDismissed(null); }}
        onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => { setDismissed(mentionKey); setSlashDismissed(slashKey); }}
        disabled={p.disabled}
        aria-label={p.provider === "claude" ? t("Ask Claude anything…") : t("Ask agy anything…")}
        aria-autocomplete="list" aria-controls={listLen ? "lv-ac" : undefined} aria-activedescendant={listLen ? `lv-ac-${activeIdx}` : undefined}
      />
      {mentions.some((m) => text.includes(`@${m.rel}`)) && (
        <div className="mention-chips">
          {mentions.filter((m, i, a) => text.includes(`@${m.rel}`) && a.findIndex((x) => x.rel === m.rel) === i).map((m) => (
            <span key={m.rel} className="mention-chip" title={m.path}>
              <Icon name="file" size={11} /> {m.rel}
              <button type="button" className="mention-chip-x" title={t("Remove")} aria-label={`${t("Remove")}: ${m.rel}`}
                onClick={() => {
                  setMentions((cur) => cur.filter((x) => x.rel !== m.rel));
                  setText((cur) => cur.replace(new RegExp(`@${m.rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s?`, "g"), "").trimStart());
                }}>
                <Icon name="x" size={9} />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="composer-bar">
        <button className="lv-btn cb-icon" title={t("Mention a file")} onClick={() => insertToken("@")}><Icon name="at" /></button>
        <button className="lv-btn cb-icon" title={t("Commands")} onClick={() => insertToken("/")}><Icon name="slash" /></button>
        <button className={`lv-btn cb-icon ${library ? "on" : ""}`} title={t("Prompt library")} onClick={() => { setLibrary(!library); setLibQuery(""); }}><Icon name="book" /></button>
        {mode && <Picker option={mode} icon="bolt" open={menu === mode.id} setOpen={(o) => setMenu(o ? mode.id : null)} onPick={p.onConfig} defaultValue={defaultFor(mode)} onSetDefault={p.onSetDefaultConfig} />}
        {model && <Picker option={model} icon="feather" open={menu === model.id} setOpen={(o) => setMenu(o ? model.id : null)} onPick={p.onConfig} defaultValue={defaultFor(model)} onSetDefault={p.onSetDefaultConfig} accent />}
        {thought && <Picker option={thought} icon="brain" open={menu === thought.id} setOpen={(o) => setMenu(o ? thought.id : null)} onPick={p.onConfig} defaultValue={defaultFor(thought)} onSetDefault={p.onSetDefaultConfig} />}
        {extraOptions.map((o) => (
          <Picker key={o.id} option={o} icon="gear" open={menu === o.id} setOpen={(isOpen) => setMenu(isOpen ? o.id : null)} onPick={p.onConfig} defaultValue={defaultFor(o)} onSetDefault={p.onSetDefaultConfig} />
        ))}
        <button className="lv-btn cb-icon" title={t("Branch session: open a copy of this conversation in a new tab")}
          onClick={p.onFork} disabled={p.busy || p.disabled}><Icon name="branch" /></button>
        <span className="cb-spacer" />
        {p.queued > 0 && <span className="lv-pill">{p.queued} {t("queued")}</span>}
        {warmth && !p.busy && (
          <span
            className={`cb-cache ${warmth.state}`}
            title={warmthTooltip(warmth)}>
            {warmth.state === "warm"
              ? `⚡ ${t("Cache ~warm")}`
              : warmth.state === "uncertain"
                ? `◐ ${t("Cache uncertain")}`
                : `❄ ${t("Cache cold")}`}
          </span>
        )}
        {p.compacted && !p.context && !p.busy && (
          <span className="cb-compacted" title={t("Conversation compacted – the smaller context size will appear on your next message.")}>
            <Icon name="check" size={11} /> {t("Compacted")}
          </span>
        )}
        {ctxPct !== undefined && (
          <button type="button" className={`cb-ctx ${compactSuggested || ctxPct >= 80 ? "warn" : ""}`} disabled={p.busy || p.disabled}
            title={`${t("Context")}: ${p.context!.used.toLocaleString(getLocale())} / ${p.context!.size.toLocaleString(getLocale())}\n${t("Click to compact the conversation (/compact)")}`}
            onClick={() => p.onSend({ text: "/compact", attachments: [] })}>
            <span className="cb-ctx-ring" style={{ ["--p" as string]: `${Math.min(100, ctxPct)}` }} />{ctxPct}%
          </button>
        )}
        <span className="cb-end">
        <button type="button" className="lv-btn cb-gemini" title={!text.trim() && !ctx?.selection ? t("Type a question or select code first – then ask Gemini (Web) with 0 agy quota.") : t("Ask Gemini (Web) via the clipboard – 0 agy quota. Nothing is sent to agy. Shift+Click skips preview if 0 secrets.")}
          onClick={(e) => handoff(e.shiftKey)} disabled={!text.trim() && !ctx?.selection}>
          <Icon name="sparkles" size={12} /> {t("Gemini (Web)")}
        </button>
        {p.busy ? (
          <button className="send stop" title={`${t("Stop")} (Esc)`} onClick={p.onStop}><Icon name="stop" /></button>
        ) : (
          <button className="send" title={`${t("Send")} (Enter)`} onClick={submit} disabled={(!text.trim() && !images.length) || p.disabled}><Icon name="send" /></button>
        )}
        </span>
      </div>
    </div>
  );
}

/** Hebt die Suchtreffer im Befehlsnamen hervor. */
function Highlight({ text, query }: { text: string; query: string }) {
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark>{text.slice(i, i + query.length)}</mark>{text.slice(i + query.length)}</>;
}

function SlashRow({ id, item, on, header, query, onPick, onHover }: {
  id: string; item: SlashItem; on: boolean; header: boolean; query: string; onPick: () => void; onHover: () => void;
}) {
  return (
    <>
      {header && <li className="popover-title slash-group">{t(GROUP_LABEL[item.group])}</li>}
      <li id={id} role="option" aria-selected={on} className={`slash-row ${on ? "on" : ""}`} title={item.promptText ?? item.description}
        onMouseEnter={onHover} onMouseDown={(e) => { e.preventDefault(); onPick(); }}>
        <span className="slash-name">{item.group === "prompt" ? "" : "/"}<Highlight text={item.name} query={query} /></span>
        {item.hint && <span className="slash-hint">{item.hint}</span>}
        <span className="slash-desc">{item.group === "levity" ? t(item.description) : item.description}</span>
      </li>
    </>
  );
}

function PromptLibrary({ list, query, setQuery, canSave, onClose, onInsert, onSave, onDelete }: {
  list: SavedPrompt[]; query: string; setQuery: (q: string) => void; canSave: boolean;
  onClose: (refocus?: boolean) => void; onInsert: (p: SavedPrompt) => void; onSave: () => void; onDelete: (id: string) => void;
}) {
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { setHi(0); }, [query]);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onClose(); };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [onClose]);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" && list.length) { e.preventDefault(); setHi((hi + 1) % list.length); }
    else if (e.key === "ArrowUp" && list.length) { e.preventDefault(); setHi((hi - 1 + list.length) % list.length); }
    else if (e.key === "Enter" && list[hi]) { e.preventDefault(); onInsert(list[hi]); }
  };
  return (
    <div ref={ref} className="popover prompt-lib" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(true); } }}>
      <div className="slash-head">
        <Icon name="book" size={12} /><span>{t("Prompt library")}</span>
        <button className="lv-btn cb-icon" title={t("Close")} aria-label={t("Close")} onClick={() => onClose(true)}><Icon name="x" size={11} /></button>
      </div>
      <input className="lib-search" autoFocus placeholder={t("Search prompts")} value={query} onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKey} role="combobox" aria-expanded aria-controls="lv-prompt-list" aria-activedescendant={list[hi] ? `lv-prompt-${list[hi].id}` : undefined} />
      <ul id="lv-prompt-list" role="listbox" aria-label={t("Prompt library")}>
        {list.length === 0 && <li className="popover-empty">{t("No saved prompts yet. Write a prompt and save it here.")}</li>}
        {list.map((x, i) => (
          <li key={x.id} id={`lv-prompt-${x.id}`} role="option" aria-selected={i === hi} className={`lib-row ${i === hi ? "on" : ""}`} title={x.text}
            onMouseEnter={() => setHi(i)} onMouseDown={(e) => { if ((e.target as HTMLElement).closest(".lib-del")) return; e.preventDefault(); onInsert(x); }}>
            <span className="lib-name">{x.name}</span>
            <span className="slash-desc">{x.text.replace(/\s+/g, " ")}</span>
            <button className="lv-btn cb-icon lib-del" title={t("Delete")} aria-label={`${t("Delete")}: ${x.name}`} onClick={() => onDelete(x.id)}><Icon name="trash" size={11} /></button>
          </li>
        ))}
      </ul>
      <div className="slash-foot">
        <button className="lv-btn secondary" disabled={!canSave} onClick={onSave}><Icon name="plus" size={11} /> {t("Save current text as prompt")}</button>
      </div>
    </div>
  );
}

function Picker({ option, icon, open, setOpen, onPick, defaultValue, onSetDefault, accent }: {
  option: ConfigOption; icon: string; open: boolean; setOpen: (o: boolean) => void;
  onPick: (id: string, v: string) => void;
  defaultValue?: string;
  onSetDefault: (id: string, value: string, category?: string) => void;
  accent?: boolean;
}) {
  const current = option.options.find((o) => o.value === option.currentValue);
  const ref = useRef<HTMLDivElement>(null);
  const [hi, setHi] = useState(-1);
  useEffect(() => { if (open) setHi(Math.max(0, option.options.findIndex((o) => o.value === option.currentValue))); }, [open]);
  const n = option.options.length;
  const pick = (v: string) => { onPick(option.id, v); setOpen(false); };
  const onKey = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(true); }
      return;
    }
    if (e.key === "ArrowDown") { e.preventDefault(); setHi((hi + 1) % n); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setHi((hi - 1 + n) % n); }
    else if (e.key === "Home") { e.preventDefault(); setHi(0); }
    else if (e.key === "End") { e.preventDefault(); setHi(n - 1); }
    else if ((e.key === "Enter" || e.key === " ") && option.options[hi]) { e.preventDefault(); pick(option.options[hi].value); }
    else if (e.key === "Escape" || e.key === "Tab") setOpen(false);
  };
  const listId = `lv-picker-${option.id}`;
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  return (
    <div className="picker" ref={ref}>
      <button className={`chip ${accent ? "accent" : ""}`} onClick={() => setOpen(!open)} onKeyDown={onKey} title={`${option.name}: ${current?.name ?? option.currentValue}`}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-activedescendant={open && option.options[hi] ? `${listId}-${hi}` : undefined}>
        <Icon name={icon} size={12} /> <span className="chip-label">{current?.name ?? option.currentValue}</span>
      </button>
      {open && (
        <div className="popover picker-pop">
          <ul className="picker-list" role="listbox" aria-label={option.name} id={listId}>
            <li className="popover-title" role="presentation">{option.name}</li>
            {option.options.map((o, i) => {
              const isCurrent = o.value === option.currentValue;
              const isDefault = o.value === defaultValue;
              return (
                <li key={o.value} id={`${listId}-${i}`} role="option" aria-selected={isCurrent}
                  className={`${isCurrent ? "on" : ""} ${isDefault ? "is-default" : ""} ${i === hi ? "hi" : ""}`}
                  onMouseEnter={() => setHi(i)}
                  onMouseDown={(e) => {
                    if ((e.target as HTMLElement).closest(".popover-default")) return;
                    e.preventDefault();
                    pick(o.value);
                  }}>
                  <span className="popover-check">{isCurrent && <Icon name="check" size={12} />}</span>
                  <span className="popover-label">
                    <span>{o.name}</span>
                    {o.description && <span className="popover-desc">{o.description}</span>}
                  </span>
                  <button
                    type="button"
                    className={`lv-btn cb-icon popover-default ${isDefault ? "on" : ""}`}
                    aria-pressed={isDefault}
                    aria-label={isDefault ? t("Default for new chats (click to remove)") : t("Set as default for new chats")}
                    title={isDefault ? t("Default for new chats (click to remove)") : t("Set as default for new chats")}
                    onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSetDefault(option.id, isDefault ? "" : o.value, option.category);
                    }}>
                    <Icon name="star" size={12} />
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="popover-foot">
            <Icon name="star" size={10} /> <span>{t("Default for new chats")}</span>
          </div>
        </div>
      )}
    </div>
  );
}
