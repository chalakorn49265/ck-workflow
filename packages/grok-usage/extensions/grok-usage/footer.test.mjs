import assert from "node:assert/strict";
import { formatGrokFooter } from "./index.js";

const now = 1796784742000;
const live = formatGrokFooter({ weekPct: 35, resetsAt: 1797086235827 }, now);
assert.match(live, /^Grok 35%/);
assert.doesNotMatch(live, /stale|unknown/);

const stale = formatGrokFooter({ weekPct: 35, resetsAt: 1797086235827, error: "auth failed: credential expired" }, now);
assert.match(stale, /35% stale/);
assert.match(stale, /credential expired/);
assert.doesNotMatch(stale, /^Grok 35% ·/);

const unknown = formatGrokFooter({ error: "unreachable: no route: every proxy candidate failed" }, now);
assert.match(unknown, /^Grok — /);
assert.doesNotMatch(unknown, /0%/);

const dirty = formatGrokFooter({ error: "eyJ" + "a".repeat(20) + ".payload" }, now);
assert.equal(dirty, "Grok — usage unknown");

console.log("footer tests ok");
