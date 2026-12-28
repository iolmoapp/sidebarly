import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import type {
  PluginLayoutTab,
  PluginPane,
  PluginWorkspaceLayout,
  PluginWorkspaceLayoutState,
  WorkspaceRef,
} from "@getpaseo/plugin/client";
import type { ManualTabPin, SortMode, WorkspaceManualTabPins } from "../shared/settings";
import {
  scheduleAfterBrowserPaint,
  scheduleScrollActiveWorkspaceTabIntoView,
} from "./web";
import {
  subscribeWorkspacePaneReorderer,
  tryReorderWorkspacePaneTabs,
} from "./workspace-launcher";
import type { WorkspaceLayoutGetter } from "./workspace-layout";

export interface SortableTabMeta {
  readonly itemKey: string;
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly sortTitle: string;
}

export function tabItemKeyForAgent(agentId: string): string {
  return `agent:${agentId}`;
}

export function tabItemKeyForTerminal(terminalId: string): string {
  return `terminal:${terminalId}`;
}

export function tabItemKeyForDraft(tabId: string): string {
  return `draft:${tabId}`;
}

export function tabItemKeyForBrowser(browserId: string): string {
  return `browser:${browserId}`;
}

export function tabItemKeyForLayoutTab(tab: PluginLayoutTab): string | null {
  if (tab.panelId === "paseo/agent" && tab.params.agentId !== undefined) {
    return tabItemKeyForAgent(String(tab.params.agentId));
  }
  if (tab.panelId === "paseo/terminal" && tab.params.terminalId !== undefined) {
    return tabItemKeyForTerminal(String(tab.params.terminalId));
  }
  if (tab.panelId === "paseo/draft") {
    return tabItemKeyForDraft(tab.id);
  }
  if (
    (tab.panelId === "paseo/browser" ||
      tab.panelId === "sidebarly/remote-browser" ||
      tab.panelId.endsWith("/remote-browser")) &&
    tab.params.browserId !== undefined
  ) {
    return tabItemKeyForBrowser(String(tab.params.browserId));
  }
  return null;
}

export function sortTabItemsByRule<T extends SortableTabMeta>(
  items: readonly T[],
  mode: SortMode,
): T[] {
  return [...items].sort((a, b) => {
    if (mode === "alpha-asc") {
      const cmp = a.sortTitle.localeCompare(b.sortTitle);
      if (cmp !== 0) return cmp;
      return a.createdAt.localeCompare(b.createdAt);
    }
    if (mode === "alpha-desc") {
      const cmp = b.sortTitle.localeCompare(a.sortTitle);
      if (cmp !== 0) return cmp;
      return b.createdAt.localeCompare(a.createdAt);
    }
    if (mode === "temporal-desc") {
      // Temporal ↓ : recent to older
      const cmp = b.lastActivityAt.localeCompare(a.lastActivityAt);
      if (cmp !== 0) return cmp;
      const cCmp = b.createdAt.localeCompare(a.createdAt);
      if (cCmp !== 0) return cCmp;
      return a.sortTitle.localeCompare(b.sortTitle);
    }
    // "temporal-asc" — Temporal ↑ : older to recent
    const cmp = a.lastActivityAt.localeCompare(b.lastActivityAt);
    if (cmp !== 0) return cmp;
    const cCmp = a.createdAt.localeCompare(b.createdAt);
    if (cCmp !== 0) return cCmp;
    return a.sortTitle.localeCompare(b.sortTitle);
  });
}

/**
 * Combines rule-sorted keys with any manual top-bar pins. Unpinned tabs stay in exact rule order;
 * pinned tabs are inserted at their saved index.
 */
export function computeSyncedOrder(
  ruleSortedKeys: readonly string[],
  pins: WorkspaceManualTabPins | undefined,
): string[] {
  if (!pins) return [...ruleSortedKeys];
  const unpinned: string[] = [];
  const pinned: { key: string; pin: ManualTabPin }[] = [];

  for (const key of ruleSortedKeys) {
    const pin = pins[key];
    if (pin) pinned.push({ key, pin });
    else unpinned.push(key);
  }

  if (pinned.length === 0) return unpinned;

  pinned.sort((a, b) => {
    if (a.pin.index !== b.pin.index) return a.pin.index - b.pin.index;
    return a.pin.pinnedAt - b.pin.pinnedAt;
  });

  const result = [...unpinned];
  for (const entry of pinned) {
    const idx = Math.max(0, Math.min(entry.pin.index, result.length));
    result.splice(idx, 0, entry.key);
  }
  return result;
}

