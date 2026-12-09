// model-usage: three labeled bars in the sidebar, nothing else.
//
//   DeepSeek  the account balance in yuan   (its /user/balance endpoint, read through node; the
//                                            bar is what today's spend took out of it)
//   Grok      the subscription's weekly pool  (the Grok CLI's billing backend, read through
//                                            fetch.mjs. The fill is creditUsagePercent only while
//                                            that reading is fresh. A stale cache stays labeled
//                                            stale; auth, network, and parse failures stay unknown.
//                                            Local session tokens are never drawn as the pool.)
//   GPT       the 5-hour plan window        (the Codex usage endpoint the CLI itself calls, read
//                                            through gpt-fetch.mjs with ~/.codex/auth.json; the
//                                            Codex terminal statusline and a fresh `rate_limits`
//                                            reading in ~/.codex/sessions stand in if that fails)
//
// Claude is never read. Token and cost figures come from pi's session logs (scan.mjs, a child
// process with its own per-file cache); nothing is scanned inside render. Refreshed every minute
// while Herdr is the active app.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, home, appHome, readTextFile, theme, checking, window as app } from "herdr";
import { presentGrok } from "./grok-status.js";
import { grokFetchPath, safeHelperName } from "./paths.js";

const SCAN = () => `${appHome()}/mods/model-usage/scan.mjs`;
const AUTH = () => `${home()}/.pi/agent/auth.json`;
const CODEX_SESSIONS = () => `${home()}/.codex/sessions`;
const HC_FALLBACK = () => `${home()}/.local/bin/hc`;
const SCAN_TIMEOUT = 180_000;
const EVERY = 60_000;
const USD_CNY = 7.2;
const CODEX_FRESH = 6 * 3600_000;
let grokHelper = "grok-fetch.mjs";
const GROK_FETCH = () => grokFetchPath(appHome(), grokHelper);
async function loadGrokHelper() {
  try {
    const text = await readTextFile(`${appHome()}/mods/model-usage/helper.json`);
    if (!text) return;
    const parsed = JSON.parse(text);
    grokHelper = safeHelperName(parsed && parsed.grokFetch);
  } catch {
    grokHelper = "grok-fetch.mjs";
  }
}
const GROK_CACHE = () => `${home()}/.cache/grok-usage/usage.json`;
const GROK_EVERY = 5 * 60_000;
const GPT_FETCH = () => `${appHome()}/mods/model-usage/gpt-fetch.mjs`;
const GPT_EVERY = 5 * 60_000;
const GPT_FRESH = 20 * 60_000;
const CODEX_READ = `cd "$1" 2>/dev/null || exit 0
set --
for d in $(ls -d [0-9]*/[0-9]*/[0-9]* 2>/dev/null | sort | tail -n 12); do
  for f in "$d"/*.jsonl; do [ -f "$f" ] && set -- "$@" "$f"; done
done
[ $# -gt 0 ] || exit 0
ls -1t "$@" | head -n 30 | while read -r f; do
  tail -c 524288 "$f" | grep '"rate_limits":{' | tail -n 2
done
`;
// The balance is fetched in a child process: the app's own TLS store rejects the reading (the
// machine's clock sits past the certificate's validity), while node's does not.
const BALANCE_JS = `const fs=require("fs"),https=require("https");
const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const key=a&&a.deepseek&&a.deepseek.key;if(!key){process.exit(2)}
https.get("https://api.deepseek.com/user/balance",{headers:{Authorization:"Bearer "+key}},r=>{
  let s="";r.on("data",c=>s+=c);r.on("end",()=>process.stdout.write(s));
}).on("error",e=>{process.stderr.write(String(e.message));process.exit(1)});`;

const dayKey = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const isDeepSeek = (p) => p === "deepseek";

function tokens(days, has) {
  let t = 0;
  for (const provs of Object.values(days)) {
    for (const [prov, models] of Object.entries(provs)) {
      if (!has(prov)) continue;
      for (const r of Object.values(models)) t += r.tok ?? 0;
    }
  }
  return t;
}
function cost(days, has) {
  let c = 0;
  for (const provs of Object.values(days)) {
    for (const [prov, models] of Object.entries(provs)) {
      if (!has(prov)) continue;
      for (const r of Object.values(models)) c += r.cost ?? 0;
    }
  }
  return c;
}
function compact(n) {
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 2)}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(n));
}
const cny = (usd) => usd * USD_CNY;
function dur(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}
function findRateLimits(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return null;
  if (node.primary || node.secondary) return node;
  for (const v of Object.values(node)) {
    const r = findRateLimits(v, depth + 1);
    if (r) return r;
  }
  return null;
}

