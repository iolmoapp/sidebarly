import { useEffect, useMemo, useState } from "react";
import { AppState, NativeModules, Platform, TurboModuleRegistry } from "react-native";
import { readWebLocalStorageItem, subscribeWebHostAppearanceRefresh } from "./web";

export type HostBadgeDisplay = "name" | "icon" | "hidden";

export interface SidebarHostBadge {
  readonly serverId: string;
  readonly label: string;
  readonly icon: string;
  readonly color: string | null;
  readonly tintBg: string | null;
  readonly showLabel: boolean;
}

export interface HostBadgeHostLike {
  readonly serverId: string;
  readonly label: string;
  readonly status?: string;
}

interface StoredHostAppearance {
  readonly color: string;
  readonly icon?: string;
  readonly badgeDisplay: HostBadgeDisplay | null;
}

interface StoredHostRecord {
  readonly serverId: string;
  readonly label: string;
  readonly appearance: StoredHostAppearance;
  readonly isLocalConnection: boolean;
}

const DAEMON_REGISTRY_KEY = "@paseo:daemon-registry";
const POLL_INTERVAL_MS = 1_500;

const LIGHT_IDENTITY_COLORS: Readonly<Record<string, string>> = {
  violet: "#6d49b5",
  sky: "#3d6985",
  emerald: "#3e6e5d",
  orange: "#845838",
  pink: "#974168",
  indigo: "#5251c2",
  teal: "#3e6d6c",
  red: "#9c4243",
  amber: "#716239",
  blue: "#39649e",
};

const DARK_IDENTITY_COLORS: Readonly<Record<string, string>> = {
  violet: "#a392d5",
  sky: "#6aa6ce",
  emerald: "#6cae96",
  orange: "#cc8f64",
  pink: "#d87da3",
  indigo: "#9299d5",
  teal: "#6cacab",
  red: "#d88381",
  amber: "#b29d64",
  blue: "#7ba1d5",
};

const PASEO_HOST_ICON_TO_LUCIDE: Readonly<Record<string, string>> = {
  laptop: "Laptop",
  desktop: "Monitor",
  mini: "HardDrive",
  workstation: "Monitor",
  cloud: "Cloud",
  container: "Box",
  board: "Cpu",
  terminal: "Terminal",
  server: "Server",
};

interface NativeAsyncStorageLike {
  multiGet?: (
    keys: readonly string[],
    cb?: (err: unknown, result?: readonly [string, string | null][]) => void,
  ) => unknown;
  getItem?: (key: string) => Promise<string | null>;
}

const NATIVE_STORAGE_CANDIDATES = [
  "RNCAsyncStorage",
  "RNC_AsyncSQLiteDBStorage",
  "PlatformLocalStorage",
  "RCTAsyncLocalStorage",
  "AsyncSQLiteDBStorage",
] as const;

function resolveNativeAsyncStorage(): NativeAsyncStorageLike | null {
  if (Platform.OS === "web") return null;
  try {
    if (TurboModuleRegistry && typeof TurboModuleRegistry.get === "function") {
      for (const name of NATIVE_STORAGE_CANDIDATES) {
        const mod = TurboModuleRegistry.get(name) as NativeAsyncStorageLike | null;
        if (mod && (typeof mod.multiGet === "function" || typeof mod.getItem === "function")) {
          return mod;
        }
      }
    }
  } catch {
    // Fall back to legacy NativeModules.
  }
  try {
    const nm = NativeModules as Record<string, NativeAsyncStorageLike | undefined> | undefined;
    if (nm) {
      for (const name of NATIVE_STORAGE_CANDIDATES) {
        const mod = nm[name];
        if (mod && (typeof mod.multiGet === "function" || typeof mod.getItem === "function")) {
          return mod;
        }
      }
    }
  } catch {
    // Ignore native lookup failure.
  }
  return null;
}

