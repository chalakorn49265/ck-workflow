import assert from "node:assert/strict";
import { presentGrok, GROK_FRESH_MS } from "./grok-status.js";

const at = 1796737456935;
const reading = {
  at,
  weekPct: 35,
  resetsAt: 1797086235827,
  periodType: "USAGE_PERIOD_TYPE_WEEKLY",
  products: [
    { product: "GrokBot", pct: 19 },
    { product: "Api", pct: 16 },
  ],
  source: "grok auth.json",
  via: "curl via proxy",
};

const staleNow = at + 788 * 60_000;
const auth = { code: "auth" };

const stale = presentGrok({ reading, failure: auth, now: staleNow });
assert.equal(stale.state, "stale");
assert.equal(stale.value, "~35%");
assert.equal(stale.used, null);
assert.equal(stale.fill, false);
assert.match(stale.tip, /not a live reading/);
assert.match(stale.tip, /35% used/);
assert.match(stale.tip, /auth failed or credential expired/);
assert.match(stale.tip, /creditUsagePercent/);
assert.doesNotMatch(stale.tip, /busiest|local tokens this week|0% used/);

const unknown = presentGrok({ reading: null, failure: { code: "unreachable" }, now: staleNow });
assert.equal(unknown.state, "unknown");
assert.equal(unknown.value, "—");
assert.equal(unknown.used, null);
assert.equal(unknown.fill, false);
assert.match(unknown.tip, /unknown/);
assert.match(unknown.tip, /not 0% used/);
assert.match(unknown.tip, /billing service unreachable/);
assert.doesNotMatch(unknown.value, /0%/);

const dropped = presentGrok({
  reading: { weekPct: 0, at: null },
  failure: { code: "unrecognised" },
  now: staleNow,
});
assert.equal(dropped.state, "unknown");
assert.equal(dropped.used, null);
assert.notEqual(dropped.value, "0%");

const live = presentGrok({ reading, failure: null, now: at + 60_000 });
assert.equal(live.state, "live");
assert.equal(live.value, "35%");
assert.equal(live.used, 35);
assert.equal(live.fill, "exact");
assert.match(live.tip, /live/);
assert.match(live.tip, /65% left/);
assert.match(live.tip, /resets in/);
assert.doesNotMatch(live.tip, /not a live reading/);

const agedOut = presentGrok({ reading, failure: null, now: at + GROK_FRESH_MS });
assert.equal(agedOut.state, "stale");
assert.equal(agedOut.fill, false);
assert.equal(agedOut.used, null);

const localRatio = 80;
assert.notEqual(stale.used, localRatio);
assert.notEqual(unknown.used, 0);

console.log("grok-status tests ok");
