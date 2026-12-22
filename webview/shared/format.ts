// Zahlen einheitlich in der Sprache der Oberfläche: Tokens, Prozent, Dollar.
import { getLocale } from "./i18n";

const safe = (n: number | undefined): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);

export function fmtNumber(n: number | undefined, digits = 0, locale = getLocale()): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(safe(n));
}

/** 5.200 · 12,3k · 48,8 Mio. (en: 5,200 · 12.3k · 48.8M) */
export function fmtTokens(n: number | undefined, locale = getLocale()): string {
  const v = safe(n);
  if (Math.abs(v) >= 999_500) {
    return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: Math.abs(v) >= 100_000_000 && Math.abs(v) < 999_500_000 ? 0 : 1 }).format(v);
  }
  if (Math.abs(v) >= 10_000) return `${fmtNumber(v / 1000, Math.abs(v) >= 100_000 ? 0 : 1, locale)}k`;
  return fmtNumber(Math.round(v), 0, locale);
}

/** Prozentwert (0–100). Kleine Werte über null werden nicht zu 0 gerundet. */
export function fmtPct(value: number | undefined, locale = getLocale()): string {
  const v = safe(value);
  const pct = (x: number, digits: number) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: digits }).format(x / 100);
  if (v > 0 && v < 0.1) return `<${pct(0.1, 1)}`;
  return pct(v, Math.abs(v) >= 100 ? 0 : 1);
}

export function fmtUsd(usd: number | undefined, locale = getLocale()): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol" }).format(safe(usd));
}
