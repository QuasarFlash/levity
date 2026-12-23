// Brücke zur Webview-API von VS Code (darf nur einmal geholt werden).
import { ACCENTS } from "../../src/shared/theme";

declare function acquireVsCodeApi(): { postMessage(msg: unknown): void; getState(): unknown; setState(s: unknown): void };

const api = acquireVsCodeApi();

export function post<T>(msg: T): void { api.postMessage(msg); }
export function getState<T>(): T | undefined { return api.getState() as T | undefined; }
export function setState<T>(s: T): void { api.setState(s); }

/** Akzentfarbe (Einstellung levity.accent) gilt für alle Webviews – hier zentral gesetzt. */
function applyTheme(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const d = data as { type?: unknown; brand?: unknown; brand2?: unknown };
  if (d.type !== "theme" || typeof d.brand !== "string" || typeof d.brand2 !== "string") return false;
  const root = document.documentElement.style;
  root.setProperty("--lv-brand", d.brand);
  root.setProperty("--lv-brand-2", d.brand2);
  // Nur mit der Standardfarbe färbt der Anbieter die Oberfläche ein; eine selbst gewählte Farbe bleibt
  document.documentElement.toggleAttribute("data-accent-custom", d.brand !== ACCENTS.feather.brand);
  return true;
}

export function onHostMessage<T>(handler: (msg: T) => void): () => void {
  const fn = (e: MessageEvent) => { if (!applyTheme(e.data)) handler(e.data as T); };
  window.addEventListener("message", fn);
  return () => window.removeEventListener("message", fn);
}
