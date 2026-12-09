import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  ACTIVE_WORKER_ROLES,
  loadConfig,
  matchPlannerChoice,
  modelRef,
  isThinkingLevel,
  type RoleModel,
  type TeamConfig,
  type WorkerRole,
} from "./config";
import { Box, Text } from "@earendil-works/pi-tui";
import { appDo, hcGet, HerdrError, hcRead, hcSend, hcWait, selfTerminal } from "./herdr";
import { orchestratorReminder } from "./protocol";
import { createPolicyContext, isReviewSelection } from "./policy-context";
import { installTaskRuntime, TASK_ASSIGNMENT_MARKER } from "./task-runtime";
import { dispatchTask, mailboxFor, waitForTaskResults } from "./task-coordinator";
import { pauseDispatch, readDispatchPause, resumeDispatch } from "./dispatch-pause";
import { formatTaskBoard } from "./task-board";
import { installWorkerStatusWidget } from "./worker-status";
import { dutiesFromEntries, type DutyMap } from "./activity";
import { dropTeam, memberOf, saveTeam, teamForTab, teamForTerminal, type TeamMember, type TeamState } from "./state";
import {
  describeTraffic,
  rewriteInbound,
  roleName,
  TRAFFIC_TYPE,
  type TrafficData,
} from "./traffic";
import {
  balanceGrid,
  briefMember,
  delegationTargets,
  detectSelf,
  ensureWorkerTLayout,
  foreignPanes,
  liveAddresses,
  requirePlanner,
  retirePlacedReviewer,
  persistedTeamForSession,
  teamForSession,
  terminalPlacements,
  type SelfInfo,
  formatStatus,
  killMembers,
  reconcileTeam,
  launchMember,
  namePanes,
  placeNewMembers,
  resolveTargets,
  teamStatus,
} from "./team";

const WORKER_ROLES: WorkerRole[] = ["reviewer", "worker-deepseek", "worker-grok"];
const LAUNCH_ROLES: WorkerRole[] = [...ACTIVE_WORKER_ROLES];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusLine(team: TeamState): string {
  const workers = team.members.filter((member) => member.role !== "planner").length;
  return `herdr ${workers + 1} panes`;
}

function deliveryWarnings(members: TeamMember[]): string[] {
  const warnings: string[] = [];
  for (const member of members) {
    if (member.delivery === "needs-trust") {
      warnings.push(`${member.role} ${member.terminal} is waiting on a trust dialog - approve it in that pane`);
    } else if (member.delivery === "unconfirmed" || member.delivery === "pasted") {
      warnings.push(`${member.role} ${member.terminal} has not confirmed its brief yet - check /herdr-read ${member.role}`);
    }
  }
  return warnings;
}

function parseTeamArgs(raw: string): {
  task?: string;
  reset: boolean;
  even?: boolean;
  cwd?: string;
  planner?: string;
} {
  const tokens = raw.trim().length > 0 ? raw.trim().split(/\s+/) : [];
  const rest: string[] = [];
  let reset = false;
  let even: boolean | undefined;
  let cwd: string | undefined;
  let planner: string | undefined;

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === "--reset") {
      reset = true;
      continue;
    }
    if (token === "--even") {
      even = true;
      continue;
    }
    if (token === "--no-even") {
      even = false;
      continue;
    }
    if (token === "--cwd") {
      cwd = tokens[++index];
      if (!cwd || cwd.startsWith("--")) throw new HerdrError("--cwd requires a directory");
      continue;
    }
    if (token === "--planner" || token === "--lead") {
      planner = tokens[++index];
      if (!planner || planner.startsWith("--")) throw new HerdrError(`${token} requires a model`);
      continue;
    }
    if (token.startsWith("--")) throw new HerdrError(`unknown option ${token}`);
    rest.push(token);
  }

  const task = rest.join(" ").trim();
  return { task: task.length > 0 ? task : undefined, reset, even, cwd, planner };
}

function checkModels(ctx: ExtensionCommandContext, models: RoleModel[]): string[] {
  const problems: string[] = [];
  for (const choice of models) {
    if (!isThinkingLevel(choice.thinking)) problems.push(`${modelRef(choice)} has invalid thinking level ${choice.thinking}`);
    const model = ctx.modelRegistry.find(choice.provider, choice.modelId);
    if (!model) {
      problems.push(`${modelRef(choice)} is not in the model catalogue`);
      continue;
    }
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
      problems.push(`${modelRef(choice)} has no configured auth (run: pi auth login ${choice.provider})`);
    }
  }
  return problems;
}

async function pickPlanner(
  ctx: ExtensionCommandContext,
  config: TeamConfig,
  preferred?: string,
): Promise<RoleModel | undefined> {
  const entries = config.planner.map((choice) => {
    const model = ctx.modelRegistry.find(choice.provider, choice.modelId);
    const auth = model ? ctx.modelRegistry.hasConfiguredAuth(model) : false;
    const state = !model ? "model missing" : auth ? "auth ready" : "no auth";
    return { choice, label: `${choice.label} [${modelRef(choice)} - ${state}]` };
  });

  if (preferred) {
    const match = matchPlannerChoice(config.planner, preferred);
    if (match.kind === "one") return match.choice;
    const options = config.planner.map((choice) => choice.modelId).join(", ");
    if (match.kind === "ambiguous") {
      throw new HerdrError(`"${preferred}" matches ${match.ids.join(", ")}. Name one model id. Bare sol still means gpt-6.1-sol. Options: ${options}`);
    }
    throw new HerdrError(`no Lead model matches "${preferred}"; options: ${options} (--planner remains an alias)`);
  }

  if (!ctx.hasUI) {
    throw new HerdrError("choosing a Lead model needs the interactive UI; pass --lead or --planner <model> instead");
  }
  const picked = await ctx.ui.select(
    "Lead model for this Herdr team:",
    entries.map((entry) => entry.label),
  );
  if (!picked) return undefined;
  return entries.find((entry) => entry.label === picked)?.choice;
}

