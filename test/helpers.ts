import { DEFAULT_PRICES } from "../src/config.ts";
import { costOf as realCostOf } from "../src/cost.ts";
import type { Config } from "../src/config.ts";
export const DEFAULT_PRICES_FOR_TEST = DEFAULT_PRICES;
export const costOf = (cfg: Pick<Config, "prices" | "priceMultiplier">, model: string, t: Parameters<typeof realCostOf>[2]) =>
  realCostOf(cfg as Config, model, t);
