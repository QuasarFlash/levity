// Pfade relativ zum Arbeitsordner anzeigen (voller Pfad bleibt für Tooltips).
// Nutzt die gemeinsame Pfadlogik aus src/shared/paths.ts (POSIX-Slash-, %20- und Case-sicher).
import { relativeToRoot, replaceRootInText, toPosixSlashes } from "../../src/shared/paths";

let root = "";

export function setWorkspaceRoot(r: string | undefined | null): void {
  root = r ? toPosixSlashes(r).replace(/\/+$/, "") : "";
}

/** Kürzt einen Pfad im Arbeitsordner auf den relativen Teil; sonst unverändert (normalisiert). */
export function relPath(p: string, base: string = root): string {
  return relativeToRoot(p, base);
}

/** Ersetzt alle absoluten Vorkommen des Arbeitsordners in einem Text durch relative Pfade. */
export function relText(text: string, base: string = root): string {
  return replaceRootInText(text, base);
}
