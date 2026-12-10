/**
 * Network guard: the harness process may only open connections to the
 * Bedrock endpoints for the configured region. Every outbound TCP/TLS
 * connection made from this Node process goes through net.Socket.connect,
 * so we patch that one choke point (plus fetch, for a clear error message).
 *
 * This guards the harness itself. Commands you approve with run_command
 * run in a separate shell process and are not covered; that is what the
 * approval prompt is for.
 */
import net from "node:net";

let allowedHosts = new Set<string>();
let installed = false;

export function allowedBedrockHosts(region: string, baseURL?: string): string[] {
  const hosts = [`bedrock-mantle.${region}.api.aws`];
  if (baseURL) hosts.push(new URL(baseURL).hostname);
  return hosts;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

export class BlockedConnectionError extends Error {
  constructor(host: string) {
    super(
      `Blocked outbound connection to "${host}". This harness only talks to Amazon Bedrock ` +
        `(${[...allowedHosts].join(", ")}).`,
    );
    this.name = "BlockedConnectionError";
  }
}

function hostFromConnectArgs(args: unknown[]): string | undefined {
  const first = args[0];
  if (Array.isArray(first)) return hostFromConnectArgs(first);
  if (first && typeof first === "object") {
    const o = first as { host?: string; servername?: string; path?: string };
    if (o.path && !o.host) return undefined; // Unix socket / IPC, local only
    return o.servername || o.host || "localhost";
  }
  if (typeof first === "number") return typeof args[1] === "string" ? args[1] : "localhost";
  if (typeof first === "string") return undefined; // IPC path
  return undefined;
}

function check(host: string | undefined) {
  if (host === undefined) return;
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!allowedHosts.has(h)) throw new BlockedConnectionError(h);
}

export function installNetGuard(hosts: string[]) {
  allowedHosts = new Set(hosts.map((h) => h.toLowerCase()));
  if (installed) return;
  installed = true;

  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    check(hostFromConnectArgs(args));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (origConnect as any).apply(this, args);
  } as typeof origConnect;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(url);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname) && allowedHosts.has(u.hostname)))
      throw new BlockedConnectionError(`${u.protocol}//${u.hostname}`);
    check(u.hostname);
    return origFetch(input, init);
  }) as typeof fetch;
}
