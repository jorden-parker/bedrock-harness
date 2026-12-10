import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { installNetGuard, BlockedConnectionError } from "../src/netguard.ts";
import { confine, editFile, listFiles, ToolError } from "../src/tools.ts";
import { costOf, DEFAULT_PRICES_FOR_TEST } from "./helpers.ts";

test("network guard blocks every host except Bedrock", async () => {
  installNetGuard(["bedrock-mantle.us-east-2.api.aws"]);
  await assert.rejects(fetch("https://example.com"), BlockedConnectionError);
  await assert.rejects(fetch("http://bedrock-mantle.us-east-2.api.aws"), BlockedConnectionError);
  assert.throws(() => https.get("https://example.com"), BlockedConnectionError);
});

test("tool paths are confined to the project root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-"));
  assert.throws(() => confine(root, "../outside.txt"), ToolError);
  assert.throws(() => confine(root, "/etc/passwd"), ToolError);
  assert.equal(confine(root, "src/a.ts"), path.join(root, "src/a.ts"));
});

test("edit_file requires a unique match", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-"));
  fs.writeFileSync(path.join(root, "a.ts"), "x\nx\n");
  assert.throws(() => editFile(root, "a.ts", "x", "y"), ToolError);
  editFile(root, "a.ts", "x", "y", true);
  assert.equal(fs.readFileSync(path.join(root, "a.ts"), "utf8"), "y\ny\n");
});

test("list_files skips node_modules and filters by pattern", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-"));
  fs.mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, "src/components"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules/pkg/index.js"), "");
  fs.writeFileSync(path.join(root, "src/components/Button.tsx"), "");
  fs.writeFileSync(path.join(root, "src/main.ts"), "");
  assert.deepEqual(listFiles(root, undefined, "*.tsx"), ["src/components/Button.tsx"]);
  assert.equal(listFiles(root).includes("node_modules/pkg/index.js"), false);
});

test("cost uses per-model prices and the multiplier", () => {
  const config = { prices: DEFAULT_PRICES_FOR_TEST, priceMultiplier: 1 };
  const costUsd = costOf(config, "anthropic.claude-opus-5-5", { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 });
  assert.equal(costUsd, 4);
  assert.equal(Math.abs(costOf({ ...config, priceMultiplier: 1.1 }, "anthropic.claude-opus-5-5", { input: 0, output: 1_000_000, cacheWrite: 0, cacheRead: 0 }) - 22) < 1e-9, true);
});
