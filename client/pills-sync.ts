import { useCallback, useRef, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import type { NewTabMenuItem } from "../shared/rpc";

interface PillsNewTabMenuRaw {
  readonly enabled?: boolean;
  readonly hideNewByDefault?: boolean;
  readonly order?: readonly string[];
  readonly hiddenIds?: readonly string[];
  readonly knownItems?: readonly {
    readonly id?: string;
    readonly label?: string;
    readonly source?: string;
    readonly kind?: string;
  }[];
}

interface PillsStoreSnapshotLike {
  readonly active?: boolean;
  readonly loaded?: boolean;
  readonly config?: {
    readonly newTabMenu?: PillsNewTabMenuRaw;
  };
}

interface PillsStoreLike {
  getSnapshot(): PillsStoreSnapshotLike;
}

interface PillsGlobalHubLike {
  subscribe(listener: () => void): () => void;
  pickStore(serverId: string | undefined): PillsStoreLike | null;
}

export interface LivePillsNewTabState {
  readonly active: boolean;
  readonly loaded: boolean;
  readonly enabled: boolean;
  readonly hideNewByDefault: boolean;
  readonly order: readonly string[];
  readonly hiddenIds: readonly string[];
  readonly knownItemIds: readonly string[];
  readonly signature: string;
}

const PILLS_HUB_KEY = Symbol.for("paseo.pills.globalHub.v1");

function getPillsHub(): PillsGlobalHubLike | null {
  const g = globalThis as Record<symbol, unknown>;
  const candidate = g[PILLS_HUB_KEY] as Partial<PillsGlobalHubLike> | undefined;
  if (
    candidate &&
    typeof candidate.subscribe === "function" &&
    typeof candidate.pickStore === "function"
  ) {
    return candidate as PillsGlobalHubLike;
  }
  return null;
}

function readLivePillsState(hostId: string | undefined): LivePillsNewTabState | null {
  const hub = getPillsHub();
  if (!hub) return null;
  let snap: PillsStoreSnapshotLike | undefined;
  try {
    snap = hub.pickStore(hostId)?.getSnapshot();
  } catch {
    return null;
  }
  if (!snap || !snap.active || !snap.loaded) return null;
  const menu = snap.config?.newTabMenu;
  if (!menu) return null;

  const enabled = menu.enabled !== false;
  const hideNewByDefault = menu.hideNewByDefault === true;
  const order = Array.isArray(menu.order)
    ? menu.order.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
  const hiddenIds = Array.isArray(menu.hiddenIds)
    ? menu.hiddenIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    : [];
  const knownItemIds = Array.isArray(menu.knownItems)
    ? menu.knownItems
        .map((item) => (typeof item?.id === "string" ? item.id.trim() : ""))
        .filter((id) => id.length > 0)
    : [];
  const signature = `${enabled ? 1 : 0}|${hideNewByDefault ? 1 : 0}|${hiddenIds.join(",")}|${order.join(",")}|${knownItemIds.join(",")}`;
  return {
    active: true,
    loaded: true,
    enabled,
    hideNewByDefault,
    order,
    hiddenIds,
    knownItemIds,
    signature,
  };
}

/**
 * Live 0ms subscription to Pillsly's host-scoped newTabMenu settings on Desktop, Web, iOS, and Android.
 * Re-binds on `resubscribeKey` changes so Sidebarly picks up Pillsly even if Pillsly loads later.
 */
export function useLivePillsNewTabMenu(
  hostId: string | undefined,
  resubscribeKey: boolean,
): LivePillsNewTabState | null {
  const cacheRef = useRef<LivePillsNewTabState | null>(null);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const hub = getPillsHub();
      if (!hub) return () => {};
      return hub.subscribe(onStoreChange);
    },
    [resubscribeKey],
  );

  const getSnapshot = useCallback((): LivePillsNewTabState | null => {
    const next = readLivePillsState(hostId);
    const prev = cacheRef.current;
    if (prev === null && next === null) return null;
    if (prev !== null && next !== null && prev.signature === next.signature) return prev;
    cacheRef.current = next;
    return next;
  }, [hostId, resubscribeKey]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function candidateKeysForItem(item: NewTabMenuItem): string[] {
  const keys = [item.id.trim()];
  if (item.panelId) {
    const panel = item.panelId.trim();
    const slashIdx = panel.indexOf("/");
    if (slashIdx > 0 && slashIdx < panel.length - 1) {
      const pluginId = panel.slice(0, slashIdx);
      const panelSlug = panel.slice(slashIdx + 1);
      keys.push(
        `tab:plugin:${pluginId}:${panelSlug}`,
        `tab:plugin:${pluginId}/${panelSlug}`,
        `plugin:${pluginId}:${panelSlug}`,
        panel,
      );
    }
  }
  return keys;
}

function normalizeId(raw: string): string {
  return raw.trim();
}

/**
 * Applies live Pillsly visibility/ordering and native-mobile capabilities on top of server menu items.
 */
export function resolveWorkspaceNewTabMenu(
  rawItems: readonly NewTabMenuItem[],
  pillsState: LivePillsNewTabState | null,
): { readonly items: readonly NewTabMenuItem[]; readonly showHistorySeparator: boolean } {
  const isNativeMobile = Platform.OS !== "web";

  let items = rawItems
    .filter((item) => !(isNativeMobile && item.id === "tab:browser"))
    .map((item) => (isNativeMobile && item.shortcut ? { ...item, shortcut: null } : item));

  if (pillsState && pillsState.active && pillsState.loaded && pillsState.enabled) {
    const hiddenSet = new Set(pillsState.hiddenIds.map(normalizeId));
    const knownSet = new Set(pillsState.knownItemIds.map(normalizeId));

    items = items.filter((item) => {
      const candidates = candidateKeysForItem(item);
      if (candidates.some((k) => hiddenSet.has(k))) return false;
      if (
        pillsState.hideNewByDefault &&
        item.kind === "plugin" &&
        !candidates.some((k) => knownSet.has(k))
      ) {
        return false;
      }
      return true;
    });

    if (pillsState.order.length > 0) {
      const rank = new Map<string, number>();
      pillsState.order.forEach((id, idx) => {
        const norm = normalizeId(id);
        if (!rank.has(norm)) rank.set(norm, idx);
      });
      items = items
        .map((item, naturalIndex) => {
          let orderIndex = Number.MAX_SAFE_INTEGER;
          for (const key of candidateKeysForItem(item)) {
            const hit = rank.get(key);
            if (hit !== undefined && hit < orderIndex) orderIndex = hit;
          }
          return { item, naturalIndex, orderIndex };
        })
        .sort((a, b) => a.orderIndex - b.orderIndex || a.naturalIndex - b.naturalIndex)
        .map((entry) => entry.item);
    }
  }

  let lastLaunchIdx = -1;
  let firstHistoryIdx = -1;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.kind === "history") {
      if (firstHistoryIdx === -1) firstHistoryIdx = i;
    } else {
      lastLaunchIdx = i;
    }
  }
  const showHistorySeparator =
    lastLaunchIdx !== -1 && firstHistoryIdx !== -1 && lastLaunchIdx < firstHistoryIdx;

  return { items, showHistorySeparator };
}
