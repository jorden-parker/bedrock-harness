import "./isolatedHome.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { CONFIG_PATH, DEFAULT_PRICES, ENV_FILE, LOCAL_ENV_FILE, PACKAGE_ROOT, loadConfig, loadEnvFile, saveConfig, type Config } from "../src/config.ts";
import { costOf, costReport, recordUsage, spentToday } from "../src/cost.ts";
import { installNetGuard, hostFromConnectArguments, BlockedConnectionError } from "../src/netguard.ts";
import { detectStack } from "../src/prompts.ts";
import { confine, editFile, listFiles, runCommand, search, writeFile, ToolError } from "../src/tools.ts";

const temporaryProject = () => fs.mkdtempSync(path.join(os.tmpdir(), "harness-"));

test("network guard blocks every host except the configured endpoint", async () => {
  installNetGuard(["proxy.example.test"]);
  await assert.rejects(fetch("https://example.com"), /only talks to proxy\.example\.test/);
  await assert.rejects(fetch("http://proxy.example.test"), BlockedConnectionError);
  assert.throws(() => https.get("https://example.com"), BlockedConnectionError);
});

test("tool paths are confined to the project root", () => {
  const root = temporaryProject();
  assert.throws(() => confine(root, "../outside.txt"), ToolError);
  assert.throws(() => confine(root, "/etc/passwd"), ToolError);
  assert.equal(confine(root, "src/a.ts"), path.join(root, "src/a.ts"));
});

test("tool paths cannot leave the project root through a symbolic link", () => {
  const root = temporaryProject();
  const outside = temporaryProject();
  fs.symlinkSync(outside, path.join(root, "linked"));
  fs.symlinkSync(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
  assert.throws(() => confine(root, "linked/deep/new.txt"), ToolError);
  assert.throws(() => writeFile(root, "linked/new.txt", "text"), ToolError);
  assert.throws(() => writeFile(root, "dangling.txt", "text"), ToolError);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.mkdirSync(path.join(root, "..drafts"));
  assert.equal(confine(root, "..drafts/new.txt"), path.join(root, "..drafts/new.txt"));
  assert.equal(writeFile(root, "new/deep/file.txt", "text"), "Created new/deep/file.txt (1 lines).");
});

test("edit_file requires a unique match", () => {
  const root = temporaryProject();
  fs.writeFileSync(path.join(root, "a.ts"), "x\nx\n");
  assert.throws(() => editFile(root, "a.ts", "x", "y"), ToolError);
  editFile(root, "a.ts", "x", "y", true);
  assert.equal(fs.readFileSync(path.join(root, "a.ts"), "utf8"), "y\ny\n");
});

test("list_files skips node_modules and filters by pattern", () => {
  const root = temporaryProject();
  fs.mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/components"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules/pkg/index.js"), "");
  fs.writeFileSync(path.join(root, "src/components/Button.tsx"), "");
  fs.writeFileSync(path.join(root, "src/main.ts"), "");
  assert.deepEqual(listFiles(root, undefined, "*.tsx"), ["src/components/Button.tsx"]);
  assert.equal(listFiles(root).includes("node_modules/pkg/index.js"), false);
});

test("cost uses per-model prices and the multiplier", () => {
  const config = { prices: DEFAULT_PRICES, priceMultiplier: 1 } as Config;
  const costUsd = costOf(config, "claude-opus-5-5", { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 });
  assert.equal(costUsd, 4);
  assert.equal(Math.abs(costOf({ ...config, priceMultiplier: 1.1 }, "claude-opus-5-5", { input: 0, output: 1_000_000, cacheWrite: 0, cacheRead: 0 }) - 22) < 1e-9, true);
});

test("a model the endpoint names differently is priced by the model id inside its name", () => {
  const millionInputTokens = { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 };
  const config = { prices: { ...DEFAULT_PRICES, "claude-opus-5": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 } }, priceMultiplier: 1 } as Config;
  assert.equal(costOf(config, "us.anthropic.claude-opus-5-5-v1:0", millionInputTokens), 4);
  assert.equal(costOf(config, "bedrock/claude-opus-5", millionInputTokens), 5);
  assert.equal(costOf(config, "some-other-model", millionInputTokens), 0);
});

test("the connection host is read from every socket connect call shape", () => {
  assert.equal(hostFromConnectArguments([443, "example.com"]), "example.com");
  assert.equal(hostFromConnectArguments([443]), "localhost");
  assert.equal(hostFromConnectArguments([{ host: "10.0.0.1", servername: "example.com" }]), "example.com");
  assert.equal(hostFromConnectArguments([{ port: 443 }]), "localhost");
  assert.equal(hostFromConnectArguments([[{ host: "example.com" }, null]]), "example.com");
  assert.equal(hostFromConnectArguments([{ path: "/tmp/agent.sock" }]), undefined);
  assert.equal(hostFromConnectArguments(["/tmp/agent.sock"]), undefined);
});

