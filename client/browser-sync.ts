import { useSyncExternalStore } from "react";
import type { OwnedSubscription, PaseoWorkspaceListResult } from "@getpaseo/client";
import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import {
  browserHostCommandResultRpc,
  browserHostCommandSub,
  browserRemoteCommandRpc,
  renameBrowserRpc,
  syncBrowserTabsRpc,
  type BrowserCommandInput,
  type BrowserCommandResult,
  type BrowserTabSnapshot,
} from "../shared/rpc";
import {
  executeDesktopBrowserAutomation,
  isElectronDesktopRuntime,
  triggerWorkspaceNewTabShortcut,
} from "./web";
import {
  getObservedBrowserTabTarget,
  listObservedWorkspaces,
  queueWorkspaceNewTabLaunch,
  recordKnownBrowserTabTarget,
  registerBrowserLaunchFallback,
  registerBrowserRenameExecutor,
  registerBrowserTitleSource,
  subscribeObservedBrowserTabs,
  subscribeObservedWorkspaces,
  tryLaunchWorkspaceNewTab,
  tryOpenWorkspaceOnClient,
} from "./workspace-launcher";

export const REMOTE_BROWSER_PANEL_ID = "remote-browser";

export function isRemoteBrowserPanelId(panelId: string): boolean {
  return (
    panelId === REMOTE_BROWSER_PANEL_ID ||
    panelId === `sidebarly/${REMOTE_BROWSER_PANEL_ID}` ||
    panelId.endsWith(`/${REMOTE_BROWSER_PANEL_ID}`)
  );
}

export interface BrowserTabEntry extends BrowserTabSnapshot {
  readonly createdAt: string;
  readonly displayTitle: string;
  readonly sortTitle: string;
}

interface SyncedBrowserState {
  readonly tabs: readonly BrowserTabEntry[];
  readonly byId: ReadonlyMap<string, BrowserTabEntry>;
  readonly hostOnline: boolean;
}

const EMPTY_BROWSER_STATE: SyncedBrowserState = {
  tabs: [],
  byId: new Map(),
  hostOnline: false,
};

const browserFirstSeenAt = new Map<string, string>();
const customTitleByBrowserId = new Map<string, string>();
const recentlyClosedBySidebar = new Map<string, number>();
const recentlyClosedLocally = new Map<string, number>();
const recentlyLaunchingBrowserIds = new Map<string, number>();
const MAX_TRACKED_BROWSER_TIMESTAMPS = 512;
const stateListeners = new Set<() => void>();
const serverSnapshotListeners = new Set<
  (tabs: readonly BrowserTabEntry[], hostOnline: boolean) => void
>();
let activeBrowserSyncClient: PluginClientContext | null = null;
let currentState: SyncedBrowserState = EMPTY_BROWSER_STATE;
let lastStateSig = "";

function pruneTimestampMap(map: Map<string, number>, now = Date.now()): void {
  for (const [id, expiresAt] of map) {
    if (now >= expiresAt) map.delete(id);
  }
}

export function markBrowserTabClosedBySidebar(browserId: string): void {
  if (!browserId) return;
  const now = Date.now();
  pruneTimestampMap(recentlyClosedBySidebar, now);
  pruneTimestampMap(recentlyClosedLocally, now);
  recentlyClosedBySidebar.set(browserId, now + 4_000);
  recentlyClosedLocally.set(browserId, now + 6_000);
}

export function markBrowserTabLaunching(browserId: string): void {
  if (!browserId) return;
  const now = Date.now();
  pruneTimestampMap(recentlyLaunchingBrowserIds, now);
  recentlyClosedLocally.delete(browserId);
  recentlyClosedBySidebar.delete(browserId);
  recentlyLaunchingBrowserIds.set(browserId, now + 8_000);
}

function isBrowserTabRecentlyLaunching(browserId: string): boolean {
  const expiresAt = recentlyLaunchingBrowserIds.get(browserId);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    recentlyLaunchingBrowserIds.delete(browserId);
    return false;
  }
  return true;
}

function isBrowserTabRecentlyClosedBySidebar(browserId: string): boolean {
  const expiresAt = recentlyClosedBySidebar.get(browserId);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    recentlyClosedBySidebar.delete(browserId);
    return false;
  }
  return true;
}

function isBrowserTabRecentlyClosedLocally(browserId: string): boolean {
  const expiresAt = recentlyClosedLocally.get(browserId);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    recentlyClosedLocally.delete(browserId);
    return false;
  }
  return true;
}

function stampBrowserCreatedAt(browserId: string, baseMs: number, offsetIdx: number): string {
  const existing = browserFirstSeenAt.get(browserId);
  if (existing) return existing;
  const createdAt = new Date(baseMs + offsetIdx).toISOString();
  browserFirstSeenAt.set(browserId, createdAt);
  if (browserFirstSeenAt.size > MAX_TRACKED_BROWSER_TIMESTAMPS) {
    const oldest = browserFirstSeenAt.keys().next().value;
    if (oldest !== undefined) browserFirstSeenAt.delete(oldest);
  }
  return createdAt;
}

export function formatBrowserTabTitle(tab: {
  readonly customTitle?: string | null;
  readonly title?: string;
  readonly url?: string;
}): string {
  const custom = (tab.customTitle ?? "").trim();
  if (custom) return custom;
  const cleanTitle = (tab.title ?? "").trim();
  if (cleanTitle) return cleanTitle;
  const rawUrl = (tab.url ?? "").trim();
  if (!rawUrl || rawUrl === "about:blank") return "about:blank";
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function formatBrowserDefaultTitle(tab: {
  readonly title?: string;
  readonly url?: string;
}): string {
  return formatBrowserTabTitle({ title: tab.title, url: tab.url });
}

export function normalizeBrowserNavigationUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
    } catch {
      return null;
    }
    return null;
  }
  const scheme = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.test(
    trimmed,
  )
    ? "http://"
    : "https://";
  try {
    const parsed = new URL(`${scheme}${trimmed}`);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {
    return null;
  }
  return null;
}

