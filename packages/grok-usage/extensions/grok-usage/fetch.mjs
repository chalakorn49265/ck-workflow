#!/usr/bin/env node
// Read the Grok subscription's weekly pool from the same billing backend the
// official Grok CLI uses for its /usage command.
//
//   GET https://cli-chat-proxy.grok.com/v1/billing?format=credits
//   Authorization: Bearer <auth.json entry .key>
//   X-XAI-Token-Auth: xai-grok-cli
//
// Credential: GROK_OAUTH_TOKEN, else ~/.grok/auth.json (written by `grok login`).
// The token is never printed. Writes ~/.cache/grok-usage/usage.json and prints
// the same JSON on success. Exit: 0 ok, 2 no credential, 3 auth failed,
// 4 unreachable, 5 unrecognised response. A failure never writes a fake 0%
// pool reading; the last authoritative cache is kept and marked stale.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const HOME = os.homedir();
const AUTH = path.join(HOME, ".grok", "auth.json");
const CACHE_DIR = path.join(HOME, ".cache", "grok-usage");
const CACHE = path.join(CACHE_DIR, "usage.json");
const UA = "grok/1.0.106";
const BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const HTTP_MARKER = "\n__GROK_HTTP__";

export function expiryMsFromJwt(token) {
  if (typeof token !== "string") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export function expiryMsFromCredential(credential) {
  const entry = credential?.entry;
  if (entry && typeof entry.expires_at === "string") {
    const parsed = Date.parse(entry.expires_at);
    if (Number.isFinite(parsed)) return parsed;
  }
  return expiryMsFromJwt(credential?.token);
}

export function parseBillingBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const cfg = body.config && typeof body.config === "object" && !Array.isArray(body.config) ? body.config : body;
  const pct = cfg.creditUsagePercent;
  // Only the billing field the Grok CLI names as the pool. Missing product
  // percents must not become 0, and a percent outside 0..100 is not clamped
  // into a fake in-range reading.
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  const period = cfg.currentPeriod && typeof cfg.currentPeriod === "object" ? cfg.currentPeriod : {};
  const end = typeof period.end === "string" ? Date.parse(period.end) : NaN;
  const products = Array.isArray(cfg.productUsage)
    ? cfg.productUsage.flatMap((p) => {
        if (!p || typeof p.product !== "string" || !p.product || p.product.length > 80 || /[\r\n]/.test(p.product)) return [];
        if (typeof p.usagePercent !== "number" || !Number.isFinite(p.usagePercent)) return [];
        return [{ product: p.product, pct: p.usagePercent }];
      })
    : [];
  return {
    weekPct: pct,
    resetsAt: Number.isFinite(end) ? end : null,
    periodType: typeof period.type === "string" ? period.type : null,
    products,
  };
}

export function interpretBillingResponse(http, text) {
  if (http === 401 || http === 403) return { kind: "auth" };
  if (!Number.isInteger(http) || http < 200 || http >= 300) return { kind: "unrecognised" };
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "unrecognised" };
  }
  const parsed = parseBillingBody(body);
  if (!parsed) return { kind: "unrecognised" };
  return { kind: "ok", ...parsed };
}

export function mergeFailure(prev, error) {
  const pct = prev?.weekPct;
  const at = prev?.at;
  const keep =
    prev &&
    typeof pct === "number" &&
    Number.isFinite(pct) &&
    pct >= 0 &&
    pct <= 100 &&
    typeof at === "number" &&
    Number.isFinite(at);
  if (!keep) {
    return {
      at: null,
      weekPct: null,
      resetsAt: null,
      periodType: null,
      products: [],
      plan: null,
      via: null,
      source: null,
      error,
      status: "unknown",
    };
  }
  return { ...prev, error, status: "stale" };
}

