import assert from "node:assert/strict";
import {
  interpretBillingResponse,
  parseBillingBody,
  mergeFailure,
  expiryMsFromCredential,
} from "./fetch.mjs";

const pool = {
  creditUsagePercent: 35,
  productUsage: [
    { product: "GrokBot", usagePercent: 19 },
    { product: "Api", usagePercent: 16 },
  ],
  currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-12-12T14:37:15.827Z" },
};

const parsed = parseBillingBody(pool);
assert.equal(parsed.weekPct, 35);
assert.notEqual(parsed.weekPct, 19);
assert.deepEqual(parsed.products.map((p) => p.pct), [19, 16]);

const wrapped = interpretBillingResponse(200, JSON.stringify({ config: pool }));
assert.equal(wrapped.kind, "ok");
assert.equal(wrapped.weekPct, 35);

const auth = interpretBillingResponse(401, JSON.stringify({ error: "expired token body that must not become a percent" }));
assert.equal(auth.kind, "auth");
assert.equal(auth.weekPct, undefined);

const holes = parseBillingBody({
  productUsage: [{ product: "GrokBot" }, { product: "Api", usagePercent: "16" }],
});
assert.equal(holes, null);

const outOfRange = parseBillingBody({ creditUsagePercent: 150 });
assert.equal(outOfRange, null);
assert.equal(parseBillingBody({ creditUsagePercent: 0 })?.weekPct, 0);

const kept = mergeFailure(
  { at: 1796737456935, weekPct: 35, resetsAt: 1797086235827, source: "grok auth.json" },
  { at: 1796780000000, code: "auth", message: "credential expired" },
);
assert.equal(kept.weekPct, 35);
assert.equal(kept.status, "stale");
assert.notEqual(kept.weekPct, 0);

const none = mergeFailure(null, { at: 1, code: "unreachable", message: "unreachable" });
assert.equal(none.weekPct, null);
assert.equal(none.status, "unknown");
assert.notEqual(none.weekPct, 0);

const expired = expiryMsFromCredential({
  token: "not-a-jwt",
  entry: { expires_at: "2026-12-08T13:56:22.690Z" },
});
assert.equal(expired < Date.parse("2026-12-09T02:55:00.000Z"), true);

console.log("fetch tests ok");
