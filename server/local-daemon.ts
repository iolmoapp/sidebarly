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

async function connectLocalDaemon(): Promise<LocalDaemonClient> {
  const home = resolvePaseoHome();
  const configPath = path.join(home, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")) as {
    daemon?: { listen?: unknown };
  };
  const listen = config.daemon?.listen;
  if (typeof listen !== "string" || !listen) {
    throw new Error(`Missing daemon.listen in ${configPath}`);
  }
  const endpoint = pickLocalEndpoint(listen);
  const daemon = createHostClient(endpoint, {
    clientId: "sidebarly-plugin-daemon",
    localCredential: async () =>
      (await readFile(path.join(home, "local-credential"), "utf8")).trim(),
  });
  try {
    await daemon.connect();
    return daemon;
  } catch (err) {
    await daemon.close().catch(() => {});
    throw err;
  }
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
    const current = (pending ??= connectLocalDaemon());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        current.then(async (client) => {
          if (stopped) throw new Error("Sidebarly daemon pool stopped");
          return work(client);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Daemon request timed out")), timeoutMs);
        }),
      ]);
    } catch (err) {
      await drop(current);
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
