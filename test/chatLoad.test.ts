// Gespeicherten Verlauf laden: Zusammenfassungen, getrennte Nachrichten und Bilder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initialState, reducer } from "../webview/chat/state";
import type { HostToChat } from "../src/shared/protocol";

const user = (messageId: string | undefined, content: object) => ({ type: "update", update: { sessionUpdate: "user_message_chunk", messageId, content } }) as HostToChat;
const text = (t: string) => ({ type: "text", text: t });
const init = { type: "init", init: { sessionId: "s", title: "", locale: "en", resumed: true, configOptions: [], provider: "claude" } } as unknown as HostToChat;
const load = (...msgs: HostToChat[]) => reducer(initialState, { type: "hostBatch", msgs: [init, ...msgs, { type: "replayDone" }] });

test("the automatic summary is not shown as the user's message", () => {
  const s = load(user("a", text("real question")), user("b", text("This session is being continued from a previous conversation that ran out of context. The summary below…")), user("c", text("next question")));
  assert.deepEqual(s.items.map((i) => [i.kind, "text" in i ? i.text.slice(0, 13) : ""]), [["user", "real question"], ["compact", "This session "], ["user", "next question"]]);
  assert.equal(s.replaying, false);
});

test("messages sent back to back stay separate, chunks of one message are joined", () => {
  assert.deepEqual(load(user("a", text("one")), user("b", text("two ")), user("b", text("three"))).items.map((i) => "text" in i && i.text), ["one", "two three"]);
  assert.equal(load(user(undefined, text("a")), user(undefined, text("b"))).items.length, 1, "agy sends chunks without an id");
});

test("images come back with their message, unsafe types do not", () => {
  const [it] = load(user("a", text("look")), user("a", { type: "image", mimeType: "image/png", data: "AAAA" }), user("a", { type: "image", mimeType: "text/html", data: "AAAA" })).items;
  assert.ok(it.kind === "user");
  assert.deepEqual(it.images, ["data:image/png;base64,AAAA"]);
  assert.equal(it.text, "look");
});
