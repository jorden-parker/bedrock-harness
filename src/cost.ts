import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { HOME_DIR, type Config, type ModelPrice } from "./config.js";

const LEDGER_PATH = path.join(HOME_DIR, "usage.jsonl");

export interface UsageRecord {
  ts: string;
  day: string;
  model: string;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  usd: number;
  project: string;
}

type Usage = Anthropic.Beta.BetaUsage | Anthropic.Usage;

export function localDay(date = new Date()): string {
  const twoDigits = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

function priceFor(config: Config, model: string): ModelPrice | undefined {
  return config.prices[model] ?? config.prices[model.replace(/^(global|us|eu)\./, "")];
}

export function costOf(config: Config, model: string, tokens: { input: number; output: number; cacheWrite: number; cacheRead: number }) {
  const price = priceFor(config, model);
  if (!price) return 0;
  const costUsd = (tokens.input * price.input + tokens.output * price.output + tokens.cacheWrite * price.cacheWrite + tokens.cacheRead * price.cacheRead) / 1e6;
  return costUsd * config.priceMultiplier;
}

export function recordUsage(config: Config, model: string, usage: Usage, project: string): number {
  const iterations = (usage as Anthropic.Beta.BetaUsage).iterations;
  const parts: { model: string; input: number; output: number; cacheWrite: number; cacheRead: number }[] = [];
  if (iterations && iterations.length > 0) {
    for (const iteration of iterations as unknown as Array<Record<string, unknown>>) {
      parts.push({
        model: typeof iteration.model === "string" ? (iteration.model.startsWith("anthropic.") ? iteration.model : `anthropic.${iteration.model}`) : model,
        input: Number(iteration.input_tokens ?? 0),
        output: Number(iteration.output_tokens ?? 0),
        cacheWrite: Number(iteration.cache_creation_input_tokens ?? 0),
        cacheRead: Number(iteration.cache_read_input_tokens ?? 0),
      });
    }
  } else {
    parts.push({
      model,
      input: usage.input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
    });
  }
  fs.mkdirSync(HOME_DIR, { recursive: true });
  let total = 0;
  const now = new Date();
  for (const part of parts) {
    const costUsd = costOf(config, part.model, part);
    total += costUsd;
    const record: UsageRecord = { ts: now.toISOString(), day: localDay(now), project, usd: costUsd, ...part };
    fs.appendFileSync(LEDGER_PATH, JSON.stringify(record) + "\n");
  }
  return total;
}

export function readLedger(): UsageRecord[] {
  if (!fs.existsSync(LEDGER_PATH)) return [];
  return fs
    .readFileSync(LEDGER_PATH, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as UsageRecord];
      } catch {
        return [];
      }
    });
}

export function spentToday(): number {
  const today = localDay();
  return readLedger()
    .filter((record) => record.day === today)
    .reduce((total, record) => total + record.usd, 0);
}

export function formatUsd(amount: number): string {
  return amount < 0.01 && amount > 0 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`;
}

export function costReport(days = 7): string {
  const records = readLedger();
  const lines: string[] = [];
  const today = localDay();
  const todaysRecords = records.filter((record) => record.day === today);
  const byModel = new Map<string, { usd: number; input: number; output: number; cacheRead: number; cacheWrite: number }>();
  for (const record of todaysRecords) {
    const totals = byModel.get(record.model) ?? { usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    totals.usd += record.usd;
    totals.input += record.input;
    totals.output += record.output;
    totals.cacheRead += record.cacheRead;
    totals.cacheWrite += record.cacheWrite;
    byModel.set(record.model, totals);
  }
  lines.push(`Today (${today}): ${formatUsd(todaysRecords.reduce((total, record) => total + record.usd, 0))}`);
  for (const [model, totals] of byModel) {
    lines.push(
      `  ${model.replace("anthropic.", "")}: ${formatUsd(totals.usd)}  ` +
        `(in ${totals.input.toLocaleString()}, out ${totals.output.toLocaleString()}, ` +
        `cache read ${totals.cacheRead.toLocaleString()}, cache write ${totals.cacheWrite.toLocaleString()})`,
    );
  }
  lines.push("", `Last ${days} days:`);
  for (let daysAgo = days - 1; daysAgo >= 0; daysAgo--) {
    const date = new Date();
    date.setDate(date.getDate() - daysAgo);
    const day = localDay(date);
    const dayUsd = records.filter((record) => record.day === day).reduce((total, record) => total + record.usd, 0);
    const bar = "█".repeat(Math.min(40, Math.round(dayUsd * 4)));
    lines.push(`  ${day}  ${formatUsd(dayUsd).padStart(8)}  ${bar}`);
  }
  lines.push("", "Estimates from token counts and the prices in your config. Check AWS billing for exact charges.");
  return lines.join("\n");
}
