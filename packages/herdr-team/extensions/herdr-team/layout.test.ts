import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TeamMember } from "./state.ts";

// Isolated state and no real hc/herdr-app: every call below is answered by the mock.
const root = mkdtempSync(join(tmpdir(), "herdr-layout-"));
process.env.PI_HERDR_TEAM_STATE_DIR = root;
process.env.PI_HERDR_TEAM_MAILBOX_DIR = join(root, "task-mailboxes");
process.env.PI_HERDR_TEAM_CONFIG_PATH = join(root, "config.json");
writeFileSync(process.env.PI_HERDR_TEAM_CONFIG_PATH, "{}");
const { balanceGrid, placeNewMembers } = await import("./team.ts");
after(() => rmSync(root, { recursive: true, force: true }));

interface Size {
  cols: number;
  rows: number;
}

function member(role: TeamMember["role"], terminal: string, pane?: string): TeamMember {
  return { role, terminal, pane, model: "test/model", thinking: "medium" };
}

const self = { terminal: "t1", pane: "p1", tab: "tab1", space: "space1", tabPanes: 1 };

interface Harness {
  pi: ExtensionAPI;
  calls: string[][];
  /** Focused terminal at the moment of each terminal.keep call. */
  keeps: Array<{ terminal: string; place: string; anchor: string }>;
  sizes: Map<string, Size>;
}

/** Mock herdr-app/hc with just enough pane bookkeeping to observe placement. */
function harness(sizes: Map<string, Size>, panes: Map<string, string>): Harness {
  const calls: string[][] = [];
  const keeps: Harness["keeps"] = [];
  let focused = "t1";
  const pi = {
    async exec(command: string, args: string[]) {
      calls.push([command, ...args]);
      const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
      // Herdr binaries resolve to absolute paths; match on the program name.
      const program = command.split("/").pop();
      if (program === "hc") {
        if (args[0] === "get") {
          const size = sizes.get(args[1]);
          return size ? ok({ cols: size.cols, rows: size.rows }) : { code: 1, stdout: "", stderr: "missing" };
        }
        throw new Error(`unexpected hc ${args.join(" ")}`);
      }
      if (program !== "herdr-app") throw new Error(`unexpected program ${command}`);
      if (args[0] === "ls") {
        const terminals = [...panes].map(([terminal, pane]) => ({ terminal, pane }));
        return ok({ spaces: [{ id: "space1", tabs: [{ id: "tab1", terminals }] }] });
      }
      if (args[0] !== "do") throw new Error(`unexpected herdr-app ${args.join(" ")}`);
      const name = args[1];
      const payload = JSON.parse(args[2] ?? "{}");
      if (name === "agent.focus") {
        focused = payload.terminal;
        return ok({});
      }
      if (name === "terminal.keep") {
        keeps.push({ terminal: payload.terminal, place: payload.place, anchor: focused });
        panes.set(payload.terminal, `p-${payload.terminal}`);
        sizes.set(payload.terminal, { cols: 30, rows: 20 });
        return ok({ pane: `p-${payload.terminal}` });
      }
      return ok({});
    },
  } as unknown as ExtensionAPI;
  return { pi, calls, keeps, sizes };
}

test("a new team keeps Lead full width and splits the two workers across the bottom", async () => {
  const sizes = new Map<string, Size>([["t1", { cols: 80, rows: 40 }]]);
  const panes = new Map<string, string>([["t1", "p1"]]);
  const h = harness(sizes, panes);
  const members = [member("worker-deepseek", "t3"), member("worker-grok", "t4")];

  await placeNewMembers(h.pi, self, members);

  assert.deepEqual(
    h.keeps.map((keep) => [keep.terminal, keep.place, keep.anchor]),
    [["t3", "down", "t1"], ["t4", "right", "t3"]],
  );
  assert.deepEqual(members.map((item) => item.pane), ["p-t3", "p-t4"]);
  assert.equal(h.keeps.some((keep) => keep.place === "right" && keep.anchor === "t1"), false);
});

