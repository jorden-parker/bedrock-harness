import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Price per million tokens, in USD. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite: number; // 5-minute cache write
  cacheRead: number;
}

export interface Config {
  region: string;
  /** Optional custom endpoint, e.g. a VPC interface endpoint for bedrock-mantle. */
  baseURL?: string;
  model: string; // Bedrock model id, e.g. anthropic.claude-opus-5-5
  exploreModel: string; // cheaper model used by the explore sub-agent
  fallbackModel: string; // used only if the main model declines a request
  effort: Effort;
  maxTokens: number;
  dailyBudgetUsd: number | null; // null = no cap
  budgetMode: "warn" | "stop";
  autoApproveEdits: boolean;
  autoApproveCommands: boolean;
  /** Multiplier applied to list prices (e.g. 1.1 for a regional-endpoint premium). */
  priceMultiplier: number;
  prices: Record<string, ModelPrice>;
}

export const HOME_DIR = path.join(os.homedir(), ".bedrock-harness");
export const CONFIG_PATH = path.join(HOME_DIR, "config.json");

/**
 * Default prices are Anthropic's published list prices per million tokens.
 * Amazon Bedrock sets its own prices, so check https://aws.amazon.com/bedrock/pricing/
 * and override these in ~/.bedrock-harness/config.json if they differ.
 */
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
    } catch (e) {
      throw new Error(`Could not parse ${CONFIG_PATH}: ${(e as Error).message}`);
    }
  }
  const cfg: Config = {
    ...DEFAULTS,
    ...file,
    prices: { ...DEFAULT_PRICES, ...(file.prices ?? {}) },
  };
  // Environment overrides
  const env = process.env;
  if (env.HARNESS_REGION) cfg.region = env.HARNESS_REGION;
  else if (!file.region && env.AWS_REGION) cfg.region = env.AWS_REGION;
  if (env.HARNESS_BASE_URL) cfg.baseURL = env.HARNESS_BASE_URL;
  if (env.HARNESS_MODEL) cfg.model = resolveModel(env.HARNESS_MODEL);
  if (env.HARNESS_DAILY_BUDGET) cfg.dailyBudgetUsd = Number(env.HARNESS_DAILY_BUDGET);
  return cfg;
}

export function saveConfig(patch: Partial<Config>) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  let current: Record<string, unknown> = {};
  if (fs.existsSync(CONFIG_PATH)) current = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...current, ...patch }, null, 2) + "\n");
}