function buildTabsSignature(tabs: readonly BrowserTabSnapshot[], hostOnline: boolean): string {
  const parts = tabs.map(
    (t) =>
      `${t.browserId}\u0001${t.workspaceId}\u0001${t.tabId ?? ""}\u0001${t.url}\u0001${t.title}\u0001${t.customTitle ?? ""}\u0001${t.isLoading ? 1 : 0}\u0001${t.canGoBack ? 1 : 0}\u0001${t.canGoForward ? 1 : 0}`,
  );
  return `${hostOnline ? 1 : 0}|${parts.join("\u0000")}`;
}

function emitState(): void {
  for (const listener of stateListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function applySyncedBrowserState(
  tabs?: readonly BrowserTabSnapshot[],
  hostOnline?: boolean,
  options?: { readonly fromServer?: boolean },
): void {
  const fromServer = options?.fromServer === true;
  const nextOnline = hostOnline ?? currentState.hostOnline;

  let resolvedTabs: readonly BrowserTabSnapshot[];
  if (tabs) {
    if (fromServer) {
      for (const tab of tabs) {
        const cleanCustom = tab.customTitle?.trim();
        if (cleanCustom) {
          customTitleByBrowserId.set(tab.browserId, cleanCustom);
        } else {
          customTitleByBrowserId.delete(tab.browserId);
        }
      }
      resolvedTabs = tabs;
    } else {
      resolvedTabs = tabs.map((tab) => {
        const cleanCustom = tab.customTitle?.trim() || customTitleByBrowserId.get(tab.browserId);
        return cleanCustom ? { ...tab, customTitle: cleanCustom } : { ...tab, customTitle: undefined };
      });
    }
  } else {
    resolvedTabs = currentState.tabs;
  }

  const sig = buildTabsSignature(resolvedTabs, nextOnline);
  if (sig !== lastStateSig) {
    lastStateSig = sig;
    const baseMs = Date.now();
    const entries: BrowserTabEntry[] = [];
    const byId = new Map<string, BrowserTabEntry>();
    for (let i = 0; i < resolvedTabs.length; i += 1) {
      const tab = resolvedTabs[i]!;
      const displayTitle = formatBrowserTabTitle(tab);
      const entry: BrowserTabEntry = {
        ...tab,
        createdAt: stampBrowserCreatedAt(tab.browserId, baseMs, i),
        displayTitle,
        sortTitle: displayTitle.toLowerCase(),
      };
      entries.push(entry);
      byId.set(entry.browserId, entry);
    }
    currentState = { tabs: entries, byId, hostOnline: nextOnline };
    emitState();
  }

  if (fromServer && tabs !== undefined) {
    for (const listener of serverSnapshotListeners) {
      try {
        listener(currentState.tabs, currentState.hostOnline);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }
}

export function setLocalBrowserCustomTitle(browserId: string, title: string | null): void {
  if (!browserId) return;
  const trimmed = title?.trim() ?? "";
  if (trimmed) {
    customTitleByBrowserId.set(browserId, trimmed);
  } else {
    customTitleByBrowserId.delete(browserId);
  }
  const existing = currentState.byId.get(browserId);
  if (!existing) {
    // Still emit so any tab-title subscriber referencing customTitleByBrowserId updates immediately.
    emitState();
    return;
  }
  const nextTabs = currentState.tabs.map((tab) =>
    tab.browserId === browserId
      ? { ...tab, customTitle: trimmed || undefined }
      : tab,
  );
  applySyncedBrowserState(nextTabs, currentState.hostOnline, { fromServer: false });
}

export function removeLocalBrowserTabOptimistic(browserId: string): void {
  if (!browserId || !currentState.byId.has(browserId)) return;
  const nextTabs = currentState.tabs.filter((tab) => tab.browserId !== browserId);
  applySyncedBrowserState(nextTabs, currentState.hostOnline, { fromServer: false });
}

export async function renameBrowserTabRemote(
  browserId: string,
  title: string | null,
): Promise<void> {
  const client = activeBrowserSyncClient;
  if (!client) {
    throw new Error("Sidebarly browser sync is not ready.");
  }
  const prevTitle = customTitleByBrowserId.get(browserId) ?? null;
  const nextTitle = title?.trim() ? title.trim() : null;
  setLocalBrowserCustomTitle(browserId, nextTitle);
  try {
    await client.rpc(renameBrowserRpc, { browserId, title: nextTitle });
  } catch (err) {
    setLocalBrowserCustomTitle(browserId, prevTitle);
    throw err;
  }
}

function subscribeBrowserState(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

function getBrowserStateSnapshot(): SyncedBrowserState {
  return currentState;
}

export function getSyncedBrowserTab(browserId: string): BrowserTabEntry | null {
  return currentState.byId.get(browserId) ?? null;
}

export function getSyncedBrowserCustomTitle(browserId: string): string | null {
  const fromTab = currentState.byId.get(browserId)?.customTitle?.trim();
  if (fromTab) return fromTab;
  return customTitleByBrowserId.get(browserId) ?? null;
}

export function useSyncedBrowserState(): SyncedBrowserState {
  return useSyncExternalStore(
    subscribeBrowserState,
    getBrowserStateSnapshot,
    getBrowserStateSnapshot,
  );
}

export function useSyncedBrowserTab(browserId: string): BrowserTabEntry | null {
  const state = useSyncedBrowserState();
  return state.byId.get(browserId) ?? null;
}

export function useSyncedBrowserCustomTitle(browserId: string): string | null {
  return useSyncExternalStore(
    subscribeBrowserState,
    () => getSyncedBrowserCustomTitle(browserId),
    () => getSyncedBrowserCustomTitle(browserId),
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

interface LiveListedBrowserTab {
  readonly browserId: string;
  readonly workspaceId: string;
  readonly url: string;
  readonly title: string;
  readonly isActive: boolean;
  readonly isLoading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

function parseListTabsResponse(raw: Record<string, unknown> | null): LiveListedBrowserTab[] | null {
  if (!raw || raw.ok !== true) return null;
  const result = asRecord(raw.result);
  if (!result || result.command !== "list_tabs" || !Array.isArray(result.tabs)) return null;
  const out: LiveListedBrowserTab[] = [];
  for (const item of result.tabs) {
    const rec = asRecord(item);
    if (!rec || typeof rec.browserId !== "string" || !rec.browserId) continue;
    // Electron's list_tabs items omit workspaceId; caller enriches workspaceId from layout/observed maps.
    const workspaceId = typeof rec.workspaceId === "string" ? rec.workspaceId : "";
    out.push({
      browserId: rec.browserId,
      workspaceId,
      url: typeof rec.url === "string" && rec.url ? rec.url : "about:blank",
      title: typeof rec.title === "string" ? rec.title : "",
      isActive: rec.isActive === true,
      isLoading: rec.isLoading === true,
      canGoBack: rec.canGoBack === true,
      canGoForward: rec.canGoForward === true,
    });
  }
  return out;
}

function extractAutomationError(raw: Record<string, unknown> | null, fallback: string): string {
  const err = asRecord(raw?.error);
  if (typeof err?.message === "string" && err.message.trim()) return err.message.trim();
  return fallback;
}

function buildTapEvaluateScript(nx: number, ny: number): string {
  const clampedX = Math.max(0, Math.min(1, Number.isFinite(nx) ? nx : 0.5));
  const clampedY = Math.max(0, Math.min(1, Number.isFinite(ny) ? ny : 0.5));
  return `() => {
    const vx = Math.round(${clampedX} * window.innerWidth);
    const vy = Math.round(${clampedY} * window.innerHeight);
    const el = document.elementFromPoint(vx, vy);
    if (!el) return { hit: false, editable: false };
    const target = el.closest('a,button,input,textarea,select,label,[role="button"],[role="link"],[tabindex]') || el;
    const opts = { bubbles: true, cancelable: true, view: window, clientX: vx, clientY: vy, button: 0, buttons: 1 };
    try { target.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch {}
    try { target.dispatchEvent(new MouseEvent('mousedown', opts)); } catch {}
    if (typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch { try { target.focus(); } catch {} }
    }
    try { target.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 })); } catch {}
    try { target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 })); } catch {}
    if (typeof target.click === 'function') {
      target.click();
    } else {
      try { target.dispatchEvent(new MouseEvent('click', { ...opts, buttons: 0 })); } catch {}
    }
    const tag = (target.tagName || '').toLowerCase();
    const editable = tag === 'input' || tag === 'textarea' || Boolean(target.isContentEditable);
    return { hit: true, editable, tag };
  }`;
}

/**
 * On non-Electron clients (iOS/Android/Web), keeps `sidebarly/remote-browser` workspace tabs
 * synchronized bi-directionally with Mac Desktop browser tabs:
 * - Closing a remote-browser tab from mobile topbar (`[N]` -> `...` -> `Close`) closes it on Mac.
 * - Opening/closing a browser tab on Mac mirrors into mobile's workspace tabs (in background).
 */
function startMobileBrowserLayoutSync(client: PluginClientContext): () => void {
  const workspaceLayout =
    typeof client.workspaceLayout === "function"
      ? (workspaceId: string) => client.workspaceLayout(workspaceId)
      : null;
  if (!workspaceLayout) return () => {};

  let disposed = false;
  let applyingRemote = false;

  interface TrackedMobileWs {
    readonly workspaceId: string;
    readonly openByTabId: Map<string, string>; // tabId -> browserId
    readonly unsub: () => void;
  }

  const trackedByWsId = new Map<string, TrackedMobileWs>();

  const readRemoteBrowserTabs = (
    handle: PluginWorkspaceLayout,
  ): { tabId: string; browserId: string }[] => {
    try {
      const out: { tabId: string; browserId: string }[] = [];
      for (const tab of handle.get().tabs) {
        if (!isRemoteBrowserPanelId(tab.panelId)) continue;
        const browserId =
          tab.params.browserId !== undefined ? String(tab.params.browserId).trim() : "";
        if (!browserId) continue;
        out.push({ tabId: tab.id, browserId });
      }
      return out;
    } catch {
      return [];
    }
  };

  const reconcileWithServerSnapshot = (
    tabs: readonly BrowserTabEntry[],
    hostOnline: boolean,
  ) => {
    if (disposed || !hostOnline) return;
    const liveIds = new Set(tabs.map((t) => t.browserId));

    // 1. Close local remote-browser tabs whose Desktop browser tab was closed remotely.
    for (const entry of trackedByWsId.values()) {
      let handle: PluginWorkspaceLayout;
      try {
        handle = workspaceLayout(entry.workspaceId);
      } catch {
        continue;
      }
      const openTabs = readRemoteBrowserTabs(handle);
      for (const item of openTabs) {
        if (liveIds.has(item.browserId) || isBrowserTabRecentlyLaunching(item.browserId)) continue;
        applyingRemote = true;
        try {
          handle.close(item.tabId);
          entry.openByTabId.delete(item.tabId);
        } catch {
          // Ignore already-closed tab.
        } finally {
          applyingRemote = false;
        }
      }
    }

    // 2. Mirror Desktop browser tabs into mobile's workspace tabs in background (never stealing focus).
    for (const tab of tabs) {
      if (isBrowserTabRecentlyClosedLocally(tab.browserId)) continue;
      const entry = trackWorkspace(tab.workspaceId);
      if (!entry) continue;
      let handle: PluginWorkspaceLayout;
      try {
        handle = workspaceLayout(tab.workspaceId);
      } catch {
        continue;
      }
      const openTabs = readRemoteBrowserTabs(handle);
      if (openTabs.some((t) => t.browserId === tab.browserId)) continue;
      applyingRemote = true;
      try {
        const loc = handle.open(
          { panelId: REMOTE_BROWSER_PANEL_ID, params: { browserId: tab.browserId } },
          { intent: "background" },
        );
        if (loc?.tabId) {
          entry.openByTabId.set(loc.tabId, tab.browserId);
        }
      } catch {
        // Ignore if workspace layout is not ready yet.
      } finally {
        applyingRemote = false;
      }
    }
  };

  const handleLocalLayoutChange = (entry: TrackedMobileWs, handle: PluginWorkspaceLayout) => {
    if (disposed) return;
    const currentTabs = readRemoteBrowserTabs(handle);
    const currentByTabId = new Map<string, string>();
    for (const t of currentTabs) currentByTabId.set(t.tabId, t.browserId);

    const closedBrowserIds: string[] = [];
    for (const [prevTabId, prevBrowserId] of [...entry.openByTabId.entries()]) {
      if (!currentByTabId.has(prevTabId)) {
        entry.openByTabId.delete(prevTabId);
        // Only treat as closed if no other tab in this workspace holds the same browserId.
        const stillOpen = currentTabs.some((t) => t.browserId === prevBrowserId);
        if (!stillOpen) closedBrowserIds.push(prevBrowserId);
      }
    }
    for (const [tabId, browserId] of currentByTabId) {
      entry.openByTabId.set(tabId, browserId);
    }

    if (applyingRemote || closedBrowserIds.length === 0) return;

    for (const browserId of closedBrowserIds) {
      if (isBrowserTabRecentlyClosedBySidebar(browserId)) continue;
      if (!currentState.hostOnline || !currentState.byId.has(browserId)) continue;
      const now = Date.now();
      pruneTimestampMap(recentlyClosedLocally, now);
      recentlyClosedLocally.set(browserId, now + 6_000);
      removeLocalBrowserTabOptimistic(browserId);
      void client
        .rpc(browserRemoteCommandRpc, {
          command: "close_tab",
          workspaceId: entry.workspaceId,
          browserId,
        })
        .catch(() => {});
    }
  };

  const trackWorkspace = (workspaceId: string): TrackedMobileWs | null => {
    if (disposed || !workspaceId) return null;
    const existing = trackedByWsId.get(workspaceId);
    if (existing) return existing;
    let handle: PluginWorkspaceLayout;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      return null;
    }
    const openByTabId = new Map<string, string>();
    for (const t of readRemoteBrowserTabs(handle)) {
      openByTabId.set(t.tabId, t.browserId);
    }
    let entry!: TrackedMobileWs;
    const unsub = handle.subscribe(() => {
      handleLocalLayoutChange(entry, handle);
    });
    entry = { workspaceId, openByTabId, unsub };
    trackedByWsId.set(workspaceId, entry);
    return entry;
  };

  for (const wsId of listObservedWorkspaces().keys()) {
    trackWorkspace(wsId);
  }
  const unsubObserved = subscribeObservedWorkspaces((wsId) => {
    trackWorkspace(wsId);
    if (currentState.hostOnline && currentState.tabs.length > 0) {
      reconcileWithServerSnapshot(currentState.tabs, true);
    }
  });

  serverSnapshotListeners.add(reconcileWithServerSnapshot);
  if (currentState.hostOnline && currentState.tabs.length > 0) {
    reconcileWithServerSnapshot(currentState.tabs, true);
  }

  let wsListSub: OwnedSubscription<PaseoWorkspaceListResult> | null = null;
  let wsListObserverUnsub: (() => void) | null = null;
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
      wsListSub = listed.subscription;
      for (const ws of listed.entries) {
        if (!ws.background) trackWorkspace(ws.id);
      }
      if (currentState.hostOnline && currentState.tabs.length > 0) {
        reconcileWithServerSnapshot(currentState.tabs, true);
      }
      wsListObserverUnsub = listed.subscription.subscribe({
        snapshot: (snap) => {
          for (const ws of snap.entries) {
            if (!ws.background) trackWorkspace(ws.id);
          }
          if (currentState.hostOnline && currentState.tabs.length > 0) {
            reconcileWithServerSnapshot(currentState.tabs, true);
          }
        },
        update: (msg) => {
          if (msg.type === "workspace_update" && msg.payload.kind === "upsert") {
            if (!msg.payload.workspace.background) {
              trackWorkspace(msg.payload.workspace.id);
            }
          }
        },
      });
    })
    .catch(() => {});

  return () => {
    disposed = true;
    serverSnapshotListeners.delete(reconcileWithServerSnapshot);
    unsubObserved();
    if (wsListObserverUnsub) {
      try {
        wsListObserverUnsub();
      } catch {
        // Ignore cleanup errors.
      }
      wsListObserverUnsub = null;
    }
    if (wsListSub) {
      void wsListSub.release().catch(() => {});
      wsListSub = null;
    }
    for (const entry of trackedByWsId.values()) {
      try {
        entry.unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    trackedByWsId.clear();
  };
}

/**
 * On Paseo Desktop (Electron), observes all live `paseo/browser` tabs across workspaces, syncs
 * their state to the daemon for mobile/web clients, and executes relayed remote browser commands.
 * On non-Electron clients (iOS/Android/Web), syncs `remote-browser` panel tabs bi-directionally.
 */
export function startBrowserSync(client: PluginClientContext): () => void {
  activeBrowserSyncClient = client;

  const stopTitleSource = registerBrowserTitleSource({
    subscribe: subscribeBrowserState,
    getTitleInfo: (browserId) => {
      const tab = currentState.byId.get(browserId);
      const custom = tab?.customTitle?.trim() || customTitleByBrowserId.get(browserId) || null;
      if (!tab && !custom) return null;
      const defaultTitle = tab ? formatBrowserDefaultTitle(tab) : "about:blank";
      return {
        customTitle: custom,
        displayTitle: custom || tab?.displayTitle || defaultTitle,
        defaultTitle,
        workspaceId: tab?.workspaceId,
      };
    },
    isHostOnline: () => currentState.hostOnline,
  });
  const stopRenameExecutor = registerBrowserRenameExecutor(renameBrowserTabRemote);
  const stopLaunchFallback = registerBrowserLaunchFallback((workspaceId) => {
    if (!workspaceId || !currentState.hostOnline) return;
    void client
      .rpc(browserRemoteCommandRpc, { command: "new_tab", workspaceId })
      .then((res) => {
        if (!res.ok || !res.browserId) return;
        markBrowserTabLaunching(res.browserId);
        try {
          client.workspaceLayout?.(workspaceId).open(
            { panelId: REMOTE_BROWSER_PANEL_ID, params: { browserId: res.browserId } },
            { intent: "reveal" },
          );
        } catch {
          // Ignore layout errors.
        }
      })
      .catch(() => {});
  });

  if (!isElectronDesktopRuntime()) {
    const stopMobileSync = startMobileBrowserLayoutSync(client);
    return () => {
      stopMobileSync();
      stopLaunchFallback();
      stopRenameExecutor();
      stopTitleSource();
      if (activeBrowserSyncClient === client) {
        activeBrowserSyncClient = null;
      }
    };
  }

  const workspaceLayout =
    typeof client.workspaceLayout === "function"
      ? (workspaceId: string) => client.workspaceLayout(workspaceId)
      : null;

  let disposed = false;
  let ownHostId: string | null = null;
  let lastPushedSig = "";
  let syncInFlight = false;
  let syncQueued = false;
  const clientId = `sb_desk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const trackedWsUnsubs = new Map<string, () => void>();
  const latestByBrowserId = new Map<string, BrowserTabSnapshot>();

  const collectLayoutBrowserTabs = (): Map<string, { workspaceId: string; tabId: string; title: string }> => {
    const out = new Map<string, { workspaceId: string; tabId: string; title: string }>();
    if (!workspaceLayout) return out;
    const wsIds = new Set<string>([
      ...trackedWsUnsubs.keys(),
      ...listObservedWorkspaces().keys(),
    ]);
    for (const wsId of wsIds) {
      try {
        const state = workspaceLayout(wsId).get();
        for (const tab of state.tabs) {
          if (tab.panelId !== "paseo/browser" || tab.params.browserId === undefined) continue;
          const browserId = String(tab.params.browserId);
          if (!browserId) continue;
          out.set(browserId, {
            workspaceId: wsId,
            tabId: tab.id,
            title: tab.title.trim(),
          });
        }
      } catch {
        // Ignore unavailable workspace layout.
      }
    }
    return out;
  };

  const refreshAndSyncTabs = async (forcePush = false): Promise<BrowserTabSnapshot[]> => {
    if (disposed) return [];
    if (syncInFlight) {
      syncQueued = true;
      return [...latestByBrowserId.values()];
    }
    syncInFlight = true;
    try {
      const layoutTabs = collectLayoutBrowserTabs();
      const liveTabs: LiveListedBrowserTab[] = [];
      let hadLiveResponse = false;
      if (ownHostId) {
        const wsIdsToQuery = new Set<string>();
        for (const meta of layoutTabs.values()) {
          if (meta.workspaceId) wsIdsToQuery.add(meta.workspaceId);
        }
        for (const prev of latestByBrowserId.values()) {
          if (prev.workspaceId) wsIdsToQuery.add(prev.workspaceId);
        }
        if (wsIdsToQuery.size === 0) {
          for (const wsId of trackedWsUnsubs.keys()) wsIdsToQuery.add(wsId);
        }
        await Promise.all(
          [...wsIdsToQuery].map(async (wsId) => {
            try {
              const res = await executeDesktopBrowserAutomation(
                ownHostId!,
                { command: "list_tabs", args: {} },
                wsId,
              );
              const parsed = parseListTabsResponse(res);
              if (parsed) {
                hadLiveResponse = true;
                for (const item of parsed) {
                  liveTabs.push(item.workspaceId ? item : { ...item, workspaceId: wsId });
                }
              }
            } catch {
              // Ignore per-workspace errors.
            }
          }),
        );
      }

      const merged = new Map<string, BrowserTabSnapshot>();
      if (hadLiveResponse) {
        for (const tab of liveTabs) {
          const layoutMeta = layoutTabs.get(tab.browserId);
          const observedMeta = getObservedBrowserTabTarget(tab.browserId);
          const prev = latestByBrowserId.get(tab.browserId);
          const resolvedWsId =
            tab.workspaceId ||
            layoutMeta?.workspaceId ||
            observedMeta?.workspaceId ||
            prev?.workspaceId ||
            "";
          if (!resolvedWsId) continue;
          // If this workspace's layout is actively tracked and the tab is already gone from layout,
          // omit it immediately so closed tabs never linger during webview teardown.
          if (trackedWsUnsubs.has(resolvedWsId) && !layoutMeta) continue;
          const resolvedTabId = layoutMeta?.tabId ?? observedMeta?.tabId ?? prev?.tabId;
          const customTitle = customTitleByBrowserId.get(tab.browserId);
          merged.set(tab.browserId, {
            browserId: tab.browserId,
            workspaceId: resolvedWsId,
            ...(resolvedTabId ? { tabId: resolvedTabId } : {}),
            url: tab.url || prev?.url || "about:blank",
            title: tab.title.trim() || layoutMeta?.title || "",
            ...(customTitle ? { customTitle } : {}),
            isActive: tab.isActive,
            isLoading: tab.isLoading,
            canGoBack: tab.canGoBack,
            canGoForward: tab.canGoForward,
          });
        }
      }
      for (const [browserId, layoutMeta] of layoutTabs) {
        if (merged.has(browserId)) continue;
        const prev = latestByBrowserId.get(browserId);
        const customTitle = customTitleByBrowserId.get(browserId);
        merged.set(browserId, {
          browserId,
          workspaceId: layoutMeta.workspaceId,
          tabId: layoutMeta.tabId,
          url: prev?.url ?? "about:blank",
          title: layoutMeta.title || prev?.title || "",
          ...(customTitle ? { customTitle } : {}),
          isActive: prev?.isActive ?? false,
          isLoading: prev?.isLoading ?? false,
          canGoBack: prev?.canGoBack ?? false,
          canGoForward: prev?.canGoForward ?? false,
        });
      }

      const nextList = [...merged.values()];
      latestByBrowserId.clear();
      for (const tab of nextList) {
        latestByBrowserId.set(tab.browserId, tab);
        if (tab.tabId) {
          recordKnownBrowserTabTarget({
            tabId: tab.tabId,
            serverId: ownHostId ?? "",
            workspaceId: tab.workspaceId,
            browserId: tab.browserId,
          });
        }
      }

      applySyncedBrowserState(nextList, true, { fromServer: false });

      const sig = buildTabsSignature(nextList, true);
      if (forcePush || sig !== lastPushedSig) {
        lastPushedSig = sig;
        void client.rpc(syncBrowserTabsRpc, { clientId, tabs: nextList }).catch(() => {});
      }
      return nextList;
    } finally {
      syncInFlight = false;
      if (syncQueued && !disposed) {
        syncQueued = false;
        void refreshAndSyncTabs(false);
      }
    }
  };

  let syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSync = (delayMs = 120) => {
    if (disposed || syncDebounceTimer !== null) return;
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      void refreshAndSyncTabs(false);
    }, delayMs);
  };

  const trackWorkspace = (workspaceId: string) => {
    if (disposed || !workspaceId || !workspaceLayout || trackedWsUnsubs.has(workspaceId)) return;
    try {
      const handle: PluginWorkspaceLayout = workspaceLayout(workspaceId);
      const unsub = handle.subscribe(() => scheduleSync(100));
      trackedWsUnsubs.set(workspaceId, unsub);
      scheduleSync(60);
    } catch {
      // Ignore unavailable workspace layout.
    }
  };

  const resolveWorkspaceForBrowser = (browserId: string, hintWsId?: string): string | undefined => {
    if (hintWsId) return hintWsId;
    const fromLatest = latestByBrowserId.get(browserId)?.workspaceId;
    if (fromLatest) return fromLatest;
    return getObservedBrowserTabTarget(browserId)?.workspaceId;
  };

  const findMainPaneId = (workspaceId: string): string | undefined => {
    if (!workspaceLayout) return undefined;
    try {
      return workspaceLayout(workspaceId).get().panes.find((p) => p.kind === "main")?.id;
    } catch {
      return undefined;
    }
  };

  const executeRemoteCommand = async (payload: BrowserCommandInput): Promise<BrowserCommandResult> => {
    if (!ownHostId) {
      try {
        const dir = await client.paseo.hosts.list();
        ownHostId = dir.self.serverId;
      } catch {
        return { ok: false, error: "Desktop host ID is not ready yet." };
      }
    }

    if (payload.command === "list_tabs") {
      const tabs = await refreshAndSyncTabs(true);
      return { ok: true, tabs };
    }

    if (payload.command === "new_tab") {
      const { workspaceId } = payload;
      const internalWsKey = `${ownHostId}:${workspaceId}`;
      const beforeAllIds = new Set<string>(latestByBrowserId.keys());
      const beforeWsIds = new Set<string>();
      for (const tab of latestByBrowserId.values()) {
        if (tab.workspaceId === workspaceId) beforeWsIds.add(tab.browserId);
      }
      if (workspaceLayout) {
        try {
          for (const tab of workspaceLayout(workspaceId).get().tabs) {
            if (tab.panelId === "paseo/browser" && tab.params.browserId !== undefined) {
              const id = String(tab.params.browserId);
              beforeWsIds.add(id);
              beforeAllIds.add(id);
            }
          }
        } catch {
          // Ignore unavailable layout.
        }
      }

      const findNewlyCreatedId = (): string | null => {
        if (workspaceLayout) {
          try {
            const tabs = workspaceLayout(workspaceId).get().tabs;
            for (const tab of tabs) {
              if (tab.panelId !== "paseo/browser" || tab.params.browserId === undefined) continue;
              const id = String(tab.params.browserId);
              if (id && !beforeWsIds.has(id)) return id;
            }
          } catch {
            // Keep checking.
          }
        }
        return null;
      };

      const paneId = findMainPaneId(workspaceId);
      let launched = tryLaunchWorkspaceNewTab(internalWsKey, "browser", {
        allowActiveFallback: false,
        ...(paneId ? { paneId } : {}),
      });
      if (!launched) {
        queueWorkspaceNewTabLaunch(internalWsKey, "browser", undefined, 6000, paneId);
        const opened = tryOpenWorkspaceOnClient(workspaceId);
        if (opened) {
          await delay(180);
        }
        if (!findNewlyCreatedId()) {
          // Cold hot-reload fallback: target workspace was already active so navigation didn't
          // re-mount WorkspacePanelSurface. Try captured lastLauncher, then Cmd/Ctrl+Shift+B.
          if (
            tryLaunchWorkspaceNewTab(internalWsKey, "browser", {
              allowActiveFallback: true,
              ...(paneId ? { paneId } : {}),
            })
          ) {
            launched = true;
          } else if (triggerWorkspaceNewTabShortcut("browser")) {
            launched = true;
          } else if (opened) {
            launched = true;
          }
        } else {
          launched = true;
        }
      }
      if (!launched) {
        return {
          ok: false,
          error: "Could not open a browser tab in that workspace on Desktop.",
        };
      }

      let createdBrowserId: string | null = findNewlyCreatedId();
      const deadline = Date.now() + 6500;
      while (!createdBrowserId && Date.now() < deadline && !disposed) {
        createdBrowserId = findNewlyCreatedId();
        if (createdBrowserId) break;
        const listed = parseListTabsResponse(
          await executeDesktopBrowserAutomation(
            ownHostId,
            { command: "list_tabs", args: {} },
            workspaceId,
          ).catch(() => null),
        );
        const found = listed?.find(
          (t) =>
            (!t.workspaceId || t.workspaceId === workspaceId) &&
            !beforeAllIds.has(t.browserId),
        );
        if (found) {
          createdBrowserId = found.browserId;
          break;
        }
        await delay(120);
      }

      if (!createdBrowserId) {
        return { ok: false, error: "Timed out waiting for Desktop to create the browser tab." };
      }

      // Wait briefly for the Electron <webview> to attach & register before returning or navigating.
      const attachDeadline = Date.now() + 2500;
      while (Date.now() < attachDeadline && !disposed) {
        const listed = parseListTabsResponse(
          await executeDesktopBrowserAutomation(
            ownHostId,
            { command: "list_tabs", args: {} },
            workspaceId,
          ).catch(() => null),
        );
        if (listed?.some((t) => t.browserId === createdBrowserId)) break;
        await delay(120);
      }

      const normalizedUrl = payload.url ? normalizeBrowserNavigationUrl(payload.url) : null;
      if (normalizedUrl) {
        await executeDesktopBrowserAutomation(
          ownHostId,
          { command: "navigate", args: { browserId: createdBrowserId, url: normalizedUrl } },
          workspaceId,
        ).catch(() => null);
      }

      const freshTabs = await refreshAndSyncTabs(true);
      const created = freshTabs.find((t) => t.browserId === createdBrowserId);
      return {
        ok: true,
        browserId: createdBrowserId,
        workspaceId,
        url: created?.url ?? normalizedUrl ?? "about:blank",
        title: created?.title ?? "",
        customTitle: created?.customTitle ?? null,
        isLoading: created?.isLoading ?? false,
        canGoBack: created?.canGoBack ?? false,
        canGoForward: created?.canGoForward ?? false,
      };
    }

    if (payload.command === "close_tab") {
      const { browserId } = payload;
      const target = getObservedBrowserTabTarget(browserId);
      let wsId =
        payload.workspaceId ??
        target?.workspaceId ??
        latestByBrowserId.get(browserId)?.workspaceId;
      let tabId = target?.tabId ?? latestByBrowserId.get(browserId)?.tabId;

      if (workspaceLayout) {
        const searchWsIds = wsId
          ? [wsId, ...trackedWsUnsubs.keys(), ...listObservedWorkspaces().keys()]
          : [...trackedWsUnsubs.keys(), ...listObservedWorkspaces().keys()];
        const visited = new Set<string>();
        for (const candidateWs of searchWsIds) {
          if (!candidateWs || visited.has(candidateWs)) continue;
          visited.add(candidateWs);
          try {
            const hit = workspaceLayout(candidateWs)
              .get()
              .tabs.find(
                (t) =>
                  t.panelId === "paseo/browser" && String(t.params.browserId ?? "") === browserId,
              );
            if (hit) {
              wsId = candidateWs;
              tabId = hit.id;
              break;
            }
          } catch {
            // Ignore unavailable layout.
          }
        }
      }

      if (workspaceLayout && wsId && tabId) {
        try {
          workspaceLayout(wsId).close(tabId);
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : "Could not close browser tab.",
          };
        }
        customTitleByBrowserId.delete(browserId);
        await delay(80);
        await refreshAndSyncTabs(true);
        return { ok: true, browserId, workspaceId: wsId };
      }

      return { ok: false, error: "Browser tab not found on Desktop." };
    }

    const browserId = payload.browserId;
    const workspaceId = resolveWorkspaceForBrowser(browserId, payload.workspaceId);

    if (payload.command === "navigate") {
      const normalized = normalizeBrowserNavigationUrl(payload.url);
      if (!normalized) {
        return { ok: false, error: "Enter a valid http:// or https:// URL." };
      }
      const raw = await executeDesktopBrowserAutomation(
        ownHostId,
        { command: "navigate", args: { browserId, url: normalized } },
        workspaceId,
      );
      if (!raw || raw.ok !== true) {
        return { ok: false, error: extractAutomationError(raw, "Navigation failed.") };
      }
      const fresh = await refreshAndSyncTabs(false);
      const meta = fresh.find((t) => t.browserId === browserId);
      return {
        ok: true,
        browserId,
        workspaceId: meta?.workspaceId ?? workspaceId,
        url: meta?.url ?? normalized,
        title: meta?.title ?? "",
        customTitle: meta?.customTitle ?? customTitleByBrowserId.get(browserId) ?? null,
        isLoading: meta?.isLoading ?? false,
        canGoBack: meta?.canGoBack ?? false,
        canGoForward: meta?.canGoForward ?? false,
      };
    }

    if (payload.command === "back" || payload.command === "forward" || payload.command === "reload") {
      const raw = await executeDesktopBrowserAutomation(
        ownHostId,
        { command: payload.command, args: { browserId } },
        workspaceId,
      );
      if (!raw || raw.ok !== true) {
        return { ok: false, error: extractAutomationError(raw, `Could not ${payload.command}.`) };
      }
      await delay(120);
      const fresh = await refreshAndSyncTabs(false);
      const meta = fresh.find((t) => t.browserId === browserId);
      return {
        ok: true,
        browserId,
        workspaceId: meta?.workspaceId ?? workspaceId,
        url: meta?.url,
        title: meta?.title,
        customTitle: meta?.customTitle ?? customTitleByBrowserId.get(browserId) ?? null,
        isLoading: meta?.isLoading,
        canGoBack: meta?.canGoBack,
        canGoForward: meta?.canGoForward,
      };
    }

    if (payload.command === "screenshot") {
      const [ssRaw, tabsRaw] = await Promise.all([
        executeDesktopBrowserAutomation(
          ownHostId,
          { command: "screenshot", args: { browserId, fullPage: false } },
          workspaceId,
        ),
        workspaceId
          ? executeDesktopBrowserAutomation(
              ownHostId,
              { command: "list_tabs", args: {} },
              workspaceId,
            ).catch(() => null)
          : Promise.resolve(null),
      ]);
      const parsedTabs = parseListTabsResponse(tabsRaw);
      const liveMeta = parsedTabs?.find((t) => t.browserId === browserId);
      const cachedMeta = latestByBrowserId.get(browserId);
      const metaUrl = liveMeta?.url || cachedMeta?.url;
      const metaTitle = liveMeta?.title || cachedMeta?.title;
      const metaWsId = liveMeta?.workspaceId || cachedMeta?.workspaceId || workspaceId;
      const metaCustomTitle = customTitleByBrowserId.get(browserId) ?? null;
      if (parsedTabs) {
        scheduleSync(30);
      }
      if (!ssRaw || ssRaw.ok !== true) {
        const err = asRecord(ssRaw?.error);
        const code = typeof err?.code === "string" ? err.code : "";
        return {
          ok: false,
          error:
            code === "screenshot_no_frame"
              ? "screenshot_no_frame"
              : extractAutomationError(ssRaw, "Screenshot unavailable."),
          browserId,
          workspaceId: metaWsId,
          url: metaUrl,
          title: metaTitle,
          customTitle: metaCustomTitle,
          isLoading: liveMeta?.isLoading ?? cachedMeta?.isLoading,
          canGoBack: liveMeta?.canGoBack ?? cachedMeta?.canGoBack,
          canGoForward: liveMeta?.canGoForward ?? cachedMeta?.canGoForward,
        };
      }
      const resObj = asRecord(ssRaw.result);
      return {
        ok: true,
        browserId,
        workspaceId: metaWsId,
        url: metaUrl,
        title: metaTitle,
        customTitle: metaCustomTitle,
        isLoading: liveMeta?.isLoading ?? cachedMeta?.isLoading,
        canGoBack: liveMeta?.canGoBack ?? cachedMeta?.canGoBack,
        canGoForward: liveMeta?.canGoForward ?? cachedMeta?.canGoForward,
        mimeType: typeof resObj?.mimeType === "string" ? resObj.mimeType : "image/png",
        dataBase64: typeof resObj?.dataBase64 === "string" ? resObj.dataBase64 : undefined,
        width: typeof resObj?.width === "number" ? resObj.width : undefined,
        height: typeof resObj?.height === "number" ? resObj.height : undefined,
      };
    }

    if (payload.command === "tap") {
      const raw = await executeDesktopBrowserAutomation(
        ownHostId,
        {
          command: "evaluate",
          args: { browserId, function: buildTapEvaluateScript(payload.nx, payload.ny) },
        },
        workspaceId,
      );
      if (!raw || raw.ok !== true) {
        return { ok: false, error: extractAutomationError(raw, "Tap failed.") };
      }
      const resObj = asRecord(raw.result);
      let editable = false;
      if (typeof resObj?.resultJson === "string") {
        try {
          const parsed = JSON.parse(resObj.resultJson) as { editable?: unknown };
          editable = parsed?.editable === true;
        } catch {
          editable = false;
        }
      }
      return { ok: true, browserId, editable };
    }

    if (payload.command === "scroll") {
      const raw = await executeDesktopBrowserAutomation(
        ownHostId,
        {
          command: "scroll",
          args: { browserId, deltaX: payload.deltaX, deltaY: payload.deltaY },
        },
        workspaceId,
      );
      if (!raw || raw.ok !== true) {
        return { ok: false, error: extractAutomationError(raw, "Scroll failed.") };
      }
      return { ok: true, browserId };
    }

    if (payload.command === "type") {
      const raw = await executeDesktopBrowserAutomation(
        ownHostId,
        { command: "type", args: { browserId, text: payload.text } },
        workspaceId,
      );
      if (!raw || raw.ok !== true) {
        return { ok: false, error: extractAutomationError(raw, "Type failed.") };
      }
      return { ok: true, browserId };
    }

    if (payload.command === "keypress") {
      const raw = await executeDesktopBrowserAutomation(
        ownHostId,
        { command: "keypress", args: { browserId, key: payload.key } },
        workspaceId,
      );
      if (!raw || raw.ok !== true) {
        return { ok: false, error: extractAutomationError(raw, "Keypress failed.") };
      }
      return { ok: true, browserId };
    }

    return { ok: false, error: "Unsupported browser command." };
  };

  for (const wsId of listObservedWorkspaces().keys()) {
    trackWorkspace(wsId);
  }
  const unsubObservedWs = subscribeObservedWorkspaces((wsId) => {
    trackWorkspace(wsId);
  });
  const unsubObservedBrowser = subscribeObservedBrowserTabs(() => {
    scheduleSync(80);
  });

  let wsListSub: OwnedSubscription<PaseoWorkspaceListResult> | null = null;
  let wsListObserverUnsub: (() => void) | null = null;

  void client.paseo.hosts
    .list()
    .then((dir) => {
      if (disposed) return;
      ownHostId = dir.self.serverId;
      void refreshAndSyncTabs(true);
    })
    .catch(() => {});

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
      wsListSub = listed.subscription;
      for (const ws of listed.entries) trackWorkspace(ws.id);
      wsListObserverUnsub = listed.subscription.subscribe({
        snapshot: (snap) => {
          for (const ws of snap.entries) trackWorkspace(ws.id);
        },
        update: (msg) => {
          if (msg.type === "workspace_update" && msg.payload.kind === "upsert") {
            trackWorkspace(msg.payload.workspace.id);
          }
        },
      });
    })
    .catch(() => {});

  const commandSub = client.subscribe(browserHostCommandSub, { clientId }, (event) => {
    if (disposed) return;
    void executeRemoteCommand(event.payload)
      .catch((err): BrowserCommandResult => ({
        ok: false,
        error: err instanceof Error ? err.message : "Browser command failed.",
      }))
      .then((result) => {
        if (disposed) return;
        return client
          .rpc(browserHostCommandResultRpc, { requestId: event.requestId, result })
          .catch(() => {});
      });
  });

  void commandSub.ready
    .then(() => {
      if (!disposed) void refreshAndSyncTabs(true);
    })
    .catch(() => {});

  const pollTimer = setInterval(() => {
    if (!disposed && ownHostId) {
      void refreshAndSyncTabs(false);
    }
  }, 2_500);

  return () => {
    disposed = true;
    stopLaunchFallback();
    stopRenameExecutor();
    stopTitleSource();
    if (activeBrowserSyncClient === client) {
      activeBrowserSyncClient = null;
    }
    clearInterval(pollTimer);
    if (syncDebounceTimer !== null) {
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = null;
    }
    unsubObservedWs();
    unsubObservedBrowser();
    commandSub();
    if (wsListObserverUnsub) {
      try {
        wsListObserverUnsub();
      } catch {
        // Ignore cleanup errors.
      }
      wsListObserverUnsub = null;
    }
    if (wsListSub) {
      void wsListSub.release().catch(() => {});
      wsListSub = null;
    }
    for (const unsub of trackedWsUnsubs.values()) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    trackedWsUnsubs.clear();
  };
}
