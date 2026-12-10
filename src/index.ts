#!/usr/bin/env node
import readline from "node:readline/promises";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APIError } from "@anthropic-ai/sdk";
import { Agent, BudgetExceededError } from "./agent.js";
import { checkRegions, COMMON_REGIONS, makeClient } from "./client.js";
import { CONFIG_PATH, loadConfig, MODEL_ALIASES, resolveModel, saveConfig, type Effort } from "./config.js";
import { costReport, fmtUsd, spentToday } from "./cost.js";
import { buildSystemPrompt, componentPrompt, mockupPrompt, pagePrompt } from "./prompts.js";
import { c, line } from "./ui.js";

const HELP = `Commands
  /plan <feature>       Plan mode: explore and write plans/<name>.md without changing code
  /build [plan file]    Leave plan mode and implement the plan
  /mockup <description> Build a self-contained HTML mockup in mockups/
  /component <desc>     Build a React component following project conventions
  /page <desc>          Build a page or layout following project routing
  /open <file>          Open a file (e.g. a mockup) in your default browser
  /cost                 Today's spend, by model, plus the last 7 days
  /budget <usd|off>     Set a daily budget (warns by default; /budget stop|warn)
  /model <opus|sonnet|haiku|id>  Switch model (starts a fresh conversation)
  /effort <low|medium|high|xhigh|max>  Change thinking effort
  /auto <edits|commands|off>  Auto-approve edits or commands this session
  /regions [list]       Test which AWS regions accept your key
  /clear                Start a fresh conversation
  /help                 Show this help
  /exit                 Quit
Ctrl+C interrupts the current reply. Press it twice when idle to quit.`;

function parseArgs(argv: string[]) {
  const args = { prompt: "" as string, cwd: process.cwd(), regions: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--model" || a === "-m") process.env.HARNESS_MODEL = argv[++i];
    else if (a === "--region") process.env.HARNESS_REGION = argv[++i];
    else if (a === "--cwd" || a === "-C") args.cwd = path.resolve(argv[++i]);
    else if (a === "--check-regions") args.regions = true;
    else if (a === "--help" || a === "-h") {
      console.log(`Usage: harness [options] [prompt]

Options
  -m, --model <name>    opus | sonnet | haiku | a Bedrock model id
  --region <region>     AWS region (default from config, else us-east-2)
  -C, --cwd <dir>       Project directory (default: current directory)
  --check-regions       Test which regions accept your key and exit

Environment
  AWS_BEARER_TOKEN_BEDROCK  Your Amazon Bedrock API key (required)
  HARNESS_DAILY_BUDGET      Daily budget in USD

Config file: ${CONFIG_PATH}

${HELP}`);
      process.exit(0);
    } else rest.push(a);
  }
  args.prompt = rest.join(" ");
  return args;
}

