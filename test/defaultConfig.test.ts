import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfigKey, lookupDefaultConfig, matchConfigOptionValue, orderConfigKeysForDefaults } from "../src/shared/defaultConfig";
import { initialState, reducer } from "../webview/chat/state";
import type { ConfigOption } from "../src/shared/protocol";

test("defaultConfigKey canonicalizes model, mode, and thought_level categories", () => {
  assert.equal(defaultConfigKey({ id: "primary_model", category: "model" }), "model");
  assert.equal(defaultConfigKey({ id: "permission_mode", category: "mode" }), "mode");
  assert.equal(defaultConfigKey({ id: "thinking", category: "thought_level" }), "thought_level");
  assert.equal(defaultConfigKey({ id: "custom_opt", category: "other" }), "custom_opt");
  assert.equal(defaultConfigKey({ id: "custom_opt" }), "custom_opt");
});

test("lookupDefaultConfig and matchConfigOptionValue resolve by id, category, value, or display name", () => {
  const thought: ConfigOption = {
    id: "thinking",
    category: "thought_level",
    name: "Effort",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  };
  assert.equal(lookupDefaultConfig(thought, { thought_level: "High" }), "High");
  assert.equal(lookupDefaultConfig(thought, { thinking: "low", thought_level: "high" }), "low");
  assert.equal(lookupDefaultConfig(thought, {}), undefined);
  assert.equal(matchConfigOptionValue(thought, "High"), "high");
  assert.equal(matchConfigOptionValue(thought, "LOW"), "low");
  assert.equal(matchConfigOptionValue(thought, "unknown"), undefined);
});

test("chat reducer stores defaultConfigs updates", () => {
  const next = reducer(initialState, {
    type: "host",
    msg: { type: "defaultConfigs", defaults: { model: "gemini-helium", mode: "auto", thought_level: "high" } },
  });
  assert.deepEqual(next.defaultConfigs, { model: "gemini-helium", mode: "auto", thought_level: "high" });
});

test("orderConfigKeysForDefaults always applies model before mode and thought_level", () => {
  assert.deepEqual(
    orderConfigKeysForDefaults([
      { id: "extra" },
      { id: "thinking", category: "thought_level" },
      { id: "permission_mode", category: "mode" },
      { id: "primary_model", category: "model" },
    ]),
    ["model", "mode", "thought_level", "extra"],
  );
});

test("chat reducer optimisticDefaultConfig updates and clears keys immediately", () => {
  const set = reducer(initialState, {
    type: "optimisticDefaultConfig",
    configId: "thinking",
    category: "thought_level",
    value: "high",
  });
  assert.equal(set.defaultConfigs.thought_level, "high");
  const cleared = reducer(set, {
    type: "optimisticDefaultConfig",
    configId: "thinking",
    category: "thought_level",
    value: "",
  });
  assert.equal(cleared.defaultConfigs.thought_level, undefined);
});
