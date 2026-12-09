import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  hcRunAgentArgv,
  hcWait,
  loginShellPath,
  networkEnvSummary,
  redactProxyUrl,
  shellLaunchArgv,
} from "./herdr.ts";

const existsAlways = () => true;
const existsNever = () => false;

const options = {
  name: "herdr-reviewer",
  cwd: "/work/example/project",
  role: "reviewer",
  model: "openai-codex/gpt-6.1-sol",
  thinking: "medium",
  sessionName: "reviewer",
};

test("launch goes through an interactive login shell so rc-file networking applies", () => {
  const launch = shellLaunchArgv("/opt/bin/pi", ["--model", "x/y"], { SHELL: "/bin/zsh" }, existsAlways);
  assert.equal(launch.command, "/bin/zsh");
  assert.deepEqual(launch.args, ["-l", "-i", "-c", 'exec "$0" "$@"', "/opt/bin/pi", "--model", "x/y"]);
});

test("arguments are positional parameters, never interpolated into the shell script", () => {
  const hostile = ["--model", "a'; rm -rf ~; echo '", "$(touch /tmp/pwned)", "`id`", "--name", "x y"];
  const launch = shellLaunchArgv("/opt/bin/pi", hostile, { SHELL: "/bin/zsh" }, existsAlways);
  const script = launch.args[3];
  assert.equal(script, 'exec "$0" "$@"');
  assert.ok(!script.includes(";") && !script.includes("$(") && !script.includes("`"));
  assert.deepEqual(launch.args.slice(4), ["/opt/bin/pi", ...hostile]);
});

test("PI_HERDR_TEAM_NO_SHELL opts out and runs pi directly", () => {
  const launch = shellLaunchArgv("/opt/bin/pi", ["--model", "x/y"], { SHELL: "/bin/zsh", PI_HERDR_TEAM_NO_SHELL: "1" }, existsAlways);
  assert.deepEqual(launch, { command: "/opt/bin/pi", args: ["--model", "x/y"] });
});

test("a missing shell falls back to running pi directly", () => {
  const launch = shellLaunchArgv("/opt/bin/pi", ["--model", "x/y"], { SHELL: "/no/such/shell" }, existsNever);
  assert.deepEqual(launch, { command: "/opt/bin/pi", args: ["--model", "x/y"] });
});

test("loginShellPath prefers PI_HERDR_TEAM_SHELL, then SHELL, then /bin/zsh", () => {
  assert.equal(
    loginShellPath({ PI_HERDR_TEAM_SHELL: "/custom/zsh", SHELL: "/bin/bash" }, existsAlways),
    "/custom/zsh",
  );
  assert.equal(loginShellPath({ SHELL: "/bin/bash" }, () => true), "/bin/bash");
  assert.equal(loginShellPath({ SHELL: "relative-shell" }, (path) => path === "/bin/zsh"), "/bin/zsh");
  assert.equal(loginShellPath({}, existsNever), undefined);
});

test("hc run argv starts pi through the shell and never carries proxy values", () => {
  const env = {
    SHELL: "/bin/zsh",
    HTTPS_PROXY: "http://proxyuser:placeholder@proxy.example.invalid:8080",
    NO_PROXY: "api.deepseek.com",
  };
  const argv = hcRunAgentArgv(options, env);
  assert.deepEqual(argv.slice(0, 12), [
    "run",
    "--bg",
    "--no-parent",
    "--outlive-parent",
    "--keep",
    "--name",
    "herdr-reviewer",
    "--cwd",
    "/work/example/project",
    "--label",
    "role=reviewer",
    "--",
  ]);
  assert.deepEqual(argv.slice(12, 18), [
    "/bin/zsh",
    "-l",
    "-i",
    "-c",
    'exec "$0" "$@"',
    argv[17],
  ]);
  assert.ok(argv[17].endsWith("/pi") || argv[17] === "pi");
  assert.deepEqual(argv.slice(18), [
    "--model",
    "openai-codex/gpt-6.1-sol",
    "--thinking",
    "medium",
    "--name",
    "reviewer",
  ]);
  const joined = argv.join(" ");
  assert.ok(!joined.includes("placeholder"));
  assert.ok(!joined.includes("proxy.example.invalid:8080"));
});

