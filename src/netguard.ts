import net from "node:net";

let allowedHosts = new Set<string>();
let installed = false;

export function allowedBedrockHosts(region: string, baseURL?: string): string[] {
  const hosts = [`bedrock-mantle.${region}.api.aws`];
  if (baseURL) hosts.push(new URL(baseURL).hostname);
  return hosts;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export class BlockedConnectionError extends Error {
  constructor(host: string) {
    super(
      `Blocked outbound connection to "${host}". This harness only talks to Amazon Bedrock ` +
        `(${[...allowedHosts].join(", ")}).`,
    );
    this.name = "BlockedConnectionError";
  }
}

function hostFromConnectArguments(connectArguments: unknown[]): string | undefined {
  const first = connectArguments[0];
  if (Array.isArray(first)) return hostFromConnectArguments(first);
  if (first && typeof first === "object") {
    const options = first as { host?: string; servername?: string; path?: string };
    if (options.path && !options.host) return undefined;
    return options.servername || options.host || "localhost";
  }
  if (typeof first === "number") return typeof connectArguments[1] === "string" ? connectArguments[1] : "localhost";
  if (typeof first === "string") return undefined;
  return undefined;
}

function assertHostAllowed(host: string | undefined) {
  if (host === undefined) return;
  const normalizedHost = host.toLowerCase().replace(/\.$/, "");
  if (!allowedHosts.has(normalizedHost)) throw new BlockedConnectionError(normalizedHost);
}

export function installNetGuard(hosts: string[]) {
  allowedHosts = new Set(hosts.map((host) => host.toLowerCase()));
  if (installed) return;
  installed = true;

  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...connectArguments: unknown[]) {
    assertHostAllowed(hostFromConnectArguments(connectArguments));
    return (originalConnect as any).apply(this, connectArguments);
  } as typeof originalConnect;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && LOOPBACK_HOSTS.has(parsedUrl.hostname) && allowedHosts.has(parsedUrl.hostname)))
      throw new BlockedConnectionError(`${parsedUrl.protocol}//${parsedUrl.hostname}`);
    assertHostAllowed(parsedUrl.hostname);
    return originalFetch(input, init);
  }) as typeof fetch;
}
