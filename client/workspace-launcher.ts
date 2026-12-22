import { createElement, isValidElement, type ReactElement } from "react";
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
  launch(selection: { kind: "agent" | "browser" }, destination: { kind: "open" }): void;
  showBrowser: boolean;
  terminalDisabled: boolean;
}

type DraftTabOpener = (options?: { paneId?: string }) => void;
type PaneTabReorderer = (paneId: string, tabIds: string[]) => void;
type DesktopTabRowReorderer = (tabs: readonly { readonly tabId: string }[]) => void;

interface PendingLaunch {
  readonly wsKey: string;
  readonly kind: WorkspaceNewTabKind;
  readonly expiresAt: number;
  readonly onClaimed?: () => void;
}

interface LauncherHubState {
  readonly launchersByWsKey: Map<string, WorkspaceLauncherLike>;
  readonly draftOpenersByWsKey: Map<string, DraftTabOpener>;
  readonly paneReorderersByWsKey: Map<string, PaneTabReorderer>;
  readonly desktopRowReorderersByPaneKey: Map<string, DesktopTabRowReorderer>;
  readonly focusedPaneIdByWsKey: Map<string, string>;
  readonly reordererReadyListeners: Set<(wsKey: string) => void>;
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
  const existing = g[HUB_STATE_KEY] as LauncherHubState | undefined;
  if (existing) return existing;
  const created: LauncherHubState = {
    launchersByWsKey: new Map(),
    draftOpenersByWsKey: new Map(),
    paneReorderersByWsKey: new Map(),
    desktopRowReorderersByPaneKey: new Map(),
    focusedPaneIdByWsKey: new Map(),
    reordererReadyListeners: new Set(),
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
  const resolvedPaneId =
    (paneId && paneId !== "main" ? paneId : "") ||
    hub.focusedPaneIdByWsKey.get(normalizedKey) ||
    hub.focusedPaneIdByWsKey.get(wsKey) ||
    paneId;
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
 * Invokes Paseo's native draft Agent or Browser tab opener for a workspace on Desktop, Web, iOS, and Android.
 */
export function tryLaunchWorkspaceNewTab(
  wsKey: string,
  kind: WorkspaceNewTabKind,
  options?: { readonly allowActiveFallback?: boolean },
): boolean {
  const hub = getLauncherHub();
  const normalizedKey = toInternalWorkspaceKey(wsKey);
  if (kind === "agent") {
    const opener =
      hub.draftOpenersByWsKey.get(normalizedKey) ?? hub.draftOpenersByWsKey.get(wsKey);
    if (opener) {
      try {
        opener({});
        return true;
      } catch {
        // Fall through to launcher.launch below.
      }
    }
    const launcher =
      hub.launchersByWsKey.get(normalizedKey) ??
      hub.launchersByWsKey.get(wsKey) ??
      (options?.allowActiveFallback ? hub.lastLauncher : null);
    if (launcher) {
      try {
        launcher.launch({ kind: "agent" }, { kind: "open" });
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
    launcher.launch({ kind: "browser" }, { kind: "open" });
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
): void {
  clearPendingWorkspaceNewTabLaunch();
  const hub = getLauncherHub();
  hub.pending = {
    wsKey: toInternalWorkspaceKey(wsKey),
    kind,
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
    tryLaunchWorkspaceNewTab(pending.wsKey, pending.kind, { allowActiveFallback: false });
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
      setBounded(hub.draftOpenersByWsKey, wsKey, props.onCreateDraftTab as DraftTabOpener);
      if (Array.isArray(props.tabs)) {
        const rawPaneId = typeof props.paneId === "string" ? props.paneId : "";
        const resolvedPaneId = rawPaneId || hub.focusedPaneIdByWsKey.get(wsKey) || "";
        recordMobileSwitcherTabs(wsKey, resolvedPaneId, props.tabs);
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
    setBounded(hub.launchersByWsKey, props.workspaceKey, props.launcher);
    hub.lastLauncher = props.launcher;
    flushPendingIfMatched(hub, props.workspaceKey);
    return;
  }

  // 3. WorkspaceTabDragScope: carries atomic onReorderTabsInPane(paneId, tabIds) + layout.focusedPaneId.
  if (typeof props.onReorderTabsInPane === "function" && props.workspace) {
    const wsKey = extractWorkspaceKey(props.workspace);
    if (wsKey) {
      const layoutObj = asRecord(props.layout);
      if (layoutObj && typeof layoutObj.focusedPaneId === "string" && layoutObj.focusedPaneId) {
        setBounded(hub.focusedPaneIdByWsKey, wsKey, layoutObj.focusedPaneId);
      }
      const wasTracked = hub.paneReorderersByWsKey.has(wsKey);
      setBounded(hub.paneReorderersByWsKey, wsKey, props.onReorderTabsInPane as PaneTabReorderer);
      if (!wasTracked) notifyReordererReady(hub, wsKey);
    }
  }

  // 4. WorkspaceDesktopTabsRow: carries pane-scoped onReorderTabs(tabs) fallback.
  if (
    typeof props.onReorderTabs === "function" &&
    typeof props.paneId === "string" &&
    props.paneId.length > 0 &&
    props.workspace
  ) {
    const wsKey = extractWorkspaceKey(props.workspace);
    if (wsKey) {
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
