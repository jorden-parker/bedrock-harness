import readline from "node:readline/promises";
import fs from "node:fs";
import path from "node:path";
import { APIError } from "@anthropic-ai/sdk";
import { Agent, BudgetExceededError } from "./agent.js";
import { commandLineUsage, parseCommandLine } from "./cli.js";
import { makeClient } from "./client.js";
import { printModels, runSlashCommand, slashCommandHelp, type CommandSession } from "./commands.js";
import { loadConfig, loadEnvFile } from "./config.js";
import { runSubcommand } from "./install.js";
import { formatUsd, spentToday } from "./cost.js";
import { buildSystemPrompt } from "./prompts.js";
import { color, print, printLine } from "./ui.js";

const DOUBLE_INTERRUPT_WINDOW_MS = 1500;

type SessionInput = NodeJS.ReadableStream & { isTTY?: boolean };

export function start(envFile: string) {
  loadEnvFile(envFile);
  main().catch((error) => {
    console.error(color.red((error as Error).message));
    process.exit(1);
  });
}

export async function main(commandLineArguments = process.argv.slice(2), input: SessionInput = process.stdin) {
  const options = parseCommandLine(commandLineArguments);
  if (options.showHelp) {
    console.log(`${commandLineUsage}\n\n${slashCommandHelp}`);
    return;
  }
  if (options.subcommand) return runSubcommand(options.subcommand, options.completionShell);
  if (options.model) process.env.HARNESS_MODEL = options.model;
  const config = loadConfig();
  if (options.listModels) return printModels(config);

  const projectRoot = options.projectRoot;
  const systemPrompt = buildSystemPrompt(projectRoot);

  const terminal = readline.createInterface({ input, output: process.stdout, terminal: input.isTTY });
  const pendingLines: string[] = [];
  const lineWaiters: ((typedLine: string | null) => void)[] = [];
  let inputClosed = false;
  terminal.on("line", (typedLine) => {
    const waiter = lineWaiters.shift();
    if (waiter) waiter(typedLine);
    else pendingLines.push(typedLine);
  });
  terminal.on("close", () => {
    inputClosed = true;
    while (lineWaiters.length) lineWaiters.shift()!(null);
  });
  const waitForLine = (): Promise<string | null> =>
    pendingLines.length
      ? Promise.resolve(pendingLines.shift()!)
      : inputClosed
        ? Promise.resolve(null)
        : new Promise((resolve) => lineWaiters.push(resolve));
  const nextLine = async () => {
    const typedLine = await waitForLine();
    if (!input.isTTY) printLine(typedLine ?? "");
    return typedLine;
  };
  const ask = async (question: string) => {
    process.stdout.write(question);
    return (await nextLine()) ?? "n";
  };

  const send = async (text: string) => {
    try {
      await session.agent.run(text);
    } catch (error) {
      if (error instanceof BudgetExceededError) printLine(color.yellow(error.message));
      else if (error instanceof APIError) {
        printLine(color.red(`\nAPI error ${error.status ?? ""}: ${error.message}`));
        if (error.status === 401 || error.status === 403)
          printLine(color.yellow("Check HARNESS_BASE_URL, your key, and that the endpoint allows this model. Try: harness --models"));
        if (error.status === 404) printLine(color.yellow(`${endpointHost} may not know the model ${config.model}. Try /models, then /model <id>.`));
      } else printLine(color.red(`\nError: ${(error as Error).message}`));
    }
  };

  const session: CommandSession = { agent: new Agent(makeClient(config), config, systemPrompt, projectRoot, ask), config, projectRoot, send };
  const endpointHost = new URL(config.baseURL!).hostname;

  const statusLine = () => {
    const { agent } = session;
    const context = agent.lastInputTokens ? ` · ctx ${Math.round(agent.lastInputTokens / 1000)}k` : "";
    const budget = config.dailyBudgetUsd != null ? `/${formatUsd(config.dailyBudgetUsd)}` : "";
    const mode = agent.planMode ? color.magenta(" · PLAN") : "";
    return color.dim(`${config.model} · ${config.effort}${context} · session ${formatUsd(agent.sessionUsd)} · today ${formatUsd(spentToday())}${budget}`) + mode;
  };
  const showPrompt = () => {
    const prompt = `${statusLine()}\n${color.bold(color.cyan("› "))}`;
    if (!input.isTTY) return print(prompt);
    terminal.setPrompt(prompt);
    terminal.prompt();
  };

  let lastInterruptAt = 0;
  terminal.on("SIGINT", () => {
    if (session.agent.busy) return session.agent.interrupt();
    const now = Date.now();
    if (now - lastInterruptAt < DOUBLE_INTERRUPT_WINDOW_MS) {
      printLine();
      terminal.close();
      process.exit(0);
    }
    lastInterruptAt = now;
    printLine(color.dim("\n(Press Ctrl+C again to quit)"));
    terminal.write("", { ctrl: true, name: "u" });
    showPrompt();
  });

  printLine(color.bold("Harness") + color.dim(` · ${projectRoot} · ${endpointHost}`));
  printLine(color.dim(`Type /help for commands. Everything you send goes only to ${endpointHost}.`));
  if (!fs.existsSync(path.join(projectRoot, "package.json"))) printLine(color.yellow("No package.json here. Use -C <dir> to point at your project."));

  if (options.prompt) await send(options.prompt);

  for (;;) {
    showPrompt();
    const text = ((await nextLine()) ?? "/exit").trim();
    if (text.startsWith("/")) {
      if (!(await runSlashCommand(text, session))) break;
    } else if (text) await send(text);
  }
  terminal.close();
  process.exit(0);
}
