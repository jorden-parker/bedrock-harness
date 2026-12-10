import "./isolatedHome.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Agent, BudgetExceededError } from "../src/agent.ts";
import { DEFAULT_PRICES, type Config } from "../src/config.ts";

interface ScriptedReply {
  content: object[];
  stop_reason?: string;
  model?: string;
  usage?: object;
  events?: object[];
  failure?: () => Error;
}

type Answer = string | (() => string);

const text = (reply: string) => ({ type: "text", text: reply });
const toolUse = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });

function agentWith(replies: ScriptedReply[], answers: Answer[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-project-"));
  fs.writeFileSync(path.join(root, "notes.txt"), "alpha\nbeta\n");
  const config = {
    model: "claude-opus-5-5",
    exploreModel: "claude-haiku-5-5",
    maxTokens: 1000,
    effort: "low",
    dailyBudgetUsd: null,
    budgetMode: "warn",
    autoApproveEdits: false,
    autoApproveCommands: false,
    priceMultiplier: 1,
    prices: DEFAULT_PRICES,
  } as Config;
  const requests: any[] = [];
  const stream = (request: object) => {
    requests.push(structuredClone(request));
    const reply = replies.shift();
    if (!reply) throw new Error("The script ran out of replies.");
    let onStreamEvent = (_event: object) => {};
    return {
      on(_eventName: string, listener: (event: object) => void) {
        onStreamEvent = listener;
      },
      async finalMessage() {
        if (reply.failure) throw reply.failure();
        reply.events?.forEach(onStreamEvent);
        return { stop_reason: "end_turn", model: (request as { model: string }).model, usage: { input_tokens: 0, output_tokens: 0 }, ...reply };
      },
    };
  };
  const questions: string[] = [];
  const ask = async (question: string) => {
    questions.push(question);
    const answer = answers.shift() ?? "n";
    return typeof answer === "string" ? answer : answer();
  };
  const agent = new Agent({ beta: { messages: { stream } } } as never, config, "system prompt", root, ask);
  const toolResultsSentIn = (requestIndex: number) => requests[requestIndex].messages.at(-1).content;
  return { agent, config, root, requests, questions, toolResultsSentIn };
}

function capturePrintedText(context: TestContext) {
  const printed: string[] = [];
  const writeToStdout = process.stdout.write.bind(process.stdout) as (...writeArguments: unknown[]) => boolean;
  context.mock.method(process.stdout, "write", (chunk: unknown, ...rest: unknown[]) =>
    typeof chunk === "string" ? printed.push(chunk) > 0 : writeToStdout(chunk, ...rest),
  );
  return () => printed.join("");
}

test("a streamed reply is printed and its cost is added to the session", async (context) => {
  const printedText = capturePrintedText(context);
  const { agent } = agentWith([
    {
      content: [text("Hello")],
      usage: { input_tokens: 1_000_000, output_tokens: 0 },
      events: [
        { type: "content_block_start", content_block: { type: "thinking" } },
        { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "pondering" } },
        { type: "content_block_start", content_block: { type: "text" } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } },
        { type: "content_block_start", content_block: { type: "tool_use" } },
        { type: "content_block_start", content_block: { type: "compaction" } },
        { type: "content_block_start", content_block: { type: "fallback", to: { model: "claude-opus-4-8" } } },
      ],
    },
  ]);
  await agent.run("hi");
  assert.match(printedText(), /✻ pondering\nHello\n\[Compacting .*\n\n\[Main model declined; continuing on claude-opus-4-8\]/);
  assert.equal(agent.sessionUsd, 4);
  assert.equal(agent.lastInputTokens, 1_000_000);
  assert.equal(agent.messages.length, 2);
  assert.equal(agent.busy, false);
  agent.reset();
  assert.deepEqual(agent.messages, []);
  assert.equal(agent.lastInputTokens, 0);
});

test("tool calls run and their results go back to the model", async (context) => {
  capturePrintedText(context);
  const { agent, requests, toolResultsSentIn } = agentWith([
    {
      content: [
        toolUse("read", "read_file", { path: "notes.txt" }),
        toolUse("list", "list_files", {}),
        toolUse("search", "search", { pattern: "beta" }),
        toolUse("unknown", "teleport", {}),
        toolUse("invalid", "read_file", { path: 5 }),
      ],
    },
    { content: [text("Done.")] },
  ]);
  await agent.run("look around");
  assert.equal(requests.length, 2);
  const [read, list, search, unknown, invalid] = toolResultsSentIn(1);
  assert.match(read.content, /1\talpha\n\s+2\tbeta/);
  assert.equal(list.content, "notes.txt");
  assert.equal(search.content, "notes.txt:2: beta");
  assert.deepEqual([unknown.is_error, unknown.content], [true, "Unknown tool teleport"]);
  assert.equal(invalid.is_error, true);
  assert.match(invalid.content, /^Invalid input for read_file/);
});

