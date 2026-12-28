import { useSyncExternalStore } from "react";
import type { OwnedSubscription, PaseoWorkspaceListResult } from "@getpaseo/client";
import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import {
  archivedChangedSub,
  syncDraftTabRpc,
  type AgentSyncEvent,
  type ClosedDraftSnapshot,
  type DraftSyncEvent,
  type OpenDraftSnapshot,
} from "../shared/rpc";
import { applySyncedBrowserState } from "./browser-sync";
import {
  beginRemoteCloseConfirmBypass,
  getDraftIdForTabId,
  getTabIdForDraftId,
  hasObservedDraftIdForTab,
  listObservedWorkspaces,
  subscribeObservedDraftTabs,
  subscribeObservedWorkspaces,
  subscribeWorkspaceLauncherReady,
  tryLaunchWorkspaceAgentTab,
  tryLaunchWorkspaceDraftWithId,
  tryReplaceWorkspaceTabWithNewTab,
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
  readonly pendingLocalOpenTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly unsub: () => void;
}

const EMPTY_PENDING_DRAFTS: ReadonlyMap<string, readonly PendingRemoteDraft[]> = new Map();
const pendingRemoteDraftsByWs = new Map<string, Map<string, PendingRemoteDraft>>();
const pendingUnarchivedAgentsByWs = new Map<string, Set<string>>();
const pendingListeners = new Set<() => void>();
let pendingSnapshot: ReadonlyMap<string, readonly PendingRemoteDraft[]> = EMPTY_PENDING_DRAFTS;
let activeDismissSender: ((workspaceId: string, draftId: string) => void) | null = null;
let activeUnarchivedOpener: ((workspaceId: string, agentId: string) => boolean) | null = null;

const REMOTE_CLOSE_GUARD_MS = 10_000;
const LOCAL_DRAFT_ID_SETTLE_MS = 60;
const REMOTE_AGENT_REMOVE_DELAY_MS = 450;
const GHOST_SWEEP_DELAY_MS = 1_200;
const RECENT_AGENT_GRACE_MS = 20_000;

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

/**
 * Opens an unarchived agent tab WITHOUT setting `pin: true` in Paseo's `pinnedAgentIdsByWorkspace`.
 * If the target workspace isn't mounted yet, queues it to open unpinned as soon as it mounts.
 */