export default class ModelUsage extends View {
  init(_props, cx) {
    this.scan = null;
    this.balance = null;   // {total, symbol, at, ok}
    this.plan = null;      // {five, weekly, left, at, source}
    this.grok = null;      // last authoritative billing reading, if any
    this.grokFailure = null; // why the latest fetch is not a live reading
    this.grokAt = 0;       // last fetch attempt, not last success
    this.gpt = null;       // {five, weekly, fiveResetAt, weeklyResetAt, plan, source, readAt}
    this.gptAt = 0;
    this.error = null;
    this.busy = false;
    if (checking()) return;
    cx.spawn(async (cx) => this.refresh(cx));
    cx.timer.every(EVERY, (cx) => {
      // Poll while the window is on screen; `active` would freeze the numbers whenever the
      // person looks at another app, which is exactly when the balance keeps moving.
      if (app()?.visible === false) return;
      cx.spawn(async (cx) => this.refresh(cx));
    });
  }

  async refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    try {
      const r = await exec("node", [SCAN()], { timeout: SCAN_TIMEOUT });
      if (r.code !== 0) throw new Error((r.stderr || "scan failed").trim().split("\n").pop());
      const doc = JSON.parse(r.stdout);
      if (doc?.days) {
        this.scan = doc;
        this.error = null;
      }
    } catch (e) {
      this.error = String(e?.message ?? e);
    }
    await Promise.all([this.readBalance(), this.readPlan(), this.readGrok(), this.readGpt()]);
    this.busy = false;
    cx.notify();
  }

  grokFailureFrom(code) {
    if (code === 2) return { code: "no-credential" };
    if (code === 3) return { code: "auth" };
    if (code === 4) return { code: "unreachable" };
    if (code === 5) return { code: "unrecognised" };
    return { code: "unknown" };
  }

  // The Grok subscription's weekly pool. fetch.mjs calls the CLI's billing backend. A failure
  // keeps the last authoritative cache for the tooltip, but never as a live percent, and never
  // replaces it with local session tokens.
  async readGrok() {
    await loadGrokHelper();
    if (this.grokAt && Date.now() - this.grokAt < GROK_EVERY) return;
    this.grokAt = Date.now();
    let failure = null;
    try {
      const r = await exec("node", [GROK_FETCH()], { timeout: 45_000 });
      if (r.code === 0 && r.stdout.trim()) {
        const g = JSON.parse(r.stdout);
        if (typeof g.weekPct === "number" && typeof g.at === "number") {
          this.grok = g;
          this.grokFailure = null;
          return;
        }
        failure = { code: "unrecognised" };
      } else {
        failure = this.grokFailureFrom(r.code);
      }
    } catch {
      failure = { code: "unreachable" };
    }
    this.grokFailure = failure;
    try {
      const cached = await exec("cat", [GROK_CACHE()], { timeout: 5_000 });
      if (cached.code === 0 && cached.stdout.trim()) {
        const g = JSON.parse(cached.stdout);
        if (typeof g.weekPct === "number" && typeof g.at === "number") {
          this.grok = g;
          return;
        }
      }
    } catch {}
    if (!(this.grok && typeof this.grok.weekPct === "number" && typeof this.grok.at === "number")) {
      this.grok = null;
    }
  }

  // GPT's plan windows straight from the endpoint the Codex CLI uses. The terminal scrape and
  // session files below remain the fallback for accounts where this call fails.
  async readGpt() {
    if (this.gptAt && Date.now() - this.gptAt < GPT_EVERY) return;
    this.gptAt = Date.now();
    try {
      const r = await exec("node", [GPT_FETCH()], { timeout: 20_000 });
      if (r.code !== 0 || !r.stdout.trim()) return;
      const g = JSON.parse(r.stdout);
      if (typeof g.five === "number" || typeof g.weekly === "number") {
        this.gpt = { ...g, readAt: Date.now() };
      }
    } catch {}
  }

  // DeepSeek's remaining credit. Its platform has no usage API; this is the balance endpoint.
  async readBalance() {
    try {
      const r = await exec("node", ["-e", BALANCE_JS, AUTH()], { timeout: 20_000 });
      if (r.code !== 0) return;
      const b = JSON.parse(r.stdout);
      const info = b?.balance_infos?.find((x) => x.currency === "CNY") ?? b?.balance_infos?.[0];
      if (!info) return;
      this.balance = {
        symbol: info.currency === "CNY" ? "¥" : info.currency === "USD" ? "$" : `${info.currency} `,
        total: Number(info.total_balance),
        ok: b.is_available !== false,
        at: Date.now(),
      };
    } catch {}
  }

  // Runs `hc` with this mod's cached choice of program (`hc` on PATH, else the install path).
  async hc(args, timeout = 10_000) {
    const tries = this.hcPath ? [this.hcPath] : ["hc", HC_FALLBACK()];
    for (const program of tries) {
      try {
        const r = await exec(program, args, { timeout });
        if (r.code === 0) {
          this.hcPath = program;
          return r;
        }
      } catch {}
    }
    return { code: 1, stdout: "", stderr: "" };
  }

  // GPT's windows: a live Codex terminal's own statusline first, then its session files.
  async readPlan() {
    if (await this.readCodexScreen()) return;
    await this.readCodexFiles();
  }

  async readCodexScreen() {
    try {
      const ls = await this.hc(["ls", "--json"]);
      if (ls.code !== 0) return false;
      const terms = (JSON.parse(ls.stdout)?.terminals ?? [])
        .filter((t) => String(t.agent ?? "").toLowerCase() === "codex" && t.state === "live");
      let best = null;
      for (const t of terms) {
        const r = await this.hc(["read", t.address, "--lines", "60"]);
        if (r.code !== 0) continue;
        const m5 = /5h\s+(\d{1,3})%\s*left/.exec(r.stdout);
        const mw = /weekly\s+(\d{1,3})%\s*left/.exec(r.stdout);
        if (!m5 && !mw) continue;
        const cand = {
          five: m5 ? 100 - Number(m5[1]) : null,
          weekly: mw ? 100 - Number(mw[1]) : null,
          left: { five: m5 ? Number(m5[1]) : null, weekly: mw ? Number(mw[1]) : null },
          at: Date.now(),
          source: t.address,
        };
        if (!best || cand.at > best.at) best = cand;
      }
      if (best) {
        this.plan = best;
        return true;
      }
    } catch {}
    return false;
  }

  async readCodexFiles() {
    try {
      const r = await exec("sh", ["-c", CODEX_READ, "sh", CODEX_SESSIONS()], { timeout: 20_000 });
      if (r.code !== 0 || !r.stdout.trim()) return;
      let best = null;
      for (const line of r.stdout.split("\n")) {
        if (!line.trim()) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        const rl = findRateLimits(e);
        if (!rl || (!rl.primary && !rl.secondary)) continue;
        const at = Date.parse(e.timestamp ?? 0) || 0;
        if (!best || at > best.at) best = { rl, at };
      }
      if (!best || Date.now() - best.at > CODEX_FRESH) return;
      const windows = [best.rl.primary, best.rl.secondary].filter((x) => x && x.used_percent != null);
      const five = windows.find((x) => (x.window_minutes ?? 0) <= 360) ?? null;
      const weekly = windows.find((x) => (x.window_minutes ?? 0) > 360) ?? null;
      this.plan = {
        five: five ? five.used_percent : null,
        weekly: weekly ? weekly.used_percent : null,
        left: { five: five ? 100 - five.used_percent : null, weekly: weekly ? 100 - weekly.used_percent : null },
        at: best.at,
        source: "session file",
      };
    } catch {}
  }

  readings() {
    const all = this.scan?.days ?? {};
    const now = Date.now();
    const todayKey = dayKey(now);
    const today = all[todayKey] ? { [todayKey]: all[todayKey] } : {};

    // DeepSeek: the balance, and what today took out of it.
    const dsSpent = cny(cost(today, isDeepSeek));
    const dsTok = tokens(today, isDeepSeek);
    const bal = this.balance;
    const dsShare = bal && bal.total > 0 ? (dsSpent / bal.total) * 100 : 0;
    const dsValue = bal ? `${bal.symbol}${bal.total.toFixed(2)}` : dsSpent ? `≈¥${dsSpent.toFixed(2)}` : "—";
    const dsTip = bal
      ? `DeepSeek balance ${bal.symbol}${bal.total.toFixed(2)} · today ≈¥${dsSpent.toFixed(2)} (${Math.round(dsShare)}% of the balance) · ${compact(dsTok)} tokens today · read ${dur(now - bal.at)} ago · ¥ = pi's cost × ${USD_CNY}`
      : `DeepSeek: no balance reading · today ≈¥${dsSpent.toFixed(2)} · ${compact(dsTok)} tokens`;

    // GPT: the five-hour window of the newest Codex reading.
    const p = this.plan;
    const five = p?.five ?? null;
    const age = p?.at ? dur(now - p.at) : null;
    const gt = this.gpt && now - (this.gpt.readAt ?? 0) < GPT_FRESH ? this.gpt : null;
    const gk = presentGrok({ reading: this.grok, failure: this.grokFailure, now });
    return {
      deepseek: { value: dsValue, used: dsShare, tip: dsTip },
      grok: gk,
      gpt: gt
        ? {
            value: gt.five == null ? "—" : `${Math.round(gt.five)}%`,
            used: gt.five == null ? 0 : Math.min(100, gt.five),
            tip: `GPT 5-hour window: ${gt.five == null ? "no reading" : `${Math.round(gt.five)}% used`}${gt.fiveResetAt ? `, resets in ${dur(gt.fiveResetAt - now)}` : ""}${gt.weekly != null ? ` · week ${Math.round(gt.weekly)}% used${gt.weeklyResetAt ? `, resets in ${dur(gt.weeklyResetAt - now)}` : ""}` : ""}${gt.plan ? ` · plan ${gt.plan}` : ""} · ${gt.source} · read ${dur(now - (gt.readAt ?? 0))} ago`,
          }
        : {
            value: five == null ? "—" : `${Math.round(five)}%`,
            used: five == null ? 0 : Math.min(100, five),
            tip: five == null
              ? "GPT: no plan reading — the usage endpoint failed, no live Codex statusline, and no fresh session reading"
              : `GPT 5-hour window: ${Math.round(five)}% used (${p.left?.five}% left)${p.weekly != null ? ` · week ${Math.round(p.weekly)}% used (${p.left?.weekly}% left)` : ""} · ${p.source === "session file" ? "session file" : `terminal ${p.source}`} · ${age} ago`,
          },
    };
  }

  render(cx) {
    const t = theme();
    const r = this.readings();
    const rows = [
      { key: "deepseek", name: "DeepSeek", color: t.ansi4, ...r.deepseek },
      { key: "grok", name: "Grok", color: t.ansi5, ...r.grok },
      { key: "gpt", name: "GPT", color: t.ansi2, ...r.gpt },
    ];
    const bar = (color, used, fill) => {
      const track = div().w_full().h(5).flex_none().rounded(2.5).bg(t.hover);
      if (fill === false || used == null || !Number.isFinite(used)) return track;
      const w = fill === "exact" ? Math.max(0, Math.min(100, used)) : Math.max(1.5, Math.min(100, used || 0));
      if (w <= 0) return track;
      return track.child(div().h_full().rounded(2.5).bg(color).w(`${w}%`));
    };
    const row = (x) => h_flex().id(`mu-${x.key}`).h(12).gap(6).items_center().tooltip(x.tip)
      .child(div().size(6).rounded(3).flex_none().bg(x.color))
      .child(div().w(54).flex_none().text_size(11).text_color(t.muted).child(x.name))
      .child(div().flex_1().min_w(0).child(bar(x.color, x.used, x.fill)))
      .child(div().w(52).flex_none().text_right().text_size(11).text_color(t.foreground).child(x.value));
    return v_flex().id("mu-side").size_full().px(14).justify_center().gap(5).children(rows.map(row));
  }
}