test("hc run argv keeps the direct exec when the shell is disabled", () => {
  const argv = hcRunAgentArgv(options, { SHELL: "/bin/zsh", PI_HERDR_TEAM_NO_SHELL: "1" });
  assert.ok(argv[12].endsWith("/pi") || argv[12] === "pi");
  assert.deepEqual(argv.slice(13), [
    "--model",
    "openai-codex/gpt-6.1-sol",
    "--thinking",
    "medium",
    "--name",
    "reviewer",
  ]);
});

test("scoped ownership labels and explicit session identity survive the login-shell wrapper", () => {
  const argv = hcRunAgentArgv({ ...options, name: "ht-123-reviewer", sessionId: "saved-session-id",
    labels: { role: "reviewer", herdr_team: "123", herdr_tab: "tab1", herdr_owner: "t1" },
  }, { SHELL: "/bin/zsh" });
  for (const label of ["role=reviewer", "herdr_team=123", "herdr_tab=tab1", "herdr_owner=t1"]) assert.ok(argv.includes(label));
  assert.equal(argv.filter((value) => value === "role=reviewer").length, 1);
  assert.deepEqual(argv.slice(-2), ["--session-id", "saved-session-id"]);
  const resumed = hcRunAgentArgv({ ...options, sessionId: "id", sessionFile: "/tmp/existing session.jsonl" }, { PI_HERDR_TEAM_NO_SHELL: "1" });
  assert.deepEqual(resumed.slice(-2), ["--session", "/tmp/existing session.jsonl"]);
  assert.ok(!resumed.includes("--session-id"));
});

test("new role context is a system append, preserves interactive TUI/extensions and forwards wait cancellation", async () => {
  const argv = hcRunAgentArgv({ ...options, appendSystemPrompt: "role instructions", tools: ["read", "grep", "find", "ls"] }, { PI_HERDR_TEAM_NO_SHELL: "1" });
  assert.ok(argv.includes("--append-system-prompt")); assert.ok(argv.includes("role instructions"));
  assert.ok(argv.includes("--tools")); assert.ok(!argv.includes("--no-extensions"));
  assert.ok(!argv.includes("-p")); assert.ok(!argv.includes("--print"));
  const abort = new AbortController();
  let seen: AbortSignal | undefined;
  const pi = { async exec(_command: string, _args: string[], opts: { signal?: AbortSignal }) {
    seen = opts.signal; return { code: 0, stdout: '{"reason":"idle"}', stderr: "" };
  } } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI;
  await hcWait(pi, "t1", 1, false, abort.signal); assert.equal(seen, abort.signal);
});

test("redactProxyUrl keeps scheme, host and port and drops credentials and paths", () => {
  assert.equal(redactProxyUrl("http://user:placeholder@proxy.example.invalid:8080"), "http://proxy.example.invalid:8080");
  assert.equal(redactProxyUrl("socks5://proxy.example.invalid:8080"), "socks5://proxy.example.invalid:8080");
  assert.equal(redactProxyUrl("http://proxy.example.com"), "http://proxy.example.com");
  assert.equal(redactProxyUrl("nonsense secret"), "(set)");
  assert.ok(!redactProxyUrl("http://a:b@h:1/path?x=1").includes("b@"));
});

test("networkEnvSummary lists networking names and redacts values", () => {
  const summary = networkEnvSummary({
    HTTPS_PROXY: "http://user:placeholder@proxy.example.invalid:8080",
    NO_PROXY: "api.deepseek.com,example.test",
    NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
    PATH: "/usr/bin",
  });
  assert.deepEqual(summary, [
    "HTTPS_PROXY=http://proxy.example.invalid:8080",
    "NO_PROXY=api.deepseek.com,example.test",
    "NODE_EXTRA_CA_CERTS=(set)",
  ]);
  assert.ok(!summary.join(" ").includes("placeholder"));
});
