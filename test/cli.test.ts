import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseCommandLine } from "../src/cli.ts";
import { runSlashCommand, slashCommandHelp, type CommandSession } from "../src/commands.ts";
import type { Config } from "../src/config.ts";
import { mockupPrompt } from "../src/prompts.ts";

test("command line flags and the prompt are parsed", () => {
  const options = parseCommandLine(["-m", "sonnet", "-C", "app", "fix", "the", "nav"]);
  assert.equal(options.model, "sonnet");
  assert.equal(options.projectRoot, path.resolve("app"));
  assert.equal(options.prompt, "fix the nav");
  assert.equal(options.listModels, false);
  assert.equal(parseCommandLine(["--region", "eu-west-1"]).prompt, "--region eu-west-1");
  assert.equal(options.showHelp, false);
});

test("long flag names and switches are parsed", () => {
  const options = parseCommandLine(["--model", "haiku", "--cwd", "/srv/site", "--models", "--help"]);
  assert.equal(options.model, "haiku");
  assert.equal(options.projectRoot, "/srv/site");
  assert.equal(options.listModels, true);
  assert.equal(options.showHelp, true);
  assert.equal(parseCommandLine(["-h"]).showHelp, true);
});

function fakeSession() {
  const sentMessages: string[] = [];
  const config = { autoApproveEdits: false, autoApproveCommands: false, effort: "medium" } as Config;
  const agent = { planMode: false, sessionUsd: 0, messages: [], reset() {} };
  const session = {
    agent,
    config,
    projectRoot: "/project",
    send: async (text: string) => {
      sentMessages.push(text);
    },
  } as unknown as CommandSession;
  return { session, sentMessages, config, agent };
}

test("exit and quit end the session, other commands keep it going", async () => {
  const { session } = fakeSession();
  assert.equal(await runSlashCommand("/exit", session), false);
  assert.equal(await runSlashCommand("/quit", session), false);
  assert.equal(await runSlashCommand("/nonsense", session), true);
});

test("slash commands change the session config", async () => {
  const { session, config } = fakeSession();
  await runSlashCommand("/auto edits", session);
  await runSlashCommand("/effort high", session);
  assert.equal(config.autoApproveEdits, true);
  assert.equal(config.effort, "high");
  await runSlashCommand("/effort bogus", session);
  assert.equal(config.effort, "high");
});

test("prompt commands send their prompt only when given a description", async () => {
  const { session, sentMessages } = fakeSession();
  await runSlashCommand("/mockup", session);
  assert.deepEqual(sentMessages, []);
  await runSlashCommand("/mockup pricing page", session);
  assert.deepEqual(sentMessages, [mockupPrompt("pricing page")]);
});

test("plan and build toggle plan mode", async () => {
  const { session, agent, sentMessages } = fakeSession();
  await runSlashCommand("/plan dark mode", session);
  assert.equal(agent.planMode, true);
  assert.deepEqual(sentMessages, ["Plan this feature: dark mode"]);
  await runSlashCommand("/build", session);
  assert.equal(agent.planMode, false);
});

test("help lists every command", () => {
  for (const name of ["plan", "build", "mockup", "component", "page", "open", "cost", "budget", "model", "models", "effort", "auto", "clear", "help", "exit"])
    assert.match(slashCommandHelp, new RegExp(`/${name}\\b`));
  assert.doesNotMatch(slashCommandHelp, /region/i);
});
