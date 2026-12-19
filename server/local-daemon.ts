import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createHostClient } from "@getpaseo/client/node";

export type LocalDaemonClient = ReturnType<typeof createHostClient>;

export function resolvePaseoHome(): string {
  return process.env.PASEO_HOME || path.join(homedir(), ".paseo");
}

function pickLocalEndpoint(rawListen: string): string {
  const entries = rawListen
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("Empty daemon.listen in config.json");
  }
  const loopback = entries.find((addr) =>
    /^(?:127\.0\.0\.1|localhost|\[::1\]|unix:\/\/|pipe:\/\/)/i.test(addr),
  );
  return loopback ?? entries[0]!;
}

function normalizeOwnerEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (/^(?:unix|pipe|tcp|wss?):\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("\\\\.\\pipe\\")) return `pipe://${trimmed}`;
  return `unix://${trimmed}`;
}

async function readOwnerEndpoint(filePath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as {
      ownerEndpoint?: unknown;
    };
    if (typeof parsed.ownerEndpoint === "string" && parsed.ownerEndpoint.trim()) {
      return normalizeOwnerEndpoint(parsed.ownerEndpoint);
    }
  } catch {
    // Missing or unreadable on older daemons or before worker startup.
  }
  return null;
}

async function readLegacyLocalCredential(home: string): Promise<string | undefined> {
  try {
    const token = (await readFile(path.join(home, "local-credential"), "utf8")).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

const CONNECT_TIMEOUT_MS = 4_000;

async function tryConnect(
  endpoint: string,
  legacyLocalCredential?: string,
): Promise<LocalDaemonClient> {
  const daemon = createHostClient(endpoint, {
    clientId: "sidebarly-plugin-daemon",
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    reconnect: { enabled: false },
    ...(legacyLocalCredential ? { localCredential: async () => legacyLocalCredential } : {}),
  });
  try {
    await daemon.connect();
    return daemon;
  } catch (err) {
    await daemon.close().catch(() => {});
    throw err;
  }
}

async function connectLocalDaemon(): Promise<LocalDaemonClient> {
  const home = resolvePaseoHome();
  const candidates: { endpoint: string; legacyLocalCredential?: string }[] = [];
  const seen = new Set<string>();

  // Prefer Paseo 0.21.4+ / 0.22.0+ owner IPC socket/pipe (local-credential was removed in 0.22.0).
  for (const file of ["worker-owner-endpoint.json", "paseo.pid"]) {
    const ownerEndpoint = await readOwnerEndpoint(path.join(home, file));
    if (ownerEndpoint && !seen.has(ownerEndpoint)) {
      seen.add(ownerEndpoint);
      candidates.push({ endpoint: ownerEndpoint });
    }
  }

  // Fallback to config.json daemon.listen (+ optional legacy local-credential on pre-0.22 daemons).
  try {
    const configPath = path.join(home, "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      daemon?: { listen?: unknown };
    };
    const listen = config.daemon?.listen;
    if (typeof listen === "string" && listen.trim()) {
      const endpoint = pickLocalEndpoint(listen);
      if (!seen.has(endpoint)) {
        seen.add(endpoint);
        const legacyLocalCredential = await readLegacyLocalCredential(home);
        candidates.push({ endpoint, legacyLocalCredential });
      }
    }
  } catch {
    // Ignore missing/unreadable config.json when owner IPC already supplied an endpoint.
  }

  if (candidates.length === 0) {
    throw new Error(`Could not resolve local Paseo daemon endpoint in ${home}`);
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return await tryConnect(candidate.endpoint, candidate.legacyLocalCredential);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Failed to connect to local Paseo daemon");
}

const DEFAULT_TIMEOUT_MS = 12_000;

export interface LocalDaemonPool {
  call<T>(work: (daemon: LocalDaemonClient) => Promise<T>, timeoutMs?: number): Promise<T>;
  stop(): Promise<void>;
}

/** Shares one local daemon connection for the plugin subprocess lifetime and recovers on errors. */
export function createLocalDaemonPool(): LocalDaemonPool {
  let pending: Promise<LocalDaemonClient> | null = null;
  let stopped = false;

  const drop = async (target: Promise<LocalDaemonClient>) => {
    if (pending === target) pending = null;
    await target.then((client) => client.close()).catch(() => {});
  };

  async function call<T>(
    work: (daemon: LocalDaemonClient) => Promise<T>,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<T> {
    if (stopped) throw new Error("Sidebarly daemon pool stopped");
    const existing = pending;
    let active = (pending ??= connectLocalDaemon());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        active.then(async (client) => {
          if (stopped) throw new Error("Sidebarly daemon pool stopped");
          if (existing === active && !client.isConnected) {
            await drop(active);
            active = (pending ??= connectLocalDaemon());
            const freshClient = await active;
            if (stopped) throw new Error("Sidebarly daemon pool stopped");
            return work(freshClient);
          }
          return work(client);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Daemon request timed out")), timeoutMs);
        }),
      ]);
    } catch (err) {
      await drop(active);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function stop(): Promise<void> {
    stopped = true;
    const current = pending;
    pending = null;
    if (current) {
      await current.then((client) => client.close()).catch(() => {});
    }
  }

  return { call, stop };
}
