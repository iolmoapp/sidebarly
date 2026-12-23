import { useSyncExternalStore } from "react";
import type { OwnedSubscription, PaseoWorkspaceListResult } from "@getpaseo/client";
import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { archivedChangedSub, syncDraftTabRpc, type AgentSyncEvent, type DraftSyncEvent } from "../shared/rpc";
import {
  getDraftIdForTabId,
  getTabIdForDraftId,
  listObservedWorkspaces,
  subscribeObservedWorkspaces,
  subscribeWorkspaceLauncherReady,
  tryLaunchWorkspaceDraftWithId,
} from "./workspace-launcher";

export interface PendingRemoteDraft {
  readonly workspaceId: string;
  readonly draftId: string;
  readonly title: string;
  readonly createdAt: string;
  focusOnOpen: boolean;
}

interface TrackedWorkspaceEntry {
  readonly workspaceId: string;
  readonly drafts: Map<string, { syncId: string; title: string }>;
  readonly tabToSyncId: Map<string, string>;
  readonly syncIdToTab: Map<string, string>;
  readonly closingRemoteTabIds: Map<string, number>;
  readonly unsub: () => void;
}

const EMPTY_PENDING_DRAFTS: ReadonlyMap<string, readonly PendingRemoteDraft[]> = new Map();
const pendingRemoteDraftsByWs = new Map<string, Map<string, PendingRemoteDraft>>();
const pendingListeners = new Set<() => void>();
let pendingSnapshot: ReadonlyMap<string, readonly PendingRemoteDraft[]> = EMPTY_PENDING_DRAFTS;
let activeDismissSender: ((workspaceId: string, draftId: string) => void) | null = null;