function sameSequence(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPermutation(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== a.length) return false;
  for (const item of b) {
    if (!setA.has(item)) return false;
  }
  return true;
}

function longestIncreasingSubsequenceKeys(
  prevKeys: readonly string[],
  currKeys: readonly string[],
): Set<string> {
  const rank = new Map<string, number>();
  prevKeys.forEach((k, i) => rank.set(k, i));

  const n = currKeys.length;
  const dp = new Array<number>(n).fill(1);
  const parent = new Array<number>(n).fill(-1);
  let bestLen = 0;
  let bestEnd = 0;

  for (let i = 0; i < n; i += 1) {
    const ri = rank.get(currKeys[i]!) ?? -1;
    for (let j = 0; j < i; j += 1) {
      const rj = rank.get(currKeys[j]!) ?? -1;
      if (rj < ri && dp[j]! + 1 > dp[i]!) {
        dp[i] = dp[j]! + 1;
        parent[i] = j;
      }
    }
    if (dp[i]! > bestLen) {
      bestLen = dp[i]!;
      bestEnd = i;
    }
  }

  const keep = new Set<string>();
  let cur = bestEnd;
  while (cur !== -1) {
    keep.add(currKeys[cur]!);
    cur = parent[cur]!;
  }
  return keep;
}

/**
 * Detects which tab(s) the user manually dragged in the top bar and computes the updated pin map.
 * Moving a previously pinned tab back into its rule-sorted spot automatically clears its pin.
 */
export function detectManualMove(input: {
  prevOpenKeys: readonly string[];
  currOpenKeys: readonly string[];
  focusedKey: string | null;
  ruleSortedFullKeys: readonly string[];
  existingPins: WorkspaceManualTabPins;
  now?: number;
}): Record<string, ManualTabPin> | null {
  const { prevOpenKeys, currOpenKeys, focusedKey, ruleSortedFullKeys, existingPins } = input;
  if (prevOpenKeys.length < 2 || sameSequence(prevOpenKeys, currOpenKeys)) return null;
  if (!isPermutation(prevOpenKeys, currOpenKeys)) return null;

  const openSet = new Set(currOpenKeys);
  const openRuleSorted = ruleSortedFullKeys.filter((k) => openSet.has(k));
  // Append any open tab not yet known in full keys so order comparison stays complete.
  for (const k of currOpenKeys) {
    if (!openRuleSorted.includes(k)) openRuleSorted.push(k);
  }

  // Find every key whose removal makes prev and curr identical (exact single-tab drag).
  const singleMovedCandidates: string[] = [];
  for (const candidate of currOpenKeys) {
    const pWithout = prevOpenKeys.filter((k) => k !== candidate);
    const cWithout = currOpenKeys.filter((k) => k !== candidate);
    if (sameSequence(pWithout, cWithout)) {
      singleMovedCandidates.push(candidate);
    }
  }

  let movedKeys: string[];
  if (singleMovedCandidates.length === 1) {
    movedKeys = singleMovedCandidates;
  } else if (singleMovedCandidates.length === 2) {
    // Adjacent swap: prefer the focused tab (dragging selects the dragged tab in Paseo).
    const [first, second] = singleMovedCandidates as [string, string];
    if (focusedKey === first || focusedKey === second) {
      movedKeys = [focusedKey];
    } else if (Boolean(existingPins[first]) !== Boolean(existingPins[second])) {
      movedKeys = [existingPins[first] ? first : second];
    } else {
      const dist = (k: string) =>
        Math.abs(currOpenKeys.indexOf(k) - openRuleSorted.indexOf(k));
      movedKeys = [dist(first) >= dist(second) ? first : second];
    }
  } else {
    const lis = longestIncreasingSubsequenceKeys(prevOpenKeys, currOpenKeys);
    movedKeys = currOpenKeys.filter((k) => !lis.has(k));
  }

  if (movedKeys.length === 0) return null;

  const now = input.now ?? Date.now();
  const nextPins: Record<string, ManualTabPin> = { ...existingPins };

  // Build current full order before this move so we can map open-bar drop index cleanly into full sidebar space.
  const prevFullOrder = computeSyncedOrder(ruleSortedFullKeys, existingPins);
  const mapOpenIndexToFullIndex = (key: string, openIdx: number): number => {
    if (openIdx <= 0) return 0;
    const prevNeighbor = currOpenKeys[openIdx - 1];
    const fullWithoutKey = prevFullOrder.filter((k) => k !== key);
    if (prevNeighbor) {
      const neighborIdx = fullWithoutKey.indexOf(prevNeighbor);
      if (neighborIdx >= 0) return neighborIdx + 1;
    }
    return Math.min(openIdx, fullWithoutKey.length);
  };

  for (const movedKey of movedKeys) {
    const openIdx = currOpenKeys.indexOf(movedKey);
    if (openIdx < 0) continue;

    // If removing this tab's pin already produces `currOpenKeys`, it landed back at its rule spot -> unpin!
    const withoutMoved: Record<string, ManualTabPin> = { ...nextPins };
    delete withoutMoved[movedKey];
    // Re-sync remaining pinned items' open positions before checking natural placement.
    const testOrder = computeSyncedOrder(openRuleSorted, withoutMoved);
    if (sameSequence(testOrder, currOpenKeys)) {
      delete nextPins[movedKey];
      continue;
    }

    nextPins[movedKey] = {
      index: mapOpenIndexToFullIndex(movedKey, openIdx),
      pinnedAt: now,
    };
  }

  // Reconcile indices of any other pinned items present in `currOpenKeys` so multiple pins stay coherent.
  for (const pinnedKey of Object.keys(nextPins)) {
    if (movedKeys.includes(pinnedKey)) continue;
    const openIdx = currOpenKeys.indexOf(pinnedKey);
    if (openIdx >= 0) {
      nextPins[pinnedKey] = {
        ...nextPins[pinnedKey]!,
        index: mapOpenIndexToFullIndex(pinnedKey, openIdx),
      };
    }
  }

  return nextPins;
}

