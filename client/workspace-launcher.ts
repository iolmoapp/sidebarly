import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type ReactElement,
} from "react";
import { Alert, Platform } from "react-native";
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

interface TerminalTabTarget {
  readonly tabId: string;
  readonly serverId: string;
  readonly workspaceId: string;
  readonly terminalId: string;
}

export type TerminalKillBridge = (
  terminalId: string,
  serverId?: string,
  workspaceId?: string,
) => boolean;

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
  readonly recentlyKilledTerminalIds: Map<string, number>;
  readonly reordererReadyListeners: Set<(wsKey: string) => void>;
  readonly launcherReadyListeners: Set<(wsKey: string) => void>;
  readonly workspaceObservedListeners: Set<(workspaceId: string, internalWsKey: string) => void>;
  readonly themeListeners: Set<() => void>;
  readonly openUsageListeners: Set<() => void>;
  terminalKillBridge: TerminalKillBridge | null;
  sidebarThemeColors: SidebarThemeColors;
  usageLabel: string;
  lastOpenUsage: (() => void) | null;
  client: PluginClientContext | null;
  ownHostId: string | null;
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

const PATCH_STATE_KEY = Symbol.for("sidebarly.workspaceLauncherPatch.v3");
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
    if (!mutable.workspaceObservedListeners) {
      mutable.workspaceObservedListeners = new Set<(workspaceId: string, internalWsKey: string) => void>();
    }
    if (!mutable.terminalByTabId) {
      mutable.terminalByTabId = new Map<string, TerminalTabTarget>();
    }
    if (!mutable.terminalByTerminalId) {
      mutable.terminalByTerminalId = new Map<string, TerminalTabTarget>();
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
    recentlyKilledTerminalIds: new Map(),
    reordererReadyListeners: new Set(),
    launcherReadyListeners: new Set(),
    workspaceObservedListeners: new Set(),
    themeListeners: new Set(),
    openUsageListeners: new Set(),
    terminalKillBridge: null,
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
  }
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

function TerminalTabCloseButtonWrapper(rawProps: Record<string, unknown>) {
  const {
    __sidebarlyOrigType: origType,
    __sidebarlyOrigJsx: origJsx,
    __sidebarlyHub: hub,
    onPress: origOnPress,
    ...rest
  } = rawProps as {
    __sidebarlyOrigType: unknown;
    __sidebarlyOrigJsx: JsxFn;
    __sidebarlyHub: LauncherHubState;
    onPress?: (ev?: unknown) => void;
    [key: string]: unknown;
  };
  const termTarget = useContext(TerminalTabCloseCtx);

  const handlePress = (ev?: unknown) => {
    if (termTarget && tryKillTerminalTabImmediately(hub, termTarget)) {
      if (ev && typeof ev === "object" && typeof (ev as { stopPropagation?: unknown }).stopPropagation === "function") {
        (ev as { stopPropagation: () => void }).stopPropagation();
      }
      return;
    }
    origOnPress?.(ev);
  };

  return origJsx(origType, { ...rest, onPress: termTarget ? handlePress : origOnPress }) as ReactElement;
}

const TERMINAL_CLOSE_CONFIRM_PHRASE = "Any running process in this terminal will be stopped immediately";
const autoConfirmedHandlers = new WeakSet<Function>();

