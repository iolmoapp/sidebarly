import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Icon, copyText } from "@getpaseo/plugin/client/ui";
import {
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
} from "react";
import { Alert, Platform, Pressable } from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import {
  MobileNativeTabRowWrapper,
  MobileNativeTabTrailing,
  MobileTabSheetScrollLock,
  lookupMobileSwitcherTab,
  recordMobileSwitcherTabs,
  setMobileNativeReorderExecutor,
} from "./mobile-native-tabs";
import { isTouchDevice } from "./touch-drag";
import {
  installCompactUsageDomSync,
  installTerminalConfirmBypass,
  installTerminalTabCloseDomInterceptor,
} from "./web";

export type WorkspaceNewTabKind = "agent" | "browser";

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  [key: symbol]: unknown;
}

interface WorkspaceLauncherLike {
  launch(
    selection:
      | { kind: "agent" | "browser" }
      | {
          kind: "target";
          target:
            | { kind: "draft"; draftId: string }
            | { kind: "agent"; agentId: string }
            | { kind: "new_tab" };
        },
    destination: { kind: "open"; paneId?: string } | { kind: "replace"; tabId: string },
  ): void;
  showBrowser: boolean;
  terminalDisabled?: boolean;
  showChanges?: boolean;
}

type DraftTabOpener = (options?: { paneId?: string }) => void;
type PaneTabReorderer = (paneId: string, tabIds: string[]) => void;
type DesktopTabRowReorderer = (tabs: readonly { readonly tabId: string }[]) => void;

interface PendingLaunch {
  readonly wsKey: string;
  readonly kind: WorkspaceNewTabKind;
  readonly paneId?: string;
  readonly expiresAt: number;
  readonly onClaimed?: () => void;
}

interface TerminalTabTarget {
  readonly tabId: string;
  readonly serverId: string;
  readonly workspaceId: string;
  readonly terminalId: string;
}

interface BrowserTabTarget {
  readonly tabId: string;
  readonly serverId: string;
  readonly workspaceId: string;
  readonly browserId: string;
}

export type TerminalKillBridge = (
  terminalId: string,
  serverId?: string,
  workspaceId?: string,
) => boolean;

export type BrowserCopyIdBridge = (browserId: string) => void;
export type BrowserRenameBridge = (browserId: string) => void;
export type BrowserLaunchBridge = (workspaceId: string) => void;
export type WorkspaceOpenBridge = (workspaceId: string) => boolean;

export interface BrowserTitleInfo {
  readonly customTitle: string | null;
  readonly displayTitle: string;
  readonly defaultTitle: string;
  readonly workspaceId?: string;
}

export interface BrowserTitleSource {
  subscribe(listener: () => void): () => void;
  getTitleInfo(browserId: string): BrowserTitleInfo | null;
  isHostOnline(): boolean;
}

export type BrowserRenameExecutor = (
  browserId: string,
  title: string | null,
) => Promise<void>;

interface PendingBrowserRename {
  readonly browserId: string;
  readonly workspaceId: string | null;
  readonly currentTitle: string;
  readonly defaultTitle: string;
}

interface MobileSwitcherContextState {
  readonly wsKey: string;
  readonly workspaceId: string;
  readonly close: (() => void) | null;
}

export interface SidebarThemeColors {
  readonly foreground: string;
  readonly foregroundMuted: string;
}

interface LauncherHubState {
  readonly launchersByWsKey: Map<string, WorkspaceLauncherLike>;
  readonly draftOpenersByWsKey: Map<string, DraftTabOpener>;
  readonly paneReorderersByWsKey: Map<string, PaneTabReorderer>;
  readonly desktopRowReorderersByPaneKey: Map<string, DesktopTabRowReorderer>;
  readonly focusedPaneIdByWsKey: Map<string, string>;
  readonly mainPaneIdByWsKey: Map<string, string>;
  readonly draftIdByTabIdByWsKey: Map<string, Map<string, string>>;
  readonly tabIdByDraftIdByWsKey: Map<string, Map<string, string>>;
  readonly observedWorkspaceKeyById: Map<string, string>;
  readonly terminalByTabId: Map<string, TerminalTabTarget>;
  readonly terminalByTerminalId: Map<string, TerminalTabTarget>;
  readonly browserByTabId: Map<string, BrowserTabTarget>;
  readonly browserByBrowserId: Map<string, BrowserTabTarget>;
  readonly recentlyKilledTerminalIds: Map<string, number>;
  readonly reordererReadyListeners: Set<(wsKey: string) => void>;
  readonly launcherReadyListeners: Set<(wsKey: string) => void>;
  readonly draftObservedListeners: Set<(wsKey: string) => void>;
  readonly browserObservedListeners: Set<(wsKey: string) => void>;
  readonly workspaceObservedListeners: Set<(workspaceId: string, internalWsKey: string) => void>;
  readonly themeListeners: Set<() => void>;
  readonly openUsageListeners: Set<() => void>;
  readonly toolbarButtonListeners: Set<() => void>;
  readonly browserRenameModalListeners: Set<() => void>;
  readonly mountedRenameModalIds: Set<number>;
  readonly mountedRenameModalWsById: Map<number, string>;
  remoteCloseBypassCount: number;
  remoteCloseBypassUntil: number;
  terminalKillBridge: TerminalKillBridge | null;
  browserCopyIdBridge: BrowserCopyIdBridge | null;
  browserRenameBridge: BrowserRenameBridge | null;
  browserLaunchBridge: BrowserLaunchBridge | null;
  browserLaunchFallback: BrowserLaunchBridge | null;
  browserTitleSource: BrowserTitleSource | null;
  browserRenameExecutor: BrowserRenameExecutor | null;
  pendingBrowserRename: PendingBrowserRename | null;
  mobileSwitcherContext: MobileSwitcherContextState | null;
  workspaceOpenBridge: WorkspaceOpenBridge | null;
  mobileToolbarButton: ComponentType<Record<string, unknown>> | null;
  desktopUsageNeedsOverflow: boolean;
  sidebarThemeColors: SidebarThemeColors;
  usageLabel: string;
  lastOpenUsage: (() => void) | null;
  client: PluginClientContext | null;
  ownHostId: string | null;
  lastLauncher: WorkspaceLauncherLike | null;
  pending: PendingLaunch | null;
  pendingTimer: ReturnType<typeof setTimeout> | null;
}

type WorkspaceLauncherPatchHandler = (
  orig: JsxFn,
  origJsx: JsxFn,
  origJsxs: JsxFn,
  type: unknown,
  props: Record<string, unknown>,
  key?: unknown,
) => unknown;

interface LegacyPatchedRuntimeState {
  readonly origJsx: JsxFn;
  readonly origJsxs: JsxFn;
  wrappedJsx: JsxFn;
  wrappedJsxs: JsxFn;
  refCount: number;
  __sidebarlyInertSentinel?: boolean;
}

interface PatchedRuntimeState {
  readonly origJsx: JsxFn;
  readonly origJsxs: JsxFn;
  wrappedJsx: JsxFn;
  wrappedJsxs: JsxFn;
  active: boolean;
  nextId: number;
  handlers: Array<{ id: number; fn: WorkspaceLauncherPatchHandler }>;
  legacySentinels: Map<symbol, LegacyPatchedRuntimeState>;
}

const PATCH_STATE_KEY = Symbol.for("sidebarly.workspaceLauncherPatch.v5");
const PREV_PATCH_STATE_KEYS = [
  Symbol.for("sidebarly.workspaceLauncherPatch.v1"),
  Symbol.for("sidebarly.workspaceLauncherPatch.v2"),
  Symbol.for("sidebarly.workspaceLauncherPatch.v3"),
  Symbol.for("sidebarly.workspaceLauncherPatch.v4"),
] as const;
const INERT_JSX_SENTINEL: JsxFn = () => null;
const HUB_STATE_KEY = Symbol.for("sidebarly.workspaceLauncherHub.v5");
const DEFAULT_THEME_COLORS: SidebarThemeColors = {
  foreground: "#e4e4e7",
  foregroundMuted: "#a1a1aa",
};
const MAX_TRACKED_WORKSPACES = 64;

function getLauncherHub(): LauncherHubState {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[HUB_STATE_KEY] as Partial<LauncherHubState> | undefined;
  if (existing) {
    // Preserve captured handlers across plugin reloads while lazily adding any newer hub maps.
    const mutable = existing as Record<string, unknown>;
    if (!mutable.mainPaneIdByWsKey) mutable.mainPaneIdByWsKey = new Map<string, string>();
    if (!mutable.draftIdByTabIdByWsKey) {
      mutable.draftIdByTabIdByWsKey = new Map<string, Map<string, string>>();
    }
    if (!mutable.tabIdByDraftIdByWsKey) {
      mutable.tabIdByDraftIdByWsKey = new Map<string, Map<string, string>>();
    }
    if (!mutable.observedWorkspaceKeyById) {
      mutable.observedWorkspaceKeyById = new Map<string, string>();
    }
    if (!mutable.launcherReadyListeners) {
      mutable.launcherReadyListeners = new Set<(wsKey: string) => void>();
    }
    if (!mutable.draftObservedListeners) {
      mutable.draftObservedListeners = new Set<(wsKey: string) => void>();
    }
    if (!mutable.workspaceObservedListeners) {
      mutable.workspaceObservedListeners = new Set<(workspaceId: string, internalWsKey: string) => void>();
    }
    if (typeof mutable.remoteCloseBypassCount !== "number") mutable.remoteCloseBypassCount = 0;
    if (typeof mutable.remoteCloseBypassUntil !== "number") mutable.remoteCloseBypassUntil = 0;
    if (!mutable.terminalByTabId) {
      mutable.terminalByTabId = new Map<string, TerminalTabTarget>();
    }
    if (!mutable.terminalByTerminalId) {
      mutable.terminalByTerminalId = new Map<string, TerminalTabTarget>();
    }
    if (!mutable.browserByTabId) {
      mutable.browserByTabId = new Map<string, BrowserTabTarget>();
    }
    if (!mutable.browserByBrowserId) {
      mutable.browserByBrowserId = new Map<string, BrowserTabTarget>();
    }
    if (!mutable.browserObservedListeners) {
      mutable.browserObservedListeners = new Set<(wsKey: string) => void>();
    }
    if (!mutable.toolbarButtonListeners) {
      mutable.toolbarButtonListeners = new Set<() => void>();
    }
    if (!mutable.browserRenameModalListeners) {
      mutable.browserRenameModalListeners = new Set<() => void>();
    }
    if (!mutable.mountedRenameModalIds) {
      mutable.mountedRenameModalIds = new Set<number>();
    }
    if (!mutable.mountedRenameModalWsById) {
      mutable.mountedRenameModalWsById = new Map<number, string>();
    }
    if (!("browserCopyIdBridge" in mutable)) mutable.browserCopyIdBridge = null;
    if (!("browserRenameBridge" in mutable)) mutable.browserRenameBridge = null;
    if (!("browserLaunchBridge" in mutable)) mutable.browserLaunchBridge = null;
    if (!("browserLaunchFallback" in mutable)) mutable.browserLaunchFallback = null;
    if (!("browserTitleSource" in mutable)) mutable.browserTitleSource = null;
    if (!("browserRenameExecutor" in mutable)) mutable.browserRenameExecutor = null;
    if (!("pendingBrowserRename" in mutable)) mutable.pendingBrowserRename = null;
    if (!("mobileSwitcherContext" in mutable)) mutable.mobileSwitcherContext = null;
    if (!("workspaceOpenBridge" in mutable)) mutable.workspaceOpenBridge = null;
    if (!("mobileToolbarButton" in mutable)) mutable.mobileToolbarButton = null;
    if (typeof mutable.desktopUsageNeedsOverflow !== "boolean") {
      mutable.desktopUsageNeedsOverflow = false;
    }
    if (!mutable.recentlyKilledTerminalIds) {
      mutable.recentlyKilledTerminalIds = new Map<string, number>();
    }
    if (!mutable.themeListeners) {
      mutable.themeListeners = new Set<() => void>();
    }
    if (!mutable.openUsageListeners) {
      mutable.openUsageListeners = new Set<() => void>();
    }
    if (!("terminalKillBridge" in mutable)) mutable.terminalKillBridge = null;
    if (!mutable.sidebarThemeColors) mutable.sidebarThemeColors = DEFAULT_THEME_COLORS;
    if (typeof mutable.usageLabel !== "string" || !mutable.usageLabel) mutable.usageLabel = "Usage";
    if (!("lastOpenUsage" in mutable)) mutable.lastOpenUsage = null;
    if (!("client" in mutable)) mutable.client = null;
    if (!("ownHostId" in mutable)) mutable.ownHostId = null;
    return existing as LauncherHubState;
  }
  const created: LauncherHubState = {
    launchersByWsKey: new Map(),
    draftOpenersByWsKey: new Map(),
    paneReorderersByWsKey: new Map(),
    desktopRowReorderersByPaneKey: new Map(),
    focusedPaneIdByWsKey: new Map(),
    mainPaneIdByWsKey: new Map(),
    draftIdByTabIdByWsKey: new Map(),
    tabIdByDraftIdByWsKey: new Map(),
    observedWorkspaceKeyById: new Map(),
    terminalByTabId: new Map(),
    terminalByTerminalId: new Map(),
    browserByTabId: new Map(),
    browserByBrowserId: new Map(),
    recentlyKilledTerminalIds: new Map(),
    reordererReadyListeners: new Set(),
    launcherReadyListeners: new Set(),
    draftObservedListeners: new Set(),
    browserObservedListeners: new Set(),
    workspaceObservedListeners: new Set(),
    themeListeners: new Set(),
    openUsageListeners: new Set(),
    toolbarButtonListeners: new Set(),
    browserRenameModalListeners: new Set(),
    mountedRenameModalIds: new Set(),
    mountedRenameModalWsById: new Map(),
    remoteCloseBypassCount: 0,
    remoteCloseBypassUntil: 0,
    terminalKillBridge: null,
    browserCopyIdBridge: null,
    browserRenameBridge: null,
    browserLaunchBridge: null,
    browserLaunchFallback: null,
    browserTitleSource: null,
    browserRenameExecutor: null,
    pendingBrowserRename: null,
    mobileSwitcherContext: null,
    workspaceOpenBridge: null,
    mobileToolbarButton: null,
    desktopUsageNeedsOverflow: false,
    sidebarThemeColors: DEFAULT_THEME_COLORS,
    usageLabel: "Usage",
    lastOpenUsage: null,
    client: null,
    ownHostId: null,
    lastLauncher: null,
    pending: null,
    pendingTimer: null,
  };
  g[HUB_STATE_KEY] = created;
  return created;
}

/** Connects Sidebarly's sidebar trash-can kill handler so top-bar terminal × matches it identically. */
export function registerTerminalKillBridge(bridge: TerminalKillBridge): () => void {
  const hub = getLauncherHub();
  hub.terminalKillBridge = bridge;
  return () => {
    if (hub.terminalKillBridge === bridge) {
      hub.terminalKillBridge = null;
    }
  };
}

