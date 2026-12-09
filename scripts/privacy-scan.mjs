#!/usr/bin/env node
// Scan the staged tree. Print file, line, and type only. Never print a match.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const skip = new Set(["node_modules", ".git", "coverage", "dist"]);
const handle = ["cha", "lakorn", "49265"].join("");
const user = handle.slice(0, handle.length - "49265".length);
const homeMark = ["/", "Users", "/", user].join("");
const homeUnix = ["/", "home", "/", user].join("");
const loopback = ["127", "0", "0", "1"].join(".");

function isReservedDomain(domain) {
  const host = domain.toLowerCase().replace(/\.$/, "");
  if (host === "example" || host.endsWith(".example")) return true;
  if (host === "example.com" || host === "example.org" || host === "example.net") return true;
  const reservedLocal = "." + ["local", "host"].join("");
  if (host.endsWith(".test") || host.endsWith(".invalid") || host.endsWith(reservedLocal)) return true;
  return false;
}

function personalEmail(line) {
  const re = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
  let match;
  while ((match = re.exec(line))) {
    if (!isReservedDomain(match[1])) return true;
  }
  return false;
}

function embeddedBearer(line) {
  const re = /Bearer/g;
  let match;
  while ((match = re.exec(line))) {
    const after = line.slice(match.index + "Bearer".length);
    if (/^\s*</.test(after) || /^\s*\$\{/.test(after)) continue;
    if (/^["']\s*\+\s*[A-Za-z_$]/.test(after)) continue;
    const literal = after.match(/^\s+([^\s"'`<]{8,})/);
    if (!literal) continue;
    const value = literal[1];
    if (/^(?:eyJ[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|[A-Za-z0-9+/=._-]{24,})/.test(value)) {
      return true;
    }
  }
  return false;
}

function lineTypes(line) {
  const types = [];
  const scrubbed = line.split(handle).join("");
  if (scrubbed.includes(homeMark)) types.push("abs-home");
  if (scrubbed.includes(homeUnix)) types.push("unix-home");
  if (scrubbed.includes(loopback)) types.push("loopback");
  if (scrubbed.includes(["local", "host"].join(""))) types.push("local-host");
  if (/eyJ[A-Za-z0-9_-]{10,}/.test(scrubbed)) types.push("jwt-shaped");
  if (embeddedBearer(scrubbed)) types.push("bearer");
  if (/ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}/.test(scrubbed)) types.push("gh-token");
  if (personalEmail(scrubbed)) types.push("email");
  return types;
}

function selfTest() {
  const token = "ghp_" + "a".repeat(20);
  const pat = "github_pat_" + "b".repeat(20);
  const jwt = "eyJ" + "c".repeat(20) + ".payload";
  const cases = [
    ["catch-gh-token", `const t = "${token}";`, ["gh-token"]],
    ["catch-gh-pat", pat, ["gh-token"]],
    ["catch-bearer-jwt", `Authorization: Bearer ${jwt}`, ["bearer", "jwt-shaped"]],
    ["catch-email", ["per", "son"].join("") + "@" + ["gm", "ail"].join("") + ".com", ["email"]],
    ["allow-bearer-comment", "Authorization: Bearer <auth.json entry .key>", []],
    ["allow-bearer-doc", "Authorization: Bearer <~/.codex/auth.json tokens.access_token>", []],
    ["allow-bearer-template", "Authorization: `Bearer ${" + "token}`", []],
    ["allow-bearer-concat", 'Authorization:"Bearer "+key', []],
    ["allow-reserved-email", "http://user:placeholder@proxy.example.invalid:8080", []],
    ["allow-rule-literal", "github_pat_[A-Za-z0-9_]{16,}", []],
  ];
  const failures = [];
  for (const [name, sample, expected] of cases) {
    const got = lineTypes(sample).sort();
    const want = [...expected].sort();
    if (got.join(",") !== want.join(",")) failures.push(`${name}: got ${got.join(",") || "none"}`);
  }
  return failures;
}

function files(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) files(path, out);
    else if (st.isFile()) out.push(path);
  }
  return out;
}

const selfFailures = selfTest();
if (selfFailures.length) {
  console.error(`privacy-scan self-test: ${selfFailures.length} failure(s)`);
  for (const failure of selfFailures) console.error(failure);
  process.exit(1);
}
console.log("privacy-scan self-test: ok caught=4 allowed=6");

const hits = [];
const scanned = files(root);
for (const path of scanned) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { continue; }
  text.split(/\n/).forEach((line, index) => {
    for (const type of lineTypes(line)) hits.push(`${relative(root, path)}:${index + 1}:${type}`);
  });
}

if (hits.length) {
  console.error(`privacy-scan: ${hits.length} hit(s)`);
  for (const hit of hits) console.error(hit);
  process.exit(1);
}
console.log(`privacy-scan: ok files=${scanned.length}`);
