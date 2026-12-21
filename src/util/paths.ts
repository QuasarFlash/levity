// agy liefert Pfade gemischt: "C:\\a\\b", "C:/a/b" und "/C:/a/b".
// Konsolidiert in src/shared/paths.ts (gemeinsam mit Webview).
export { baseName, isMarkdownPath, normalizeAgyPath, parseFileLink, pathKey, relativeToRoot, replaceRootInText, toPosixSlashes } from "../shared/paths";