/** Connects Sidebarly's toast-backed Copy ID helper for Paseo's native browser tab context menus. */
export function registerBrowserCopyIdBridge(bridge: BrowserCopyIdBridge): () => void {
  const hub = getLauncherHub();
  hub.browserCopyIdBridge = bridge;
  return () => {
    if (hub.browserCopyIdBridge === bridge) {
      hub.browserCopyIdBridge = null;
    }
  };
}

/** Connects Sidebarly's fallback Rename modal bridge for native browser tab menus. */
export function registerBrowserRenameBridge(bridge: BrowserRenameBridge): () => void {
  const hub = getLauncherHub();
  hub.browserRenameBridge = bridge;
  return () => {
    if (hub.browserRenameBridge === bridge) {
      hub.browserRenameBridge = null;
    }
  };
}

/** Connects Sidebarly's remote browser tab launcher for Mobile's topbar Workspace tabs footer. */
export function registerBrowserLaunchBridge(bridge: BrowserLaunchBridge): () => void {
  const hub = getLauncherHub();
  hub.browserLaunchBridge = bridge;
  return () => {
    if (hub.browserLaunchBridge === bridge) {
      hub.browserLaunchBridge = null;
    }
  };
}

/** Fallback launcher registered by startBrowserSync for Mobile topbar before SidebarlyView mounts. */
export function registerBrowserLaunchFallback(bridge: BrowserLaunchBridge): () => void {
  const hub = getLauncherHub();
  hub.browserLaunchFallback = bridge;
  return () => {
    if (hub.browserLaunchFallback === bridge) {
      hub.browserLaunchFallback = null;
    }
  };
}

/** Connects live browser title + host-online state so native topbar tabs reflect renamed titles. */
export function registerBrowserTitleSource(source: BrowserTitleSource): () => void {
  const hub = getLauncherHub();
  hub.browserTitleSource = source;
  return () => {
    if (hub.browserTitleSource === source) {
      hub.browserTitleSource = null;
    }
  };
}

/** Connects the RPC executor used by Paseo's native AdaptiveRenameModal for browser tabs. */
export function registerBrowserRenameExecutor(executor: BrowserRenameExecutor): () => void {
  const hub = getLauncherHub();
  hub.browserRenameExecutor = executor;
  return () => {
    if (hub.browserRenameExecutor === executor) {
      hub.browserRenameExecutor = null;
    }
  };
}

/** Connects Sidebarly's workspace navigation helper so Desktop can mount an unvisited workspace for remote browser launch. */
export function registerWorkspaceOpenBridge(bridge: WorkspaceOpenBridge): () => void {
  const hub = getLauncherHub();
  hub.workspaceOpenBridge = bridge;
  return () => {
    if (hub.workspaceOpenBridge === bridge) {
      hub.workspaceOpenBridge = null;
    }
  };
}

export function tryOpenWorkspaceOnClient(workspaceId: string): boolean {
  const hub = getLauncherHub();
  if (!hub.workspaceOpenBridge) return false;
  try {
    return hub.workspaceOpenBridge(workspaceId);
  } catch {
    return false;
  }
}

export function subscribeObservedBrowserTabs(
  onObserved: (internalWsKey: string) => void,
): () => void {
  const hub = getLauncherHub();
  hub.browserObservedListeners.add(onObserved);
  return () => {
    hub.browserObservedListeners.delete(onObserved);
  };
}

export function getObservedBrowserTabTarget(browserId: string): BrowserTabTarget | null {
  return getLauncherHub().browserByBrowserId.get(browserId) ?? null;
}

/** Registers a browser tab's `tabId <-> browserId` mapping discovered via workspaceLayout / browser sync. */
export function recordKnownBrowserTabTarget(target: BrowserTabTarget): void {
  const hub = getLauncherHub();
  if (target.tabId) {
    hub.browserByTabId.set(target.tabId, target);
    if (hub.browserByTabId.size > 512) {
      const oldest = hub.browserByTabId.keys().next().value;
      if (oldest !== undefined) hub.browserByTabId.delete(oldest);
    }
  }
  if (target.browserId) {
    hub.browserByBrowserId.set(target.browserId, target);
    if (hub.browserByBrowserId.size > 512) {
      const oldest = hub.browserByBrowserId.keys().next().value;
      if (oldest !== undefined) hub.browserByBrowserId.delete(oldest);
    }
  }
}

/** Publishes Paseo's live theme colors from SidebarlyView to compact sidebar chrome icons. */
export function registerSidebarThemeColors(colors: SidebarThemeColors): void {
  const hub = getLauncherHub();
  if (
    hub.sidebarThemeColors.foreground === colors.foreground &&
    hub.sidebarThemeColors.foregroundMuted === colors.foregroundMuted
  ) {
    return;
  }
  hub.sidebarThemeColors = colors;
  for (const listener of hub.themeListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

const TERMINAL_TAB_CTX_KEY = Symbol.for("sidebarly.terminalTabCloseCtx.v1");

function getTerminalTabCloseContext(): ReturnType<typeof createContext<TerminalTabTarget | null>> {
  const g = globalThis as Record<symbol, ReturnType<typeof createContext<TerminalTabTarget | null>> | undefined>;
  let ctx = g[TERMINAL_TAB_CTX_KEY];
  if (!ctx) {
    ctx = createContext<TerminalTabTarget | null>(null);
    g[TERMINAL_TAB_CTX_KEY] = ctx;
  }
  return ctx;
}

const TerminalTabCloseCtx = getTerminalTabCloseContext();

const USAGE_ACTION_CTX_KEY = Symbol.for("sidebarly.usageActionCtx.v1");

function getUsageActionContext(): ReturnType<typeof createContext<(() => void) | null>> {
  const g = globalThis as Record<symbol, ReturnType<typeof createContext<(() => void) | null>> | undefined>;
  let ctx = g[USAGE_ACTION_CTX_KEY];
  if (!ctx) {
    ctx = createContext<(() => void) | null>(null);
    g[USAGE_ACTION_CTX_KEY] = ctx;
  }
  return ctx;
}

const SidebarlyUsageActionCtx = getUsageActionContext();

const BROWSER_RENAME_WS_CTX_KEY = Symbol.for("sidebarly.browserRenameWsCtx.v1");

function getBrowserRenameWsContext(): ReturnType<typeof createContext<string | null>> {
  const g = globalThis as Record<symbol, ReturnType<typeof createContext<string | null>> | undefined>;
  let ctx = g[BROWSER_RENAME_WS_CTX_KEY];
  if (!ctx) {
    ctx = createContext<string | null>(null);
    g[BROWSER_RENAME_WS_CTX_KEY] = ctx;
  }
  return ctx;
}

const BrowserRenameWsCtx = getBrowserRenameWsContext();
let renameModalInstanceSeq = 1;

function notifyBrowserRenameModalListeners(hub: LauncherHubState): void {
  for (const listener of hub.browserRenameModalListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function setPendingBrowserRename(hub: LauncherHubState, next: PendingBrowserRename | null): void {
  hub.pendingBrowserRename = next;
  notifyBrowserRenameModalListeners(hub);
}

function openNativeBrowserRename(
  hub: LauncherHubState,
  browserId: string,
  workspaceIdHint?: string | null,
): void {
  if (!browserId) return;
  const titleInfo = hub.browserTitleSource?.getTitleInfo(browserId) ?? null;
  const target = hub.browserByBrowserId.get(browserId);
  const workspaceId = workspaceIdHint || titleInfo?.workspaceId || target?.workspaceId || null;
  const currentTitle = titleInfo?.customTitle || titleInfo?.displayTitle || "";
  const defaultTitle = titleInfo?.defaultTitle || "about:blank";

  const hasMatchingAdaptiveHost =
    hub.mountedRenameModalIds.size > 0 &&
    (!workspaceId ||
      [...hub.mountedRenameModalWsById.values()].some((ws) => ws === workspaceId) ||
      hub.mountedRenameModalWsById.size === 0);

  if (hasMatchingAdaptiveHost && hub.browserRenameExecutor) {
    setPendingBrowserRename(hub, {
      browserId,
      workspaceId,
      currentTitle,
      defaultTitle,
    });
    return;
  }

  if (hub.browserRenameBridge) {
    try {
      hub.browserRenameBridge(browserId);
      return;
    } catch {
      // Fall through to native modal if mounted.
    }
  }

  if (hub.mountedRenameModalIds.size > 0 && hub.browserRenameExecutor) {
    setPendingBrowserRename(hub, {
      browserId,
      workspaceId: null,
      currentTitle,
      defaultTitle,
    });
  }
}

function splitInternalWorkspaceKey(wsKey: string): { serverId: string; workspaceId: string } | null {
  const colonIdx = wsKey.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= wsKey.length - 1) return null;
  return {
    serverId: wsKey.slice(0, colonIdx),
    workspaceId: wsKey.slice(colonIdx + 1),
  };
}

function storeTerminalTarget(hub: LauncherHubState, target: TerminalTabTarget): void {
  if (target.tabId) {
    hub.terminalByTabId.set(target.tabId, target);
    if (hub.terminalByTabId.size > 512) {
      const oldest = hub.terminalByTabId.keys().next().value;
      if (oldest !== undefined) hub.terminalByTabId.delete(oldest);
    }
  }
  if (target.terminalId) {
    hub.terminalByTerminalId.set(target.terminalId, target);
    if (hub.terminalByTerminalId.size > 512) {
      const oldest = hub.terminalByTerminalId.keys().next().value;
      if (oldest !== undefined) hub.terminalByTerminalId.delete(oldest);
    }
  }
}

function recordObservedTerminalTabs(hub: LauncherHubState, wsKey: string, rawTabs: readonly unknown[]): void {
  const parsedWs = splitInternalWorkspaceKey(wsKey);
  if (!parsedWs) return;
  for (const raw of rawTabs) {
    const outer = asRecord(raw);
    if (!outer) continue;
    // WorkspaceDesktopTabsRow passes `{ tab: { tabId, target }, ... }` while MobileWorkspaceTabSwitcher passes flat `{ tabId, target }`.
    const rec = asRecord(outer.tab) ?? outer;
    const tabId =
      typeof rec.tabId === "string" && rec.tabId
        ? rec.tabId
        : typeof rec.id === "string" && rec.id
          ? rec.id
          : null;
    const target = asRecord(rec.target);
    if (!tabId || !target) continue;
    if (target.kind === "terminal" && typeof target.terminalId === "string" && target.terminalId) {
      storeTerminalTarget(hub, {
        tabId,
        serverId: parsedWs.serverId,
        workspaceId: parsedWs.workspaceId,
        terminalId: target.terminalId,
      });
    } else if (hub.terminalByTabId.has(tabId)) {
      hub.terminalByTabId.delete(tabId);
    }

    let browserId: string | null = null;
    if (target.kind === "browser" && typeof target.browserId === "string" && target.browserId) {
      browserId = target.browserId;
    } else if (
      target.kind === "plugin" &&
      target.pluginId === "sidebarly" &&
      target.panelId === "remote-browser"
    ) {
      const params = asRecord(target.params);
      if (params && typeof params.browserId === "string" && params.browserId) {
        browserId = params.browserId;
      }
    }
    if (browserId) {
      const prev = hub.browserByTabId.get(tabId);
      const nextTarget: BrowserTabTarget = {
        tabId,
        serverId: parsedWs.serverId,
        workspaceId: parsedWs.workspaceId,
        browserId,
      };
      hub.browserByTabId.set(tabId, nextTarget);
      if (hub.browserByTabId.size > 512) {
        const oldest = hub.browserByTabId.keys().next().value;
        if (oldest !== undefined) hub.browserByTabId.delete(oldest);
      }
      hub.browserByBrowserId.set(browserId, nextTarget);
      if (hub.browserByBrowserId.size > 512) {
        const oldest = hub.browserByBrowserId.keys().next().value;
        if (oldest !== undefined) hub.browserByBrowserId.delete(oldest);
      }
      if (!prev || prev.browserId !== browserId || prev.workspaceId !== parsedWs.workspaceId) {
        if (hub.browserObservedListeners.size > 0) {
          setTimeout(() => {
            for (const listener of hub.browserObservedListeners) {
              try {
                listener(wsKey);
              } catch {
                // Ignore subscriber errors.
              }
            }
          }, 0);
        }
      }
    } else if (hub.browserByTabId.has(tabId)) {
      const prev = hub.browserByTabId.get(tabId);
      hub.browserByTabId.delete(tabId);
      if (prev && hub.browserByBrowserId.get(prev.browserId)?.tabId === tabId) {
        hub.browserByBrowserId.delete(prev.browserId);
      }
    }
  }
}

function copyBrowserIdViaHub(hub: LauncherHubState, browserId: string): void {
  if (!browserId) return;
  if (hub.browserCopyIdBridge) {
    try {
      hub.browserCopyIdBridge(browserId);
      return;
    } catch {
      // Fall back to direct clipboard copy.
    }
  }
  void copyText(browserId).catch(() => {});
}

function resolveBrowserIdForTabId(hub: LauncherHubState, tabId: string): string | null {
  if (!tabId) return null;
  const cached = hub.browserByTabId.get(tabId);
  if (cached?.browserId) return cached.browserId;
  // Paseo's deterministic browser tab ID format is `browser_<browserId>`.
  if (tabId.startsWith("browser_") && tabId.length > "browser_".length) {
    return tabId.slice("browser_".length);
  }

  const client = hub.client;
  if (!client || typeof client.workspaceLayout !== "function") return null;
  for (const wsId of hub.observedWorkspaceKeyById.keys()) {
    try {
      const state = client.workspaceLayout(wsId).get();
      const tab = state.tabs.find((item) => item.id === tabId);
      if (
        tab &&
        (tab.panelId === "paseo/browser" ||
          tab.panelId === "sidebarly/remote-browser" ||
          tab.panelId.endsWith("/remote-browser")) &&
        tab.params.browserId !== undefined
      ) {
        const browserId = String(tab.params.browserId);
        if (browserId) {
          const wsKey = hub.observedWorkspaceKeyById.get(wsId) ?? "";
          const parsedWs = splitInternalWorkspaceKey(wsKey);
          const resolved: BrowserTabTarget = {
            tabId,
            serverId: parsedWs?.serverId ?? hub.ownHostId ?? "",
            workspaceId: wsId,
            browserId,
          };
          hub.browserByTabId.set(tabId, resolved);
          hub.browserByBrowserId.set(browserId, resolved);
          return browserId;
        }
      }
    } catch {
      // Ignore unavailable workspace layout.
    }
  }
  return null;
}

/**
 * Subscribes a native Paseo `WorkspaceTabPresentationResolver` instance to Sidebarly's synced
 * browser titles so renamed browser tabs update immediately in Desktop's topbar, tooltip,
 * drag ghost, and Mobile's Workspace tabs switcher.
 */
function BrowserTabPresentationOverride({
  origType,
  origJsx,
  origProps,
  browserId,
  isRemote,
}: {
  readonly origType: unknown;
  readonly origJsx: JsxFn;
  readonly origProps: Record<string, unknown>;
  readonly browserId: string;
  readonly isRemote: boolean;
}) {
  const hub = getLauncherHub();
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const source = hub.browserTitleSource;
      return source ? source.subscribe(onStoreChange) : () => {};
    },
    [hub],
  );
  const getOverrideLabel = useCallback((): string | null => {
    const info = hub.browserTitleSource?.getTitleInfo(browserId);
    if (!info) return null;
    if (isRemote) return info.displayTitle || null;
    return info.customTitle;
  }, [hub, browserId, isRemote]);

  const overrideLabel = useSyncExternalStore(subscribe, getOverrideLabel, getOverrideLabel);
  const origChildren = origProps.children as (presentation: Record<string, unknown>) => unknown;
  const wrappedChildren = useCallback(
    (presentation: Record<string, unknown>) => {
      if (overrideLabel) {
        return origChildren({
          ...presentation,
          label: overrideLabel,
          tooltip: overrideLabel,
        });
      }
      return origChildren(presentation);
    },
    [origChildren, overrideLabel],
  );

  return origJsx(origType, { ...origProps, children: wrappedChildren }) as ReactElement;
}

/**
 * Wraps Paseo's native `AdaptiveRenameModal` (inside `WorkspaceDialogs`) so selecting "Rename"
 * from Desktop's topbar right-click menu or Mobile's `[N]` tab switcher `...` menu opens Paseo's
 * own themed rename sheet/dialog even when the mobile sidebar drawer is closed.
 */
function BrowserRenameAdaptiveModalWrapper({
  origType,
  origJsx,
  origProps,
}: {
  readonly origType: unknown;
  readonly origJsx: JsxFn;
  readonly origProps: Record<string, unknown>;
}) {
  const hub = getLauncherHub();
  const wsId = useContext(BrowserRenameWsCtx);
  const [instanceId] = useState(() => {
    renameModalInstanceSeq += 1;
    return renameModalInstanceSeq;
  });

  useEffect(() => {
    hub.mountedRenameModalIds.add(instanceId);
    if (wsId) hub.mountedRenameModalWsById.set(instanceId, wsId);
    return () => {
      hub.mountedRenameModalIds.delete(instanceId);
      hub.mountedRenameModalWsById.delete(instanceId);
    };
  }, [hub, instanceId, wsId]);

  const pending = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        hub.browserRenameModalListeners.add(listener);
        return () => {
          hub.browserRenameModalListeners.delete(listener);
        };
      },
      [hub],
    ),
    () => hub.pendingBrowserRename,
    () => hub.pendingBrowserRename,
  );

  const origVisible = origProps.visible === true;
  const matchesWorkspace = Boolean(
    pending &&
      !origVisible &&
      ((pending.workspaceId && wsId === pending.workspaceId) ||
        (!pending.workspaceId &&
          [...hub.mountedRenameModalIds][hub.mountedRenameModalIds.size - 1] === instanceId) ||
        (pending.workspaceId &&
          ![...hub.mountedRenameModalWsById.values()].includes(pending.workspaceId) &&
          [...hub.mountedRenameModalIds][hub.mountedRenameModalIds.size - 1] === instanceId)),
  );

  const handleClose = useCallback(() => {
    setPendingBrowserRename(hub, null);
  }, [hub]);

  const handleSubmit = useCallback(
    async (rawNext: string) => {
      if (!pending || !hub.browserRenameExecutor) return;
      const trimmed = rawNext.trim();
      await hub.browserRenameExecutor(pending.browserId, trimmed || null);
    },
    [hub, pending],
  );

  if (matchesWorkspace && pending) {
    return origJsx(origType, {
      ...origProps,
      visible: true,
      title: "Rename browser tab",
      initialValue: pending.currentTitle,
      placeholder: pending.defaultTitle,
      maxLength: 120,
      testID: `workspace-tab-rename-modal-browser-${pending.browserId}`,
      onClose: handleClose,
      onSubmit: handleSubmit,
    }) as ReactElement;
  }

  return origJsx(origType, origProps) as ReactElement;
}

