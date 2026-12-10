import { exec } from "node:child_process";
import { promisify } from "node:util";
import Anthropic, { betaRefusalFallbackMiddleware } from "@anthropic-ai/sdk";
import { PACKAGE_ROOT, type Config } from "./config.js";
import { installNetGuard } from "./netguard.js";
import { color, printLine } from "./ui.js";

const runShellCommand = promisify(exec);
const BEARER_PREFIX = "Bearer ";

async function readApiKey(config: Config): Promise<string> {
  if (!config.apiKeyCommand) return process.env.ANTHROPIC_API_KEY ?? "";
  const apiKey = (await runShellCommand(config.apiKeyCommand)).stdout.trim();
  if (!apiKey || apiKey === "null") throw new Error(`The key command printed no key: ${config.apiKeyCommand}`);
  return apiKey;
}

function withKeyInBothAuthHeaders(request: RequestInit | undefined, renewedKey?: string): RequestInit {
  const headers = new Headers(request?.headers);
  const apiKey = renewedKey ?? headers.get("authorization")?.slice(BEARER_PREFIX.length) ?? "";
  headers.set("authorization", BEARER_PREFIX + apiKey);
  headers.set("x-api-key", apiKey);
  return { ...request, headers };
}

async function fetchRenewingAnExpiredKey(config: Config, url: Parameters<typeof fetch>[0], request?: RequestInit): Promise<Response> {
  const response = await fetch(url, withKeyInBothAuthHeaders(request));
  if (response.status !== 401 || !config.tokenRefreshCommand) return response;
  printLine(color.dim("\n[The endpoint rejected the key; running the token refresh command]"));
  let renewedKey: string;
  try {
    await runShellCommand(config.tokenRefreshCommand, { signal: request?.signal ?? undefined });
    renewedKey = await readApiKey(config);
  } catch (error) {
    printLine(color.yellow(`Token refresh failed: ${(error as Error).message.trim()}`));
    return response;
  }
  return fetch(url, withKeyInBothAuthHeaders(request, renewedKey));
}

export function makeClient(config: Config): Anthropic {
  if (!config.baseURL)
    throw new Error(`HARNESS_BASE_URL is not set. Export it, or put it in .env (.env.local for pnpm dev) in ${PACKAGE_ROOT}:\n  HARNESS_BASE_URL=https://<your proxy>`);
  if (!URL.canParse(config.baseURL))
    throw new Error(`HARNESS_BASE_URL is not a valid URL: ${config.baseURL}\nInclude the scheme, for example https://proxy.example.com`);
  if (!config.apiKeyCommand && !process.env.ANTHROPIC_API_KEY)
    throw new Error("No API key. Set HARNESS_API_KEY_COMMAND or ANTHROPIC_API_KEY:\n  export HARNESS_API_KEY_COMMAND=\"jq -r '<field>' ~/<token file>\"");
  installNetGuard([new URL(config.baseURL).hostname]);
  return new Anthropic({
    baseURL: config.baseURL,
    apiKey: () => readApiKey(config),
    fetch: (url, request) => fetchRenewingAnExpiredKey(config, url, request),
    maxRetries: 3,
    middleware: [betaRefusalFallbackMiddleware([{ model: config.fallbackModel }])],
  });
}

export async function listModels(config: Config): Promise<string[]> {
  const modelIds: string[] = [];
  for await (const model of makeClient(config).models.list()) modelIds.push(model.id);
  return modelIds;
}
