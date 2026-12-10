import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { HOME_DIR, type Config, type ModelPrice } from "./config.js";

const LEDGER = path.join(HOME_DIR, "usage.jsonl");

export interface UsageRecord {
  ts: string; // ISO timestamp
  day: string; // local YYYY-MM-DD
  model: string;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  usd: number;
  project: string;
}

type Usage = Anthropic.Beta.BetaUsage | Anthropic.Usage;

export function localDay(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function priceFor(cfg: Config, model: string): ModelPrice | undefined {
  return cfg.prices[model] ?? cfg.prices[model.replace(/^(global|us|eu)\./, "")];
}

export function costOf(cfg: Config, model: string, t: { input: number; output: number; cacheWrite: number; cacheRead: number }) {
  const p = priceFor(cfg, model);
  if (!p) return 0;
  const usd = (t.input * p.input + t.output * p.output + t.cacheWrite * p.cacheWrite + t.cacheRead * p.cacheRead) / 1e6;
  return usd * cfg.priceMultiplier;
}

/**
 * Record a response's usage. When the response has per-attempt `iterations`
 * (compaction or a refusal fallback), each attempt is billed separately.
 */
export function recordUsage(cfg: Config, model: string, usage: Usage, project: string): number {
  const iterations = (usage as Anthropic.Beta.BetaUsage).iterations;
  const parts: { model: string; input: number; output: number; cacheWrite: number; cacheRead: number }[] = [];
  if (iterations && iterations.length > 0) {
    for (const it of iterations as unknown as Array<Record<string, unknown>>) {
      parts.push({
        model: typeof it.model === "string" ? (it.model.startsWith("anthropic.") ? it.model : `anthropic.${it.model}`) : model,
        input: Number(it.input_tokens ?? 0),
        output: Number(it.output_tokens ?? 0),
        cacheWrite: Number(it.cache_creation_input_tokens ?? 0),
        cacheRead: Number(it.cache_read_input_tokens ?? 0),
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
  for (const p of parts) {
    const usd = costOf(cfg, p.model, p);
    total += usd;
    const rec: UsageRecord = { ts: now.toISOString(), day: localDay(now), project, usd, ...p };
    fs.appendFileSync(LEDGER, JSON.stringify(rec) + "\n");
  }
  return total;
}

export function readLedger(): UsageRecord[] {
  if (!fs.existsSync(LEDGER)) return [];
  return fs
    .readFileSync(LEDGER, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as UsageRecord];
      } catch {
        return [];
      }
    });
}

export function spentToday(): number {
  const today = localDay();
  return readLedger()
    .filter((r) => r.day === today)
    .reduce((s, r) => s + r.usd, 0);
}

export function fmtUsd(n: number): string {
  return n < 0.01 && n > 0 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

export function costReport(days = 7): string {
  const recs = readLedger();
  const lines: string[] = [];
  const today = localDay();
  const todays = recs.filter((r) => r.day === today);
  const byModel = new Map<string, { usd: number; input: number; output: number; cacheRead: number; cacheWrite: number }>();
  for (const r of todays) {
    const m = byModel.get(r.model) ?? { usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    m.usd += r.usd;
    m.input += r.input;
    m.output += r.output;
    m.cacheRead += r.cacheRead;
    m.cacheWrite += r.cacheWrite;
    byModel.set(r.model, m);
  }
  lines.push(`Today (${today}): ${fmtUsd(todays.reduce((s, r) => s + r.usd, 0))}`);
  for (const [model, m] of byModel) {
    lines.push(
      `  ${model.replace("anthropic.", "")}: ${fmtUsd(m.usd)}  ` +
        `(in ${m.input.toLocaleString()}, out ${m.output.toLocaleString()}, ` +
        `cache read ${m.cacheRead.toLocaleString()}, cache write ${m.cacheWrite.toLocaleString()})`,
    );
  }
  lines.push("", `Last ${days} days:`);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const day = localDay(d);
    const usd = recs.filter((r) => r.day === day).reduce((s, r) => s + r.usd, 0);
    const bar = "█".repeat(Math.min(40, Math.round(usd * 4)));
    lines.push(`  ${day}  ${fmtUsd(usd).padStart(8)}  ${bar}`);
  }
  lines.push("", "Estimates from token counts and the prices in your config. Check AWS billing for exact charges.");
  return lines.join("\n");
}