/**
 * Applies an explicit drag-and-drop move inside the sidebar using the exact same pin rules as
 * top-bar dragging: pins ONLY the dragged item, keeps other existing pins coherent, and
 * automatically unpins any item that lands back at its natural rule-sorted position.
 */
export function applyManualDragMove(input: {
  currentOrder: readonly string[];
  movedKey: string;
  targetIndex: number;
  ruleSortedKeys: readonly string[];
  existingPins: WorkspaceManualTabPins;
  now?: number;
}): Record<string, ManualTabPin> | null {
  const { currentOrder, movedKey, ruleSortedKeys, existingPins } = input;
  const fromIndex = currentOrder.indexOf(movedKey);
  if (fromIndex < 0) return null;

  const clampedTarget = Math.max(0, Math.min(input.targetIndex, currentOrder.length - 1));
  if (clampedTarget === fromIndex) return null;

  const nextOrder = currentOrder.filter((k) => k !== movedKey);
  nextOrder.splice(clampedTarget, 0, movedKey);

  const now = input.now ?? Date.now();
  const nextPins: Record<string, ManualTabPin> = { ...existingPins };

  const withoutMovedPin: Record<string, ManualTabPin> = { ...nextPins };
  delete withoutMovedPin[movedKey];
  if (sameSequence(computeSyncedOrder(ruleSortedKeys, withoutMovedPin), nextOrder)) {
    delete nextPins[movedKey];
  } else {
    nextPins[movedKey] = {
      index: clampedTarget,
      pinnedAt: now,
    };
  }

  // Keep every other pinned item aligned to its index in `nextOrder`.
  for (const pinnedKey of Object.keys(nextPins)) {
    if (pinnedKey === movedKey) continue;
    const idx = nextOrder.indexOf(pinnedKey);
    if (idx >= 0) {
      nextPins[pinnedKey] = {
        ...nextPins[pinnedKey]!,
        index: idx,
      };
    }
  }

  // Drop any now-redundant pins whose removal still produces `nextOrder`.
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (const key of Object.keys(nextPins)) {
      const candidate: Record<string, ManualTabPin> = { ...nextPins };
      delete candidate[key];
      if (sameSequence(computeSyncedOrder(ruleSortedKeys, candidate), nextOrder)) {
        delete nextPins[key];
        pruned = true;
        break;
      }
    }
  }

  return nextPins;
}

/**
 * Keeps non-session/non-terminal tabs (files, diffs, plugins, browsers, etc.) at their exact
 * slot indices, and fills the session/terminal slots with `syncedItemOrder`.
 */
