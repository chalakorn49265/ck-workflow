// Resolve the bundled Grok billing helper. Names are relative to the installed
// model-usage mod. Absolute paths and parent segments are rejected.

export const DEFAULT_GROK_HELPER = "grok-fetch.mjs";

export function safeHelperName(name) {
  if (typeof name !== "string") return DEFAULT_GROK_HELPER;
  const trimmed = name.trim();
  if (!trimmed || trimmed !== name.trim()) return DEFAULT_GROK_HELPER;
  if (trimmed.includes("..") || trimmed.startsWith("/") || trimmed.startsWith("\\")) return DEFAULT_GROK_HELPER;
  if (trimmed.includes(":") || trimmed.includes("\\")) return DEFAULT_GROK_HELPER;
  if (trimmed.split("/").some((part) => part === "" || part === "." || part === "..")) return DEFAULT_GROK_HELPER;
  return trimmed;
}

export function grokFetchPath(appHome, helperName = DEFAULT_GROK_HELPER) {
  const root = String(appHome || "").replace(/\/+$/, "");
  return `${root}/mods/model-usage/${safeHelperName(helperName)}`;
}
