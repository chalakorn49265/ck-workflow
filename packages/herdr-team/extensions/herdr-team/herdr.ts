import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** A failed herdr-app or hc call, with the message safe to show to the user. */
export class HerdrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HerdrError";
  }
}

function resolveBin(envName: string, command: string, extraCandidates: string[] = []): string {
  const fromEnv = process.env[envName];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  for (const candidate of extraCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  return command;
}

export const HERDR_APP = resolveBin("HERDR_APP_BIN", "herdr-app", [join(homedir(), ".local/bin/herdr-app")]);
export const HC = resolveBin("HC_BIN", "hc", [join(homedir(), ".local/bin/hc")]);
export const PI_BIN = resolveBin("PI_HERDR_TEAM_PI_BIN", "pi", [
  join(homedir(), ".npm-global/bin/pi"),
  join(homedir(), ".local/bin/pi"),
]);

/**
 * Environment variables that a login shell usually sets and that Pi's HTTP client
 * (undici's EnvHttpProxyAgent) needs to reach providers through a proxy.
 */
export const NETWORK_ENV_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
] as const;

/** Reduce a proxy URL to scheme, host and port so a log line never carries credentials. */
export function redactProxyUrl(value: string): string {
  const trimmed = value.trim();
  const match = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/?#]*)/i.exec(trimmed);
  if (!match) return "(set)";
  const scheme = match[1].toLowerCase();
  const authority = match[2];
  const lastColon = authority.lastIndexOf(":");
  const host = lastColon > 0 ? authority.slice(0, lastColon) : authority;
  const port = lastColon > 0 ? authority.slice(lastColon + 1) : "";
  const safeHost = host.replace(/[^A-Za-z0-9.:\[\]-]/g, "?");
  const safePort = /^[0-9]+$/.test(port) ? `:${port}` : "";
  return `${scheme}://${safeHost}${safePort}`;
}

/** Names of the networking variables present in an environment, values redacted. */
export function networkEnvSummary(env: NodeJS.ProcessEnv = process.env): string[] {
  const summary: string[] = [];
  for (const name of NETWORK_ENV_NAMES) {
    const value = env[name];
    if (!value) continue;
    if (/^no_proxy$/i.test(name)) {
      // A host list, not a URL: safe to show once anything odd is masked.
      summary.push(`${name}=${value.replace(/[^A-Za-z0-9.,:_\[\]*-]/g, "?")}`);
    } else if (/proxy/i.test(name) && value.includes("://")) {
      summary.push(`${name}=${redactProxyUrl(value)}`);
    } else {
      summary.push(`${name}=(set)`);
    }
  }
  return summary;
}

export interface LaunchCommand {
  command: string;
  args: string[];
}

