import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { betaRefusalFallbackMiddleware } from "@anthropic-ai/sdk";
import type { Config } from "./config.js";
import { allowedBedrockHosts, installNetGuard } from "./netguard.js";

export function getToken(): string {
  const token = process.env.AWS_BEARER_TOKEN_BEDROCK;
  if (!token) {
    throw new Error(
      "AWS_BEARER_TOKEN_BEDROCK is not set. Export your Amazon Bedrock API key first:\n" +
        "  export AWS_BEARER_TOKEN_BEDROCK=<your key>",
    );
  }
  return token;
}

export function makeClient(cfg: Config, region = cfg.region): AnthropicBedrockMantle {
  installNetGuard(allowedBedrockHosts(region, cfg.baseURL));
  return new AnthropicBedrockMantle({
    awsRegion: region,
    ...(cfg.baseURL ? { baseURL: cfg.baseURL } : {}),
    // Pass the key explicitly so the SDK never falls back to the AWS
    // credential chain (which can make other network calls).
    apiKey: getToken(),
    maxRetries: 3,
    middleware: [betaRefusalFallbackMiddleware([{ model: cfg.fallbackModel }])],
  });
}

export const COMMON_REGIONS = ["us-east-2", "us-east-1", "us-west-2", "us-west-1", "ca-central-1", "eu-west-1", "eu-central-1", "eu-west-2", "ap-northeast-1", "ap-southeast-2"];

export interface RegionResult {
  region: string;
  ok: boolean;
  detail: string;
}

/**
 * Send a tiny request (about 10 tokens) to each region and report which ones
 * accept the key. Only Bedrock endpoints are contacted.
 */
export async function checkRegions(cfg: Config, regions: string[]): Promise<RegionResult[]> {
  const hosts = regions.flatMap((r) => allowedBedrockHosts(r));
  installNetGuard(hosts);
  const token = getToken();
  const results: RegionResult[] = [];
  for (const region of regions) {
    const client = new AnthropicBedrockMantle({ awsRegion: region, apiKey: token, maxRetries: 0, timeout: 20_000 });
    try {
      await client.messages.create({
        model: cfg.model,
        max_tokens: 16,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: "Reply with OK." }],
      });
      results.push({ region, ok: true, detail: "works" });
    } catch (e) {
      const err = e as { status?: number; message?: string };
      results.push({ region, ok: false, detail: err.status ? `HTTP ${err.status}: ${(err.message ?? "").replace(/\s*\(request_id.*$/, "").slice(0, 100)}` : (err.message ?? String(e)).slice(0, 120) });
    }
  }
  return results;
}