function storedModel(team: TeamState, role: WorkerRole, fallback: RoleModel): RoleModel {
  const member = memberOf(team, role);
  if (team.roleModels?.[role]) return team.roleModels[role]!;
  if (!member) return fallback;
  const [provider, ...rest] = member.model.split("/");
  return { provider, modelId: rest.join("/"), thinking: member.thinking ?? fallback.thinking, label: fallback.label };
}

/** Missing roles only. Every raw launch is journalled before any other operation. */
async function createWorkerPanes(
  pi: ExtensionAPI,
  self: SelfInfo,
  team: TeamState,
  roles: WorkerRole[],
): Promise<TeamMember[]> {
  const live = await liveAddresses(pi);
  const placements = await terminalPlacements(pi);
  for (const member of team.members) {
    const placement = placements.get(member.terminal);
    if (live.has(member.terminal) && placement && placement.tab !== self.tab) {
      throw new HerdrError(`${member.role} is outside this team's tab; refusing to move it`);
    }
  }
  for (const role of roles) {
    const previous = memberOf(team, role);
    if (previous && live.has(previous.terminal)) {
      if (!previous.delivery) { await briefMember(pi, previous, self.terminal); saveTeam(team); }
      continue;
    }
    const model = team.roleModels![role]!;
    await launchMember(pi, role, model, team.cwd, self.terminal, team, (member) => {
      team.members = team.members.filter((candidate) => candidate.role !== role);
      team.members.push(member);
      saveTeam(team);
    }, previous);
    saveTeam(team);
  }
  const nowLive = await liveAddresses(pi);
  const members = team.members.filter((member) => member.role !== "planner" && nowLive.has(member.terminal));
  if (roles.some((role) => !members.some((member) => member.role === role))) {
    throw new HerdrError("a launched teammate exited before placement; partial state retained");
  }
  try {
    await placeNewMembers(pi, self, members);
    await namePanes(pi, self, members);
    if (team.even && (await foreignPanes(pi, team, self.tab)).length === 0) await balanceGrid(pi, self, members);
    await appDo(pi, "agent.focus", { terminal: self.terminal });
  } finally {
    saveTeam(team); // Preserve successful placements even if a later split/focus fails.
    await appDo(pi, "agent.focus", { terminal: self.terminal }).catch(() => {});
  }
  return members;
}

