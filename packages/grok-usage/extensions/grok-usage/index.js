// Grok weekly pool in pi's footer.
//
// Reads the same billing backend the official Grok CLI uses for /usage, via
// fetch.mjs (a child process, so a bad certificate store cannot break the host).
// The footer line appears only while the active model's provider is xai. The
// cache is refreshed every five minutes regardless of the active provider.
// A failed refresh is labeled stale or unknown; it is not left looking live.
//
// Credential: `grok login` writes ~/.grok/auth.json. Nothing is logged.
//
// Reload safety: an extension ctx is only valid for the session it came from.
// `/reload`, /new, /fork and /resume invalidate captured ctxs, so every ctx read
// below happens synchronously in an event handler or behind `liveCtx()`, which
// never lets a stale ctx throw. Nothing awaits work and then touches a ctx that
// was captured before the await.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATUS_KEY = "grok-usage";
const SCRIPT = new URL("./fetch.mjs", import.meta.url).pathname;
const CACHE = join(homedir(), ".cache", "grok-usage", "usage.json");
const EVERY = 5 * 60_000;

function safeError(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s || s.length > 80 || /Bearer\s+|eyJ[A-Za-z0-9_-]{10,}/.test(s)) return "usage unknown";
  return s.slice(0, 40);
}

function readUsageCache() {
  try {
    const g = JSON.parse(readFileSync(CACHE, "utf8"));
    if (typeof g.weekPct !== "number" || !Number.isFinite(g.weekPct) || g.weekPct < 0 || g.weekPct > 100) return null;
    if (typeof g.at !== "number" || !Number.isFinite(g.at)) return null;
    return {
      weekPct: g.weekPct,
      resetsAt: typeof g.resetsAt === "number" ? g.resetsAt : null,
      at: g.at,
    };
  } catch {
    return null;
  }
}

export function formatGrokFooter(last, now = Date.now()) {
  if (!last) return null;
  if (last.error) {
    const why = safeError(last.error);
    if (typeof last.weekPct === "number" && Number.isFinite(last.weekPct)) {
      return `Grok ${Math.round(last.weekPct)}% stale · ${why}`;
    }
    return `Grok — ${why}`;
  }
  if (typeof last.weekPct !== "number" || !Number.isFinite(last.weekPct)) return "Grok — usage unknown";
  const left = last.resetsAt ? until(last.resetsAt - now) : null;
  return `Grok ${Math.round(last.weekPct)}%${left ? ` · ${left} left` : ""}`;
}

function spawnFetch() {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    const child = spawn(process.execPath, [SCRIPT], { stdio: ["ignore", "pipe", "pipe"] });
    const done = (v) => resolve(v);
    const timer = setTimeout(() => {
      child.kill();
      done(null);
    }, 45_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", () => {
      clearTimeout(timer);
      done(null);
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (!out.trim()) return done({ error: err.trim() || "no output" });
      try {
        done(JSON.parse(out.trim()));
      } catch {
        done({ error: "unreadable fetch output" });
      }
    });
  });
}

function until(ms) {
  if (!ms || ms <= 0) return null;
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 48) return m ? `${h}h ${m}m` : `${h}h`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export default function grokUsage(pi) {
  let timer = null;
  let last = null; // cached fetch result (plain data)
  let current = null; // last ctx we were handed; may be invalidated by a reload
  let provider = null; // plain-data mirror of the active model's provider

  // Probe a captured ctx without ever letting a stale one throw.
  function liveCtx() {
    if (!current) return null;
    try {
      void current.ui;
      return current;
    } catch {
      current = null;
      provider = null;
      return null;
    }
  }

  function providerOf(ctx) {
    try {
      return ctx?.model?.provider ?? null;
    } catch {
      return null;
    }
  }

  function setStatus(ctx, text) {
    try {
      ctx?.ui?.setStatus(STATUS_KEY, text);
    } catch {}
  }

  // Publish the cached number. Reads no ctx captured before an await: it either
  // takes the caller's synchronously-read ctx or re-probes the stored one.
  function render(ctx) {
    const target = ctx ?? liveCtx();
    if (!target) return;
    const active = ctx ? providerOf(ctx) : provider;
    if (active !== "xai") {
      setStatus(target, undefined);
      return;
    }
    const text = formatGrokFooter(last);
    if (text) setStatus(target, text);
  }

  function rememberFailure(error) {
    const cached = readUsageCache();
    const prior = cached ?? (last && typeof last.weekPct === "number" ? last : null);
    last = prior ? { ...prior, error } : { error };
  }

  async function refresh() {
    const r = await spawnFetch();
    if (!r) rememberFailure("unreachable");
    else if (r.error) rememberFailure(r.error);
    else if (typeof r.weekPct === "number" && Number.isFinite(r.weekPct)) last = r;
    else rememberFailure("usage unknown");
    render(null);
  }

  pi.on("session_start", (_event, ctx) => {
    current = ctx;
    provider = providerOf(ctx);
    render(ctx);
    // Never block session_start on the fetch: a slow child process would hold
    // up /reload and every other session_start handler behind it.
    void refresh();
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      void refresh();
    }, EVERY);
  });

  pi.on("model_select", (event, ctx) => {
    current = ctx;
    provider = event?.model?.provider ?? providerOf(ctx);
    render(ctx);
  });

  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = null;
    setStatus(liveCtx(), undefined);
  });
}
