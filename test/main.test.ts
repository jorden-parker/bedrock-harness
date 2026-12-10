import "./isolatedHome.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import { main } from "../src/main.ts";

process.env.ANTHROPIC_API_KEY = "test-key";
process.env.HARNESS_BASE_URL = "https://proxy.example.test/team";

function captureSession(context: TestContext) {
  const printed: string[] = [];
  const writeToStdout = process.stdout.write.bind(process.stdout) as (...writeArguments: unknown[]) => boolean;
  context.mock.method(process.stdout, "write", (chunk: unknown, ...rest: unknown[]) =>
    typeof chunk === "string" ? printed.push(chunk) > 0 : writeToStdout(chunk, ...rest),
  );
  context.mock.method(console, "log", (line: string) => printed.push(line + "\n"));
  const exit = context.mock.method(process, "exit", () => undefined as never);
  return { printedText: () => printed.join(""), exitCodes: () => exit.mock.calls.map((call) => call.arguments[0]) };
}

const projectWithPackageJson = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-project-"));
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  return root;
};

test("--help prints the usage and the slash commands without starting a session", async (context) => {
  const { printedText, exitCodes } = captureSession(context);
  await main(["--help"], Readable.from([]));
  assert.match(printedText(), /^Usage: harness \[options\] \[prompt\]/);
  assert.match(printedText(), /\/plan <feature>/);
  assert.doesNotMatch(printedText(), /Harness · /);
  assert.doesNotMatch(printedText(), /region|Amazon|AWS/i);
  assert.deepEqual(exitCodes(), []);
});

test("a piped session echoes each line, runs slash commands and ends at /exit", async (context) => {
  const { printedText, exitCodes } = captureSession(context);
  const emptyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "harness-project-"));
  await main(["-C", emptyDirectory], Readable.from(["/effort high\n/nonsense\n\n/exit\n/effort low\n"]));
  assert.match(printedText(), new RegExp(`Harness · ${emptyDirectory} · proxy\\.example\\.test\n`));
  assert.match(printedText(), /Everything you send goes only to proxy\.example\.test\./);
  assert.match(printedText(), /No package\.json here/);
  assert.match(printedText(), /› \/effort high\nEffort set to high\./);
  assert.match(printedText(), /Unknown command \/nonsense/);
  assert.doesNotMatch(printedText(), /Effort set to low/);
  assert.deepEqual(exitCodes(), [0]);
});

test("a session ends when its input closes", async (context) => {
  const { printedText, exitCodes } = captureSession(context);
  await main(["-C", projectWithPackageJson()], Readable.from([]));
  assert.doesNotMatch(printedText(), /No package\.json here/);
  assert.deepEqual(exitCodes(), [0]);
});

async function endpointAnswering(context: TestContext, status: number, body: object) {
  const endpoint = http.createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
  const configuredBaseURL = process.env.HARNESS_BASE_URL;
  process.env.HARNESS_BASE_URL = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`;
  context.after(() => {
    process.env.HARNESS_BASE_URL = configuredBaseURL;
    endpoint.close();
  });
}

test("an authentication error is explained and the session keeps going", async (context) => {
  const { printedText, exitCodes } = captureSession(context);
  await endpointAnswering(context, 403, { type: "error", error: { type: "permission_error", message: "key rejected" } });
  await main(["-C", projectWithPackageJson(), "fix", "the", "nav"], Readable.from(["/exit\n"]));
  assert.match(printedText(), /API error 403: .*key rejected/);
  assert.match(printedText(), /Check HARNESS_BASE_URL, your key, and that the endpoint allows this model\. Try: harness --models/);
  assert.deepEqual(exitCodes(), [0]);
});

test("--models prints the model ids the endpoint accepts without starting a session", async (context) => {
  const { printedText, exitCodes } = captureSession(context);
  await endpointAnswering(context, 200, { data: [{ id: "claude-opus-5-5", type: "model" }, { id: "claude-haiku-5-5", type: "model" }], has_more: false });
  await main(["--models"], Readable.from([]));
  assert.match(printedText(), /claude-opus-5-5\nclaude-haiku-5-5\n/);
  assert.doesNotMatch(printedText(), /Harness · /);
  assert.deepEqual(exitCodes(), []);
});
