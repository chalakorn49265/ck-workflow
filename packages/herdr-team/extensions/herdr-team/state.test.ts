import { strict as assert } from "node:assert";
import { test } from "node:test";
import { formatStatus } from "./team.ts";
import { reconcileTerminals, terminalLabels, terminalName, type TeamMember, type TeamState } from "./state.ts";
import type { HcTerminal } from "./herdr.ts";

function teamWith(members: TeamMember[]): TeamState {
  return { tab: "tab1", space: "space1", cwd: "/example", createdAt: "2026-01-01T00:00:00Z",
    members, plannerModel: "openai-codex/gpt-6-astra", even: true };
}
const reviewer: TeamMember = { role: "worker-deepseek", terminal: "t5c", pane: "pdead", model: "deepseek/deepseek-flash", name: "herdr-worker-deepseek", delivery: "turn" };
const planner: TeamMember = { role: "planner", terminal: "t37", pane: "palive", model: "openai-codex/gpt-6-astra" };
const placement = (address = "t5k", tab = "tab1", pane = "pdead") => new Map([[address, { tab, pane }]]);
const legacy = (overrides: Partial<HcTerminal> = {}): HcTerminal => ({ address: "t5k", state: "live", name: "herdr-worker-deepseek", labels: { role: "worker-deepseek" }, ...overrides });

test("legacy reconnect requires name, role label, recorded pane AND tab", () => {
  const team = teamWith([{ ...planner }, { ...reviewer }]);
  assert.deepEqual(reconcileTerminals(team, [legacy()], placement(), "2026-01-02T00:00:00Z"), [
    { role: "worker-deepseek", previous: "t5c", terminal: "t5k" },
  ]);
  assert.equal(team.members[1].pane, "pdead");
  assert.equal(team.members[1].reconnectedFrom, "t5c");
  assert.equal(team.members[1].delivery, "turn");
  assert.equal(team.members[1].reconnectedAt, "2026-01-02T00:00:00Z");
});

test("unrelated legacy peer with the same global name is never adopted", () => {
  for (const [terminals, placements] of [
    [[legacy()], placement("t5k", "tab2")],
    [[legacy()], placement("t5k", "tab1", "unrelated-pane")],
    [[legacy({ labels: {} })], placement()],
    [[legacy({ state: "exited" })], placement()],
  ] as const) {
    const team = teamWith([{ ...planner }, { ...reviewer }]);
    assert.deepEqual(reconcileTerminals(team, [...terminals], placements), []);
    assert.equal(team.members[1].terminal, "t5c");
  }
});

test("scoped names are stable, valid hc names and different across tabs/owners", () => {
  const a = teamWith([{ ...planner }]);
  const b = { ...a, tab: "tab2" };
  const c = teamWith([{ ...planner, terminal: "t99" }]);
  for (const role of ["reviewer", "worker-deepseek", "worker-grok"] as const) {
    assert.match(terminalName(a, role), /^[a-z0-9_-]{1,32}$/);
    assert.equal(terminalName(a, role), terminalName(a, role));
    assert.notEqual(terminalName(a, role), terminalName(b, role));
    assert.notEqual(terminalName(a, role), terminalName(c, role));
    assert.notDeepEqual(terminalLabels(a, role), terminalLabels(b, role));
  }
});

test("scoped reconnect requires matching labels, tab, and a unique candidate", () => {
  const team = teamWith([{ ...planner }, { ...reviewer }]);
  const candidate = legacy({ name: terminalName(team, "worker-deepseek"), labels: terminalLabels(team, "worker-deepseek") });
  assert.deepEqual(reconcileTerminals(team, [{ ...candidate, labels: { ...candidate.labels, herdr_owner: "foreign" } }], placement()), []);
  assert.deepEqual(reconcileTerminals(team, [candidate], placement("t5k", "other")), []);
  const duplicate = { ...candidate, address: "t5m" };
  assert.deepEqual(reconcileTerminals(team, [candidate, duplicate], new Map([...placement(), ...placement("t5m")])), []);
  assert.equal(reconcileTerminals(team, [candidate], placement("t5k", "tab1", "new-pane")).length, 1);
});

test("live recorded members are not replaced by a matching name; planner is never guessed", () => {
  const team = teamWith([{ ...planner }, { ...reviewer }]);
  assert.deepEqual(reconcileTerminals(team, [legacy({ address: "t5c" }), legacy()], placement("t5c")), []);
  assert.equal(team.members[1].terminal, "t5c");
  assert.deepEqual(reconcileTerminals(team, [legacy({ name: "planner" })], placement()), []);
  assert.equal(team.members[0].terminal, "t37");
});

test("missing legacy identity without its recorded pane cannot be guessed", () => {
  const team = teamWith([{ ...reviewer, pane: undefined, name: undefined }]);
  assert.deepEqual(reconcileTerminals(team, [legacy()], placement()), []);
});

test("status preserves activity and reconnect information", () => {
  const team = teamWith([{ ...reviewer, terminal: "t5k" }]);
  const text = formatStatus(team, [{ role: "worker-deepseek", terminal: "t5k", model: reviewer.model,
    state: "live", status: "working", turn: 4, phase: "working 2m 8s",
    doing: "T3 · review the sidebar diff (assigned 6m ago)", reconnectedFrom: "t5c" }]);
  assert.match(text, /working 2m 8s · turn 4 · T3 · review the sidebar diff/);
  assert.match(text, /\(t5k\) \(reconnected from t5c\)/);
});
