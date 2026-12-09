import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveReviewPolicy, type ReviewMode, type ReviewPolicy, type ReviewPolicyOverride } from "./review-policy";
import { statePath } from "./state";

export type ReviewSelection = "auto" | ReviewMode;
export const REVIEW_CONTEXT_TYPE = "herdr-review-context";
export interface WorkPolicy { workId: string; request: string; policy: ReviewPolicy }
type Preferences = Record<string, ReviewPolicyOverride>;
export function isReviewSelection(value: unknown): value is ReviewSelection {
  return ["auto", "slides-once", "spreadsheet-strict", "standard"].includes(String(value));
}
const preferencePath = () => join(dirname(statePath()), "review-preferences.json");
function preferences(): Preferences {
  const path = preferencePath();
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid review preferences; refusing to guess a policy.");
  return parsed;
}
const projectKey = (ctx: ExtensionContext) => `project:${resolve(ctx.cwd)}`;
const sessionKey = (ctx: ExtensionContext) => `session:${ctx.sessionManager.getSessionId()}`;

/** Only actual user text is inspected; model-generated subtask scopes cannot authorize extra review. */
function userOverride(request: string): ReviewPolicyOverride | undefined {
  const positive = request.replace(/\b(?:do not|don't|never|without)\s+(?:\w+\s+){0,2}(?:review|audit|check|render|rerender)\b[^.!?\n]*/gi, "");
  const review = /\b(?:review|audit)\s+(?:the\s+|my\s+|these\s+|this\s+)?(?:slides|deck|presentation|powerpoint|pptx)\b/i.test(positive);
  const visual = /\b(?:visual audit|visually (?:review|check)|review (?:the )?(?:slide|deck) (?:layout|visuals))\b/i.test(positive);
  const extraRender = /\b(?:render|re-render|rerender)\b[^.!?\n]{0,35}\b(?:again|twice|second|2 times)\b|\b(?:second|another)\s+render\b/i.test(positive);
  if (!review && !visual && !extraRender) return undefined;
  return { reason: request, ...(review || visual ? { reviewerPassLimit: 1 as const } : {}),
    ...(visual ? { visualAudit: true } : {}), ...(extraRender ? { renderPassLimit: 2 } : {}) };
}

function current(ctx: ExtensionContext): WorkPolicy | undefined {
  const entries = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: string; customType?: string; data?: WorkPolicy };
    if (entry.type === "custom" && entry.customType === REVIEW_CONTEXT_TYPE && entry.data?.policy) return entry.data;
  }
  return undefined;
}

export function createPolicyContext(pi: ExtensionAPI) {
  const memory = new Map<string, WorkPolicy>();
  const get = (ctx: ExtensionContext) => memory.get(sessionKey(ctx)) ?? current(ctx);
  const store = (ctx: ExtensionContext, work: WorkPolicy) => {
    memory.set(sessionKey(ctx), work);
    pi.appendEntry(REVIEW_CONTEXT_TYPE, work);
    return work;
  };
  return {
    get(ctx: ExtensionContext): WorkPolicy {
      return get(ctx) ?? { workId: ctx.sessionManager.getSessionId(), request: "", policy: resolveReviewPolicy({ request: "", override: preferences()[sessionKey(ctx)] ?? preferences()[projectKey(ctx)] }) };
    },
    userPrompt(ctx: ExtensionContext, request: string): WorkPolicy {
      const previous = get(ctx);
      const inferred = resolveReviewPolicy({ request });
      const explicit = userOverride(request);
      // Unclassified refinements ("shorten slide 2", "use a blue theme") are the
      // SAME deliverable/work budget. Only a clear new output request or explicit
      // user override changes it; otherwise a deck could silently gain review passes.
      if (previous && inferred.source === "default" && !explicit) return store(ctx, previous);
      const prefs = preferences();
      // A specific output request outranks a project/session default. A follow-up explicit
      // render/review request inherits the current root output instead of reclassifying it.
      const baseRequest = explicit && inferred.source === "default" && previous ? previous.request : request;
      const override = explicit ?? (inferred.source === "default" ? prefs[sessionKey(ctx)] ?? prefs[projectKey(ctx)] : undefined);
      return store(ctx, { workId: explicit && previous ? previous.workId : randomUUID(), request: baseRequest,
        policy: resolveReviewPolicy({ request: baseRequest, override }) });
    },
    setOverride(ctx: ExtensionContext, mode: ReviewSelection, reason: string, project = false): WorkPolicy {
      const prefs = preferences();
      const key = project ? projectKey(ctx) : sessionKey(ctx);
      if (mode === "auto") delete prefs[key];
      else prefs[key] = { mode, reason: reason || `User selected ${mode} using /herdr-review.` };
      const path = preferencePath(); mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(prefs, null, 2), { mode: 0o600 }); renameSync(temporary, path);
      const previous = get(ctx);
      return store(ctx, { workId: previous?.workId ?? randomUUID(), request: previous?.request ?? "",
        policy: resolveReviewPolicy({ request: previous?.request ?? "", override: prefs[sessionKey(ctx)] ?? prefs[projectKey(ctx)] }) });
    },
    forTask(ctx: ExtensionContext, scope: string, mode: ReviewSelection = "auto"): WorkPolicy {
      const root = this.get(ctx);
      if (root.request || root.policy.source === "override") {
        // A spreadsheet preparation subtask of a slide job retains ZERO reviewers. Keep
        // formula/reconciliation work useful without turning input preparation into an audit.
        const spreadsheet = mode === "spreadsheet-strict" || resolveReviewPolicy({ request: scope }).validateFormulas;
        return { ...root, policy: spreadsheet && !root.policy.validateFormulas ? {
          ...root.policy, validateFormulas: true, reconcileTotals: true,
          instructions: `${root.policy.instructions}\nFor this spreadsheet subtask, validate formulas and reconcile source totals once; no additional reviewer or render budget.`,
        } : root.policy };
      }
      const inferred = resolveReviewPolicy({ request: scope });
      // Classification may tighten a slide budget, never relax it into standard review.
      return { ...root, policy: mode === "auto" || inferred.mode === "slides-once" ? inferred : resolveReviewPolicy({ request: scope,
        override: { mode, reason: "Task output classification; this does not authorize extra passes beyond the root policy." } }) };
    },
  };
}
