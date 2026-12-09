import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { grokFetchPath, safeHelperName } from "./paths.js";

const home = "/herdr-app-home";
assert.equal(grokFetchPath(home), `${home}/mods/model-usage/grok-fetch.mjs`);
assert.equal(grokFetchPath(home, "nested/helper.mjs"), `${home}/mods/model-usage/nested/helper.mjs`);
assert.equal(safeHelperName("/tmp/fetch.mjs"), "grok-fetch.mjs");
assert.equal(safeHelperName("../fetch.mjs"), "grok-fetch.mjs");
assert.equal(safeHelperName("C:/fetch.mjs"), "grok-fetch.mjs");
assert.equal(grokFetchPath(home, "/tmp/fetch.mjs"), `${home}/mods/model-usage/grok-fetch.mjs`);

const main = readFileSync(new URL("./main.js", import.meta.url), "utf8");
assert.match(main, /grokFetchPath/);
assert.doesNotMatch(main, /pi-grok-usage/);
assert.doesNotMatch(main, /\/Users\//);

const helper = JSON.parse(readFileSync(new URL("../../config/examples/helper.json", import.meta.url), "utf8"));
assert.equal(helper.grokFetch, "grok-fetch.mjs");
assert.equal(helper.grokFetch.startsWith("/"), false);

console.log("portable path tests ok");
