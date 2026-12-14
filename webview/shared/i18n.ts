// Übersetzung für die Webviews. Der Host wählt die Sprache (Einstellung levity.language oder
// VS-Code-Sprache) und legt die passende Tabelle aus l10n/webview/<sprache>.json ins HTML.
// Englisch ist der Schlüssel selbst.
import { format } from "../../src/shared/lang";

declare global { interface Window { __LEVITY_I18N__?: { lang: string; strings: Record<string, string> } } }

const injected = typeof window !== "undefined" ? window.__LEVITY_I18N__ : undefined;
const table: Record<string, string> = injected?.strings ?? {};
let locale = injected?.lang ?? "en";
/** Setzt die Sprache für Datums- und Zahlenformate (die Texte kommen aus der Tabelle des Hosts). */
export function setLocale(l: string | undefined): void { locale = (l ?? injected?.lang ?? "en").toLowerCase(); }
export function getLocale(): string { return locale; }
export function t(key: string, ...args: (string | number)[]): string {
  const s = table[key] ?? key;
  return args.length ? format(s, args) : s;
}

export function relativeTime(iso: string | undefined): string {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return t("now");
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d`;
  return new Date(iso).toLocaleDateString(locale);
}

export function formatReset(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString(locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
