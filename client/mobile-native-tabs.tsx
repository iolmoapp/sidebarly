import { cloneElement, useEffect, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import {
  tabItemKeyForAgent,
  tabItemKeyForBrowser,
  tabItemKeyForDraft,
  tabItemKeyForTerminal,
} from "./tab-order";
import { TouchDragHandle, TouchDragStore, type TouchDragVisualState } from "./touch-drag";

export interface MobileSwitcherTabSnapshot {
  readonly tabId: string;
  readonly itemKey: string | null;
}

export interface MobileSwitcherWorkspaceSnapshot {
  readonly wsKey: string;
  readonly paneId: string;
  readonly tabs: readonly MobileSwitcherTabSnapshot[];
}

export interface MobileTabPinBridge {
  readonly isPinned: (wsKey: string, itemKey: string) => boolean;
  readonly commitTabDrop: (
    wsKey: string,
    draggedItemKey: string,
    targetManagedIndex: number,
    prevNeighborItemKey: string | null,
  ) => void;
  readonly unpinTab: (wsKey: string, itemKey: string) => void;
  readonly accentColor: string;
  readonly mutedColor: string;
}

interface MobileNativeTabsHub {
  readonly dragStore: TouchDragStore;
  readonly snapshotByWsKey: Map<string, MobileSwitcherWorkspaceSnapshot>;
  readonly tabMetaByTabId: Map<string, { readonly wsKey: string; readonly tabId: string; readonly itemKey: string | null }>;
  bridge: MobileTabPinBridge | null;
  reorderFn: ((wsKey: string, paneId: string, tabIds: readonly string[]) => boolean) | null;
  readonly bridgeListeners: Set<() => void>;
}

const MOBILE_NATIVE_HUB_KEY = Symbol.for("sidebarly.mobileNativeTabsHub.v1");
const DEFAULT_ACCENT = "#4c8bf5";
const DEFAULT_MUTED = "#8e939e";

function getMobileNativeHub(): MobileNativeTabsHub {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[MOBILE_NATIVE_HUB_KEY] as MobileNativeTabsHub | undefined;
  if (existing) return existing;
  const created: MobileNativeTabsHub = {
    dragStore: new TouchDragStore(),
    snapshotByWsKey: new Map(),
    tabMetaByTabId: new Map(),
    bridge: null,
    reorderFn: null,
    bridgeListeners: new Set(),
  };
  g[MOBILE_NATIVE_HUB_KEY] = created;
  return created;
}

function notifyBridgeListeners(hub: MobileNativeTabsHub): void {
  for (const listener of hub.bridgeListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function setMobileNativeReorderExecutor(
  fn: ((wsKey: string, paneId: string, tabIds: readonly string[]) => boolean) | null,
): void {
  getMobileNativeHub().reorderFn = fn;
}

export function registerMobileTabPinBridge(bridge: MobileTabPinBridge): () => void {
  const hub = getMobileNativeHub();
  hub.bridge = bridge;
  notifyBridgeListeners(hub);
  return () => {
    if (hub.bridge === bridge) {
      hub.bridge = null;
      notifyBridgeListeners(hub);
    }
  };
}

export function notifyMobileTabPinBridgeUpdated(): void {
  notifyBridgeListeners(getMobileNativeHub());
}

export function extractMobileTabItemKey(tab: unknown): string | null {
  if (!tab || typeof tab !== "object") return null;
  const rec = tab as { tabId?: unknown; target?: unknown };
  const tabId = typeof rec.tabId === "string" ? rec.tabId : null;
  const target =
    rec.target && typeof rec.target === "object"
      ? (rec.target as {
          kind?: unknown;
          agentId?: unknown;
          terminalId?: unknown;
          browserId?: unknown;
          pluginId?: unknown;
          panelId?: unknown;
          params?: Record<string, unknown>;
        })
      : null;
  if (!target || typeof target.kind !== "string") return null;
  if (target.kind === "agent" && typeof target.agentId === "string" && target.agentId) {
    return tabItemKeyForAgent(target.agentId);
  }
  if (target.kind === "terminal" && typeof target.terminalId === "string" && target.terminalId) {
    return tabItemKeyForTerminal(target.terminalId);
  }
  if (target.kind === "browser" && typeof target.browserId === "string" && target.browserId) {
    return tabItemKeyForBrowser(target.browserId);
  }
  if (
    target.kind === "plugin" &&
    target.pluginId === "sidebarly" &&
    target.panelId === "remote-browser" &&
    typeof target.params?.browserId === "string" &&
    target.params.browserId
  ) {
    return tabItemKeyForBrowser(target.params.browserId);
  }
  if (target.kind === "draft" && tabId) {
    return tabItemKeyForDraft(tabId);
  }
  return null;
}

/** Records the latest tab order rendered by Paseo's MobileWorkspaceTabSwitcher. */
export function recordMobileSwitcherTabs(
  wsKey: string,
  paneId: string,
  rawTabs: readonly unknown[],
): void {
  const hub = getMobileNativeHub();
  const prev = hub.snapshotByWsKey.get(wsKey);
  if (prev) {
    for (const oldTab of prev.tabs) {
      const existing = hub.tabMetaByTabId.get(oldTab.tabId);
      if (existing?.wsKey === wsKey) hub.tabMetaByTabId.delete(oldTab.tabId);
    }
  }

  const tabs: MobileSwitcherTabSnapshot[] = [];
  for (const raw of rawTabs) {
    if (!raw || typeof raw !== "object") continue;
    const tabId = (raw as { tabId?: unknown }).tabId;
    if (typeof tabId !== "string" || tabId.length === 0) continue;
    const itemKey = extractMobileTabItemKey(raw);
    tabs.push({ tabId, itemKey });
    hub.tabMetaByTabId.set(tabId, { wsKey, tabId, itemKey });
  }
  hub.snapshotByWsKey.set(wsKey, { wsKey, paneId, tabs });
}

export function lookupMobileSwitcherTab(
  tabId: string,
): {
  readonly wsKey: string;
  readonly paneId: string;
  readonly tabId: string;
  readonly itemKey: string | null;
  readonly tabs: readonly MobileSwitcherTabSnapshot[];
} | null {
  const hub = getMobileNativeHub();
  const meta = hub.tabMetaByTabId.get(tabId);
  if (!meta) return null;
  const snapshot = hub.snapshotByWsKey.get(meta.wsKey);
  if (!snapshot || snapshot.tabs.length === 0) return null;
  return {
    wsKey: snapshot.wsKey,
    paneId: snapshot.paneId,
    tabId: meta.tabId,
    itemKey: meta.itemKey,
    tabs: snapshot.tabs,
  };
}

function makeNativeSheetScope(wsKey: string, paneId: string): string {
  return `native-mobile-tabs:${wsKey}:${paneId}`;
}

function useMobileDragVisual(): TouchDragVisualState | null {
  const hub = getMobileNativeHub();
  const [visual, setVisual] = useState<TouchDragVisualState | null>(() => hub.dragStore.getVisual());
  useEffect(() => {
    setVisual(hub.dragStore.getVisual());
    return hub.dragStore.subscribe(() => {
      setVisual(hub.dragStore.getVisual());
    });
  }, [hub]);
  return visual;
}

function useBridgeTick(): number {
  const hub = getMobileNativeHub();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    hub.bridgeListeners.add(listener);
    return () => {
      hub.bridgeListeners.delete(listener);
    };
  }, [hub]);
  return tick;
}

/** Pure RN pin glyph for Paseo's isolated bottom sheet (no external icon context needed). */
function PinGlyph({ color }: { color: string }) {
  return (
    <View
      pointerEvents="none"
      style={{
        width: 14,
        height: 14,
        alignItems: "center",
        justifyContent: "center",
        transform: [{ rotate: "35deg" }],
      }}
    >
      <View style={{ width: 6, height: 2, borderRadius: 1, backgroundColor: color }} />
      <View style={{ width: 4, height: 4, backgroundColor: color }} />
      <View style={{ width: 8, height: 2, borderRadius: 1, backgroundColor: color }} />
      <View style={{ width: 1.5, height: 4, borderRadius: 0.75, backgroundColor: color }} />
    </View>
  );
}

/**
 * Wraps each row in Paseo's mobile Workspace tabs sheet to register row height, dim the dragged
 * row, and render the live drop indicator line above/below target rows.
 */
export function MobileNativeTabRowWrapper({
  wsKey,
  paneId,
  tabId,
  children,
}: {
  wsKey: string;
  paneId: string;
  tabId: string;
  children: ReactNode;
}) {
  const hub = getMobileNativeHub();
  const scope = makeNativeSheetScope(wsKey, paneId);
  const visual = useMobileDragVisual();
  useBridgeTick();

  useEffect(() => {
    return () => {
      hub.dragStore.unregisterHeight(scope, tabId);
    };
  }, [hub, scope, tabId]);

  const isDragging = visual?.scope === scope && visual.dragKey === tabId;
  const showBefore = visual?.scope === scope && visual.overKey === tabId && visual.position === "before";
  const showAfter = visual?.scope === scope && visual.overKey === tabId && visual.position === "after";
  const accent = hub.bridge?.accentColor ?? DEFAULT_ACCENT;

  const dropBar = (
    <View
      pointerEvents="none"
      style={{
        height: 2,
        marginHorizontal: 10,
        marginVertical: 1,
        borderRadius: 1,
        backgroundColor: accent,
      }}
    />
  );

  return (
    <View
      onLayout={(ev) => {
        const h = ev.nativeEvent.layout.height;
        if (h > 0) hub.dragStore.registerHeight(scope, tabId, h);
      }}
    >
      {showBefore ? dropBar : null}
      <View style={{ opacity: isDragging ? 0.45 : 1 }}>{children}</View>
      {showAfter ? dropBar : null}
    </View>
  );
}

/**
 * Trailing controls added ONLY on mobile/touch beside Paseo's native `...` tab menu trigger:
 * an optional clickable Pin badge (when manually pinned) + the vertical drag handle symbol.
 */
export function MobileNativeTabTrailing({
  wsKey,
  paneId,
  tabId,
  itemKey,
  originalAccessory,
}: {
  wsKey: string;
  paneId: string;
  tabId: string;
  itemKey: string | null;
  originalAccessory: ReactNode;
}) {
  const hub = getMobileNativeHub();
  const scope = makeNativeSheetScope(wsKey, paneId);
  const visual = useMobileDragVisual();
  useBridgeTick();

  const snapshot = hub.snapshotByWsKey.get(wsKey);
  const orderedTabIds = snapshot ? snapshot.tabs.map((t) => t.tabId) : [];
  const bridge = hub.bridge;
  const isPinned = Boolean(itemKey && bridge?.isPinned(wsKey, itemKey));
  const isDragging = visual?.scope === scope && visual.dragKey === tabId;
  const accent = bridge?.accentColor ?? DEFAULT_ACCENT;
  const muted = bridge?.mutedColor ?? DEFAULT_MUTED;

  const commitDrop = (dragTabId: string, targetIndex: number) => {
    const latestSnap = hub.snapshotByWsKey.get(wsKey);
    if (!latestSnap) return;
    const currentTabs = latestSnap.tabs;
    const fromIdx = currentTabs.findIndex((t) => t.tabId === dragTabId);
    if (fromIdx < 0) return;
    const clampedTarget = Math.max(0, Math.min(targetIndex, currentTabs.length - 1));
    if (clampedTarget === fromIdx) return;

    const nextTabs = currentTabs.filter((t) => t.tabId !== dragTabId);
    const moved = currentTabs[fromIdx]!;
    nextTabs.splice(clampedTarget, 0, moved);

    // Update Sidebarly's pin map first (same exact pin semantics as desktop top bar / sidebar),
    // then apply atomic pane reorder so Workspace tabs updates in 1 frame with zero bounce.
    if (moved.itemKey && hub.bridge) {
      const nextManagedKeys = nextTabs
        .map((t) => t.itemKey)
        .filter((k): k is string => k !== null);
      const managedTargetIdx = nextManagedKeys.indexOf(moved.itemKey);
      if (managedTargetIdx >= 0) {
        const prevNeighbor = managedTargetIdx > 0 ? (nextManagedKeys[managedTargetIdx - 1] ?? null) : null;
        hub.bridge.commitTabDrop(wsKey, moved.itemKey, managedTargetIdx, prevNeighbor);
      }
    }

    hub.reorderFn?.(
      wsKey,
      latestSnap.paneId || paneId,
      nextTabs.map((t) => t.tabId),
    );
  };

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {isPinned && itemKey && bridge ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Unpin tab order"
          hitSlop={6}
          onPress={() => bridge.unpinTab(wsKey, itemKey)}
          style={({ pressed }) => ({
            width: 26,
            height: 28,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.55 : 0.85,
          })}
        >
          <PinGlyph color={accent} />
        </Pressable>
      ) : null}
      {originalAccessory}
      {orderedTabIds.length > 1 ? (
        <TouchDragHandle
          store={hub.dragStore}
          scope={scope}
          itemKey={tabId}
          orderedKeys={orderedTabIds}
          rowGap={4}
          defaultRowHeight={46}
          hitSlop={{ top: 6, bottom: 6, left: 2, right: 6 }}
          color={muted}
          activeColor={accent}
          isDragging={isDragging}
          accessibilityLabel="Drag tab to reorder"
          onCommitDrop={commitDrop}
        />
      ) : null}
    </View>
  );
}

/**
 * Wraps Paseo's BottomSheetScrollView inside Workspace tabs on mobile to lock vertical scrolling
 * strictly while a tab drag handle is held, restoring normal scroll immediately on release.
 */
export function MobileTabSheetScrollLock({
  scrollElement,
}: {
  scrollElement: ReactElement<Record<string, unknown>>;
}) {
  const visual = useMobileDragVisual();
  const isDraggingNativeTab = Boolean(visual?.scope.startsWith("native-mobile-tabs:"));
  return cloneElement(scrollElement, { scrollEnabled: !isDraggingNativeTab });
}
