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

export function makeClient(config: Config, region = config.region): AnthropicBedrockMantle {
  installNetGuard(allowedBedrockHosts(region, config.baseURL));
  return new AnthropicBedrockMantle({
    awsRegion: region,
    ...(config.baseURL ? { baseURL: config.baseURL } : {}),
    apiKey: getToken(),
    maxRetries: 3,
    middleware: [betaRefusalFallbackMiddleware([{ model: config.fallbackModel }])],
  });
}

export const COMMON_REGIONS = ["us-east-2", "us-east-1", "us-west-2", "us-west-1", "ca-central-1", "eu-west-1", "eu-central-1", "eu-west-2", "ap-northeast-1", "ap-southeast-2"];

export interface RegionResult {
  region: string;
  ok: boolean;
  detail: string;
}

export async function checkRegions(config: Config, regions: string[]): Promise<RegionResult[]> {
  const hosts = regions.flatMap((region) => allowedBedrockHosts(region));
  installNetGuard(hosts);
  const token = getToken();
  const results: RegionResult[] = [];
  for (const region of regions) {
    const client = new AnthropicBedrockMantle({ awsRegion: region, apiKey: token, maxRetries: 0, timeout: 20_000 });
    try {
      await client.messages.create({
        model: config.model,
        max_tokens: 16,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: "Reply with OK." }],
      });
      results.push({ region, ok: true, detail: "works" });
    } catch (error) {
      const apiError = error as { status?: number; message?: string };
      results.push({ region, ok: false, detail: apiError.status ? `HTTP ${apiError.status}: ${(apiError.message ?? "").replace(/\s*\(request_id.*$/, "").slice(0, 100)}` : (apiError.message ?? String(error)).slice(0, 120) });
    }
  }
  return results;
}
