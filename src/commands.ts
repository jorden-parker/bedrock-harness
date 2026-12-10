import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Agent } from "./agent.js";
import { checkRegions, COMMON_REGIONS } from "./client.js";
import { CONFIG_PATH, MODEL_ALIASES, resolveModel, saveConfig, type Config, type Effort } from "./config.js";
import { costReport, formatUsd, spentToday } from "./cost.js";
import { componentPrompt, mockupPrompt, pagePrompt } from "./prompts.js";
import { color, printLine } from "./ui.js";

export interface CommandSession {
  agent: Agent;
  config: Config;
  projectRoot: string;
  send: (text: string) => Promise<void>;
  reconnectToActiveRegion: () => void;
}

interface SlashCommand {
  usage: string;
  description: string;
  run: (argument: string, session: CommandSession) => unknown;
}

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export async function printRegionCheck(config: Config, regions: string[]) {
  printLine(color.dim(`Testing ${regions.length} regions with a tiny request each...`));
  for (const result of await checkRegions(config, regions))
    printLine(`${result.ok ? color.green("✓") : color.red("✗")} ${result.region.padEnd(16)} ${result.detail}`);
}

function openInBrowser(file: string) {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const openerArguments = process.platform === "win32" ? ["/c", "start", "", file] : [file];
  spawn(opener, openerArguments, { detached: true, stdio: "ignore" }).unref();
}

function describeBudget(config: Config) {
  return `Daily budget: ${config.dailyBudgetUsd == null ? "off" : formatUsd(config.dailyBudgetUsd)} (${config.budgetMode} mode).`;
}

function promptCommand(usage: string, description: string, buildPrompt: (description: string) => string): SlashCommand {
  return {
    usage,
    description,
    run: (argument, session) => (argument ? session.send(buildPrompt(argument)) : printLine(`Usage: ${usage}`)),
  };
}

const exitCommand: SlashCommand = { usage: "/exit", description: "Quit", run: () => "exit" };

const slashCommands = new Map<string, SlashCommand>([
  [
    "plan",
    {
      usage: "/plan <feature>",
      description: "Plan mode: explore and write plans/<name>.md without changing code",
      run: async (feature, session) => {
        session.agent.planMode = true;
        printLine(color.magenta("Plan mode on. I'll explore and write a plan without changing code. Use /build to implement it."));
        if (feature) await session.send(`Plan this feature: ${feature}`);
      },
    },
  ],
  [
    "build",
    {
      usage: "/build [plan file]",
      description: "Leave plan mode and implement the plan",
      run: async (planFile, session) => {
        session.agent.planMode = false;
        printLine(color.dim("Plan mode off."));
        await session.send(`Implement ${planFile || "the plan you just wrote"}. Work through the tasks in order and verify as you go.`);
      },
    },
  ],
  ["mockup", promptCommand("/mockup <description>", "Build a self-contained HTML mockup in mockups/", mockupPrompt)],
  ["component", promptCommand("/component <desc>", "Build a React component following project conventions", componentPrompt)],
  ["page", promptCommand("/page <desc>", "Build a page or layout following project routing", pagePrompt)],
  [
    "open",
    {
      usage: "/open <file>",
      description: "Open a file (e.g. a mockup) in your default browser",
      run: (relativePath, session) => {
        if (!relativePath) return printLine("Usage: /open <file>");
        const file = path.resolve(session.projectRoot, relativePath);
        if (!fs.existsSync(file)) return printLine(color.red(`Not found: ${relativePath}`));
        openInBrowser(file);
      },
    },
  ],
  [
    "cost",
    {
      usage: "/cost",
      description: "Today's spend, by model, plus the last 7 days",
      run: (_argument, session) => {
        printLine(costReport());
        printLine(color.dim(`This session: ${formatUsd(session.agent.sessionUsd)}`));
      },
    },
  ],
  [
    "budget",
    {
      usage: "/budget <usd|off>",
      description: "Set a daily budget (warns by default; /budget stop|warn)",
      run: (setting, { config }) => {
        if (setting === "off") config.dailyBudgetUsd = null;
        else if (setting === "stop" || setting === "warn") config.budgetMode = setting;
        else if (setting && !isNaN(Number(setting))) config.dailyBudgetUsd = Number(setting);
        else return printLine(`${describeBudget(config)} Today: ${formatUsd(spentToday())}`);
        saveConfig({ dailyBudgetUsd: config.dailyBudgetUsd, budgetMode: config.budgetMode });
        printLine(color.dim(`${describeBudget(config)} Saved.`));
      },
    },
  ],
  [
    "model",
    {
      usage: "/model <opus|sonnet|haiku|id>",
      description: "Switch model (starts a fresh conversation)",
      run: (modelName, session) => {
        if (!modelName) return printLine(`Model: ${session.config.model}. Aliases: ${Object.keys(MODEL_ALIASES).join(", ")}`);
        session.config.model = resolveModel(modelName);
        session.agent.reset();
        printLine(color.dim(`Switched to ${session.config.model} and started a fresh conversation (the prompt cache is per model).`));
      },
    },
  ],
  [
    "effort",
    {
      usage: "/effort <low|medium|high|xhigh|max>",
      description: "Change thinking effort",
      run: (effort, { config }) => {
        if (!EFFORTS.includes(effort as Effort)) return printLine(`Effort: ${config.effort}. Options: ${EFFORTS.join(", ")}.`);
        config.effort = effort as Effort;
        printLine(color.dim(`Effort set to ${effort}. (Changing effort mid-conversation re-caches the history once.)`));
      },
    },
  ],
  [
    "auto",
    {
      usage: "/auto <edits|commands|off>",
      description: "Auto-approve edits or commands this session",
      run: (setting, { config }) => {
        if (setting === "edits") config.autoApproveEdits = true;
        else if (setting === "commands") config.autoApproveCommands = true;
        else if (setting === "off") config.autoApproveEdits = config.autoApproveCommands = false;
        printLine(color.dim(`Auto-approve: edits ${config.autoApproveEdits ? "on" : "off"}, commands ${config.autoApproveCommands ? "on" : "off"}.`));
      },
    },
  ],
  [
    "regions",
    {
      usage: "/regions [list]",
      description: "Test which AWS regions accept your key",
      run: async (regionList, session) => {
        await printRegionCheck(session.config, regionList ? regionList.split(/[\s,]+/) : COMMON_REGIONS);
        session.reconnectToActiveRegion();
        printLine(color.dim(`To change region: add "region" to ${CONFIG_PATH} or pass --region.`));
      },
    },
  ],
  [
    "clear",
    {
      usage: "/clear",
      description: "Start a fresh conversation",
      run: (_argument, { agent }) => {
        agent.reset();
        agent.planMode = false;
        printLine(color.dim("Started a fresh conversation."));
      },
    },
  ],
  ["help", { usage: "/help", description: "Show this help", run: () => void printLine(slashCommandHelp) }],
  ["exit", exitCommand],
]);

export const slashCommandHelp: string = [
  "Commands",
  ...[...slashCommands.values()].map(({ usage, description }) => `  ${usage.padEnd(21)} ${description}`),
  "Ctrl+C interrupts the current reply. Press it twice when idle to quit.",
].join("\n");

slashCommands.set("quit", exitCommand);

export async function runSlashCommand(input: string, session: CommandSession): Promise<boolean> {
  const [name, ...argumentWords] = input.slice(1).split(/\s+/);
  const command = slashCommands.get(name);
  if (!command) {
    printLine(color.yellow(`Unknown command /${name}. Type /help.`));
    return true;
  }
  return (await command.run(argumentWords.join(" ").trim(), session)) !== "exit";
}