async function readDaemonRegistryRaw(): Promise<string | null> {
  if (Platform.OS === "web") {
    return readWebLocalStorageItem(DAEMON_REGISTRY_KEY);
  }
  const mod = resolveNativeAsyncStorage();
  if (!mod) return null;
  if (typeof mod.multiGet === "function") {
    return await new Promise<string | null>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, 2_000);
      const done = (val: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      try {
        const maybe = mod.multiGet!([DAEMON_REGISTRY_KEY], (err, pairs) => {
          if (err || !Array.isArray(pairs)) {
            done(null);
            return;
          }
          const hit = pairs.find((pair) => Array.isArray(pair) && pair[0] === DAEMON_REGISTRY_KEY);
          done(typeof hit?.[1] === "string" ? hit[1] : null);
        });
        if (maybe && typeof (maybe as Promise<unknown>).then === "function") {
          (maybe as Promise<readonly [string, string | null][]>).then(
            (pairs) => {
              const hit = Array.isArray(pairs)
                ? pairs.find((pair) => Array.isArray(pair) && pair[0] === DAEMON_REGISTRY_KEY)
                : undefined;
              done(typeof hit?.[1] === "string" ? hit[1] : null);
            },
            () => done(null),
          );
        }
      } catch {
        done(null);
      }
    });
  }
  if (typeof mod.getItem === "function") {
    try {
      const val = await mod.getItem(DAEMON_REGISTRY_KEY);
      return typeof val === "string" ? val : null;
    } catch {
      return null;
    }
  }
  return null;
}

function isLocalConnectionList(connections: unknown): boolean {
  if (!Array.isArray(connections)) return false;
  for (const conn of connections) {
    if (!conn || typeof conn !== "object") continue;
    const rec = conn as Record<string, unknown>;
    if (rec.type === "directSocket" || typeof rec.socketPath === "string") return true;
    const id = typeof rec.id === "string" ? rec.id : "";
    if (id.startsWith("socket:") || id.includes("127.0.0.1") || id.includes("localhost")) {
      return true;
    }
    const endpoint = typeof rec.endpoint === "string" ? rec.endpoint.toLowerCase() : "";
    if (
      endpoint.includes("127.0.0.1") ||
      endpoint.includes("localhost") ||
      endpoint.includes("[::1]")
    ) {
      return true;
    }
  }
  return false;
}

export function parseDaemonRegistryHosts(raw: string | null): ReadonlyMap<string, StoredHostRecord> {
  const map = new Map<string, StoredHostRecord>();
  if (!raw) return map;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { hosts?: unknown }).hosts)
        ? (parsed as { hosts: unknown[] }).hosts
        : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const serverId = typeof rec.serverId === "string" ? rec.serverId.trim() : "";
      if (!serverId) continue;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      const rawApp =
        rec.appearance && typeof rec.appearance === "object"
          ? (rec.appearance as Record<string, unknown>)
          : {};
      const color = typeof rawApp.color === "string" && rawApp.color ? rawApp.color : "none";
      const icon = typeof rawApp.icon === "string" && rawApp.icon.trim() ? rawApp.icon.trim() : undefined;
      const rawBadge = rawApp.badgeDisplay;
      const badgeDisplay: HostBadgeDisplay | null =
        rawBadge === "name" || rawBadge === "icon" || rawBadge === "hidden" ? rawBadge : null;
      map.set(serverId, {
        serverId,
        label,
        appearance: { color, icon, badgeDisplay },
        isLocalConnection: isLocalConnectionList(rec.connections),
      });
    }
  } catch {
    // Ignore malformed registry payload.
  }
  return map;
}

function resolveLucideHostIcon(iconKey: string | undefined, label: string): string {
  if (iconKey) {
    const mapped = PASEO_HOST_ICON_TO_LUCIDE[iconKey.toLowerCase()];
    if (mapped) return mapped;
  }
  const lower = label.toLowerCase();
  if (lower.includes("macbook") || lower.includes("laptop")) return "Laptop";
  if (lower.includes("imac") || lower.includes("studio") || lower.includes("desktop")) return "Monitor";
  if (lower.includes("phone") || lower.includes("poco") || lower.includes("pixel") || lower.includes("iphone") || lower.includes("android")) {
    return "Smartphone";
  }
  return "Server";
}