function publishPendingSnapshot(): void {
  if (pendingRemoteDraftsByWs.size === 0) {
    pendingSnapshot = EMPTY_PENDING_DRAFTS;
  } else {
    const next = new Map<string, readonly PendingRemoteDraft[]>();
    for (const [wsId, drafts] of pendingRemoteDraftsByWs) {
      if (drafts.size > 0) next.set(wsId, [...drafts.values()]);
    }
    pendingSnapshot = next.size === 0 ? EMPTY_PENDING_DRAFTS : next;
  }
  for (const listener of pendingListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function subscribePendingRemoteDrafts(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

function getPendingRemoteDraftsSnapshot(): ReadonlyMap<string, readonly PendingRemoteDraft[]> {
  return pendingSnapshot;
}

/**
 * Exposes remote `New Agent` (`paseo/draft`) tabs opened on another device for workspaces that
 * haven't been mounted locally yet, so Sidebarly's sidebar shows them immediately before clicking in.
 */
export function usePendingRemoteDrafts(): ReadonlyMap<string, readonly PendingRemoteDraft[]> {
  return useSyncExternalStore(
    subscribePendingRemoteDrafts,
    getPendingRemoteDraftsSnapshot,
    getPendingRemoteDraftsSnapshot,
  );
}

export function markPendingRemoteDraftFocus(workspaceId: string, draftId: string): void {
  const entry = pendingRemoteDraftsByWs.get(workspaceId)?.get(draftId);
  if (entry) entry.focusOnOpen = true;
}

export function dismissPendingRemoteDraft(workspaceId: string, draftId: string): void {
  const wsMap = pendingRemoteDraftsByWs.get(workspaceId);
  if (wsMap?.delete(draftId)) {
    if (wsMap.size === 0) pendingRemoteDraftsByWs.delete(workspaceId);
    publishPendingSnapshot();
  }
  activeDismissSender?.(workspaceId, draftId);
}

function resolveMainPaneId(handle: PluginWorkspaceLayout): string | undefined {
  try {
    return handle.get().panes.find((pane) => pane.kind === "main")?.id;
  } catch {
    return undefined;
  }
}

function extractWorkspaceIdFromInternalKey(internalWsKey: string): string | null {
  const idx = internalWsKey.indexOf(":");
  return idx > 0 && idx < internalWsKey.length - 1 ? internalWsKey.slice(idx + 1) : null;
}

/**
 * Keeps active agents and `New Agent` (`paseo/draft`) tabs synchronized instantaneously across
 * every connected Paseo client on this host (mobile <-> desktop), even while mobile's sidebar drawer is closed.
 */
export function startCrossDeviceSync(client: PluginClientContext): () => void {
  const workspaceLayout =
    typeof client.workspaceLayout === "function"
      ? (workspaceId: string) => client.workspaceLayout(workspaceId)
      : null;
  if (!workspaceLayout) return () => {};

  let disposed = false;
  let applyingRemote = false;
  const clientId = `sb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const trackedByWsId = new Map<string, TrackedWorkspaceEntry>();
  const pendingAgentOpenTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const sendDraftSync = (
    workspaceId: string,
    action: "open" | "close",
    draftId: string,
    title?: string,
  ) => {
    if (disposed) return;
    void client
      .rpc(syncDraftTabRpc, {
        clientId,
        workspaceId,
        action,
        draftId,
        ...(title ? { title } : {}),
      })
      .catch(() => {});
  };

  activeDismissSender = (workspaceId, draftId) => {
    sendDraftSync(workspaceId, "close", draftId);
  };

  const removePendingRemoteDraft = (workspaceId: string, draftId: string) => {
    const wsMap = pendingRemoteDraftsByWs.get(workspaceId);
    if (!wsMap || !wsMap.delete(draftId)) return;
    if (wsMap.size === 0) pendingRemoteDraftsByWs.delete(workspaceId);
    publishPendingSnapshot();
  };

  const readCurrentDraftTabs = (handle: PluginWorkspaceLayout) => {
    try {
      return handle.get().tabs.filter((tab) => tab.panelId === "paseo/draft");
    } catch {
      return [];
    }
  };

  const handleWorkspaceLayoutChange = (entry: TrackedWorkspaceEntry, handle: PluginWorkspaceLayout) => {
    if (disposed || applyingRemote) return;
    const now = Date.now();
    const currentTabs = readCurrentDraftTabs(handle);
    const currentById = new Map<string, { title: string }>();
    for (const tab of currentTabs) {
      currentById.set(tab.id, { title: tab.title.trim() || "New Agent" });
    }

    // Prune expired or completed remote-close guards.
    for (const [tabId, expiresAt] of [...entry.closingRemoteTabIds.entries()]) {
      if (!currentById.has(tabId) || now >= expiresAt) {
        entry.closingRemoteTabIds.delete(tabId);
      }
    }

    // 1. Detect newly opened local draft tabs.
    for (const [tabId, info] of currentById) {
      if (entry.drafts.has(tabId)) continue;
      if (entry.closingRemoteTabIds.has(tabId)) continue;
      const syncId = entry.tabToSyncId.get(tabId) ?? getDraftIdForTabId(entry.workspaceId, tabId);
      entry.tabToSyncId.set(tabId, syncId);
      entry.syncIdToTab.set(syncId, tabId);
      entry.drafts.set(tabId, { syncId, title: info.title });
      removePendingRemoteDraft(entry.workspaceId, syncId);
      sendDraftSync(entry.workspaceId, "open", syncId, info.title);
    }

    // 2. Detect closed or retargeted local draft tabs.
    for (const [tabId, prev] of [...entry.drafts.entries()]) {
      if (currentById.has(tabId)) continue;
      entry.drafts.delete(tabId);
      entry.tabToSyncId.delete(tabId);
      if (entry.syncIdToTab.get(prev.syncId) === tabId) {
        entry.syncIdToTab.delete(prev.syncId);
      }
      sendDraftSync(entry.workspaceId, "close", prev.syncId);
    }
  };

  const trackWorkspace = (workspaceId: string): TrackedWorkspaceEntry | null => {
    if (disposed || !workspaceId) return null;
    const existing = trackedByWsId.get(workspaceId);
    if (existing) return existing;

    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return null;
    }

    const drafts = new Map<string, { syncId: string; title: string }>();
    const tabToSyncId = new Map<string, string>();
    const syncIdToTab = new Map<string, string>();
    const closingRemoteTabIds = new Map<string, number>();

    // Seed pre-existing draft tabs silently so startup/reload never broadcasts stale opens.
    for (const tab of readCurrentDraftTabs(handle)) {
      const syncId = getDraftIdForTabId(workspaceId, tab.id);
      const title = tab.title.trim() || "New Agent";
      drafts.set(tab.id, { syncId, title });
      tabToSyncId.set(tab.id, syncId);
      syncIdToTab.set(syncId, tab.id);
    }

    let entry!: TrackedWorkspaceEntry;
    const unsub = handle.subscribe(() => {
      handleWorkspaceLayoutChange(entry, handle);
    });
    entry = {
      workspaceId,
      drafts,
      tabToSyncId,
      syncIdToTab,
      closingRemoteTabIds,
      unsub,
    };
    trackedByWsId.set(workspaceId, entry);
    return entry;
  };

  const openRemoteDraftNow = (
    workspaceId: string,
    draftId: string,
    title: string,
    focus: boolean,
  ): boolean => {
    const entry = trackWorkspace(workspaceId);
    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return false;
    }

    const beforeState = handle.get();
    const existingTabId =
      entry?.syncIdToTab.get(draftId) ?? getTabIdForDraftId(workspaceId, draftId) ?? draftId;
    const existingTab = beforeState.tabs.find(
      (tab) => tab.panelId === "paseo/draft" && tab.id === existingTabId,
    );
    if (existingTab) {
      if (focus) {
        try {
          handle.focus(existingTab.id);
        } catch {
          // Ignore focus errors.
        }
      }
      removePendingRemoteDraft(workspaceId, draftId);
      return true;
    }

    const beforeDraftIds = new Set(
      beforeState.tabs.filter((tab) => tab.panelId === "paseo/draft").map((tab) => tab.id),
    );
    const prevFocusedId = beforeState.focusedTabId;
    const prevFocusedTab = prevFocusedId
      ? beforeState.tabs.find((tab) => tab.id === prevFocusedId)
      : null;
    const shouldRestoreFocus = Boolean(
      !focus && prevFocusedTab && prevFocusedTab.panelId !== "paseo/new_tab",
    );
    const mainPaneId = resolveMainPaneId(handle);

    applyingRemote = true;
    let launched = false;
    try {
      launched = tryLaunchWorkspaceDraftWithId(workspaceId, draftId, {
        ...(mainPaneId ? { paneId: mainPaneId } : {}),
      });
      if (launched) {
        const afterState = handle.get();
        const createdTab =
          afterState.tabs.find(
            (tab) => tab.panelId === "paseo/draft" && !beforeDraftIds.has(tab.id),
          ) ??
          afterState.tabs.find((tab) => tab.panelId === "paseo/draft" && tab.id === draftId) ??
          null;
        if (createdTab && entry) {
          entry.closingRemoteTabIds.delete(createdTab.id);
          entry.tabToSyncId.set(createdTab.id, draftId);
          entry.syncIdToTab.set(draftId, createdTab.id);
          entry.drafts.set(createdTab.id, {
            syncId: draftId,
            title: createdTab.title.trim() || title || "New Agent",
          });
        }
        if (shouldRestoreFocus && prevFocusedId && afterState.focusedTabId !== prevFocusedId) {
          try {
            handle.focus(prevFocusedId);
          } catch {
            // Ignore if previous tab is unavailable.
          }
        }
      }
    } finally {
      applyingRemote = false;
    }

    if (launched) {
      removePendingRemoteDraft(workspaceId, draftId);
    }
    return launched;
  };

  const handleRemoteDraftEvent = (event: DraftSyncEvent) => {
    if (disposed || event.originClientId === clientId) return;
    const { workspaceId, action, draftId } = event;
    const title = event.title?.trim() || "New Agent";

    if (action === "open") {
      if (openRemoteDraftNow(workspaceId, draftId, title, false)) return;
      let wsMap = pendingRemoteDraftsByWs.get(workspaceId);
      if (!wsMap) {
        wsMap = new Map();
        pendingRemoteDraftsByWs.set(workspaceId, wsMap);
      }
      if (!wsMap.has(draftId)) {
        wsMap.set(draftId, {
          workspaceId,
          draftId,
          title,
          createdAt: new Date().toISOString(),
          focusOnOpen: false,
        });
        publishPendingSnapshot();
      }
      return;
    }

    // action === "close"
    removePendingRemoteDraft(workspaceId, draftId);
    const entry = trackWorkspace(workspaceId);
    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return;
    }

    const targetTabId =
      entry?.syncIdToTab.get(draftId) ?? getTabIdForDraftId(workspaceId, draftId) ?? draftId;
    const matchingTab = handle
      .get()
      .tabs.find((tab) => tab.panelId === "paseo/draft" && tab.id === targetTabId);
    if (!matchingTab) return;

    if (entry) {
      entry.closingRemoteTabIds.set(matchingTab.id, Date.now() + 3_000);
      entry.drafts.delete(matchingTab.id);
      entry.tabToSyncId.delete(matchingTab.id);
      if (entry.syncIdToTab.get(draftId) === matchingTab.id) {
        entry.syncIdToTab.delete(draftId);
      }
    }

    applyingRemote = true;
    try {
      handle.close(matchingTab.id);
    } catch {
      // Ignore if tab already closed.
    } finally {
      applyingRemote = false;
    }
  };

  const clearPendingAgentTimer = (agentId: string) => {
    const timer = pendingAgentOpenTimers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingAgentOpenTimers.delete(agentId);
    }
  };

  const handleRemoteAgentEvent = (event: AgentSyncEvent) => {
    if (disposed) return;
    if (event.action === "removed") {
      clearPendingAgentTimer(event.agentId);
      return;
    }
    if (event.isSubagent || !event.workspaceId) return;

    // Wait briefly so same-device draft retargeting and session store hydration settle first.
    clearPendingAgentTimer(event.agentId);
    const tryOpen = (retry: boolean) => {
      pendingAgentOpenTimers.delete(event.agentId);
      if (disposed) return;
      try {
        const handle = workspaceLayout(event.workspaceId);
        const alreadyOpen = handle
          .get()
          .tabs.some(
            (tab) =>
              tab.panelId === "paseo/agent" && String(tab.params.agentId ?? "") === event.agentId,
          );
        if (alreadyOpen) return;
        handle.open(
          { panelId: "paseo/agent", params: { agentId: event.agentId } },
          { intent: "background" },
        );
      } catch {
        if (retry) {
          const retryTimer = setTimeout(() => tryOpen(false), 500);
          pendingAgentOpenTimers.set(event.agentId, retryTimer);
        }
      }
    };
    const timer = setTimeout(() => tryOpen(true), 120);
    pendingAgentOpenTimers.set(event.agentId, timer);
  };

  // Seed already-observed workspaces and track any workspace that renders later.
  for (const workspaceId of listObservedWorkspaces().keys()) {
    trackWorkspace(workspaceId);
  }
  const unsubObserved = subscribeObservedWorkspaces((workspaceId) => {
    trackWorkspace(workspaceId);
  });

  // Replay pending remote draft opens once their workspace mounts its native launcher.
  const unsubLauncherReady = subscribeWorkspaceLauncherReady((internalWsKey) => {
    if (disposed) return;
    const workspaceId = extractWorkspaceIdFromInternalKey(internalWsKey);
    if (!workspaceId) return;
    const wsMap = pendingRemoteDraftsByWs.get(workspaceId);
    if (!wsMap || wsMap.size === 0) return;
    const queued = [...wsMap.values()];
    for (const draft of queued) {
      openRemoteDraftNow(workspaceId, draft.draftId, draft.title, draft.focusOnOpen);
    }
  });

  // Subscribe to all non-background workspaces on this host so unfocused workspaces also sync.
  let wsListSubscription: OwnedSubscription<PaseoWorkspaceListResult> | null = null;
  let unsubWsListObserver: (() => void) | null = null;
  void client.paseo.workspaces
    .list({
      filter: { includeBackground: false },
      page: { limit: 200 },
      subscribe: {},
    })
    .then((listed) => {
      if (disposed) {
        void listed.subscription.release().catch(() => {});
        return;
      }
      wsListSubscription = listed.subscription;
      const syncWorkspaceSet = (entries: PaseoWorkspaceListResult["entries"]) => {
        const activeIds = new Set<string>();
        for (const ws of entries) {
          if (ws.background) continue;
          activeIds.add(ws.id);
          trackWorkspace(ws.id);
        }
        for (const [wsId, tracked] of [...trackedByWsId.entries()]) {
          if (!activeIds.has(wsId) && !listObservedWorkspaces().has(wsId)) {
            tracked.unsub();
            trackedByWsId.delete(wsId);
          }
        }
      };
      syncWorkspaceSet(listed.entries);
      unsubWsListObserver = listed.subscription.subscribe({
        snapshot: (snap) => syncWorkspaceSet(snap.entries),
        update: (msg) => {
          if (msg.type !== "workspace_update") return;
          if (msg.payload.kind === "remove") {
            const removedId = msg.payload.id;
            const tracked = trackedByWsId.get(removedId);
            if (tracked) {
              tracked.unsub();
              trackedByWsId.delete(removedId);
            }
            if (pendingRemoteDraftsByWs.delete(removedId)) {
              publishPendingSnapshot();
            }
            return;
          }
          if (msg.payload.kind === "upsert") {
            const ws = msg.payload.workspace;
            if (!ws.background) {
              trackWorkspace(ws.id);
            }
          }
        },
      });
    })
    .catch(() => {});

  const subHandle = client.subscribe(archivedChangedSub, {}, (event) => {
    if (event.draftEvent) handleRemoteDraftEvent(event.draftEvent);
    if (event.agentEvent) handleRemoteAgentEvent(event.agentEvent);
  });

  return () => {
    disposed = true;
    activeDismissSender = null;
    subHandle();
    unsubObserved();
    unsubLauncherReady();
    if (unsubWsListObserver) {
      try {
        unsubWsListObserver();
      } catch {
        // Ignore cleanup errors.
      }
      unsubWsListObserver = null;
    }
    if (wsListSubscription) {
      void wsListSubscription.release().catch(() => {});
      wsListSubscription = null;
    }
    for (const timer of pendingAgentOpenTimers.values()) clearTimeout(timer);
    pendingAgentOpenTimers.clear();
    for (const tracked of trackedByWsId.values()) {
      try {
        tracked.unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    trackedByWsId.clear();
    if (pendingRemoteDraftsByWs.size > 0) {
      pendingRemoteDraftsByWs.clear();
      publishPendingSnapshot();
    }
  };
}