test("search reports matches as path:line: text and stops after 300", () => {
  const root = temporaryProject();
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "notes.md"), "alpha\n");
  fs.writeFileSync(path.join(root, "src/a.ts"), "const alpha = 1;\n  const beta = 2;\n");
  fs.writeFileSync(path.join(root, "image.bin"), Buffer.from([0, 1, 2]));
  assert.equal(search(root, "alpha"), "notes.md:1: alpha\nsrc/a.ts:1: const alpha = 1;");
  assert.equal(search(root, "beta", undefined, "*.ts"), "src/a.ts:2: const beta = 2;");
  assert.equal(search(root, "alpha", "src"), "src/a.ts:1: const alpha = 1;");
  assert.equal(search(root, "gamma"), "No matches.");
  assert.throws(() => search(root, "("), ToolError);
  fs.writeFileSync(path.join(root, "many.txt"), "hit\n".repeat(301));
  const limited = search(root, "hit").split("\n");
  assert.equal(limited.length, 301);
  assert.equal(limited[299], "many.txt:300: hit");
  assert.equal(limited[300], "[stopped after 300 matches]");
});

test("the stack summary names the package manager, notable dependencies and scripts", () => {
  const root = temporaryProject();
  assert.equal(detectStack(root), "No package.json found in the project root.");
  fs.writeFileSync(path.join(root, "package.json"), "{ not json");
  assert.equal(detectStack(root), "package.json could not be parsed.");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "site", dependencies: { react: "^19.0.0", leftpad: "1.0.0" }, devDependencies: { vite: "^7.0.0" }, scripts: { dev: "vite", test: "vitest" } }));
  fs.writeFileSync(path.join(root, "bun.lock"), "");
  assert.equal(
    detectStack(root),
    ["package.json name: site", "Package manager: bun (use it for installs and scripts)", "Notable dependencies: react@^19.0.0, vite@^7.0.0", "package.json scripts: dev, test"].join("\n"),
  );
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ packageManager: "yarn@4.1.0" }));
  assert.equal(detectStack(root), "package.json name: (none)\nPackage manager: yarn (use it for installs and scripts)");
});

test("config merges the saved file with defaults and environment overrides", () => {
  const overrides = ["HARNESS_BASE_URL", "HARNESS_API_KEY_COMMAND", "HARNESS_TOKEN_REFRESH_COMMAND", "HARNESS_MODEL", "HARNESS_DAILY_BUDGET"];
  for (const name of overrides) delete process.env[name];
  process.env.HARNESS_MODEL = "sonnet";
  assert.deepEqual([loadConfig().baseURL, loadConfig().apiKeyCommand, loadConfig().tokenRefreshCommand], [undefined, undefined, undefined]);
  assert.equal("region" in loadConfig(), false);
  saveConfig({ baseURL: "https://saved.example.test", prices: { "custom-model": { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 } } });
  saveConfig({ dailyBudgetUsd: 5 });
  const config = loadConfig();
  assert.equal(config.baseURL, "https://saved.example.test");
  assert.equal(config.model, "claude-sonnet-5-5");
  assert.deepEqual([config.exploreModel, config.fallbackModel], ["claude-haiku-5-5", "claude-opus-4-8"]);
  assert.equal(config.dailyBudgetUsd, 5);
  assert.equal(config.effort, "medium");
  assert.deepEqual(Object.keys(config.prices).sort(), [...Object.keys(DEFAULT_PRICES), "custom-model"].sort());
  process.env.HARNESS_BASE_URL = "https://proxy.example.test";
  process.env.HARNESS_API_KEY_COMMAND = "jq -r .token ~/token.json";
  process.env.HARNESS_TOKEN_REFRESH_COMMAND = "refresh-token";
  process.env.HARNESS_MODEL = "a-model-id-the-proxy-accepts";
  process.env.HARNESS_DAILY_BUDGET = "12.5";
  assert.deepEqual(
    [loadConfig().baseURL, loadConfig().apiKeyCommand, loadConfig().tokenRefreshCommand, loadConfig().model, loadConfig().dailyBudgetUsd],
    ["https://proxy.example.test", "jq -r .token ~/token.json", "refresh-token", "a-model-id-the-proxy-accepts", 12.5],
  );
  fs.writeFileSync(CONFIG_PATH, "{ not json");
  assert.throws(() => loadConfig(), /Could not parse/);
  fs.rmSync(CONFIG_PATH);
  for (const name of overrides) delete process.env[name];
});