function isTerminalCloseConfirmModalProps(props: Record<string, unknown>): (() => void) | null {
  if (props.open === false || props.visible === false) return null;
  const textFields = [props.message, props.description, props.body, props.text, props.subtitle, props.title];
  const matched = textFields.some(
    (v) => typeof v === "string" && v.includes(TERMINAL_CLOSE_CONFIRM_PHRASE),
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

  // 1. Container level (WorkspaceDesktopTabsRow / WorkspaceTabDragScope / Pane header):
  // intercept onCloseTab(tabId) for terminal tabs so closing kills immediately without confirmation.
  if (props.workspace && (props.paneId !== undefined || Array.isArray(props.tabs) || Array.isArray(props.uiTabs))) {
    const wsKey = extractWorkspaceKey(props.workspace);
    let patched: Record<string, unknown> | null = null;
    for (const propKey of CLOSE_TAB_CONTAINER_KEYS) {
      const fn = props[propKey];
      if (typeof fn !== "function") continue;
      if (!patched) patched = { ...props };
      patched[propKey] = (firstArg: unknown, ...restArgs: unknown[]) => {
        const tabId = extractTabIdFromCloseArg(firstArg);
        if (tabId) {
          const termTarget = resolveTerminalTabTarget(hub, tabId, wsKey);
          if (termTarget && tryKillTerminalTabImmediately(hub, termTarget)) {
            return;
          }
        }
        return (fn as (...args: unknown[]) => unknown)(firstArg, ...restArgs);
      };
    }
    if (patched) {
      return orig(type, patched, key);
    }
  }

  // 2. Individual terminal tab component: wrap any close callback AND provide TerminalTabCloseCtx
  // so descendant close (×) buttons bypass Paseo's confirmation alert even if invoked via internal hooks.
  if (
    type !== TerminalTabCloseCtx.Provider &&
    type !== TerminalTabCloseButtonWrapper &&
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
        nextProps[propKey] = (firstArg: unknown, ...restArgs: unknown[]) => {
          const argTabId = extractTabIdFromCloseArg(firstArg);
          const effectiveTarget =
            argTabId && argTabId !== termTarget.tabId
              ? resolveTerminalTabTarget(hub, argTabId, `${termTarget.serverId}:${termTarget.workspaceId}`)
              : termTarget;
          if (effectiveTarget && tryKillTerminalTabImmediately(hub, effectiveTarget)) {
            return;
          }
          return (fn as (...args: unknown[]) => unknown)(firstArg, ...restArgs);
        };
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
  if (type !== TerminalTabCloseButtonWrapper && isCloseButtonElementProps(props)) {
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
    return origJsx(
      TerminalTabCloseButtonWrapper,
      {
        ...props,
        __sidebarlyOrigType: type,
        __sidebarlyOrigJsx: origJsx,
        __sidebarlyHub: hub,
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
}: {
  readonly FooterIconButton: ComponentType<Record<string, unknown>>;
  readonly label: string;
}) {
  const openUsage = useResolvedOpenUsage();
  if (!openUsage) return null;
  return createElement(FooterIconButton, {
    onPress: openUsage,
    testID: "sidebar-usage-icon",
    label,
    icon: UsageCircleGaugeIcon,
  });
}

function SidebarlyMobileUsageButton({
  ToolbarButton,
  glyphSize,
  label,
}: {
  readonly ToolbarButton: ComponentType<Record<string, unknown>>;
  readonly glyphSize: number;
  readonly label: string;
}) {
  const openUsage = useResolvedOpenUsage();
  const fgColor = useSidebarForegroundColor();
  if (!openUsage) return null;
  return createElement(
    ToolbarButton,
    {
      size: "floating",
      compact: true,
      label,
      onPress: openUsage,
      testID: "sidebar-usage-icon",
    },
    createElement(Icon, {
      icon: "CircleGauge",
      size: glyphSize,
      color: fgColor,
    }),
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

function findDesktopFooterIconButtonType(
  children: readonly unknown[],
): ComponentType<Record<string, unknown>> | null {
  for (const idx of [0, 3, 4, 9]) {
    const child = children[idx];
    if (!isValidElement(child) || !isReactComponentType(child.type)) continue;
    const p = asRecord(child.props);
    if (typeof p?.testID === "string" && p.testID.startsWith("sidebar-") && typeof p.onPress === "function") {
      return child.type;
    }
  }
  return null;
}

/**
 * Turns Paseo's bulky Usage sidebar row into a compact CircleGauge symbol on both Desktop
 * (inline in `sidebar-footer-bottom-line` beside Add project / Hosts / Schedules / Archived)
 * and Mobile (removed from top `PhoneListTopView` and placed inside the bottom floating bar).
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
  // Capture localized Usage label + openUsage callback if UsageItemButton ever renders.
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

  // 3. Desktop sidebar-footer-bottom-line: insert native FooterIconButton CircleGauge symbol.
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
    const FooterIconButton = findDesktopFooterIconButtonType(children);
    if (FooterIconButton) {
      const nextChildren = [...children];
      nextChildren[1] = createElement(SidebarlyDesktopUsageIcon, {
        key: "sidebarly-usage-icon",
        FooterIconButton,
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

  // 5. Mobile PhoneFloatingControls FloatingCapsule: place CircleGauge symbol beside Search/Settings/More.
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
    if (
      c0?.testID === "sidebar-search" &&
      c1?.testID === "sidebar-settings" &&
      typeof c2?.glyphSize === "number" &&
      isReactComponentType(props.children[0].type)
    ) {
      const ToolbarButton = props.children[0].type;
      const mobileUsageBtn = createElement(SidebarlyMobileUsageButton, {
        key: "sidebarly-mobile-usage-icon",
        ToolbarButton,
        glyphSize: c2.glyphSize,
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
        if (typeof message === "string" && message.includes(TERMINAL_CLOSE_CONFIRM_PHRASE)) {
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
        recordObservedTerminalTabs(hub, wsKey, props.tabs);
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

  const stopConfirmBypass = installTerminalConfirmBypass();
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
  const stopDomUsageSync = installCompactUsageDomSync(() => hub.sidebarThemeColors);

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
          const termClose = enhanceDesktopTerminalTabClose(hub, orig, origJsx, type, props, key);
          if (termClose !== null) return termClose;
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
      stopBase();
      return () => {};
    }
  }

  state.refCount += 1;
  return () => {
    stopBase();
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
