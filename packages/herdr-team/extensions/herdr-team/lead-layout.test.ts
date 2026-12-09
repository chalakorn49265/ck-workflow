import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TeamMember, TeamState } from "./state.ts";

const root = mkdtempSync(join(tmpdir(), "herdr-lead-layout-"));
process.env.PI_HERDR_TEAM_STATE_DIR = root;
process.env.PI_HERDR_TEAM_MAILBOX_DIR = join(root, "task-mailboxes");
process.env.PI_HERDR_TEAM_CONFIG_PATH = join(root, "config.json");
writeFileSync(process.env.PI_HERDR_TEAM_CONFIG_PATH, "{}");
const { ensureWorkerTLayout, retirePlacedReviewer } = await import("./team.ts");
const { saveTeam, teamScope } = await import("./state.ts");
after(() => rmSync(root, { recursive: true, force: true }));

const self = { terminal: "t1", pane: "p1", tab: "tab1", space: "space1", tabPanes: 4 };

function team(): TeamState {
  const members: TeamMember[] = [
    { role: "planner", terminal: "t1", pane: "p-old-lead", model: "openai-codex/gpt-6-astra", sessionId: "lead-session", protocolVersion: 1 },
    { role: "reviewer", terminal: "t2", pane: "p2", model: "openai-codex/gpt-6.1-sol", sessionId: "review-session", protocolVersion: 1 },
    { role: "worker-deepseek", terminal: "t3", pane: "p-old-deep", model: "deepseek/deepseek-flash", sessionId: "deep-session", protocolVersion: 1 },
    { role: "worker-grok", terminal: "t4", pane: "p-old-grok", model: "xai/grok-4.7", sessionId: "grok-session", protocolVersion: 1 },
  ];
  return {
    tab: "tab1", space: "space1", cwd: root, createdAt: "2026-01-01T00:00:00Z", even: true,
    plannerModel: "openai-codex/gpt-6-astra", members,
  };
}

test("legacy 2x2 migrates by parking the reviewer and rekeeping workers into a T without restarting sessions", async () => {
  const panes = new Map<string, string>([["t1", "p1"], ["t2", "p2"], ["t3", "p3"], ["t4", "p4"]]);
  const sizes = new Map<string, { cols: number; rows: number }>([
    ["t1", { cols: 40, rows: 24 }],
    ["t2", { cols: 40, rows: 24 }],
    ["t3", { cols: 40, rows: 24 }],
    ["t4", { cols: 40, rows: 24 }],
  ]);
  const parks: string[] = [];
  const keeps: Array<{ terminal: string; place: string }> = [];
  const state = team();
  const beforeScope = teamScope(state);
  saveTeam(state);
  const pi = {
    async exec(command: string, args: string[]) {
      const program = command.split("/").pop();
      const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
      if (program === "hc" && args[0] === "get") {
        const size = sizes.get(args[1]);
        return size ? ok({ state: "live", cols: size.cols, rows: size.rows }) : { code: 1, stdout: "", stderr: "missing" };
      }
      if (program === "herdr-app" && args[0] === "ls") {
        return ok({ spaces: [{ id: "space1", tabs: [{ id: "tab1", terminals: [...panes].map(([terminal, pane]) => ({ terminal, pane })) }] }] });
      }
      if (program === "herdr-app" && args[0] === "do") {
        const payload = JSON.parse(args[2]);
        if (args[1] === "terminal.park") {
          parks.push(payload.terminal);
          panes.delete(payload.terminal);
          return ok({});
        }
        if (args[1] === "terminal.keep") {
          keeps.push({ terminal: payload.terminal, place: payload.place });
          panes.set(payload.terminal, `p-${payload.terminal}`);
          sizes.set(payload.terminal, { cols: 40, rows: 20 });
          return ok({ pane: `p-${payload.terminal}` });
        }
        if (args[1] === "agent.focus") return ok({});
      }
      throw new Error(`unexpected ${program} ${args.join(" ")}`);
    },
  } as unknown as ExtensionAPI;

  assert.equal(await retirePlacedReviewer(pi, self, state), "parked");
  assert.equal(await ensureWorkerTLayout(pi, self, state), true);
  assert.deepEqual(parks, ["t2", "t3", "t4"]);
  assert.deepEqual(keeps, [{ terminal: "t3", place: "down" }, { terminal: "t4", place: "right" }]);
  assert.equal(state.members.some((member) => member.role === "reviewer"), false);
  assert.equal(state.retired?.[0]?.terminal, "t2");
  assert.equal(state.retired?.[0]?.sessionId, "review-session");
  assert.equal(state.members.find((member) => member.role === "planner")?.terminal, "t1");
  assert.equal(state.members.find((member) => member.role === "planner")?.sessionId, "lead-session");
  assert.equal(teamScope(state), beforeScope);
  assert.equal(state.members.find((member) => member.role === "worker-deepseek")?.sessionId, "deep-session");
  assert.equal(state.members.find((member) => member.role === "worker-grok")?.sessionId, "grok-session");
});