/** Shell used to give a launched pane the environment a login shell would have. */
export function loginShellPath(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const candidates = [env.PI_HERDR_TEAM_SHELL?.trim(), env.SHELL?.trim(), "/bin/zsh", "/bin/bash"];
  for (const candidate of candidates) {
    if (!candidate || !candidate.startsWith("/")) continue;
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Wrap a program in an interactive login shell, so the child inherits the same rc
 * environment (proxy, CA bundle, PATH) as the terminal that started the planner.
 *
 * The script is a constant: the program and its arguments are passed as positional
 * parameters and reached through "$0" / "$@", so no argument is ever interpolated
 * into shell source and no credential is written into the command line.
 */
export function shellLaunchArgv(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): LaunchCommand {
  if (env.PI_HERDR_TEAM_NO_SHELL === "1") return { command, args };
  const shell = loginShellPath(env, exists);
  if (!shell) return { command, args };
  return { command: shell, args: ["-l", "-i", "-c", 'exec "$0" "$@"', command, ...args] };
}

export function selfTerminal(): string | undefined {
  const id = process.env.HC_TERMINAL_ID;
  return id && id.trim().length > 0 ? id.trim() : undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJson(stdout: string, what: string): unknown {
  const text = stdout.trim();
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // herdr-app can print a diagnostic line before the JSON payload.
    const start = text.indexOf("{");
    if (start >= 0) {
      try {
        return JSON.parse(text.slice(start));
      } catch {
        /* fall through */
      }
    }
    throw new HerdrError(`${what} did not return JSON: ${text.slice(0, 200)}`);
  }
}

async function run(
  pi: ExtensionAPI,
  command: string,
  args: string[],
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let result;
  try {
    result = await pi.exec(command, args, { timeout: timeoutMs, signal });
  } catch (error) {
    throw new HerdrError(`${command} could not run: ${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}

export interface HerdrResult {
  [key: string]: unknown;
}

/** `herdr-app do <command> {json}` - window commands (splits, panes, naming). */
export async function appDo(pi: ExtensionAPI, command: string, args: Record<string, unknown> = {}): Promise<HerdrResult> {
  const result = await run(pi, HERDR_APP, ["do", command, JSON.stringify(args)]);
  const payload = parseJson(result.stdout, `herdr-app do ${command}`);
  const record = (payload ?? {}) as HerdrResult;
  if (typeof record.error === "string") throw new HerdrError(`herdr-app ${command}: ${record.error}`);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 300);
    throw new HerdrError(`herdr-app ${command} exited ${result.code}${detail ? `: ${detail}` : ""}`);
  }
  return record;
}

export interface HerdrPane {
  terminal: string;
  pane: string | null;
  name: string | null;
  status: string | null;
  app: string | null;
}

export interface HerdrTab {
  id: string;
  name: string;
  active: boolean;
  terminals: HerdrPane[];
}

export interface HerdrSpace {
  id: string;
  name: string;
  folder: string;
  active: boolean;
  tabs: HerdrTab[];
}

export async function appLs(pi: ExtensionAPI): Promise<HerdrSpace[]> {
  const result = await run(pi, HERDR_APP, ["ls"]);
  const payload = parseJson(result.stdout, "herdr-app ls") as { spaces?: HerdrSpace[] } | undefined;
  if (result.code !== 0 || !payload) {
    throw new HerdrError(`herdr-app ls exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
  }
  return payload.spaces ?? [];
}

export interface HcTerminal {
  address: string;
  name?: string | null;
  agent?: string | null;
  cwd?: string;
  state?: string;
  status?: unknown;
  labels?: Record<string, string>;
  cols?: number;
  rows?: number;
}

export async function hcTerms(pi: ExtensionAPI, all = false): Promise<HcTerminal[]> {
  const args = ["ls", "--json"];
  if (all) args.push("--all");
  const result = await run(pi, HC, args);
  const payload = parseJson(result.stdout, "hc ls") as { terminals?: HcTerminal[] } | undefined;
  if (result.code !== 0 || !payload) {
    throw new HerdrError(`hc ls exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
  }
  return payload.terminals ?? [];
}

export async function hcGet(pi: ExtensionAPI, terminal: string): Promise<Record<string, unknown>> {
  const result = await run(pi, HC, ["get", terminal]);
  const payload = parseJson(result.stdout, `hc get ${terminal}`);
  if (result.code !== 0 || !payload) {
    throw new HerdrError(`hc get ${terminal} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
  }
  return payload as Record<string, unknown>;
}

export async function hcSend(pi: ExtensionAPI, terminal: string, text: string, signal?: AbortSignal): Promise<string> {
  const result = await run(pi, HC, ["send", terminal, text], 120_000, signal);
  if (result.code !== 0) {
    throw new HerdrError(`hc send ${terminal} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
  return (result.stdout || "").trim();
}

export async function hcRead(pi: ExtensionAPI, terminal: string, lines = 40): Promise<string> {
  const result = await run(pi, HC, ["read", terminal, "--lines", String(lines)], 60_000);
  if (result.code !== 0) {
    throw new HerdrError(`hc read ${terminal} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
  return result.stdout ?? "";
}

export interface HcWaitResult {
  terminal?: string;
  reason?: string;
  status?: string;
  turn?: number;
  ended?: boolean;
  exit_code?: number | null;
}

export async function hcWait(
  pi: ExtensionAPI,
  terminal: string | undefined,
  timeoutSeconds: number,
  children = false,
  signal?: AbortSignal,
): Promise<HcWaitResult> {
  const args = ["wait"];
  if (children) args.push("--children", "all");
  else if (terminal) args.push(terminal);
  args.push("--timeout", String(Math.max(1, Math.round(timeoutSeconds))), "--json");
  const result = await run(pi, HC, args, timeoutSeconds * 1000 + 1000, signal);
  const payload = parseJson(result.stdout, "hc wait") as HcWaitResult | undefined;
  if (result.code !== 0 || !payload) {
    throw new HerdrError(`hc wait exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
  }
  return payload;
}

export async function hcKill(pi: ExtensionAPI, terminal: string): Promise<void> {
  const result = await run(pi, HC, ["kill", terminal], 20_000);
  if (result.code !== 0) {
    throw new HerdrError(`hc kill ${terminal} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
}

export interface HcRunResult {
  address?: string;
  name?: string;
}

export interface HcRunAgentOptions {
  name: string;
  cwd: string;
  role: string;
  model: string;
  thinking: string;
  sessionName: string;
  sessionId?: string;
  sessionFile?: string;
  labels?: Record<string, string>;
  appendSystemPrompt?: string;
  tools?: string[];
}

/**
 * `hc run` argv for a teammate. Pi is started through an interactive login shell
 * (see shellLaunchArgv) because hc starts the program directly from its own daemon
 * environment: without the shell, the pane misses the rc-file proxy and CA settings
 * that the planner's terminal has, and provider hosts time out.
 */
export function hcRunAgentArgv(
  options: HcRunAgentOptions,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const launch = shellLaunchArgv(
    PI_BIN,
    [
      "--model",
      options.model,
      "--thinking",
      options.thinking,
      "--name",
      options.sessionName,
      ...(options.sessionFile ? ["--session", options.sessionFile] : options.sessionId ? ["--session-id", options.sessionId] : []),
      ...(options.appendSystemPrompt ? ["--append-system-prompt", options.appendSystemPrompt] : []),
      ...(options.tools ? ["--tools", options.tools.join(",")] : []),
    ],
    env,
  );
  return [
    "run",
    "--bg",
    "--no-parent",
    "--outlive-parent",
    "--keep",
    "--name",
    options.name,
    "--cwd",
    options.cwd,
    "--label",
    `role=${options.role}`,
    ...Object.entries(options.labels ?? {}).filter(([key]) => key !== "role").flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--",
    launch.command,
    ...launch.args,
  ];
}

/** Start an agent in a named, pane-less terminal that outlives this process. */
export async function hcRunAgent(
  pi: ExtensionAPI,
  options: HcRunAgentOptions,
  onLaunched?: (result: HcRunResult) => void,
): Promise<HcRunResult> {
  const args = hcRunAgentArgv(options);
  const result = await run(pi, HC, args, 90_000);
  const payload = parseJson(result.stdout, "hc run") as HcRunResult | undefined;
  // Even a failed command may have created a terminal. Record it before reporting failure.
  if (payload?.address) onLaunched?.(payload);
  if (result.code !== 0 || !payload?.address) {
    throw new HerdrError(`hc run exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
  return payload;
}

export async function hcKeys(pi: ExtensionAPI, terminal: string, keys: string[]): Promise<void> {
  const result = await run(pi, HC, ["keys", terminal, ...keys], 20_000);
  if (result.code !== 0) {
    throw new HerdrError(`hc keys ${terminal} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
  }
}

export type DeliveryOutcome = "turn" | "pasted" | "unconfirmed" | "needs-trust";

/**
 * Hand an agent its first brief. pi ignores positional messages in TUI mode, so the
 * brief is sent into the running app instead, then confirmed by the turn counter.
 */
export async function deliverBrief(
  pi: ExtensionAPI,
  terminal: string,
  brief: string,
  /** Short text that proves the brief reached the pane, e.g. "hc send t37". */
  marker?: string,
): Promise<DeliveryOutcome> {
  await hcSend(pi, terminal, brief);

  let pressedEnter = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(500);
    try {
      const record = await hcGet(pi, terminal);
      if (typeof record.turn === "number" && record.turn > 0) return "turn";
    } catch {
      return "unconfirmed";
    }
    if (attempt % 4 !== 3) continue;

    let screen = "";
    try {
      screen = await hcRead(pi, terminal, 20);
    } catch {
      /* keep waiting */
    }
    if (/do you trust|trust this (folder|project|directory)/i.test(screen)) return "needs-trust";
    if (marker && screen.includes(marker)) return "turn";
    if (/startup is still in progress/i.test(screen)) continue;
    if (!pressedEnter) {
      // The brief can land as an unsent draft while the TUI finishes booting.
      try {
        await hcKeys(pi, terminal, ["enter"]);
        pressedEnter = true;
      } catch {
        /* try again on the next pass */
      }
    }
  }
  return pressedEnter ? "pasted" : "unconfirmed";
}
