import { DEFAULT_PRICES } from "../src/config.ts";
import { costOf as realCostOf } from "../src/cost.ts";
import type { Config } from "../src/config.ts";
export const DEFAULT_PRICES_FOR_TEST = DEFAULT_PRICES;
export const costOf = (config: Pick<Config, "prices" | "priceMultiplier">, model: string, tokens: Parameters<typeof realCostOf>[2]) =>
  realCostOf(config as Config, model, tokens);