function BrowserGlobeButtonIcon({
  size,
  color,
}: {
  readonly size?: number;
  readonly color?: string;
}) {
  const fallbackFg = useSidebarForegroundColor();
  const resolvedColor =
    typeof color === "string" && color.trim().length > 0 && color !== "currentColor"
      ? color
      : fallbackFg;
  return createElement(Icon, {
    icon: "Globe",
    size: size ?? 16,
    color: resolvedColor,
  });
}

function MobileNewBrowserFooterButton({
  ButtonComponent,
  buttonStyle,
}: {
  readonly ButtonComponent: ComponentType<Record<string, unknown>>;
  readonly buttonStyle?: unknown;
}) {
  const hub = getLauncherHub();
  const handlePress = useCallback(() => {
    const ctx = hub.mobileSwitcherContext;
    ctx?.close?.();
    if (!ctx?.workspaceId) return;
    const workspaceId = ctx.workspaceId;
    // Wait one tick so the switcher sheet begins closing before opening the remote browser tab.
    setTimeout(() => {
      if (hub.browserLaunchBridge) {
        hub.browserLaunchBridge(workspaceId);
      } else {
        hub.browserLaunchFallback?.(workspaceId);
      }
    }, 40);
  }, [hub]);

  return createElement(ButtonComponent, {
    testID: "workspace-tab-switcher-new-browser",
    variant: "secondary",
    leftIcon: BrowserGlobeButtonIcon,
    style: [buttonStyle, { paddingHorizontal: 10 }],
    accessibilityLabel: "Browser",
    onPress: handlePress,
    children: "Browser",
  });
}

/**
 * Adds "Copy browser id" and "Rename" (matching Paseo's native agent & terminal tab menus) to
 * both Desktop top-tab right-click menus (`workspace-tab-context-*`) and Mobile Workspace tabs
 * `...` action sheets (`workspace-tab-menu-*`), and wires browser title/rename overrides.
 */
function enhanceBrowserTabCopyIdMenu(
  hub: LauncherHubState,
  orig: JsxFn,
  origJsx: JsxFn,
  type: unknown,
  props: Record<string, unknown>,
  key: unknown,
): unknown | null {
  // 0a. WorkspaceTabPresentationResolver for native Desktop browser tabs & Mobile remote-browser tabs.
  if (
    type !== BrowserTabPresentationOverride &&
    props.tab &&
    props.workspace &&
    typeof props.children === "function" &&
    !("registration" in props)
  ) {
    const tabObj = asRecord(props.tab);
    const target = asRecord(tabObj?.target);
    let browserId: string | null = null;
    let isRemote = false;
    if (target?.kind === "browser" && typeof target.browserId === "string" && target.browserId) {
      browserId = target.browserId;
    } else if (
      target?.kind === "plugin" &&
      target.pluginId === "sidebarly" &&
      target.panelId === "remote-browser"
    ) {
      const params = asRecord(target.params);
      if (params && typeof params.browserId === "string" && params.browserId) {
        browserId = params.browserId;
        isRemote = true;
      }
    }
    if (browserId) {
      return createElement(BrowserTabPresentationOverride, {
        ...(key !== undefined ? { key: key as string | number } : {}),
        origType: type,
        origJsx: orig,
        origProps: props,
        browserId,
        isRemote,
      });
    }
  }

  // 0b. WorkspaceDialogs inner fragment: supply workspaceId context to WorkspaceTabRenameModal.
  if (
    Array.isArray(props.children) &&
    props.children.length === 2 &&
    isValidElement(props.children[0]) &&
    isValidElement(props.children[1])
  ) {
    const c0 = asRecord(props.children[0].props);
    const c1 = asRecord(props.children[1].props);
    if (
      c0 &&
      typeof c0.workspaceId === "string" &&
      c0.workspaceId.length > 0 &&
      "onImportedAgent" in c0 &&
      c1 &&
      "renamingTab" in c1 &&
      typeof c1.onSubmit === "function" &&
      typeof c1.onClose === "function"
    ) {
      const wrappedRenameModal = origJsx(BrowserRenameWsCtx.Provider, {
        value: c0.workspaceId,
        children: props.children[1],
      });
      return orig(
        type,
        {
          ...props,
          children: [props.children[0], wrappedRenameModal],
        },
        key,
      );
    }
  }

  // 0c. AdaptiveRenameModal inside WorkspaceTabRenameModal: host native browser tab rename.
  if (
    type !== BrowserRenameAdaptiveModalWrapper &&
    typeof props.visible === "boolean" &&
    "initialValue" in props &&
    props.maxLength === 200 &&
    typeof props.submitLabel === "string" &&
    typeof props.onSubmit === "function" &&
    typeof props.onClose === "function"
  ) {
    return createElement(BrowserRenameAdaptiveModalWrapper, {
      ...(key !== undefined ? { key: key as string | number } : {}),
      origType: type,
      origJsx: orig,
      origProps: props,
    });
  }

  // 1. Desktop ContextMenuContent for a workspace tab.
  if (
    typeof props.testID === "string" &&
    props.testID.startsWith("workspace-tab-context-") &&
    Array.isArray(props.children)
  ) {
    const tabId = props.testID.slice("workspace-tab-context-".length);
    const browserId = resolveBrowserIdForTabId(hub, tabId);
    if (!browserId) return null;

    const children = props.children as readonly unknown[];
    const alreadyAdded = children.some((child) => {
      if (!isValidElement(child)) return false;
      const entry = asRecord(asRecord(child.props)?.entry);
      return entry?.key === "copy-browser-id";
    });
    if (alreadyAdded) return null;

    let itemRenderer: ComponentType<Record<string, unknown>> | null = null;
    for (const child of children) {
      if (!isValidElement(child) || !isReactComponentType(child.type)) continue;
      const entry = asRecord(asRecord(child.props)?.entry);
      if (entry && entry.kind === "item" && typeof entry.onSelect === "function") {
        itemRenderer = child.type;
        break;
      }
    }
    if (!itemRenderer) return null;

    const targetWsId = hub.browserByTabId.get(tabId)?.workspaceId ?? hub.browserByBrowserId.get(browserId)?.workspaceId ?? null;
    const copyEntry = {
      kind: "item",
      key: "copy-browser-id",
      label: "Copy browser id",
      icon: "copy",
      hint: browserId.slice(0, 7),
      testID: `${props.testID}-copy-browser-id`,
      onSelect: () => copyBrowserIdViaHub(hub, browserId),
    };
    const renameEntry = {
      kind: "item",
      key: "rename-browser",
      label: "Rename",
      icon: "pencil",
      testID: `${props.testID}-rename`,
      onSelect: () => openNativeBrowserRename(hub, browserId, targetWsId),
    };
    const copyEl = createElement(itemRenderer, {
      key: "sidebarly-copy-browser-id",
      entry: copyEntry,
    });
    const renameEl = createElement(itemRenderer, {
      key: "sidebarly-rename-browser",
      entry: renameEntry,
    });
    return orig(type, { ...props, children: [copyEl, renameEl, ...children] }, key);
  }

  // 2. Mobile MobileTabTrailingAccessory `menuEntries` for a workspace tab.
  if (
    typeof props.menuTestIDBase === "string" &&
    props.menuTestIDBase.startsWith("workspace-tab-menu-") &&
    Array.isArray(props.menuEntries)
  ) {
    const tabId = props.menuTestIDBase.slice("workspace-tab-menu-".length);
    const browserId = resolveBrowserIdForTabId(hub, tabId);
    if (!browserId) return null;

    const entries = props.menuEntries as readonly unknown[];
    const alreadyAdded = entries.some((entry) => asRecord(entry)?.key === "copy-browser-id");
    if (alreadyAdded) return null;

    const targetWsId =
      hub.browserByTabId.get(tabId)?.workspaceId ??
      hub.browserByBrowserId.get(browserId)?.workspaceId ??
      hub.mobileSwitcherContext?.workspaceId ??
      null;

    const nextEntries = [
      {
        kind: "item",
        key: "copy-browser-id",
        label: "Copy browser id",
        icon: "copy",
        hint: browserId.slice(0, 7),
        testID: `${props.menuTestIDBase}-copy-browser-id`,
        onSelect: () => copyBrowserIdViaHub(hub, browserId),
      },
      {
        kind: "item",
        key: "rename-browser",
        label: "Rename",
        icon: "pencil",
        testID: `${props.menuTestIDBase}-rename`,
        onSelect: () => {
          hub.mobileSwitcherContext?.close?.();
          if (Platform.OS !== "web") {
            setTimeout(() => openNativeBrowserRename(hub, browserId, targetWsId), 140);
          } else {
            openNativeBrowserRename(hub, browserId, targetWsId);
          }
        },
      },
      { kind: "separator", key: "sidebarly-browser-copy-separator" },
      ...entries,
    ];
    return orig(type, { ...props, menuEntries: nextEntries }, key);
  }

  return null;
}

function resolveTerminalTabTarget(
  hub: LauncherHubState,
  tabId: string,
  wsKeyHint?: string | null,
): TerminalTabTarget | null {
  if (!tabId) return null;
  const cached = hub.terminalByTabId.get(tabId);
  if (cached) return cached;

  const client = hub.client;
  if (!client || !wsKeyHint) return null;
  const parsedWs = splitInternalWorkspaceKey(toInternalWorkspaceKey(wsKeyHint));
  if (!parsedWs) return null;
  try {
    const layoutState = client.workspaceLayout(parsedWs.workspaceId).get();
    const tab = layoutState.tabs.find((t) => t.id === tabId);
    if (tab && tab.panelId === "paseo/terminal" && tab.params.terminalId !== undefined) {
      const target: TerminalTabTarget = {
        tabId,
        serverId: parsedWs.serverId,
        workspaceId: parsedWs.workspaceId,
        terminalId: String(tab.params.terminalId),
      };
      storeTerminalTarget(hub, target);
      return target;
    }
  } catch {
    // Ignore unavailable workspace layout.
  }
  return null;
}

