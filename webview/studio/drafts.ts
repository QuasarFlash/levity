// Ungespeicherte Entwürfe im Studio: Wechseln verwirft nie etwas. Reine Funktionen, testbar.

export interface Draft<T> {
  key: string; // Dateipfad oder "new:<n>"
  value: T;
  base: string; // Stand beim Öffnen bzw. nach dem letzten Speichern (JSON)
  path?: string; // Datei auf der Platte (fehlt bei neuen Entwürfen)
}
export interface DraftState<T> { cur: Draft<T> | null; kept: Draft<T>[] }

export const isDirty = <T>(d: Draft<T> | null | undefined): boolean => !!d && JSON.stringify(d.value) !== d.base;

/** Zu einem anderen Eintrag wechseln. Ein geänderter bleibt erhalten; gibt es zum Ziel schon einen Entwurf, geht es dort weiter. */
export function openDraft<T>(s: DraftState<T>, next: Draft<T> | null): DraftState<T> {
  if (next && s.cur?.key === next.key) return s;
  const all = s.cur && isDirty(s.cur) ? [...s.kept.filter((d) => d.key !== s.cur!.key), s.cur] : s.kept;
  const resume = next ? all.find((d) => d.key === next.key) : undefined;
  return { cur: resume ?? next, kept: all.filter((d) => d !== resume) };
}

/** Gespeichert: `value` ist jetzt der Stand auf der Platte – auch wenn inzwischen ein anderer Eintrag offen ist. */
export function markSaved<T>(s: DraftState<T>, key: string, path: string, value: T): DraftState<T> {
  const upd = (d: Draft<T>): Draft<T> => (d.key === key ? { ...d, key: path, path, base: JSON.stringify(value) } : d);
  return { cur: s.cur && upd(s.cur), kept: s.kept.map(upd).filter(isDirty) };
}

/** Neue Liste vom Host: Gelöschtes fällt weg, Unverändertes übernimmt den neuen Stand. */
export function syncDrafts<T extends { path?: string }>(s: DraftState<T>, items: T[]): DraftState<T> {
  const exists = (d: Draft<T>) => !d.path || items.some((x) => x.path === d.path);
  let cur = s.cur && exists(s.cur) ? s.cur : null;
  const onDisk = cur?.path ? items.find((x) => x.path === cur!.path) : undefined;
  if (cur && onDisk && !isDirty(cur) && JSON.stringify(onDisk) !== cur.base) cur = { ...cur, value: onDisk, base: JSON.stringify(onDisk) };
  return { cur, kept: s.kept.filter(exists) };
}
