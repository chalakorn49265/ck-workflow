#!/usr/bin/env node
// Read the Codex/ChatGPT plan windows from the endpoint the Codex CLI uses.
//
//   GET https://chatgpt.com/backend-api/wham/usage
//   Authorization: Bearer <~/.codex/auth.json tokens.access_token>
//   chatgpt-account-id: <tokens.account_id>
//
// Prints {five, weekly, fiveResetAt, weeklyResetAt, plan, at} on stdout.
// The token is never printed. Exit 0 ok, 2 no credential, 3 auth failed,
// 4 unreachable, 5 unrecognised response.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const AUTH = path.join(os.homedir(), ".codex", "auth.json");

let auth;
try {
  auth = JSON.parse(fs.readFileSync(AUTH, "utf8"));
} catch {
  console.error("no credential: ~/.codex/auth.json is missing or unreadable");
  process.exit(2);
}

const token = auth?.tokens?.access_token;
const account = auth?.tokens?.account_id;
if (!token) {
  console.error("no credential: no tokens.access_token in ~/.codex/auth.json");
  process.exit(2);
}

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: "application/json",
  "User-Agent": "codex-cli",
};
if (account) headers["chatgpt-account-id"] = account;

// Node's fetch ignores HTTP(S)_PROXY. curl is the transport: it honours a proxy passed
// explicitly, the credential arrives on stdin (-K -) and stays out of the process list.
// Candidates are the process proxy environment, optional GPT_USAGE_PROXY, then direct.
// No local port is assumed.
function proxyCandidates() {
  const env =
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy || null;
  const extra = process.env.GPT_USAGE_PROXY || "";
  const list = [];
  if (env) list.push(env);
  if (extra && extra !== env) list.push(extra);
  list.push(null);
  return [...new Set(list)];
}

function curlOnce(url, headers, proxy) {
  const cfg =
    Object.entries(headers)
      .map(([k, v]) => `header = "${k}: ${String(v).replace(/["\\]/g, "")}"`)
      .join("\n") + "\n";
  const args = ["-sS", "--max-time", "20", "--retry", "0"];
  if (proxy) args.push("-x", proxy, "--noproxy", "");
  args.push("-K", "-", url);
  const r = spawnSync("curl", args, { input: cfg, encoding: "utf8" });
  if (r.error) return null;
  if (r.status !== 0) return null;
  return r.stdout;
}

function httpGet(url, headers) {
  for (const proxy of proxyCandidates()) {
    const text = curlOnce(url, headers, proxy);
    if (!text) continue;
    if (/^\s*(401|403)\b/.test(text)) return { status: 401, text };
    return { status: 200, text, via: proxy ? "curl via proxy" : "curl direct" };
  }
  throw new Error("no route: every proxy candidate failed");
}

const res = httpGet("https://chatgpt.com/backend-api/wham/usage", headers);
if (res.status === 401 || res.status === 403) {
  console.error("auth failed; run `codex login`");
  process.exit(3);
}

let body;
try {
  body = JSON.parse(res.text);
} catch {
  console.error(`unrecognised response: ${res.text.slice(0, 160)}`);
  process.exit(5);
}

const buckets = [body?.rate_limit?.primary_window, body?.rate_limit?.secondary_window].filter(Boolean);
if (!buckets.length) {
  console.error("unrecognised response: no rate_limit windows");
  process.exit(5);
}

const pick = (minSec, maxSec) =>
  buckets.find((w) => {
    const s = w?.limit_window_seconds;
    return typeof s === "number" && s >= minSec && s <= maxSec;
  }) ?? null;

const five = pick(0, 6 * 3600) ?? null;
const week = pick(2 * 24 * 3600, 30 * 24 * 3600) ?? null;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const at = (w) => (w && typeof w.reset_after_seconds === "number" ? Date.now() + w.reset_after_seconds * 1000 : null);

const out = {
  at: Date.now(),
  five: num(five?.used_percent),
  weekly: num(week?.used_percent),
  fiveResetAt: at(five),
  weeklyResetAt: at(week),
  plan: typeof body?.plan_type === "string" ? body.plan_type : null,
  via: res.via,
  source: "chatgpt wham/usage",
};

process.stdout.write(JSON.stringify(out) + "\n");