export function buildDesiredPaneTabIds(
  currentTabIds: readonly string[],
  tabById: ReadonlyMap<string, PluginLayoutTab>,
  syncedItemOrder: readonly string[],
): string[] {
  const rank = new Map<string, number>();
  syncedItemOrder.forEach((key, idx) => rank.set(key, idx));

  const slotIndices: number[] = [];
  const managedTabIds: string[] = [];

  for (let i = 0; i < currentTabIds.length; i += 1) {
    const tabId = currentTabIds[i]!;
    const tab = tabById.get(tabId);
    const itemKey = tab ? tabItemKeyForLayoutTab(tab) : null;
    if (itemKey !== null) {
      slotIndices.push(i);
      managedTabIds.push(tabId);
    }
  }

  if (managedTabIds.length <= 1) return [...currentTabIds];

  const sortedManaged = [...managedTabIds].sort((aId, bId) => {
    const aKey = tabItemKeyForLayoutTab(tabById.get(aId)!)!;
    const bKey = tabItemKeyForLayoutTab(tabById.get(bId)!)!;
    const aRank = rank.get(aKey) ?? Number.MAX_SAFE_INTEGER;
    const bRank = rank.get(bKey) ?? Number.MAX_SAFE_INTEGER;
    if (aRank !== bRank) return aRank - bRank;
    return currentTabIds.indexOf(aId) - currentTabIds.indexOf(bId);
  });

  const desired = [...currentTabIds];
  for (let i = 0; i < slotIndices.length; i += 1) {
    desired[slotIndices[i]!] = sortedManaged[i]!;
  }
  return desired;
}

function readPaneManagedKeys(
  pane: PluginPane,
  tabById: ReadonlyMap<string, PluginLayoutTab>,
): string[] {
  const keys: string[] = [];
  for (const tabId of pane.tabIds) {
    const tab = tabById.get(tabId);
    const key = tab ? tabItemKeyForLayoutTab(tab) : null;
    if (key !== null) keys.push(key);
  }
  return keys;
}

function applyPaneOrder(
  workspaceKey: string | null,
  layout: PluginWorkspaceLayout,
  pane: PluginPane,
  desiredTabIds: readonly string[],
  tabById: ReadonlyMap<string, PluginLayoutTab>,
  prevFocusedTabId: string | null,
): boolean {
  const current = pane.tabIds;
  if (sameSequence(current, desiredTabIds)) return false;

  // Primary path: Paseo's native atomic reorderTabsInPane (zero Explorer bounces, works with Browser/plugin tabs).
  if (workspaceKey && tryReorderWorkspacePaneTabs(workspaceKey, pane.id, desiredTabIds)) {
    try {
      const verifiedPane = layout.get().panes.find((p) => p.id === pane.id);
      if (verifiedPane && sameSequence(verifiedPane.tabIds, desiredTabIds)) {
        return true;
      }
    } catch {
      return true;
    }
  }

  let firstDiff = 0;
  while (firstDiff < current.length && current[firstDiff] === desiredTabIds[firstDiff]) {
    firstDiff += 1;
  }

  // Fallback path: never bounce a tab that does not allow Explorer (e.g. paseo/browser or workspace-only plugin panels).
  let lastUnmovable = -1;
  for (let i = firstDiff; i < desiredTabIds.length; i += 1) {
    const tab = tabById.get(desiredTabIds[i]!);
    if (!tab || !tab.locations.includes("explorer")) {
      lastUnmovable = i;
    }
  }

  const startIndex = lastUnmovable >= firstDiff ? lastUnmovable + 1 : firstDiff;
  if (startIndex >= desiredTabIds.length) return false;

  const toBounce = desiredTabIds.slice(startIndex);
  if (toBounce.length === 0) return false;

  // Check if the movable suffix is already in desired relative order.
  const currentTail = current.slice(startIndex);
  if (sameSequence(currentTail, toBounce)) return false;

  try {
    for (const tabId of toBounce) {
      layout.move(tabId, { type: "explorer" });
      layout.move(tabId, { type: "pane", paneId: pane.id });
    }
    if (prevFocusedTabId) {
      layout.focus(prevFocusedTabId);
    }
    return true;
  } catch {
    return false;
  }
}

function buildTabMap(state: PluginWorkspaceLayoutState): Map<string, PluginLayoutTab> {
  const map = new Map<string, PluginLayoutTab>();
  for (const tab of state.tabs) map.set(tab.id, tab);
  return map;
}

