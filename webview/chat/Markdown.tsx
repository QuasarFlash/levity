import { decodeFileHref } from "../../src/shared/paths";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import MarkdownIt from "markdown-it";
import { post } from "../shared/vscode";
import { t } from "../shared/i18n";
import type { ChatToHost } from "../../src/shared/protocol";

// html:false → rohes HTML aus Modellantworten wird escaped (Schutz vor Einschleusung)
const md = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false });

// agy verlinkt Dateien als file:///…; markdown-it lehnt file: standardmäßig ab und zeigt dann Rohtext.
// Erlaubt sind http(s), file, mailto und relative Ziele – geöffnet wird ohnehin nur über den Host (href="#").
md.validateLink = (url) => !/^\s*(javascript|vbscript|data):/i.test(url);

function slugifyHeading(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

// Überschriften mit lokalem data-heading-slug versehen (keine globalen doppelten IDs im Chat-DOM)
// sowie GitHub-Alerts (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION]) erkennen.
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:\r?\n|$)/i;
md.core.ruler.after("inline", "levity_enhancements", (state) => {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === "heading_open" && tokens[i + 1]?.type === "inline") {
      const slug = slugifyHeading(tokens[i + 1].content);
      if (slug) tok.attrSet("data-heading-slug", slug);
    } else if (tok.type === "list_item_open" && tokens[i + 1]?.type === "paragraph_open" && tokens[i + 2]?.children?.[0]?.type === "text") {
      // Aufgabenlisten: „[ ]“ und „[x]“ als Kästchen
      const first = tokens[i + 2].children![0];
      const box = /^\[([ xX])\]\s+/.exec(first.content);
      if (box) {
        tok.attrJoin("class", "md-task");
        first.content = `${box[1] === " " ? "☐" : "☑"} ${first.content.slice(box[0].length)}`;
      }
    } else if (
      tok.type === "blockquote_open" &&
      tokens[i + 1]?.type === "paragraph_open" &&
      tokens[i + 2]?.type === "inline" &&
      tokens[i + 2].children?.length
    ) {
      const inline = tokens[i + 2];
      const first = inline.children![0];
      if (first?.type === "text") {
        const m = ALERT_RE.exec(first.content);
        if (m) {
          const kind = m[1].toLowerCase();
          tok.attrJoin("class", `md-alert md-alert-${kind}`);
          tok.attrSet("data-alert-label", m[1].toUpperCase());
          first.content = first.content.slice(m[0].length);
          if (!first.content && inline.children![1]?.type === "softbreak") {
            inline.children!.splice(0, 2);
          }
        }
      }
    }
  }
});

// Links: Dateilinks kurz anzeigen, alle Klicks an den Host geben
const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, opts, _env, self) => self.renderToken(tokens, idx, opts));
md.renderer.rules.link_open = (tokens, idx, opts, env, self) => {
  tokens[idx].attrSet("data-href", tokens[idx].attrGet("href") ?? "");
  tokens[idx].attrSet("href", "#");
  return defaultLinkOpen(tokens, idx, opts, env, self);
};

// Codeblöcke mit Sprachlabel + Kopierknopf
md.renderer.rules.fence = (tokens, idx) => {
  const tok = tokens[idx];
  const lang = (tok.info || "").trim().split(/\s+/)[0];
  const code = md.utils.escapeHtml(tok.content);
  return `<div class="md-code"><div class="md-code-head"><span>${md.utils.escapeHtml(lang || "text")}</span>` +
    `<button class="md-copy" data-copy="1" title="${md.utils.escapeHtml(t("Copy"))}">${md.utils.escapeHtml(t("Copy"))}</button></div><pre><code>${code}</code></pre></div>`;
};

/** Eigene Nachrichten: Zeilenumbrüche so zeigen, wie sie eingegeben wurden. */
const WITH_BREAKS = { breaks: true };
md.renderer.rules.softbreak = (_t, _i, opts, env) => ((env as typeof WITH_BREAKS | undefined)?.breaks || opts.breaks ? "<br>\n" : "\n");

function handleClick(e: React.MouseEvent<HTMLDivElement>, basePath?: string) {
  const target = e.target as HTMLElement;
  const a = target.closest("a[data-href]") as HTMLAnchorElement | null;
  if (a) {
    e.preventDefault();
    const href = a.dataset.href ?? "";
    if (href.startsWith("#")) {
      const slug = slugifyHeading(decodeFileHref(href.slice(1)));
      if (slug) {
        const root = e.currentTarget;
        const heading = Array.from(root.querySelectorAll<HTMLElement>("[data-heading-slug]"))
          .find((el) => el.dataset.headingSlug === slug);
        heading?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      return;
    }
    // markdown-it kodiert Umlaute, Leerzeichen und Backslashes; Dateipfade braucht der Host im Klartext (URLs bleiben)
    post<ChatToHost>({ type: "openLink", href: decodeFileHref(href), basePath });
    return;
  }
  const btn = target.closest("button[data-copy]") as HTMLButtonElement | null;
  if (btn) {
    const code = btn.closest(".md-code")?.querySelector("code")?.textContent ?? "";
    // Zwischenablage der Webview kann gesperrt sein – dann kopiert der Host
    navigator.clipboard.writeText(code).catch(() => post<ChatToHost>({ type: "copy", text: code }));
    btn.textContent = "✓";
    setTimeout(() => { btn.textContent = t("Copy"); }, 1200);
  }
}

export const Markdown = memo(function Markdown({ text, basePath, breaks }: { text: string; basePath?: string; breaks?: boolean }) {
  // Beim schnellen Streaming re-parsing auf ~60ms drosseln, kurze/fertige Nachrichten sofort rendern
  const [shown, setShown] = useState(text);
  const lastAt = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const now = performance.now();
    const elapsed = now - lastAt.current;
    if (text.length < 400 || elapsed >= 60) {
      if (timer.current !== undefined) { window.clearTimeout(timer.current); timer.current = undefined; }
      lastAt.current = now;
      setShown(text);
      return;
    }
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      lastAt.current = performance.now();
      setShown(text);
    }, 60 - elapsed);
    return () => {
      if (timer.current !== undefined) { window.clearTimeout(timer.current); timer.current = undefined; }
    };
  }, [text]);

  const html = useMemo(() => md.render(shown, breaks ? { ...WITH_BREAKS } : {}), [shown, breaks]);
  return <div className="md" onClick={(e) => handleClick(e, basePath)} dangerouslySetInnerHTML={{ __html: html }} />;
});
