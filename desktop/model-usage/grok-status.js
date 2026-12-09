// Pure Grok pool presentation. The desktop bar must not invent a percent from
// local session tokens, and a failed or stale billing read must not look live.

export const GROK_FRESH_MS = 20 * 60_000;

const FAILURE_TEXT = {
  "no-credential": "no credential (run grok login)",
  auth: "auth failed or credential expired",
  unreachable: "billing service unreachable",
  unrecognised: "unrecognised billing response",
  unknown: "usage unknown",
};

export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown age";
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

export function authoritativeReading(reading) {
  if (!reading || typeof reading !== "object") return null;
  const pct = reading.weekPct;
  const at = reading.at;
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  return reading;
}

function failureText(failure) {
  if (!failure) return null;
  return FAILURE_TEXT[failure.code] ?? FAILURE_TEXT.unknown;
}

function resetClause(resetsAt, now) {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return "";
  const ms = resetsAt - now;
  if (ms <= 0) return ", reset time has passed";
  return `, resets in ${formatAge(ms)}`;
}

function sourceClause(reading) {
  const bits = [];
  if (typeof reading.source === "string" && reading.source && reading.source.length <= 40) bits.push(reading.source);
  if (typeof reading.via === "string" && reading.via && reading.via.length <= 40) bits.push(reading.via);
  if (typeof reading.plan === "string" && reading.plan && reading.plan.length <= 40) bits.push(`plan ${reading.plan}`);
  return bits.length ? ` · ${bits.join(" · ")}` : "";
}

function productClause(products) {
  if (!Array.isArray(products) || !products.length) return "";
  const bits = [];
  for (const p of products.slice(0, 4)) {
    if (!p || typeof p.product !== "string" || typeof p.pct !== "number" || !Number.isFinite(p.pct)) continue;
    if (p.product.length > 40 || /[\r\n]/.test(p.product)) continue;
    bits.push(`${p.product} ${Math.round(p.pct)}%`);
  }
  return bits.length ? ` · product breakdown ${bits.join(", ")} (not the pool percent)` : "";
}

export function presentGrok({ reading, failure = null, now, freshMs = GROK_FRESH_MS }) {
  const why = failureText(failure);
  const g = authoritativeReading(reading);
  if (!g) {
    return {
      state: "unknown",
      value: "—",
      used: null,
      fill: false,
      tip:
        `Grok weekly pool unknown${why ? ` (${why})` : ""}. ` +
        "No authoritative reading is available. This is not 0% used, and local session tokens are not shown as pool usage.",
    };
  }

  const age = now - g.at;
  const live = !failure && age >= 0 && age < freshMs;
  const used = Math.round(g.weekPct);
  const left = Math.round(100 - g.weekPct);
  const detail =
    `${used}% used, ${left}% left${resetClause(g.resetsAt, now)}` +
    `${sourceClause(g)}${productClause(g.products)} · creditUsagePercent`;

  if (live) {
    return {
      state: "live",
      value: `${used}%`,
      used: g.weekPct,
      fill: "exact",
      tip: `Grok weekly pool: ${detail} · live, measured ${formatAge(age)} ago`,
    };
  }

  const reason = why ? ` (${why})` : age < 0 ? " (measurement time is ahead of this clock)" : "";
  return {
    state: "stale",
    value: `~${used}%`,
    used: null,
    fill: false,
    tip:
      `Stale, not a live reading${reason}. Last authoritative weekly pool: ${detail}, ` +
      `measured ${formatAge(Math.max(0, age))} ago. Local session tokens are not shown as pool usage.`,
  };
}