function openInBrowser(file: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const argv = process.platform === "win32" ? ["/c", "start", "", file] : [file];
  spawn(cmd, argv, { detached: true, stdio: "ignore" }).unref();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();

  if (args.regions) {
    line(c.dim(`Testing ${COMMON_REGIONS.length} regions with a tiny request each...`));
    for (const r of await checkRegions(cfg, COMMON_REGIONS)) line(`${r.ok ? c.green("✓") : c.red("✗")} ${r.region.padEnd(16)} ${r.detail}`);
    return;
  }

  const root = args.cwd;
  const client = makeClient(cfg);
  const system = buildSystemPrompt(root);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  // One queue for every line typed, so approval prompts and the main prompt
  // never race each other for input (also makes piped input work).
  const queue: string[] = [];
  const waiters: ((l: string | null) => void)[] = [];
  let closed = false;
  rl.on("line", (l) => {
    const w = waiters.shift();
    if (w) w(l);
    else queue.push(l);
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length) waiters.shift()!(null);
  });
  const nextLine = (): Promise<string | null> =>
    queue.length ? Promise.resolve(queue.shift()!) : closed ? Promise.resolve(null) : new Promise((r) => waiters.push(r));
  const ask = async (q: string) => {
    process.stdout.write(q);
    const l = await nextLine();
    if (!process.stdin.isTTY) process.stdout.write((l ?? "") + "\n");
    return l ?? "n";
  };
  let agent = new Agent(client, cfg, system, root, ask);

  let lastSigint = 0;
  rl.on("SIGINT", () => {
    if (agent.busy) {
      agent.interrupt();
      return;
    }
    const now = Date.now();
    if (now - lastSigint < 1500) {
      line();
      rl.close();
      process.exit(0);
    }
    lastSigint = now;
    line(c.dim("\n(Press Ctrl+C again to quit)"));
    rl.write("", { ctrl: true, name: "u" });
    prompt();
  });

  const status = () => {
    const model = cfg.model.replace("anthropic.", "");
    const ctx = agent.lastInputTokens ? ` · ctx ${Math.round(agent.lastInputTokens / 1000)}k` : "";
    const budget = cfg.dailyBudgetUsd != null ? `/${fmtUsd(cfg.dailyBudgetUsd)}` : "";
    const mode = agent.planMode ? c.magenta(" · PLAN") : "";
    return c.dim(`${model} · ${cfg.effort}${ctx} · session ${fmtUsd(agent.sessionUsd)} · today ${fmtUsd(spentToday())}${budget}`) + mode;
  };
  const prompt = () => {
    rl.setPrompt(`${status()}\n${c.bold(c.cyan("› "))}`);
    rl.prompt();
  };

  const send = async (text: string) => {
    try {
      await agent.run(text);
    } catch (e) {
      if (e instanceof BudgetExceededError) line(c.yellow(e.message));
      else if (e instanceof APIError) {
        line(c.red(`\nBedrock error ${e.status ?? ""}: ${e.message}`));
        if (e.status === 401 || e.status === 403)
          line(c.yellow("Check your key, its region, and that the model is enabled. Try: harness --check-regions"));
        if (e.status === 404) line(c.yellow(`Model ${cfg.model} may not be available in ${cfg.region}. Try /model sonnet or --check-regions.`));
      } else line(c.red(`\nError: ${(e as Error).message}`));
    }
  };

  line(c.bold("Bedrock harness") + c.dim(` · ${root} · region ${cfg.region}`));
  line(c.dim("Type /help for commands. Everything you send goes only to Amazon Bedrock."));
  if (!fs.existsSync(path.join(root, "package.json"))) line(c.yellow("No package.json here. Use -C <dir> to point at your project."));

  if (args.prompt) await send(args.prompt);

  const handle = async (input: string): Promise<boolean> => {
    const text = input.trim();
    if (!text) return true;
    if (!text.startsWith("/")) {
      await send(text);
      return true;
    }
    const [cmd, ...restParts] = text.slice(1).split(/\s+/);
    const rest = restParts.join(" ").trim();
    switch (cmd) {
      case "exit":
      case "quit":
        return false;
      case "help":
        line(HELP);
        break;
      case "clear":
        agent.reset();
        agent.planMode = false;
        line(c.dim("Started a fresh conversation."));
        break;
      case "cost":
        line(costReport());
        line(c.dim(`This session: ${fmtUsd(agent.sessionUsd)}`));
        break;
      case "budget":
        if (rest === "off") cfg.dailyBudgetUsd = null;
        else if (rest === "stop" || rest === "warn") cfg.budgetMode = rest;
        else if (rest && !isNaN(Number(rest))) cfg.dailyBudgetUsd = Number(rest);
        else {
          line(`Daily budget: ${cfg.dailyBudgetUsd == null ? "off" : fmtUsd(cfg.dailyBudgetUsd)} (${cfg.budgetMode} mode). Today: ${fmtUsd(spentToday())}`);
          break;
        }
        saveConfig({ dailyBudgetUsd: cfg.dailyBudgetUsd, budgetMode: cfg.budgetMode });
        line(c.dim(`Daily budget: ${cfg.dailyBudgetUsd == null ? "off" : fmtUsd(cfg.dailyBudgetUsd)} (${cfg.budgetMode} mode). Saved.`));
        break;
      case "model":
        if (!rest) {
          line(`Model: ${cfg.model}. Aliases: ${Object.keys(MODEL_ALIASES).join(", ")}`);
          break;
        }
        cfg.model = resolveModel(rest);
        agent.reset();
        line(c.dim(`Switched to ${cfg.model} and started a fresh conversation (the prompt cache is per model).`));
        break;
      case "effort":
        if (!["low", "medium", "high", "xhigh", "max"].includes(rest)) {
          line(`Effort: ${cfg.effort}. Options: low, medium, high, xhigh, max.`);
          break;
        }
        cfg.effort = rest as Effort;
        line(c.dim(`Effort set to ${rest}. (Changing effort mid-conversation re-caches the history once.)`));
        break;
      case "auto":
        if (rest === "edits") cfg.autoApproveEdits = true;
        else if (rest === "commands") cfg.autoApproveCommands = true;
        else if (rest === "off") cfg.autoApproveEdits = cfg.autoApproveCommands = false;
        line(c.dim(`Auto-approve: edits ${cfg.autoApproveEdits ? "on" : "off"}, commands ${cfg.autoApproveCommands ? "on" : "off"}.`));
        break;
      case "plan":
        agent.planMode = true;
        line(c.magenta("Plan mode on. I'll explore and write a plan without changing code. Use /build to implement it."));
        if (rest) await send(`Plan this feature: ${rest}`);
        break;
      case "build": {
        agent.planMode = false;
        const target = rest || "the plan you just wrote";
        line(c.dim("Plan mode off."));
        await send(`Implement ${target}. Work through the tasks in order and verify as you go.`);
        break;
      }
      case "mockup":
        if (!rest) line("Usage: /mockup <description>");
        else await send(mockupPrompt(rest));
        break;
      case "component":
        if (!rest) line("Usage: /component <description>");
        else await send(componentPrompt(rest));
        break;
      case "page":
        if (!rest) line("Usage: /page <description>");
        else await send(pagePrompt(rest));
        break;
      case "open": {
        if (!rest) {
          line("Usage: /open <file>");
          break;
        }
        const file = path.resolve(root, rest);
        if (!fs.existsSync(file)) line(c.red(`Not found: ${rest}`));
        else openInBrowser(file);
        break;
      }
      case "regions": {
        const list = rest ? rest.split(/[\s,]+/) : COMMON_REGIONS;
        line(c.dim(`Testing ${list.length} regions with a tiny request each...`));
        for (const r of await checkRegions(cfg, list)) line(`${r.ok ? c.green("✓") : c.red("✗")} ${r.region.padEnd(16)} ${r.detail}`);
        // Restore the guard to the active region only.
        const fresh = makeClient(cfg);
        agent = Object.assign(new Agent(fresh, cfg, system, root, ask), {
          messages: agent.messages,
          planMode: agent.planMode,
          sessionUsd: agent.sessionUsd,
        });
        line(c.dim(`To change region: add "region" to ${CONFIG_PATH} or pass --region.`));
        break;
      }
      default:
        line(c.yellow(`Unknown command /${cmd}. Type /help.`));
    }
    return true;
  };

  for (;;) {
    prompt();
    const input = await nextLine();
    if (input === null) break;
    if (!process.stdin.isTTY) line(input);
    if (!(await handle(input))) break;
  }
  rl.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(c.red((e as Error).message));
  process.exit(1);
});