function loadCredential() {
  const env = process.env.GROK_OAUTH_TOKEN;
  if (env && env.trim()) return { token: env.trim(), source: "GROK_OAUTH_TOKEN", entry: null };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(AUTH, "utf8"));
  } catch {
    return null;
  }
  const entries = Object.entries(raw ?? {});
  const withKey = entries.filter(([, v]) => v && typeof v.key === "string" && v.key.length > 40);
  if (!withKey.length) return null;
  const scoped = withKey.find(([k]) => k.includes("auth.x.ai")) ?? withKey[0];
  return { token: scoped[1].key, source: "grok auth.json", entry: scoped[1] };
}

// Node's fetch ignores HTTP(S)_PROXY. curl is the transport: it honours a proxy passed
// explicitly, the credential arrives on stdin (-K -) and stays out of the process list.
// Candidates are the process proxy environment, optional GROK_USAGE_PROXY, then direct.
// No local port is assumed.
function proxyCandidates() {
  const env =
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy || null;
  const extra = process.env.GROK_USAGE_PROXY || "";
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
  const args = ["-sS", "--max-time", "20", "--retry", "0", "-w", `${HTTP_MARKER}%{http_code}`];
  if (proxy) args.push("-x", proxy, "--noproxy", "");
  args.push("-K", "-", url);
  const r = spawnSync("curl", args, { input: cfg, encoding: "utf8" });
  if (r.error || r.status !== 0 || typeof r.stdout !== "string") return null;
  const idx = r.stdout.lastIndexOf(HTTP_MARKER);
  if (idx < 0) return null;
  const http = Number(r.stdout.slice(idx + HTTP_MARKER.length).trim());
  if (!Number.isInteger(http)) return null;
  return { http, text: r.stdout.slice(0, idx) };
}

function httpGet(url, headers) {
  for (const proxy of proxyCandidates()) {
    const got = curlOnce(url, headers, proxy);
    if (!got) continue;
    return { ...got, via: proxy ? "curl via proxy" : "curl direct" };
  }
  throw new Error("no route: every proxy candidate failed");
}

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE, "utf8"));
  } catch {
    return null;
  }
}

function writeCache(obj) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = `${CACHE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`, "utf8");
  fs.renameSync(tmp, CACHE);
}

function fail(code, message, exitCode) {
  writeCache(mergeFailure(readCache(), { at: Date.now(), code, message }));
  console.error(message);
  process.exit(exitCode);
}

async function main() {
  const credential = loadCredential();
  if (!credential) fail("no-credential", "no credential: run `grok login`, or set GROK_OAUTH_TOKEN", 2);

  const expires = expiryMsFromCredential(credential);
  if (expires != null && expires <= Date.now()) {
    fail("auth", "auth failed: credential expired", 3);
  }

  const headers = {
    Authorization: `Bearer ${credential.token}`,
    "X-XAI-Token-Auth": "xai-grok-cli",
    Accept: "application/json",
    "User-Agent": UA,
  };

  let res;
  try {
    res = httpGet(BILLING_URL, headers);
  } catch (e) {
    fail("unreachable", `unreachable: ${e.message}`, 4);
  }

  const interpreted = interpretBillingResponse(res.http, res.text);
  if (interpreted.kind === "auth") fail("auth", `auth failed (${res.http}); re-run \`grok login\``, 3);
  if (interpreted.kind !== "ok") fail("unrecognised", `unrecognised response (${res.http})`, 5);

  // The plan label lives in a companion endpoint; it is decoration, so failure is silent.
  // Not called when billing itself failed.
  let plan = null;
  try {
    const s = httpGet("https://cli-chat-proxy.grok.com/v1/settings", headers);
    if (s.http === 200 && s.text) {
      const j = JSON.parse(s.text);
      const label = j?.config?.plan ?? j?.plan ?? j?.config?.subscriptionTier ?? null;
      plan = typeof label === "string" && label.length <= 40 ? label : null;
    }
  } catch {}

  const out = {
    at: Date.now(),
    weekPct: interpreted.weekPct,
    resetsAt: interpreted.resetsAt,
    periodType: interpreted.periodType,
    products: interpreted.products,
    plan,
    via: res.via,
    source: credential.source,
    status: "ok",
  };

  writeCache(out);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function invokedDirectly() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return import.meta.url === pathToFileURL(argv1).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  await main();
}