test("edits wait for approval and 'always' stops asking", async (context) => {
  capturePrintedText(context);
  const write = toolUse("write", "write_file", { path: "page.txt", content: "one" });
  const edit = (oldString: string, newString: string) => toolUse("edit", "edit_file", { path: "page.txt", old_string: oldString, new_string: newString });
  const { agent, config, root, questions, toolResultsSentIn } = agentWith(
    [{ content: [write] }, { content: [write] }, { content: [edit("one", "two")] }, { content: [edit("two", "three")] }, { content: [text("Done.")] }],
    ["n", "y", "always"],
  );
  await agent.run("write the page");
  assert.equal(toolResultsSentIn(1)[0].content, "The user declined this write.");
  assert.equal(toolResultsSentIn(2)[0].content, "Created page.txt (1 lines).");
  assert.equal(toolResultsSentIn(3)[0].content, "Edited page.txt (1 replacement).");
  assert.equal(toolResultsSentIn(4)[0].content, "Edited page.txt (1 replacement).");
  assert.equal(fs.readFileSync(path.join(root, "page.txt"), "utf8"), "three");
  assert.equal(questions.length, 3);
  assert.equal(config.autoApproveEdits, true);
});

test("commands run only after approval and report their exit code", async (context) => {
  capturePrintedText(context);
  const { agent, toolResultsSentIn } = agentWith(
    [
      { content: [toolUse("approved", "run_command", { command: "echo hello" }), toolUse("declined", "run_command", { command: "echo never" })] },
      { content: [text("Done.")] },
    ],
    ["yes", "n"],
  );
  await agent.run("say hello");
  const [approved, declined] = toolResultsSentIn(1);
  assert.match(approved.content, /hello\n\[exit code 0\]$/);
  assert.equal(declined.content, "The user declined to run this command.");
});