function tryKillTerminalTabImmediately(hub: LauncherHubState, target: TerminalTabTarget): boolean {
  if (!target.terminalId) return false;
  const now = Date.now();
  const prevKill = hub.recentlyKilledTerminalIds.get(target.terminalId);
  if (prevKill !== undefined && now - prevKill < 3000) {
    // Absorb rapid double-clicks on × without sending a duplicate kill or opening Paseo's confirm dialog.
    return true;
  }
  hub.recentlyKilledTerminalIds.set(target.terminalId, now);
  if (hub.recentlyKilledTerminalIds.size > 64) {
    for (const [id, ts] of hub.recentlyKilledTerminalIds) {
      if (now - ts >= 3000) hub.recentlyKilledTerminalIds.delete(id);
    }
  }
  if (target.tabId) hub.terminalByTabId.delete(target.tabId);
  hub.terminalByTerminalId.delete(target.terminalId);

  // Prefer SidebarlyView's exact sidebar trash-can kill handler (multi-host + unpin + empty workspace prune).
  if (hub.terminalKillBridge) {
    try {
      if (
        hub.terminalKillBridge(
          target.terminalId,
          target.serverId || undefined,
          target.workspaceId || undefined,
        )
      ) {
        return true;
      }
    } catch {
      // Fall through to direct client kill below.
    }
  }

  const client = hub.client;
  if (!client) {
    hub.recentlyKilledTerminalIds.delete(target.terminalId);
    return false;
  }
  if (hub.ownHostId && target.serverId && target.serverId !== hub.ownHostId) {
    hub.recentlyKilledTerminalIds.delete(target.terminalId);
    return false;
  }
  void client.paseo.terminals
    .ref(target.terminalId)
    .kill()
    .catch(() => {
      // Never fall back to workspaceLayout.close(), which triggers Paseo's confirmation alert.
    });
  return true;
}

function extractTabIdFromCloseArg(arg: unknown): string | null {
  if (typeof arg === "string" && arg.length > 0) return arg;
  const rec = asRecord(arg);
  if (!rec) return null;
  if (typeof rec.tabId === "string" && rec.tabId.length > 0) return rec.tabId;
  if (typeof rec.id === "string" && rec.id.length > 0) return rec.id;
  return null;
}

function extractTerminalTargetFromTabProps(
  hub: LauncherHubState,
  props: Record<string, unknown>,
): TerminalTabTarget | null {
  const wsKey = props.workspace ? extractWorkspaceKey(props.workspace) : null;
  const tabObj = asRecord(props.tab) ?? props;
  const tabId =
    typeof tabObj.tabId === "string" && tabObj.tabId
      ? tabObj.tabId
      : typeof props.tabId === "string" && props.tabId
        ? props.tabId
        : null;
  const targetObj = asRecord(tabObj.target) ?? asRecord(props.target);
  if (
    tabId &&
    targetObj &&
    targetObj.kind === "terminal" &&
    typeof targetObj.terminalId === "string" &&
    targetObj.terminalId
  ) {
    const existing = hub.terminalByTabId.get(tabId);
    const parsedWs = wsKey ? splitInternalWorkspaceKey(wsKey) : null;
    const resolved: TerminalTabTarget = {
      tabId,
      serverId: parsedWs?.serverId ?? existing?.serverId ?? hub.ownHostId ?? "",
      workspaceId: parsedWs?.workspaceId ?? existing?.workspaceId ?? "",
      terminalId: targetObj.terminalId,
    };
    storeTerminalTarget(hub, resolved);
    return resolved;
  }
  if (tabId && hub.terminalByTabId.has(tabId)) {
    return hub.terminalByTabId.get(tabId) ?? null;
  }
  return null;
}

const CLOSE_TAB_CONTAINER_KEYS = ["onCloseTab", "onRequestCloseTab", "onTabClose"] as const;
const CLOSE_TAB_ITEM_KEYS = ["onClose", "onCloseTab", "onRequestClose", "onClosePress"] as const;

type UnknownCallback = (...args: unknown[]) => unknown;
const wrappedContainerCloseFns = new WeakMap<Function, Map<string, UnknownCallback>>();
const wrappedItemCloseFns = new WeakMap<Function, Map<string, UnknownCallback>>();

function getMemoizedContainerCloseHandler(
  hub: LauncherHubState,
  origFn: UnknownCallback,
  wsKey: string | null,
): UnknownCallback {
  const cacheKey = wsKey ?? "";
  let byWs = wrappedContainerCloseFns.get(origFn);
  if (!byWs) {
    byWs = new Map();
    wrappedContainerCloseFns.set(origFn, byWs);
  }
  let wrapped = byWs.get(cacheKey);
  if (!wrapped) {
    wrapped = (firstArg: unknown, ...restArgs: unknown[]) => {
      const tabId = extractTabIdFromCloseArg(firstArg);
      if (tabId) {
        const termTarget = resolveTerminalTabTarget(hub, tabId, wsKey);
        if (termTarget && tryKillTerminalTabImmediately(hub, termTarget)) {
          return;
        }
      }
      return origFn(firstArg, ...restArgs);
    };
    byWs.set(cacheKey, wrapped);
  }
  return wrapped;
}

function getMemoizedItemCloseHandler(
  hub: LauncherHubState,
  origFn: UnknownCallback,
  termTarget: TerminalTabTarget,
): UnknownCallback {
  const cacheKey = `${termTarget.serverId}:${termTarget.workspaceId}\u0000${termTarget.tabId}\u0000${termTarget.terminalId}`;
  let byTarget = wrappedItemCloseFns.get(origFn);
  if (!byTarget) {
    byTarget = new Map();
    wrappedItemCloseFns.set(origFn, byTarget);
  }
  let wrapped = byTarget.get(cacheKey);
  if (!wrapped) {
    wrapped = (firstArg: unknown, ...restArgs: unknown[]) => {
      const argTabId = extractTabIdFromCloseArg(firstArg);
      const effectiveTarget =
        argTabId && argTabId !== termTarget.tabId
          ? resolveTerminalTabTarget(
              hub,
              argTabId,
              `${termTarget.serverId}:${termTarget.workspaceId}`,
            )
          : termTarget;
      if (effectiveTarget && tryKillTerminalTabImmediately(hub, effectiveTarget)) {
        return;
      }
      return origFn(firstArg, ...restArgs);
    };
    byTarget.set(cacheKey, wrapped);
  }
  return wrapped;
}

function isCloseButtonElementProps(props: Record<string, unknown>): boolean {
  if (typeof props.onPress !== "function") return false;
  const a11y = typeof props.accessibilityLabel === "string" ? props.accessibilityLabel : "";
  const title = typeof props.title === "string" ? props.title : "";
  const testID = typeof props.testID === "string" ? props.testID : "";
  return (
    /^workspace-terminal-close-/.test(testID) ||
    /^close\b/i.test(a11y) ||
    /^close\b/i.test(title) ||
    /tab-close|close-tab|close-terminal/i.test(testID)
  );
}

function isLegacyTerminalCloseWrapperElement(
  type: unknown,
  props: Record<string, unknown>,
): boolean {
  if (type === TerminalTabCloseButtonWrapper) return true;
  if ("__sidebarlyOrigType" in props || "__sidebarlyOrigJsx" in props) return true;
  return typeof type === "function" && type.name === "TerminalTabCloseButtonWrapper";
}

function TerminalTabCloseButtonWrapper({
  origType,
  origProps,
  origFn,
  hub,
  ...clonedProps
}: {
  readonly origType: unknown;
  readonly origProps: Record<string, unknown>;
  readonly origFn?: JsxFn;
  readonly hub: LauncherHubState;
  readonly [key: string]: unknown;
}) {
  const termTarget = useContext(TerminalTabCloseCtx);
  const mergedProps: Record<string, unknown> = {
    ...(origProps && typeof origProps === "object" ? origProps : null),
    ...clonedProps,
  };
  if ("key" in mergedProps) {
    delete mergedProps.key;
  }
  const origOnPress =
    typeof mergedProps.onPress === "function"
      ? (mergedProps.onPress as (ev?: unknown) => void)
      : undefined;

  const handlePress = (ev?: unknown) => {
    if (termTarget && hub && tryKillTerminalTabImmediately(hub, termTarget)) {
      if (
        ev &&
        typeof ev === "object" &&
        typeof (ev as { stopPropagation?: unknown }).stopPropagation === "function"
      ) {
        (ev as { stopPropagation: () => void }).stopPropagation();
      }
      return;
    }
    origOnPress?.(ev);
  };

  const nextProps = { ...mergedProps, onPress: termTarget ? handlePress : origOnPress };
  if (typeof origFn === "function") {
    return origFn(origType, nextProps) as ReactElement;
  }
  return createElement(origType as ComponentType<Record<string, unknown>>, nextProps);
}

const TERMINAL_CLOSE_CONFIRM_PHRASE = "Any running process in this terminal will be stopped immediately";
const UNSAVED_DRAFT_CLOSE_PHRASE =
  "This tab has changes that have not been saved. Closing it will discard the draft.";
const ARCHIVE_RUNNING_AGENT_PHRASE =
  "This agent is still running. Archiving it will stop the agent and close the tab.";
const autoConfirmedHandlers = new WeakSet<Function>();

/** Returns true strictly while Sidebarly is silently closing a tab triggered by another device. */
export function isRemoteCloseConfirmBypassActive(): boolean {
  const hub = getLauncherHub();
  if (hub.remoteCloseBypassCount <= 0) return false;
  if (Date.now() >= hub.remoteCloseBypassUntil) {
    hub.remoteCloseBypassCount = 0;
    hub.remoteCloseBypassUntil = 0;
    return false;
  }
  return true;
}

/**
 * Temporarily auto-confirms Paseo's unsaved-draft / running-agent close alerts ONLY for a remote
 * cross-device tab close so closing a tab on Mac never blocks or desyncs on Phone (or vice versa).
 */
export function beginRemoteCloseConfirmBypass(ttlMs = 3_000): () => void {
  const hub = getLauncherHub();
  hub.remoteCloseBypassCount += 1;
  hub.remoteCloseBypassUntil = Math.max(hub.remoteCloseBypassUntil, Date.now() + ttlMs);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    hub.remoteCloseBypassCount = Math.max(0, hub.remoteCloseBypassCount - 1);
    if (hub.remoteCloseBypassCount === 0) {
      hub.remoteCloseBypassUntil = 0;
    }
  };
  const timer = setTimeout(release, ttlMs);
  return release;
}

function isTerminalCloseConfirmModalProps(props: Record<string, unknown>): (() => void) | null {
  if (props.open === false || props.visible === false) return null;
  const textFields = [props.message, props.description, props.body, props.text, props.subtitle, props.title];
  const allowRemoteClose = isRemoteCloseConfirmBypassActive();
  const matched = textFields.some(
    (v) =>
      typeof v === "string" &&
      (v.includes(TERMINAL_CLOSE_CONFIRM_PHRASE) ||
        (allowRemoteClose &&
          (v.includes(UNSAVED_DRAFT_CLOSE_PHRASE) || v.includes(ARCHIVE_RUNNING_AGENT_PHRASE)))),
  );
  if (!matched) return null;
  const confirmFn =
    typeof props.onConfirm === "function"
      ? (props.onConfirm as () => void)
      : typeof props.onAccept === "function"
        ? (props.onAccept as () => void)
        : typeof props.onPrimaryAction === "function"
          ? (props.onPrimaryAction as () => void)
          : null;
  return confirmFn;
}

const GEMINI_PROFILE_STAR_ICON = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.2C12 7.6124 16.3876 12 21.8 12C16.3876 12 12 16.3876 12 21.8C12 16.3876 7.6124 12 2.2 12C7.6124 12 12 7.6124 12 2.2Z"/></svg>',
} as const;

function isUnresolvedGeminiProviderIconProps(props: Record<string, unknown>): boolean {
  // Never hijack provider icons that already carry a host/server context (e.g. Paseo's Model Picker
  // ModelProviderGlyph and composer trigger) — Paseo resolves their themed iconSvg directly.
  if (
    (typeof props.serverId === "string" && props.serverId.trim().length > 0) ||
    (typeof props.hostId === "string" && props.hostId.trim().length > 0)
  ) {
    return false;
  }
  const provider =
    typeof props.provider === "string"
      ? props.provider.trim().toLowerCase()
      : typeof props.icon === "string" && typeof props.size === "number" && !("name" in props)
        ? props.icon.trim().toLowerCase()
        : "";
  if (provider !== "gemini" && provider !== "antigravitly" && provider !== "gem") return false;
  if (typeof props.size !== "number" || props.size <= 0 || props.size > 48) return false;
  // Only match small hostless provider-icon primitives (e.g. Terminal profiles menu).
  for (const k of Object.keys(props)) {
    if (
      k !== "provider" &&
      k !== "icon" &&
      k !== "hostId" &&
      k !== "serverId" &&
      k !== "size" &&
      k !== "color" &&
      k !== "style" &&
      k !== "testID" &&
      k !== "key"
    ) {
      return false;
    }
  }
  return true;
}