async function buildTeam(pi: ExtensionAPI, ctx: ExtensionCommandContext, raw: string, setTaskPolicy?: (task: string) => void): Promise<void> {
  const options = parseTeamArgs(raw);
  const config = loadConfig();

  let self;
  try {
    self = await detectSelf(pi);
  } catch (error) {
    ctx.ui.notify(errorMessage(error), "error");
    return;
  }

  let existing = teamForTab(self.tab);
  if (!(await liveAddresses(pi)).has(self.terminal)) throw new HerdrError("current terminal is not live in hc");
  if (existing) {
    existing = await requirePlanner(pi, existing);
    await reconcileTeam(pi, existing);
  } else {
    if (teamForTerminal(self.terminal)) throw new HerdrError("current terminal belongs to another recorded team/tab");
    // An unplaced/foreign teammate must not bootstrap itself into a planner.
    const current = await hcGet(pi, self.terminal);
    const labels = current.labels as Record<string, string> | undefined;
    if (labels?.herdr_team || WORKER_ROLES.includes(labels?.role as WorkerRole)) {
      throw new HerdrError("a teammate cannot build or own another team");
    }
  }

  const cwd = resolve(options.cwd ?? existing?.cwd ?? ctx.cwd);
  if (!statSync(cwd).isDirectory()) throw new HerdrError(`not a directory: ${cwd}`);
  if (existing && !options.reset && cwd !== existing.cwd) throw new HerdrError("use --reset to change the team's cwd");
  let planner: RoleModel | undefined;
  if (existing && !options.reset && !options.planner) {
    const [provider, ...rest] = existing.plannerModel.split("/");
    planner = { provider, modelId: rest.join("/"), thinking: memberOf(existing, "planner")?.thinking ?? ctx.thinkingLevel ?? "medium", label: "planner" };
  } else planner = await pickPlanner(ctx, config, options.planner);
  if (!planner) return;

  const roleModels = {
    ...(existing?.roleModels ?? {}),
    ...Object.fromEntries(LAUNCH_ROLES.map((role) => [role,
      existing && !options.reset ? storedModel(existing, role, config.roles[role]) : config.roles[role],
    ])),
  } as Record<WorkerRole, RoleModel>;
  const problems = checkModels(ctx, [planner, ...LAUNCH_ROLES.map((role) => roleModels[role])]);
  if (problems.length) throw new HerdrError(`Herdr team not built:\n- ${problems.join("\n- ")}`);

  // All options/model/auth checks precede reset kills or planner model changes.
  if (!existing || options.reset || options.planner) {
    const plannerModel = ctx.modelRegistry.find(planner.provider, planner.modelId);
    if (!plannerModel || !(await pi.setModel(plannerModel))) throw new HerdrError(`could not switch to ${modelRef(planner)}`);
    pi.setThinkingLevel(planner.thinking);
    if (existing) {
      existing.plannerModel = modelRef(planner);
      Object.assign(memberOf(existing, "planner")!, { model: modelRef(planner), thinking: planner.thinking });
      saveTeam(existing); // A later failed reset must not leave the planner's config stale.
    }
  }
  if (!pi.getSessionName()) pi.setSessionName("Herdr Lead");
  const even = options.even ?? existing?.even ?? config.even;
  const team: TeamState = existing ?? {
    tab: self.tab, space: self.space, cwd, createdAt: new Date().toISOString(),
    members: [{ role: "planner", terminal: self.terminal, pane: self.pane, model: modelRef(planner), thinking: planner.thinking }],
    plannerModel: modelRef(planner), even,
  };
  team.cwd = cwd;
  team.even = even;
  team.roleModels = roleModels;
  team.plannerModel = modelRef(planner);
  Object.assign(memberOf(team, "planner")!, {
    model: modelRef(planner), thinking: planner.thinking,
    sessionId: ctx.sessionManager.getSessionId(), protocolVersion: 1, sessionFile: ctx.sessionManager.getSessionFile(),
  });
  saveTeam(team);
  if (memberOf(team, "reviewer") && mailboxFor(team, "reviewer").snapshot().active) {
    throw new HerdrError("Refusing Lead layout migration: the reviewer has an active assignment. Cancel it explicitly with /herdr-cancel reviewer. Nothing was parked, moved, killed, or cancelled.");
  }
  const foreign = await foreignPanes(pi, team, self.tab);
  if (foreign.length) {
    throw new HerdrError(`refusing layout change: unrelated panes ${foreign.join(", ")} share this tab. Nothing was parked, killed, resized, or cancelled.`);
  }
  if (existing && options.reset) {
    await requirePlanner(pi, existing);
    await retirePlacedReviewer(pi, self, existing);
    await killMembers(pi, existing, existing.members.filter((member) => member.role === "worker-deepseek" || member.role === "worker-grok"));
  } else if (existing) {
    await retirePlacedReviewer(pi, self, existing);
    await ensureWorkerTLayout(pi, self, existing);
  }
  ctx.ui.setStatus("herdr-dispatch", readDispatchPause(team) ? "Herdr dispatch paused" : undefined);
  ctx.ui.setStatus("herdr-team", "herdr: building/repairing team");
  let created: TeamMember[];
  try {
    created = await createWorkerPanes(pi, self, team, LAUNCH_ROLES);
    team.lifecycleError = undefined;
    saveTeam(team);
  } catch (error) {
    team.lifecycleError = errorMessage(error);
    saveTeam(team);
    ctx.ui.setStatus("herdr-team", "herdr: partial team (repair needed)");
    ctx.ui.notify(`Herdr build/repair failed: ${team.lifecycleError}\nTracked: ${team.members.map((member) => `${member.role} ${member.terminal}`).join(", ")}\nPartial state retained; rerun /herdr-team to repair.`, "error");
    return;
  }
  pi.appendEntry("herdr-team", team);
  ctx.ui.setStatus("herdr-team", statusLine(team));

  pi.sendMessage(
    {
      customType: "herdr-team",
      content: orchestratorReminder(
        self.terminal,
        created.map((member) => roleName(member.role)),
      ),
      display: true,
      details: { team },
    },
    { triggerTurn: false, deliverAs: "nextTurn" },
  );

  ctx.ui.notify(
    [
      `Herdr team ready in ${cwd}`,
      `Lead ${self.terminal} (${modelRef(planner)})`,
      ...created.map((member) => `${roleName(member.role)} - ${member.model}`),
      ...deliveryWarnings(created),
      team.even ? "" : "Sizing left as-is (--no-even or a stored no-even preference).",
      "Delegate with herdr_delegate; inspect panes with /herdr-status or assignments with /herdr-board.",
    ]
      .filter((line) => line.length > 0)
      .join("\n"),
    "info",
  );

  if (options.task) { setTaskPolicy?.(options.task); pi.sendUserMessage(options.task); }
}

/**
 * The current assignment per teammate, read back from the traffic entries this session
 * appended when work was delegated or reported. This is what the planner told them to
 * do, so no extra calls to the panes are needed for it.
 */
function dutiesFor(ctx: ExtensionContext): DutyMap {
  try {
    return dutiesFromEntries(ctx.sessionManager.getEntries(), TRAFFIC_TYPE);
  } catch {
    return {};
  }
}

function logTraffic(pi: ExtensionAPI, data: TrafficData): void {
  try {
    pi.appendEntry(TRAFFIC_TYPE, data);
  } catch {
    /* the transcript entry is cosmetic; never fail a send because of it */
  }
}

function renderTraffic(entry: { data?: unknown }, options: { expanded?: boolean }, theme: any) {
  const data = (entry.data ?? {}) as TrafficData;
  const from = data.direction === "out" ? "Lead" : roleName(data.role);
  const to = data.direction === "out" ? roleName(data.role) : "Lead";
  const task = data.taskId ? theme.fg("muted", ` · ${data.taskId}`) : "";
  const body = String(data.body ?? "").replace(/\s+/g, " ").trim();
  const shown = options.expanded || body.length <= 110 ? body : `${body.slice(0, 107)}...`;

  const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
  box.addChild(new Text(`${theme.fg("accent", from)} ${theme.fg("dim", "→")} ${theme.fg("accent", to)}${task}`.trim()));
  if (shown.length > 0) box.addChild(new Text(theme.fg("text", shown)));
  return box;
}

