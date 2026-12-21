// Pure helpers for matching and ordering saved default dropdown values against ACP ConfigOptions.
import type { ConfigOption } from "./protocol";

const DEFAULT_APPLY_ORDER = ["model", "mode", "thought_level"] as const;

/** Canonical key for saving/looking up a default value of a config dropdown. */
export function defaultConfigKey(option: Pick<ConfigOption, "id" | "category">): string {
  const cat = option.category?.trim();
  if (cat === "model" || cat === "mode" || cat === "thought_level") return cat;
  return option.id;
}

/**
 * Returns canonical keys ordered so `model` is applied before `mode` and `thought_level`
 * (switching model can reset dependent options like thinking effort in agy).
 */
export function orderConfigKeysForDefaults(options: Pick<ConfigOption, "id" | "category">[]): string[] {
  const keys = [...new Set(options.map((o) => defaultConfigKey(o)))];
  return keys.sort((a, b) => {
    const ia = DEFAULT_APPLY_ORDER.indexOf(a as (typeof DEFAULT_APPLY_ORDER)[number]);
    const ib = DEFAULT_APPLY_ORDER.indexOf(b as (typeof DEFAULT_APPLY_ORDER)[number]);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return 0;
  });
}

/** Returns the saved default string for a given ConfigOption, checking canonical category and id. */
export function lookupDefaultConfig(
  option: Pick<ConfigOption, "id" | "category">,
  defaults?: Record<string, string>,
): string | undefined {
  if (!defaults) return undefined;
  const direct = defaults[option.id];
  if (direct) return direct;
  if (option.category && defaults[option.category]) return defaults[option.category];
  return undefined;
}

/** Resolves a saved default value (or display name, case-insensitive) to a valid option value. */
export function matchConfigOptionValue(option: ConfigOption, wish?: string): string | undefined {
  if (!wish) return undefined;
  const lower = wish.toLowerCase();
  return option.options.find(
    (o) => o.value === wish || o.value.toLowerCase() === lower || o.name.toLowerCase() === lower,
  )?.value;
}