test("a lone worker is placed under Lead, not beside it", async () => {
  const sizes = new Map<string, Size>([["t1", { cols: 80, rows: 40 }]]);
  const panes = new Map<string, string>([["t1", "p1"]]);
  const h = harness(sizes, panes);

  await placeNewMembers(h.pi, self, [member("worker-grok", "t4")]);

  assert.deepEqual(h.keeps.map((keep) => [keep.terminal, keep.place, keep.anchor]), [["t4", "down", "t1"]]);
});

/** A T: Lead width stays the sum of the bottom panes; one horizontal border sets both worker heights. */
function gridHarness(initial: { width: [number, number]; height: [number, number] }) {
  let [wd, wg] = initial.width;
  let [top, bottom] = initial.height;
  const wl = wd + wg;
  const colsPerPx = 8;
  const rowsPerPx = 16;
  const sizes = new Map<string, Size>([
    ["t1", { cols: wl, rows: top }],
    ["t3", { cols: wd, rows: bottom }],
    ["t4", { cols: wg, rows: bottom }],
  ]);
  const sync = () => {
    sizes.set("t1", { cols: wl, rows: top });
    sizes.set("t3", { cols: wd, rows: bottom });
    sizes.set("t4", { cols: wg, rows: bottom });
  };
  const panes = new Map<string, string>([["t1", "p1"], ["t3", "p3"], ["t4", "p4"]]);
  const h = harness(sizes, panes);
  const exec = h.pi.exec.bind(h.pi);
  (h.pi as unknown as { exec: ExtensionAPI["exec"] }).exec = async (command, args, options) => {
    if (command.split("/").pop() === "herdr-app" && args[0] === "do" && args[1] === "pane.resize") {
      const payload = JSON.parse(args[2]) as { pane: string; direction: string; px: number };
      if (payload.direction === "right" || payload.direction === "left") {
        const cells = Math.max(1, Math.round(payload.px / colsPerPx));
        const delta = payload.direction === "right" || payload.pane === "p4" ? cells : -cells;
        const next = Math.max(1, wd + (payload.pane === "p3" ? delta : -delta));
        wg = Math.max(1, wg - (next - wd));
        wd = next;
      } else {
        const cells = Math.max(1, Math.round(payload.px / rowsPerPx));
        const grow = payload.direction === "down" ? cells : -cells;
        top = Math.max(1, top + grow);
        bottom = Math.max(1, bottom - grow);
      }
      sync();
    }
    return exec(command, args, options);
  };
  return { ...h, sizes, read: () => ({ wl, wd, wg, top, bottom }) };
}

test("balancing equalizes the T: Lead half height, workers equal bottom quarters", async () => {
  const h = gridHarness({ width: [30, 18], height: [30, 10] });
  const members = [member("worker-deepseek", "t3", "p3"), member("worker-grok", "t4", "p4")];

  assert.equal(await balanceGrid(h.pi, self, members), true);

  const grid = h.read();
  const width = (grid.wd + grid.wg) / 2;
  assert.ok(Math.abs(grid.wd - width) <= 1 && Math.abs(grid.wg - width) <= 1, `width ${grid.wd}/${grid.wg}`);
  assert.ok(Math.abs(grid.top - grid.bottom) <= 1, `height ${grid.top}/${grid.bottom}`);
  assert.equal(grid.wl, grid.wd + grid.wg);
  assert.equal(h.calls.some((call) => call[1] === "pane.resize" && call[2].includes("\"pane\":\"p1\"") && call[2].includes("right")), false);
});

test("balancing declines instead of moving panes it cannot measure or while a reviewer is still placed", async () => {
  const sizes = new Map<string, Size>([["t1", { cols: 30, rows: 20 }]]);
  const panes = new Map<string, string>([["t1", "p1"]]);
  const h = harness(sizes, panes);
  const members = [member("worker-deepseek", "t3", "p3"), member("worker-grok", "t4", "p4")];

  assert.equal(await balanceGrid(h.pi, self, members), false);
  assert.equal(await balanceGrid(h.pi, self, [member("reviewer", "t2", "p2"), ...members]), false);
  assert.equal(h.calls.filter((call) => call[1] === "pane.resize").length, 0);
});
