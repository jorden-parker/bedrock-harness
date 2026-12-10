import "./isolatedHome.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { listModels, makeClient } from "../src/client.ts";
import type { Config } from "../src/config.ts";

const reply = { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
const modelList = { data: [{ id: "claude-opus-5-5", type: "model", display_name: "Claude Opus 5.5", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "claude-opus-5-5", last_id: "claude-opus-5-5" };

async function proxyAccepting(context: TestContext, acceptedKey?: string) {
  const seenRequests: { url: string; bearer?: string; apiKeyHeader?: string }[] = [];
  const proxy = http.createServer((request, response) => {
    const apiKeyHeader = request.headers["x-api-key"] as string | undefined;
    seenRequests.push({ url: request.url ?? "", bearer: request.headers.authorization, apiKeyHeader });
    const rejected = acceptedKey !== undefined && apiKeyHeader !== acceptedKey;
    response.writeHead(rejected ? 401 : 200, { "content-type": "application/json" });
    if (rejected) return response.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "token expired" } }));
    response.end(JSON.stringify(request.url?.startsWith("/v1/models") ? modelList : reply));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  context.after(() => proxy.close());
  return { baseURL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, seenRequests };
}

function tokenFileHolding(key: string) {
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "harness-token-")), "token.json");
  fs.writeFileSync(tokenFile, JSON.stringify({ accessToken: key }));
  return tokenFile;
}

const readTokenCommand = (tokenFile: string) => `node -p 'JSON.parse(fs.readFileSync(process.argv[1])).accessToken' ${tokenFile}`;
const writeTokenCommand = (tokenFile: string, key: string) => `echo '{"accessToken":"${key}"}' > ${tokenFile}`;
const configFor = (settings: Partial<Config>) => ({ fallbackModel: "claude-opus-4-8", ...settings }) as Config;
const sayHello = (config: Config) => makeClient(config).messages.create({ model: "claude-opus-5-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] });

test("the key command runs again for every request and the key goes out in both auth headers", async (context) => {
  const { baseURL, seenRequests } = await proxyAccepting(context);
  const tokenFile = tokenFileHolding("first-key");
  const config = configFor({ baseURL, apiKeyCommand: readTokenCommand(tokenFile) });
  const client = makeClient(config);
  const request = { model: "claude-opus-5-5", max_tokens: 16, messages: [{ role: "user" as const, content: "hi" }] };
  await client.messages.create(request);
  fs.writeFileSync(tokenFile, JSON.stringify({ accessToken: "second-key" }));
  await client.messages.create(request);
  assert.deepEqual(
    seenRequests.map(({ bearer, apiKeyHeader }) => [bearer, apiKeyHeader]),
    [
      ["Bearer first-key", "first-key"],
      ["Bearer second-key", "second-key"],
    ],
  );
});

test("an expired key runs the refresh command once and the request is sent again", async (context) => {
  const { baseURL, seenRequests } = await proxyAccepting(context, "refreshed-key");
  const tokenFile = tokenFileHolding("expired-key");
  const message = await sayHello(configFor({ baseURL, apiKeyCommand: readTokenCommand(tokenFile), tokenRefreshCommand: writeTokenCommand(tokenFile, "refreshed-key") }));
  assert.equal(message.id, "msg_1");
  assert.deepEqual(
    seenRequests.map(({ apiKeyHeader }) => apiKeyHeader),
    ["expired-key", "refreshed-key"],
  );
});

test("a rejected key is reported when there is no refresh command or the refresh fails", async (context) => {
  const { baseURL, seenRequests } = await proxyAccepting(context, "refreshed-key");
  const apiKeyCommand = readTokenCommand(tokenFileHolding("expired-key"));
  await assert.rejects(sayHello(configFor({ baseURL, apiKeyCommand })), /401.*token expired/);
  await assert.rejects(sayHello(configFor({ baseURL, apiKeyCommand, tokenRefreshCommand: "exit 3" })), /401.*token expired/);
  assert.equal(seenRequests.length, 2);
});

test("without a key command the key comes from ANTHROPIC_API_KEY", async (context) => {
  const { baseURL, seenRequests } = await proxyAccepting(context);
  process.env.ANTHROPIC_API_KEY = "environment-key";
  context.after(() => delete process.env.ANTHROPIC_API_KEY);
  await sayHello(configFor({ baseURL }));
  assert.equal(seenRequests[0].apiKeyHeader, "environment-key");
});

test("a client is refused without a base URL or without any source for the key", () => {
  delete process.env.ANTHROPIC_API_KEY;
  assert.throws(() => makeClient(configFor({ apiKeyCommand: "echo key" })), /HARNESS_BASE_URL is not set/);
  assert.throws(() => makeClient(configFor({ baseURL: "proxy.example.test", apiKeyCommand: "echo key" })), /HARNESS_BASE_URL is not a valid URL: proxy\.example\.test\n.*https:\/\//);
  assert.throws(() => makeClient(configFor({ baseURL: "http://127.0.0.1:9" })), /HARNESS_API_KEY_COMMAND or ANTHROPIC_API_KEY/);
});

test("a key command that prints nothing usable fails with the reason", async (context) => {
  const { baseURL, seenRequests } = await proxyAccepting(context);
  await assert.rejects(sayHello(configFor({ baseURL, apiKeyCommand: "echo null" })), /printed no key/);
  assert.equal(seenRequests.length, 0);
});

test("the model ids the endpoint accepts are listed", async (context) => {
  const { baseURL, seenRequests } = await proxyAccepting(context);
  assert.deepEqual(await listModels(configFor({ baseURL, apiKeyCommand: "echo key" })), ["claude-opus-5-5"]);
  assert.match(seenRequests[0].url, /^\/v1\/models/);
});
