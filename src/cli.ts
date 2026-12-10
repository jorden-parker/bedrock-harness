import path from "node:path";
import { CONFIG_PATH } from "./config.js";

export interface CommandLineOptions {
  prompt: string;
  projectRoot: string;
  checkRegions: boolean;
  showHelp: boolean;
  model?: string;
  region?: string;
}

type FlagWithValue = (options: CommandLineOptions, value: string) => void;
type SwitchFlag = (options: CommandLineOptions) => void;

const setModel: FlagWithValue = (options, value) => (options.model = value);
const setProjectRoot: FlagWithValue = (options, value) => (options.projectRoot = path.resolve(value));
const showHelp: SwitchFlag = (options) => (options.showHelp = true);

const flagsWithValue = new Map<string, FlagWithValue>([
  ["--model", setModel],
  ["-m", setModel],
  ["--region", (options, value) => (options.region = value)],
  ["--cwd", setProjectRoot],
  ["-C", setProjectRoot],
]);

const switchFlags = new Map<string, SwitchFlag>([
  ["--check-regions", (options) => (options.checkRegions = true)],
  ["--help", showHelp],
  ["-h", showHelp],
]);

export function parseCommandLine(commandLineArguments: string[]): CommandLineOptions {
  const options: CommandLineOptions = { prompt: "", projectRoot: process.cwd(), checkRegions: false, showHelp: false };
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

Options
  -m, --model <name>    opus | sonnet | haiku | a Bedrock model id
  --region <region>     AWS region (default from config, else us-east-2)
  -C, --cwd <dir>       Project directory (default: current directory)
  --check-regions       Test which regions accept your key and exit

Environment
  AWS_BEARER_TOKEN_BEDROCK  Your Amazon Bedrock API key (required)
  HARNESS_DAILY_BUDGET      Daily budget in USD

Config file: ${CONFIG_PATH}`;
