import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type PaneRole = "planner" | "reviewer" | "worker-deepseek" | "worker-grok";

export type WorkerRole = Exclude<PaneRole, "planner">;

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(value));
}

export interface RoleModel {
  provider: string;
  modelId: string;
  thinking: ThinkingLevel;
  /** Human label used in the planner picker and status output. */
  label: string;
}

/** Roles launched and shown in the default team. Reviewer remains a legacy state identity only. */
export const ACTIVE_WORKER_ROLES = ["worker-deepseek", "worker-grok"] as const satisfies readonly WorkerRole[];

/** Pane titles shown in each Herdr pane header. The owner role stays `planner` internally. */
export const PANE_TITLES: Record<PaneRole, string> = {
  planner: "lead",
  reviewer: "reviewer",
  "worker-deepseek": "worker-deepseek",
  "worker-grok": "worker-grok",
};

/** hc terminal names: 1-32 characters of a-z 0-9 - _ */
export const TERMINAL_NAMES: Record<WorkerRole, string> = {
  reviewer: "herdr-reviewer",
  "worker-deepseek": "herdr-worker-deepseek",
  "worker-grok": "herdr-worker-grok",
};

export const DEFAULT_PLANNER_CHOICES: RoleModel[] = [
  {
    provider: "openai-codex",
    modelId: "gpt-6-astra",
    thinking: "high",
    label: "gpt-6-astra - deep planner for large or cross-cutting tasks",
  },
  {
    provider: "openai-codex",
    modelId: "gpt-6.1-sol",
    thinking: "medium",
    label: "gpt-6.1-sol - faster planner for moderate tasks",
  },
  {
    provider: "openai-codex",
    modelId: "gpt-6.2-sol",
    thinking: "medium",
    label: "gpt-6.2-sol - newer Sol, distinct from gpt-6.1-sol",
  },
  {
    provider: "deepseek",
    modelId: "deepseek-v4-pro",
    thinking: "high",
    label: "deepseek-v4-pro - fallback planner when Codex limits are reached",
  },
];

/**
 * Short names for `/lead-model`. `sol` stays gpt-6.1-sol, the previous meaning.
 * gpt-6.2-sol is not selected by that alias; name `6.2`, `6.2-sol`, or `gpt-6.2-sol`.
 */
export const LEAD_MODEL_ALIASES: Record<string, string> = {
  astra: "gpt-6-astra",
  sol: "gpt-6.1-sol",
  deepseek: "deepseek-v4-pro",
};

export type PlannerMatch =
  | { kind: "one"; choice: RoleModel }
  | { kind: "none" }
  | { kind: "ambiguous"; ids: string[] };

/** Exact id, then a documented alias, then a unique substring. Several hits is an error, not the first row. */
export function matchPlannerChoice(choices: readonly RoleModel[], preferred: string): PlannerMatch {
  const wanted = preferred.trim().toLowerCase();
  if (!wanted) return { kind: "none" };
  const exact = choices.find((choice) => {
    const id = choice.modelId.toLowerCase();
    return id === wanted || `${choice.provider}/${id}` === wanted;
  });
  if (exact) return { kind: "one", choice: exact };
  const alias = LEAD_MODEL_ALIASES[wanted];
  if (alias) {
    const aliased = choices.find((choice) => choice.modelId.toLowerCase() === alias);
    return aliased ? { kind: "one", choice: aliased } : { kind: "none" };
  }
  const partial = choices.filter((choice) => {
    const id = choice.modelId.toLowerCase();
    return id.includes(wanted) || `${choice.provider}/${id}`.includes(wanted);
  });
  if (partial.length === 1) return { kind: "one", choice: partial[0] };
  if (partial.length > 1) return { kind: "ambiguous", ids: partial.map((choice) => choice.modelId) };
  return { kind: "none" };
}

export const DEFAULT_ROLE_MODELS: Record<WorkerRole, RoleModel> = {
  reviewer: {
    provider: "openai-codex",
    modelId: "gpt-6.1-sol",
    thinking: "medium",
    label: "reviewer - gpt-6.1-sol",
  },
  "worker-deepseek": {
    provider: "deepseek",
    modelId: "deepseek-flash",
    thinking: "medium",
    label: "worker - deepseek 4.1 flash",
  },
  "worker-grok": {
    provider: "xai",
    modelId: "grok-4.7",
    thinking: "xhigh",
    label: "worker - grok 4.7",
  },
};

export interface TeamConfig {
  planner: RoleModel[];
  roles: Record<WorkerRole, RoleModel>;
  /** Even the T layout: Lead full-width top half, workers equal bottom quarters. */
  even: boolean;
  /** Explicit reviewer allowlist. Workers retain all normal user tools/extensions/skills. */
  reviewerTools: string[];
}

const CONFIG_PATH = process.env.PI_HERDR_TEAM_CONFIG_PATH ?? join(homedir(), ".config/pi-herdr-team/config.json");

function isRoleModel(value: unknown): value is Partial<RoleModel> {
  return typeof value === "object" && value !== null;
}

function mergeModel(base: RoleModel, override: unknown): RoleModel {
  if (!isRoleModel(override)) return base;
  return {
    provider: typeof override.provider === "string" ? override.provider : base.provider,
    modelId: typeof override.modelId === "string" ? override.modelId : base.modelId,
    thinking: (typeof override.thinking === "string" ? override.thinking : base.thinking) as ThinkingLevel,
    label: typeof override.label === "string" ? override.label : base.label,
  };
}

/** Model defaults, optionally overridden by ~/.config/pi-herdr-team/config.json. */
export function loadConfig(): TeamConfig {
  const config: TeamConfig = {
    planner: [...DEFAULT_PLANNER_CHOICES],
    roles: { ...DEFAULT_ROLE_MODELS },
    even: true,
    reviewerTools: ["read", "grep", "find", "ls"],
  };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return config;
  }
  if (typeof raw !== "object" || raw === null) return config;

  const parsed = raw as Record<string, unknown>;
  const leadChoices = Array.isArray(parsed.planner) && parsed.planner.length > 0
    ? parsed.planner
    : Array.isArray(parsed.lead) ? parsed.lead : undefined;
  if (leadChoices && leadChoices.length > 0) {
    config.planner = leadChoices.map((entry, index) => mergeModel(DEFAULT_PLANNER_CHOICES[index] ?? DEFAULT_PLANNER_CHOICES[0], entry));
  }
  if (typeof parsed.roles === "object" && parsed.roles !== null) {
    const roles = parsed.roles as Record<string, unknown>;
    for (const role of Object.keys(config.roles) as WorkerRole[]) {
      config.roles[role] = mergeModel(config.roles[role], roles[role]);
    }
  }
  if (typeof parsed.even === "boolean") config.even = parsed.even;
  if (Array.isArray(parsed.reviewerTools) && parsed.reviewerTools.every((name) => typeof name === "string" && name.trim())) {
    config.reviewerTools = [...new Set(parsed.reviewerTools as string[])];
  }
  return config;
}

export function modelRef(model: { provider: string; modelId: string }): string {
  return `${model.provider}/${model.modelId}`;
}