function enhanceDesktopTerminalTabClose(
  hub: LauncherHubState,
  orig: JsxFn,
  origJsx: JsxFn,
  type: unknown,
  props: Record<string, unknown>,
  key: unknown,
): unknown | null {
  if (!hub.client) return null;

  // 0a. Replace hostless Gemini / Antigravitly ProviderIcon fallbacks (e.g. Terminal profiles menu)
  // with the crisp solid monochrome Gemini 4-point star so Paseo never falls back to a generic robot.
  if (type !== Icon && isUnresolvedGeminiProviderIconProps(props)) {
    const resolvedColor =
      typeof props.color === "string" && props.color.trim().length > 0
        ? props.color
        : hub.sidebarThemeColors.foregroundMuted || "#a1a1aa";
    return createElement(Icon, {
      ...(key !== undefined ? { key: key as string | number } : {}),
      icon: GEMINI_PROFILE_STAR_ICON,
      size: props.size as number,
      color: resolvedColor,
    });
  }

  // 0. Fallback for any React confirmation dialog triggered by Cmd+W or tab menu for terminal close.
  const confirmFn = isTerminalCloseConfirmModalProps(props);
  if (confirmFn) {
    if (!autoConfirmedHandlers.has(confirmFn)) {
      autoConfirmedHandlers.add(confirmFn);
      setTimeout(() => {
        try {
          confirmFn();
        } catch {
          // Ignore confirm callback errors.
        }
      }, 0);
    }
    return null;
  }

  // On native iOS/Android, installNativeTerminalAlertBypass() auto-confirms terminal close via Alert.alert,
  // letting Paseo's native closeWorkspaceTab handle optimistic layout removal + kill directly without
  // touching MobileWorkspaceTabSwitcher's memoized onCloseTab or wrapping mobile Close buttons.
  if (Platform.OS !== "web") {
    return null;
  }

  // 1. Container level (WorkspaceDesktopTabsRow / WorkspaceTabDragScope / Pane header):
  // intercept onCloseTab(tabId) for terminal tabs with WeakMap-memoized handlers so React.memo stays intact.
  if (props.workspace && (props.paneId !== undefined || Array.isArray(props.tabs) || Array.isArray(props.uiTabs))) {
    const wsKey = extractWorkspaceKey(props.workspace);
    let patched: Record<string, unknown> | null = null;
    for (const propKey of CLOSE_TAB_CONTAINER_KEYS) {
      const fn = props[propKey];
      if (typeof fn !== "function") continue;
      if (!patched) patched = { ...props };
      patched[propKey] = getMemoizedContainerCloseHandler(hub, fn as UnknownCallback, wsKey);
    }
    if (patched) {
      return orig(type, patched, key);
    }
  }

  // 2. Individual terminal tab component: wrap any close callback AND provide TerminalTabCloseCtx
  // so descendant close (×) buttons bypass Paseo's confirmation alert even if invoked via internal hooks.
  if (
    type !== TerminalTabCloseCtx.Provider &&
    !isLegacyTerminalCloseWrapperElement(type, props) &&
    (typeof type === "function" || (typeof type === "object" && type !== null))
  ) {
    const termTarget = extractTerminalTargetFromTabProps(hub, props);
    if (termTarget) {
      let nextProps = props;
      let mutated = false;
      for (const propKey of CLOSE_TAB_ITEM_KEYS) {
        const fn = props[propKey];
        if (typeof fn !== "function") continue;
        if (!mutated) {
          nextProps = { ...props };
          mutated = true;
        }
        nextProps[propKey] = getMemoizedItemCloseHandler(hub, fn as UnknownCallback, termTarget);
      }
      const inner = orig(type, nextProps, undefined);
      return origJsx(
        TerminalTabCloseCtx.Provider,
        { value: termTarget, children: inner },
        key !== undefined ? key : props.key,
      );
    }
  }

  // 3. Close button Pressable rendered inside a terminal tab context (or matching terminal close testID).
  if (!isLegacyTerminalCloseWrapperElement(type, props) && isCloseButtonElementProps(props)) {
    const testID = typeof props.testID === "string" ? props.testID : "";
    const terminalCloseMatch = /^workspace-terminal-close-(.+)$/.exec(testID);
    const tabCloseMatch = /^(?:workspace-)?tab-close-(.+)$/.exec(testID);
    const directTarget = terminalCloseMatch?.[1]
      ? (hub.terminalByTerminalId.get(terminalCloseMatch[1]) ?? {
          tabId: "",
          serverId: "",
          workspaceId: "",
          terminalId: terminalCloseMatch[1],
        })
      : tabCloseMatch?.[1]
        ? hub.terminalByTabId.get(tabCloseMatch[1])
        : undefined;
    if (directTarget) {
      const origOnPress = props.onPress as (ev?: unknown) => void;
      return orig(
        type,
        {
          ...props,
          onPress: (ev?: unknown) => {
            if (tryKillTerminalTabImmediately(hub, directTarget)) {
              if (
                ev &&
                typeof ev === "object" &&
                typeof (ev as { stopPropagation?: unknown }).stopPropagation === "function"
              ) {
                (ev as { stopPropagation: () => void }).stopPropagation();
              }
              return;
            }
            origOnPress(ev);
          },
        },
        key,
      );
    }
    // Nest original props under `origProps` so sibling or cross-version jsx-runtime patches never
    // re-match `isCloseButtonElementProps` or clobber wrapper metadata across multi-host bundles.
    return origJsx(
      TerminalTabCloseButtonWrapper,
      {
        origType: type,
        origProps: props,
        origFn: orig,
        hub,
      },
      key !== undefined ? key : props.key,
    );
  }

  return null;
}

/** Stable module-level CircleGauge icon adapter for Paseo's DensityIcon / FooterIconButton. */
function UsageCircleGaugeIcon({ size, color }: { readonly size?: number; readonly color?: string }) {
  return createElement(Icon, {
    icon: "CircleGauge",
    size: size ?? 16,
    color: color ?? "currentColor",
  });
}

function useSidebarForegroundColor(): string {
  const hub = getLauncherHub();
  const [fg, setFg] = useState<string>(() => hub.sidebarThemeColors.foreground);
  useEffect(() => {
    setFg(hub.sidebarThemeColors.foreground);
    const listener = () => setFg(hub.sidebarThemeColors.foreground);
    hub.themeListeners.add(listener);
    return () => {
      hub.themeListeners.delete(listener);
    };
  }, [hub]);
  return fg;
}