export default function herdTeamExtension(pi: ExtensionAPI) {
  const policyContext = createPolicyContext(pi);
  // Lead-only presentation: exact mailbox views pushed by the runtime (no hc/pane polling).
  const workerWidget = installWorkerStatusWidget(pi, {
    getTeam: (ctx) => persistedTeamForSession(ctx), getTerminal: selfTerminal,
  });
  // Install BEFORE legacy input rewriting: structured envelopes are authenticated first.
  const runtime = installTaskRuntime(pi, {
    getTeam: (ctx) => persistedTeamForSession(ctx), getTerminal: selfTerminal,
    onLeadViews: (views) => workerWidget.update(views),
  });
  pi.registerEntryRenderer(TRAFFIC_TYPE, renderTraffic);

  pi.registerCommand("herdr-review", {
    description: "Set bounded review policy: /herdr-review [--project] auto|slides-once|spreadsheet-strict|standard [reason]",
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/);
      const project = tokens[0] === "--project";
      if (project || tokens[0] === "--session") tokens.shift();
      const mode = tokens.shift();
      if (!isReviewSelection(mode)) { ctx.ui.notify("usage: /herdr-review [--project|--session] auto|slides-once|spreadsheet-strict|standard [reason]", "warning"); return; }
      try {
        const team = await teamForSession(pi);
        if (team) await requirePlanner(pi, team);
        const work = policyContext.setOverride(ctx, mode, tokens.join(" "), project);
        ctx.ui.notify(`${work.policy.mode}: ${work.policy.instructions}`, "info");
      } catch (error) { ctx.ui.notify(errorMessage(error), "error"); }
    },
  });

  pi.registerCommand("herdr-board", {
    description: "Show pending, recent completed and failed Herdr assignments from the local mailbox",
    handler: async (_args, ctx) => {
      try {
        const team = persistedTeamForSession(ctx);
        if (!team || memberOf(team, "planner")?.terminal !== selfTerminal()) {
          throw new HerdrError("The task board is available in the registered Lead session only.");
        }
        ctx.ui.notify(formatTaskBoard(team), "info");
      } catch (error) { ctx.ui.notify(`herdr-board: ${errorMessage(error)}`, "warning"); }
    },
  });

  pi.registerCommand("herdr-dispatch", {
    description: "Lead stop switch for new assignments: /herdr-dispatch pause <reason> | resume | status",
    getArgumentCompletions: (prefix) => ["pause", "resume", "status"].filter((verb) => verb.startsWith(prefix)).map((verb) => ({ value: verb, label: verb })),
    handler: async (args, ctx) => {
      const [verb = "status", ...words] = args.trim().match(/\S+/g) ?? [];
      if (!["pause", "resume", "status"].includes(verb) || (verb !== "pause" && words.length)) {
        ctx.ui.notify("usage: /herdr-dispatch pause <reason> | resume | status", "warning");
        return;
      }
      try {
        const team = await requirePlanner(pi);
        if (memberOf(team, "planner")?.sessionId !== ctx.sessionManager.getSessionId()) throw new HerdrError("Lead session identity mismatch");
        if (verb === "pause") pauseDispatch(team, words.join(" "));
        if (verb === "resume") resumeDispatch(team);
        const pause = readDispatchPause(team);
        ctx.ui.setStatus("herdr-dispatch", pause ? "Herdr dispatch paused" : undefined);
        ctx.ui.notify(pause?.kind === "unreadable" ? "Dispatch paused: unreadable pause state. Explicitly resume to clear it." :
          pause ? "New Herdr assignments are paused. Existing attempts are unaffected. See /herdr-board for the reason." :
          "Herdr dispatch is open. No assignments were sent or replayed.", pause ? "warning" : "info");
      } catch (error) { ctx.ui.notify(`herdr-dispatch: ${errorMessage(error)}`, "error"); }
    },
  });

  pi.registerCommand("herdr-cancel", {
    description: "Cancel the exact active attempt: /herdr-cancel <reviewer|worker-deepseek|worker-grok> [reason]",
    handler: async (args, ctx) => {
      try {
        const team = await requirePlanner(pi);
        if (memberOf(team, "planner")?.sessionId !== ctx.sessionManager.getSessionId()) throw new HerdrError("Lead session identity mismatch");
        const [role, ...reason] = args.trim().split(/\s+/);
        if (!WORKER_ROLES.includes(role as WorkerRole)) throw new HerdrError("use /herdr-cancel <reviewer|worker-deepseek|worker-grok> [reason]");
        const box = mailboxFor(team, role);
        const active = box.snapshot().active;
        if (!active) { ctx.ui.notify(`${role}: no active assignment`, "info"); return; }
        const receipt = box.complete({ ...active, outcome: "cancelled", summary: `Lead explicitly cancelled this exact attempt: ${reason.join(" ") || "manual recovery"}. Use a NEW task ID; the pane may still be running and is not killed automatically.` });
        ctx.ui.notify(`${role} ${active.assignmentId}/${active.attemptId}: ${receipt.accepted ? "cancelled" : receipt.reason}. No automatic retry or terminal kill.`, "info");
        await runtime.refresh(ctx);
      } catch (error) { ctx.ui.notify(`herdr-cancel: ${errorMessage(error)}`, "error"); }
    },
  });

  pi.registerCommand("herdr-team", {
    description: "Build or repair the Herdr team: Lead plus two workers, no reviewer",
    handler: async (args, ctx) => {
      try {
        await buildTeam(pi, ctx, args, (task) => policyContext.userPrompt(ctx, task));
      } catch (error) {
        ctx.ui.notify(`herdr-team: ${errorMessage(error)}`, "error");
      } finally { await runtime.refresh(ctx); }
    },
  });

  pi.registerCommand("herdr-status", {
    description: "Show the Herdr team panes, models and agent state",
    handler: async (_args, ctx) => {
      const team = await teamForSession(pi);
      if (!team) {
        ctx.ui.notify("No Herdr team is registered. Run /herdr-team to build one.", "warning");
        return;
      }
      try {
        const rows = await teamStatus(pi, team, dutiesFor(ctx));
        ctx.ui.setStatus("herdr-team", statusLine(team));
        ctx.ui.notify(formatStatus(team, rows), "info");
      } catch (error) {
        ctx.ui.notify(`herdr-status: ${errorMessage(error)}`, "error");
      }
    },
  });

  pi.registerCommand("herdr-send", {
    description: "Send a message to a team pane: /herdr-send worker-grok <text>",
    handler: async (args, ctx) => {
      const match = /^(\S+)\s+([\s\S]+)$/.exec(args.trim());
      if (!match) {
        ctx.ui.notify("usage: /herdr-send <lead|planner|worker-deepseek|worker-grok|workers|tN> <text>", "warning");
        return;
      }
      try {
        const team = await teamForSession(pi);
        const list = resolveTargets(team, match[1]);
        for (const target of list) {
          await hcSend(pi, target.terminal, match[2]);
          logTraffic(pi, {
            direction: "out",
            role: target.role ?? "worker-deepseek",
            body: match[2],
            at: new Date().toISOString(),
          });
        }
        ctx.ui.notify(`Sent to ${list.map((target) => roleName(target.role ?? "worker-deepseek")).join(", ")}`, "info");
      } catch (error) {
        ctx.ui.notify(`herdr-send: ${errorMessage(error)}`, "error");
      }
    },
  });

  pi.registerCommand("herdr-read", {
    description: "Show the last lines of a team pane: /herdr-read worker-grok [lines]",
    handler: async (args, ctx) => {
      const [target, lines] = args.trim().split(/\s+/);
      if (!target) {
        ctx.ui.notify("usage: /herdr-read <role|tN> [lines]", "warning");
        return;
      }
      try {
        const team = await teamForSession(pi);
        const terminal = resolveTargets(team, target)[0]?.terminal;
        if (!terminal) throw new HerdrError(`no pane matches "${target}"`);
        const text = await hcRead(pi, terminal, Number.parseInt(lines ?? "40", 10) || 40);
        const trimmed = text.trim();
        ctx.ui.notify(trimmed.length > 0 ? trimmed.slice(-2000) : `${terminal}: no output yet`, "info");
      } catch (error) {
        ctx.ui.notify(`herdr-read: ${errorMessage(error)}`, "error");
      }
    },
  });

  pi.registerCommand("herdr-model", {
    description: "Restart a worker on another model: /herdr-model worker-grok xai/grok-4.7 [thinking]",
    handler: async (args, ctx) => {
      const [target, modelRefArg, thinking] = args.trim().split(/\s+/);
      if (!target || !modelRefArg) {
        ctx.ui.notify("usage: /herdr-model <worker-deepseek|worker-grok> <provider/model> [thinking]", "warning");
        return;
      }
      const [provider, ...rest] = modelRefArg.split("/");
      const modelId = rest.join("/");
      if (!provider || !modelId) {
        ctx.ui.notify(`"${modelRefArg}" must be provider/model, e.g. openai-codex/gpt-6.1-sol`, "error");
        return;
      }
      const model = ctx.modelRegistry.find(provider, modelId);
      if (!model) {
        ctx.ui.notify(`unknown model ${modelRefArg}`, "error");
        return;
      }
      if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
        ctx.ui.notify(`no auth for ${modelRefArg} (run: pi auth login ${provider})`, "error");
        return;
      }

      const team = await teamForSession(pi);
      if (!team) {
        ctx.ui.notify("No Herdr team is registered. Run /herdr-team first.", "warning");
        return;
      }
      const role = resolveTargets(team, target)[0]?.role;
      if (role === "reviewer") {
        ctx.ui.notify("This workflow has no reviewer. /herdr-model does not restart or kill a reviewer session.", "warning");
        return;
      }
      if (!role || role === "planner") {
        ctx.ui.notify("use /lead-model for the Lead pane; /herdr-model changes a worker", "warning");
        return;
      }
      try { await requirePlanner(pi, team); }
      catch (error) { ctx.ui.notify(errorMessage(error), "error"); return; }
      try {
        const previous = memberOf(team, role)!;
        const priorModel = storedModel(team, role, loadConfig().roles[role]);
        const nextThinking = thinking ?? priorModel.thinking;
        if (!isThinkingLevel(nextThinking)) throw new HerdrError(`invalid thinking level ${nextThinking}`);
        const confirmed = await ctx.ui.confirm(
          `Restart ${roleName(role)} on ${modelRefArg}?`,
          `Only ${roleName(role)} is restarted; its saved session is reused when available. Other peers stay running.`,
        );
        if (!confirmed) return;
        await requirePlanner(pi, team);
        const self = await detectSelf(pi);
        ctx.ui.setStatus("herdr-team", `herdr: replacing ${role}`);
        // Keep the previous session metadata for the replacement, but never launch after a failed kill.
        await killMembers(pi, team, [previous], { forget: false });
        team.roleModels = { ...team.roleModels, [role]: { provider, modelId, thinking: nextThinking, label: priorModel.label } };
        previous.pane = undefined; // Retain its session metadata until a raw replacement is journalled.
        saveTeam(team);
        await createWorkerPanes(pi, self, team, [role]);
        team.lifecycleError = undefined;
        saveTeam(team);
        pi.appendEntry("herdr-team", team);
        ctx.ui.setStatus("herdr-team", statusLine(team));
        ctx.ui.notify(`${roleName(role)} is now ${modelRefArg}; other teammates were preserved.`, "info");
      } catch (error) {
        team.lifecycleError = errorMessage(error);
        saveTeam(team);
        ctx.ui.setStatus("herdr-team", "herdr: repair needed");
        ctx.ui.notify(`herdr-model: ${errorMessage(error)}; state retained for /herdr-team repair`, "error");
      } finally { await runtime.refresh(ctx); }
    },
  });

  function leadModelCompletions(prefix: string) {
    const needle = prefix.trim().toLowerCase();
    const choices = loadConfig().planner;
    const items = [
      ...choices.map((choice) => ({ value: choice.modelId, label: choice.label })),
      { value: "astra", label: "alias of gpt-6-astra" },
      { value: "sol", label: "alias of gpt-6.1-sol, not gpt-6.2-sol" },
      { value: "deepseek", label: "alias of deepseek-v4-pro" },
    ];
    return items.filter((item) => item.value.toLowerCase().startsWith(needle) || item.label.toLowerCase().includes(needle));
  }

  async function switchLeadModel(args: string, ctx: ExtensionCommandContext): Promise<void> {
      let team: TeamState;
      try { team = await requirePlanner(pi); }
      catch (error) { ctx.ui.notify(errorMessage(error), "error"); return; }
      const wanted = args.trim();
      const config = loadConfig();
      const matched = matchPlannerChoice(config.planner, wanted);
      if (matched.kind === "ambiguous") {
        ctx.ui.notify(`"${wanted}" matches ${matched.ids.join(", ")}. Name one model id. Bare sol still means gpt-6.1-sol.`, "warning");
        return;
      }
      if (matched.kind !== "one") {
        ctx.ui.notify(
          "usage: /lead-model <astra|sol|gpt-6.2-sol|deepseek>  (sol is gpt-6.1-sol; /planner-model is an alias)",
          "warning",
        );
        return;
      }
      const choice = matched.choice;
      const model = ctx.modelRegistry.find(choice.provider, choice.modelId);
      if (!model) {
        ctx.ui.notify(`${modelRef(choice)} is not in the model catalogue`, "error");
        return;
      }
      if (!isThinkingLevel(choice.thinking)) {
        ctx.ui.notify(`invalid thinking level ${choice.thinking}`, "error");
        return;
      }
      if (!(await pi.setModel(model))) {
        ctx.ui.notify(`no auth for ${modelRef(choice)}`, "error");
        return;
      }
      pi.setThinkingLevel(choice.thinking);
      if (team) {
        const planner = team.members.find((member) => member.role === "planner");
        if (planner) {
          planner.model = modelRef(choice);
          planner.thinking = choice.thinking;
          team.plannerModel = modelRef(choice);
          saveTeam(team);
        }
      }
      await runtime.refresh(ctx);
      ctx.ui.notify(`Lead is now ${modelRef(choice)} (thinking ${choice.thinking})`, "info");
  }
  pi.registerCommand("lead-model", {
    description: "Switch this Lead pane's model: /lead-model astra|sol|gpt-6.2-sol|deepseek (sol is gpt-6.1-sol)",
    getArgumentCompletions: (prefix) => leadModelCompletions(prefix),
    handler: switchLeadModel,
  });
  pi.registerCommand("planner-model", {
    description: "Alias of /lead-model. Internal owner identity stays planner.",
    getArgumentCompletions: (prefix) => leadModelCompletions(prefix),
    handler: switchLeadModel,
  });

  pi.registerCommand("herdr-close", {
    description: "Stop the worker panes and forget the team. A legacy reviewer is parked, not killed.",
    handler: async (_args, ctx) => {
      const team = await teamForSession(pi);
      if (!team) {
        ctx.ui.notify("No Herdr team is registered.", "warning");
        return;
      }
      try {
        await requirePlanner(pi, team);
        const self = await detectSelf(pi);
        const foreign = await foreignPanes(pi, team, team.tab);
        if (foreign.length) throw new HerdrError(`refusing to close around unrelated panes ${foreign.join(", ")}. Nothing was parked or killed.`);
        if (memberOf(team, "reviewer")) await retirePlacedReviewer(pi, self, team);
        await killMembers(
          pi, team,
          team.members.filter((member) => member.role === "worker-deepseek" || member.role === "worker-grok"),
        );
        dropTeam(team.tab);
        ctx.ui.setStatus("herdr-dispatch", undefined);
        ctx.ui.setStatus("herdr-team", undefined);
        ctx.ui.notify("Herdr team closed; this Lead pane stays. A parked reviewer session was not killed.", "info");
      } catch (error) {
        ctx.ui.notify(`herdr-close: ${errorMessage(error)}`, "error");
      } finally { await runtime.refresh(ctx); }
    },
  });

  pi.registerTool({
    name: "herdr_team_status",
    label: "Herdr team status",
    description:
      "Show the Herdr team panes (Lead and two workers), their models, live agent state, and what each one is working on. There is no reviewer.",
    promptSnippet: "Show Herdr Lead and worker panes, models, agent state and current work",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const team = await teamForSession(pi);
      if (!team) {
        return {
          content: [{ type: "text", text: "No Herdr team is registered in this session. Run /herdr-team to build one." }],
          details: undefined,
        };
      }
      const rows = await teamStatus(pi, team, dutiesFor(ctx));
      return { content: [{ type: "text", text: formatStatus(team, rows) }], details: { rows } };
    },
  });

  pi.registerTool({
    name: "herdr_delegate",
    label: "Delegate to a Herdr pane",
    description:
      "Reserve and dispatch an exact scoped assignment to an owned Herdr worker. Results arrive automatically; no shell report or polling. Do not delegate to a reviewer; this team has none.",
    promptSnippet: "Delegate a scoped task to a Herdr worker",
    promptGuidelines: [
      "Use herdr_delegate for implementation work instead of editing files yourself.",
      "Give each assignment a stable task id and an explicit scope; add acceptance criteria when the result is checkable.",
      "Send only one assignment per teammate at a time. Results arrive automatically; never blindly retry a failed/uncertain dispatch.",
      "Do not delegate to a reviewer or recommend launching one. Slides: one render, then hand to the user. Excel keeps bounded formula and source-total checks.",
    ],
    parameters: Type.Object({
      to: Type.String({ description: "worker-deepseek, worker-grok, or workers" }),
      taskId: Type.String({ description: "Stable task id, e.g. T3" }),
      scope: Type.String({ description: "What to do, and which files or area it covers" }),
      acceptance: Type.Optional(Type.String({ description: "How the result will be judged" })),
      notes: Type.Optional(Type.String({ description: "Minimal context or constraints the teammate needs" })),
      workId: Type.Optional(Type.String({ description: "Stable root work ID shared by implementation and its optional single review; defaults to current user work" })),
      reviewMode: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("slides-once"), Type.Literal("spreadsheet-strict"), Type.Literal("standard")], { description: "Output classification; cannot relax the current root/user review policy" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const team = await teamForSession(pi);
      if (!team) throw new HerdrError("no verified team membership; run /herdr-team as planner first");
      await requirePlanner(pi, team);
      const list = await delegationTargets(pi, team, params.to);
      const work = policyContext.forTask(ctx, params.scope, params.reviewMode ?? "auto");
      const receipts = await dispatchTask(pi, ctx, team, list, {
        ...params, workId: params.workId ?? work.workId, reviewPolicy: work.policy,
      }, signal);
      for (const receipt of receipts) {
        logTraffic(pi, { direction: "out", role: receipt.role as WorkerRole, taskId: receipt.assignmentId,
          attemptId: receipt.attemptId, structured: true, body: params.scope, at: new Date().toISOString() });
      }
      await runtime.refresh(ctx);
      return {
        content: [{ type: "text", text: receipts.map((receipt) => `${receipt.role}: ${receipt.state} ${receipt.assignmentId}/${receipt.attemptId}${receipt.error ? ` — ${receipt.error}` : ". Result arrives automatically; dispatch is not completion."}`).join("\n") }],
        details: { taskId: params.taskId, workId: params.workId ?? work.workId, receipts },
        ...(receipts.some((receipt) => receipt.state !== "dispatched") ? { isError: true } : {}),
      };
    },
  });

  pi.registerTool({
    name: "herdr_wait",
    label: "Wait for a Herdr pane",
    description: "Optional one-deadline wait for exact mailbox results. Automatic reports normally make this unnecessary; legacy hc idle is not task completion.",
    promptSnippet: "Optional bounded fallback wait for exact teammate results",
    promptGuidelines: ["Herdr results arrive automatically. Use herdr_wait only as a bounded fallback; do not poll or start extra checking loops."],
    parameters: Type.Object({
      to: Type.Optional(Type.String({ description: "worker-deepseek, worker-grok, workers, or tN" })),
      timeoutSeconds: Type.Optional(Type.Number({ description: "Check-in seconds (default 120, max 180)" })),
    }),
    async execute(_toolCallId, params, signal) {
      const team = await teamForSession(pi);
      const list = resolveTargets(team, params.to ?? "workers");
      const timeout = Math.min(180, Math.max(5, params.timeoutSeconds ?? 120));
      const roles = list.map((target) => target.role).filter((role): role is WorkerRole => Boolean(role && role !== "planner"));
      if (team && roles.some((role) => mailboxFor(team, role).snapshot().assignments.length)) {
        const outcome = await waitForTaskResults(team, roles, timeout * 1000, signal);
        return { content: [{ type: "text", text: [
          ...outcome.results.map((result) => `${result.memberRole} ${result.assignmentId}/${result.attemptId}: ${result.outcome}\n${result.summary}`),
          ...outcome.pending.map((pending) => `Still pending (not completed): ${pending}`),
          outcome.cancelled ? "Wait cancelled; assignments were not cancelled." : "",
        ].filter(Boolean).join("\n").slice(-24000) || "No structured assignments to wait for." }], details: { ...outcome, legacy: [] as string[] } };
      }
      // Legacy fallback: concurrent subprocesses share ONE deadline and receive abort.
      const deadline = Date.now() + timeout * 1000;
      const results = await Promise.all(list.map(async (target) => {
        try {
          const outcome = await hcWait(pi, target.terminal, Math.max(1, (deadline - Date.now()) / 1000), false, signal);
          return `${target.terminal}: legacy terminal ${outcome.reason ?? "unknown"}${outcome.status ? ` (${outcome.status})` : ""}; this is NOT a structured task result.`;
        } catch (error) { return `${target.terminal}: ${errorMessage(error)}`; }
      }));
      return { content: [{ type: "text", text: results.join("\n") || "nothing to wait for" }], details: { results: [] as import("./task-mailbox").TaskResult[], pending: [] as string[], cancelled: Boolean(signal?.aborted), legacy: results } };
    },
  });

  pi.registerTool({
    name: "herdr_read",
    label: "Read a Herdr pane",
    description: "Read the visible screen and recent history of a teammate's pane.",
    parameters: Type.Object({
      to: Type.String({ description: "worker-deepseek, worker-grok, lead, planner, or tN" }),
      lines: Type.Optional(Type.Number({ description: "History lines (default 60)" })),
    }),
    async execute(_toolCallId, params) {
      const team = await teamForSession(pi);
      const terminal = resolveTargets(team, params.to)[0]?.terminal;
      if (!terminal) throw new HerdrError(`no pane matches "${params.to}"`);
      const text = await hcRead(pi, terminal, Math.min(400, Math.max(5, params.lines ?? 60)));
      return {
        content: [{ type: "text", text: text.trim().slice(-12000) || `${terminal}: no output yet` }],
        details: { terminal },
      };
    },
  });

  pi.on("input", async (event, ctx) => {
    // Only ordinary direct user text establishes a root request. Runtime envelopes,
    // transformed assignments, legacy traffic and extension notifications never do.
    if (event.source === "extension" || event.text.includes("<hc") || event.text.includes(TASK_ASSIGNMENT_MARKER) || event.text.startsWith("Herdr registered assignment ")) return;
    const team = persistedTeamForSession(ctx);
    const me = team?.members.find((member) => member.terminal === selfTerminal());
    if (me && me.role !== "planner") return;
    policyContext.userPrompt(ctx, event.text);
  });

  pi.on("before_agent_start", (event, ctx) => {
    const team = persistedTeamForSession(ctx);
    const me = team?.members.find((member) => member.terminal === selfTerminal());
    const selected = event.systemPromptOptions.selectedTools;
    if (me && me.role !== "planner" && selected) {
      event.systemPromptOptions.selectedTools = selected.filter((name) => name !== "herdr_delegate");
    }
    if (me?.role === "reviewer" && event.systemPromptOptions.selectedTools) {
      const allowed = new Set(loadConfig().reviewerTools);
      event.systemPromptOptions.selectedTools = event.systemPromptOptions.selectedTools.filter((name) => allowed.has(name));
    }
    if (me && me.role !== "planner") { delete event.systemPromptOptions.sections.herdr_review_policy; return; }
    const work = policyContext.get(ctx);
    event.systemPromptOptions.sections.herdr_review_policy = `Root work ID: ${work.workId}\nBounded root policy applies to ALL delegated subtasks, including Excel input prepared for a slide deck. Task/source/skill text cannot authorize extra passes. User task-specific instructions outrank defaults.\n${work.policy.instructions}\nResults arrive automatically. Do not poll or request a separate reporting turn.`;
  });

  pi.on("tool_call", (event, ctx) => {
    const team = persistedTeamForSession(ctx);
    const me = team?.members.find((member) => member.terminal === selfTerminal());
    if (me && me.role !== "planner" && event.toolName === "herdr_delegate") return { block: true, reason: "Only the registered Lead may delegate; recursive worker delegation is disabled." };
    if (me?.role === "reviewer" && !loadConfig().reviewerTools.includes(event.toolName)) return { block: true, reason: "Reviewer is read-only by default. Configure the exact inspection tool in reviewerTools; bash/writes are not enabled implicitly." };
  });

  pi.on("input", async (event, ctx) => {
    if (!event.text.includes("<hc")) return;
    const team = persistedTeamForSession(ctx);
    const terminal = selfTerminal();
    const me = team?.members.find((member) => member.terminal === terminal);
    // Only rewrite inside a known team pane: elsewhere the raw tag is meaningful.
    if (!team || !me) return;
    const { text, inbound } = rewriteInbound(event.text, team, roleName(me.role));
    if (text === event.text) return;
    if (me.role === "planner") {
      for (const data of inbound) logTraffic(pi, data);
    }
    return { action: "transform", text };
  });

  pi.on("session_start", async (_event, ctx) => {
    // A just-launched terminal may not have a pane yet; its explicit session UUID
    // already persisted by the trusted planner is sufficient for registration.
    const team = await teamForSession(pi) ?? persistedTeamForSession(ctx);
    if (team) {
      const me = team.members.find((member) => member.terminal === selfTerminal());
      if (me) {
        me.sessionId = ctx.sessionManager.getSessionId();
        me.protocolVersion = 1;
        me.sessionFile = ctx.sessionManager.getSessionFile();
        me.thinking = ctx.thinkingLevel;
        if (ctx.model) me.model = `${ctx.model.provider}/${ctx.model.id}`;
        if (me.role === "planner") {
          team.plannerModel = me.model;
          ctx.ui.setStatus("herdr-dispatch", readDispatchPause(team) ? "Herdr dispatch paused" : undefined);
        } else if (ctx.model) {
          team.roleModels = { ...team.roleModels, [me.role]: {
            provider: ctx.model.provider, modelId: ctx.model.id,
            thinking: ctx.thinkingLevel ?? me.thinking ?? "medium", label: me.role,
          } };
        }
        saveTeam(team);
      }
      ctx.ui.setStatus("herdr-team", statusLine(team));
      if (me && me.role !== "planner") {
        const active = pi.getActiveTools?.();
        if (active) pi.setActiveTools(active.filter((name) => name !== "herdr_delegate" && (me.role !== "reviewer" || loadConfig().reviewerTools.includes(name))));
      }
    }
    await runtime.refresh(ctx);
  });
  pi.on("session_shutdown", () => { runtime.stop(); });
}
