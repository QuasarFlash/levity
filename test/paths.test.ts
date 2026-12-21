import { test } from "node:test";
import assert from "node:assert/strict";
import { isMarkdownPath } from "../src/shared/paths";
import { relPath, relText, setWorkspaceRoot } from "../webview/shared/paths";
import { commandResult, shortPath, toolSummary } from "../webview/chat/toolSummary";

test("relPath kürzt Pfade im Arbeitsordner (Windows, Groß-/Kleinschreibung egal)", () => {
  assert.equal(relPath("C:\\Work\\proj\\src\\a.ts", "c:\\work\\proj"), "src/a.ts");
  assert.equal(relPath("/c:/Work/proj/notes.txt", "C:\\Work\\proj"), "notes.txt");
  assert.equal(relPath("D:\\other\\x.ts", "C:\\Work\\proj"), "D:/other/x.ts");
  assert.equal(relPath("/home/u/p/a.md", "/home/u/p"), "a.md");
  assert.equal(relPath("/home/u/px/a.md", "/home/u/p"), "/home/u/px/a.md");
});

test("relText ersetzt den Arbeitsordner in Freitext", () => {
  assert.equal(relText("Lies C:\\Work\\proj\\src\\a.ts und C:/Work/proj/b.ts", "C:\\Work\\proj"), "Lies src\\a.ts und b.ts");
});

test("shortPath: außerhalb des Arbeitsordners nur Dateiname", () => {
  setWorkspaceRoot("C:\\Work\\proj");
  assert.equal(shortPath("C:\\Work\\proj\\src\\deep\\a.ts"), "src/deep/a.ts");
  assert.equal(shortPath("C:\\Users\\me\\.gemini\\x.json"), "x.json");
  const s = toolSummary({ toolCallId: "1", kind: "edit", locations: [{ path: "C:\\Work\\proj\\notes.txt" }] } as any);
  assert.equal(s.detail, "notes.txt");
  assert.equal(s.full, "C:\\Work\\proj\\notes.txt");
  setWorkspaceRoot(undefined);
});

test("commandResult entfernt agy-Füllzeilen und liefert den Exit-Code", () => {
  const call = (output: string, exit_code?: number) => ({ toolCallId: "1", kind: "execute", rawOutput: { output, exit_code } } as any);
  assert.deepEqual(commandResult(call("Command exited with code 0.\n\nNo output from the command.", 0)), { exitCode: 0, text: undefined });
  assert.deepEqual(commandResult(call("Command exited with code 0.\n\nCommand output:\n\nhello\nworld\n")), { exitCode: 0, text: "hello\nworld" });
  assert.deepEqual(commandResult(call("Command exited with code 1.\r\n\r\nCommand output:\r\n\r\nboom", 1)), { exitCode: 1, text: "boom" });
  assert.deepEqual(commandResult(call("plain")), { exitCode: undefined, text: "plain" });
  assert.deepEqual(commandResult(call("Duration: 10s\nCommand exited with code 0.\n\nCommand output:\n\nok")), { exitCode: 0, text: "ok" });
});

test("isMarkdownPath erkennt Markdown-Dokumente unabhängig von Groß-/Kleinschreibung und Fragment", () => {
  assert.equal(isMarkdownPath("C:\\Users\\me\\walkthrough.md"), true);
  assert.equal(isMarkdownPath("file:///C:/Users/me/README.MD#L10-L20"), true);
  assert.equal(isMarkdownPath("/tmp/notes.markdown?v=1"), true);
  assert.equal(isMarkdownPath("docs/guide.mdx"), true);
  assert.equal(isMarkdownPath("src/views/chatPanel.ts"), false);
  assert.equal(isMarkdownPath("package.json"), false);
  assert.equal(isMarkdownPath("walkthrough.md.bak"), false);
});