test("plan mode allows reading and writing the plan, nothing else", async (context) => {
  capturePrintedText(context);
  const { agent, config, root, requests, toolResultsSentIn } = agentWith([
    {
      content: [
        toolUse("source", "write_file", { path: "src/app.ts", content: "changed" }),
        toolUse("plan", "write_file", { path: "plans/dark-mode.md", content: "# Plan" }),
        toolUse("escape", "write_file", { path: "plans/../src/app.ts", content: "changed" }),
        toolUse("command", "run_command", { command: "echo hello" }),
        toolUse("read", "read_file", { path: "notes.txt" }),
      ],
    },
    { content: [text("Planned.")] },
  ]);
  agent.planMode = true;
  config.autoApproveEdits = config.autoApproveCommands = true;
  await agent.run("plan dark mode");
  assert.match(requests[0].messages[0].content[0].text, /^\[Plan mode is on\..*\n\nplan dark mode$/s);
  const [source, plan, escape, command, read] = toolResultsSentIn(1);
  assert.deepEqual([source.is_error, escape.is_error, command.is_error], [true, true, true]);
  assert.match(source.content, /^Plan mode is on/);
  assert.match(escape.content, /^Plan mode is on/);
  assert.equal(plan.content, "Created plans/dark-mode.md (1 lines).");
  assert.match(read.content, /alpha/);
  assert.equal(fs.existsSync(path.join(root, "src/app.ts")), false);
});

test("a refusal ends the turn", async (context) => {
  const printedText = capturePrintedText(context);
  const { agent, requests } = agentWith([{ content: [], stop_reason: "refusal" }]);
  await agent.run("do something");
  assert.equal(requests.length, 1);
  assert.match(printedText(), /The model declined this request\./);
});

test("a paused turn continues without a new user message", async (context) => {
  capturePrintedText(context);
  const { agent, requests } = agentWith([{ content: [text("Working")], stop_reason: "pause_turn" }, { content: [text("Done.")] }]);
  await agent.run("go");
  assert.deepEqual(requests[1].messages.map((message: { role: string }) => message.role), ["user", "assistant"]);
  assert.equal(agent.messages.length, 3);
});

test("tool calls cut off by max_tokens are answered with an error instead of running", async (context) => {
  const printedText = capturePrintedText(context);
  const { agent, root, questions, toolResultsSentIn } = agentWith([
    { content: [toolUse("cut", "write_file", { path: "page.txt", content: "partial" })], stop_reason: "max_tokens" },
    { content: [text("Too long")], stop_reason: "max_tokens" },
  ]);
  await agent.run("write a long page");
  const [cutOff] = toolResultsSentIn(1);
  assert.equal(cutOff.is_error, true);
  assert.match(cutOff.content, /hit max_tokens/);
  assert.equal(fs.existsSync(path.join(root, "page.txt")), false);
  assert.deepEqual(questions, []);
  assert.match(printedText(), /\[Reply hit the max_tokens limit\.\]/);
});

test("explore answers with the summary from the cheaper model", async (context) => {
  capturePrintedText(context);
  const { agent, config, requests, toolResultsSentIn } = agentWith([
    { content: [toolUse("explore", "explore", { question: "What is in the notes?" })] },
    { content: [toolUse("read", "read_file", { path: "notes.txt" }), toolUse("missing", "read_file", { path: "missing.txt" })], stop_reason: "tool_use" },
    { content: [text("The notes list alpha and beta.")] },
    { content: [text("Done.")] },
  ]);
  await agent.run("summarise the notes");
  assert.equal(requests[1].model, config.exploreModel);
  assert.deepEqual(requests[1].tools.map((tool: { name: string }) => tool.name), ["read_file", "list_files", "search"]);
  const [read, missing] = toolResultsSentIn(2);
  assert.match(read.content, /alpha/);
  assert.deepEqual([missing.is_error, missing.content], [true, "File not found: missing.txt"]);
  assert.equal(toolResultsSentIn(3)[0].content, "The notes list alpha and beta.");
});

test("a reached daily budget stops the turn in stop mode and warns in warn mode", async (context) => {
  const printedText = capturePrintedText(context);
  const { agent, config, requests } = agentWith([{ content: [text("Hello")] }]);
  config.dailyBudgetUsd = 0;
  config.budgetMode = "stop";
  await assert.rejects(agent.run("hi"), BudgetExceededError);
  assert.equal(requests.length, 0);
  assert.equal(agent.busy, false);
  config.budgetMode = "warn";
  await agent.run("hi");
  assert.equal(requests.length, 1);
  assert.match(printedText(), /Daily budget of \$0\.00 reached/);
});

test("an interrupt during a request ends the turn", async (context) => {
  const printedText = capturePrintedText(context);
  const { agent, requests } = agentWith([
    {
      content: [],
      failure: () => {
        agent.interrupt();
        return new Error("aborted");
      },
    },
  ]);
  await agent.run("hi");
  assert.equal(requests.length, 1);
  assert.match(printedText(), /\[Interrupted\]/);
  assert.equal(agent.busy, false);
});

test("an interrupt during tool calls skips the remaining ones", async (context) => {
  capturePrintedText(context);
  const write = (id: string) => toolUse(id, "write_file", { path: `${id}.txt`, content: "text" });
  const { agent, requests } = agentWith([{ content: [write("first"), write("second")] }], [
    () => {
      agent.interrupt();
      return "n";
    },
  ]);
  await agent.run("write two files");
  assert.equal(requests.length, 1);
  const [first, second] = agent.messages.at(-1)!.content as { content: string }[];
  assert.equal(first.content, "The user declined this write.");
  assert.equal(second.content, "Interrupted by the user.");
});

test("a reply that fails to parse is retried", async (context) => {
  const printedText = capturePrintedText(context);
  const { agent, requests } = agentWith([{ content: [], failure: () => new SyntaxError("Unexpected end of JSON input") }, { content: [text("Hello")] }]);
  await agent.run("hi");
  assert.equal(requests.length, 2);
  assert.match(printedText(), /retrying/);
});

test("a reply is priced by the model the response names, not the name it was requested under", async (context) => {
  capturePrintedText(context);
  const { agent, config } = agentWith([{ content: [text("Hi")], model: "claude-haiku-5-5", usage: { input_tokens: 1_000_000, output_tokens: 0 } }]);
  config.model = "the-proxy-name-for-opus";
  await agent.run("hi");
  assert.equal(agent.sessionUsd, 0.1);
});
