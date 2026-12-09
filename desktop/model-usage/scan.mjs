// scan.mjs: what pi spent, per local day, provider and model, from its session logs.
//
//   node scan.mjs [--home <dir>] [--state <dir>] [--full] [--pretty]
//
// Reads <home>/.pi/agent/sessions/**/*.jsonl (the `message` lines that carry `usage`) and
// prints one JSON document:
//
//   days     {"YYYY-MM-DD": {"<provider>": {"<model>": {n, tok, ci, co, cr, cw, cost}}}}
//   at       when this scan finished (ms), scanned how many files, and the last message time
//   per-file results are kept in <state>/scan.json, so a file is parsed again only when its
//   size or mtime changed. Missing sources are empty, never errors.
//
// Node >= 18, no dependencies. Nothing is written but <state>/scan.json.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';

const V = 1;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const HOME = arg('home', os.homedir());
const STATE = arg('state', path.join(HOME, '.local', 'state', 'model-usage'));
const FULL = process.argv.includes('--full');
const PRETTY = process.argv.includes('--pretty');
const ROOT = path.join(HOME, '.pi', 'agent', 'sessions');

const dayOf = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function addRow(part, day, prov, model, u) {
  const d = (part.days[day] ??= {});
  const p = (d[prov] ??= {});
  const m = (p[model] ??= { n: 0, tok: 0, ci: 0, co: 0, cr: 0, cw: 0, cost: 0 });
  const cost = u.cost && typeof u.cost.total === 'number' ? u.cost.total : 0;
  m.n += 1;
  m.tok += u.totalTokens ?? 0;
  m.ci += u.input ?? 0;
  m.co += u.output ?? 0;
  m.cr += u.cacheRead ?? 0;
  m.cw += u.cacheWrite ?? 0;
  m.cost += cost;
}

// One session file, streamed: only the lines that mention `usage` are parsed whole.
async function scanFile(file) {
  const part = { days: {}, last: 0 };
  let prov = null, model = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.includes('"usage"')) {
      if (line.includes('"model_change"')) {
        try {
          const e = JSON.parse(line);
          prov = e.provider ?? prov;
          model = e.modelId ?? model;
        } catch {}
      }
      continue;
    }
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const m = e.message;
    const u = m && m.usage;
    if (!u || typeof u !== 'object') continue;
    const at = Date.parse(e.timestamp ?? m.timestamp ?? 0);
    if (!Number.isFinite(at)) continue;
    const provider = m.provider ?? prov ?? 'unknown';
    const name = m.model ?? model ?? 'unknown';
    addRow(part, dayOf(at), provider, name, u);
    if (at > part.last) part.last = at;
  }
  return part;
}

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

const cachePath = path.join(STATE, 'scan.json');
let cache = { v: V, files: {} };
try {
  const c = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  if (c && c.v === V && c.files) cache = c;
} catch {}

const started = Date.now();
const files = walk(ROOT, []);
const next = {};
const merged = { days: {} };
let last = 0, parsed = 0, reused = 0, failed = 0;

for (const file of files) {
  let st;
  try { st = fs.statSync(file); } catch { failed++; continue; }
  const sig = `${st.size}:${Math.round(st.mtimeMs)}`;
  let part = !FULL ? cache.files[file]?.sig === sig ? cache.files[file].part : null : null;
  if (part) reused++;
  else {
    try { part = await scanFile(file); parsed++; } catch { failed++; continue; }
  }
  next[file] = { sig, part };
  if (part.last > last) last = part.last;
  for (const [day, provs] of Object.entries(part.days)) {
    const d = (merged.days[day] ??= {});
    for (const [prov, models] of Object.entries(provs)) {
      const p = (d[prov] ??= {});
      for (const [model, row] of Object.entries(models)) {
        const t = (p[model] ??= { n: 0, tok: 0, ci: 0, co: 0, cr: 0, cw: 0, cost: 0 });
        for (const k of ['n', 'tok', 'ci', 'co', 'cr', 'cw', 'cost']) t[k] += row[k] ?? 0;
      }
    }
  }
}

try {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify({ v: V, files: next }));
} catch {}

const out = {
  v: V,
  at: Date.now(),
  last: last || null,
  ms: Date.now() - started,
  files: files.length,
  parsed,
  reused,
  failed,
  days: merged.days,
};
process.stdout.write(PRETTY ? JSON.stringify(out, null, 2) : JSON.stringify(out));
