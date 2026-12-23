import { createElement, isValidElement, type ReactElement } from "react";
import { Platform } from "react-native";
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
      | { kind: "target"; target: { kind: "draft"; draftId: string } },
    destination: { kind: "open"; paneId?: string },
  ): void;
  showBrowser: boolean;
  terminalDisabled: boolean;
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
  readonly reordererReadyListeners: Set<(wsKey: string) => void>;
  readonly launcherReadyListeners: Set<(wsKey: string) => void>;
  readonly workspaceObservedListeners: Set<(workspaceId: string, internalWsKey: string) => void>;
  lastLauncher: WorkspaceLauncherLike | null;
  pending: PendingLaunch | null;
  pendingTimer: ReturnType<typeof setTimeout> | null;
}

interface PatchedRuntimeState {
  readonly origJsx: JsxFn;
  readonly origJsxs: JsxFn;
  wrappedJsx: JsxFn;
  wrappedJsxs: JsxFn;
  refCount: number;
}

const PATCH_STATE_KEY = Symbol.for("sidebarly.workspaceLauncherPatch.v1");
const HUB_STATE_KEY = Symbol.for("sidebarly.workspaceLauncherHub.v4");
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
    if (!mutable.workspaceObservedListeners) {
      mutable.workspaceObservedListeners = new Set<(workspaceId: string, internalWsKey: string) => void>();
    }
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
    reordererReadyListeners: new Set(),
    launcherReadyListeners: new Set(),
    workspaceObservedListeners: new Set(),
    lastLauncher: null,
    pending: null,
    pendingTimer: null,
  };
  g[HUB_STATE_KEY] = created;
  return created;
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
      typeof rec.terminalDisabled === "boolean",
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

  const seenTabs = new Set<string>();
  for (const raw of rawTabs) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const tabId = typeof rec.tabId === "string" ? rec.tabId : null;
    const target = asRecord(rec.target);
    if (!tabId || !target || target.kind !== "draft") continue;
    const draftId = typeof target.draftId === "string" && target.draftId ? target.draftId : tabId;
    seenTabs.add(tabId);
    byTab.set(tabId, draftId);
    byDraft.set(draftId, tabId);
  }
  for (const [tabId, draftId] of [...byTab.entries()]) {
    if (!seenTabs.has(tabId)) {
      byTab.delete(tabId);
      if (byDraft.get(draftId) === tabId) byDraft.delete(draftId);
    }
  }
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
      setBounded(hub.draftOpenersByWsKey, wsKey, props.onCreateDraftTab as DraftTabOpener);
      if (Array.isArray(props.tabs)) {
        const rawPaneId = typeof props.paneId === "string" ? props.paneId : "";
        const resolvedPaneId =
          rawPaneId || hub.mainPaneIdByWsKey.get(wsKey) || hub.focusedPaneIdByWsKey.get(wsKey) || "";
        recordMobileSwitcherTabs(wsKey, resolvedPaneId, props.tabs);
        recordObservedDraftTabs(wsKey, props.tabs);
      }
      flushPendingIfMatched(hub, wsKey);
    }
  }

  // 2. WorkspaceScreen launcher host: carries workspaceKey + launcher.launch on every platform.
  if (
    typeof props.workspaceKey === "string" &&
    props.workspaceKey.length > 0 &&
    Array.isArray(props.tabIds) &&
    isWorkspaceLauncher(props.launcher)
  ) {
    recordObservedWorkspaceKey(hub, props.workspaceKey);
    const hadLauncher = hub.launchersByWsKey.has(props.workspaceKey);
    setBounded(hub.launchersByWsKey, props.workspaceKey, props.launcher);
    hub.lastLauncher = props.launcher;
    flushPendingIfMatched(hub, props.workspaceKey);
    if (!hadLauncher) notifyLauncherReady(hub, props.workspaceKey);
    return;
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

/**
 * Enhances Paseo's mobile Workspace tabs sheet ONLY on touch devices (never on macOS/desktop):
 * adds a vertical drag handle symbol beside `...` on each tab row, disables content-panning dismiss
 * on the Workspace tabs sheet (top handle & backdrop still dismiss), and locks sheet scrolling
 * strictly while a tab drag handle is held.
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

  return null;
}

/**
 * Passively observes Paseo's native workspace launcher props via react/jsx-runtime so
 * clicking Agent or Browser from Sidebarly's workspace + menu works on iOS, Android, Desktop, and Web.
 */
export function installWorkspaceLauncher(): () => void {
  setMobileNativeReorderExecutor(tryReorderWorkspacePaneTabs);
  const runtime = resolveMutableJsxRuntime();
  if (!runtime) return () => {};

  const hub = getLauncherHub();
  let state = runtime[PATCH_STATE_KEY] as PatchedRuntimeState | undefined;

  if (!state) {
    const origJsx = runtime.jsx;
    const origJsxs = runtime.jsxs;

    const nextState: PatchedRuntimeState = {
      origJsx,
      origJsxs,
      wrappedJsx: origJsx,
      wrappedJsxs: origJsxs,
      refCount: 0,
    };

    const wrapCall = (orig: JsxFn): JsxFn =>
      function sidebarlyLauncherJsx(
        type: unknown,
        props: Record<string, unknown>,
        key?: unknown,
      ): unknown {
        if (nextState.refCount > 0 && props && typeof props === "object") {
          observePaseoWorkspaceProps(hub, props);
          const enhanced = enhanceMobileNativeTabElement(orig, type, props, key);
          if (enhanced !== null) return enhanced;
        }
        return orig(type, props, key);
      };

    nextState.wrappedJsx = wrapCall(origJsx);
    nextState.wrappedJsxs = wrapCall(origJsxs);

    try {
      runtime.jsx = nextState.wrappedJsx;
      runtime.jsxs = nextState.wrappedJsxs;
      runtime[PATCH_STATE_KEY] = nextState;
      state = nextState;
    } catch {
      runtime.jsx = origJsx;
      runtime.jsxs = origJsxs;
      return () => {};
    }
  }

  state.refCount += 1;
  return () => {
    clearPendingWorkspaceNewTabLaunch();
    state!.refCount = Math.max(0, state!.refCount - 1);
    if (state!.refCount === 0 && runtime[PATCH_STATE_KEY] === state) {
      setMobileNativeReorderExecutor(null);
      // Only unwrap if no newer plugin patched on top; otherwise stay a zero-cost pass-through.
      if (runtime.jsx === state!.wrappedJsx) {
        runtime.jsx = state!.origJsx;
      }
      if (runtime.jsxs === state!.wrappedJsxs) {
        runtime.jsxs = state!.origJsxs;
      }
      delete runtime[PATCH_STATE_KEY];
    }
  };
}
