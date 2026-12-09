import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HcTerminal } from "./herdr.ts";
import type { TeamState } from "./state.ts";

// All lifecycle writes and sessions are isolated. No real hc/herdr-app is ever executed.
const root = mkdtempSync(join(tmpdir(), "herdr-lifecycle-"));
process.env.PI_HERDR_TEAM_STATE_DIR = root;
process.env.PI_HERDR_TEAM_MAILBOX_DIR = join(root, "task-mailboxes");
process.env.PI_HERDR_TEAM_CONFIG_PATH = join(root, "config.json");
writeFileSync(process.env.PI_HERDR_TEAM_CONFIG_PATH, "{}");
const { default: extension } = await import("./index.ts");
const { saveTeam, loadTeams, dropTeam, terminalName, terminalLabels } = await import("./state.ts");
const { teamForSession, killMembers } = await import("./team.ts");
const { hcKill } = await import("./herdr.ts");
const { mailboxFor, waitForTaskResults } = await import("./task-coordinator.ts");

const shutdowns: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const stop of shutdowns.splice(0)) await stop(); });
after(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  for (const tab of Object.keys(loadTeams())) dropTeam(tab);
  rmSync(join(root, "task-mailboxes"), { recursive: true, force: true });
  rmSync(join(root, "review-preferences.json"), { force: true });
  process.env.HC_TERMINAL_ID = "t1";
});

function fixture(): TeamState {
  return {
    tab: "tab1", space: "space1", cwd: root, createdAt: "2026-01-01T00:00:00Z", even: false,
    plannerModel: "openai-codex/gpt-6-astra",
    members: [
      { role: "planner", terminal: "t1", pane: "p1", model: "openai-codex/gpt-6-astra", thinking: "high", sessionId: "current-pi-session", protocolVersion: 1 },
      { role: "reviewer", terminal: "t2", pane: "p2", model: "custom/reviewer", thinking: "high", sessionId: "review-session", protocolVersion: 1, delivery: "turn" },
      { role: "worker-deepseek", terminal: "t3", pane: "p3", model: "custom/deepseek", thinking: "low", sessionId: "deepseek-session", protocolVersion: 1, delivery: "turn" },
      { role: "worker-grok", terminal: "t4", pane: "p4", model: "custom/grok", thinking: "xhigh", sessionId: "grok-session", protocolVersion: 1, delivery: "turn" },
    ],
  };
}

