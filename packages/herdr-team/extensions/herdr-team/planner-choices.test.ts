import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DEFAULT_PLANNER_CHOICES, matchPlannerChoice } from "./config.ts";

test("gpt-6.2-sol is an extra Lead choice and does not replace the earlier ones", () => {
  const ids = DEFAULT_PLANNER_CHOICES.map((choice) => `${choice.provider}/${choice.modelId}`);
  assert.deepEqual(ids, [
    "openai-codex/gpt-6-astra",
    "openai-codex/gpt-6.1-sol",
    "openai-codex/gpt-6.2-sol",
    "deepseek/deepseek-v4-pro",
  ]);
  assert.notEqual(
    DEFAULT_PLANNER_CHOICES.find((choice) => choice.modelId === "gpt-6.2-sol")?.label,
    DEFAULT_PLANNER_CHOICES.find((choice) => choice.modelId === "gpt-6.1-sol")?.label,
  );
});

function chosen(preferred: string): string {
  const match = matchPlannerChoice(DEFAULT_PLANNER_CHOICES, preferred);
  assert.equal(match.kind, "one");
  if (match.kind !== "one") return "";
  return match.choice.modelId;
}

test("sol stays gpt-6.1-sol; an explicit 6.2 id does not follow that alias", () => {
  assert.equal(chosen("sol"), "gpt-6.1-sol");
  assert.equal(chosen("gpt-6.2-sol"), "gpt-6.2-sol");
  assert.equal(chosen("openai-codex/gpt-6.2-sol"), "gpt-6.2-sol");
  assert.equal(chosen("6.2"), "gpt-6.2-sol");
  assert.equal(chosen("6.2-sol"), "gpt-6.2-sol");
  assert.equal(chosen("astra"), "gpt-6-astra");
  assert.equal(chosen("deepseek"), "deepseek-v4-pro");
});

test("a token that hits more than one Lead id is ambiguous", () => {
  const match = matchPlannerChoice(DEFAULT_PLANNER_CHOICES, "gpt-6");
  assert.equal(match.kind, "ambiguous");
  if (match.kind === "ambiguous") assert.ok(match.ids.includes("gpt-6.2-sol") && match.ids.includes("gpt-6.1-sol"));
  assert.equal(matchPlannerChoice(DEFAULT_PLANNER_CHOICES, "").kind, "none");
  assert.equal(matchPlannerChoice(DEFAULT_PLANNER_CHOICES, "missing-model").kind, "none");
});
