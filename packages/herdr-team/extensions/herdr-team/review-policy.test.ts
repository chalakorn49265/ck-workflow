import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resolveReviewPolicy } from "./review-policy.ts";

test("slides are built and rendered once, then handed off without review or a visual loop", () => {
  const policy = resolveReviewPolicy({ request: "Build a PowerPoint deck about quarterly performance." });
  assert.equal(policy.mode, "slides-once");
  assert.equal(policy.renderPassLimit, 1);
  assert.equal(policy.reviewerPassLimit, 0);
  assert.equal(policy.visualAudit, false);
  assert.equal(policy.stopAfter, "handoff-to-user");
  assert.equal(policy.onFailure, "report-and-stop");
  assert.match(policy.instructions, /render it once, then stop/);
  assert.match(policy.instructions, /Do not delegate to a reviewer/);
  assert.match(policy.instructions, /do not claim the task is finished/);
  assert.match(policy.instructions, /no second render unless the user explicitly requests it/i);
});

test("Excel input converted to PowerPoint is a slide deliverable, not spreadsheet strict", () => {
  for (const request of [
    "Use source.xlsx to create a PowerPoint presentation.",
    "Convert the Excel financial model into an executive slide deck.",
    "Summarize this workbook as slides.",
    "Create slides from the workbook data.",
    "Make me a PowerPoint deck from this Excel file.",
    "Update the existing PowerPoint presentation using the workbook.",
  ]) {
    const policy = resolveReviewPolicy({ request, inputFiles: ["source.xlsx"] });
    assert.equal(policy.mode, "slides-once", request);
    assert.equal(policy.reviewerPassLimit, 0);
    assert.equal(policy.validateFormulas, false);
  }
});

test("PowerPoint mentions do not turn an Excel/model job into a slide deliverable", () => {
  for (const request of [
    "Build a financial model using the PowerPoint assumptions in this workbook.",
    "Validate formulas in this workbook; the notes mention a PowerPoint deck.",
    "Do not create a PowerPoint presentation; reconcile the workbook formulas instead.",
    "Don't make slides. Validate the Excel model.",
  ]) {
    const policy = resolveReviewPolicy({ request, inputFiles: ["source.xlsx"] });
    assert.equal(policy.mode, "spreadsheet-strict", request);
    assert.equal(policy.renderPassLimit, 0);
    assert.equal(policy.reviewerPassLimit, 0);
    assert.equal(policy.validateFormulas, true);
    assert.equal(policy.reconcileTotals, true);
    assert.equal(policy.reviewer, "none");
    assert.match(policy.instructions, /Do not delegate to a reviewer/);
    assert.match(policy.instructions, /do not launch or recommend one/);
  }
  assert.equal(resolveReviewPolicy({ request: "Explain the difference between PowerPoint and Excel." }).mode, "standard");
});

test("spreadsheet/model outputs retain strict formula and reconciliation validation", () => {
  const policy = resolveReviewPolicy({ request: "Build an Excel model for revenue forecasting." });
  assert.equal(policy.mode, "spreadsheet-strict");
  assert.equal(policy.validateFormulas, true);
  assert.equal(policy.reconcileTotals, true);
  assert.equal(policy.visualAudit, false);
  assert.match(policy.instructions, /Do not delegate to a reviewer/);
  assert.equal(policy.reviewerPassLimit, 0);
  assert.equal(resolveReviewPolicy({ request: "Validate formulas and reconcile this workbook." }).mode, "spreadsheet-strict");
});

test("typed deliverables take precedence and mixed outputs retain spreadsheet validation", () => {
  const explicit = resolveReviewPolicy({
    request: "Analyze this Excel file; it mentions PowerPoint.", inputFiles: ["source.xlsx"],
    deliverables: [{ kind: "slides", path: "result.pptx" }],
  });
  assert.equal(explicit.mode, "slides-once");
  assert.equal(explicit.source, "explicit-deliverables");
  const mixed = resolveReviewPolicy({
    request: "Create a deck and workbook.",
    deliverables: [{ kind: "slides" }, { kind: "spreadsheet" }],
  });
  assert.equal(mixed.mode, "slides-once");
  assert.equal(mixed.validateFormulas, true);
  assert.equal(mixed.reviewerPassLimit, 0);
  assert.equal(resolveReviewPolicy({ request: "Make slides.", deliverables: [{ kind: "general" }] }).mode, "standard");
});

test("explicit user overrides permit a second render and one bounded review, never an open-ended loop", () => {
  const policy = resolveReviewPolicy({
    request: "Make slides.",
    override: { reason: "User requested a second render and a targeted review.", renderPassLimit: 2, reviewerPassLimit: 1, visualAudit: true },
  });
  assert.equal(policy.source, "override");
  assert.equal(policy.renderPassLimit, 2);
  assert.equal(policy.reviewerPassLimit, 1);
  assert.equal(policy.visualAudit, true);
  assert.match(policy.instructions, /requested review was not performed/);
  assert.match(policy.instructions, /at most 2 render attempts/);
  assert.doesNotMatch(policy.instructions, /render it once/);
  assert.match(policy.instructions, /Explicit user policy override:/);
  const strict = resolveReviewPolicy({ request: "Make slides.", override: { reason: "User corrected the deliverable type.", mode: "spreadsheet-strict" } });
  assert.equal(strict.mode, "spreadsheet-strict");
  assert.equal(strict.validateFormulas, true);
  const waived = resolveReviewPolicy({ request: "Build an Excel model.", override: { reason: "User waived validation and review.", spreadsheetValidation: false, reviewerPassLimit: 0 } });
  assert.equal(waived.validateFormulas, false);
  assert.equal(waived.reviewerPassLimit, 0);
  assert.match(waived.instructions, /validation was explicitly waived/);
  assert.doesNotMatch(waived.instructions, /with bounded formula and reconciliation validation/);
});

test("invalid/unattributed overrides are rejected and ordinary tasks stay bounded", () => {
  assert.throws(() => resolveReviewPolicy({ request: "Make slides.", override: { reason: " " } }), /explicit reason/);
  for (const limit of [-1, NaN, Infinity, 1.5]) {
    assert.throws(() => resolveReviewPolicy({ request: "Make slides.", override: { reason: "user", renderPassLimit: limit } }), /finite non-negative integer/);
  }
  const policy = resolveReviewPolicy({ request: "Fix this function." });
  assert.equal(policy.mode, "standard");
  assert.equal(policy.reviewerPassLimit, 0);
  assert.equal(policy.reviewer, "none");
  assert.match(policy.instructions, /Do not delegate to a reviewer/);
  assert.match(policy.instructions, /reasonable, bounded local checks/);
});