function harness(team?: TeamState) {
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const events = new Map<string, any>();
  const calls: string[][] = [];
  const notices: string[] = [];
  const entries: any[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const terminals = new Map<string, HcTerminal>();
  const panes = new Map<string, { tab: string; pane: string }>();
  terminals.set("t1", { address: "t1", state: "live" });
  panes.set("t1", { tab: "tab1", pane: "p1" });
  for (const member of team?.members ?? []) {
    terminals.set(member.terminal, { address: member.terminal, state: "live", name: member.role === "planner" ? undefined : terminalName(team!, member.role),
      labels: member.role === "planner" ? {} : terminalLabels(team!, member.role) });
    panes.set(member.terminal, { tab: "tab1", pane: member.pane! });
  }
  let launches = 0;
  let serial = 20;
  const faults = { launchAt: 0, launchWithAddress: false, send: false, kill: false, killStaysLive: false, keepFor: "", discovery: false, sendFor: "", cancelOnSend: undefined as AbortController | undefined, missing: [] as string[] };
  const pi = {
    registerEntryRenderer() {},
    registerCommand(name: string, value: any) { commands.set(name, value); },
    registerShortcut() {},
    registerTool(value: any) { tools.set(value.name, value); },
    on(name: string, callback: any) {
      const previous = events.get(name);
      events.set(name, async (event: any, ctx: any) => {
        const prior = previous ? await previous(event, ctx) : undefined;
        if (prior?.action === "handled") return prior;
        const nextEvent = prior?.action === "transform" ? { ...event, text: prior.text } : event;
        const result = await callback(nextEvent, ctx);
        return result?.action === "continue" ? prior ?? result : result ?? prior;
      });
    },
    appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
    sendMessage(message: any) { entries.push({ type: "custom_message", ...message }); },
    sendUserMessage() {}, setThinkingLevel() {}, setSessionName() {},
    getSessionName() { return "test"; },
    async setModel(model: any) { calls.push(["setModel", model.provider, model.id]); return true; },
    async exec(_bin: string, args: string[], options?: { signal?: AbortSignal }) {
      calls.push([...args]); signals.push(options?.signal);
      const ok = (value: unknown) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
      const fail = (message: string, value?: unknown) => ({ code: 1, stdout: value ? JSON.stringify(value) : "", stderr: message });
      if (args[0] === "ls" && faults.discovery) return fail("injected discovery failure");
      if (args[0] === "ls" && args[1] === "--json") return ok({ terminals: [...terminals.values()].filter((terminal) => terminal.state === "live") });
      if (args[0] === "ls") {
        const tabs = [...new Set([...panes.values()].map((pane) => pane.tab))].map((tab) => ({ id: tab, terminals:
          [...panes].filter(([, pane]) => pane.tab === tab).map(([terminal, pane]) => ({ terminal, pane: pane.pane })) }));
        return ok({ spaces: [{ id: "space1", tabs }] });
      }
      if (args[0] === "get") return terminals.has(args[1]) ? ok({ ...terminals.get(args[1]), turn: 1 }) : fail("missing");
      if (args[0] === "run") {
        launches++;
        if (launches === faults.launchAt && !faults.launchWithAddress) return fail("injected launch failure");
        const address = `t${serial++}`;
        const labels: Record<string, string> = {};
        for (let i = 0; i < args.length; i++) if (args[i] === "--label") {
          const [key, ...value] = args[++i].split("="); labels[key] = value.join("=");
        }
        terminals.set(address, { address, state: "live", name: args[args.indexOf("--name") + 1], labels });
        return launches === faults.launchAt ? fail("launch failed after creation", { address }) : ok({ address });
      }
      if (args[0] === "send") {
        if (faults.cancelOnSend) { faults.cancelOnSend.abort(); return fail("dispatch aborted"); }
        return faults.send || faults.sendFor === args[1] ? fail("injected brief failure") : ok({ started: true });
      }
      if (args[0] === "wait") return ok({ reason: "idle", status: "done" });
      if (args[0] === "kill") {
        if (faults.kill) return fail("injected kill failure");
        if (!faults.killStaysLive) { terminals.get(args[1])!.state = "exited"; panes.delete(args[1]); }
        return ok({});
      }
      if (args[0] === "do") {
        const payload = JSON.parse(args[2]);
        if (args[1] === "terminal.keep") {
          if (payload.terminal === faults.keepFor) return fail("injected placement failure");
          panes.set(payload.terminal, { tab: "tab1", pane: `p-${payload.terminal}` });
          return ok({ pane: `p-${payload.terminal}` });
        }
        if (args[1] === "terminal.park") {
          panes.delete(payload.terminal);
          return ok({});
        }
        return ok({});
      }
      throw new Error(`unexpected mocked command ${args.join(" ")}`);
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root, hasUI: true, thinkingLevel: "high",
    modelRegistry: { find(provider: string, id: string) { return id === "invalid" || faults.missing.includes(id) ? undefined : { provider, id }; }, hasConfiguredAuth() { return true; } },
    sessionManager: { getEntries() { return entries; }, getSessionFile() { return undefined; }, getSessionId() { return "current-pi-session"; } },
    ui: { notify(text: string) { notices.push(text); }, setStatus() {}, setWidget() {}, async confirm() { return true; }, async select(_title: string, choices: string[]) { return choices[0]; } },
  };
  extension(pi);
  shutdowns.push(() => events.get("session_shutdown")({}, ctx));
  if (team) saveTeam(team);
  const run = (name: string, args = "") => commands.get(name).handler(args, ctx);
  return { pi, ctx, calls, notices, terminals, panes, faults, run, tools, events, entries, signals };
}

test("session_start records exact Pi session IDs for planner and worker membership", async () => {
  const h = harness(fixture());
  await h.events.get("session_start")({}, h.ctx);
  assert.equal(loadTeams().tab1.members.find((member) => member.role === "planner")?.sessionId, "current-pi-session");
  process.env.HC_TERMINAL_ID = "t3";
  await h.events.get("session_start")({}, h.ctx);
  assert.equal(loadTeams().tab1.members.find((member) => member.role === "worker-deepseek")?.sessionId, "current-pi-session");
});

test("an unrelated pane cannot inherit a singleton team, delegate, reset, close or switch models", async () => {
  const h = harness(fixture());
  h.terminals.set("t9", { address: "t9", state: "live" });
  h.panes.set("t9", { tab: "tab1", pane: "p9" });
  process.env.HC_TERMINAL_ID = "t9";
  assert.equal(await teamForSession(h.pi), undefined);
  for (const [name, args] of [["herdr-team", "--reset --planner astra"], ["herdr-close", ""], ["lead-model", "sol"], ["herdr-model", "worker-deepseek custom/new high"]]) await h.run(name, args);
  await assert.rejects(h.tools.get("herdr_delegate").execute("call", { to: "workers", taskId: "T1", scope: "work" }), /verified team/);
  assert.equal(h.calls.filter((call) => ["kill", "run", "send", "setModel"].includes(call[0])).length, 0);
  assert.equal(loadTeams().tab1.members.length, 4);
});

test("a worker can inspect membership but cannot manage or delegate", async () => {
  const h = harness(fixture());
  process.env.HC_TERMINAL_ID = "t3";
  assert.ok(await teamForSession(h.pi));
  for (const [name, args] of [["herdr-team", "--reset --lead sol"], ["herdr-close", ""], ["planner-model", "sol"], ["herdr-model", "worker-deepseek custom/new high"]]) await h.run(name, args);
  await assert.rejects(h.tools.get("herdr_delegate").execute("call", { to: "reviewer", taskId: "T1", scope: "work" }), /verified Lead/);
  assert.equal(h.calls.filter((call) => ["kill", "run", "send", "setModel"].includes(call[0])).length, 0);
});

test("planner delegation rejects raw addresses, planner/all and foreign-tab members; manual admin read/send remains", async () => {
  const h = harness(fixture());
  const delegate = (to: string) => h.tools.get("herdr_delegate").execute("call", { to, taskId: "T1", scope: "work" });
  for (const target of ["t2", "t99", "planner", "all", "reviewer"]) await assert.rejects(delegate(target), /named worker/);
  h.panes.set("t3", { tab: "tab2", pane: "p3" });
  await assert.rejects(delegate("worker-deepseek"), /outside/);
  assert.equal(h.calls.filter((call) => call[0] === "send").length, 0);
  await h.run("herdr-send", "t99 manual admin message");
  assert.ok(h.calls.some((call) => call[0] === "send" && call[1] === "t99"));
});

test("partial launch failure retains every launched address and repair does not kill survivors", async () => {
  const h = harness();
  h.faults.launchAt = 2;
  h.faults.launchWithAddress = true;
  await h.run("herdr-team", `--planner astra --cwd ${root} --no-even`);
  const partial = loadTeams().tab1;
  assert.equal(partial.members.length, 3);
  assert.ok(partial.lifecycleError);
  assert.ok(partial.members.some((member) => member.terminal === "t20"));
  assert.ok(partial.members.some((member) => member.terminal === "t21"));
  h.faults.launchAt = 0;
  await h.run("herdr-team", "--no-even");
  const repaired = loadTeams().tab1;
  assert.equal(repaired.members.length, 3);
  assert.equal(repaired.lifecycleError, undefined);
  assert.ok(repaired.members.some((member) => member.terminal === "t20"));
  assert.ok(repaired.members.some((member) => member.terminal === "t21"));
  assert.equal(repaired.members.some((member) => member.role === "reviewer"), false);
  assert.equal(h.calls.filter((call) => call[0] === "kill").length, 0);
  assert.equal(h.calls.filter((call) => call[0] === "run").length, 2);
  assert.ok(repaired.members.filter((member) => member.role !== "planner").every((member) => member.pane && member.sessionId));
});

test("legacy missing brief can recover without replacing live peers; new briefs are system context", async () => {
  const team = fixture(); team.members[2].delivery = undefined;
  const h = harness(team); h.faults.send = true;
  await h.run("herdr-team", "--no-even");
  assert.equal(loadTeams().tab1.members.find((member) => member.role === "worker-deepseek")?.terminal, "t3");
  assert.ok(loadTeams().tab1.lifecycleError?.includes("brief failure"));
  assert.equal(h.calls.filter((call) => call[0] === "kill" && call[1] === "t2").length, 0);
  h.faults.send = false;
  await h.run("herdr-team", "--no-even");
  assert.equal(h.calls.filter((call) => call[0] === "run").length, 0);
  assert.equal(loadTeams().tab1.retired?.[0]?.terminal, "t2");
  assert.equal(h.terminals.get("t2")?.state, "live");
});

test("partial placement failure retains successful placements and repairs without replacing peers", async () => {
  const h = harness(); h.faults.keepFor = "t21";
  await h.run("herdr-team", "--planner astra --no-even");
  const partial = loadTeams().tab1;
  assert.equal(partial.members.length, 3);
  assert.equal(partial.members.find((member) => member.terminal === "t20")?.pane, "p-t20");
  assert.ok(partial.lifecycleError?.includes("placement failure"));
  h.faults.keepFor = "";
  await h.run("herdr-team", "--no-even");
  assert.equal(h.calls.filter((call) => call[0] === "run").length, 2);
  assert.equal(h.calls.filter((call) => call[0] === "kill").length, 0);
  assert.ok(loadTeams().tab1.members.every((member) => member.pane));
});

test("membership fails closed on missing HC identity, discovery failure and a moved current pane", async () => {
  const h = harness(fixture());
  delete process.env.HC_TERMINAL_ID;
  assert.equal(await teamForSession(h.pi), undefined);
  process.env.HC_TERMINAL_ID = "t1";
  h.faults.discovery = true;
  assert.equal(await teamForSession(h.pi), undefined);
  h.faults.discovery = false;
  h.panes.set("t1", { tab: "tab2", pane: "p1" });
  assert.equal(await teamForSession(h.pi), undefined);
  await h.run("herdr-team", "--planner astra --reset --no-even");
  assert.equal(h.calls.filter((call) => ["kill", "run", "setModel"].includes(call[0])).length, 0);
});

test("invalid replacement thinking is rejected before killing or launching", async () => {
  const h = harness(fixture());
  await h.run("herdr-model", "reviewer custom/new invalid-thinking");
  assert.equal(h.calls.filter((call) => ["kill", "run"].includes(call[0])).length, 0);
  assert.equal(loadTeams().tab1.members.length, 4);
});

test("reset validates options/model before killing anything", async () => {
  const h = harness(fixture());
  for (const args of ["--reset --planner invalid", "--reset --cwd", "--reset --bogus", "--reset --cwd /nonexistent-herdr-test"]) await h.run("herdr-team", args);
  assert.equal(h.calls.filter((call) => ["kill", "run", "setModel"].includes(call[0])).length, 0);
  assert.equal(loadTeams().tab1.members.length, 4);
});

test("missing-role repair preserves custom model, thinking, session and unaffected peers", async () => {
  const team = fixture(); const h = harness(team);
  h.terminals.get("t3")!.state = "exited"; h.panes.delete("t3");
  await h.run("herdr-team", "--no-even");
  const run = h.calls.find((call) => call[0] === "run")!;
  assert.ok(run.includes("custom/deepseek")); assert.ok(run.includes("low")); assert.ok(run.includes("deepseek-session"));
  assert.equal(h.calls.filter((call) => call[0] === "run").length, 1);
  assert.equal(h.calls.filter((call) => call[0] === "kill").length, 0);
  assert.equal(loadTeams().tab1.members.find((member) => member.role === "worker-grok")?.terminal, "t4");
  assert.equal(loadTeams().tab1.retired?.[0]?.terminal, "t2");
  assert.equal(h.calls.filter((call) => call[0] === "kill" && call[1] === "t2").length, 0);
  const keep = h.calls.find((call) => call[1] === "terminal.keep")!;
  assert.equal(JSON.parse(keep[2]).place, "down");
  const anchor = h.calls[h.calls.indexOf(keep) - 1];
  assert.equal(anchor[1], "agent.focus");
  assert.equal(JSON.parse(anchor[2]).terminal, "t1");
});

test("model switch replaces only the chosen teammate and retains its session/thinking", async () => {
  const h = harness(fixture());
  await h.run("herdr-model", "worker-grok custom/new");
  assert.deepEqual(h.calls.filter((call) => call[0] === "kill").map((call) => call[1]), ["t4"]);
  const run = h.calls.find((call) => call[0] === "run")!;
  assert.ok(run.includes("custom/new")); assert.ok(run.includes("xhigh")); assert.ok(run.includes("grok-session"));
  assert.equal(h.calls.filter((call) => call[0] === "run").length, 1);
  const members = loadTeams().tab1.members;
  assert.ok(members.some((member) => member.terminal === "t2"));
  assert.ok(members.some((member) => member.terminal === "t3"));
});

test("failed replacement launch retains its session/config and later repair leaves other peers alone", async () => {
  const h = harness(fixture()); h.faults.launchAt = 1;
  await h.run("herdr-model", "worker-grok custom/new low");
  const partial = loadTeams().tab1;
  assert.equal(partial.members.find((member) => member.role === "worker-grok")?.sessionId, "grok-session");
  assert.equal(partial.roleModels?.["worker-grok"]?.modelId, "new");
  h.faults.launchAt = 0;
  await h.run("herdr-team", "--no-even");
  const replacement = loadTeams().tab1.members.find((member) => member.role === "worker-grok")!;
  assert.equal(replacement.model, "custom/new"); assert.equal(replacement.thinking, "low");
  assert.equal(replacement.sessionId, "grok-session");
  assert.equal(h.calls.filter((call) => call[0] === "kill" && call[1] === "t2").length, 0);
  assert.equal(loadTeams().tab1.retired?.[0]?.terminal, "t2");
});

test("failed kill is reported, retained in state, and prevents replacement launch", async () => {
  const h = harness(fixture()); h.faults.kill = true;
  await assert.rejects(hcKill(h.pi, "t2"), /exited 1/);
  await h.run("herdr-model", "reviewer custom/new");
  assert.ok(loadTeams().tab1.members.some((member) => member.terminal === "t2"));
  assert.equal(h.calls.filter((call) => call[0] === "run").length, 0);
  assert.equal(h.calls.filter((call) => call[0] === "kill").length, 1);
  await h.run("herdr-close");
  assert.equal(loadTeams().tab1?.members.length, 3);
  assert.equal(h.terminals.get("t2")?.state, "live");
  assert.ok(h.notices.some((text) => text.includes("injected kill failure")));
});

test("successful kill exit without verified disappearance does not forget the member", async () => {
  const team = fixture(); const h = harness(team); h.faults.killStaysLive = true;
  await assert.rejects(killMembers(h.pi, team, [team.members[1]]), /still live/);
  assert.ok(loadTeams().tab1.members.some((member) => member.terminal === "t2"));
});

const delegate = (h: ReturnType<typeof harness>, to: string, taskId: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
  h.tools.get("herdr_delegate").execute("call", { to, taskId, scope: "Implement the scoped change", ...extra }, signal, undefined, h.ctx);
const prompt = (h: ReturnType<typeof harness>, text: string) => h.events.get("input")({ text, source: "interactive" }, h.ctx);

test("slides policy survives refinements and Excel input subtasks; new spreadsheet output changes root policy", async () => {
  const h = harness(fixture());
  await prompt(h, "Build a PowerPoint deck using the Excel inputs.");
  for (const refinement of ["make slide 2 shorter", "use a blue theme"]) {
    await prompt(h, refinement);
    await assert.rejects(delegate(h, "reviewer", `review-${refinement.length}`, { reviewMode: "standard" }), /forbidden/);
  }
  await delegate(h, "worker-deepseek", "deck-input", { scope: "Build an Excel model as input for the deck", reviewMode: "spreadsheet-strict" });
  const input = mailboxFor(loadTeams().tab1, "worker-deepseek").snapshot().active!;
  const data = input.data as any;
  assert.equal(data.reviewPolicy.mode, "slides-once"); assert.equal(data.reviewPolicy.reviewerPassLimit, 0);
  assert.equal(data.reviewPolicy.validateFormulas, true);
  assert.equal(data.routing.ownerSessionId, "current-pi-session"); assert.equal(data.routing.memberSessionId, "deepseek-session");
  assert.ok(h.calls.find((call) => call[0] === "send")![2].startsWith("HERDR-TASK-ASSIGNMENT-V1 "));
  await assert.rejects(delegate(h, "reviewer", "sheet-review"), /forbidden/);
  await prompt(h, "Build an Excel model for the revenue forecast.");
  await delegate(h, "worker-grok", "sheet-build");
  const review = mailboxFor(loadTeams().tab1, "worker-grok").snapshot().active!;
  assert.equal((review.data as any).reviewPolicy.mode, "spreadsheet-strict");
  assert.equal((review.data as any).reviewPolicy.reviewerPassLimit, 0);
  assert.notEqual((review.data as any).workId, data.workId);
});

test("standard coding work does not dispatch or recommend a reviewer", async () => {
  const h = harness(fixture());
  await prompt(h, "Fix the parser implementation.");
  await assert.rejects(delegate(h, "reviewer", "code-review-1", { workId: "parser-work" }), /forbidden/);
  await delegate(h, "worker-deepseek", "code-impl", { workId: "parser-work" });
  const active = mailboxFor(loadTeams().tab1, "worker-deepseek").snapshot().active!;
  assert.equal((active.data as any).reviewPolicy.reviewerPassLimit, 0);
  assert.equal((active.data as any).reviewPolicy.reviewer, "none");
  assert.equal(mailboxFor(loadTeams().tab1, "reviewer").snapshot().assignments.length, 0);
});

test("an explicit review request is recorded honestly and still cannot launch a reviewer", async () => {
  const h = harness(fixture()); await prompt(h, "Build a PowerPoint deck.");
  await h.run("herdr-review", "--project standard User explicitly requests a targeted review");
  await assert.rejects(delegate(h, "reviewer", "override-review", { workId: "override-work" }), /forbidden/);
  assert.equal(mailboxFor(loadTeams().tab1, "reviewer").snapshot().assignments.length, 0);
  assert.match(h.notices.at(-1) ?? "", /no reviewer/);
  await prompt(h, "Build a new PowerPoint deck for the board.");
  await assert.rejects(delegate(h, "reviewer", "no-implicit-review"), /forbidden/);
});

test("unreloaded legacy worker fails clearly BEFORE reservation and session mismatch cannot dispatch", async () => {
  const team = fixture(); delete team.members[2].protocolVersion;
  const h = harness(team);
  await assert.rejects(delegate(h, "worker-deepseek", "legacy-target"), /Reload the Lead AND/);
  assert.equal(mailboxFor(team, "worker-deepseek").snapshot().assignments.length, 0);
  assert.equal(h.calls.filter((call) => call[0] === "send").length, 0);
  const changed = loadTeams().tab1; changed.members[0].sessionId = "different-owner-session"; saveTeam(changed);
  await assert.rejects(delegate(h, "worker-grok", "wrong-session"), /session identity changed/);
});

test("exact reservations reject busy/duplicate tasks, and failed dispatch settles only its attempt without retry", async () => {
  const h = harness(fixture()); h.faults.send = true;
  const failed = await delegate(h, "worker-deepseek", "dispatch-failure");
  assert.equal(failed.isError, true);
  const box = mailboxFor(loadTeams().tab1, "worker-deepseek"); const state = box.snapshot();
  assert.equal(state.active, undefined); assert.equal(state.results[0].outcome, "failed");
  assert.equal(state.results[0].attemptId, state.assignments[0].attemptId);
  assert.match(state.results[0].summary, /No automatic retry/);
  h.faults.send = false;
  await assert.rejects(delegate(h, "worker-grok", "dispatch-failure"), /already exists/);
  await delegate(h, "worker-deepseek", "new-attempt");
  const before = h.calls.filter((call) => call[0] === "send").length;
  await assert.rejects(delegate(h, "workers", "busy-broadcast"), /busy/);
  assert.equal(h.calls.filter((call) => call[0] === "send").length, before);
  assert.equal(mailboxFor(loadTeams().tab1, "worker-grok").snapshot().assignments.length, 0);
  const late = box.complete({ ...state.assignments[0], outcome: "completed", summary: "late old report" });
  assert.equal(late.accepted, false); assert.equal(box.snapshot().active?.assignmentId, "new-attempt");
});

test("broadcast partial delivery is explicit and never clears a successfully dispatched peer", async () => {
  const h = harness(fixture()); h.faults.sendFor = "t4";
  const result = await delegate(h, "workers", "partial-broadcast");
  assert.equal(result.isError, true);
  assert.deepEqual(result.details.receipts.map((receipt: any) => receipt.state), ["dispatched", "failed"]);
  assert.equal(mailboxFor(loadTeams().tab1, "worker-deepseek").snapshot().active?.assignmentId, "partial-broadcast");
  assert.equal(mailboxFor(loadTeams().tab1, "worker-grok").snapshot().results[0].outcome, "failed");
});

test("abort forwards the signal and cancels exact dispatch; explicit cancellation releases only the active attempt", async () => {
  const h = harness(fixture()); const abort = new AbortController(); h.faults.cancelOnSend = abort;
  await delegate(h, "worker-deepseek", "abort-dispatch", {}, abort.signal);
  const box = mailboxFor(loadTeams().tab1, "worker-deepseek");
  assert.equal(box.snapshot().results[0].outcome, "cancelled"); assert.ok(h.signals.includes(abort.signal));
  h.faults.cancelOnSend = undefined;
  await delegate(h, "worker-deepseek", "manual-cancel");
  const active = box.snapshot().active!;
  await h.run("herdr-cancel", "worker-deepseek user stopped this work");
  assert.equal(box.snapshot().active, undefined);
  assert.equal(box.snapshot().results.at(-1)?.attemptId, active.attemptId);
  assert.equal(box.snapshot().results.at(-1)?.outcome, "cancelled");
  assert.equal(box.complete({ ...active, outcome: "completed", summary: "late completion" }).accepted, false);
  await assert.rejects(delegate(h, "worker-deepseek", "manual-cancel"), /already exists/);
});

test("event wait returns actual exact results once and aborting a wait does not cancel work", async () => {
  const h = harness(fixture()); await delegate(h, "workers", "wait-work");
  const team = loadTeams().tab1; const box = mailboxFor(team, "worker-grok"); const active = box.snapshot().active!;
  const waiting = waitForTaskResults(team, ["worker-deepseek", "worker-grok"], 1000);
  box.complete({ ...active, outcome: "completed", summary: "Actual worker result" });
  const outcome = await waiting;
  assert.equal(outcome.results[0].summary, "Actual worker result"); assert.equal(outcome.pending.length, 1);
  const abort = new AbortController(); abort.abort();
  assert.equal((await waitForTaskResults(team, ["worker-deepseek"], 1000, abort.signal)).cancelled, true);
  assert.ok(mailboxFor(team, "worker-deepseek").snapshot().active);
});

test("ordinary direct user input never creates an assignment or automatic result", async () => {
  const h = harness(fixture());
  await prompt(h, "Explain this parser.");
  await h.events.get("agent_settled")({ aborted: false }, h.ctx);
  assert.equal(mailboxFor(loadTeams().tab1, "worker-deepseek").snapshot().assignments.length, 0);
  assert.equal(h.entries.filter((entry) => entry.customType === "herdr-task-result").length, 0);
});

test("worker and reviewer tool loadouts are bounded without removing worker PPT/Excel capabilities", async () => {
  const h = harness(fixture());
  process.env.HC_TERMINAL_ID = "t3";
  const workerTeam = loadTeams().tab1; workerTeam.members[2].sessionId = "current-pi-session"; saveTeam(workerTeam);
  const workerEvent = { systemPromptOptions: { sections: {}, selectedTools: ["herdr_delegate", "bash", "ppt_export", "workbook_inspect"] } };
  await h.events.get("before_agent_start")(workerEvent, h.ctx);
  assert.deepEqual(workerEvent.systemPromptOptions.selectedTools, ["bash", "ppt_export", "workbook_inspect"]);
  process.env.HC_TERMINAL_ID = "t2";
  const reviewerTeam = loadTeams().tab1; reviewerTeam.members[1].sessionId = "current-pi-session"; saveTeam(reviewerTeam);
  const reviewEvent = { systemPromptOptions: { sections: {}, selectedTools: ["herdr_delegate", "bash", "write", "read"] } };
  await h.events.get("before_agent_start")(reviewEvent, h.ctx);
  assert.deepEqual(reviewEvent.systemPromptOptions.selectedTools, ["read"]);
  const blocked = await h.events.get("tool_call")({ toolName: "bash" }, h.ctx); assert.equal(blocked.block, true);
});

test("an active reviewer assignment blocks migration and is not cancelled or parked", async () => {
  const h = harness(fixture());
  mailboxFor(loadTeams().tab1, "reviewer").assign({ assignmentId: "R-active", instructions: "finish the review" });
  await h.run("herdr-team", "--no-even");
  assert.equal(h.calls.some((call) => call[1] === "terminal.park"), false);
  assert.equal(loadTeams().tab1.members.some((member) => member.role === "reviewer" && member.terminal === "t2"), true);
  assert.equal(mailboxFor(loadTeams().tab1, "reviewer").snapshot().active?.assignmentId, "R-active");
  assert.ok(h.notices.some((text) => /active assignment/i.test(text)));
});

test("an already-parked reviewer is retired without another park or a kill", async () => {
  const h = harness(fixture());
  h.panes.delete("t2");
  const owner = loadTeams().tab1.members.find((member) => member.role === "planner")!;
  await h.run("herdr-team", "--no-even");
  const saved = loadTeams().tab1;
  assert.equal(h.calls.filter((call) => call[1] === "terminal.park").length, 0);
  assert.equal(h.calls.filter((call) => call[0] === "kill" && call[1] === "t2").length, 0);
  assert.equal(saved.retired?.[0]?.terminal, "t2");
  assert.equal(saved.members.find((member) => member.role === "planner")?.terminal, owner.terminal);
  assert.equal(saved.members.find((member) => member.role === "planner")?.sessionId, owner.sessionId);
  assert.equal(h.terminals.get("t2")?.state, "live");
});

test("unrelated panes are not parked, killed or resized", async () => {
  const h = harness(fixture());
  h.terminals.set("t9", { address: "t9", state: "live" });
  h.panes.set("t9", { tab: "tab1", pane: "p9" });
  await h.run("herdr-team", "--no-even");
  assert.equal(h.calls.some((call) => call[1] === "terminal.park" || call[1] === "pane.resize" || call[0] === "kill"), false);
  assert.equal(loadTeams().tab1.members.length, 4);
  assert.ok(h.notices.some((text) => text.includes("unrelated panes")));
});

test("lead-model and planner-model alias keep the planner owner identity", async () => {
  const h = harness(fixture());
  await h.run("lead-model", "sol");
  assert.match(h.notices.at(-1) ?? "", /Lead is now/);
  await h.run("planner-model", "astra");
  assert.match(h.notices.at(-1) ?? "", /Lead is now/);
  const owner = loadTeams().tab1.members.find((member) => member.role === "planner")!;
  assert.equal(owner.terminal, "t1");
  assert.equal(owner.sessionId, "current-pi-session");
  assert.equal(loadTeams().tab1.plannerModel.includes("astra"), true);
});

test("default build does not preflight or launch a reviewer", async () => {
  const h = harness();
  h.faults.missing = ["gpt-6.1-sol"];
  await h.run("herdr-team", `--planner astra --cwd ${root} --no-even`);
  assert.equal(h.notices.some((text) => text.includes("gpt-6.1-sol")), false);
  assert.deepEqual(loadTeams().tab1.members.map((member) => member.role).sort(), ["planner", "worker-deepseek", "worker-grok"]);
  assert.equal(h.calls.filter((call) => call[0] === "run").some((call) => call.includes("reviewer")), false);
});