export function openUnarchivedAgentUnpinned(workspaceId: string, agentId: string): boolean {
  if (activeUnarchivedOpener?.(workspaceId, agentId)) {
    return true;
  }
  let set = pendingUnarchivedAgentsByWs.get(workspaceId);
  if (!set) {
    set = new Set();
    pendingUnarchivedAgentsByWs.set(workspaceId, set);
  }
  set.add(agentId);
  return false;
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

function draftPairKey(workspaceId: string, draftId: string): string {
  return `${workspaceId}\u0000${draftId}`;
}

/**
 * Keeps active agents and `New Agent` (`paseo/draft`) tabs synchronized across every connected
 * Paseo client on this host (mobile <-> desktop) without pinning agents or popping up
 * "Unsaved changes" prompts on remote closes.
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
  const pendingAgentCloseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingGhostSweepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const recentlyActiveAgentAt = new Map<string, number>();
  const sweptWorkspaces = new Set<string>();
  const knownClosedDraftKeys = new Set<string>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeBypassReleases = new Set<() => void>();
  let latestActiveAgentIds: Set<string> | null = null;

  const scheduleCleanupTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      fn();
    }, ms);
    activeTimers.add(timer);
    return timer;
  };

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

  const removePendingUnarchivedAgent = (workspaceId: string, agentId: string) => {
    if (workspaceId) {
      const set = pendingUnarchivedAgentsByWs.get(workspaceId);
      if (set?.delete(agentId) && set.size === 0) {
        pendingUnarchivedAgentsByWs.delete(workspaceId);
      }
      return;
    }
    for (const [wsId, set] of [...pendingUnarchivedAgentsByWs.entries()]) {
      if (set.delete(agentId) && set.size === 0) {
        pendingUnarchivedAgentsByWs.delete(wsId);
      }
    }
  };

  const readCurrentDraftTabs = (handle: PluginWorkspaceLayout) => {
    try {
      return handle.get().tabs.filter((tab) => tab.panelId === "paseo/draft");
    } catch {
      return [];
    }
  };

  const findOpenDraftTabForSyncId = (
    entry: TrackedWorkspaceEntry | null,
    workspaceId: string,
    handle: PluginWorkspaceLayout,
    draftId: string,
  ) => {
    const openDrafts = readCurrentDraftTabs(handle);
    if (openDrafts.length === 0) return null;

    const candidateTabIds = new Set<string>();
    const mapped = entry?.syncIdToTab.get(draftId);
    if (mapped) candidateTabIds.add(mapped);
    const observed = getTabIdForDraftId(workspaceId, draftId);
    if (observed) candidateTabIds.add(observed);
    candidateTabIds.add(draftId);

    for (const tab of openDrafts) {
      if (candidateTabIds.has(tab.id)) return tab;
    }
    for (const tab of openDrafts) {
      if (getDraftIdForTabId(workspaceId, tab.id) === draftId) return tab;
    }
    return null;
  };

  /**
   * Closes a remote-closed `paseo/draft` tab silently with ZERO "Unsaved changes" prompt on
   * Desktop Electron, Web, iOS, and Android.
   */
  const closeRemoteDraftTabNow = (workspaceId: string, draftId: string): boolean => {
    removePendingRemoteDraft(workspaceId, draftId);
    const entry = trackWorkspace(workspaceId);
    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return false;
    }

    const matchingTab = findOpenDraftTabForSyncId(entry, workspaceId, handle, draftId);
    if (!matchingTab) return false;

    if (entry) {
      const pendingTimer = entry.pendingLocalOpenTimers.get(matchingTab.id);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        entry.pendingLocalOpenTimers.delete(matchingTab.id);
      }
      entry.closingRemoteTabIds.set(matchingTab.id, Date.now() + REMOTE_CLOSE_GUARD_MS);
      entry.drafts.delete(matchingTab.id);
      entry.tabToSyncId.delete(matchingTab.id);
      if (entry.syncIdToTab.get(draftId) === matchingTab.id) {
        entry.syncIdToTab.delete(draftId);
      }
    }

    const releaseBypass = beginRemoteCloseConfirmBypass(2_500);
    activeBypassReleases.add(releaseBypass);
    const finishBypass = () => {
      activeBypassReleases.delete(releaseBypass);
      releaseBypass();
    };

    applyingRemote = true;
    try {
      // Primary silent close path: replace dirty draft target with an empty `new_tab` in-place
      // so Paseo's closeWorkspaceTab skips `hasUnsavedDraft` & `confirmDialog` completely
      // (even on Electron where `paseoDesktop.dialog.ask` is frozen by contextBridge).
      tryReplaceWorkspaceTabWithNewTab(workspaceId, matchingTab.id);
      const stillPresent = handle.get().tabs.some((tab) => tab.id === matchingTab.id);
      if (stillPresent) {
        handle.close(matchingTab.id);
      }
    } catch {
      // Ignore if tab already closed.
    } finally {
      applyingRemote = false;
      scheduleCleanupTimer(finishBypass, 350);
    }
    return true;
  };

  /**
   * Closes and unpins an archived/deleted/ghost `paseo/agent` tab cleanly.
   */
  const closeRemoteRemovedAgentTab = (workspaceId: string, agentId: string): boolean => {
    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return false;
    }
    let matchingTabs: readonly { readonly id: string }[] = [];
    try {
      matchingTabs = handle
        .get()
        .tabs.filter(
          (tab) => tab.panelId === "paseo/agent" && String(tab.params.agentId ?? "") === agentId,
        );
    } catch {
      return false;
    }
    if (matchingTabs.length === 0) return false;

    const releaseBypass = beginRemoteCloseConfirmBypass(2_500);
    activeBypassReleases.add(releaseBypass);
    const finishBypass = () => {
      activeBypassReleases.delete(releaseBypass);
      releaseBypass();
    };

    applyingRemote = true;
    try {
      for (const tab of matchingTabs) {
        try {
          handle.close(tab.id);
        } catch {
          // Ignore if tab already closed.
        }
      }
    } finally {
      applyingRemote = false;
      scheduleCleanupTimer(finishBypass, 350);
    }
    return true;
  };

  /**
   * Opens an agent tab via Paseo's native workspace launcher WITHOUT setting `pin: true`
   * (preventing future ghost tabs if the agent is later archived or deleted).
   */
  const openAgentTabUnpinnedNow = (workspaceId: string, agentId: string): boolean => {
    if (disposed || !workspaceId || !agentId) return false;
    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return false;
    }

    let beforeState;
    try {
      beforeState = handle.get();
    } catch {
      return false;
    }

    const alreadyOpen = beforeState.tabs.some(
      (tab) => tab.panelId === "paseo/agent" && String(tab.params.agentId ?? "") === agentId,
    );
    if (alreadyOpen) {
      removePendingUnarchivedAgent(workspaceId, agentId);
      return true;
    }

    const prevFocusedId = beforeState.focusedTabId;
    const prevFocusedTab = prevFocusedId
      ? beforeState.tabs.find((tab) => tab.id === prevFocusedId)
      : null;
    const shouldRestoreFocus = Boolean(
      prevFocusedTab && prevFocusedTab.panelId !== "paseo/new_tab",
    );
    const mainPaneId = resolveMainPaneId(handle);

    applyingRemote = true;
    let launched = false;
    try {
      launched = tryLaunchWorkspaceAgentTab(workspaceId, agentId, {
        ...(mainPaneId ? { paneId: mainPaneId } : {}),
      });
      if (launched && shouldRestoreFocus && prevFocusedId) {
        const afterState = handle.get();
        if (afterState.focusedTabId !== prevFocusedId) {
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
      recentlyActiveAgentAt.set(agentId, Date.now());
      removePendingUnarchivedAgent(workspaceId, agentId);
    }
    return launched;
  };

  activeUnarchivedOpener = openAgentTabUnpinnedNow;

  const commitLocalDraftOpen = (
    entry: TrackedWorkspaceEntry,
    handle: PluginWorkspaceLayout,
    tabId: string,
  ) => {
    if (disposed || applyingRemote) return;
    const timer = entry.pendingLocalOpenTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      entry.pendingLocalOpenTimers.delete(tabId);
    }
    if (entry.drafts.has(tabId) || entry.closingRemoteTabIds.has(tabId)) return;

    const currentTab = readCurrentDraftTabs(handle).find((t) => t.id === tabId);
    if (!currentTab) return;

    const title = currentTab.title.trim() || "New Agent";
    const syncId = entry.tabToSyncId.get(tabId) ?? getDraftIdForTabId(entry.workspaceId, tabId);
    knownClosedDraftKeys.delete(draftPairKey(entry.workspaceId, syncId));
    entry.tabToSyncId.set(tabId, syncId);
    entry.syncIdToTab.set(syncId, tabId);
    entry.drafts.set(tabId, { syncId, title });
    removePendingRemoteDraft(entry.workspaceId, syncId);
    sendDraftSync(entry.workspaceId, "open", syncId, title);
  };

  const reconcileObservedDraftIdsForWorkspace = (workspaceId: string) => {
    if (disposed) return;
    const entry = trackedByWsId.get(workspaceId);
    if (!entry) return;
    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return;
    }

    // 1. Flush any deferred local opens whose true `target.draftId` was just rendered by React.
    for (const tabId of [...entry.pendingLocalOpenTimers.keys()]) {
      if (hasObservedDraftIdForTab(workspaceId, tabId)) {
        commitLocalDraftOpen(entry, handle, tabId);
      }
    }

    // 2. Upgrade startup-seeded draft entries from placeholder `tabId` to real `target.draftId`,
    //    and immediately close any draft that was closed remotely while this device was offline.
    for (const [tabId, info] of [...entry.drafts.entries()]) {
      if (!hasObservedDraftIdForTab(workspaceId, tabId)) continue;
      const observedDraftId = getDraftIdForTabId(workspaceId, tabId);
      if (observedDraftId && observedDraftId !== info.syncId) {
        if (entry.syncIdToTab.get(info.syncId) === tabId) {
          entry.syncIdToTab.delete(info.syncId);
        }
        entry.tabToSyncId.set(tabId, observedDraftId);
        entry.syncIdToTab.set(observedDraftId, tabId);
        entry.drafts.set(tabId, { syncId: observedDraftId, title: info.title });
      }
      const effectiveId = observedDraftId || info.syncId;
      if (knownClosedDraftKeys.has(draftPairKey(workspaceId, effectiveId))) {
        closeRemoteDraftTabNow(workspaceId, effectiveId);
      }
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

    // Prune completed or expired remote-close guards.
    for (const [tabId, expiresAt] of [...entry.closingRemoteTabIds.entries()]) {
      if (!currentById.has(tabId) || now >= expiresAt) {
        entry.closingRemoteTabIds.delete(tabId);
      }
    }

    // Cancel pending local-open broadcasts for tabs that already disappeared.
    for (const [tabId, timer] of [...entry.pendingLocalOpenTimers.entries()]) {
      if (!currentById.has(tabId)) {
        clearTimeout(timer);
        entry.pendingLocalOpenTimers.delete(tabId);
      }
    }

    // 1. Detect newly opened local draft tabs; wait up to 60ms for React to report the real `target.draftId`.
    for (const tabId of currentById.keys()) {
      if (entry.drafts.has(tabId) || entry.closingRemoteTabIds.has(tabId)) continue;
      if (entry.tabToSyncId.has(tabId) || hasObservedDraftIdForTab(entry.workspaceId, tabId)) {
        commitLocalDraftOpen(entry, handle, tabId);
      } else if (!entry.pendingLocalOpenTimers.has(tabId)) {
        const timer = setTimeout(() => {
          entry.pendingLocalOpenTimers.delete(tabId);
          commitLocalDraftOpen(entry, handle, tabId);
        }, LOCAL_DRAFT_ID_SETTLE_MS);
        entry.pendingLocalOpenTimers.set(tabId, timer);
      }
    }

    // 2. Detect closed or retargeted local draft tabs.
    for (const [tabId, prev] of [...entry.drafts.entries()]) {
      if (currentById.has(tabId)) continue;
      entry.drafts.delete(tabId);
      entry.tabToSyncId.delete(tabId);
      if (entry.syncIdToTab.get(prev.syncId) === tabId) {
        entry.syncIdToTab.delete(prev.syncId);
      }
      knownClosedDraftKeys.add(draftPairKey(entry.workspaceId, prev.syncId));
      sendDraftSync(entry.workspaceId, "close", prev.syncId);
    }
  };

  /**
   * One-time-per-connection sweep per workspace that removes ghost archived/deleted/background
   * `paseo/agent` tabs left pinned in `pinnedAgentIdsByWorkspace` from prior sessions.
   */
  const scheduleGhostAgentSweepForWorkspace = (workspaceId: string) => {
    if (disposed || !latestActiveAgentIds || sweptWorkspaces.has(workspaceId)) return;
    if (pendingGhostSweepTimers.has(workspaceId)) return;

    const timer = setTimeout(() => {
      pendingGhostSweepTimers.delete(workspaceId);
      if (disposed || !latestActiveAgentIds || sweptWorkspaces.has(workspaceId)) return;
      sweptWorkspaces.add(workspaceId);

      let handle: PluginWorkspaceLayout;
      try {
        handle = workspaceLayout(workspaceId);
      } catch {
        return;
      }

      let tabs;
      try {
        tabs = handle.get().tabs;
      } catch {
        return;
      }

      const now = Date.now();
      const ghostAgentIds = new Set<string>();
      for (const tab of tabs) {
        if (tab.panelId !== "paseo/agent") continue;
        const agentId = String(tab.params.agentId ?? "");
        if (!agentId) continue;
        if (latestActiveAgentIds.has(agentId)) continue;
        const recentAt = recentlyActiveAgentAt.get(agentId);
        if (recentAt !== undefined && now - recentAt < RECENT_AGENT_GRACE_MS) continue;
        ghostAgentIds.add(agentId);
      }

      for (const ghostId of ghostAgentIds) {
        closeRemoteRemovedAgentTab(workspaceId, ghostId);
      }
    }, GHOST_SWEEP_DELAY_MS);
    pendingGhostSweepTimers.set(workspaceId, timer);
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
    const pendingLocalOpenTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
      pendingLocalOpenTimers,
      unsub,
    };
    trackedByWsId.set(workspaceId, entry);

    if (latestActiveAgentIds) {
      scheduleGhostAgentSweepForWorkspace(workspaceId);
    }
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
    const existingTab = findOpenDraftTabForSyncId(entry, workspaceId, handle, draftId);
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

  const handleRemoteDraftOpen = (workspaceId: string, draftId: string, rawTitle?: string) => {
    const title = rawTitle?.trim() || "New Agent";
    knownClosedDraftKeys.delete(draftPairKey(workspaceId, draftId));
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
  };

  const handleRemoteDraftEvent = (event: DraftSyncEvent) => {
    if (disposed || event.originClientId === clientId) return;
    if (event.action === "open") {
      handleRemoteDraftOpen(event.workspaceId, event.draftId, event.title);
      return;
    }
    knownClosedDraftKeys.add(draftPairKey(event.workspaceId, event.draftId));
    closeRemoteDraftTabNow(event.workspaceId, event.draftId);
  };

  const clearPendingAgentOpenTimer = (agentId: string) => {
    const timer = pendingAgentOpenTimers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingAgentOpenTimers.delete(agentId);
    }
  };

  const clearPendingAgentCloseTimer = (agentId: string) => {
    const timer = pendingAgentCloseTimers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingAgentCloseTimers.delete(agentId);
    }
  };

  const handleRemoteAgentEvent = (event: AgentSyncEvent) => {
    if (disposed) return;

    if (event.action === "removed") {
      clearPendingAgentOpenTimer(event.agentId);
      removePendingUnarchivedAgent(event.workspaceId, event.agentId);
      latestActiveAgentIds?.delete(event.agentId);
      recentlyActiveAgentAt.delete(event.agentId);

      // Give Paseo's native reconciler & sessionStore 450ms to silently prune unpinned tabs first;
      // if the tab is still open (unfocused workspace or pinned agent), close & unpin it explicitly.
      clearPendingAgentCloseTimer(event.agentId);
      const closeTimer = setTimeout(() => {
        pendingAgentCloseTimers.delete(event.agentId);
        if (disposed) return;
        if (event.workspaceId) {
          closeRemoteRemovedAgentTab(event.workspaceId, event.agentId);
          return;
        }
        for (const wsId of trackedByWsId.keys()) {
          if (closeRemoteRemovedAgentTab(wsId, event.agentId)) break;
        }
      }, REMOTE_AGENT_REMOVE_DELAY_MS);
      pendingAgentCloseTimers.set(event.agentId, closeTimer);
      return;
    }

    if (event.isSubagent || !event.workspaceId) return;
    clearPendingAgentCloseTimer(event.agentId);
    latestActiveAgentIds?.add(event.agentId);
    recentlyActiveAgentAt.set(event.agentId, Date.now());

    // Wait briefly so Paseo's own reconcileTabs / same-device draft retargeting settle first.
    clearPendingAgentOpenTimer(event.agentId);
    const timer = setTimeout(() => {
      pendingAgentOpenTimers.delete(event.agentId);
      if (disposed) return;
      // Never call `workspaceLayout.open()` here (Paseo hardcodes `pin: true` on it, which traps
      // later archived/deleted agents as ghost tabs). Use unpinned launcher open when mounted;
      // if unmounted, brand-new agents auto-open via Paseo's native reconciler when opened, and
      // unarchived agents queue for unpinned launch when the workspace mounts.
      if (openAgentTabUnpinnedNow(event.workspaceId, event.agentId)) return;
      if (event.wasUnarchived) {
        openUnarchivedAgentUnpinned(event.workspaceId, event.agentId);
      }
    }, 150);
    pendingAgentOpenTimers.set(event.agentId, timer);
  };

  const handleClosedDraftsSnapshot = (closedDrafts: readonly ClosedDraftSnapshot[]) => {
    for (const item of closedDrafts) {
      knownClosedDraftKeys.add(draftPairKey(item.workspaceId, item.draftId));
      closeRemoteDraftTabNow(item.workspaceId, item.draftId);
    }
  };

  const handleOpenDraftsSnapshot = (openDrafts: readonly OpenDraftSnapshot[]) => {
    for (const item of openDrafts) {
      handleRemoteDraftOpen(item.workspaceId, item.draftId, item.title);
    }
  };

  const handleActiveAgentIdsSnapshot = (activeIds: readonly string[]) => {
    latestActiveAgentIds = new Set(activeIds);
    sweptWorkspaces.clear();
    for (const wsId of trackedByWsId.keys()) {
      scheduleGhostAgentSweepForWorkspace(wsId);
    }
  };

  // Seed already-observed workspaces and track any workspace that renders later.
  for (const workspaceId of listObservedWorkspaces().keys()) {
    trackWorkspace(workspaceId);
  }
  const unsubObserved = subscribeObservedWorkspaces((workspaceId) => {
    trackWorkspace(workspaceId);
  });

  // Reconcile draft IDs whenever React renders draft tabs with their real `target.draftId`.
  const unsubObservedDrafts = subscribeObservedDraftTabs((internalWsKey) => {
    const workspaceId = extractWorkspaceIdFromInternalKey(internalWsKey);
    if (workspaceId) reconcileObservedDraftIdsForWorkspace(workspaceId);
  });

  // Replay pending remote draft / unarchived agent opens once their workspace mounts its launcher.
  const unsubLauncherReady = subscribeWorkspaceLauncherReady((internalWsKey) => {
    if (disposed) return;
    const workspaceId = extractWorkspaceIdFromInternalKey(internalWsKey);
    if (!workspaceId) return;

    const wsMap = pendingRemoteDraftsByWs.get(workspaceId);
    if (wsMap && wsMap.size > 0) {
      for (const draft of [...wsMap.values()]) {
        openRemoteDraftNow(workspaceId, draft.draftId, draft.title, draft.focusOnOpen);
      }
    }

    const pendingUnarchived = pendingUnarchivedAgentsByWs.get(workspaceId);
    if (pendingUnarchived && pendingUnarchived.size > 0) {
      for (const agentId of [...pendingUnarchived]) {
        openAgentTabUnpinnedNow(workspaceId, agentId);
      }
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
            for (const t of tracked.pendingLocalOpenTimers.values()) clearTimeout(t);
            tracked.pendingLocalOpenTimers.clear();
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
              for (const t of tracked.pendingLocalOpenTimers.values()) clearTimeout(t);
              tracked.pendingLocalOpenTimers.clear();
              tracked.unsub();
              trackedByWsId.delete(removedId);
            }
            if (pendingRemoteDraftsByWs.delete(removedId)) {
              publishPendingSnapshot();
            }
            pendingUnarchivedAgentsByWs.delete(removedId);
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
    if (event.closedDraftsSnapshot && event.closedDraftsSnapshot.length > 0) {
      handleClosedDraftsSnapshot(event.closedDraftsSnapshot);
    }
    if (event.openDraftsSnapshot && event.openDraftsSnapshot.length > 0) {
      handleOpenDraftsSnapshot(event.openDraftsSnapshot);
    }
    if (event.activeAgentIdsSnapshot) {
      handleActiveAgentIdsSnapshot(event.activeAgentIdsSnapshot);
    }
    if (event.browserTabsSnapshot !== undefined || event.browserHostOnline !== undefined) {
      applySyncedBrowserState(event.browserTabsSnapshot, event.browserHostOnline, {
        fromServer: true,
      });
    }
    if (event.draftEvent) handleRemoteDraftEvent(event.draftEvent);
    if (event.agentEvent) handleRemoteAgentEvent(event.agentEvent);
  });

  return () => {
    disposed = true;
    activeDismissSender = null;
    activeUnarchivedOpener = null;
    subHandle();
    unsubObserved();
    unsubObservedDrafts();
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
    for (const timer of pendingAgentCloseTimers.values()) clearTimeout(timer);
    pendingAgentCloseTimers.clear();
    for (const timer of pendingGhostSweepTimers.values()) clearTimeout(timer);
    pendingGhostSweepTimers.clear();
    for (const timer of activeTimers) clearTimeout(timer);
    activeTimers.clear();
    for (const release of activeBypassReleases) release();
    activeBypassReleases.clear();
    for (const tracked of trackedByWsId.values()) {
      for (const timer of tracked.pendingLocalOpenTimers.values()) clearTimeout(timer);
      tracked.pendingLocalOpenTimers.clear();
      try {
        tracked.unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    trackedByWsId.clear();
    pendingUnarchivedAgentsByWs.clear();
    if (pendingRemoteDraftsByWs.size > 0) {
      pendingRemoteDraftsByWs.clear();
      publishPendingSnapshot();
    }
  };
}
