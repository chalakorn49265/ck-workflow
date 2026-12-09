/** Pure policy selection: no delegation, rendering, or Pi callbacks are performed here. */
export type ReviewDeliverableKind = "slides" | "spreadsheet" | "general";
export type ReviewMode = "slides-once" | "spreadsheet-strict" | "standard";

export interface ReviewPolicyOverride {
  /** Record the user's explicit instruction; do not invent an override automatically. */
  reason: string;
  mode?: ReviewMode;
  renderPassLimit?: number;
  reviewerPassLimit?: 0 | 1;
  visualAudit?: boolean;
  spreadsheetValidation?: boolean;
}

export interface ReviewPolicyInput {
  request: string;
  inputFiles?: readonly string[];
  /** Explicit output types take precedence over inference from prose or input filenames. */
  deliverables?: readonly { kind: ReviewDeliverableKind; path?: string }[];
  override?: ReviewPolicyOverride;
}

export interface ReviewPolicy {
  mode: ReviewMode;
  source: "explicit-deliverables" | "request" | "default" | "override";
  renderPassLimit: number;
  reviewerPassLimit: 0 | 1;
  reviewer: "none" | "one-targeted-pass-if-appropriate";
  visualAudit: boolean;
  validateFormulas: boolean;
  reconcileTotals: boolean;
  /** Failures must be reported rather than silently retried or described as finished. */
  onFailure: "report-and-stop";
  stopAfter: "handoff-to-user";
  instructions: string;
}

const SLIDES = String.raw`(?:powerpoint(?:\s+(?:presentation|slides|deck))?|pptx?|slide\s*deck|slides|presentation|deck)\b`;
const SPREADSHEET = String.raw`(?:(?:excel\s+)?(?:workbook|spreadsheet|financial\s+model|cash[- ]flow\s+model)|excel\s+model)\b`;
const MODIFIERS = String.raw`(?:(?:me|us|a|an|the|this|my|our|existing|new|editable|short|brief|client|sales|financial|executive|investor|summary|polished|professional|\d+[- ]slide)\s+){0,5}`;