/**
 * Synchronizes the active workspace's tabs (desktop top tab bar and mobile Workspace tabs sheet)
 * with Sidebarly's Tabs sort order + manual pins:
 * - Reorders session, draft, and terminal tabs in every main pane synchronously (leaving other tabs in place).
 * - On desktop/wide layouts (`!compact`), detects when the user manually drags a tab in the top bar
 *   and pins ONLY that tab; on compact/mobile layouts (where Workspace tabs has no drag reorder),
 *   re-enforces Sidebarly's order without creating spurious manual pins.
 * - Releases a pin automatically if the user drags it back to its rule spot or clicks Unpin in the sidebar.
 */
export function useWorkspaceTabSync(input: {
  activeWorkspace: WorkspaceRef | null;
  workspaceLayout: WorkspaceLayoutGetter | undefined;
  compact: boolean;
  ruleSortedKeys: readonly string[];
  syncedItemOrder: readonly string[];
  pins: WorkspaceManualTabPins;
  onUpdatePins(workspaceKey: string, nextPins: Record<string, ManualTabPin>): void;
}): void {
  const {
    activeWorkspace,
    workspaceLayout,
    compact,
    ruleSortedKeys,
    syncedItemOrder,
    pins,
    onUpdatePins,
  } = input;

  const workspaceId = activeWorkspace?.id ?? null;
  const workspaceKey = activeWorkspace?.key ?? null;

  const isSyncingRef = useRef(false);
  const lastObservedByPaneRef = useRef(new Map<string, string[]>());
  const tabReadyAtRef = useRef(new Map<string, number>());
  const cancelScrollRef = useRef<(() => void) | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);

  // Keep latest values in refs so the layout subscription stays stable without churn.
  const latestRef = useRef({
    workspaceKey,
    compact,
    ruleSortedKeys,
    syncedItemOrder,
    pins,
    onUpdatePins,
  });
  latestRef.current = {
    workspaceKey,
    compact,
    ruleSortedKeys,
    syncedItemOrder,
    pins,
    onUpdatePins,
  };

  // Subscribe to layout changes for the active workspace to detect manual drags (wide) & tab/order changes.
  useEffect(() => {
    lastObservedByPaneRef.current = new Map();
    tabReadyAtRef.current = new Map();
    cancelScrollRef.current?.();
    cancelScrollRef.current = null;
    if (!workspaceLayout || !workspaceId || !workspaceKey) return;

    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return;
    }

    const unsubscribeLayout = handle.subscribe(() => {
      if (isSyncingRef.current) return;
      let state: PluginWorkspaceLayoutState;
      try {
        state = handle.get();
      } catch {
        return;
      }

      const tabById = buildTabMap(state);
      const focusedTab = state.focusedTabId ? tabById.get(state.focusedTabId) : null;
      const focusedKey = focusedTab ? tabItemKeyForLayoutTab(focusedTab) : null;
      const cur = latestRef.current;

      let detectedDrag = false;
      let detectedTabSetChange = false;

      for (const pane of state.panes) {
        if (pane.kind !== "main") continue;
        const currKeys = readPaneManagedKeys(pane, tabById);
        const prevKeys = lastObservedByPaneRef.current.get(pane.id);
        lastObservedByPaneRef.current.set(pane.id, currKeys);

        if (!prevKeys) {
          if (currKeys.length > 1) detectedTabSetChange = true;
          continue;
        }
        if (sameSequence(prevKeys, currKeys)) continue;

        if (!cur.compact && isPermutation(prevKeys, currKeys) && cur.workspaceKey) {
          const updatedPins = detectManualMove({
            prevOpenKeys: prevKeys,
            currOpenKeys: currKeys,
            focusedKey,
            ruleSortedFullKeys: cur.ruleSortedKeys,
            existingPins: cur.pins,
          });
          if (updatedPins !== null) {
            detectedDrag = true;
            cur.onUpdatePins(cur.workspaceKey, updatedPins);
          }
        } else {
          // Tab added, closed, or reordered by host reconciliation (e.g. mobile compact mode) -> align cleanly.
          detectedTabSetChange = true;
        }
      }

      if (!detectedDrag && detectedTabSetChange) {
        setLayoutTick((n) => n + 1);
      }
    });

    const unsubscribeReorderer = subscribeWorkspacePaneReorderer(workspaceKey, () => {
      setLayoutTick((n) => n + 1);
    });

    return () => {
      cancelScrollRef.current?.();
      cancelScrollRef.current = null;
      unsubscribeLayout();
      unsubscribeReorderer();
    };
  }, [workspaceLayout, workspaceId, workspaceKey]);

  // Apply synchronized order to every main pane whenever sort order, pins, or open tabs change.
  const syncedSignature = syncedItemOrder.join("\u0000");
  useEffect(() => {
    if (!workspaceLayout || !workspaceId || syncedItemOrder.length <= 1) return;

    let cancelDeferredSync: (() => void) | null = null;
    let verifyTimer: ReturnType<typeof setTimeout> | null = null;

    const triggerScrollIntoView = () => {
      if (compact) return;
      cancelScrollRef.current?.();
      cancelScrollRef.current = scheduleScrollActiveWorkspaceTabIntoView();
    };

    const runSync = (): boolean => {
      let handle: PluginWorkspaceLayout;
      let state: PluginWorkspaceLayoutState;
      try {
        handle = workspaceLayout(workspaceId);
        state = handle.get();
      } catch {
        return false;
      }

      const tabById = buildTabMap(state);
      const prevFocusedTabId = state.focusedTabId;
      let movedAny = false;

      isSyncingRef.current = true;
      try {
        for (const pane of state.panes) {
          if (pane.kind !== "main") continue;
          const desired = buildDesiredPaneTabIds(pane.tabIds, tabById, syncedItemOrder);
          if (applyPaneOrder(workspaceKey, handle, pane, desired, tabById, prevFocusedTabId)) {
            movedAny = true;
          }
        }
      } finally {
        // Snapshot the final post-sync pane orders before releasing the drag-detection guard.
        try {
          const after = handle.get();
          const afterTabMap = buildTabMap(after);
          const nextObserved = new Map<string, string[]>();
          for (const pane of after.panes) {
            if (pane.kind !== "main") continue;
            nextObserved.set(pane.id, readPaneManagedKeys(pane, afterTabMap));
          }
          lastObservedByPaneRef.current = nextObserved;
        } catch {
          // Ignore if workspace became unavailable mid-unmount.
        }
        isSyncingRef.current = false;
      }
      return movedAny;
    };

    // On web/Electron, never reorder a brand-new tab in the same paint frame it mounts: Chromium
    // swallows initial ResizeObserver callbacks if `insertBefore` moves a newly observed DOM node
    // before its first paint, leaving Paseo's WorkspaceDesktopTabsRow waiting forever on label width.
    // Timestamping each newly seen tab keeps consecutive renders from bypassing the settle interval.
    let pendingMeasureWaitMs = 0;
    try {
      const now = Date.now();
      const currentState = workspaceLayout(workspaceId).get();
      const liveIds = new Set<string>();
      for (const tab of currentState.tabs) {
        liveIds.add(tab.id);
        let readyAt = tabReadyAtRef.current.get(tab.id);
        if (readyAt === undefined) {
          readyAt = now + 65;
          tabReadyAtRef.current.set(tab.id, readyAt);
        }
        const rem = readyAt - now;
        if (rem > pendingMeasureWaitMs) pendingMeasureWaitMs = rem;
      }
      for (const prevId of [...tabReadyAtRef.current.keys()]) {
        if (!liveIds.has(prevId)) tabReadyAtRef.current.delete(prevId);
      }
    } catch {
      // Fall through to normal sync.
    }

    if (pendingMeasureWaitMs > 0 && Platform.OS === "web" && !compact) {
      cancelDeferredSync = scheduleAfterBrowserPaint(() => {
        cancelDeferredSync = null;
        runSync();
        triggerScrollIntoView();
      }, Math.min(Math.max(pendingMeasureWaitMs, 24), 48));
      verifyTimer = setTimeout(() => {
        verifyTimer = null;
        if (runSync()) {
          triggerScrollIntoView();
        }
      }, 220);
    } else {
      if (runSync()) {
        triggerScrollIntoView();
      }
      // One-shot follow-up verify catches late pane mount / Paseo reconciliation right after new tab open.
      verifyTimer = setTimeout(() => {
        verifyTimer = null;
        if (runSync()) {
          triggerScrollIntoView();
        }
      }, 80);
    }

    return () => {
      cancelDeferredSync?.();
      if (verifyTimer !== null) clearTimeout(verifyTimer);
    };
    // `syncedSignature` captures every order change; `layoutTick` fires when tabs open/close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceLayout, workspaceId, workspaceKey, compact, syncedSignature, layoutTick]);
}