function resolveHostBadgeColor(
  colorName: string,
  appearanceMode: "light" | "dark",
): { color: string | null; tintBg: string | null } {
  if (!colorName || colorName === "none") return { color: null, tintBg: null };
  const palette = appearanceMode === "light" ? LIGHT_IDENTITY_COLORS : DARK_IDENTITY_COLORS;
  const fg = palette[colorName] ?? null;
  if (!fg) return { color: null, tintBg: null };
  const alphaHex = appearanceMode === "light" ? "1f" : "29";
  return { color: fg, tintBg: `${fg}${alphaHex}` };
}

/**
 * Resolves each host's project-row badge strictly according to Paseo's per-host
 * `Hosts > <Host> > Appearance > Sidebar badge` setting (`name` / `icon` / `hidden`),
 * regardless of how many hosts exist or how many are currently connected.
 */
export function resolveSidebarHostBadges(input: {
  readonly hosts: readonly HostBadgeHostLike[];
  readonly registryRaw: string | null;
  readonly ownHostId: string | null;
  readonly appearanceMode: "light" | "dark";
}): ReadonlyMap<string, SidebarHostBadge> {
  const storedById = parseDaemonRegistryHosts(input.registryRaw);
  const out = new Map<string, SidebarHostBadge>();

  const allIds = new Set<string>();
  for (const h of input.hosts) allIds.add(h.serverId);
  for (const id of storedById.keys()) allIds.add(id);

  const hostById = new Map(input.hosts.map((h) => [h.serverId, h]));

  for (const serverId of allIds) {
    const live = hostById.get(serverId);
    const stored = storedById.get(serverId);
    const label = live?.label?.trim() || stored?.label || serverId;
    const isLocalHost =
      stored?.isLocalConnection ?? (Platform.OS === "web" && input.ownHostId === serverId);

    const explicitDisplay = stored?.appearance.badgeDisplay ?? null;
    const effectiveDisplay: HostBadgeDisplay =
      explicitDisplay ?? (isLocalHost ? "hidden" : "name");

    if (effectiveDisplay === "hidden") continue;

    const icon = resolveLucideHostIcon(stored?.appearance.icon, label);
    const { color, tintBg } = resolveHostBadgeColor(
      stored?.appearance.color ?? "none",
      input.appearanceMode,
    );

    out.set(serverId, {
      serverId,
      label,
      icon,
      color,
      tintBg,
      showLabel: effectiveDisplay === "name",
    });
  }

  return out;
}

export function useSidebarHostBadges(options: {
  readonly hosts: readonly HostBadgeHostLike[];
  readonly ownHostId: string | null;
  readonly appearanceMode: "light" | "dark";
}): ReadonlyMap<string, SidebarHostBadge> {
  const { hosts, ownHostId, appearanceMode } = options;
  const [registryRaw, setRegistryRaw] = useState<string | null>(() =>
    Platform.OS === "web" ? readWebLocalStorageItem(DAEMON_REGISTRY_KEY) : null,
  );

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      void readDaemonRegistryRaw().then((next) => {
        if (cancelled) return;
        setRegistryRaw((prev) => (prev === next ? prev : next));
      });
    };

    refresh();
    const timer = setInterval(refresh, POLL_INTERVAL_MS);
    const stopWeb = subscribeWebHostAppearanceRefresh(DAEMON_REGISTRY_KEY, refresh);

    let stopAppState: (() => void) | null = null;
    if (Platform.OS !== "web" && AppState && typeof AppState.addEventListener === "function") {
      try {
        const sub = AppState.addEventListener("change", (state) => {
          if (state === "active") refresh();
        });
        stopAppState = () => sub.remove();
      } catch {
        // Ignore AppState listener error.
      }
    }

    return () => {
      cancelled = true;
      clearInterval(timer);
      stopWeb();
      stopAppState?.();
    };
  }, [hosts]);

  return useMemo(
    () =>
      resolveSidebarHostBadges({
        hosts,
        registryRaw,
        ownHostId,
        appearanceMode,
      }),
    [hosts, registryRaw, ownHostId, appearanceMode],
  );
}