function setLastOpenUsage(hub: LauncherHubState, fn: () => void): void {
  if (hub.lastOpenUsage === fn) return;
  hub.lastOpenUsage = fn;
  for (const listener of hub.openUsageListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function useResolvedOpenUsage(): (() => void) | null {
  const ctxOpenUsage = useContext(SidebarlyUsageActionCtx);
  const hub = getLauncherHub();
  const [fallback, setFallback] = useState<(() => void) | null>(() => hub.lastOpenUsage);
  useEffect(() => {
    setFallback(() => hub.lastOpenUsage);
    const listener = () => setFallback(() => hub.lastOpenUsage);
    hub.openUsageListeners.add(listener);
    return () => {
      hub.openUsageListeners.delete(listener);
    };
  }, [hub]);
  return ctxOpenUsage ?? fallback;
}

function SidebarlyDesktopUsageIcon({
  FooterIconButton,
  label,
  usesStringIcon = false,
}: {
  readonly FooterIconButton: ComponentType<Record<string, unknown>>;
  readonly label: string;
  readonly usesStringIcon?: boolean;
}) {
  const openUsage = useResolvedOpenUsage();
  if (!openUsage) return null;
  return createElement(FooterIconButton, {
    onPress: openUsage,
    testID: "sidebar-usage-icon",
    label,
    icon: usesStringIcon ? "usage" : UsageCircleGaugeIcon,
  });
}

function setCapturedMobileToolbarButton(
  hub: LauncherHubState,
  component: ComponentType<Record<string, unknown>>,
): void {
  if (hub.mobileToolbarButton === component) return;
  hub.mobileToolbarButton = component;
  if (hub.toolbarButtonListeners.size === 0) return;
  setTimeout(() => {
    for (const listener of hub.toolbarButtonListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
    }
  }, 0);
}

function useResolvedMobileToolbarButton(
  explicit?: ComponentType<Record<string, unknown>> | null,
): ComponentType<Record<string, unknown>> | null {
  const hub = getLauncherHub();
  const [captured, setCaptured] = useState<ComponentType<Record<string, unknown>> | null>(
    () => explicit ?? hub.mobileToolbarButton,
  );
  useEffect(() => {
    if (explicit) {
      setCaptured(() => explicit);
      return;
    }
    setCaptured(() => hub.mobileToolbarButton);
    const listener = () => setCaptured(() => hub.mobileToolbarButton);
    hub.toolbarButtonListeners.add(listener);
    return () => {
      hub.toolbarButtonListeners.delete(listener);
    };
  }, [explicit, hub]);
  return explicit ?? captured;
}

function SidebarlyMobileUsageButton({
  ToolbarButton,
  glyphSize,
  label,
}: {
  readonly ToolbarButton?: ComponentType<Record<string, unknown>> | null;
  readonly glyphSize: number;
  readonly label: string;
}) {
  const openUsage = useResolvedOpenUsage();
  const fgColor = useSidebarForegroundColor();
  const ResolvedButton = useResolvedMobileToolbarButton(ToolbarButton);
  if (!openUsage) return null;
  const iconEl = createElement(Icon, {
    icon: "CircleGauge",
    size: glyphSize,
    color: fgColor,
  });
  if (!ResolvedButton) {
    return createElement(
      Pressable,
      {
        accessibilityRole: "button",
        accessibilityLabel: label,
        onPress: openUsage,
        testID: "sidebar-usage-icon",
        style: ({ pressed }: { pressed: boolean }) => ({
          width: 40,
          height: 40,
          borderRadius: 20,
          alignItems: "center" as const,
          justifyContent: "center" as const,
          opacity: pressed ? 0.6 : 1,
        }),
      },
      iconEl,
    );
  }
  return createElement(
    ResolvedButton,
    {
      size: "floating",
      compact: true,
      label,
      onPress: openUsage,
      testID: "sidebar-usage-icon",
    },
    iconEl,
  );
}

function isReactComponentType(
  value: unknown,
): value is ComponentType<Record<string, unknown>> {
  return (
    typeof value === "function" ||
    (typeof value === "object" && value !== null && "$$typeof" in value)
  );
}

function containsTestID(node: unknown, targetTestID: string, depth = 0): boolean {
  if (depth > 5 || !node) return false;
  if (Array.isArray(node)) {
    return node.some((child) => containsTestID(child, targetTestID, depth));
  }
  if (!isValidElement(node)) return false;
  const props = asRecord(node.props);
  if (!props) return false;
  if (props.testID === targetTestID) return true;
  return containsTestID(props.children, targetTestID, depth + 1);
}

function isUsageSidebarProviderProps(type: unknown, props: Record<string, unknown>): boolean {
  if (type === SidebarlyUsageActionCtx.Provider) return false;
  if (typeof props.value !== "function" || props.value.length !== 0) return false;
  if (!Array.isArray(props.children) || props.children.length !== 2) return false;
  if (!type || typeof type !== "object") return false;
  const first = props.children[0];
  // Desktop SidebarFooter: children[0] is <View testID="sidebar-footer">
  if (isValidElement(first)) {
    const fp = asRecord(first.props);
    if (fp?.testID === "sidebar-footer") return true;
  }
  // Mobile PhoneSidebarChrome: children[0] is [SidebarListBottomInsetsProvider, PhoneFloatingControls | null]
  if (Array.isArray(first) && first.length === 2 && isValidElement(first[0])) {
    const c0Props = asRecord(first[0].props);
    const insets = asRecord(c0Props?.insets);
    if (insets && typeof insets.list === "number" && typeof insets.toasts === "number") {
      return true;
    }
  }
  return false;
}

function isBuiltinUsageSidebarItem(item: unknown): boolean {
  const rec = asRecord(item);
  return Boolean(rec && rec.kind === "builtin" && rec.id === "usage");
}

function findDesktopFooterIconButton(
  children: readonly unknown[],
): {
  readonly Component: ComponentType<Record<string, unknown>>;
  readonly usesStringIcon: boolean;
} | null {
  for (let idx = 0; idx < children.length; idx += 1) {
    const child = children[idx];
    if (!isValidElement(child) || !isReactComponentType(child.type)) continue;
    const p = asRecord(child.props);
    if (
      typeof p?.testID === "string" &&
      p.testID.startsWith("sidebar-") &&
      p.testID !== "sidebar-hosts-trigger" &&
      typeof p.onPress === "function" &&
      "icon" in p
    ) {
      return {
        Component: child.type,
        usesStringIcon: typeof p.icon === "string",
      };
    }
  }
  return null;
}

/**
 * Turns Paseo's bulky Usage sidebar row into a compact CircleGauge symbol on both Desktop
 * (inline in `sidebar-footer-leading-capsule` on Paseo 0.23+ or `sidebar-footer-bottom-line` on
 * pre-0.23, beside Add project / Hosts / Schedules / Archived) and Mobile (removed from top
 * `PhoneListTopView` and placed inside the bottom floating bar).
 */
function enhanceCompactSidebarUsage(
  hub: LauncherHubState,
  orig: JsxFn,
  origJsx: JsxFn,
  origJsxs: JsxFn,
  type: unknown,
  props: Record<string, unknown>,
  key: unknown,
): unknown | null {
  // Capture Paseo's floating ToolbarButton component on mobile (Paseo 0.23+ wraps search/settings in components).
  if (
    props.size === "floating" &&
    props.compact === true &&
    typeof props.testID === "string" &&
    (props.testID === "sidebar-search" ||
      props.testID === "sidebar-settings" ||
      props.testID === "sidebar-close" ||
      props.testID === "sidebar-hosts-trigger") &&
    isReactComponentType(type)
  ) {
    setCapturedMobileToolbarButton(hub, type);
  }

  // Capture localized Usage label + openUsage callback if UsageItemButton ever renders.
  // On touch devices, suppress rendering UsageItemButton directly too so a pre-plugin React
  // Compiler cache in PhoneListTopView never leaves the bulky Usage row at the top of the sidebar.
  if (
    typeof props.label === "string" &&
    props.label.length > 0 &&
    typeof props.errorLabel === "string" &&
    typeof props.typographyKey === "string" &&
    typeof props.onPress === "function" &&
    asRecord(props.state)
  ) {
    hub.usageLabel = props.label;
    setLastOpenUsage(hub, props.onPress as () => void);
    if (isTouchDevice()) {
      return null;
    }
  }

  // 1. Capture Paseo's UsageSidebarRoot openUsage action context for both Desktop & Mobile.
  if (isUsageSidebarProviderProps(type, props)) {
    setLastOpenUsage(hub, props.value as () => void);
    const rawChildren = props.children as readonly unknown[];
    const mainTree = rawChildren[0];
    const wrappedMain = Array.isArray(mainTree)
      ? origJsxs(SidebarlyUsageActionCtx.Provider, {
          value: props.value,
          children: mainTree,
        })
      : origJsx(SidebarlyUsageActionCtx.Provider, {
          value: props.value,
          children: mainTree,
        });
    return orig(
      type,
      {
        ...props,
        children: [wrappedMain, rawChildren[1]],
      },
      key,
    );
  }

  // 2. Desktop SidebarFooter container: strip built-in full-row Usage item from footerRows.
  if (
    props.testID === "sidebar-footer" &&
    Array.isArray(props.children) &&
    props.children.length >= 2 &&
    isValidElement(props.children[0])
  ) {
    const rowsEl = props.children[0] as ReactElement<Record<string, unknown>>;
    const rowsProps = asRecord(rowsEl.props);
    if (rowsProps && Array.isArray(rowsProps.visibleItems)) {
      const visibleItems = rowsProps.visibleItems as readonly unknown[];
      if (visibleItems.some(isBuiltinUsageSidebarItem)) {
        const filtered = visibleItems.filter((item) => !isBuiltinUsageSidebarItem(item));
        const nextChildren = [...props.children];
        nextChildren[0] = cloneElement(rowsEl, { visibleItems: filtered });
        return orig(type, { ...props, children: nextChildren }, key);
      }
    }
  }

  // 3a. Desktop Paseo 0.23.0+ sidebar-footer-leading-capsule: insert CircleGauge at slot 1
  // (Paseo's own reserved slot right between Add project and Hosts).
  if (
    props.testID === "sidebar-footer-leading-capsule" &&
    Array.isArray(props.children) &&
    props.children.length >= 6
  ) {
    const children = props.children as readonly unknown[];
    if (children[1] != null || containsTestID(children, "sidebar-usage-icon", 1)) {
      hub.desktopUsageNeedsOverflow = false;
      return null;
    }
    const footerBtn = findDesktopFooterIconButton(children);
    if (footerBtn) {
      hub.desktopUsageNeedsOverflow = false;
      const nextChildren = [...children];
      nextChildren[1] = createElement(SidebarlyDesktopUsageIcon, {
        key: "sidebarly-usage-icon",
        FooterIconButton: footerBtn.Component,
        usesStringIcon: footerBtn.usesStringIcon,
        label: hub.usageLabel,
      });
      return orig(type, { ...props, children: nextChildren }, key);
    }
    hub.desktopUsageNeedsOverflow = true;
    return null;
  }

  // 3a-overflow. Desktop Paseo 0.23.0+ sidebar-footer-trailing-capsule: if leading capsule had
  // zero inline buttons (ultra-narrow sidebar), place Usage in the overflow menu instead.
  if (
    hub.desktopUsageNeedsOverflow &&
    props.testID === "sidebar-footer-trailing-capsule" &&
    Array.isArray(props.children) &&
    props.children.length >= 2
  ) {
    const children = props.children as readonly unknown[];
    const overflowEl = children[1];
    if (isValidElement(overflowEl)) {
      const overflowProps = asRecord(overflowEl.props);
      if (overflowProps && Array.isArray(overflowProps.entries)) {
        const entries = overflowProps.entries as readonly unknown[];
        const alreadyInOverflow = entries.some((entry) => {
          const rec = asRecord(entry);
          return rec?.kind === "action" && rec.action === "usage";
        });
        if (!alreadyInOverflow) {
          const nextChildren = [...children];
          nextChildren[1] = cloneElement(overflowEl as ReactElement<Record<string, unknown>>, {
            entries: [{ kind: "action", action: "usage" }, ...entries],
          });
          return orig(type, { ...props, children: nextChildren }, key);
        }
      }
    }
  }

  // 3b. Desktop pre-0.23 sidebar-footer-bottom-line: insert native FooterIconButton CircleGauge symbol.
  if (
    props.testID === "sidebar-footer-bottom-line" &&
    Array.isArray(props.children) &&
    props.children.length >= 10
  ) {
    const children = props.children as readonly unknown[];
    // Skip if Paseo already placed the usage icon (user turned off "Summary in sidebar").
    if (children[1] != null || containsTestID(children, "sidebar-usage-icon", 1)) {
      return null;
    }
    const overflowEl = children[8];
    if (isValidElement(overflowEl)) {
      const overflowProps = asRecord(overflowEl.props);
      if (overflowProps && Array.isArray(overflowProps.entries)) {
        const entries = overflowProps.entries as readonly unknown[];
        const alreadyInOverflow = entries.some((entry) => {
          const rec = asRecord(entry);
          return rec?.kind === "action" && rec.action === "usage";
        });
        if (alreadyInOverflow) return null;
        const nextChildren = [...children];
        nextChildren[8] = cloneElement(overflowEl as ReactElement<Record<string, unknown>>, {
          entries: [{ kind: "action", action: "usage" }, ...entries],
        });
        return orig(type, { ...props, children: nextChildren }, key);
      }
    }
    const footerBtn = findDesktopFooterIconButton(children);
    if (footerBtn) {
      const nextChildren = [...children];
      nextChildren[1] = createElement(SidebarlyDesktopUsageIcon, {
        key: "sidebarly-usage-icon",
        FooterIconButton: footerBtn.Component,
        usesStringIcon: footerBtn.usesStringIcon,
        label: hub.usageLabel,
      });
      return orig(type, { ...props, children: nextChildren }, key);
    }
  }

  // 4. Mobile PhoneListTopView: remove the full-width Usage row from the very top of the sidebar.
  if (
    Array.isArray(props.children) &&
    props.children.length >= 3 &&
    props.children[1] != null &&
    isValidElement(props.children[0]) &&
    isValidElement(props.children[1]) &&
    containsTestID(props.children[0], "sidebar-phone-logo") &&
    !asRecord(props.children[1].props)?.items &&
    !asRecord(props.children[1].props)?.onBeforeNavigate &&
    !containsTestID(props.children[1], "sidebar-nav-separator", 1)
  ) {
    const nextChildren = [...props.children];
    nextChildren[1] = null;
    return orig(type, { ...props, children: nextChildren }, key);
  }

  // 5. Mobile PhoneFloatingControls FloatingCapsule: place CircleGauge symbol beside Search/Settings/More
  // (matches both Paseo 0.23+ component wrappers and pre-0.23 direct ToolbarButtons).
  if (
    Array.isArray(props.children) &&
    props.children.length === 3 &&
    isValidElement(props.children[0]) &&
    isValidElement(props.children[1]) &&
    isValidElement(props.children[2])
  ) {
    const c0 = asRecord(props.children[0].props);
    const c1 = asRecord(props.children[1].props);
    const c2 = asRecord(props.children[2].props);
    const isLegacyCapsule =
      c0?.testID === "sidebar-search" &&
      c1?.testID === "sidebar-settings" &&
      typeof c2?.glyphSize === "number" &&
      isReactComponentType(props.children[0].type);
    const c2Actions = asRecord(c2?.actions);
    const isModernCapsule =
      typeof c1?.onPress === "function" &&
      c2Actions !== null &&
      c2Actions.onSettings === c1.onPress &&
      typeof c2Actions.closeSidebar === "function" &&
      "place" in (c2 ?? {});

    if (isLegacyCapsule || isModernCapsule) {
      const mobileUsageBtn = createElement(SidebarlyMobileUsageButton, {
        key: "sidebarly-mobile-usage-icon",
        ToolbarButton: isLegacyCapsule ? (props.children[0].type as ComponentType<Record<string, unknown>>) : null,
        glyphSize: isLegacyCapsule && typeof c2?.glyphSize === "number" ? c2.glyphSize : 20,
        label: hub.usageLabel,
      });
      return orig(
        type,
        {
          ...props,
          children: [props.children[0], mobileUsageBtn, props.children[1], props.children[2]],
        },
        key,
      );
    }
  }

  // 6. Mobile PhoneMoreSheet: suppress duplicate Usage entry when already shown in bottom pill.
  if (
    props.testID === "sidebar-more-sheet" &&
    Array.isArray(props.children) &&
    props.children.length >= 6 &&
    props.children[0] != null &&
    containsTestID(props.children[0], "sidebar-usage-icon")
  ) {
    const nextChildren = [...props.children];
    nextChildren[0] = null;
    return orig(type, { ...props, children: nextChildren }, key);
  }

  return null;
}

const NATIVE_ALERT_BYPASS_KEY = Symbol.for("sidebarly.nativeTerminalAlertBypass.v1");

function installNativeTerminalAlertBypass(): () => void {
  if (Platform.OS === "web" || typeof Alert?.alert !== "function") {
    return () => {};
  }
  const g = globalThis as Record<symbol, { orig: typeof Alert.alert; refs: number } | undefined>;
  let state = g[NATIVE_ALERT_BYPASS_KEY];
  if (!state) {
    const orig = Alert.alert.bind(Alert);
    state = { orig, refs: 0 };
    try {
      Alert.alert = (title, message, buttons, options) => {
        const shouldAutoConfirm =
          typeof message === "string" &&
          (message.includes(TERMINAL_CLOSE_CONFIRM_PHRASE) ||
            (isRemoteCloseConfirmBypassActive() &&
              (message.includes(UNSAVED_DRAFT_CLOSE_PHRASE) ||
                message.includes(ARCHIVE_RUNNING_AGENT_PHRASE))));
        if (shouldAutoConfirm) {
          const confirmBtn = Array.isArray(buttons)
            ? (buttons.find((b) => b.style === "destructive") ??
              buttons.find((b) => b.style !== "cancel"))
            : undefined;
          if (confirmBtn?.onPress) {
            confirmBtn.onPress();
            return;
          }
        }
        orig(title, message, buttons, options);
      };
      g[NATIVE_ALERT_BYPASS_KEY] = state;
    } catch {
      return () => {};
    }
  }
  state.refs += 1;
  return () => {
    const cur = g[NATIVE_ALERT_BYPASS_KEY];
    if (!cur) return;
    cur.refs = Math.max(0, cur.refs - 1);
    if (cur.refs === 0) {
      try {
        Alert.alert = cur.orig;
      } catch {
        // Ignore read-only Alert.alert.
      }
      delete g[NATIVE_ALERT_BYPASS_KEY];
    }
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function isWorkspaceLauncher(value: unknown): value is WorkspaceLauncherLike {
  const rec = asRecord(value);
  return Boolean(
    rec &&
      typeof rec.launch === "function" &&
      typeof rec.showBrowser === "boolean" &&
      (typeof rec.terminalDisabled === "boolean" || typeof rec.showChanges === "boolean"),
  );
}

function toInternalWorkspaceKey(wsKey: string): string {
  // Plugin `WorkspaceRef.key` uses JSON tuple `["hostId","workspaceId"]`, while Paseo's internal
  // workspace components key maps by `${serverId}:${workspaceId}`.
  if (wsKey.startsWith("[")) {
    try {
      const parsed = JSON.parse(wsKey) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string"
      ) {
        return `${parsed[0]}:${parsed[1]}`;
      }
    } catch {
      // Fall through to raw key.
    }
  }
  return wsKey;
}

function extractWorkspaceKey(workspace: unknown): string | null {
  const rec = asRecord(workspace);
  if (!rec) return null;
  if (typeof rec.key === "string" && rec.key.length > 0) return rec.key;
  if (
    typeof rec.serverId === "string" &&
    rec.serverId.length > 0 &&
    typeof rec.workspaceId === "string" &&
    rec.workspaceId.length > 0
  ) {
    return `${rec.serverId}:${rec.workspaceId}`;
  }
  return null;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED_WORKSPACES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function resolveMutableJsxRuntime(): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  // Patch the deepest real module.exports rather than an ESM interop wrapper.
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

function notifyReordererReady(hub: LauncherHubState, wsKey: string): void {
  if (hub.reordererReadyListeners.size === 0) return;
  // Defer past React render so subscribers never trigger setState during another component's render.
  setTimeout(() => {
    for (const listener of hub.reordererReadyListeners) {
      try {
        listener(wsKey);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }, 0);
}

/**
 * Fires once Paseo's native atomic tab reorderer becomes available for `wsKey` (e.g. when
 * `WorkspaceScreen` mounts after `SidebarView` on mobile cold start).
 */
export function subscribeWorkspacePaneReorderer(
  wsKey: string,
  onReady: () => void,
): () => void {
  const hub = getLauncherHub();
  const normalizedKey = toInternalWorkspaceKey(wsKey);
  const listener = (readyWsKey: string) => {
    if (readyWsKey === normalizedKey || readyWsKey === wsKey) onReady();
  };
  hub.reordererReadyListeners.add(listener);
  return () => {
    hub.reordererReadyListeners.delete(listener);
  };
}

function extractWorkspaceIdFromInternalKey(internalWsKey: string): string | null {
  const colonIdx = internalWsKey.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= internalWsKey.length - 1) return null;
  return internalWsKey.slice(colonIdx + 1);
}

function resolveTrackedInternalKey(hub: LauncherHubState, wsKeyOrId: string): string {
  const normalized = toInternalWorkspaceKey(wsKeyOrId);
  if (
    hub.launchersByWsKey.has(normalized) ||
    hub.draftIdByTabIdByWsKey.has(normalized) ||
    hub.mainPaneIdByWsKey.has(normalized)
  ) {
    return normalized;
  }
  const byId = hub.observedWorkspaceKeyById.get(wsKeyOrId);
  if (byId) return byId;
  const suffix = `:${wsKeyOrId}`;
  for (const key of hub.launchersByWsKey.keys()) {
    if (key.endsWith(suffix)) return key;
  }
  for (const key of hub.draftIdByTabIdByWsKey.keys()) {
    if (key.endsWith(suffix)) return key;
  }
  return normalized;
}

function recordObservedWorkspaceKey(hub: LauncherHubState, internalWsKey: string): void {
  const workspaceId = extractWorkspaceIdFromInternalKey(internalWsKey);
  if (!workspaceId) return;
  const prev = hub.observedWorkspaceKeyById.get(workspaceId);
  if (prev === internalWsKey) return;
  setBounded(hub.observedWorkspaceKeyById, workspaceId, internalWsKey);
  if (hub.workspaceObservedListeners.size === 0) return;
  setTimeout(() => {
    for (const listener of hub.workspaceObservedListeners) {
      try {
        listener(workspaceId, internalWsKey);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }, 0);
}

/**
 * Fires when Paseo renders any workspace on this client (exposes workspaceId + internal `${serverId}:${workspaceId}` key).
 */
export function subscribeObservedWorkspaces(
  onObserved: (workspaceId: string, internalWsKey: string) => void,
): () => void {
  const hub = getLauncherHub();
  hub.workspaceObservedListeners.add(onObserved);
  return () => {
    hub.workspaceObservedListeners.delete(onObserved);
  };
}

export function listObservedWorkspaces(): ReadonlyMap<string, string> {
  return new Map(getLauncherHub().observedWorkspaceKeyById);
}

function notifyLauncherReady(hub: LauncherHubState, wsKey: string): void {
  if (hub.launcherReadyListeners.size === 0) return;
  setTimeout(() => {
    for (const listener of hub.launcherReadyListeners) {
      try {
        listener(wsKey);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }, 0);
}

/**
 * Fires when Paseo's native workspace launcher becomes available for any workspace (used to replay
 * remote draft opens synced from another device once a non-mounted workspace opens).
 */
export function subscribeWorkspaceLauncherReady(
  onReady: (internalWsKey: string) => void,
): () => void {
  const hub = getLauncherHub();
  hub.launcherReadyListeners.add(onReady);
  return () => {
    hub.launcherReadyListeners.delete(onReady);
  };
}

/**
 * Fires when Paseo renders draft tabs with their authoritative `target.draftId` mapping.
 */
export function subscribeObservedDraftTabs(
  onObserved: (internalWsKey: string) => void,
): () => void {
  const hub = getLauncherHub();
  hub.draftObservedListeners.add(onObserved);
  return () => {
    hub.draftObservedListeners.delete(onObserved);
  };
}

function notifyDraftTabsObserved(hub: LauncherHubState, wsKey: string): void {
  if (hub.draftObservedListeners.size === 0) return;
  setTimeout(() => {
    for (const listener of hub.draftObservedListeners) {
      try {
        listener(wsKey);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }, 0);
}

function recordObservedDraftTabs(wsKey: string, rawTabs: readonly unknown[]): void {
  const hub = getLauncherHub();
  let byTab = hub.draftIdByTabIdByWsKey.get(wsKey);
  let byDraft = hub.tabIdByDraftIdByWsKey.get(wsKey);
  if (!byTab) {
    byTab = new Map();
    setBounded(hub.draftIdByTabIdByWsKey, wsKey, byTab);
  }
  if (!byDraft) {
    byDraft = new Map();
    setBounded(hub.tabIdByDraftIdByWsKey, wsKey, byDraft);
  }

  let changed = false;
  const seenTabs = new Set<string>();
  for (const raw of rawTabs) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const tabId = typeof rec.tabId === "string" ? rec.tabId : null;
    const target = asRecord(rec.target);
    if (!tabId || !target || target.kind !== "draft") continue;
    const draftId = typeof target.draftId === "string" && target.draftId ? target.draftId : tabId;
    seenTabs.add(tabId);
    if (byTab.get(tabId) !== draftId || byDraft.get(draftId) !== tabId) {
      changed = true;
    }
    byTab.set(tabId, draftId);
    byDraft.set(draftId, tabId);
  }
  for (const [tabId, draftId] of [...byTab.entries()]) {
    if (!seenTabs.has(tabId)) {
      changed = true;
      byTab.delete(tabId);
      if (byDraft.get(draftId) === tabId) byDraft.delete(draftId);
    }
  }
  if (changed) notifyDraftTabsObserved(hub, wsKey);
}

export function hasObservedDraftIdForTab(wsKeyOrId: string, tabId: string): boolean {
  const hub = getLauncherHub();
  const resolved = resolveTrackedInternalKey(hub, wsKeyOrId);
  return Boolean(
    hub.draftIdByTabIdByWsKey.get(resolved)?.has(tabId) ||
      hub.draftIdByTabIdByWsKey.get(wsKeyOrId)?.has(tabId),
  );
}

export function getDraftIdForTabId(wsKeyOrId: string, tabId: string): string {
  const hub = getLauncherHub();
  const resolved = resolveTrackedInternalKey(hub, wsKeyOrId);
  return (
    hub.draftIdByTabIdByWsKey.get(resolved)?.get(tabId) ??
    hub.draftIdByTabIdByWsKey.get(wsKeyOrId)?.get(tabId) ??
    tabId
  );
}

export function getTabIdForDraftId(wsKeyOrId: string, draftId: string): string | null {
  const hub = getLauncherHub();
  const resolved = resolveTrackedInternalKey(hub, wsKeyOrId);
  return (
    hub.tabIdByDraftIdByWsKey.get(resolved)?.get(draftId) ??
    hub.tabIdByDraftIdByWsKey.get(wsKeyOrId)?.get(draftId) ??
    null
  );
}

/**
 * Atomically reorders a workspace pane's tabs via Paseo's native `reorderTabsInPane` command
 * observed from WorkspaceTabDragScope / WorkspaceDesktopTabsRow. Avoids bouncing tabs through
 * Explorer and works even when non-Explorer tabs (Browser, Setup, plugin panels) are open.
 */
export function tryReorderWorkspacePaneTabs(
  wsKey: string,
  paneId: string,
  tabIds: readonly string[],
): boolean {
  const hub = getLauncherHub();
  const normalizedKey = toInternalWorkspaceKey(wsKey);
  // Keep explicit paneId (including Paseo's real DEFAULT_PANE_ID === "main") instead of letting
  // a focused Explorer or split pane hijack main-pane reordering.
  const resolvedPaneId =
    paneId ||
    hub.mainPaneIdByWsKey.get(normalizedKey) ||
    hub.focusedPaneIdByWsKey.get(normalizedKey) ||
    hub.focusedPaneIdByWsKey.get(wsKey) ||
    "";
  const paneReorder =
    hub.paneReorderersByWsKey.get(normalizedKey) ?? hub.paneReorderersByWsKey.get(wsKey);
  if (paneReorder && resolvedPaneId) {
    try {
      paneReorder(resolvedPaneId, [...tabIds]);
      return true;
    } catch {
      // Fall through to desktop row reorderer below.
    }
  }
  const rowReorder =
    hub.desktopRowReorderersByPaneKey.get(`${normalizedKey}\u0000${resolvedPaneId}`) ??
    hub.desktopRowReorderersByPaneKey.get(`${wsKey}\u0000${resolvedPaneId}`);
  if (rowReorder) {
    try {
      rowReorder(tabIds.map((tabId) => ({ tabId })));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Opens a `paseo/draft` tab with an exact shared `draftId` (used for instant cross-device draft sync).
 */
export function tryLaunchWorkspaceDraftWithId(
  wsKeyOrId: string,
  draftId: string,
  options?: { readonly paneId?: string },
): boolean {
  const hub = getLauncherHub();
  const resolved = resolveTrackedInternalKey(hub, wsKeyOrId);
  const launcher = hub.launchersByWsKey.get(resolved) ?? hub.launchersByWsKey.get(wsKeyOrId);
  if (!launcher) return false;
  const targetPaneId =
    options?.paneId ||
    hub.mainPaneIdByWsKey.get(resolved) ||
    hub.mainPaneIdByWsKey.get(wsKeyOrId) ||
    undefined;
  try {
    launcher.launch(
      { kind: "target", target: { kind: "draft", draftId } },
      { kind: "open", ...(targetPaneId ? { paneId: targetPaneId } : {}) },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens an agent tab via Paseo's native workspace launcher WITHOUT setting `pin: true`
 * (unlike `workspaceLayout.open()`, which pins the agent in `pinnedAgentIdsByWorkspace` and
 * prevents Paseo's reconciler from ever pruning it if later archived or deleted).
 */
export function tryLaunchWorkspaceAgentTab(
  wsKeyOrId: string,
  agentId: string,
  options?: { readonly paneId?: string },
): boolean {
  const hub = getLauncherHub();
  const resolved = resolveTrackedInternalKey(hub, wsKeyOrId);
  const launcher = hub.launchersByWsKey.get(resolved) ?? hub.launchersByWsKey.get(wsKeyOrId);
  if (!launcher) return false;
  const targetPaneId =
    options?.paneId ||
    hub.mainPaneIdByWsKey.get(resolved) ||
    hub.mainPaneIdByWsKey.get(wsKeyOrId) ||
    undefined;
  try {
    launcher.launch(
      { kind: "target", target: { kind: "agent", agentId } },
      { kind: "open", ...(targetPaneId ? { paneId: targetPaneId } : {}) },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Replaces an existing draft tab in-place with an empty `new_tab` target before closing it so
 * Paseo closes the tab silently with zero "Unsaved changes" dialog on Electron, Web, iOS, and Android.
 */
export function tryReplaceWorkspaceTabWithNewTab(
  wsKeyOrId: string,
  tabId: string,
): boolean {
  const hub = getLauncherHub();
  const resolved = resolveTrackedInternalKey(hub, wsKeyOrId);
  const launcher = hub.launchersByWsKey.get(resolved) ?? hub.launchersByWsKey.get(wsKeyOrId);
  if (!launcher) return false;
  try {
    launcher.launch(
      { kind: "target", target: { kind: "new_tab" } },
      { kind: "replace", tabId },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Invokes Paseo's native draft Agent or Browser tab opener for a workspace on Desktop, Web, iOS, and Android.
 */
export function tryLaunchWorkspaceNewTab(
  wsKey: string,
  kind: WorkspaceNewTabKind,
  options?: { readonly allowActiveFallback?: boolean; readonly paneId?: string },
): boolean {
  const hub = getLauncherHub();
  const normalizedKey = toInternalWorkspaceKey(wsKey);
  const targetPaneId =
    options?.paneId ||
    hub.mainPaneIdByWsKey.get(normalizedKey) ||
    hub.mainPaneIdByWsKey.get(wsKey) ||
    undefined;

  if (kind === "agent") {
    const launcher =
      hub.launchersByWsKey.get(normalizedKey) ??
      hub.launchersByWsKey.get(wsKey) ??
      (options?.allowActiveFallback ? hub.lastLauncher : null);
    const opener =
      hub.draftOpenersByWsKey.get(normalizedKey) ?? hub.draftOpenersByWsKey.get(wsKey);

    // On desktop web, match Paseo's top-bar + button path (`launcher.launch` -> `v.tabs.create`)
    // with an explicit main paneId so Explorer focus never hijacks the new tab.
    if (Platform.OS === "web" && !isTouchDevice() && launcher) {
      try {
        launcher.launch(
          { kind: "agent" },
          { kind: "open", ...(targetPaneId ? { paneId: targetPaneId } : {}) },
        );
        return true;
      } catch {
        // Fall through to opener below.
      }
    }
    if (opener) {
      try {
        opener(targetPaneId ? { paneId: targetPaneId } : {});
        return true;
      } catch {
        // Fall through to launcher.launch below.
      }
    }
    if (launcher) {
      try {
        launcher.launch(
          { kind: "agent" },
          { kind: "open", ...(targetPaneId ? { paneId: targetPaneId } : {}) },
        );
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  const launcher =
    hub.launchersByWsKey.get(normalizedKey) ??
    hub.launchersByWsKey.get(wsKey) ??
    (options?.allowActiveFallback ? hub.lastLauncher : null);
  if (!launcher || !launcher.showBrowser) return false;
  try {
    launcher.launch(
      { kind: "browser" },
      { kind: "open", ...(targetPaneId ? { paneId: targetPaneId } : {}) },
    );
    return true;
  } catch {
    return false;
  }
}

export function clearPendingWorkspaceNewTabLaunch(): void {
  const hub = getLauncherHub();
  hub.pending = null;
  if (hub.pendingTimer !== null) {
    clearTimeout(hub.pendingTimer);
    hub.pendingTimer = null;
  }
}

export function hasPendingWorkspaceNewTabLaunch(wsKey?: string): boolean {
  const hub = getLauncherHub();
  if (!hub.pending) return false;
  if (Date.now() > hub.pending.expiresAt) {
    hub.pending = null;
    return false;
  }
  return wsKey ? hub.pending.wsKey === toInternalWorkspaceKey(wsKey) : true;
}

/**
 * Queues a one-shot launch that fires right after the target workspace renders its native launcher.
 */
export function queueWorkspaceNewTabLaunch(
  wsKey: string,
  kind: WorkspaceNewTabKind,
  onClaimed?: () => void,
  ttlMs = 5000,
  paneId?: string,
): void {
  clearPendingWorkspaceNewTabLaunch();
  const hub = getLauncherHub();
  hub.pending = {
    wsKey: toInternalWorkspaceKey(wsKey),
    kind,
    paneId,
    expiresAt: Date.now() + ttlMs,
    onClaimed,
  };
}

function flushPendingIfMatched(hub: LauncherHubState, wsKey: string): void {
  const pending = hub.pending;
  if (!pending) return;
  if (Date.now() > pending.expiresAt) {
    hub.pending = null;
    return;
  }
  if (pending.wsKey !== wsKey) return;
  hub.pending = null;
  pending.onClaimed?.();
  if (hub.pendingTimer !== null) {
    clearTimeout(hub.pendingTimer);
  }
  // Defer past the active React render so Zustand store writes never run during render.
  hub.pendingTimer = setTimeout(() => {
    hub.pendingTimer = null;
    tryLaunchWorkspaceNewTab(pending.wsKey, pending.kind, {
      allowActiveFallback: false,
      ...(pending.paneId ? { paneId: pending.paneId } : {}),
    });
  }, 50);
}

function observePaseoWorkspaceProps(hub: LauncherHubState, props: Record<string, unknown>): void {
  // 1. MobileWorkspaceTabSwitcher: carries onCreateDraftTab + active tab list for mobile sheet drag handles.
  if (
    typeof props.onCreateDraftTab === "function" &&
    typeof props.onCreateTerminal === "function" &&
    props.workspace
  ) {
    const wsKey = extractWorkspaceKey(props.workspace);
    if (wsKey) {
      recordObservedWorkspaceKey(hub, wsKey);
      const parsedWs = splitInternalWorkspaceKey(wsKey);
      if (parsedWs) {
        const onOpenChange =
          typeof props.onOpenChange === "function"
            ? (props.onOpenChange as (open: boolean) => void)
            : null;
        hub.mobileSwitcherContext = {
          wsKey,
          workspaceId: parsedWs.workspaceId,
          close: onOpenChange ? () => onOpenChange(false) : null,
        };
      }
      setBounded(hub.draftOpenersByWsKey, wsKey, props.onCreateDraftTab as DraftTabOpener);
      if (Array.isArray(props.tabs)) {
        const rawPaneId = typeof props.paneId === "string" ? props.paneId : "";
        const resolvedPaneId =
          rawPaneId || hub.mainPaneIdByWsKey.get(wsKey) || hub.focusedPaneIdByWsKey.get(wsKey) || "";
        recordMobileSwitcherTabs(wsKey, resolvedPaneId, props.tabs);
        recordObservedDraftTabs(wsKey, props.tabs);
        recordObservedTerminalTabs(hub, wsKey, props.tabs);
      }
      flushPendingIfMatched(hub, wsKey);
    }
  }

  // 2. WorkspaceScreen launcher host:
  // - Paseo <0.23 passes `{ workspaceKey, tabIds, launcher }` together.
  // - Paseo 0.23.0+ renders `<WorkspaceComposerEditingSessionsProvider workspaceKey tabIds><NewTabLauncherProvider value={launcher} /></...>`.
  if (
    typeof props.workspaceKey === "string" &&
    props.workspaceKey.length > 0 &&
    Array.isArray(props.tabIds)
  ) {
    let resolvedLauncher: WorkspaceLauncherLike | null = null;
    if (isWorkspaceLauncher(props.launcher)) {
      resolvedLauncher = props.launcher;
    } else if (isValidElement(props.children)) {
      const childValue = asRecord(props.children.props)?.value;
      if (isWorkspaceLauncher(childValue)) {
        resolvedLauncher = childValue;
      }
    }
    if (resolvedLauncher) {
      recordObservedWorkspaceKey(hub, props.workspaceKey);
      const hadLauncher = hub.launchersByWsKey.has(props.workspaceKey);
      setBounded(hub.launchersByWsKey, props.workspaceKey, resolvedLauncher);
      hub.lastLauncher = resolvedLauncher;
      flushPendingIfMatched(hub, props.workspaceKey);
      if (!hadLauncher) notifyLauncherReady(hub, props.workspaceKey);
      return;
    }
  }

  // 2b. WorkspacePanelSurface (Paseo 0.23.0+): carries launcher + uiTabs.
  if (isWorkspaceLauncher(props.launcher) && Array.isArray(props.uiTabs)) {
    hub.lastLauncher = props.launcher;
  }

  // 3. WorkspaceTabDragScope: carries atomic onReorderTabsInPane(paneId, tabIds), layout, and uiTabs.
  if (typeof props.onReorderTabsInPane === "function" && props.workspace) {
    const wsKey = extractWorkspaceKey(props.workspace);
    if (wsKey) {
      recordObservedWorkspaceKey(hub, wsKey);
      const layoutObj = asRecord(props.layout);
      if (layoutObj && typeof layoutObj.focusedPaneId === "string" && layoutObj.focusedPaneId) {
        setBounded(hub.focusedPaneIdByWsKey, wsKey, layoutObj.focusedPaneId);
      }
      if (Array.isArray(props.uiTabs)) {
        recordObservedDraftTabs(wsKey, props.uiTabs);
        recordObservedTerminalTabs(hub, wsKey, props.uiTabs);
      }
      const wasTracked = hub.paneReorderersByWsKey.has(wsKey);
      setBounded(hub.paneReorderersByWsKey, wsKey, props.onReorderTabsInPane as PaneTabReorderer);
      if (!wasTracked) notifyReordererReady(hub, wsKey);
    }
  }

  // 4. WorkspaceDesktopTabsRow: carries pane-scoped onReorderTabs(tabs) fallback + main paneId.
  if (
    typeof props.onReorderTabs === "function" &&
    typeof props.paneId === "string" &&
    props.paneId.length > 0 &&
    props.workspace
  ) {
    const wsKey = extractWorkspaceKey(props.workspace);
    if (wsKey) {
      recordObservedWorkspaceKey(hub, wsKey);
      if (props.host !== "explorer") {
        setBounded(hub.mainPaneIdByWsKey, wsKey, props.paneId);
      }
      if (Array.isArray(props.tabs)) {
        recordObservedTerminalTabs(hub, wsKey, props.tabs);
      }
      const compositeKey = `${wsKey}\u0000${props.paneId}`;
      const wasTracked = hub.desktopRowReorderersByPaneKey.has(compositeKey);
      setBounded(
        hub.desktopRowReorderersByPaneKey,
        compositeKey,
        props.onReorderTabs as DesktopTabRowReorderer,
      );
      if (!wasTracked) notifyReordererReady(hub, wsKey);
    }
  }

  // 5. NewTabLauncherProvider: captures active workspace launcher even without workspaceKey prop.
  if ("value" in props && isWorkspaceLauncher(props.value)) {
    hub.lastLauncher = props.value;
  }
}

function isWorkspaceTabSwitcherFooter(node: unknown, depth = 0): boolean {
  if (depth > 2 || !node) return false;
  if (Array.isArray(node)) {
    return node.some((child) => isWorkspaceTabSwitcherFooter(child, depth + 1));
  }
  if (!isValidElement(node)) return false;
  const props = asRecord(node.props);
  if (!props) return false;
  if (props.testID === "workspace-tab-switcher-new-agent") return true;
  return isWorkspaceTabSwitcherFooter(props.children, depth + 1);
}

function containsWorkspaceTabSwitcherFooter(node: unknown, depth = 0): boolean {
  if (depth > 3 || !node) return false;
  if (Array.isArray(node)) {
    return node.some((child) => containsWorkspaceTabSwitcherFooter(child, depth + 1));
  }
  if (!isValidElement(node)) return false;
  const props = asRecord(node.props);
  if (!props) return false;
  if (props.footer && isWorkspaceTabSwitcherFooter(props.footer)) return true;
  return containsWorkspaceTabSwitcherFooter(props.children, depth + 1);
}

function containsWorkspaceTabMenuSheet(node: unknown, depth = 0): boolean {
  if (depth > 2 || !node) return false;
  if (Array.isArray(node)) {
    return node.some((child) => containsWorkspaceTabMenuSheet(child, depth + 1));
  }
  if (!isValidElement(node)) return false;
  const props = asRecord(node.props);
  if (!props) return false;
  if (typeof props.testID === "string" && props.testID.startsWith("workspace-tab-menu-")) {
    return true;
  }
  return containsWorkspaceTabMenuSheet(props.children, depth + 1);
}

/**
 * Enhances Paseo's mobile Workspace tabs sheet ONLY on touch devices (never on macOS/desktop):
 * adds a vertical drag handle symbol beside `...` on each tab row, disables content-panning dismiss
 * on the Workspace tabs sheet and its per-tab action menu sheet (top handle & backdrop still dismiss),
 * and locks sheet scrolling strictly while a tab drag handle is held.
 */
function enhanceMobileNativeTabElement(
  orig: JsxFn,
  type: unknown,
  props: Record<string, unknown>,
  key: unknown,
): unknown | null {
  if (!isTouchDevice()) return null;

  // A. WorkspaceTabOptionRow inside MobileWorkspaceTabSwitcher.
  if (
    props.presentation &&
    typeof props.presentation === "object" &&
    isValidElement(props.trailingAccessory)
  ) {
    const accProps = asRecord(props.trailingAccessory.props);
    const menuTestIDBase = accProps?.menuTestIDBase;
    if (
      typeof menuTestIDBase === "string" &&
      menuTestIDBase.startsWith("workspace-tab-menu-")
    ) {
      const tabId = menuTestIDBase.slice("workspace-tab-menu-".length);
      const meta = lookupMobileSwitcherTab(tabId);
      if (meta) {
        const enhancedProps: Record<string, unknown> = {
          ...props,
          trailingAccessory: createElement(MobileNativeTabTrailing, {
            wsKey: meta.wsKey,
            paneId: meta.paneId,
            tabId,
            itemKey: meta.itemKey,
            originalAccessory: props.trailingAccessory,
          }),
        };
        const rowEl = orig(type, enhancedProps, undefined);
        return createElement(
          MobileNativeTabRowWrapper,
          {
            ...(key !== undefined ? { key: key as string | number } : {}),
            wsKey: meta.wsKey,
            paneId: meta.paneId,
            tabId,
            children: rowEl as ReactElement,
          },
        );
      }
    }
  }

  // A2. Mobile Workspace tabs footer (`[New agent] [New terminal]`): append a compact "Browser" button
  // so mobile users can open a new Mac-backed browser tab directly from the topbar tab switcher.
  if (
    Array.isArray(props.children) &&
    props.children.length === 2 &&
    isValidElement(props.children[0]) &&
    isValidElement(props.children[1])
  ) {
    const c0 = asRecord(props.children[0].props);
    const c1 = asRecord(props.children[1].props);
    if (
      c0?.testID === "workspace-tab-switcher-new-agent" &&
      c1?.testID === "workspace-tab-switcher-new-terminal" &&
      isReactComponentType(props.children[0].type)
    ) {
      const browserBtn = createElement(MobileNewBrowserFooterButton, {
        key: "sidebarly-new-browser-footer",
        ButtonComponent: props.children[0].type,
        buttonStyle: c0.style,
      });
      const compactBtn0 = cloneElement(props.children[0] as ReactElement<Record<string, unknown>>, {
        style: [c0.style, { paddingHorizontal: 10 }],
        children: "Agent",
      });
      const compactBtn1 = cloneElement(props.children[1] as ReactElement<Record<string, unknown>>, {
        style: [c1.style, { paddingHorizontal: 10 }],
        children: "Terminal",
      });
      return orig(
        type,
        {
          ...props,
          style: [props.style, { paddingHorizontal: 14, gap: 8 }],
          children: [compactBtn0, compactBtn1, browserBtn],
        },
        key,
      );
    }
  }

  // B. Combobox mobile sheet body container hosting BottomSheetScrollView for Workspace tabs.
  if (
    props.footer &&
    isWorkspaceTabSwitcherFooter(props.footer) &&
    Array.isArray(props.children) &&
    props.children.length >= 2 &&
    isValidElement(props.children[1])
  ) {
    const nextChildren = [...props.children];
    nextChildren[1] = createElement(MobileTabSheetScrollLock, {
      scrollElement: props.children[1] as ReactElement<Record<string, unknown>>,
    });
    return orig(type, { ...props, children: nextChildren }, key);
  }

  // C. IsolatedBottomSheetModal hosting Workspace tabs: disable body pan-down so downward drags
  // on tab handles never pull down or dismiss the sheet (handle bar and backdrop tap still dismiss).
  if (
    props.enablePanDownToClose === true &&
    Array.isArray(props.snapPoints) &&
    props.enableContentPanningGesture === undefined &&
    containsWorkspaceTabSwitcherFooter(props.children)
  ) {
    return orig(type, { ...props, enableContentPanningGesture: false }, key);
  }

  // D. IsolatedBottomSheetModal hosting a mobile workspace tab action menu (`workspace-tab-menu-*`):
  // disable body content panning so BottomSheetDraggableView's zero-threshold Gesture.Pan() on
  // Android never cancels RN Pressable taps on "Close" or other menu items (handle bar & backdrop
  // still dismiss, and dynamic sizing + scrolling stay unlocked).
  if (
    props.enablePanDownToClose === true &&
    props.enableContentPanningGesture === true &&
    containsWorkspaceTabMenuSheet(props.children)
  ) {
    return orig(type, { ...props, enableContentPanningGesture: false }, key);
  }

  return null;
}

function claimLegacyWorkspaceLauncherPatches(
  runtime: MutableJsxRuntime,
  sentinels: Map<symbol, LegacyPatchedRuntimeState>,
): void {
  for (const prevKey of PREV_PATCH_STATE_KEYS) {
    const current = runtime[prevKey] as LegacyPatchedRuntimeState | undefined;
    if (current?.__sidebarlyInertSentinel) {
      if (!sentinels.has(prevKey)) {
        current.refCount += 1;
        sentinels.set(prevKey, current);
      }
      continue;
    }
    // Deactivate any already-installed legacy wrapper without rewinding jsx-runtime so sibling plugins stay intact.
    if (current && typeof current.refCount === "number") {
      current.refCount = 0;
    }
    // Occupy the legacy slot with an inert sentinel so older remote hosts connecting AFTER us
    // skip installing a duplicate wrapper on top of v5, and never unwind shared state on unmount.
    const sentinel: LegacyPatchedRuntimeState = {
      origJsx: INERT_JSX_SENTINEL,
      origJsxs: INERT_JSX_SENTINEL,
      wrappedJsx: INERT_JSX_SENTINEL,
      wrappedJsxs: INERT_JSX_SENTINEL,
      refCount: 1,
      __sidebarlyInertSentinel: true,
    };
    runtime[prevKey] = sentinel;
    sentinels.set(prevKey, sentinel);
  }
}

function releaseLegacyWorkspaceLauncherPatches(
  runtime: MutableJsxRuntime,
  sentinels: Map<symbol, LegacyPatchedRuntimeState>,
): void {
  for (const [prevKey, sentinel] of sentinels) {
    sentinel.refCount = Math.max(0, sentinel.refCount - 1);
    if (sentinel.refCount === 0 && runtime[prevKey] === sentinel) {
      delete runtime[prevKey];
    }
  }
  sentinels.clear();
}

/**
 * Passively observes Paseo's native workspace launcher props via react/jsx-runtime so
 * clicking Agent or Browser from Sidebarly's workspace + menu works on iOS, Android, Desktop, and Web.
 */
export function installWorkspaceLauncher(client?: PluginClientContext): () => void {
  setMobileNativeReorderExecutor(tryReorderWorkspacePaneTabs);
  const hub = getLauncherHub();
  if (client) {
    hub.client = client;
    void client.paseo.hosts
      .list()
      .then((directory) => {
        hub.ownHostId = directory.self.serverId;
      })
      .catch(() => undefined);
  }

  const stopConfirmBypass = installTerminalConfirmBypass(isRemoteCloseConfirmBypassActive);
  const stopNativeAlertBypass = installNativeTerminalAlertBypass();
  const stopDomCloseInterceptor = installTerminalTabCloseDomInterceptor((terminalId) => {
    const target = hub.terminalByTerminalId.get(terminalId) ?? {
      tabId: "",
      serverId: "",
      workspaceId: "",
      terminalId,
    };
    return tryKillTerminalTabImmediately(hub, target);
  });
  const stopDomUsageSync = installCompactUsageDomSync(
    () => hub.sidebarThemeColors,
    () => hub.lastOpenUsage,
  );

  const stopBase = () => {
    stopDomUsageSync();
    stopDomCloseInterceptor();
    stopNativeAlertBypass();
    stopConfirmBypass();
  };

  const runtime = resolveMutableJsxRuntime();
  if (!runtime) {
    return stopBase;
  }

  const handler: WorkspaceLauncherPatchHandler = (orig, origJsx, origJsxs, type, props, key) => {
    observePaseoWorkspaceProps(hub, props);
    const compactUsage = enhanceCompactSidebarUsage(
      hub,
      orig,
      origJsx,
      origJsxs,
      type,
      props,
      key,
    );
    if (compactUsage !== null) return compactUsage;
    const browserCopyMenu = enhanceBrowserTabCopyIdMenu(hub, orig, origJsx, type, props, key);
    if (browserCopyMenu !== null) return browserCopyMenu;
    const termClose = enhanceDesktopTerminalTabClose(hub, orig, origJsx, type, props, key);
    if (termClose !== null) return termClose;
    const enhanced = enhanceMobileNativeTabElement(orig, type, props, key);
    if (enhanced !== null) return enhanced;
    return orig(type, props, key);
  };

  const existing = runtime[PATCH_STATE_KEY] as PatchedRuntimeState | undefined;
  if (existing && Array.isArray(existing.handlers)) {
    const id = existing.nextId++;
    existing.handlers.push({ id, fn: handler });
    existing.active = true;
    claimLegacyWorkspaceLauncherPatches(runtime, existing.legacySentinels);
    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      stopBase();
      clearPendingWorkspaceNewTabLaunch();
      existing.handlers = existing.handlers.filter((h) => h.id !== id);
      existing.active = existing.handlers.length > 0;
      if (!existing.active && runtime[PATCH_STATE_KEY] === existing) {
        setMobileNativeReorderExecutor(null);
        releaseLegacyWorkspaceLauncherPatches(runtime, existing.legacySentinels);
        // Only unwrap if no newer plugin patched on top; otherwise stay a dormant pass-through slot.
        if (runtime.jsx === existing.wrappedJsx && runtime.jsxs === existing.wrappedJsxs) {
          runtime.jsx = existing.origJsx;
          runtime.jsxs = existing.origJsxs;
          delete runtime[PATCH_STATE_KEY];
        }
      }
    };
  }

  const origJsx = runtime.jsx;
  const origJsxs = runtime.jsxs;

  const state: PatchedRuntimeState = {
    origJsx,
    origJsxs,
    wrappedJsx: origJsx,
    wrappedJsxs: origJsxs,
    active: true,
    nextId: 2,
    handlers: [{ id: 1, fn: handler }],
    legacySentinels: new Map(),
  };

  const wrapCall = (orig: JsxFn): JsxFn =>
    function sidebarlyLauncherJsx(
      type: unknown,
      props: Record<string, unknown>,
      key?: unknown,
    ): unknown {
      if (state.active && state.handlers.length > 0 && props && typeof props === "object") {
        const activeHandler = state.handlers[state.handlers.length - 1]!.fn;
        return activeHandler(orig, origJsx, origJsxs, type, props, key);
      }
      return orig(type, props, key);
    };

  state.wrappedJsx = wrapCall(origJsx);
  state.wrappedJsxs = wrapCall(origJsxs);

  try {
    runtime.jsx = state.wrappedJsx;
    runtime.jsxs = state.wrappedJsxs;
    runtime[PATCH_STATE_KEY] = state;
    claimLegacyWorkspaceLauncherPatches(runtime, state.legacySentinels);
  } catch {
    runtime.jsx = origJsx;
    runtime.jsxs = origJsxs;
    stopBase();
    return () => {};
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    stopBase();
    clearPendingWorkspaceNewTabLaunch();
    state.handlers = state.handlers.filter((h) => h.id !== 1);
    state.active = state.handlers.length > 0;
    if (!state.active && runtime[PATCH_STATE_KEY] === state) {
      setMobileNativeReorderExecutor(null);
      releaseLegacyWorkspaceLauncherPatches(runtime, state.legacySentinels);
      // Only unwrap if no newer plugin patched on top; otherwise stay a dormant pass-through slot.
      if (runtime.jsx === state.wrappedJsx && runtime.jsxs === state.wrappedJsxs) {
        runtime.jsx = state.origJsx;
        runtime.jsxs = state.origJsxs;
        delete runtime[PATCH_STATE_KEY];
      }
    }
  };
}
