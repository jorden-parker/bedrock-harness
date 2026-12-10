import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export interface Config {
  region: string;
  baseURL?: string;
  model: string;
  exploreModel: string;
  fallbackModel: string;
  effort: Effort;
  maxTokens: number;
  dailyBudgetUsd: number | null;
  budgetMode: "warn" | "stop";
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  priceMultiplier: number;
  prices: Record<string, ModelPrice>;
}

export const HOME_DIR = path.join(os.homedir(), ".bedrock-harness");
export const CONFIG_PATH = path.join(HOME_DIR, "config.json");

export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "anthropic.claude-opus-5-5": { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  "anthropic.claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  "anthropic.claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "anthropic.claude-opus-4-8": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
};

export const MODEL_ALIASES: Record<string, string> = {
  opus: "anthropic.claude-opus-5-5",
  sonnet: "anthropic.claude-sonnet-5-5",
  haiku: "anthropic.claude-haiku-5-5",
};

export function resolveModel(name: string): string {
  if (MODEL_ALIASES[name]) return MODEL_ALIASES[name];
  return name.startsWith("anthropic.") ? name : `anthropic.${name}`;
}

const DEFAULTS: Config = {
  region: "us-east-2",
  model: "anthropic.claude-opus-5-5",
  exploreModel: "anthropic.claude-haiku-5-5",
  fallbackModel: "anthropic.claude-opus-4-8",
  effort: "medium",
  maxTokens: 64000,
  dailyBudgetUsd: null,
  budgetMode: "warn",
  autoApproveEdits: false,
  autoApproveCommands: false,
  priceMultiplier: 1,
  prices: DEFAULT_PRICES,
};

export function loadConfig(): Config {
  let file: Partial<Config> = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      file = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch (error) {
      throw new Error(`Could not parse ${CONFIG_PATH}: ${(error as Error).message}`);
    }
  }
  const config: Config = {
    ...DEFAULTS,
    ...file,
    prices: { ...DEFAULT_PRICES, ...(file.prices ?? {}) },
  };
  const environment = process.env;
  if (environment.HARNESS_REGION) config.region = environment.HARNESS_REGION;
  else if (!file.region && environment.AWS_REGION) config.region = environment.AWS_REGION;
  if (environment.HARNESS_BASE_URL) config.baseURL = environment.HARNESS_BASE_URL;
  if (environment.HARNESS_MODEL) config.model = resolveModel(environment.HARNESS_MODEL);
  if (environment.HARNESS_DAILY_BUDGET) config.dailyBudgetUsd = Number(environment.HARNESS_DAILY_BUDGET);
  return config;
}

export function saveConfig(patch: Partial<Config>) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  let current: Record<string, unknown> = {};
  if (fs.existsSync(CONFIG_PATH)) current = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...current, ...patch }, null, 2) + "\n");
}
