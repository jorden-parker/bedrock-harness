import path from "node:path";
import { CONFIG_PATH, ENV_FILE, LOCAL_ENV_FILE, PACKAGE_ROOT } from "./config.js";

export const subcommands = ["install", "update", "uninstall", "completions"] as const;
export type Subcommand = (typeof subcommands)[number];

interface CommandLineOptions {
  subcommand?: Subcommand;
  completionShell?: string;
  prompt: string;
  projectRoot: string;
  listModels: boolean;
  showHelp: boolean;
  model?: string;
}

type FlagWithValue = (options: CommandLineOptions, value: string) => void;
type SwitchFlag = (options: CommandLineOptions) => void;

const setModel: FlagWithValue = (options, value) => (options.model = value);
const setProjectRoot: FlagWithValue = (options, value) => (options.projectRoot = path.resolve(value));
const showHelp: SwitchFlag = (options) => (options.showHelp = true);

const flagsWithValue = new Map<string, FlagWithValue>([
  ["--model", setModel],
  ["-m", setModel],
  ["--cwd", setProjectRoot],
  ["-C", setProjectRoot],
]);

const switchFlags = new Map<string, SwitchFlag>([
  ["--models", (options) => (options.listModels = true)],
  ["--help", showHelp],
  ["-h", showHelp],
]);

export const commandLineFlags = [...flagsWithValue.keys(), ...switchFlags.keys()];

function subcommandIn(commandLineArguments: string[]): Subcommand | undefined {
  const subcommand = subcommands.find((name) => name === commandLineArguments[0]);
  const longestForm = subcommand === "completions" ? 2 : 1;
  return commandLineArguments.length <= longestForm ? subcommand : undefined;
}

export function parseCommandLine(commandLineArguments: string[]): CommandLineOptions {
  const options: CommandLineOptions = { prompt: "", projectRoot: process.cwd(), listModels: false, showHelp: false };
  options.subcommand = subcommandIn(commandLineArguments);
  if (options.subcommand) return { ...options, completionShell: commandLineArguments[1] };
  const promptWords: string[] = [];
  for (let index = 0; index < commandLineArguments.length; index++) {
    const argument = commandLineArguments[index];
    const flagWithValue = flagsWithValue.get(argument);
    const switchFlag = switchFlags.get(argument);
    if (flagWithValue) flagWithValue(options, commandLineArguments[++index]);
    else if (switchFlag) switchFlag(options);
    else promptWords.push(argument);
  }
  options.prompt = promptWords.join(" ");
  return options;
}

export const commandLineUsage = `Usage: harness [options] [prompt]
       harness install | update | uninstall | completions <bash|zsh|fish>

Commands
  install               Put harness on your PATH (~/.local/bin) and add shell completions
  update                Pull the latest version, rebuild and reinstall
  uninstall             Remove the launcher and shell completions
  completions <shell>   Print the completion script for bash, zsh or fish

Options
  -m, --model <name>    opus | sonnet | haiku | a model id your endpoint accepts
  -C, --cwd <dir>       Project directory (default: current directory)
  --models              List the model ids your endpoint accepts and exit

Environment
  HARNESS_BASE_URL               The Anthropic-compatible endpoint to talk to, such as your proxy (required)
  HARNESS_API_KEY_COMMAND        Shell command that prints the API key; runs before every request
  ANTHROPIC_API_KEY              The API key, when there is no key command
  HARNESS_TOKEN_REFRESH_COMMAND  Shell command that renews an expired key; runs when the endpoint answers 401
  HARNESS_DAILY_BUDGET           Daily budget in USD

Config file: ${CONFIG_PATH}
Env file:    ${PACKAGE_ROOT}/${ENV_FILE} (same variables; the environment wins)
             \`pnpm dev\` reads ${LOCAL_ENV_FILE} there instead, for a proxy running on this machine`;