/** Deliberately recognize output intent, not merely mentions of PowerPoint in an Excel job. */
function requestsOutput(request: string, artifact: string): boolean {
  const patterns = [
    new RegExp(String.raw`\b(?:create|make|build|generate|produce|draft|prepare|design|write|assemble|render|deliver|edit|update|revise)\s+${MODIFIERS}${artifact}`, "gi"),
    new RegExp(String.raw`\b(?:convert|turn|export|transform|summari[sz]e|present)\b[^.!?\n]{0,160}?\b(?:to|into|as)\s+${MODIFIERS}${artifact}`, "gi"),
  ];
  return patterns.some((pattern) => [...request.matchAll(pattern)].some((match) => {
    const prefix = request.slice(Math.max(0, match.index! - 45), match.index);
    return !/\b(?:do\s+not|don't|never|not|without)\s+(?:\w+\s+){0,2}$/i.test(prefix);
  }));
}

/** Returns bounded execution instructions. Explicit override values must come from the user. */
export function resolveReviewPolicy(input: ReviewPolicyInput): ReviewPolicy {
  let mode: ReviewMode = "standard";
  let source: ReviewPolicy["source"] = "default";
  let spreadsheet = false;
  if (input.deliverables?.length) {
    const kinds = input.deliverables.map((item) => item.kind);
    spreadsheet = kinds.includes("spreadsheet");
    mode = kinds.includes("slides") ? "slides-once" : spreadsheet ? "spreadsheet-strict" : "standard";
    source = "explicit-deliverables";
  } else if (requestsOutput(input.request, SLIDES)) {
    mode = "slides-once";
    spreadsheet = requestsOutput(input.request, SPREADSHEET);
    source = "request";
  } else if (requestsOutput(input.request, SPREADSHEET) ||
    /\b(?:validate|check|audit|reconcile|review|fix|repair|calculate)\b[^.!?\n]{0,100}\b(?:spreadsheet|workbook|excel\s+model|financial\s+model)\b/i.test(input.request) ||
    (/\b(?:formula\w*|reconcil\w*|financial\s+model|spreadsheet|workbook|excel\s+model)\b/i.test(input.request) &&
      (input.inputFiles?.some((path) => /\.(?:xlsx?|xlsm|xlsb|ods)$/i.test(path)) ?? false))) {
    mode = "spreadsheet-strict";
    spreadsheet = true;
    source = "request";
  }

  const override = input.override;
  if (override) {
    if (!override.reason.trim()) throw new Error("Review policy override requires the user's explicit reason.");
    if (override.mode && !["slides-once", "spreadsheet-strict", "standard"].includes(override.mode)) {
      throw new Error("Invalid review policy mode.");
    }
    if (override.renderPassLimit !== undefined &&
      (!Number.isSafeInteger(override.renderPassLimit) || override.renderPassLimit < 0)) {
      throw new Error("Render pass limit must be a finite non-negative integer.");
    }
    if (override.reviewerPassLimit !== undefined && ![0, 1].includes(override.reviewerPassLimit)) {
      throw new Error("Review is limited to zero or one targeted reviewer pass.");
    }
    mode = override.mode ?? mode;
    if (override.mode) spreadsheet = mode === "spreadsheet-strict";
    source = "override";
  }

  const renderPassLimit = override?.renderPassLimit ?? (mode === "slides-once" ? 1 : 0);
  // No reviewer pane exists. A numeric override records the request; it does not recommend a launch.
  const reviewerPassLimit = override?.reviewerPassLimit ?? 0;
  const validateSpreadsheet = override?.spreadsheetValidation ?? spreadsheet;
  const visualAudit = override?.visualAudit ?? false;
  const instructions = [
    mode === "slides-once"
      ? "Build the requested PowerPoint/slides/deck, render it once, then stop and hand the output to the user."
      : mode === "spreadsheet-strict"
        ? validateSpreadsheet
          ? "Complete the spreadsheet/model with bounded formula and reconciliation validation."
          : "Complete the spreadsheet/model; spreadsheet validation was explicitly waived by the user."
        : "Complete the task with reasonable, bounded local checks; do not start an automatic review loop.",
    renderPassLimit === 1
      ? "At most one render attempt; no second render unless the user explicitly requests it."
      : `Render attempt limit: ${renderPassLimit}; do not retry beyond this explicit budget.`,
    reviewerPassLimit === 0
      ? "Do not delegate to a reviewer. This team has no reviewer; do not launch or recommend one."
      : "A reviewer pass was explicitly requested, but this team has no reviewer. Do not launch or delegate one; report that the requested review was not performed.",
    visualAudit
      ? "One bounded visual audit is explicitly permitted; no visual audit/check loop."
      : "No visual audit or visual audit/check loop.",
    validateSpreadsheet
      ? "Validate formulas and reconcile totals against source data; report discrepancies."
      : "No additional spreadsheet validation is required by this policy.",
    "If building, rendering, or validation fails, report the failure and stop; do not claim the task is finished.",
    "Hand over artifacts and any limitations to the user; do not continue checking after handoff.",
    ...(override ? [`Explicit user policy override: ${override.reason}`] : []),
  ];
  // Replace the default slide sentence when the user explicitly changes the render budget.
  if (mode === "slides-once" && renderPassLimit !== 1) {
    instructions[0] = `Build the requested PowerPoint/slides/deck, use at most ${renderPassLimit} render attempts, then stop and hand it to the user.`;
  }
  return {
    mode, source, renderPassLimit, reviewerPassLimit,
    reviewer: "none",
    visualAudit, validateFormulas: validateSpreadsheet, reconcileTotals: validateSpreadsheet,
    onFailure: "report-and-stop", stopAfter: "handoff-to-user", instructions: instructions.join("\n"),
  };
}