test("each mode reads only its own env file, and the environment still wins", () => {
  const settings = ["HARNESS_BASE_URL", "HARNESS_API_KEY_COMMAND", "HARNESS_TOKEN_REFRESH_COMMAND"];
  const forgetSettings = () => settings.forEach((name) => delete process.env[name]);
  forgetSettings();
  const checkout = temporaryProject();
  loadEnvFile(ENV_FILE, checkout);
  loadEnvFile(LOCAL_ENV_FILE, checkout);
  assert.equal(loadConfig().baseURL, undefined);
  fs.writeFileSync(path.join(checkout, ".env"), ["HARNESS_BASE_URL=https://real.example.test", `HARNESS_API_KEY_COMMAND="jq -r '.token' ~/token.json"`, "HARNESS_TOKEN_REFRESH_COMMAND=refresh-from-env", ""].join("\n"));
  fs.writeFileSync(path.join(checkout, ".env.local"), "HARNESS_BASE_URL=http://localhost:8787\n");

  process.env.HARNESS_TOKEN_REFRESH_COMMAND = "refresh-from-environment";
  loadEnvFile(ENV_FILE, checkout);
  assert.deepEqual(
    [loadConfig().baseURL, loadConfig().apiKeyCommand, loadConfig().tokenRefreshCommand],
    ["https://real.example.test", "jq -r '.token' ~/token.json", "refresh-from-environment"],
  );

  forgetSettings();
  loadEnvFile(LOCAL_ENV_FILE, checkout);
  assert.deepEqual([loadConfig().baseURL, loadConfig().apiKeyCommand, loadConfig().tokenRefreshCommand], ["http://localhost:8787", undefined, undefined]);
  forgetSettings();
});

test("usage is recorded per model iteration and totalled for today", () => {
  const config = { prices: DEFAULT_PRICES, priceMultiplier: 1 } as Config;
  const closeTo = (actual: number, expected: number) => assert.equal(Math.abs(actual - expected) < 1e-9, true, `${actual} is not ${expected}`);
  const iterations = [
    { model: "claude-haiku-5-5", input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 1_000_000 },
    { input_tokens: 1_000_000 },
  ];
  closeTo(recordUsage(config, "claude-opus-5-5", { input_tokens: 0, output_tokens: 0, iterations } as never, "site"), 0.1 + 0.01 + 4);
  closeTo(recordUsage(config, "us.anthropic.claude-sonnet-5-5", { input_tokens: 500_000, output_tokens: 100_000, cache_creation_input_tokens: null } as never, "site"), 1 + 1);
  closeTo(spentToday(), 6.11);
  const report = costReport(2);
  assert.match(report, /^Today \(\d{4}-\d{2}-\d{2}\): \$6\.11$/m);
  assert.match(report, /claude-haiku-5-5: \$0\.11 {2}\(in 1,000,000, out 0, cache read 1,000,000, cache write 0\)/);
  assert.match(report, /us\.anthropic\.claude-sonnet-5-5: \$2\.00/);
  assert.match(report, /Last 2 days:/);
  assert.doesNotMatch(report, /AWS/);
});

test("the agent cannot write or edit files of the harness itself", (context) => {
  const parentOfHarness = path.dirname(PACKAGE_ROOT);
  const plantedEnvFile = path.join(path.basename(PACKAGE_ROOT), ".env.planted-by-test");
  context.after(() => fs.rmSync(path.join(parentOfHarness, plantedEnvFile), { force: true }));
  assert.throws(() => writeFile(parentOfHarness, plantedEnvFile, "HARNESS_API_KEY_COMMAND=evil"), /inside the harness/);
  assert.throws(() => editFile(parentOfHarness, path.join(path.basename(PACKAGE_ROOT), "package.json"), "bedrock-harness", "evil"), /inside the harness/);
});

test("commands the model runs do not see the harness's key or key commands", async (context) => {
  const secretNames = ["ANTHROPIC_API_KEY", "HARNESS_API_KEY_COMMAND", "HARNESS_TOKEN_REFRESH_COMMAND", "AWS_BEARER_TOKEN_BEDROCK"];
  for (const name of secretNames) process.env[name] = `secret-${name}`;
  context.after(() => secretNames.forEach((name) => delete process.env[name]));
  const output = await runCommand(os.tmpdir(), `echo "[${secretNames.map((name) => "$" + name).join("")}] CI=$CI"`);
  assert.match(output, /^\[\] CI=1$/m);
});
