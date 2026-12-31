import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Linking, Platform, Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useActionHandler,
  useAgents,
  useHosts,
  usePaseo,
  useProjects,
  useRpc,
  useSubscription,
  useWorkspaces,
  type AgentRef,
  type PluginLayoutTab,
  type PluginSidebarViewProps,
  type PluginWorkspaceLayoutState,
  type ProjectRef,
  type TerminalRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import type { PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  Icon,
  ScrollView,
  Shortcut,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  maxIso,
  mergePromptTimestampMaps,
  resolveClientAgentLastActivityAt,
  sortRefsByLastUserInputDesc,
} from "../shared/activity";
import {
  archivedChangedSub,
  browserRemoteCommandRpc,
  deleteAgentRpc,
  deleteProjectRpc,
  deleteWorkspaceRpc,
  getNewTabMenuRpc,
  launchTerminalRpc,
  listArchivedRpc,
  pruneEmptyWorkspaceRpc,
  renameAgentRpc,
  renameTerminalRpc,
  renameWorkspaceRpc,
  restoreWorkspaceRpc,
  searchContentRpc,
  unarchiveAgentRpc,
  unarchiveWorkspaceSessionsRpc,
  type ArchivedSessionItem,
  type ArchivedWorkspaceItem,
  type NewTabMenuItem,
  type TerminalProfileItem,
} from "../shared/rpc";
import type { ManualTabPin, SortMode, WorkspaceManualTabPins } from "../shared/settings";
import {
  ConfirmActionModal,
  ContextMenuHost,
  RenameModal,
  type ConfirmDialogState,
  type ContextMenuItem,
  type ContextMenuState,
  type RenameDialogState,
} from "./context-menu";
import {
  FilterPopover,
  QuickControlsPopover,
  WorkspaceNewTabPopover,
  type FilterTypeMode,
  type PopoverAnchor,
  type QuickControlsAnchor,
} from "./quick-popover";
import {
  applyManualDragMove,
  computeSyncedOrder,
  sortTabItemsByRule,
  tabItemKeyForAgent,
  tabItemKeyForBrowser,
  tabItemKeyForDraft,
  tabItemKeyForTerminal,
  useWorkspaceTabSync,
  type SortableTabMeta,
} from "./tab-order";
import {
  EMPTY_TERMINALS,
  TerminalBridge,
  mergeHostTerminalMaps,
  type TerminalEntry,
  type WorkspaceTerminalMap,
} from "./terminal-store";
import { buildGeometry, buildPalette } from "./theme";
import { useSidebarHostBadges } from "./host-appearance";
import {
  ArchivedProjectHeaderRow,
  ArchivedSessionRow,
  ArchivedWorkspaceRow,
  BrowserRow,
  DraftTabRow,
  DropIndicator,
  ProjectHeaderRow,
  SectionHeaderRow,
  SessionRow,
  TerminalRow,
  WorkspaceGroupRow,
  urgencyRank,
  workspaceIndicatorToUrgency,
  type RowUrgency,
} from "./tree-rows";
import { useSidebarlyPrefs } from "./use-prefs";
import {
  notifyMobileTabPinBridgeUpdated,
  registerMobileTabPinBridge,
} from "./mobile-native-tabs";
import { resolveWorkspaceNewTabMenu, useLivePillsNewTabMenu } from "./pills-sync";
import { TouchDragHandle, TouchDragStore, isTouchDevice } from "./touch-drag";
import {
  isElectronDesktopRuntime,
  triggerWorkspaceNewTabShortcut,
  webDragContainerProps,
  webDragHandleProps,
  type SidebarDragVisualState,
} from "./web";
import {
  formatBrowserDefaultTitle,
  markBrowserTabClosedBySidebar,
  markBrowserTabLaunching,
  removeLocalBrowserTabOptimistic,
  renameBrowserTabRemote,
  useSyncedBrowserState,
  type BrowserTabEntry,
} from "./browser-sync";
import { REMOTE_BROWSER_PANEL_ID } from "./remote-browser-panel";
import {
  dismissPendingRemoteDraft,
  markPendingRemoteDraftFocus,
  openUnarchivedAgentUnpinned,
  usePendingRemoteDrafts,
} from "./cross-device-sync";
import {
  clearPendingWorkspaceNewTabLaunch,
  getDraftIdForTabId,
  hasPendingWorkspaceNewTabLaunch,
  queueWorkspaceNewTabLaunch,
  registerBrowserCopyIdBridge,
  registerBrowserLaunchBridge,
  registerBrowserRenameBridge,
  registerSidebarThemeColors,
  registerTerminalKillBridge,
  registerWorkspaceOpenBridge,
  tryLaunchWorkspaceNewTab,
} from "./workspace-launcher";
import {
  useFocusedTab,
  useSidebarlyHost,
  useWorkspaceDraftTabs,
  type DraftTabEntry,
} from "./workspace-layout";
import {
  clearChatSearch,
  requestChatSearchJump,
  setChatSearchTheme,
} from "./chat-search-nav";
import {
  fetchArchivedAcrossHosts,
  invokeSidebarlyRpcForHost,
  searchContentAcrossHosts,
  useSidebarlyHostRegistryVersion,
  type HostArchivedWorkspaceItem,
} from "./host-rpc";

const UNGROUPED_PROJECT_KEY = "__sidebarly_ungrouped__";
const UNGROUPED_KEY_PREFIX = `${UNGROUPED_PROJECT_KEY}:`;
function ungroupedKeyForHost(hostId: string): string {
  return hostId ? `${UNGROUPED_KEY_PREFIX}${hostId}` : UNGROUPED_PROJECT_KEY;
}
function isUngroupedProjectKey(key: string): boolean {
  return key === UNGROUPED_PROJECT_KEY || key.startsWith(UNGROUPED_KEY_PREFIX);
}
const PROMPT_SENTINEL = "{{{prompt}}}";

/** Matches Paseo's `resolveTerminalProfileLaunch(profile, "")` prompt-arg stripping. */
function cleanTerminalProfileArgs(args?: readonly string[]): string[] {
  return (args ?? []).flatMap((arg) => {
    if (arg === PROMPT_SENTINEL) return [];
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && arg.slice(eqIdx + 1) === PROMPT_SENTINEL) return [];
    const replaced = arg.split(PROMPT_SENTINEL).join("").trim();
    return replaced.length > 0 ? [replaced] : [];
  });
}
const PINNED_SECTION_KEY = "__sidebarly_pinned__";
const PROJECT_DRAG_SCOPE = "proj:root";
const KEY_SEP = "\u0000";
const EMPTY_TERM_ENTRIES: readonly TerminalEntry[] = [];
const EMPTY_DRAFT_ENTRIES: readonly DraftTabEntry[] = [];
const EMPTY_BROWSER_ENTRIES: readonly BrowserTabEntry[] = [];
const EMPTY_WS_PINS: WorkspaceManualTabPins = {};
const ARCHIVED_WS_PAGE_SIZE = 25;
const CONTENT_SEARCH_DEBOUNCE_MS = 200;

export const FOCUS_SEARCH_ACTION_ID = "focus-search";
export const SETTINGS_SCREEN_ID = "settings";

interface AgentMetaEntry extends SortableTabMeta {
  readonly ref: AgentRef;
  readonly workspaceKey: string;
  readonly parentAgentKey: string | null;
  readonly provider: string;
}

type UnifiedRow =
  | {
      readonly kind: "session";
      readonly itemKey: string;
      readonly ref: AgentRef;
      readonly depth: number;
      readonly canManualPin: boolean;
    }
  | {
      readonly kind: "terminal";
      readonly itemKey: string;
      readonly ref: TerminalRef;
      readonly depth: 2;
    }
  | {
      readonly kind: "draft";
      readonly itemKey: string;
      readonly draft: DraftTabEntry;
      readonly depth: 2;
    }
  | {
      readonly kind: "browser";
      readonly itemKey: string;
      readonly browser: BrowserTabEntry;
      readonly depth: 2;
    };

interface ArchivedSessionTreeEntry {
  readonly item: ArchivedSessionItem;
  readonly depth: number;
}

interface ArchivedProjectGroup {
  readonly groupKey: string;
  readonly hostId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectRootPath: string;
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly workspaces: readonly (HostArchivedWorkspaceItem & {
    readonly visibleSessions: readonly ArchivedSessionTreeEntry[];
  })[];
}

function getRealMainPaneTabs(state: PluginWorkspaceLayoutState): PluginLayoutTab[] {
  const mainTabIds = new Set<string>();
  let hasMainPane = false;
  for (const pane of state.panes) {
    if (pane.kind !== "main") continue;
    hasMainPane = true;
    for (const tabId of pane.tabIds) mainTabIds.add(tabId);
  }
  const mainTabs = hasMainPane
    ? state.tabs.filter((tab) => mainTabIds.has(tab.id))
    : state.tabs.filter((tab) => tab.paneId === null && tab.locations.includes("workspace"));
  // Ignore Paseo's automatic empty-pane placeholder tab.
  return mainTabs.filter((tab) => tab.panelId !== "paseo/new_tab");
}

function hasOtherOrDraftMainTab(state: PluginWorkspaceLayoutState): boolean {
  return getRealMainPaneTabs(state).some(
    (tab) => tab.panelId !== "paseo/agent" && tab.panelId !== "paseo/terminal",
  );
}

function toggleKeyInList(list: readonly string[], key: string): string[] {
  return list.includes(key) ? list.filter((item) => item !== key) : [...list, key];
}

function matchesAllWords(text: string, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const lower = text.toLowerCase();
  return words.every((word) => lower.includes(word));
}

function sortArchivedSessions(
  sessions: readonly ArchivedSessionItem[],
  mode: SortMode,
): ArchivedSessionItem[] {
  return [...sessions].sort((a, b) => {
    const aTitle = (a.title?.trim() || "Untitled session").toLowerCase();
    const bTitle = (b.title?.trim() || "Untitled session").toLowerCase();
    if (mode === "alpha-asc") {
      return aTitle.localeCompare(bTitle) || a.createdAt.localeCompare(b.createdAt);
    }
    if (mode === "alpha-desc") {
      return bTitle.localeCompare(aTitle) || b.createdAt.localeCompare(a.createdAt);
    }
    if (mode === "temporal-desc") {
      return (
        b.lastActivityAt.localeCompare(a.lastActivityAt) ||
        b.createdAt.localeCompare(a.createdAt) ||
        aTitle.localeCompare(bTitle)
      );
    }
    return (
      a.lastActivityAt.localeCompare(b.lastActivityAt) ||
      a.createdAt.localeCompare(b.createdAt) ||
      aTitle.localeCompare(bTitle)
    );
  });
}

function buildArchivedSessionTree(
  sessions: readonly ArchivedSessionItem[],
  mode: SortMode,
  filterIds: ReadonlySet<string> | null,
): ArchivedSessionTreeEntry[] {
  const sorted = sortArchivedSessions(sessions, mode);
  const allIds = new Set(sorted.map((s) => s.id));
  const parentById = new Map<string, string | null>();
  const childrenByParent = new Map<string, ArchivedSessionItem[]>();
  const roots: ArchivedSessionItem[] = [];

  for (const item of sorted) {
    parentById.set(item.id, item.parentAgentId);
    if (item.parentAgentId && allIds.has(item.parentAgentId)) {
      const list = childrenByParent.get(item.parentAgentId) ?? [];
      list.push(item);
      childrenByParent.set(item.parentAgentId, list);
    } else {
      roots.push(item);
    }
  }

  let visibleIds: Set<string> | null = null;
  if (filterIds !== null) {
    visibleIds = new Set<string>();
    for (const id of filterIds) {
      if (!allIds.has(id)) continue;
      let cursor: string | null = id;
      const guard = new Set<string>();
      while (cursor && allIds.has(cursor) && !guard.has(cursor)) {
        guard.add(cursor);
        visibleIds.add(cursor);
        cursor = parentById.get(cursor) ?? null;
      }
    }
  }

  const out: ArchivedSessionTreeEntry[] = [];
  const visited = new Set<string>();

  const walk = (list: readonly ArchivedSessionItem[], depth: number) => {
    for (const item of list) {
      if (visited.has(item.id)) continue;
      if (visibleIds !== null && !visibleIds.has(item.id)) continue;
      visited.add(item.id);
      out.push({ item, depth });
      const nested = childrenByParent.get(item.id);
      if (nested && nested.length > 0) walk(nested, depth + 1);
    }
  };

  walk(roots, 2);
  for (const item of sorted) {
    if (visited.has(item.id)) continue;
    if (visibleIds !== null && !visibleIds.has(item.id)) continue;
    visited.add(item.id);
    out.push({ item, depth: 2 });
  }
  return out;
}

export function SidebarlyView(view: PluginSidebarViewProps) {
  const { theme, layout, active, navigation, dismiss } = view;
  const paseo = usePaseo();
  const toast = useToast();
  const hosts = useHosts();
  const queryClient = useQueryClient();
  const { workspaceLayout, openScreen, openSettings } = useSidebarlyHost();
  const { settings, update } = useSidebarlyPrefs();

  const ownListArchived = useRpc(listArchivedRpc);
  const ownRenameAgent = useRpc(renameAgentRpc);
  const ownRenameTerminal = useRpc(renameTerminalRpc);
  const ownRenameWorkspace = useRpc(renameWorkspaceRpc);
  const ownRestoreWorkspace = useRpc(restoreWorkspaceRpc);
  const ownUnarchiveAgent = useRpc(unarchiveAgentRpc);
  const ownUnarchiveWorkspaceSessions = useRpc(unarchiveWorkspaceSessionsRpc);
  const ownDeleteAgent = useRpc(deleteAgentRpc);
  const ownPruneEmptyWorkspace = useRpc(pruneEmptyWorkspaceRpc);
  const ownDeleteWorkspace = useRpc(deleteWorkspaceRpc);
  const ownDeleteProject = useRpc(deleteProjectRpc);
  const ownSearchContent = useRpc(searchContentRpc);
  const getNewTabMenu = useRpc(getNewTabMenuRpc);
  const ownLaunchTerminal = useRpc(launchTerminalRpc);
  const browserRemoteCommand = useRpc(browserRemoteCommandRpc);
  const hostRegistryVersion = useSidebarlyHostRegistryVersion();
  const ownHostIdRef = useRef<string | null>(null);
  const hostLabelByIdRef = useRef<ReadonlyMap<string, string>>(new Map());

  const renameAgent = useCallback(
    (input: Parameters<typeof ownRenameAgent>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        renameAgentRpc,
        input,
        ownRenameAgent,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownRenameAgent],
  );
  const renameTerminal = useCallback(
    (input: Parameters<typeof ownRenameTerminal>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        renameTerminalRpc,
        input,
        ownRenameTerminal,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownRenameTerminal],
  );
  const renameWorkspace = useCallback(
    (input: Parameters<typeof ownRenameWorkspace>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        renameWorkspaceRpc,
        input,
        ownRenameWorkspace,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownRenameWorkspace],
  );
  const restoreWorkspace = useCallback(
    (input: Parameters<typeof ownRestoreWorkspace>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        restoreWorkspaceRpc,
        input,
        ownRestoreWorkspace,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownRestoreWorkspace],
  );
  const unarchiveAgent = useCallback(
    (input: Parameters<typeof ownUnarchiveAgent>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        unarchiveAgentRpc,
        input,
        ownUnarchiveAgent,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownUnarchiveAgent],
  );
  const unarchiveWorkspaceSessions = useCallback(
    (input: Parameters<typeof ownUnarchiveWorkspaceSessions>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        unarchiveWorkspaceSessionsRpc,
        input,
        ownUnarchiveWorkspaceSessions,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownUnarchiveWorkspaceSessions],
  );
  const deleteAgent = useCallback(
    (input: Parameters<typeof ownDeleteAgent>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        deleteAgentRpc,
        input,
        ownDeleteAgent,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownDeleteAgent],
  );
  const pruneEmptyWorkspace = useCallback(
    (input: Parameters<typeof ownPruneEmptyWorkspace>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        pruneEmptyWorkspaceRpc,
        input,
        ownPruneEmptyWorkspace,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownPruneEmptyWorkspace],
  );
  const deleteWorkspace = useCallback(
    (input: Parameters<typeof ownDeleteWorkspace>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        deleteWorkspaceRpc,
        input,
        ownDeleteWorkspace,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownDeleteWorkspace],
  );
  const deleteProject = useCallback(
    (input: Parameters<typeof ownDeleteProject>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        deleteProjectRpc,
        input,
        ownDeleteProject,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownDeleteProject],
  );
  const launchTerminal = useCallback(
    (input: Parameters<typeof ownLaunchTerminal>[0]) =>
      invokeSidebarlyRpcForHost(
        input.hostId,
        launchTerminalRpc,
        input,
        ownLaunchTerminal,
        ownHostIdRef.current,
        hostLabelByIdRef.current.get(input.hostId),
      ),
    [ownLaunchTerminal],
  );

  const p = useMemo(() => buildPalette(theme), [theme]);
  const g = useMemo(
    () => buildGeometry(theme, settings.density, layout.compact),
    [theme, settings.density, layout.compact],
  );

  const [searchText, setSearchText] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInputRef = useRef<NativeTextInput | null>(null);
  const trimmedQuery = searchText.trim();
  const query = trimmedQuery.toLowerCase();
  const queryWords = useMemo(() => query.split(/\s+/).filter(Boolean), [query]);
  const isSearching = queryWords.length > 0;

  useActionHandler(FOCUS_SEARCH_ACTION_ID, () => {
    if (!settings.showSearchBar) {
      update((cur) => ({ ...cur, showSearchBar: true }));
    }
    searchInputRef.current?.focus();
  });

  // Quick controls popover (search scope, include archived, 3-level sort, full settings).
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverAnchor, setPopoverAnchor] = useState<QuickControlsAnchor>({
    left: 24,
    bottom: 90,
  });
  const sortButtonRef = useRef<View | null>(null);

  const openQuickPopover = useCallback(() => {
    const node = sortButtonRef.current as
      | (View & {
          measureInWindow?(
            cb: (x: number, y: number, width: number, height: number) => void,
          ): void;
        })
      | null;
    if (node && typeof node.measureInWindow === "function") {
      node.measureInWindow((x, y, width, height) => {
        if (width > 0 || height > 0) {
          setPopoverAnchor({ left: x, bottom: y + height });
        }
        setPopoverOpen(true);
      });
    } else {
      setPopoverOpen(true);
    }
  }, []);

  // Search-bar filter popover (type, harnesses).
  const [filterType, setFilterType] = useState<FilterTypeMode>("all");
  const [filterProviders, setFilterProviders] = useState<ReadonlySet<string>>(() => new Set());
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [filterPopoverAnchor, setFilterPopoverAnchor] = useState<PopoverAnchor>({
    left: 24,
    bottom: 90,
  });
  const filterButtonRef = useRef<View | null>(null);
  const hasActiveFilters = filterType !== "all" || filterProviders.size > 0;

  const openFilterPopover = useCallback(() => {
    const node = filterButtonRef.current as
      | (View & {
          measureInWindow?(
            cb: (x: number, y: number, width: number, height: number) => void,
          ): void;
        })
      | null;
    if (node && typeof node.measureInWindow === "function") {
      node.measureInWindow((x, y, width, height) => {
        if (width > 0 || height > 0) {
          setFilterPopoverAnchor({ left: x, bottom: y + height });
        }
        setFilterPopoverOpen(true);
      });
    } else {
      setFilterPopoverOpen(true);
    }
  }, []);

  const toggleFilterProvider = useCallback((provider: string) => {
    setFilterProviders((prev) => {
      const next = new Set(prev);
      if (next.has(provider)) next.delete(provider);
      else next.add(provider);
      return next;
    });
  }, []);

  const clearAllFilters = useCallback(() => {
    setFilterType("all");
    setFilterProviders(new Set());
  }, []);

  // Active workspace "+" new-tab popover (follows Pills plugin newTabMenu settings).
  const [newTabMenuTarget, setNewTabMenuTarget] = useState<{
    readonly wsRef: WorkspaceRef;
    readonly title: string;
    readonly directory: string;
    readonly anchor: PopoverAnchor;
  } | null>(null);

  const newTabMenuQuery = useQuery({
    queryKey: ["sidebarly", "new-tab-menu"],
    queryFn: () => getNewTabMenu({}),
    staleTime: 0,
    retry: 1,
  });

  const livePillsNewTab = useLivePillsNewTabMenu(
    newTabMenuTarget?.wsRef.hostId ?? active.workspace?.hostId ?? undefined,
    newTabMenuTarget !== null,
  );
  const prevPillsSigRef = useRef<string | null>(null);
  useEffect(() => {
    const sig = livePillsNewTab?.signature ?? null;
    if (prevPillsSigRef.current !== null && sig !== prevPillsSigRef.current) {
      void queryClient.invalidateQueries({ queryKey: ["sidebarly", "new-tab-menu"] });
    }
    prevPillsSigRef.current = sig;
  }, [livePillsNewTab?.signature, queryClient]);

  const openWorkspaceNewTabMenu = useCallback(
    (
      wsRef: WorkspaceRef,
      anchor: PopoverAnchor,
      info: { title: string; directory: string },
    ) => {
      setNewTabMenuTarget({ wsRef, title: info.title, directory: info.directory, anchor });
      void newTabMenuQuery.refetch();
    },
    [newTabMenuQuery],
  );

  const openFullSettings = useCallback(() => {
    if (openScreen) {
      openScreen({ screenId: SETTINGS_SCREEN_ID });
    } else if (openSettings) {
      openSettings(SETTINGS_SCREEN_ID);
    }
  }, [openScreen, openSettings]);

  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [renameDialog, setRenameDialog] = useState<RenameDialogState | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [dragVisual, setDragVisual] = useState<SidebarDragVisualState | null>(null);
  const touchMode = isTouchDevice();
  const touchDragStoreRef = useRef<TouchDragStore | null>(null);
  if (!touchDragStoreRef.current) {
    touchDragStoreRef.current = new TouchDragStore();
  }
  const touchDragStore = touchDragStoreRef.current;
  const [expandedArchivedWs, setExpandedArchivedWs] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Per-host terminal storage fed by ErrorBoundary-isolated TerminalBridge.
  const hostAllTerminalsRef = useRef(new Map<string, WorkspaceTerminalMap>());
  const hostTitleMatchTermsRef = useRef(new Map<string, readonly string[]>());
  const [allTerminalsByWs, setAllTerminalsByWs] = useState<WorkspaceTerminalMap>(EMPTY_TERMINALS);
  const [terminalTitleMatchIds, setTerminalTitleMatchIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const handleHostTerminalUpdate = useCallback(
    (hostId: string, allMap: WorkspaceTerminalMap, titleMatchIds: readonly string[]) => {
      if (allMap.size === 0) hostAllTerminalsRef.current.delete(hostId);
      else hostAllTerminalsRef.current.set(hostId, allMap);

      if (titleMatchIds.length === 0) hostTitleMatchTermsRef.current.delete(hostId);
      else hostTitleMatchTermsRef.current.set(hostId, titleMatchIds);

      setAllTerminalsByWs(mergeHostTerminalMaps(hostAllTerminalsRef.current));
      const nextMatches = new Set<string>();
      for (const ids of hostTitleMatchTermsRef.current.values()) {
        for (const id of ids) nextMatches.add(id);
      }
      setTerminalTitleMatchIds(nextMatches);
    },
    [],
  );

  const handleHostUnsupported = useCallback((hostId: string) => {
    hostAllTerminalsRef.current.delete(hostId);
    hostTitleMatchTermsRef.current.delete(hostId);
    setAllTerminalsByWs(mergeHostTerminalMaps(hostAllTerminalsRef.current));
    const nextMatches = new Set<string>();
    for (const ids of hostTitleMatchTermsRef.current.values()) {
      for (const id of ids) nextMatches.add(id);
    }
    setTerminalTitleMatchIds(nextMatches);
  }, []);

  const allOpenTerminalIds = useMemo(() => {
    const ids: string[] = [];
    for (const entries of allTerminalsByWs.values()) {
      for (const entry of entries) ids.push(entry.ref.id);
    }
    return ids;
  }, [allTerminalsByWs]);

  const onlineHostIds = useMemo(
    () => hosts.filter((h) => h.status === "online").map((h) => h.serverId),
    [hosts],
  );
  const hostLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) map.set(host.serverId, host.label);
    return map;
  }, [hosts]);
  hostLabelByIdRef.current = hostLabelById;
  const themeAppearance = (theme as { appearance?: string }).appearance;
  const hostBadgeById = useSidebarHostBadges({
    hosts,
    ownHostId: ownHostIdRef.current,
    appearanceMode: themeAppearance === "light" ? "light" : "dark",
  });
  const multiHost = onlineHostIds.length > 1;

  // Archived data query + live daemon subscription for archived changes and lastUserMessageAt updates.
  const [archivedRev, setArchivedRev] = useState(0);
  const [livePromptUpdates, setLivePromptUpdates] = useState<Record<string, string>>({});
  const knownPromptAtRef = useRef(new Map<string, string>());
  const removedAgentCleanupRef = useRef<(workspaceId: string, agentId: string) => void>(() => {});
  useSubscription(archivedChangedSub, {}, (event) => {
    setArchivedRev((prev) => (event.rev !== prev ? event.rev : prev));
    if (event.agentEvent?.action === "removed") {
      removedAgentCleanupRef.current(event.agentEvent.workspaceId, event.agentEvent.agentId);
    }
    if (event.promptUpdates && Object.keys(event.promptUpdates).length > 0) {
      setLivePromptUpdates((prev) => {
        let next: Record<string, string> | null = null;
        for (const [id, ts] of Object.entries(event.promptUpdates!)) {
          if (!ts) continue;
          const existing = prev[id];
          const best = existing ? maxIso(existing, ts) : ts;
          if (best !== existing) {
            if (!next) next = { ...prev };
            next[id] = best;
          }
        }
        return next ?? prev;
      });
    }
  });

  const getProtectedWorkspaceIdsRef = useRef<() => string[]>(() => []);
  const canPruneEmptyActive = Boolean(workspaceLayout && onlineHostIds.length > 0);

  const archivedQuery = useQuery({
    queryKey: ["sidebarly", "archived", archivedRev, hostRegistryVersion, canPruneEmptyActive],
    queryFn: () =>
      fetchArchivedAcrossHosts({
        ownListArchived,
        protectedWorkspaceIds: getProtectedWorkspaceIdsRef.current(),
        pruneEmptyActive: canPruneEmptyActive,
      }),
    staleTime: 15_000,
  });

  const invalidateArchived = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["sidebarly", "archived"] });
  }, [queryClient]);

  // Debounced full-text content search (only runs when searchScope === "content" and user typed a query).
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    if (!isSearching || settings.searchScope !== "content") {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmedQuery), CONTENT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [isSearching, settings.searchScope, trimmedQuery]);

  const terminalScanKey = useMemo(() => allOpenTerminalIds.join(","), [allOpenTerminalIds]);
  const contentSearchQuery = useQuery({
    queryKey: [
      "sidebarly",
      "content-search",
      debouncedQuery,
      settings.searchIncludeArchived,
      terminalScanKey,
      hostRegistryVersion,
    ],
    queryFn: () =>
      searchContentAcrossHosts({
        ownSearchContent,
        ownHostId: ownHostIdRef.current,
        input: {
          query: debouncedQuery,
          includeArchived: settings.searchIncludeArchived,
          terminalIds: allOpenTerminalIds,
        },
      }),
    enabled: settings.searchScope === "content" && debouncedQuery.length > 0,
    staleTime: 10_000,
  });

  const contentMatchedAgentIds = useMemo(
    () => new Set(contentSearchQuery.data?.agentIds ?? []),
    [contentSearchQuery.data],
  );
  const contentMatchedTerminalIds = useMemo(
    () => new Set(contentSearchQuery.data?.terminalIds ?? []),
    [contentSearchQuery.data],
  );
  const isContentSearching =
    settings.searchScope === "content" &&
    isSearching &&
    (debouncedQuery !== trimmedQuery || contentSearchQuery.isFetching);

  // Track active tab in the focused workspace to highlight terminals and draft tabs accurately.
  const ownHostId =
    archivedQuery.data?.hostId ?? (onlineHostIds.length === 1 ? (onlineHostIds[0] ?? null) : null);
  ownHostIdRef.current = ownHostId;
  const focusedTab = useFocusedTab(active.workspace, ownHostId);
  const activeWorkspaceKey = active.workspace?.key ?? null;
  const activeTerminalId =
    focusedTab?.panelId === "paseo/terminal" ? focusedTab.terminalId : null;
  const activeDraftTabId =
    focusedTab?.panelId === "paseo/draft" ? focusedTab.tabId : null;
  const activeBrowserId =
    focusedTab &&
    (focusedTab.panelId === "paseo/browser" ||
      focusedTab.panelId === "sidebarly/remote-browser" ||
      focusedTab.panelId.endsWith("/remote-browser"))
      ? focusedTab.browserId
      : null;
  const activeNonSessionTab =
    focusedTab !== null &&
    focusedTab.panelId !== "paseo/agent" &&
    focusedTab.panelId !== "paseo/terminal";
  const activeAgentKey =
    activeTerminalId !== null ||
    activeDraftTabId !== null ||
    activeBrowserId !== null ||
    activeNonSessionTab
      ? null
      : (active.agent?.key ?? null);

  // Open a new draft Agent or Browser tab in a workspace across Desktop, Web, iOS, and Android.
  // Primary path invokes Paseo's native workspace launcher observed via react/jsx-runtime;
  // Web/Desktop keeps Cmd/Ctrl+Shift+A/B shortcut dispatch as a fallback.
  const pendingNewTabShortcutRef = useRef<{
    readonly wsRef: WorkspaceRef;
    readonly kind: "agent" | "browser";
    readonly expiresAt: number;
  } | null>(null);
  const newTabShortcutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearNewTabShortcutTimer = useCallback(() => {
    if (newTabShortcutTimerRef.current !== null) {
      clearTimeout(newTabShortcutTimerRef.current);
      newTabShortcutTimerRef.current = null;
    }
  }, []);

  const showNewTabFallbackHint = useCallback(
    (kind: "agent" | "browser") => {
      toast.show(
        kind === "agent"
          ? "Use the workspace + menu to start a new Agent"
          : "Use the workspace + menu to open a Browser tab",
      );
    },
    [toast],
  );

  const resolveMainPaneId = useCallback(
    (wsId: string): string | undefined => {
      if (!workspaceLayout) return undefined;
      try {
        return workspaceLayout(wsId).get().panes.find((pane) => pane.kind === "main")?.id;
      } catch {
        return undefined;
      }
    },
    [workspaceLayout],
  );

  const expandCollapsedWorkspace = useCallback(
    (wsKey: string) => {
      update((cur) =>
        cur.collapsedWorkspaces.includes(wsKey)
          ? {
              ...cur,
              collapsedWorkspaces: cur.collapsedWorkspaces.filter((k) => k !== wsKey),
            }
          : cur,
      );
    },
    [update],
  );

  const dispatchNewTabWithRetries = useCallback(
    (
      wsRef: WorkspaceRef,
      kind: "agent" | "browser",
      delaysMs: readonly number[],
      allowActiveFallback: boolean,
      requirePending: boolean,
    ) => {
      clearNewTabShortcutTimer();
      const attempt = (idx: number) => {
        const delay = delaysMs[idx];
        if (delay === undefined) return;
        newTabShortcutTimerRef.current = setTimeout(() => {
          newTabShortcutTimerRef.current = null;
          if (requirePending && !hasPendingWorkspaceNewTabLaunch(wsRef.key)) return;
          const paneId = resolveMainPaneId(wsRef.id);
          if (tryLaunchWorkspaceNewTab(wsRef.key, kind, { allowActiveFallback, paneId })) {
            clearPendingWorkspaceNewTabLaunch();
            return;
          }
          if (Platform.OS === "web" && triggerWorkspaceNewTabShortcut(kind)) {
            clearPendingWorkspaceNewTabLaunch();
            return;
          }
          if (idx === 0) {
            // Re-focus workspace in case Settings or a plugin screen was covering it.
            navigation.openWorkspace(wsRef);
          }
          if (idx + 1 < delaysMs.length) {
            attempt(idx + 1);
            return;
          }
          clearPendingWorkspaceNewTabLaunch();
          showNewTabFallbackHint(kind);
        }, delay);
      };
      attempt(0);
    },
    [clearNewTabShortcutTimer, navigation, resolveMainPaneId, showNewTabFallbackHint],
  );

  useEffect(() => {
    const pending = pendingNewTabShortcutRef.current;
    if (!pending) return;
    if (Date.now() > pending.expiresAt) {
      pendingNewTabShortcutRef.current = null;
      return;
    }
    if (activeWorkspaceKey !== pending.wsRef.key) return;
    pendingNewTabShortcutRef.current = null;
    // Let the workspace's own render-triggered pending launch fire first without duplicating.
    clearNewTabShortcutTimer();
    newTabShortcutTimerRef.current = setTimeout(() => {
      newTabShortcutTimerRef.current = null;
      if (!hasPendingWorkspaceNewTabLaunch(pending.wsRef.key)) return;
      dispatchNewTabWithRetries(pending.wsRef, pending.kind, [0, 180, 420], true, true);
    }, 220);
  }, [activeWorkspaceKey, clearNewTabShortcutTimer, dispatchNewTabWithRetries]);

  const triggerNewTabInWorkspace = useCallback(
    (wsRef: WorkspaceRef, kind: "agent" | "browser") => {
      clearNewTabShortcutTimer();
      clearPendingWorkspaceNewTabLaunch();
      expandCollapsedWorkspace(wsRef.key);
      const mainPaneId = resolveMainPaneId(wsRef.id);
      if (activeWorkspaceKey === wsRef.key) {
        pendingNewTabShortcutRef.current = null;
        navigation.openWorkspace(wsRef);
        dismiss();
        newTabShortcutTimerRef.current = setTimeout(() => {
          newTabShortcutTimerRef.current = null;
          const paneId = resolveMainPaneId(wsRef.id) ?? mainPaneId;
          if (tryLaunchWorkspaceNewTab(wsRef.key, kind, { allowActiveFallback: true, paneId })) {
            return;
          }
          if (Platform.OS === "web" && triggerWorkspaceNewTabShortcut(kind)) return;
          // Cold start fallback: queue for next WorkspaceScreen render + bounded retries.
          queueWorkspaceNewTabLaunch(wsRef.key, kind, clearNewTabShortcutTimer, 5000, paneId);
          dispatchNewTabWithRetries(wsRef, kind, [140, 360], true, true);
        }, 60);
        return;
      }
      pendingNewTabShortcutRef.current = {
        wsRef,
        kind,
        expiresAt: Date.now() + 5000,
      };
      queueWorkspaceNewTabLaunch(
        wsRef.key,
        kind,
        () => {
          pendingNewTabShortcutRef.current = null;
          clearNewTabShortcutTimer();
        },
        5000,
        mainPaneId,
      );
      navigation.openWorkspace(wsRef);
      dismiss();
      // Safety net if target workspace stayed mounted in cache without re-rendering.
      newTabShortcutTimerRef.current = setTimeout(() => {
        newTabShortcutTimerRef.current = null;
        if (!hasPendingWorkspaceNewTabLaunch(wsRef.key)) return;
        const paneId = resolveMainPaneId(wsRef.id) ?? mainPaneId;
        if (tryLaunchWorkspaceNewTab(wsRef.key, kind, { allowActiveFallback: false, paneId })) {
          pendingNewTabShortcutRef.current = null;
          clearPendingWorkspaceNewTabLaunch();
        }
      }, 450);
    },
    [
      activeWorkspaceKey,
      clearNewTabShortcutTimer,
      dismiss,
      dispatchNewTabWithRetries,
      expandCollapsedWorkspace,
      navigation,
      resolveMainPaneId,
    ],
  );

  // Open newly created terminals using the live TerminalRef from `useTerminals`
  // (Paseo's `navigation.openTerminal` matches refs by object identity, and immediate
  // `workspaceLayout.open` before hydration can be pruned by `reconcileTabs`).
  const focusedTabRef = useRef(focusedTab);
  focusedTabRef.current = focusedTab;
  const allTerminalsByWsRef = useRef(allTerminalsByWs);
  allTerminalsByWsRef.current = allTerminalsByWs;

  const pendingTerminalOpenRef = useRef<{
    readonly wsRef: WorkspaceRef;
    readonly terminalId: string;
    readonly expiresAt: number;
  } | null>(null);
  const terminalFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const terminalRefocusTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const refocusTargetTerminalIdRef = useRef<string | null>(null);

  const clearTerminalRefocusTimers = useCallback(() => {
    for (const timer of terminalRefocusTimersRef.current) clearTimeout(timer);
    terminalRefocusTimersRef.current = [];
    refocusTargetTerminalIdRef.current = null;
  }, []);

  const clearTerminalFallbackTimer = useCallback(() => {
    if (terminalFallbackTimerRef.current !== null) {
      clearTimeout(terminalFallbackTimerRef.current);
      terminalFallbackTimerRef.current = null;
    }
  }, []);

  const findLiveTerminalRef = useCallback(
    (hostId: string, wsKey: string, terminalId: string): TerminalRef | null => {
      const wsEntries = allTerminalsByWsRef.current.get(wsKey);
      if (wsEntries) {
        const hit = wsEntries.find((e) => e.ref.id === terminalId && e.ref.hostId === hostId);
        if (hit) return hit.ref;
      }
      for (const entries of allTerminalsByWsRef.current.values()) {
        const hit = entries.find((e) => e.ref.id === terminalId && e.ref.hostId === hostId);
        if (hit) return hit.ref;
      }
      return null;
    },
    [],
  );

  const openAndEnsureTerminalFocused = useCallback(
    (wsRef: WorkspaceRef, terminalId: string, termRef: TerminalRef) => {
      clearTerminalFallbackTimer();
      clearTerminalRefocusTimers();
      navigation.openTerminal(termRef);
      dismiss();
      refocusTargetTerminalIdRef.current = terminalId;
      for (const delay of [180, 450]) {
        const timer = setTimeout(() => {
          if (
            refocusTargetTerminalIdRef.current !== terminalId ||
            focusedTabRef.current?.terminalId === terminalId
          ) {
            return;
          }
          const latestRef = findLiveTerminalRef(wsRef.hostId, wsRef.key, terminalId);
          if (latestRef) navigation.openTerminal(latestRef);
        }, delay);
        terminalRefocusTimersRef.current.push(timer);
      }
    },
    [clearTerminalFallbackTimer, clearTerminalRefocusTimers, dismiss, findLiveTerminalRef, navigation],
  );

  useEffect(() => {
    if (
      refocusTargetTerminalIdRef.current !== null &&
      focusedTab?.terminalId === refocusTargetTerminalIdRef.current
    ) {
      clearTerminalRefocusTimers();
    }
  }, [focusedTab?.terminalId, clearTerminalRefocusTimers]);

  useEffect(() => {
    const pending = pendingTerminalOpenRef.current;
    if (!pending) return;
    if (Date.now() > pending.expiresAt) {
      pendingTerminalOpenRef.current = null;
      clearTerminalFallbackTimer();
      return;
    }
    const liveRef = findLiveTerminalRef(
      pending.wsRef.hostId,
      pending.wsRef.key,
      pending.terminalId,
    );
    if (!liveRef) return;
    pendingTerminalOpenRef.current = null;
    openAndEnsureTerminalFocused(pending.wsRef, pending.terminalId, liveRef);
  }, [allTerminalsByWs, clearTerminalFallbackTimer, findLiveTerminalRef, openAndEnsureTerminalFocused]);

  useEffect(() => {
    return () => {
      clearPendingWorkspaceNewTabLaunch();
      clearNewTabShortcutTimer();
      clearTerminalFallbackTimer();
      clearTerminalRefocusTimers();
    };
  }, [clearNewTabShortcutTimer, clearTerminalFallbackTimer, clearTerminalRefocusTimers]);

  const launchAndOpenWorkspaceTerminal = useCallback(
    async (
      target: { readonly wsRef: WorkspaceRef; readonly directory: string },
      options?: {
        readonly name?: string;
        readonly command?: string;
        readonly args?: readonly string[];
      },
    ) => {
      const cleanedArgs = cleanTerminalProfileArgs(options?.args);
      expandCollapsedWorkspace(target.wsRef.key);

      let terminalId: string;
      try {
        const created = await paseo.workspaces.ref(target.wsRef).terminals.create({
          cwd: target.directory,
          ...(options?.name ? { name: options.name } : {}),
          ...(options?.command ? { command: options.command } : {}),
          ...(cleanedArgs.length > 0 ? { args: cleanedArgs } : {}),
        });
        terminalId = created.id;
      } catch {
        const fallback = await launchTerminal({
          hostId: target.wsRef.hostId,
          workspaceId: target.wsRef.id,
          directory: target.directory,
          ...(options?.name ? { name: options.name } : {}),
          ...(options?.command ? { command: options.command } : {}),
          ...(cleanedArgs.length > 0 ? { args: cleanedArgs } : {}),
        });
        terminalId = fallback.terminalId;
      }

      const liveRef = findLiveTerminalRef(target.wsRef.hostId, target.wsRef.key, terminalId);
      if (liveRef) {
        pendingTerminalOpenRef.current = null;
        openAndEnsureTerminalFocused(target.wsRef, terminalId, liveRef);
        return;
      }

      clearTerminalFallbackTimer();
      clearTerminalRefocusTimers();
      pendingTerminalOpenRef.current = {
        wsRef: target.wsRef,
        terminalId,
        expiresAt: Date.now() + 8000,
      };
      if (activeWorkspaceKey !== target.wsRef.key) {
        navigation.openWorkspace(target.wsRef);
      }
      dismiss();

      // Safety fallback only for older hosts without `terminalCollection` push updates.
      terminalFallbackTimerRef.current = setTimeout(() => {
        terminalFallbackTimerRef.current = null;
        if (pendingTerminalOpenRef.current?.terminalId !== terminalId) return;
        pendingTerminalOpenRef.current = null;
        if (workspaceLayout) {
          try {
            workspaceLayout(target.wsRef.id).open(
              { panelId: "paseo/terminal", params: { terminalId } },
              { intent: "reveal" },
            );
          } catch {
            // Ignore when workspace belongs to another host or is unavailable.
          }
        }
      }, 1200);
    },
    [
      paseo,
      launchTerminal,
      findLiveTerminalRef,
      openAndEnsureTerminalFocused,
      clearTerminalFallbackTimer,
      clearTerminalRefocusTimers,
      activeWorkspaceKey,
      navigation,
      dismiss,
      workspaceLayout,
      expandCollapsedWorkspace,
    ],
  );

  // 1. Projects
  const allProjectRefs = useProjects({ orderBy: ["displayName", "asc"] });
  const activeProjectIdsSet = useMemo(
    () => new Set(allProjectRefs.map((ref) => ref.id)),
    [allProjectRefs],
  );

  // 2. Workspaces (grouped by project, alphabetically ordered as deterministic tie-breaker;
  // final recent/created ordering is computed from active child tabs in `workspacesByProjectMap`).
  const workspaceNameComparator = useCallback(
    (a: PluginWorkspaceSnapshot, b: PluginWorkspaceSnapshot) => {
      const aName = (a.title?.trim() || a.name).toLowerCase();
      const bName = (b.title?.trim() || b.name).toLowerCase();
      if (aName !== bName) return aName.localeCompare(bName);
      return a.ref.id.localeCompare(b.ref.id);
    },
    [],
  );

  const workspaceGroups = useWorkspaces({
    where: (ws) => !ws.background,
    orderBy: workspaceNameComparator,
    groupBy: (ws) =>
      ws.project?.key ?? (multiHost ? ungroupedKeyForHost(ws.ref.hostId) : UNGROUPED_PROJECT_KEY),
  });

  const { activeWorkspaceRefById, activeWorkspaceRefByKey, projectKeyByWorkspaceKey } =
    useMemo(() => {
      const byId = new Map<string, WorkspaceRef>();
      const byKey = new Map<string, WorkspaceRef>();
      const projByWs = new Map<string, string>();
      for (const group of workspaceGroups) {
        for (const wsRef of group.items) {
          byId.set(wsRef.id, wsRef);
          byKey.set(wsRef.key, wsRef);
          projByWs.set(wsRef.key, group.key);
        }
      }
      return {
        activeWorkspaceRefById: byId,
        activeWorkspaceRefByKey: byKey,
        projectKeyByWorkspaceKey: projByWs,
      };
    }, [workspaceGroups]);

  const pinnedWorkspaces = useWorkspaces({
    where: (ws) => !ws.background && ws.pinnedAt !== null,
    orderBy: ["pinnedAt", "desc"],
  });

  const pinnedWorkspaceKeySet = useMemo(
    () => new Set(pinnedWorkspaces.map((ws) => ws.key)),
    [pinnedWorkspaces],
  );

  const draftTrackedWorkspaces = useMemo(() => {
    const refs: WorkspaceRef[] = [];
    const seen = new Set<string>();
    for (const wsRef of activeWorkspaceRefByKey.values()) {
      if (ownHostId && wsRef.hostId !== ownHostId) continue;
      seen.add(wsRef.key);
      refs.push(wsRef);
    }
    if (
      active.workspace &&
      !seen.has(active.workspace.key) &&
      (!ownHostId || active.workspace.hostId === ownHostId)
    ) {
      refs.push(active.workspace);
    }
    return refs;
  }, [activeWorkspaceRefByKey, active.workspace, ownHostId]);

  const localDraftsByWs = useWorkspaceDraftTabs(draftTrackedWorkspaces);
  const pendingRemoteDraftsByWsId = usePendingRemoteDrafts();
  const syncedBrowserState = useSyncedBrowserState();

  const allBrowsersByWs = useMemo(() => {
    if (syncedBrowserState.tabs.length === 0) {
      return new Map<string, readonly BrowserTabEntry[]>();
    }
    const byWs = new Map<string, BrowserTabEntry[]>();
    for (const tab of syncedBrowserState.tabs) {
      const wsRef = activeWorkspaceRefById.get(tab.workspaceId);
      if (!wsRef || (ownHostId && wsRef.hostId !== ownHostId)) continue;
      const list = byWs.get(wsRef.key) ?? [];
      list.push(tab);
      byWs.set(wsRef.key, list);
    }
    return byWs as ReadonlyMap<string, readonly BrowserTabEntry[]>;
  }, [syncedBrowserState.tabs, activeWorkspaceRefById, ownHostId]);

  const syncedBrowserWsIdsSet = useMemo(() => {
    const set = new Set<string>();
    for (const tab of syncedBrowserState.tabs) {
      if (tab.workspaceId) set.add(tab.workspaceId);
    }
    return set;
  }, [syncedBrowserState.tabs]);

  // Clean up manual pins when a browser tab closes.
  const prevBrowserIdsByWsRef = useRef(new Map<string, Set<string>>());
  useEffect(() => {
    const prev = prevBrowserIdsByWsRef.current;
    const next = new Map<string, Set<string>>();
    for (const [wsKey, entries] of allBrowsersByWs) {
      next.set(wsKey, new Set(entries.map((e) => e.browserId)));
    }
    const removed: { wsKey: string; itemKey: string }[] = [];
    for (const [wsKey, prevIds] of prev) {
      const nextIds = next.get(wsKey);
      for (const browserId of prevIds) {
        if (!nextIds || !nextIds.has(browserId)) {
          removed.push({ wsKey, itemKey: tabItemKeyForBrowser(browserId) });
        }
      }
    }
    prevBrowserIdsByWsRef.current = next;
    if (removed.length === 0) return;
    update((cur) => {
      let changed = false;
      const nextMap = { ...cur.manualTabPins };
      for (const { wsKey, itemKey } of removed) {
        const wsPins = nextMap[wsKey];
        if (!wsPins || !(itemKey in wsPins)) continue;
        changed = true;
        const copy = { ...wsPins };
        delete copy[itemKey];
        if (Object.keys(copy).length === 0) delete nextMap[wsKey];
        else nextMap[wsKey] = copy;
      }
      return changed ? { ...cur, manualTabPins: nextMap } : cur;
    });
  }, [allBrowsersByWs, update]);

  const allDraftsByWs = useMemo(() => {
    if (pendingRemoteDraftsByWsId.size === 0) return localDraftsByWs;
    const merged = new Map<string, readonly DraftTabEntry[]>(localDraftsByWs);
    for (const [wsId, pendingList] of pendingRemoteDraftsByWsId) {
      const wsRef = activeWorkspaceRefById.get(wsId);
      if (!wsRef || (ownHostId && wsRef.hostId !== ownHostId)) continue;
      const existing = merged.get(wsRef.key) ?? [];
      const existingIds = new Set(existing.map((e) => e.tabId));
      const existingDraftIds = new Set(
        existing.map((e) => getDraftIdForTabId(wsRef.key, e.tabId)),
      );
      const additions: DraftTabEntry[] = [];
      for (const pDraft of pendingList) {
        if (existingIds.has(pDraft.draftId) || existingDraftIds.has(pDraft.draftId)) continue;
        additions.push({
          tabId: pDraft.draftId,
          workspaceKey: wsRef.key,
          title: pDraft.title,
          sortTitle: pDraft.title.toLowerCase(),
          createdAt: pDraft.createdAt,
        });
      }
      if (additions.length > 0) {
        merged.set(wsRef.key, [...existing, ...additions]);
      }
    }
    return merged;
  }, [localDraftsByWs, pendingRemoteDraftsByWsId, activeWorkspaceRefById, ownHostId]);

  // Clean up manual pins for ephemeral draft tabs that closed or became real agents.
  const prevDraftTabIdsByWsRef = useRef(new Map<string, Set<string>>());
  useEffect(() => {
    const prev = prevDraftTabIdsByWsRef.current;
    const next = new Map<string, Set<string>>();
    for (const [wsKey, entries] of allDraftsByWs) {
      next.set(wsKey, new Set(entries.map((e) => e.tabId)));
    }
    const removed: { wsKey: string; itemKey: string }[] = [];
    for (const [wsKey, prevIds] of prev) {
      const nextIds = next.get(wsKey);
      for (const tabId of prevIds) {
        if (!nextIds || !nextIds.has(tabId)) {
          removed.push({ wsKey, itemKey: tabItemKeyForDraft(tabId) });
        }
      }
    }
    prevDraftTabIdsByWsRef.current = next;
    if (removed.length === 0) return;
    update((cur) => {
      let changed = false;
      const nextMap = { ...cur.manualTabPins };
      for (const { wsKey, itemKey } of removed) {
        const wsPins = nextMap[wsKey];
        if (!wsPins || !(itemKey in wsPins)) continue;
        changed = true;
        const copy = { ...wsPins };
        delete copy[itemKey];
        if (Object.keys(copy).length === 0) delete nextMap[wsKey];
        else nextMap[wsKey] = copy;
      }
      return changed ? { ...cur, manualTabPins: nextMap } : cur;
    });
  }, [allDraftsByWs, update]);

  // Protect active workspaces that currently hold open non-agent/non-terminal tabs (Browser, Preview, plugins)
  // or an unsaved draft composer tab inside a main pane (ignoring Paseo's built-in Explorer pane tabs).
  const getProtectedWorkspaceIds = useCallback((): string[] => {
    const wsIds = new Set<string>(activeWorkspaceRefById.keys());
    if (active.workspace?.id) wsIds.add(active.workspace.id);
    if (!workspaceLayout) return [...wsIds];

    const protectedIds: string[] = [];
    for (const wsId of wsIds) {
      if (pendingRemoteDraftsByWsId.has(wsId) || syncedBrowserWsIdsSet.has(wsId)) {
        protectedIds.push(wsId);
        continue;
      }
      try {
        const state = workspaceLayout(wsId).get();
        if (hasOtherOrDraftMainTab(state)) protectedIds.push(wsId);
      } catch {
        protectedIds.push(wsId);
      }
    }
    return protectedIds;
  }, [
    activeWorkspaceRefById,
    active.workspace,
    workspaceLayout,
    pendingRemoteDraftsByWsId,
    syncedBrowserWsIdsSet,
  ]);

  getProtectedWorkspaceIdsRef.current = getProtectedWorkspaceIds;

  const urgentProjectGroups = useWorkspaces({
    where: (ws) => !ws.background && ws.indicator !== "done",
    orderBy: (a, b) =>
      urgencyRank(workspaceIndicatorToUrgency(b.indicator)) -
      urgencyRank(workspaceIndicatorToUrgency(a.indicator)),
    groupBy: (ws) => ({
      key:
        ws.project?.key ?? (multiHost ? ungroupedKeyForHost(ws.ref.hostId) : UNGROUPED_PROJECT_KEY),
      title: ws.indicator,
    }),
  });

  const projectUrgencyMap = useMemo(() => {
    const map = new Map<string, RowUrgency>();
    for (const group of urgentProjectGroups) {
      if (group.title) {
        map.set(group.key, workspaceIndicatorToUrgency(group.title as WorkspaceIndicator));
      }
    }
    return map;
  }, [urgentProjectGroups]);

  // 3. Agents (per-agent sort & filter metadata for unified Tabs ordering with terminals)
  const agentMetaGroups = useAgents({
    where: (a) => !a.background && (settings.showClosedSessions || a.status !== "closed"),
    orderBy: ["createdAt", "asc"],
    groupBy: (a) => ({
      key: a.ref.key,
      title: [
        a.workspace.key,
        a.parentAgent?.key ?? "",
        a.createdAt,
        a.lastActivityAt,
        a.status === "running" || a.status === "initializing" || a.backgroundWork.count > 0
          ? "1"
          : "0",
        a.provider || "",
        (a.title?.trim() || "Untitled session").toLowerCase(),
        a.labels["forkly.sourceCreatedAt"] ?? "",
        a.labels["forkly.sourceLastActivityAt"] ?? "",
        a.labels["forkly.setupCompletedAt"] ?? "",
      ].join(KEY_SEP),
    }),
  });

  const titleMatchingAgentRefs = useAgents({
    where: (a) => {
      if (a.background) return false;
      if (!settings.showClosedSessions && a.status === "closed") return false;
      if (!isSearching) return false;
      return matchesAllWords(a.title ?? "", queryWords);
    },
  });

  // Top status section: all non-grey native Paseo statuses, ordered:
  // 1) running (blue), 2) completed (green), 3) error (red), 4) other flagged (permission/amber, etc.)
  // Each status bucket is sorted most-recent-first by last user input timestamp in `topStatusSessions`.
  const workingAgentRefs = useAgents({
    where: (a) =>
      !a.background &&
      a.status !== "error" &&
      a.attentionReason !== "error" &&
      a.attentionReason !== "permission" &&
      (a.status === "running" || a.status === "initializing" || a.backgroundWork.count > 0),
    orderBy: ["createdAt", "desc"],
  });

  const finishedAgentRefs = useAgents({
    where: (a) =>
      !a.background &&
      a.status !== "running" &&
      a.status !== "initializing" &&
      a.backgroundWork.count === 0 &&
      a.status !== "error" &&
      a.requiresAttention &&
      a.attentionReason !== "permission" &&
      a.attentionReason !== "error",
    orderBy: ["createdAt", "desc"],
  });

  const errorAgentRefs = useAgents({
    where: (a) =>
      !a.background &&
      a.attentionReason !== "permission" &&
      (a.status === "error" || a.attentionReason === "error"),
    orderBy: ["createdAt", "desc"],
  });

  const otherFlaggedAgentRefs = useAgents({
    where: (a) =>
      !a.background &&
      (a.attentionReason === "permission" ||
        (a.attentionReason !== null &&
          a.attentionReason !== "finished" &&
          a.attentionReason !== "error")),
    orderBy: ["createdAt", "desc"],
  });

  const activeAgentLastPromptAt = useMemo(() => {
    const merged = mergePromptTimestampMaps(
      archivedQuery.data?.activeAgentLastPromptAt,
      livePromptUpdates,
    );
    const cache = knownPromptAtRef.current;
    for (const [id, ts] of Object.entries(merged)) {
      const prev = cache.get(id);
      if (!prev || ts > prev) cache.set(id, ts);
    }
    for (const ws of archivedQuery.data?.workspaces ?? []) {
      for (const s of ws.sessions) {
        if (!s.lastActivityAt) continue;
        const prev = cache.get(s.id);
        if (!prev || s.lastActivityAt > prev) cache.set(s.id, s.lastActivityAt);
      }
    }
    return merged;
  }, [archivedQuery.data, livePromptUpdates]);

  // If a local-host session becomes active without a prompt timestamp yet (e.g. native unarchive during reconnect),
  // trigger one refresh so it settles on its authoritative lastUserMessageAt.
  const queriedMissingAgentIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const ownHostId = archivedQuery.data?.hostId;
    if (!ownHostId || archivedQuery.isFetching) return;
    let needsRefresh = false;
    for (const group of agentMetaGroups) {
      const ref = group.items[0];
      if (!ref || ref.hostId !== ownHostId) continue;
      if (ref.id in activeAgentLastPromptAt) {
        queriedMissingAgentIdsRef.current.delete(ref.id);
        continue;
      }
      if (!queriedMissingAgentIdsRef.current.has(ref.id)) {
        queriedMissingAgentIdsRef.current.add(ref.id);
        needsRefresh = true;
      }
    }
    if (needsRefresh) invalidateArchived();
  }, [
    agentMetaGroups,
    activeAgentLastPromptAt,
    archivedQuery.data?.hostId,
    archivedQuery.isFetching,
    invalidateArchived,
  ]);

  // Index per-workspace agent entries + parent relationships.
  const { workspaceAgentIndex, agentWorkspaceKeyByAgentKey, agentLastActivityByAgentKey } =
    useMemo(() => {
      const byWs = new Map<
        string,
        {
          entries: AgentMetaEntry[];
          allAgentKeys: Set<string>;
          parentByAgentKey: Map<string, string | null>;
          childrenByParentKey: Map<string, AgentMetaEntry[]>;
        }
      >();
      const wsByAgent = new Map<string, string>();
      const activityByAgent = new Map<string, string>();

      for (const group of agentMetaGroups) {
        const ref = group.items[0];
        if (!ref || !group.title) continue;
        const [
          workspaceKey = "",
          parentRaw = "",
          rawCreatedAt = "",
          rawLastActivityAt = "",
          runningFlag = "0",
          provider = "",
          sortTitle = "",
          forkSourceCreatedAt = "",
          forkSourceLastActivityAt = "",
          forkSetupCompletedAt = "",
        ] = group.title.split(KEY_SEP);
        if (!workspaceKey) continue;

        const createdAt = forkSourceCreatedAt || rawCreatedAt;
        // Order strictly by last user input (never streaming/unarchive/open-tab updatedAt).
        const lastActivityAt = resolveClientAgentLastActivityAt({
          serverPromptAt: activeAgentLastPromptAt[ref.id],
          cachedPromptAt: knownPromptAtRef.current.get(ref.id),
          rawCreatedAt,
          rawLastActivityAt,
          forkSourceLastActivityAt,
          forkSetupCompletedAt,
          running: runningFlag === "1",
        });

        wsByAgent.set(ref.key, workspaceKey);
        activityByAgent.set(ref.key, lastActivityAt);
        const entry: AgentMetaEntry = {
          ref,
          itemKey: tabItemKeyForAgent(ref.id),
          workspaceKey,
          parentAgentKey: parentRaw || null,
          provider,
          createdAt,
          lastActivityAt,
          sortTitle,
        };

        let ws = byWs.get(workspaceKey);
        if (!ws) {
          ws = {
            entries: [],
            allAgentKeys: new Set(),
            parentByAgentKey: new Map(),
            childrenByParentKey: new Map(),
          };
          byWs.set(workspaceKey, ws);
        }
        ws.entries.push(entry);
        ws.allAgentKeys.add(ref.key);
        ws.parentByAgentKey.set(ref.key, entry.parentAgentKey);
      }

      for (const ws of byWs.values()) {
        for (const entry of ws.entries) {
          if (entry.parentAgentKey && ws.allAgentKeys.has(entry.parentAgentKey)) {
            const list = ws.childrenByParentKey.get(entry.parentAgentKey) ?? [];
            list.push(entry);
            ws.childrenByParentKey.set(entry.parentAgentKey, list);
          }
        }
      }

      return {
        workspaceAgentIndex: byWs,
        agentWorkspaceKeyByAgentKey: wsByAgent,
        agentLastActivityByAgentKey: activityByAgent,
      };
    }, [agentMetaGroups, activeAgentLastPromptAt]);

  // Open newly unarchived agents in their workspace's top tab bar (Paseo keeps closed/archived
  // agent IDs in `hiddenAgentIdsByWorkspace`, which `workspaceLayout.open` clears).
  const pendingUnarchivedTabsRef = useRef(
    new Map<string, { readonly workspaceId: string; readonly expiresAt: number }>(),
  );
  const seenArchivedAgentIdsRef = useRef(new Map<string, string>());

  const openUnarchivedAgentTabInLayout = useCallback(
    (workspaceId: string, agentId: string): boolean => {
      if (!workspaceLayout) return false;
      return openUnarchivedAgentUnpinned(workspaceId, agentId);
    },
    [workspaceLayout],
  );

  const queueUnarchivedAgentTabs = useCallback(
    (workspaceId: string, agentIds: readonly string[], openNow: boolean) => {
      if (!workspaceLayout || agentIds.length === 0) return;
      const expiresAt = Date.now() + 10_000;
      for (const agentId of agentIds) {
        pendingUnarchivedTabsRef.current.set(agentId, { workspaceId, expiresAt });
        if (openNow) {
          openUnarchivedAgentTabInLayout(workspaceId, agentId);
        }
      }
    },
    [workspaceLayout, openUnarchivedAgentTabInLayout],
  );

  useEffect(() => {
    for (const ws of archivedQuery.data?.workspaces ?? []) {
      for (const session of ws.sessions) {
        seenArchivedAgentIdsRef.current.set(session.id, ws.workspaceId);
      }
    }
  }, [archivedQuery.data]);

  useEffect(() => {
    if (
      pendingUnarchivedTabsRef.current.size === 0 &&
      seenArchivedAgentIdsRef.current.size === 0
    ) {
      return;
    }

    const liveWsIdByAgentId = new Map<string, string>();
    for (const [wsKey, wsAgents] of workspaceAgentIndex) {
      const wsId = activeWorkspaceRefByKey.get(wsKey)?.id;
      if (!wsId) continue;
      for (const entry of wsAgents.entries) {
        liveWsIdByAgentId.set(entry.ref.id, wsId);
      }
    }

    const now = Date.now();
    for (const [agentId, pending] of pendingUnarchivedTabsRef.current) {
      if (now > pending.expiresAt) {
        pendingUnarchivedTabsRef.current.delete(agentId);
        continue;
      }
      const liveWsId = liveWsIdByAgentId.get(agentId);
      if (!liveWsId) continue;
      if (openUnarchivedAgentTabInLayout(liveWsId, agentId)) {
        pendingUnarchivedTabsRef.current.delete(agentId);
        seenArchivedAgentIdsRef.current.delete(agentId);
      }
    }

    for (const [agentId, prevWsId] of seenArchivedAgentIdsRef.current) {
      const liveWsId = liveWsIdByAgentId.get(agentId);
      if (!liveWsId) continue;
      if (openUnarchivedAgentTabInLayout(liveWsId || prevWsId, agentId)) {
        seenArchivedAgentIdsRef.current.delete(agentId);
      }
    }
  }, [workspaceAgentIndex, activeWorkspaceRefByKey, openUnarchivedAgentTabInLayout]);

  const availableProviders = useMemo(() => {
    const set = new Set<string>();
    for (const ws of workspaceAgentIndex.values()) {
      for (const entry of ws.entries) {
        if (entry.provider) set.add(entry.provider);
      }
    }
    for (const ws of archivedQuery.data?.workspaces ?? []) {
      for (const s of ws.sessions) {
        if (s.provider) set.add(s.provider);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [workspaceAgentIndex, archivedQuery.data]);

  const isFiltering = isSearching || hasActiveFilters;

  // Active sessions matching under the current search scope + active filters.
  const matchedActiveAgentKeys = useMemo(() => {
    if (!isFiltering) return null;
    if (filterType === "terminals" || filterType === "browsers") return new Set<string>();

    let searchSet: Set<string> | null = null;
    if (isSearching) {
      searchSet = new Set<string>();
      for (const ref of titleMatchingAgentRefs) searchSet.add(ref.key);
      if (settings.searchScope === "content" && contentMatchedAgentIds.size > 0) {
        for (const ws of workspaceAgentIndex.values()) {
          for (const entry of ws.entries) {
            if (contentMatchedAgentIds.has(entry.ref.id)) searchSet.add(entry.ref.key);
          }
        }
      }
    }

    const set = new Set<string>();
    for (const ws of workspaceAgentIndex.values()) {
      for (const entry of ws.entries) {
        if (searchSet !== null && !searchSet.has(entry.ref.key)) continue;
        if (filterProviders.size > 0 && !filterProviders.has(entry.provider)) continue;
        set.add(entry.ref.key);
      }
    }
    return set;
  }, [
    isFiltering,
    isSearching,
    filterType,
    filterProviders,
    titleMatchingAgentRefs,
    settings.searchScope,
    contentMatchedAgentIds,
    workspaceAgentIndex,
  ]);

  const topStatusSessions = useMemo(() => {
    const out: {
      readonly ref: AgentRef;
      readonly workspaceKey: string;
      readonly projectKey: string | null;
    }[] = [];
    const seen = new Set<string>();
    const getLastUserInputAt = (ref: AgentRef): string =>
      activeAgentLastPromptAt[ref.id] ??
      knownPromptAtRef.current.get(ref.id) ??
      agentLastActivityByAgentKey.get(ref.key) ??
      "";
    const append = (refs: readonly AgentRef[]) => {
      const ordered = sortRefsByLastUserInputDesc(refs, getLastUserInputAt);
      for (const ref of ordered) {
        if (seen.has(ref.key)) continue;
        if (matchedActiveAgentKeys !== null && !matchedActiveAgentKeys.has(ref.key)) continue;
        seen.add(ref.key);
        const wsKey = agentWorkspaceKeyByAgentKey.get(ref.key) ?? "";
        const projectKey = wsKey ? (projectKeyByWorkspaceKey.get(wsKey) ?? null) : null;
        out.push({ ref, workspaceKey: wsKey, projectKey });
      }
    };
    append(workingAgentRefs);
    append(finishedAgentRefs);
    append(errorAgentRefs);
    append(otherFlaggedAgentRefs);
    return out;
  }, [
    workingAgentRefs,
    finishedAgentRefs,
    errorAgentRefs,
    otherFlaggedAgentRefs,
    matchedActiveAgentKeys,
    activeAgentLastPromptAt,
    agentLastActivityByAgentKey,
    agentWorkspaceKeyByAgentKey,
    projectKeyByWorkspaceKey,
  ]);

  // Compute unified top-level Tabs (sessions, terminals, drafts, and browsers) rule order & synced order for any workspace.
  const computeWorkspaceTabModel = useCallback(
    (wsKey: string) => {
      const wsAgents = workspaceAgentIndex.get(wsKey);
      const termEntries = allTerminalsByWs.get(wsKey) ?? EMPTY_TERM_ENTRIES;
      const draftEntries = allDraftsByWs.get(wsKey) ?? EMPTY_DRAFT_ENTRIES;
      const browserEntries = allBrowsersByWs.get(wsKey) ?? EMPTY_BROWSER_ENTRIES;
      const wsPins = settings.manualTabPins[wsKey] ?? EMPTY_WS_PINS;

      type TopItem =
        | (SortableTabMeta & { readonly kind: "session"; readonly agent: AgentMetaEntry })
        | (SortableTabMeta & { readonly kind: "terminal"; readonly term: TerminalEntry })
        | (SortableTabMeta & { readonly kind: "draft"; readonly draft: DraftTabEntry })
        | (SortableTabMeta & { readonly kind: "browser"; readonly browser: BrowserTabEntry });

      const topItems: TopItem[] = [];
      if (wsAgents) {
        for (const agent of wsAgents.entries) {
          const hasLocalParent =
            agent.parentAgentKey !== null && wsAgents.allAgentKeys.has(agent.parentAgentKey);
          if (!hasLocalParent) {
            topItems.push({
              kind: "session",
              itemKey: agent.itemKey,
              createdAt: agent.createdAt,
              lastActivityAt: agent.lastActivityAt,
              sortTitle: agent.sortTitle,
              agent,
            });
          }
        }
      }
      for (const term of termEntries) {
        topItems.push({
          kind: "terminal",
          itemKey: tabItemKeyForTerminal(term.ref.id),
          createdAt: term.createdAt,
          lastActivityAt: term.createdAt,
          sortTitle: term.sortTitle,
          term,
        });
      }
      for (const draft of draftEntries) {
        topItems.push({
          kind: "draft",
          itemKey: tabItemKeyForDraft(draft.tabId),
          createdAt: draft.createdAt,
          lastActivityAt: draft.createdAt,
          sortTitle: draft.sortTitle,
          draft,
        });
      }
      for (const browser of browserEntries) {
        topItems.push({
          kind: "browser",
          itemKey: tabItemKeyForBrowser(browser.browserId),
          createdAt: browser.createdAt,
          lastActivityAt: browser.createdAt,
          sortTitle: browser.sortTitle,
          browser,
        });
      }

      const ruleSorted = sortTabItemsByRule(topItems, settings.sessionSort);
      const ruleSortedKeys = ruleSorted.map((item) => item.itemKey);
      const syncedKeys = computeSyncedOrder(ruleSortedKeys, wsPins);

      const itemByKey = new Map<string, TopItem>();
      for (const item of topItems) itemByKey.set(item.itemKey, item);

      // Compute visible agent keys under active search (keeping ancestor chains for matched sub-agents).
      let visibleAgentKeys: Set<string> | null = null;
      if (matchedActiveAgentKeys !== null && wsAgents) {
        visibleAgentKeys = new Set<string>();
        for (const key of matchedActiveAgentKeys) {
          if (!wsAgents.allAgentKeys.has(key)) continue;
          let cursor: string | null = key;
          const guard = new Set<string>();
          while (cursor && wsAgents.allAgentKeys.has(cursor) && !guard.has(cursor)) {
            guard.add(cursor);
            visibleAgentKeys.add(cursor);
            cursor = wsAgents.parentByAgentKey.get(cursor) ?? null;
          }
        }
      }

      const rows: UnifiedRow[] = [];
      const visitedAgents = new Set<string>();

      const pushAgentWithChildren = (agent: AgentMetaEntry, depth: number) => {
        if (visitedAgents.has(agent.ref.key)) return;
        if (visibleAgentKeys !== null && !visibleAgentKeys.has(agent.ref.key)) return;
        visitedAgents.add(agent.ref.key);
        rows.push({
          kind: "session",
          itemKey: agent.itemKey,
          ref: agent.ref,
          depth,
          canManualPin: depth === 2,
        });
        const children = wsAgents?.childrenByParentKey.get(agent.ref.key);
        if (children && children.length > 0) {
          const sortedChildren = sortTabItemsByRule(children, settings.sessionSort);
          for (const child of sortedChildren) {
            pushAgentWithChildren(child, depth + 1);
          }
        }
      };

      for (const key of syncedKeys) {
        const item = itemByKey.get(key);
        if (!item) continue;
        if (item.kind === "session") {
          pushAgentWithChildren(item.agent, 2);
        } else if (item.kind === "draft") {
          const allowDraftsByFilter =
            filterType !== "terminals" && filterType !== "browsers" && filterProviders.size === 0;
          if (!allowDraftsByFilter) continue;
          if (!isSearching || matchesAllWords(item.draft.title, queryWords)) {
            rows.push({ kind: "draft", itemKey: item.itemKey, draft: item.draft, depth: 2 });
          }
        } else if (item.kind === "browser") {
          const allowBrowsersByFilter =
            filterType !== "sessions" &&
            filterType !== "terminals" &&
            (filterType === "browsers" || filterProviders.size === 0);
          if (!allowBrowsersByFilter) continue;
          if (
            !isSearching ||
            matchesAllWords(`${item.browser.displayTitle} ${item.browser.url}`, queryWords)
          ) {
            rows.push({ kind: "browser", itemKey: item.itemKey, browser: item.browser, depth: 2 });
          }
        } else {
          const allowTerminalsByFilter =
            filterType !== "sessions" &&
            filterType !== "browsers" &&
            (filterType === "terminals" || filterProviders.size === 0);
          if (!allowTerminalsByFilter) continue;
          if (!isSearching) {
            rows.push({ kind: "terminal", itemKey: item.itemKey, ref: item.term.ref, depth: 2 });
          } else if (settings.searchScope === "content") {
            const termId = item.term.ref.id;
            if (terminalTitleMatchIds.has(termId) || contentMatchedTerminalIds.has(termId)) {
              rows.push({ kind: "terminal", itemKey: item.itemKey, ref: item.term.ref, depth: 2 });
            }
          }
          // When searching with searchScope === "title", terminals are excluded.
        }
      }

      const fullTotal =
        (wsAgents ? wsAgents.allAgentKeys.size : 0) +
        termEntries.length +
        draftEntries.length +
        browserEntries.length;

      return {
        ruleSortedKeys,
        syncedKeys,
        rows,
        pins: wsPins,
        totalCount: isFiltering ? rows.length : fullTotal,
      };
    },
    [
      workspaceAgentIndex,
      allTerminalsByWs,
      allDraftsByWs,
      allBrowsersByWs,
      settings.manualTabPins,
      settings.sessionSort,
      matchedActiveAgentKeys,
      isSearching,
      isFiltering,
      queryWords,
      filterType,
      filterProviders,
      settings.searchScope,
      terminalTitleMatchIds,
      contentMatchedTerminalIds,
    ],
  );

  // Sync top tab bar <-> sidebar for the active workspace!
  const activeWorkspaceTabModel = useMemo(
    () => (activeWorkspaceKey ? computeWorkspaceTabModel(activeWorkspaceKey) : null),
    [activeWorkspaceKey, computeWorkspaceTabModel],
  );

  const handleUpdateWorkspacePins = useCallback(
    (wsKey: string, nextPins: Record<string, ManualTabPin>) => {
      update((cur) => {
        const nextMap = { ...cur.manualTabPins };
        if (Object.keys(nextPins).length === 0) {
          delete nextMap[wsKey];
        } else {
          nextMap[wsKey] = nextPins;
        }
        return { ...cur, manualTabPins: nextMap };
      });
    },
    [update],
  );

  const unpinManualTab = useCallback(
    (wsKey: string, itemKey: string) => {
      update((cur) => {
        const currentWsPins = cur.manualTabPins[wsKey];
        if (!currentWsPins || !(itemKey in currentWsPins)) return cur;
        const nextWsPins = { ...currentWsPins };
        delete nextWsPins[itemKey];
        const nextMap = { ...cur.manualTabPins };
        if (Object.keys(nextWsPins).length === 0) {
          delete nextMap[wsKey];
        } else {
          nextMap[wsKey] = nextWsPins;
        }
        return { ...cur, manualTabPins: nextMap };
      });
    },
    [update],
  );

  removedAgentCleanupRef.current = (workspaceId: string, agentId: string) => {
    const itemKey = tabItemKeyForAgent(agentId);
    const wsRef = workspaceId ? activeWorkspaceRefById.get(workspaceId) : undefined;
    if (wsRef) {
      unpinManualTab(wsRef.key, itemKey);
      return;
    }
    // Fallback if workspaceId was empty: clear matching agent pin from any workspace.
    update((cur) => {
      let changed = false;
      const nextMap = { ...cur.manualTabPins };
      for (const [wsKey, wsPins] of Object.entries(nextMap)) {
        if (!(itemKey in wsPins)) continue;
        changed = true;
        const copy = { ...wsPins };
        delete copy[itemKey];
        if (Object.keys(copy).length === 0) delete nextMap[wsKey];
        else nextMap[wsKey] = copy;
      }
      return changed ? { ...cur, manualTabPins: nextMap } : cur;
    });
  };

  const handleUpdateProjectWorkspacePins = useCallback(
    (projKey: string, nextPins: Record<string, ManualTabPin>) => {
      update((cur) => {
        const nextMap = { ...cur.manualWorkspacePins };
        if (Object.keys(nextPins).length === 0) {
          delete nextMap[projKey];
        } else {
          nextMap[projKey] = nextPins;
        }
        return { ...cur, manualWorkspacePins: nextMap };
      });
    },
    [update],
  );

  const unpinManualWorkspace = useCallback(
    (projKey: string, wsKey: string) => {
      update((cur) => {
        const currentProjPins = cur.manualWorkspacePins[projKey];
        if (!currentProjPins || !(wsKey in currentProjPins)) return cur;
        const nextProjPins = { ...currentProjPins };
        delete nextProjPins[wsKey];
        const nextMap = { ...cur.manualWorkspacePins };
        if (Object.keys(nextProjPins).length === 0) {
          delete nextMap[projKey];
        } else {
          nextMap[projKey] = nextProjPins;
        }
        return { ...cur, manualWorkspacePins: nextMap };
      });
    },
    [update],
  );

  const handleUpdateProjectPins = useCallback(
    (nextPins: Record<string, ManualTabPin>) => {
      update((cur) => ({ ...cur, manualProjectPins: nextPins }));
    },
    [update],
  );

  const unpinManualProject = useCallback(
    (projectKey: string) => {
      update((cur) => {
        if (!(projectKey in cur.manualProjectPins)) return cur;
        const nextPins = { ...cur.manualProjectPins };
        delete nextPins[projectKey];
        return { ...cur, manualProjectPins: nextPins };
      });
    },
    [update],
  );

  const activeHostWorkspace =
    active.workspace && (!ownHostId || active.workspace.hostId === ownHostId)
      ? active.workspace
      : null;

  useWorkspaceTabSync({
    activeWorkspace: activeHostWorkspace,
    workspaceLayout,
    compact: layout.compact,
    ruleSortedKeys: activeWorkspaceTabModel?.ruleSortedKeys ?? [],
    syncedItemOrder: activeWorkspaceTabModel?.syncedKeys ?? [],
    pins: activeWorkspaceTabModel?.pins ?? EMPTY_WS_PINS,
    onUpdatePins: handleUpdateWorkspacePins,
  });

  // Bridge Sidebarly's tab-pin system to Paseo's mobile Workspace tabs sheet (touch devices only).
  const mobileBridgeRefs = useRef({
    activeWorkspaceRefByKey,
    activeWorkspace: active.workspace,
    manualTabPins: settings.manualTabPins,
    computeWorkspaceTabModel,
    handleUpdateWorkspacePins,
    unpinManualTab,
  });
  mobileBridgeRefs.current = {
    activeWorkspaceRefByKey,
    activeWorkspace: active.workspace,
    manualTabPins: settings.manualTabPins,
    computeWorkspaceTabModel,
    handleUpdateWorkspacePins,
    unpinManualTab,
  };

  useEffect(() => {
    if (!touchMode) return;
    const resolveSidebarWsKey = (wsKey: string): string | null => {
      const cur = mobileBridgeRefs.current;
      if (cur.activeWorkspaceRefByKey.has(wsKey)) return wsKey;
      for (const ref of cur.activeWorkspaceRefByKey.values()) {
        if (`${ref.hostId}:${ref.id}` === wsKey) return ref.key;
      }
      if (cur.activeWorkspace && `${cur.activeWorkspace.hostId}:${cur.activeWorkspace.id}` === wsKey) {
        return cur.activeWorkspace.key;
      }
      return null;
    };

    return registerMobileTabPinBridge({
      accentColor: p.accent,
      mutedColor: p.foregroundMuted,
      isPinned: (wsKey, itemKey) => {
        const sidebarWsKey = resolveSidebarWsKey(wsKey);
        if (!sidebarWsKey) return false;
        return Boolean(mobileBridgeRefs.current.manualTabPins[sidebarWsKey]?.[itemKey]);
      },
      commitTabDrop: (wsKey, draggedItemKey, targetManagedIndex, prevNeighborItemKey) => {
        const sidebarWsKey = resolveSidebarWsKey(wsKey);
        if (!sidebarWsKey) return;
        const cur = mobileBridgeRefs.current;
        const model = cur.computeWorkspaceTabModel(sidebarWsKey);
        const withoutMoved = model.syncedKeys.filter((k) => k !== draggedItemKey);
        let fullTargetIndex = 0;
        if (prevNeighborItemKey) {
          const neighborIdx = withoutMoved.indexOf(prevNeighborItemKey);
          fullTargetIndex =
            neighborIdx >= 0
              ? neighborIdx + 1
              : Math.min(targetManagedIndex, withoutMoved.length);
        }
        const nextPins = applyManualDragMove({
          currentOrder: model.syncedKeys,
          movedKey: draggedItemKey,
          targetIndex: fullTargetIndex,
          ruleSortedKeys: model.ruleSortedKeys,
          existingPins: model.pins,
        });
        if (nextPins !== null) {
          cur.handleUpdateWorkspacePins(sidebarWsKey, nextPins);
        }
      },
      unpinTab: (wsKey, itemKey) => {
        const sidebarWsKey = resolveSidebarWsKey(wsKey);
        if (!sidebarWsKey) return;
        mobileBridgeRefs.current.unpinManualTab(sidebarWsKey, itemKey);
      },
    });
  }, [touchMode, p.accent, p.foregroundMuted]);

  useEffect(() => {
    if (!touchMode) return;
    notifyMobileTabPinBridgeUpdated();
  }, [touchMode, settings.manualTabPins]);

  // Active-tab timestamps per workspace (max lastActivityAt / min createdAt across active sessions, terminals, and drafts).
  const workspaceActiveTimes = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly lastActivityAt: string;
        readonly createdAt: string;
        readonly hasActiveTabs: boolean;
      }
    >();
    const wsKeys = new Set<string>();
    for (const key of workspaceAgentIndex.keys()) wsKeys.add(key);
    for (const key of allTerminalsByWs.keys()) wsKeys.add(key);
    for (const key of allDraftsByWs.keys()) wsKeys.add(key);
    for (const key of allBrowsersByWs.keys()) wsKeys.add(key);

    for (const wsKey of wsKeys) {
      const wsAgents = workspaceAgentIndex.get(wsKey);
      const termEntries = allTerminalsByWs.get(wsKey) ?? EMPTY_TERM_ENTRIES;
      const draftEntries = allDraftsByWs.get(wsKey) ?? EMPTY_DRAFT_ENTRIES;
      const browserEntries = allBrowsersByWs.get(wsKey) ?? EMPTY_BROWSER_ENTRIES;
      if (
        (wsAgents?.entries.length ?? 0) +
          termEntries.length +
          draftEntries.length +
          browserEntries.length ===
        0
      ) {
        continue;
      }

      let maxActivity = "";
      let minCreated = "";
      if (wsAgents) {
        for (const entry of wsAgents.entries) {
          if (entry.lastActivityAt && entry.lastActivityAt > maxActivity) {
            maxActivity = entry.lastActivityAt;
          }
          if (entry.createdAt && (!minCreated || entry.createdAt < minCreated)) {
            minCreated = entry.createdAt;
          }
        }
      }
      for (const term of termEntries) {
        if (term.createdAt && term.createdAt > maxActivity) {
          maxActivity = term.createdAt;
        }
        if (term.createdAt && (!minCreated || term.createdAt < minCreated)) {
          minCreated = term.createdAt;
        }
      }
      for (const draft of draftEntries) {
        if (draft.createdAt && draft.createdAt > maxActivity) {
          maxActivity = draft.createdAt;
        }
        if (draft.createdAt && (!minCreated || draft.createdAt < minCreated)) {
          minCreated = draft.createdAt;
        }
      }
      for (const browser of browserEntries) {
        if (browser.createdAt && browser.createdAt > maxActivity) {
          maxActivity = browser.createdAt;
        }
        if (browser.createdAt && (!minCreated || browser.createdAt < minCreated)) {
          minCreated = browser.createdAt;
        }
      }
      map.set(wsKey, {
        lastActivityAt: maxActivity,
        createdAt: minCreated,
        hasActiveTabs: true,
      });
    }
    return map;
  }, [workspaceAgentIndex, allTerminalsByWs, allDraftsByWs, allBrowsersByWs]);

  // Active workspaces per project: pinned first, then ordered strictly by active child tabs,
  // followed by any manual drag-order pins for that project.
  const { ruleSortedWorkspacesByProjectMap, workspacesByProjectMap } = useMemo(() => {
    const ruleMap = new Map<string, readonly WorkspaceRef[]>();
    const syncedMap = new Map<string, readonly WorkspaceRef[]>();
    for (const group of workspaceGroups) {
      const nameIndex = new Map<string, number>();
      group.items.forEach((wsRef, idx) => nameIndex.set(wsRef.key, idx));

      const sorted = [...group.items].sort((a, b) => {
        const aPinned = pinnedWorkspaceKeySet.has(a.key);
        const bPinned = pinnedWorkspaceKeySet.has(b.key);
        if (aPinned !== bPinned) return aPinned ? -1 : 1;

        if (settings.workspaceSort === "alpha-asc") {
          return (nameIndex.get(a.key) ?? 0) - (nameIndex.get(b.key) ?? 0);
        }
        if (settings.workspaceSort === "alpha-desc") {
          return (nameIndex.get(b.key) ?? 0) - (nameIndex.get(a.key) ?? 0);
        }

        const aTimes = workspaceActiveTimes.get(a.key);
        const bTimes = workspaceActiveTimes.get(b.key);
        const aHas = Boolean(aTimes?.hasActiveTabs);
        const bHas = Boolean(bTimes?.hasActiveTabs);
        if (aHas !== bHas) return aHas ? -1 : 1;

        if (aHas && bHas && aTimes && bTimes) {
          if (settings.workspaceSort === "temporal-asc") {
            if (
              aTimes.lastActivityAt &&
              bTimes.lastActivityAt &&
              aTimes.lastActivityAt !== bTimes.lastActivityAt
            ) {
              return aTimes.lastActivityAt.localeCompare(bTimes.lastActivityAt);
            }
            if (aTimes.createdAt && bTimes.createdAt && aTimes.createdAt !== bTimes.createdAt) {
              return aTimes.createdAt.localeCompare(bTimes.createdAt);
            }
            if (Boolean(aTimes.lastActivityAt) !== Boolean(bTimes.lastActivityAt)) {
              return aTimes.lastActivityAt ? -1 : 1;
            }
          } else {
            if (
              aTimes.lastActivityAt &&
              bTimes.lastActivityAt &&
              aTimes.lastActivityAt !== bTimes.lastActivityAt
            ) {
              return bTimes.lastActivityAt.localeCompare(aTimes.lastActivityAt);
            }
            if (aTimes.createdAt && bTimes.createdAt && aTimes.createdAt !== bTimes.createdAt) {
              return bTimes.createdAt.localeCompare(aTimes.createdAt);
            }
            if (Boolean(aTimes.lastActivityAt) !== Boolean(bTimes.lastActivityAt)) {
              return aTimes.lastActivityAt ? -1 : 1;
            }
          }
        }

        return (nameIndex.get(a.key) ?? 0) - (nameIndex.get(b.key) ?? 0);
      });

      ruleMap.set(group.key, sorted);
      const projPins = settings.manualWorkspacePins[group.key];
      if (!projPins || Object.keys(projPins).length === 0) {
        syncedMap.set(group.key, sorted);
      } else {
        const byKey = new Map<string, WorkspaceRef>();
        for (const ws of sorted) byKey.set(ws.key, ws);
        const orderedKeys = computeSyncedOrder(
          sorted.map((ws) => ws.key),
          projPins,
        );
        syncedMap.set(
          group.key,
          orderedKeys.map((k) => byKey.get(k)!).filter(Boolean),
        );
      }
    }
    return { ruleSortedWorkspacesByProjectMap: ruleMap, workspacesByProjectMap: syncedMap };
  }, [
    workspaceGroups,
    pinnedWorkspaceKeySet,
    settings.workspaceSort,
    settings.manualWorkspacePins,
    workspaceActiveTimes,
  ]);

  const { ruleSortedPinnedWorkspaceKeys, orderedPinnedWorkspaces } = useMemo(() => {
    const ruleKeys = pinnedWorkspaces.map((ws) => ws.key);
    const sectionPins = settings.manualWorkspacePins[PINNED_SECTION_KEY];
    if (!sectionPins || Object.keys(sectionPins).length === 0) {
      return {
        ruleSortedPinnedWorkspaceKeys: ruleKeys,
        orderedPinnedWorkspaces: pinnedWorkspaces,
      };
    }
    const byKey = new Map<string, WorkspaceRef>();
    for (const ws of pinnedWorkspaces) byKey.set(ws.key, ws);
    const orderedKeys = computeSyncedOrder(ruleKeys, sectionPins);
    return {
      ruleSortedPinnedWorkspaceKeys: ruleKeys,
      orderedPinnedWorkspaces: orderedKeys.map((k) => byKey.get(k)!).filter(Boolean),
    };
  }, [pinnedWorkspaces, settings.manualWorkspacePins]);

  // Order active projects using `projectSort` ("recent" | "name" | "created")
  // driven strictly by active tabs (sessions, drafts & terminals) within their active workspaces,
  // then apply any manual drag-order pins.
  const { ruleSortedProjectKeys, orderedProjects } = useMemo(() => {
    const hiddenSet = new Set(settings.hiddenProjects);
    const visible: {
      key: string;
      ref: ProjectRef | null;
      workspaces: readonly WorkspaceRef[];
      origIdx: number;
      hasActiveTabs: boolean;
      lastActivityAt: string;
      createdAt: string;
    }[] = [];

    const projectRefByKey = new Map<string, ProjectRef>();
    for (const ref of allProjectRefs) projectRefByKey.set(ref.key, ref);

    const pushProject = (
      key: string,
      ref: ProjectRef | null,
      wsList: readonly WorkspaceRef[],
    ) => {
      let hasActiveTabs = false;
      let maxActivity = "";
      let minCreated = "";
      for (const ws of wsList) {
        const t = workspaceActiveTimes.get(ws.key);
        if (!t?.hasActiveTabs) continue;
        hasActiveTabs = true;
        if (t.lastActivityAt && t.lastActivityAt > maxActivity) {
          maxActivity = t.lastActivityAt;
        }
        if (t.createdAt && (!minCreated || t.createdAt < minCreated)) {
          minCreated = t.createdAt;
        }
      }
      visible.push({
        key,
        ref,
        workspaces: wsList,
        origIdx: visible.length,
        hasActiveTabs,
        lastActivityAt: maxActivity,
        createdAt: minCreated,
      });
    };

    const seen = new Set<string>();
    for (const ref of allProjectRefs) {
      if (hiddenSet.has(ref.key)) continue;
      const wsList = workspacesByProjectMap.get(ref.key) ?? [];
      if (wsList.length === 0) continue;
      seen.add(ref.key);
      pushProject(ref.key, ref, wsList);
    }

    for (const [projKey, wsList] of workspacesByProjectMap) {
      if (seen.has(projKey) || wsList.length === 0) continue;
      if (hiddenSet.has(projKey)) continue;
      if (isUngroupedProjectKey(projKey)) {
        if (hiddenSet.has(UNGROUPED_PROJECT_KEY)) continue;
        pushProject(projKey, null, wsList);
        continue;
      }
      pushProject(projKey, projectRefByKey.get(projKey) ?? null, wsList);
    }

    if (settings.projectSort === "alpha-desc") {
      visible.sort((a, b) => {
        const aUngrouped = isUngroupedProjectKey(a.key);
        const bUngrouped = isUngroupedProjectKey(b.key);
        if (aUngrouped !== bUngrouped) return aUngrouped ? 1 : -1;
        return b.origIdx - a.origIdx;
      });
    } else if (settings.projectSort === "temporal-desc") {
      visible.sort((a, b) => {
        const aUngrouped = isUngroupedProjectKey(a.key);
        const bUngrouped = isUngroupedProjectKey(b.key);
        if (aUngrouped !== bUngrouped) return aUngrouped ? 1 : -1;
        if (a.hasActiveTabs !== b.hasActiveTabs) return a.hasActiveTabs ? -1 : 1;
        if (a.hasActiveTabs && b.hasActiveTabs) {
          if (a.lastActivityAt && b.lastActivityAt && a.lastActivityAt !== b.lastActivityAt) {
            return b.lastActivityAt.localeCompare(a.lastActivityAt);
          }
          if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) {
            return b.createdAt.localeCompare(a.createdAt);
          }
          if (Boolean(a.lastActivityAt) !== Boolean(b.lastActivityAt)) {
            return a.lastActivityAt ? -1 : 1;
          }
        }
        return a.origIdx - b.origIdx;
      });
    } else if (settings.projectSort === "temporal-asc") {
      visible.sort((a, b) => {
        const aUngrouped = isUngroupedProjectKey(a.key);
        const bUngrouped = isUngroupedProjectKey(b.key);
        if (aUngrouped !== bUngrouped) return aUngrouped ? 1 : -1;
        if (a.hasActiveTabs !== b.hasActiveTabs) return a.hasActiveTabs ? -1 : 1;
        if (a.hasActiveTabs && b.hasActiveTabs) {
          if (a.lastActivityAt && b.lastActivityAt && a.lastActivityAt !== b.lastActivityAt) {
            return a.lastActivityAt.localeCompare(b.lastActivityAt);
          }
          if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) {
            return a.createdAt.localeCompare(b.createdAt);
          }
          if (Boolean(a.lastActivityAt) !== Boolean(b.lastActivityAt)) {
            return a.lastActivityAt ? -1 : 1;
          }
        }
        return a.origIdx - b.origIdx;
      });
    }

    const ruleKeys = visible.map((pItem) => pItem.key);
    const projectPins = settings.manualProjectPins;
    if (!projectPins || Object.keys(projectPins).length === 0) {
      return { ruleSortedProjectKeys: ruleKeys, orderedProjects: visible };
    }
    const byKey = new Map(visible.map((pItem) => [pItem.key, pItem]));
    const syncedKeys = computeSyncedOrder(ruleKeys, projectPins);
    return {
      ruleSortedProjectKeys: ruleKeys,
      orderedProjects: syncedKeys.map((k) => byKey.get(k)!).filter(Boolean),
    };
  }, [
    allProjectRefs,
    workspacesByProjectMap,
    workspaceActiveTimes,
    settings.hiddenProjects,
    settings.projectSort,
    settings.manualProjectPins,
  ]);

  // Build Archived tree using the EXACT same 3-level hierarchy & ordering rules!
  const archivedHostId = archivedQuery.data?.hostId ?? onlineHostIds[0] ?? "";
  const archivedProjects = useMemo<ArchivedProjectGroup[]>(() => {
    const rawWorkspaces = archivedQuery.data?.workspaces ?? [];
    if (rawWorkspaces.length === 0) return [];
    if (isSearching && !settings.searchIncludeArchived) return [];

    const byProject = new Map<
      string,
      {
        groupKey: string;
        hostId: string;
        projectId: string;
        projectName: string;
        projectRootPath: string;
        workspaces: (HostArchivedWorkspaceItem & {
          visibleSessions: readonly ArchivedSessionTreeEntry[];
        })[];
      }
    >();

    for (const ws of rawWorkspaces) {
      let filterIds: Set<string> | null = null;
      if (isSearching) {
        filterIds = new Set<string>();
        for (const session of ws.sessions) {
          const titleHit = matchesAllWords(session.title ?? "", queryWords);
          const contentHit =
            settings.searchScope === "content" && contentMatchedAgentIds.has(session.id);
          if (titleHit || contentHit) {
            filterIds.add(session.id);
          }
        }
      }

      const visibleSessions = buildArchivedSessionTree(
        ws.sessions,
        settings.sessionSort,
        filterIds,
      );

      if (isSearching && visibleSessions.length === 0) continue;

      const wsHostId = ws.hostId || archivedHostId;
      const groupKey = `${wsHostId}${KEY_SEP}${ws.projectId}`;
      let proj = byProject.get(groupKey);
      if (!proj) {
        proj = {
          groupKey,
          hostId: wsHostId,
          projectId: ws.projectId,
          projectName: ws.projectName,
          projectRootPath: ws.projectRootPath,
          workspaces: [],
        };
        byProject.set(groupKey, proj);
      }
      proj.workspaces.push({ ...ws, hostId: wsHostId, visibleSessions });
    }

    const groups: ArchivedProjectGroup[] = [];
    for (const proj of byProject.values()) {
      const wsTimes = new Map<
        string,
        { readonly hasSessions: boolean; readonly lastActivityAt: string; readonly createdAt: string }
      >();
      for (const ws of proj.workspaces) {
        let maxActivity = "";
        let minCreated = "";
        for (const s of ws.sessions) {
          if (s.lastActivityAt && s.lastActivityAt > maxActivity) maxActivity = s.lastActivityAt;
          if (s.createdAt && (!minCreated || s.createdAt < minCreated)) minCreated = s.createdAt;
        }
        wsTimes.set(ws.workspaceId, {
          hasSessions: ws.sessions.length > 0,
          lastActivityAt: maxActivity || ws.lastActivityAt,
          createdAt: minCreated || ws.createdAt || ws.lastActivityAt,
        });
      }

      const sortedWorkspaces = [...proj.workspaces].sort((a, b) => {
        if (settings.workspaceSort === "alpha-asc") {
          return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        }
        if (settings.workspaceSort === "alpha-desc") {
          return b.name.toLowerCase().localeCompare(a.name.toLowerCase());
        }
        const aT = wsTimes.get(a.workspaceId);
        const bT = wsTimes.get(b.workspaceId);
        const aHas = Boolean(aT?.hasSessions);
        const bHas = Boolean(bT?.hasSessions);
        if (aHas !== bHas) return aHas ? -1 : 1;

        const aAct = aT?.lastActivityAt ?? a.lastActivityAt;
        const bAct = bT?.lastActivityAt ?? b.lastActivityAt;
        const aCreated = aT?.createdAt ?? a.createdAt ?? a.lastActivityAt;
        const bCreated = bT?.createdAt ?? b.createdAt ?? b.lastActivityAt;
        if (settings.workspaceSort === "temporal-asc") {
          if (aAct !== bAct) return aAct.localeCompare(bAct);
          if (aCreated !== bCreated) return aCreated.localeCompare(bCreated);
        } else {
          if (aAct !== bAct) return bAct.localeCompare(aAct);
          if (aCreated !== bCreated) return bCreated.localeCompare(aCreated);
        }
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

      const lastActivityAt = sortedWorkspaces.reduce((acc, w) => {
        const val = wsTimes.get(w.workspaceId)?.lastActivityAt ?? w.lastActivityAt;
        return val > acc ? val : acc;
      }, "");
      const createdAt = sortedWorkspaces.reduce((acc, w) => {
        const val = wsTimes.get(w.workspaceId)?.createdAt ?? w.createdAt ?? w.lastActivityAt;
        return acc === "" || (val && val < acc) ? val : acc;
      }, "");

      groups.push({
        groupKey: proj.groupKey,
        hostId: proj.hostId,
        projectId: proj.projectId,
        projectName: proj.projectName,
        projectRootPath: proj.projectRootPath,
        createdAt,
        lastActivityAt,
        workspaces: sortedWorkspaces,
      });
    }

    groups.sort((a, b) => {
      if (settings.projectSort === "alpha-asc") {
        return a.projectName.toLowerCase().localeCompare(b.projectName.toLowerCase());
      }
      if (settings.projectSort === "alpha-desc") {
        return b.projectName.toLowerCase().localeCompare(a.projectName.toLowerCase());
      }
      if (settings.projectSort === "temporal-asc") {
        if (a.lastActivityAt !== b.lastActivityAt) {
          return a.lastActivityAt.localeCompare(b.lastActivityAt);
        }
        if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
      } else {
        if (a.lastActivityAt !== b.lastActivityAt) {
          return b.lastActivityAt.localeCompare(a.lastActivityAt);
        }
        if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
      }
      return a.projectName.toLowerCase().localeCompare(b.projectName.toLowerCase());
    });

    return groups;
  }, [
    archivedQuery.data,
    isSearching,
    settings.searchIncludeArchived,
    settings.searchScope,
    settings.projectSort,
    settings.workspaceSort,
    settings.sessionSort,
    queryWords,
    contentMatchedAgentIds,
  ]);

  const totalArchivedSessionCount = useMemo(() => {
    let count = 0;
    for (const proj of archivedProjects) {
      for (const ws of proj.workspaces) count += ws.visibleSessions.length;
    }
    return count;
  }, [archivedProjects]);

  // Collapse state sets.
  const collapsedProjectsSet = useMemo(
    () => new Set(settings.collapsedProjects),
    [settings.collapsedProjects],
  );
  const collapsedWorkspacesSet = useMemo(
    () => new Set(settings.collapsedWorkspaces),
    [settings.collapsedWorkspaces],
  );
  const collapsedArchivedProjectsSet = useMemo(
    () => new Set(settings.collapsedArchivedProjects),
    [settings.collapsedArchivedProjects],
  );
  const collapsedArchivedWorkspacesSet = useMemo(
    () => new Set(settings.collapsedArchivedWorkspaces),
    [settings.collapsedArchivedWorkspaces],
  );

  const toggleProject = useCallback(
    (projectKey: string) => {
      update((cur) => ({
        ...cur,
        collapsedProjects: toggleKeyInList(cur.collapsedProjects, projectKey),
      }));
    },
    [update],
  );

  const toggleWorkspace = useCallback(
    (wsKey: string) => {
      update((cur) => ({
        ...cur,
        collapsedWorkspaces: toggleKeyInList(cur.collapsedWorkspaces, wsKey),
      }));
    },
    [update],
  );

  const toggleArchivedProject = useCallback(
    (projectId: string) => {
      update((cur) => ({
        ...cur,
        collapsedArchivedProjects: toggleKeyInList(cur.collapsedArchivedProjects, projectId),
      }));
    },
    [update],
  );

  const toggleArchivedWorkspace = useCallback(
    (wsId: string) => {
      update((cur) => ({
        ...cur,
        collapsedArchivedWorkspaces: toggleKeyInList(cur.collapsedArchivedWorkspaces, wsId),
      }));
    },
    [update],
  );

  const anyExpanded = useMemo(() => {
    if (
      settings.showPinnedSection &&
      pinnedWorkspaces.length > 0 &&
      !collapsedProjectsSet.has(PINNED_SECTION_KEY)
    ) {
      return true;
    }
    for (const proj of orderedProjects) {
      if (!collapsedProjectsSet.has(proj.key)) return true;
    }
    if (archivedProjects.length > 0 && !settings.archivedSectionCollapsed) {
      return true;
    }
    return false;
  }, [
    settings.showPinnedSection,
    settings.archivedSectionCollapsed,
    pinnedWorkspaces.length,
    orderedProjects,
    archivedProjects.length,
    collapsedProjectsSet,
  ]);

  const toggleExpandCollapseAll = useCallback(() => {
    if (anyExpanded) {
      const allProjKeys = [
        ...(settings.showPinnedSection && pinnedWorkspaces.length > 0 ? [PINNED_SECTION_KEY] : []),
        ...orderedProjects.map((proj) => proj.key),
      ];
      const allWsKeys: string[] = [];
      for (const proj of orderedProjects) {
        for (const ws of proj.workspaces) allWsKeys.push(ws.key);
      }
      const allArchProjIds = archivedProjects.map((proj) => proj.groupKey);
      const allArchWsIds: string[] = [];
      for (const proj of archivedProjects) {
        for (const ws of proj.workspaces) allArchWsIds.push(ws.workspaceId);
      }
      update((cur) => ({
        ...cur,
        collapsedProjects: allProjKeys,
        collapsedWorkspaces: allWsKeys,
        archivedSectionCollapsed: true,
        collapsedArchivedProjects: allArchProjIds,
        collapsedArchivedWorkspaces: allArchWsIds,
      }));
    } else {
      update((cur) => ({
        ...cur,
        collapsedProjects: [],
        collapsedWorkspaces: [],
        archivedSectionCollapsed: false,
        collapsedArchivedProjects: [],
        collapsedArchivedWorkspaces: [],
      }));
    }
  }, [
    anyExpanded,
    settings.showPinnedSection,
    pinnedWorkspaces.length,
    orderedProjects,
    archivedProjects,
    update,
  ]);

  // Actions
  const copyWithToast = useCallback(
    (text: string, label: string) => {
      copyText(text)
        .then(() => toast.show(`Copied ${label}`))
        .catch(() => toast.error("Failed to copy"));
    },
    [toast],
  );

  const openAgentWithSearch = useCallback(
    (ref: AgentRef) => {
      if (settings.searchScope === "content" && trimmedQuery.length > 0) {
        requestChatSearchJump({
          agentId: ref.id,
          hostId: ref.hostId,
          query: trimmedQuery,
        });
      } else {
        clearChatSearch();
      }
      navigation.openAgent(ref);
    },
    [navigation, settings.searchScope, trimmedQuery],
  );

  const openTopStatusSession = useCallback(
    (entry: {
      readonly ref: AgentRef;
      readonly workspaceKey: string;
      readonly projectKey: string | null;
    }) => {
      if (entry.workspaceKey || entry.projectKey) {
        update((cur) => {
          const needExpandProj =
            entry.projectKey !== null && cur.collapsedProjects.includes(entry.projectKey);
          const needExpandWs =
            entry.workspaceKey.length > 0 && cur.collapsedWorkspaces.includes(entry.workspaceKey);
          if (!needExpandProj && !needExpandWs) return cur;
          return {
            ...cur,
            collapsedProjects: needExpandProj
              ? cur.collapsedProjects.filter((k) => k !== entry.projectKey)
              : cur.collapsedProjects,
            collapsedWorkspaces: needExpandWs
              ? cur.collapsedWorkspaces.filter((k) => k !== entry.workspaceKey)
              : cur.collapsedWorkspaces,
          };
        });
      }
      openAgentWithSearch(entry.ref);
    },
    [update, openAgentWithSearch],
  );

  const togglePinWorkspace = useCallback(
    (wsRef: WorkspaceRef, currentlyPinned: boolean) => {
      void paseo.workspaces
        .ref(wsRef)
        .setPinned(!currentlyPinned)
        .catch(() => toast.error("Could not update pin"));
    },
    [paseo, toast],
  );

  const promptRenameActiveWorkspace = useCallback(
    (wsRef: WorkspaceRef, info: { title: string; name: string }) => {
      setRenameDialog({
        modalTitle: "Rename workspace",
        currentName: info.title,
        placeholder: info.name,
        hint: `Leave blank to restore the default name (${info.name}).`,
        allowEmpty: true,
        onSave: async (nextTitle) => {
          try {
            await paseo.workspaces.ref(wsRef).setTitle(nextTitle);
            invalidateArchived();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not rename workspace");
            throw err;
          }
        },
      });
    },
    [paseo, invalidateArchived, toast],
  );

  const promptArchiveWorkspace = useCallback(
    (wsRef: WorkspaceRef, title: string) => {
      setConfirmDialog({
        title: "Archive workspace",
        body: `Archive "${title}" and its open sessions?`,
        confirmLabel: "Archive",
        danger: true,
        onConfirm: async () => {
          try {
            await paseo.workspaces.ref(wsRef).archive();
            invalidateArchived();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not archive workspace");
          }
        },
      });
    },
    [paseo, invalidateArchived, toast],
  );

  const inFlightPruneWsRef = useRef(new Set<string>());
  const clearDeletedWorkspacePinsRef = useRef<(wsKeys: readonly string[]) => void>(() => {});

  const requestPruneIfEmpty = useCallback(
    async (hostId: string, workspaceId: string, wsKey?: string) => {
      if (!hostId || !workspaceId || inFlightPruneWsRef.current.has(workspaceId)) return;
      inFlightPruneWsRef.current.add(workspaceId);
      try {
        const res = await pruneEmptyWorkspace({
          hostId,
          workspaceId,
          protectedWorkspaceIds: getProtectedWorkspaceIdsRef.current(),
        });
        if ((res.deletedWorkspace || res.archivedWorkspace) && wsKey) {
          clearDeletedWorkspacePinsRef.current([wsKey]);
        }
        if (res.deletedWorkspace || res.archivedWorkspace || res.deletedProject) {
          invalidateArchived();
        }
      } catch {
        // Ignore non-local host or transient errors during background pruning.
      } finally {
        inFlightPruneWsRef.current.delete(workspaceId);
      }
    },
    [pruneEmptyWorkspace, invalidateArchived],
  );

  // Enforce Rules 1 & 2 when the user closes the last main-pane tab (Browser, Preview, Terminal, Draft, plugin panel).
  const activeWsRefForPrune = active.workspace;
  useEffect(() => {
    if (!workspaceLayout || !activeWsRefForPrune || layout.compact) return;
    const wsId = activeWsRefForPrune.id;
    const wsKey = activeWsRefForPrune.key;
    const hostId = activeWsRefForPrune.hostId;

    let handle: ReturnType<typeof workspaceLayout>;
    try {
      handle = workspaceLayout(wsId);
    } catch {
      return;
    }

    let prevMainCount = 0;
    let prevHasOther = false;
    try {
      const init = handle.get();
      prevMainCount = getRealMainPaneTabs(init).length;
      prevHasOther = hasOtherOrDraftMainTab(init);
    } catch {
      prevMainCount = 0;
      prevHasOther = false;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = handle.subscribe(() => {
      let nextMainCount = 0;
      let nextHasOther = false;
      try {
        const next = handle.get();
        nextMainCount = getRealMainPaneTabs(next).length;
        nextHasOther = hasOtherOrDraftMainTab(next);
      } catch {
        return;
      }
      const emptiedMain = nextMainCount === 0 && prevMainCount > 0;
      const closedLastOther = !nextHasOther && prevHasOther;
      if (nextHasOther && timer !== null) {
        clearTimeout(timer);
        timer = null;
      } else if (emptiedMain || closedLastOther) {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          try {
            if (hasOtherOrDraftMainTab(handle.get())) return;
          } catch {
            return;
          }
          void requestPruneIfEmpty(hostId, wsId, wsKey);
        }, 250);
      }
      prevMainCount = nextMainCount;
      prevHasOther = nextHasOther;
    });

    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  }, [workspaceLayout, activeWsRefForPrune, layout.compact, requestPruneIfEmpty]);

  // Auto-prune any active workspace whose last live terminal exits (e.g. `exit` in shell or closing tab in top bar).
  const prevTerminalCountsByWsRef = useRef(new Map<string, number>());
  useEffect(() => {
    const prev = prevTerminalCountsByWsRef.current;
    const next = new Map<string, number>();
    for (const [wsKey, entries] of allTerminalsByWs) {
      next.set(wsKey, entries.length);
    }
    for (const [wsKey, prevCount] of prev) {
      const nextCount = next.get(wsKey) ?? 0;
      if (prevCount > 0 && nextCount === 0) {
        const wsRef = activeWorkspaceRefByKey.get(wsKey);
        const wsAgents = workspaceAgentIndex.get(wsKey);
        if (wsRef && (!wsAgents || wsAgents.entries.length === 0)) {
          void requestPruneIfEmpty(wsRef.hostId, wsRef.id, wsKey);
        }
      }
    }
    prevTerminalCountsByWsRef.current = next;
  }, [allTerminalsByWs, activeWorkspaceRefByKey, workspaceAgentIndex, requestPruneIfEmpty]);

  const killTerminal = useCallback(
    async (wsKey: string, termRef: TerminalRef) => {
      try {
        await paseo.terminals.ref(termRef).kill();
        unpinManualTab(wsKey, tabItemKeyForTerminal(termRef.id));
        const wsRef = activeWorkspaceRefByKey.get(wsKey);
        if (wsRef) {
          void requestPruneIfEmpty(termRef.hostId, wsRef.id, wsKey);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not close terminal");
      }
    },
    [paseo, toast, unpinManualTab, activeWorkspaceRefByKey, requestPruneIfEmpty],
  );

  // Sync live Paseo theme colors to Sidebarly's compact Usage sidebar icons & chat search navigator.
  useEffect(() => {
    registerSidebarThemeColors({
      foreground: p.foreground,
      foregroundMuted: p.foregroundMuted,
    });
    setChatSearchTheme({
      surface1: p.surface1,
      surface2: p.surface2,
      border: p.border,
      foreground: p.foreground,
      foregroundMuted: p.foregroundMuted,
      accent: p.accent,
    });
  }, [p.surface1, p.surface2, p.border, p.foreground, p.foregroundMuted, p.accent]);

  // Bridge top-bar terminal × close directly to the sidebar trash-can killTerminal handler.
  useEffect(() => {
    return registerTerminalKillBridge((terminalId, serverId) => {
      for (const [wsKey, entries] of allTerminalsByWsRef.current.entries()) {
        const hit = entries.find(
          (entry) =>
            entry.ref.id === terminalId && (!serverId || entry.ref.hostId === serverId),
        );
        if (hit) {
          void killTerminal(wsKey, hit.ref);
          return true;
        }
      }
      return false;
    });
  }, [killTerminal]);

  const promptRenameBrowser = useCallback(
    (browser: BrowserTabEntry) => {
      const defaultTitle = formatBrowserDefaultTitle(browser);
      setRenameDialog({
        modalTitle: "Rename browser tab",
        currentName: browser.customTitle?.trim() || browser.displayTitle,
        placeholder: defaultTitle,
        hint: `Leave blank to restore the page title (${defaultTitle}).`,
        allowEmpty: true,
        onSave: async (nextTitle) => {
          try {
            await renameBrowserTabRemote(browser.browserId, nextTitle);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not rename browser tab");
            throw err;
          }
        },
      });
    },
    [toast],
  );

  // Bridge Paseo's native desktop/mobile tab context menu "Copy browser id" action to toast feedback.
  useEffect(() => {
    return registerBrowserCopyIdBridge((browserId) => {
      copyWithToast(browserId, "browser ID");
    });
  }, [copyWithToast]);

  // Bridge Paseo's native desktop/mobile tab menu "Rename" fallback to Sidebarly's RenameModal.
  useEffect(() => {
    return registerBrowserRenameBridge((browserId) => {
      const browser = syncedBrowserState.byId.get(browserId);
      if (browser) {
        promptRenameBrowser(browser);
      } else {
        setRenameDialog({
          modalTitle: "Rename browser tab",
          currentName: "",
          placeholder: "Browser tab name",
          hint: "Leave blank to restore the page title.",
          allowEmpty: true,
          onSave: async (nextTitle) => {
            try {
              await renameBrowserTabRemote(browserId, nextTitle);
            } catch (err) {
              toast.error(err instanceof Error ? err.message : "Could not rename browser tab");
              throw err;
            }
          },
        });
      }
    });
  }, [syncedBrowserState.byId, promptRenameBrowser, toast]);

  // Bridge remote browser launch from Mobile to mount an unvisited workspace on Mac Desktop.
  useEffect(() => {
    return registerWorkspaceOpenBridge((workspaceId) => {
      const wsRef = activeWorkspaceRefById.get(workspaceId);
      if (!wsRef) return false;
      navigation.openWorkspace(wsRef);
      return true;
    });
  }, [activeWorkspaceRefById, navigation]);

  const openBrowserTab = useCallback(
    (wsRef: WorkspaceRef, browser: BrowserTabEntry) => {
      expandCollapsedWorkspace(wsRef.key);
      if (isElectronDesktopRuntime()) {
        if (workspaceLayout) {
          try {
            const handle = workspaceLayout(wsRef.id);
            const existing = handle
              .get()
              .tabs.find(
                (t) =>
                  t.panelId === "paseo/browser" &&
                  String(t.params.browserId ?? "") === browser.browserId,
              );
            if (existing) {
              handle.focus(existing.id);
            } else {
              handle.open(
                { panelId: "paseo/browser", params: { browserId: browser.browserId } },
                { intent: "reveal" },
              );
            }
          } catch {
            // Fall through to opening workspace.
          }
        }
        navigation.openWorkspace(wsRef);
        dismiss();
        return;
      }

      // Mobile & non-Electron Web: open Sidebarly's interactive Remote Browser panel for this browserId.
      if (workspaceLayout) {
        try {
          workspaceLayout(wsRef.id).open(
            { panelId: REMOTE_BROWSER_PANEL_ID, params: { browserId: browser.browserId } },
            { intent: "reveal" },
          );
        } catch {
          toast.error("Could not open remote browser tab");
          return;
        }
      }
      navigation.openWorkspace(wsRef);
      dismiss();
    },
    [expandCollapsedWorkspace, workspaceLayout, navigation, dismiss, toast],
  );

  const launchRemoteBrowserTab = useCallback(
    async (wsRef: WorkspaceRef) => {
      expandCollapsedWorkspace(wsRef.key);
      if (!syncedBrowserState.hostOnline) {
        toast.error("Open Paseo Desktop on your Mac to launch a browser tab");
        return;
      }
      try {
        const res = await browserRemoteCommand({
          command: "new_tab",
          workspaceId: wsRef.id,
        });
        if (!res.ok || !res.browserId) {
          toast.error(res.error ?? "Could not open browser tab on Mac");
          return;
        }
        markBrowserTabLaunching(res.browserId);
        if (workspaceLayout) {
          try {
            workspaceLayout(wsRef.id).open(
              { panelId: REMOTE_BROWSER_PANEL_ID, params: { browserId: res.browserId } },
              { intent: "reveal" },
            );
          } catch {
            // Ignore layout errors; workspace navigation still runs below.
          }
        }
        navigation.openWorkspace(wsRef);
        dismiss();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not open browser tab");
      }
    },
    [
      expandCollapsedWorkspace,
      syncedBrowserState.hostOnline,
      browserRemoteCommand,
      workspaceLayout,
      navigation,
      dismiss,
      toast,
    ],
  );

  // Bridge Mobile topbar Workspace tabs footer "Browser" button to launch a remote browser tab.
  useEffect(() => {
    return registerBrowserLaunchBridge((workspaceId) => {
      const wsRef = activeWorkspaceRefById.get(workspaceId);
      if (wsRef) {
        void launchRemoteBrowserTab(wsRef);
      } else {
        toast.error("Workspace unavailable for browser launch");
      }
    });
  }, [activeWorkspaceRefById, launchRemoteBrowserTab, toast]);

  const closeBrowserTab = useCallback(
    async (wsKey: string, wsRef: WorkspaceRef, browser: BrowserTabEntry) => {
      if (isElectronDesktopRuntime()) {
        if (!workspaceLayout) return;
        try {
          const handle = workspaceLayout(wsRef.id);
          const matching = handle
            .get()
            .tabs.find(
              (t) =>
                t.panelId === "paseo/browser" &&
                String(t.params.browserId ?? "") === browser.browserId,
            );
          if (matching) {
            handle.close(matching.id);
          }
          unpinManualTab(wsKey, tabItemKeyForBrowser(browser.browserId));
          if (!hasOtherOrDraftMainTab(handle.get())) {
            void requestPruneIfEmpty(wsRef.hostId, wsRef.id, wsKey);
          }
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "Could not close browser tab");
        }
        return;
      }

      // Close any local remote-browser panel tab on this device, and close the tab on Mac Desktop.
      markBrowserTabClosedBySidebar(browser.browserId);
      removeLocalBrowserTabOptimistic(browser.browserId);
      if (workspaceLayout) {
        try {
          const handle = workspaceLayout(wsRef.id);
          const localTabs = handle
            .get()
            .tabs.filter(
              (t) =>
                (t.panelId === "sidebarly/remote-browser" ||
                  t.panelId.endsWith("/remote-browser")) &&
                String(t.params.browserId ?? "") === browser.browserId,
            );
          for (const t of localTabs) {
            handle.close(t.id);
          }
        } catch {
          // Ignore local close errors.
        }
      }
      unpinManualTab(wsKey, tabItemKeyForBrowser(browser.browserId));
      try {
        const res = await browserRemoteCommand({
          command: "close_tab",
          workspaceId: wsRef.id,
          browserId: browser.browserId,
        });
        if (!res.ok && res.error) {
          toast.error(res.error);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not close browser tab");
      }
    },
    [workspaceLayout, unpinManualTab, requestPruneIfEmpty, browserRemoteCommand, toast],
  );

  const focusDraftTab = useCallback(
    (wsRef: WorkspaceRef, tabId: string) => {
      markPendingRemoteDraftFocus(wsRef.id, tabId);
      if (workspaceLayout) {
        try {
          workspaceLayout(wsRef.id).focus(tabId);
        } catch {
          // Ignore if unavailable on another host or pending mount.
        }
      }
      navigation.openWorkspace(wsRef);
    },
    [workspaceLayout, navigation],
  );

  const closeDraftTab = useCallback(
    (wsKey: string, wsRef: WorkspaceRef, tabId: string) => {
      const isPendingRemote = Boolean(
        pendingRemoteDraftsByWsId.get(wsRef.id)?.some((d) => d.draftId === tabId),
      );
      if (isPendingRemote) {
        dismissPendingRemoteDraft(wsRef.id, tabId);
        unpinManualTab(wsKey, tabItemKeyForDraft(tabId));
        return;
      }
      if (!workspaceLayout) return;
      try {
        const handle = workspaceLayout(wsRef.id);
        handle.close(tabId);
        unpinManualTab(wsKey, tabItemKeyForDraft(tabId));
        if (!hasOtherOrDraftMainTab(handle.get())) {
          void requestPruneIfEmpty(wsRef.hostId, wsRef.id, wsKey);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not close tab");
      }
    },
    [
      pendingRemoteDraftsByWsId,
      workspaceLayout,
      unpinManualTab,
      requestPruneIfEmpty,
      toast,
    ],
  );

  const archiveAgent = useCallback(
    async (wsKey: string, agentRef: AgentRef) => {
      try {
        await paseo.agents.ref(agentRef).archive();
        unpinManualTab(wsKey, tabItemKeyForAgent(agentRef.id));
        const wsRef = activeWorkspaceRefByKey.get(wsKey);
        if (wsRef) {
          await requestPruneIfEmpty(agentRef.hostId, wsRef.id, wsKey);
        }
        invalidateArchived();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not archive session");
      }
    },
    [paseo, toast, unpinManualTab, activeWorkspaceRefByKey, requestPruneIfEmpty, invalidateArchived],
  );

  const promptRenameSession = useCallback(
    (hostId: string, agentId: string, currentTitle: string) => {
      setRenameDialog({
        modalTitle: "Rename session",
        currentName: currentTitle,
        placeholder: "Session name",
        allowEmpty: false,
        onSave: async (nextTitle) => {
          if (!nextTitle) return;
          try {
            await renameAgent({ hostId, agentId, name: nextTitle });
            invalidateArchived();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not rename session");
            throw err;
          }
        },
      });
    },
    [renameAgent, invalidateArchived, toast],
  );

  const promptRenameTerminal = useCallback(
    (hostId: string, terminalId: string, currentTitle: string) => {
      setRenameDialog({
        modalTitle: "Rename terminal",
        currentName: currentTitle,
        placeholder: "Terminal title",
        allowEmpty: false,
        onSave: async (nextTitle) => {
          if (!nextTitle) return;
          try {
            await renameTerminal({ hostId, terminalId, title: nextTitle });
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not rename terminal");
            throw err;
          }
        },
      });
    },
    [renameTerminal, toast],
  );

  const promptArchiveSession = useCallback(
    (wsKey: string, agentRef: AgentRef, info: { title: string; running: boolean }) => {
      if (info.running) {
        setConfirmDialog({
          title: "Archive running session",
          body: `"${info.title}" is currently running. Archive it anyway?`,
          confirmLabel: "Archive",
          danger: true,
          onConfirm: () => archiveAgent(wsKey, agentRef),
        });
      } else {
        void archiveAgent(wsKey, agentRef);
      }
    },
    [archiveAgent],
  );

  const handleRestoreWorkspace = useCallback(
    async (hostId: string, wsId: string, name: string) => {
      const targetHostId = hostId || archivedHostId;
      if (!targetHostId) return;
      try {
        await restoreWorkspace({ hostId: targetHostId, workspaceId: wsId });
        invalidateArchived();
        toast.show(`Unarchived workspace ${name}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not unarchive workspace");
      }
    },
    [archivedHostId, restoreWorkspace, invalidateArchived, toast],
  );

  const runUnarchiveWorkspaceSessions = useCallback(
    async (ws: HostArchivedWorkspaceItem, displayName: string) => {
      const targetHostId = ws.hostId || archivedHostId;
      if (!targetHostId) return;
      const agentIds = ws.sessions.map((s) => s.id);
      if (agentIds.length === 0) return;
      try {
        const res = await unarchiveWorkspaceSessions({
          hostId: targetHostId,
          workspaceId: ws.workspaceId,
          agentIds,
        });
        if (res.unarchivedCount > 0) {
          queueUnarchivedAgentTabs(ws.workspaceId, agentIds, res.failedCount === 0);
        }
        invalidateArchived();
        if (res.failedCount > 0) {
          toast.show(
            `Unarchived ${res.unarchivedCount} in ${displayName} (${res.failedCount} failed)`,
          );
        } else {
          toast.show(
            `Unarchived ${res.unarchivedCount} ${res.unarchivedCount === 1 ? "session" : "sessions"} in ${displayName}`,
          );
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not unarchive sessions");
      }
    },
    [archivedHostId, unarchiveWorkspaceSessions, queueUnarchivedAgentTabs, invalidateArchived, toast],
  );

  const handleUnarchiveWorkspace = useCallback(
    (ws: HostArchivedWorkspaceItem, displayName: string) => {
      if (ws.isWorkspaceArchived) {
        void handleRestoreWorkspace(ws.hostId, ws.workspaceId, displayName);
        return;
      }
      const count = ws.sessions.length;
      if (count === 0) return;
      if (count > 5) {
        setConfirmDialog({
          title: "Unarchive sessions",
          body: `Unarchive all ${count} archived sessions in "${displayName}"?`,
          confirmLabel: "Unarchive all",
          danger: false,
          onConfirm: () => runUnarchiveWorkspaceSessions(ws, displayName),
        });
      } else {
        void runUnarchiveWorkspaceSessions(ws, displayName);
      }
    },
    [handleRestoreWorkspace, runUnarchiveWorkspaceSessions],
  );

  const handleUnarchiveSession = useCallback(
    async (ws: HostArchivedWorkspaceItem, session: ArchivedSessionItem) => {
      const targetHostId = ws.hostId || archivedHostId;
      if (!targetHostId) return;
      const title = session.title?.trim() || "Untitled session";
      try {
        await unarchiveAgent({
          hostId: targetHostId,
          agentId: session.id,
          workspaceId: ws.workspaceId,
          isWorkspaceArchived: ws.isWorkspaceArchived,
        });
        queueUnarchivedAgentTabs(ws.workspaceId, [session.id], !ws.isWorkspaceArchived);
        invalidateArchived();
        toast.show(
          ws.isWorkspaceArchived
            ? `Unarchived ${title} and workspace ${ws.name}`
            : `Unarchived ${title}`,
        );
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not unarchive session");
      }
    },
    [archivedHostId, unarchiveAgent, queueUnarchivedAgentTabs, invalidateArchived, toast],
  );

  const promptRenameArchivedWorkspace = useCallback(
    (ws: HostArchivedWorkspaceItem, info: { title: string; rawName: string }) => {
      const liveRef = !ws.isWorkspaceArchived
        ? (activeWorkspaceRefById.get(ws.workspaceId) ?? null)
        : null;
      if (liveRef) {
        promptRenameActiveWorkspace(liveRef, { title: info.title, name: info.rawName });
        return;
      }
      const targetHostId = ws.hostId || archivedHostId;
      if (!targetHostId) return;
      setRenameDialog({
        modalTitle: "Rename workspace",
        currentName: info.title,
        placeholder: info.rawName,
        hint: `Leave blank to restore the default name (${info.rawName}).`,
        allowEmpty: true,
        onSave: async (nextTitle) => {
          try {
            await renameWorkspace({
              hostId: targetHostId,
              workspaceId: ws.workspaceId,
              title: nextTitle,
            });
            invalidateArchived();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not rename workspace");
            throw err;
          }
        },
      });
    },
    [
      activeWorkspaceRefById,
      promptRenameActiveWorkspace,
      archivedHostId,
      renameWorkspace,
      invalidateArchived,
      toast,
    ],
  );

  const clearDeletedWorkspacePins = useCallback(
    (wsKeys: readonly string[]) => {
      if (wsKeys.length === 0) return;
      update((cur) => {
        let changed = false;
        const nextPins = { ...cur.manualTabPins };
        for (const k of wsKeys) {
          if (k in nextPins) {
            delete nextPins[k];
            changed = true;
          }
        }
        const nextWsPins = { ...cur.manualWorkspacePins };
        for (const [projKey, projMap] of Object.entries(nextWsPins)) {
          let projChanged = false;
          const copy = { ...projMap };
          for (const k of wsKeys) {
            if (k in copy) {
              delete copy[k];
              projChanged = true;
            }
          }
          if (projChanged) {
            changed = true;
            if (Object.keys(copy).length === 0) delete nextWsPins[projKey];
            else nextWsPins[projKey] = copy;
          }
        }
        return changed
          ? { ...cur, manualTabPins: nextPins, manualWorkspacePins: nextWsPins }
          : cur;
      });
    },
    [update],
  );

  clearDeletedWorkspacePinsRef.current = clearDeletedWorkspacePins;

  const promptDeleteActiveSession = useCallback(
    (wsKey: string, agentRef: AgentRef, info: { title: string; running: boolean }) => {
      const wsId = activeWorkspaceRefByKey.get(wsKey)?.id;
      setConfirmDialog({
        title: "Delete session permanently",
        body: info.running
          ? `"${info.title}" is currently running. Permanently delete this session and erase its conversation history? This cannot be undone.`
          : `Permanently delete "${info.title}" and erase its conversation history? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            const res = await deleteAgent({
              hostId: agentRef.hostId,
              agentId: agentRef.id,
              workspaceId: wsId,
              protectedWorkspaceIds: getProtectedWorkspaceIdsRef.current(),
            });
            if (res.deletedWorkspace || res.archivedWorkspace) {
              clearDeletedWorkspacePins([wsKey]);
            } else {
              unpinManualTab(wsKey, tabItemKeyForAgent(agentRef.id));
            }
            invalidateArchived();
            toast.show(
              res.deletedProject
                ? `Deleted ${info.title} and empty project`
                : res.deletedWorkspace
                  ? `Deleted ${info.title} and empty workspace`
                  : res.archivedWorkspace
                    ? `Deleted ${info.title} · workspace moved to Archived`
                    : `Deleted ${info.title}`,
            );
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete session");
          }
        },
      });
    },
    [
      activeWorkspaceRefByKey,
      deleteAgent,
      clearDeletedWorkspacePins,
      unpinManualTab,
      invalidateArchived,
      toast,
    ],
  );

  const promptDeleteArchivedSession = useCallback(
    (wsHostId: string, session: ArchivedSessionItem) => {
      const targetHostId = wsHostId || archivedHostId;
      if (!targetHostId) return;
      const title = session.title?.trim() || "Untitled session";
      setConfirmDialog({
        title: "Delete archived session permanently",
        body: `Permanently delete archived session "${title}" and erase its conversation history? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            const res = await deleteAgent({
              hostId: targetHostId,
              agentId: session.id,
              workspaceId: session.workspaceId,
              protectedWorkspaceIds: getProtectedWorkspaceIdsRef.current(),
            });
            invalidateArchived();
            toast.show(
              res.deletedProject
                ? `Deleted ${title} and empty project`
                : res.deletedWorkspace
                  ? `Deleted ${title} and empty workspace`
                  : `Deleted ${title}`,
            );
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete session");
          }
        },
      });
    },
    [archivedHostId, deleteAgent, invalidateArchived, toast],
  );

  const promptDeleteActiveWorkspace = useCallback(
    (wsRef: WorkspaceRef, title: string) => {
      setConfirmDialog({
        title: "Delete workspace permanently",
        body: `Permanently delete workspace "${title}" along with all sessions and terminals inside it? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            await deleteWorkspace({
              hostId: wsRef.hostId,
              workspaceId: wsRef.id,
              mode: "active",
            });
            clearDeletedWorkspacePins([wsRef.key]);
            invalidateArchived();
            toast.show(`Deleted workspace ${title}`);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete workspace");
          }
        },
      });
    },
    [deleteWorkspace, clearDeletedWorkspacePins, invalidateArchived, toast],
  );

  const promptDeleteArchivedWorkspace = useCallback(
    (ws: HostArchivedWorkspaceItem, displayName: string) => {
      const targetHostId = ws.hostId || archivedHostId;
      if (!targetHostId) return;
      const count = ws.sessions.length;
      const isLabel = !ws.isWorkspaceArchived;
      setConfirmDialog({
        title: isLabel ? "Delete archived sessions permanently" : "Delete archived workspace permanently",
        body: isLabel
          ? `Permanently delete ${count} archived ${count === 1 ? "session" : "sessions"} under "${displayName}" and remove this archived label? The active workspace "${displayName}" and its active tabs will not be affected. This cannot be undone.`
          : `Permanently delete archived workspace "${displayName}"${count > 0 ? ` and all ${count} archived ${count === 1 ? "session" : "sessions"} inside it` : ""}? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            await deleteWorkspace({
              hostId: targetHostId,
              workspaceId: ws.workspaceId,
              mode: isLabel ? "archived-label" : "archived-workspace",
            });
            invalidateArchived();
            toast.show(
              isLabel
                ? `Deleted archived sessions in ${displayName}`
                : `Deleted archived workspace ${displayName}`,
            );
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete archived workspace");
          }
        },
      });
    },
    [archivedHostId, deleteWorkspace, invalidateArchived, toast],
  );

  const promptDeleteActiveProject = useCallback(
    (
      projectKey: string,
      projectRef: ProjectRef | null,
      title: string,
      wsRefs: readonly WorkspaceRef[],
    ) => {
      const hostId = projectRef?.hostId ?? wsRefs[0]?.hostId ?? archivedHostId;
      if (!hostId) return;
      const projectId = projectRef?.id ?? projectKey;
      setConfirmDialog({
        title: "Delete project permanently",
        body: `Permanently delete project "${title}", all of its workspaces, and every session and terminal within? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            await deleteProject({
              hostId,
              projectId,
              mode: "active",
              workspaces: wsRefs.map((ref) => ({
                workspaceId: ref.id,
                isWorkspaceArchived: false,
              })),
            });
            clearDeletedWorkspacePins(wsRefs.map((ref) => ref.key));
            update((cur) => {
              const hasProjPin = projectKey in cur.manualProjectPins;
              const hasWsScope = projectKey in cur.manualWorkspacePins;
              if (!hasProjPin && !hasWsScope) return cur;
              const nextProjPins = { ...cur.manualProjectPins };
              delete nextProjPins[projectKey];
              const nextWsPins = { ...cur.manualWorkspacePins };
              delete nextWsPins[projectKey];
              return {
                ...cur,
                manualProjectPins: nextProjPins,
                manualWorkspacePins: nextWsPins,
              };
            });
            invalidateArchived();
            toast.show(`Deleted project ${title}`);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete project");
          }
        },
      });
    },
    [archivedHostId, deleteProject, clearDeletedWorkspacePins, update, invalidateArchived, toast],
  );

  const promptDeleteArchivedProject = useCallback(
    (proj: ArchivedProjectGroup) => {
      const targetHostId = proj.hostId || archivedHostId;
      if (!targetHostId) return;
      const isActiveLabel =
        activeProjectIdsSet.has(proj.projectId) ||
        proj.workspaces.some((w) => !w.isWorkspaceArchived);
      const archivedWsCount = proj.workspaces.filter((w) => w.isWorkspaceArchived).length;
      const sessionCount = proj.workspaces.reduce((acc, w) => acc + w.sessions.length, 0);
      setConfirmDialog({
        title: isActiveLabel
          ? "Delete archived items permanently"
          : "Delete archived project permanently",
        body: isActiveLabel
          ? `Permanently delete ${archivedWsCount > 0 ? `${archivedWsCount} archived ${archivedWsCount === 1 ? "workspace" : "workspaces"} and ` : ""}${sessionCount} archived ${sessionCount === 1 ? "session" : "sessions"} under "${proj.projectName}"? The active project and any active workspaces will not be affected. This cannot be undone.`
          : `Permanently delete all ${proj.workspaces.length} archived ${proj.workspaces.length === 1 ? "workspace" : "workspaces"} and ${sessionCount} archived ${sessionCount === 1 ? "session" : "sessions"} under "${proj.projectName}"? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            await deleteProject({
              hostId: targetHostId,
              projectId: proj.projectId,
              mode: "archived",
              workspaces: proj.workspaces.map((w) => ({
                workspaceId: w.workspaceId,
                isWorkspaceArchived: w.isWorkspaceArchived,
              })),
            });
            invalidateArchived();
            toast.show(`Deleted archived items in ${proj.projectName}`);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete archived project");
          }
        },
      });
    },
    [archivedHostId, activeProjectIdsSet, deleteProject, invalidateArchived, toast],
  );

  const openProjectContextMenu = useCallback(
    (
      x: number,
      y: number,
      projectKey: string,
      projectRef: ProjectRef | null,
      title: string,
      rootPath: string | null,
      wsRefs: readonly WorkspaceRef[],
    ) => {
      const items: ContextMenuItem[] = [];
      if (projectRef) {
        items.push({
          id: "new-workspace",
          label: "New workspace",
          icon: "Plus",
          onPress: () => navigation.openProject(projectRef),
        });
      }
      if (Boolean(settings.manualProjectPins[projectKey])) {
        items.push({
          id: "unpin-project-order",
          label: "Unpin (restore project order)",
          icon: "PinOff",
          separatorBefore: items.length > 0,
          onPress: () => unpinManualProject(projectKey),
        });
      }
      if (wsRefs.length > 0) {
        const wsKeys = wsRefs.map((r) => r.key);
        const allWsCollapsed = wsKeys.every((k) => collapsedWorkspacesSet.has(k));
        items.push({
          id: "toggle-all-ws",
          label: allWsCollapsed ? "Expand all workspaces" : "Collapse all workspaces",
          icon: allWsCollapsed ? "ChevronsUpDown" : "ChevronsDownUp",
          onPress: () => {
            update((cur) => {
              const set = new Set(cur.collapsedWorkspaces);
              if (allWsCollapsed) {
                for (const k of wsKeys) set.delete(k);
              } else {
                for (const k of wsKeys) set.add(k);
              }
              return { ...cur, collapsedWorkspaces: [...set] };
            });
          },
        });
      }
      if (rootPath) {
        items.push({
          id: "copy-path",
          label: "Copy project path",
          icon: "Copy",
          separatorBefore: items.length > 0,
          onPress: () => copyWithToast(rootPath, "path"),
        });
      }
      items.push(
        {
          id: "hide-project",
          label: "Hide project",
          icon: "EyeOff",
          separatorBefore: true,
          onPress: () => {
            update((cur) => {
              const nextHidden = cur.hiddenProjects.includes(projectKey)
                ? cur.hiddenProjects
                : [...cur.hiddenProjects, projectKey];
              if (nextHidden === cur.hiddenProjects && !(projectKey in cur.manualProjectPins)) {
                return cur;
              }
              const nextProjPins = { ...cur.manualProjectPins };
              delete nextProjPins[projectKey];
              return { ...cur, hiddenProjects: nextHidden, manualProjectPins: nextProjPins };
            });
            toast.show(`Hid ${title} (restore in Sidebarly settings)`);
          },
        },
        {
          id: "delete-project",
          label: "Delete project…",
          icon: "Trash2",
          danger: true,
          onPress: () => promptDeleteActiveProject(projectKey, projectRef, title, wsRefs),
        },
      );
      setMenu({ title, subtitle: rootPath ?? undefined, x, y, items });
    },
    [
      navigation,
      settings.manualProjectPins,
      unpinManualProject,
      collapsedWorkspacesSet,
      update,
      copyWithToast,
      toast,
      promptDeleteActiveProject,
    ],
  );

  const openWorkspaceContextMenu = useCallback(
    (
      x: number,
      y: number,
      wsRef: WorkspaceRef,
      info: { title: string; name: string; directory: string; pinned: boolean },
      orderPin?: { readonly projKey: string; readonly pinned: boolean },
    ) => {
      const items: ContextMenuItem[] = [
        {
          id: "pin-workspace",
          label: info.pinned ? "Unpin workspace" : "Pin workspace",
          icon: info.pinned ? "PinOff" : "Pin",
          onPress: () => togglePinWorkspace(wsRef, info.pinned),
        },
        ...(orderPin?.pinned
          ? [
              {
                id: "unpin-workspace-order",
                label: "Unpin (restore workspace order)",
                icon: "PinOff",
                onPress: () => unpinManualWorkspace(orderPin.projKey, wsRef.key),
              },
            ]
          : []),
        {
          id: "rename-workspace",
          label: "Rename workspace…",
          icon: "Pencil",
          onPress: () => promptRenameActiveWorkspace(wsRef, info),
        },
        {
          id: "copy-dir",
          label: "Copy path",
          icon: "Copy",
          onPress: () => copyWithToast(info.directory, "path"),
        },
        {
          id: "archive-workspace",
          label: "Archive workspace…",
          icon: "Archive",
          separatorBefore: true,
          onPress: () => promptArchiveWorkspace(wsRef, info.title),
        },
        {
          id: "delete-workspace",
          label: "Delete workspace…",
          icon: "Trash2",
          danger: true,
          onPress: () => promptDeleteActiveWorkspace(wsRef, info.title),
        },
      ];
      setMenu({ title: info.title, subtitle: info.directory, x, y, items });
    },
    [
      togglePinWorkspace,
      unpinManualWorkspace,
      promptRenameActiveWorkspace,
      copyWithToast,
      promptArchiveWorkspace,
      promptDeleteActiveWorkspace,
    ],
  );

  const openSessionContextMenu = useCallback(
    (
      x: number,
      y: number,
      wsKey: string,
      agentRef: AgentRef,
      info: { title: string; id: string; running: boolean; pinned: boolean },
    ) => {
      const items: ContextMenuItem[] = [
        {
          id: "open-session",
          label: "Open session",
          icon: "MessageSquare",
          onPress: () => openAgentWithSearch(agentRef),
        },
      ];
      if (info.pinned) {
        items.push({
          id: "unpin-session",
          label: "Unpin (restore tab order)",
          icon: "PinOff",
          separatorBefore: true,
          onPress: () => unpinManualTab(wsKey, tabItemKeyForAgent(agentRef.id)),
        });
      }
      items.push(
        {
          id: "rename-session",
          label: "Rename session…",
          icon: "Pencil",
          separatorBefore: !info.pinned,
          onPress: () => promptRenameSession(agentRef.hostId, agentRef.id, info.title),
        },
        {
          id: "copy-id",
          label: "Copy agent ID",
          icon: "Copy",
          onPress: () => copyWithToast(info.id, "agent ID"),
        },
        {
          id: "archive-session",
          label: info.running ? "Archive session…" : "Archive session",
          icon: "Archive",
          separatorBefore: true,
          onPress: () => promptArchiveSession(wsKey, agentRef, info),
        },
        {
          id: "delete-session",
          label: "Delete session…",
          icon: "Trash2",
          danger: true,
          onPress: () => promptDeleteActiveSession(wsKey, agentRef, info),
        },
      );
      setMenu({ title: info.title, x, y, items });
    },
    [
      navigation,
      unpinManualTab,
      promptRenameSession,
      copyWithToast,
      promptArchiveSession,
      promptDeleteActiveSession,
    ],
  );

  const openTerminalContextMenu = useCallback(
    (
      x: number,
      y: number,
      wsKey: string,
      termRef: TerminalRef,
      info: { title: string; id: string; isScript: boolean; pinned: boolean },
    ) => {
      const kind = info.isScript ? "script" : "terminal";
      const items: ContextMenuItem[] = [
        {
          id: "open-terminal",
          label: `Open ${kind}`,
          icon: info.isScript ? "Play" : "SquareTerminal",
          onPress: () => navigation.openTerminal(termRef),
        },
      ];
      if (info.pinned) {
        items.push({
          id: "unpin-terminal",
          label: "Unpin (restore tab order)",
          icon: "PinOff",
          separatorBefore: true,
          onPress: () => unpinManualTab(wsKey, tabItemKeyForTerminal(termRef.id)),
        });
      }
      items.push(
        {
          id: "rename-terminal",
          label: `Rename ${kind}…`,
          icon: "Pencil",
          separatorBefore: !info.pinned,
          onPress: () => promptRenameTerminal(termRef.hostId, termRef.id, info.title),
        },
        {
          id: "copy-id",
          label: "Copy terminal ID",
          icon: "Copy",
          onPress: () => copyWithToast(info.id, "terminal ID"),
        },
        {
          id: "close-terminal",
          label: `Close ${kind}`,
          icon: "Trash2",
          danger: true,
          separatorBefore: true,
          onPress: () => void killTerminal(wsKey, termRef),
        },
      );
      setMenu({ title: info.title, x, y, items });
    },
    [navigation, unpinManualTab, promptRenameTerminal, copyWithToast, killTerminal],
  );

  const openDraftContextMenu = useCallback(
    (
      x: number,
      y: number,
      wsKey: string,
      wsRef: WorkspaceRef,
      tabId: string,
      info: { title: string; pinned: boolean },
    ) => {
      const items: ContextMenuItem[] = [
        {
          id: "open-draft",
          label: "Open tab",
          icon: "SquarePen",
          onPress: () => focusDraftTab(wsRef, tabId),
        },
      ];
      if (info.pinned) {
        items.push({
          id: "unpin-draft",
          label: "Unpin (restore tab order)",
          icon: "PinOff",
          separatorBefore: true,
          onPress: () => unpinManualTab(wsKey, tabItemKeyForDraft(tabId)),
        });
      }
      items.push({
        id: "close-draft",
        label: "Close tab",
        icon: "X",
        danger: true,
        separatorBefore: true,
        onPress: () => closeDraftTab(wsKey, wsRef, tabId),
      });
      setMenu({ title: info.title, x, y, items });
    },
    [focusDraftTab, unpinManualTab, closeDraftTab],
  );

  const openBrowserContextMenu = useCallback(
    (
      x: number,
      y: number,
      wsKey: string,
      wsRef: WorkspaceRef,
      browser: BrowserTabEntry,
      info: { title: string; url: string; browserId: string; pinned: boolean },
    ) => {
      const items: ContextMenuItem[] = [
        {
          id: "open-browser",
          label: "Open browser tab",
          icon: "Globe",
          onPress: () => openBrowserTab(wsRef, browser),
        },
      ];
      if (info.pinned) {
        items.push({
          id: "unpin-browser",
          label: "Unpin (restore tab order)",
          icon: "PinOff",
          separatorBefore: true,
          onPress: () => unpinManualTab(wsKey, tabItemKeyForBrowser(info.browserId)),
        });
      }
      items.push(
        {
          id: "rename-browser",
          label: "Rename browser tab…",
          icon: "Pencil",
          separatorBefore: !info.pinned,
          onPress: () => promptRenameBrowser(browser),
        },
        {
          id: "copy-id",
          label: "Copy browser ID",
          icon: "Copy",
          onPress: () => copyWithToast(info.browserId, "browser ID"),
        },
      );
      if (info.url && info.url !== "about:blank") {
        items.push({
          id: "copy-url",
          label: "Copy URL",
          icon: "Link",
          onPress: () => copyWithToast(info.url, "URL"),
        });
      }
      if (/^https?:\/\//i.test(info.url)) {
        items.push({
          id: "open-external",
          label: "Open in device browser",
          icon: "ExternalLink",
          onPress: () => {
            void Linking.openURL(info.url).catch(() => toast.error("Could not open URL"));
          },
        });
      }
      items.push({
        id: "close-browser",
        label: "Close browser tab",
        icon: "Trash2",
        danger: true,
        separatorBefore: true,
        onPress: () => void closeBrowserTab(wsKey, wsRef, browser),
      });
      setMenu({
        title: info.title,
        subtitle: info.url && info.url !== "about:blank" ? info.url : info.browserId.slice(0, 8),
        x,
        y,
        items,
      });
    },
    [openBrowserTab, unpinManualTab, promptRenameBrowser, copyWithToast, closeBrowserTab, toast],
  );

  const openArchivedProjectContextMenu = useCallback(
    (x: number, y: number, proj: ArchivedProjectGroup) => {
      const isLabel =
        activeProjectIdsSet.has(proj.projectId) ||
        proj.workspaces.some((w) => !w.isWorkspaceArchived);
      const items: ContextMenuItem[] = [];
      if (proj.projectRootPath) {
        items.push({
          id: "copy-path",
          label: "Copy project path",
          icon: "Copy",
          onPress: () => copyWithToast(proj.projectRootPath, "path"),
        });
      }
      items.push({
        id: "delete-archived-project",
        label: isLabel ? "Delete archived items…" : "Delete archived project…",
        icon: "Trash2",
        danger: true,
        separatorBefore: items.length > 0,
        onPress: () => promptDeleteArchivedProject(proj),
      });
      setMenu({
        title: proj.projectName,
        subtitle: proj.projectRootPath || undefined,
        x,
        y,
        items,
      });
    },
    [activeProjectIdsSet, copyWithToast, promptDeleteArchivedProject],
  );

  const openArchivedWorkspaceContextMenu = useCallback(
    (
      x: number,
      y: number,
      ws: HostArchivedWorkspaceItem,
      info: { title: string; rawName: string; directory: string },
    ) => {
      const items: ContextMenuItem[] = [
        {
          id: "rename-workspace",
          label: "Rename workspace…",
          icon: "Pencil",
          onPress: () =>
            promptRenameArchivedWorkspace(ws, { title: info.title, rawName: info.rawName }),
        },
      ];
      if (info.directory) {
        items.push({
          id: "copy-path",
          label: "Copy path",
          icon: "Copy",
          onPress: () => copyWithToast(info.directory, "path"),
        });
      }
      if (ws.isWorkspaceArchived || ws.sessions.length > 0) {
        items.push({
          id: "unarchive-workspace",
          label: ws.isWorkspaceArchived ? "Unarchive workspace" : "Unarchive all sessions",
          icon: "ArchiveRestore",
          separatorBefore: true,
          onPress: () => handleUnarchiveWorkspace(ws, info.title),
        });
      }
      items.push({
        id: "delete-archived-workspace",
        label: ws.isWorkspaceArchived
          ? "Delete archived workspace…"
          : "Delete archived sessions…",
        icon: "Trash2",
        danger: true,
        onPress: () => promptDeleteArchivedWorkspace(ws, info.title),
      });
      setMenu({
        title: info.title,
        subtitle: info.directory || ws.projectName,
        x,
        y,
        items,
      });
    },
    [
      promptRenameArchivedWorkspace,
      copyWithToast,
      handleUnarchiveWorkspace,
      promptDeleteArchivedWorkspace,
    ],
  );

  const openArchivedSessionContextMenu = useCallback(
    (x: number, y: number, ws: HostArchivedWorkspaceItem, session: ArchivedSessionItem) => {
      const targetHostId = ws.hostId || archivedHostId;
      const title = session.title?.trim() || "Untitled session";
      const items: ContextMenuItem[] = [
        {
          id: "rename-archived",
          label: "Rename session…",
          icon: "Pencil",
          onPress: () => {
            if (targetHostId) promptRenameSession(targetHostId, session.id, title);
          },
        },
        {
          id: "copy-id",
          label: "Copy agent ID",
          icon: "Copy",
          onPress: () => copyWithToast(session.id, "agent ID"),
        },
        {
          id: "unarchive-archived",
          label: "Unarchive session",
          icon: "ArchiveRestore",
          separatorBefore: true,
          onPress: () => void handleUnarchiveSession(ws, session),
        },
        {
          id: "delete-archived",
          label: "Delete session…",
          icon: "Trash2",
          danger: true,
          onPress: () => promptDeleteArchivedSession(targetHostId, session),
        },
      ];
      setMenu({ title, x, y, items });
    },
    [
      archivedHostId,
      promptRenameSession,
      copyWithToast,
      handleUnarchiveSession,
      promptDeleteArchivedSession,
    ],
  );

  // Reusable renderer for one Active Workspace + its unified synced Tabs (Sessions, Drafts & Terminals).
  const renderWorkspaceBlock = (
    wsRef: WorkspaceRef,
    options: {
      keyPrefix: string;
      showProjectTag?: boolean;
      wsOrderScopeKey: string;
      wsCurrentOrderKeys: readonly string[];
      wsRuleSortedKeys: readonly string[];
    },
  ) => {
    const model = computeWorkspaceTabModel(wsRef.key);
    const hasChildren = model.rows.length > 0;
    const isCollapsed = !isFiltering && collapsedWorkspacesSet.has(wsRef.key);
    const isThisWorkspaceActive = activeWorkspaceKey === wsRef.key;
    const hasActiveChild =
      isThisWorkspaceActive &&
      model.rows.some((row) =>
        row.kind === "session"
          ? row.ref.key === activeAgentKey
          : row.kind === "terminal"
            ? activeTerminalId !== null && row.ref.id === activeTerminalId
            : row.kind === "browser"
              ? activeBrowserId !== null && row.browser.browserId === activeBrowserId
              : activeDraftTabId !== null && row.draft.tabId === activeDraftTabId,
      );
    const isWorkspaceRowActive = isThisWorkspaceActive && (isCollapsed || !hasActiveChild);

    const wsDragScope = `ws:${options.keyPrefix}`;
    const wsPinsForScope = settings.manualWorkspacePins[options.wsOrderScopeKey] ?? EMPTY_WS_PINS;
    const isWsOrderPinned = Boolean(wsPinsForScope[wsRef.key]);
    const canDragWorkspace =
      !isFiltering && (touchMode || !layout.compact) && options.wsCurrentOrderKeys.length > 1;
    const isWsDragging = dragVisual?.scope === wsDragScope && dragVisual.dragKey === wsRef.key;
    const showWsDropBefore =
      dragVisual?.scope === wsDragScope &&
      dragVisual.overKey === wsRef.key &&
      dragVisual.position === "before";
    const showWsDropAfter =
      dragVisual?.scope === wsDragScope &&
      dragVisual.overKey === wsRef.key &&
      dragVisual.position === "after";
    const commitWorkspaceDrop = (dragKey: string, targetIndex: number) => {
      const nextPins = applyManualDragMove({
        currentOrder: options.wsCurrentOrderKeys,
        movedKey: dragKey,
        targetIndex,
        ruleSortedKeys: options.wsRuleSortedKeys,
        existingPins: wsPinsForScope,
      });
      if (nextPins !== null) {
        handleUpdateProjectWorkspacePins(options.wsOrderScopeKey, nextPins);
      }
    };
    const wsDragHandle = webDragHandleProps({
      enabled: canDragWorkspace && !touchMode,
      scope: wsDragScope,
      itemKey: wsRef.key,
      onVisualChange: setDragVisual,
      onCommitDrop: commitWorkspaceDrop,
    });
    const wsTouchDragHandle =
      canDragWorkspace && touchMode ? (
        <TouchDragHandle
          store={touchDragStore}
          scope={wsDragScope}
          itemKey={wsRef.key}
          orderedKeys={options.wsCurrentOrderKeys}
          rowGap={g.rowGap}
          defaultRowHeight={g.rowHeight}
          color={p.foregroundMuted}
          activeColor={p.accent}
          isDragging={isWsDragging}
          accessibilityLabel="Drag workspace to reorder"
          onVisualChange={setDragVisual}
          onCommitDrop={commitWorkspaceDrop}
        />
      ) : undefined;

    // Group each top-level tab (depth === 2) together with any nested sub-agent children (depth >= 3)
    // so dragging a parent session moves its nested sub-agents cleanly as one unit.
    const tabBlocks: { head: UnifiedRow; children: UnifiedRow[] }[] = [];
    for (const row of model.rows) {
      if (row.depth === 2 || tabBlocks.length === 0) {
        tabBlocks.push({ head: row, children: [] });
      } else {
        tabBlocks[tabBlocks.length - 1]!.children.push(row);
      }
    }

    const tabDragScope = `tab:${options.keyPrefix}:${wsRef.key}`;
    const canDragTabs = !isFiltering && (touchMode || !layout.compact) && tabBlocks.length > 1;
    const orderedTabBlockKeys = tabBlocks.map((b) => b.head.itemKey);

    const renderTabRow = (
      row: UnifiedRow,
      isDraggingRow: boolean,
      dragHandle?: Record<string, unknown>,
      touchHandle?: ReactNode,
    ) => {
      const isManualPinned = Boolean(model.pins[row.itemKey]);
      if (row.kind === "session") {
        return (
          <SessionRow
            key={`${options.keyPrefix}:s:${row.ref.key}`}
            agentRef={row.ref}
            depth={row.depth}
            isActive={activeAgentKey === row.ref.key}
            isManualPinned={row.canManualPin && isManualPinned}
            isDragging={isDraggingRow}
            dragHandleProps={dragHandle}
            touchDragHandle={touchHandle}
            compact={layout.compact}
            g={g}
            p={p}
            onPress={() => openAgentWithSearch(row.ref)}
            onUnpin={() => unpinManualTab(wsRef.key, row.itemKey)}
            onRename={(title) => promptRenameSession(row.ref.hostId, row.ref.id, title)}
            onCopyId={(id) => copyWithToast(id, "agent ID")}
            onArchive={(info) => promptArchiveSession(wsRef.key, row.ref, info)}
            onDelete={(info) => promptDeleteActiveSession(wsRef.key, row.ref, info)}
            onContextMenu={(x, y, info) =>
              openSessionContextMenu(x, y, wsRef.key, row.ref, info)
            }
          />
        );
      }
      if (row.kind === "draft") {
        return (
          <DraftTabRow
            key={`${options.keyPrefix}:d:${row.draft.tabId}`}
            title={row.draft.title}
            depth={row.depth}
            isActive={isThisWorkspaceActive && activeDraftTabId === row.draft.tabId}
            isManualPinned={isManualPinned}
            isDragging={isDraggingRow}
            dragHandleProps={dragHandle}
            touchDragHandle={touchHandle}
            compact={layout.compact}
            g={g}
            p={p}
            onPress={() => focusDraftTab(wsRef, row.draft.tabId)}
            onUnpin={() => unpinManualTab(wsRef.key, row.itemKey)}
            onClose={() => closeDraftTab(wsRef.key, wsRef, row.draft.tabId)}
            onContextMenu={(x, y, info) =>
              openDraftContextMenu(x, y, wsRef.key, wsRef, row.draft.tabId, info)
            }
          />
        );
      }
      if (row.kind === "browser") {
        return (
          <BrowserRow
            key={`${options.keyPrefix}:b:${row.browser.browserId}`}
            browserId={row.browser.browserId}
            title={row.browser.displayTitle}
            url={row.browser.url}
            isLoading={row.browser.isLoading}
            depth={row.depth}
            isActive={isThisWorkspaceActive && activeBrowserId === row.browser.browserId}
            isManualPinned={isManualPinned}
            isDragging={isDraggingRow}
            dragHandleProps={dragHandle}
            touchDragHandle={touchHandle}
            compact={layout.compact}
            g={g}
            p={p}
            onPress={() => openBrowserTab(wsRef, row.browser)}
            onUnpin={() => unpinManualTab(wsRef.key, row.itemKey)}
            onRename={() => promptRenameBrowser(row.browser)}
            onCopyId={(id) => copyWithToast(id, "browser ID")}
            onClose={() => void closeBrowserTab(wsRef.key, wsRef, row.browser)}
            onContextMenu={(x, y, info) =>
              openBrowserContextMenu(x, y, wsRef.key, wsRef, row.browser, info)
            }
          />
        );
      }
      return (
        <TerminalRow
          key={`${options.keyPrefix}:t:${row.ref.key}`}
          terminalRef={row.ref}
          depth={row.depth}
          isActive={isThisWorkspaceActive && activeTerminalId === row.ref.id}
          isManualPinned={isManualPinned}
          isDragging={isDraggingRow}
          dragHandleProps={dragHandle}
          touchDragHandle={touchHandle}
          compact={layout.compact}
          g={g}
          p={p}
          onPress={() => navigation.openTerminal(row.ref)}
          onUnpin={() => unpinManualTab(wsRef.key, row.itemKey)}
          onRename={(title) => promptRenameTerminal(row.ref.hostId, row.ref.id, title)}
          onCopyId={(id) => copyWithToast(id, "terminal ID")}
          onClose={() => void killTerminal(wsRef.key, row.ref)}
          onContextMenu={(x, y, info) =>
            openTerminalContextMenu(x, y, wsRef.key, row.ref, info)
          }
        />
      );
    };

    return (
      <View
        key={`${options.keyPrefix}:${wsRef.key}`}
        style={{ gap: g.rowGap }}
        onLayout={
          canDragWorkspace && touchMode
            ? (ev) => touchDragStore.registerHeight(wsDragScope, wsRef.key, ev.nativeEvent.layout.height)
            : undefined
        }
        {...(canDragWorkspace && !touchMode ? webDragContainerProps(wsDragScope, wsRef.key) : {})}
      >
        {showWsDropBefore ? <DropIndicator depth={1} g={g} p={p} /> : null}
        <WorkspaceGroupRow
          workspaceRef={wsRef}
          depth={1}
          collapsed={isCollapsed}
          childCount={model.totalCount}
          isActiveRow={isWorkspaceRowActive}
          showProjectTag={options.showProjectTag}
          showBranchBadges={settings.showBranchBadges}
          showDiffStats={settings.showDiffStats}
          isManualOrderPinned={isWsOrderPinned}
          isDragging={isWsDragging}
          dragHandleProps={wsDragHandle}
          touchDragHandle={wsTouchDragHandle}
          compact={layout.compact}
          g={g}
          p={p}
          onPress={() => {
            if (!hasChildren) {
              navigation.openWorkspace(wsRef);
            } else {
              toggleWorkspace(wsRef.key);
            }
          }}
          onUnpinOrder={() => unpinManualWorkspace(options.wsOrderScopeKey, wsRef.key)}
          onTogglePin={(pinned) => togglePinWorkspace(wsRef, pinned)}
          onRename={(info) => promptRenameActiveWorkspace(wsRef, info)}
          onCopyPath={(directory) => copyWithToast(directory, "path")}
          onArchive={(title) => promptArchiveWorkspace(wsRef, title)}
          onDelete={(title) => promptDeleteActiveWorkspace(wsRef, title)}
          onOpenNewMenu={(anchor, info) => openWorkspaceNewTabMenu(wsRef, anchor, info)}
          onContextMenu={(x, y, info) =>
            openWorkspaceContextMenu(x, y, wsRef, info, {
              projKey: options.wsOrderScopeKey,
              pinned: isWsOrderPinned,
            })
          }
        />
        {!isCollapsed && hasChildren ? (
          <View style={{ gap: g.rowGap }}>
            {tabBlocks.map((block) => {
              const itemKey = block.head.itemKey;
              const isTabDragging =
                dragVisual?.scope === tabDragScope && dragVisual.dragKey === itemKey;
              const showTabDropBefore =
                dragVisual?.scope === tabDragScope &&
                dragVisual.overKey === itemKey &&
                dragVisual.position === "before";
              const showTabDropAfter =
                dragVisual?.scope === tabDragScope &&
                dragVisual.overKey === itemKey &&
                dragVisual.position === "after";
              const commitTabDrop = (dragKey: string, targetIndex: number) => {
                const nextPins = applyManualDragMove({
                  currentOrder: model.syncedKeys,
                  movedKey: dragKey,
                  targetIndex,
                  ruleSortedKeys: model.ruleSortedKeys,
                  existingPins: model.pins,
                });
                if (nextPins !== null) {
                  handleUpdateWorkspacePins(wsRef.key, nextPins);
                }
              };
              const tabDragHandle = webDragHandleProps({
                enabled: canDragTabs && !touchMode,
                scope: tabDragScope,
                itemKey,
                onVisualChange: setDragVisual,
                onCommitDrop: commitTabDrop,
              });
              const tabTouchDragHandle =
                canDragTabs && touchMode ? (
                  <TouchDragHandle
                    store={touchDragStore}
                    scope={tabDragScope}
                    itemKey={itemKey}
                    orderedKeys={orderedTabBlockKeys}
                    rowGap={g.rowGap}
                    defaultRowHeight={g.rowHeight}
                    color={p.foregroundMuted}
                    activeColor={p.accent}
                    isDragging={isTabDragging}
                    accessibilityLabel="Drag tab to reorder"
                    onVisualChange={setDragVisual}
                    onCommitDrop={commitTabDrop}
                  />
                ) : undefined;

              return (
                <View
                  key={`${options.keyPrefix}:blk:${itemKey}`}
                  style={{ gap: g.rowGap }}
                  onLayout={
                    canDragTabs && touchMode
                      ? (ev) =>
                          touchDragStore.registerHeight(
                            tabDragScope,
                            itemKey,
                            ev.nativeEvent.layout.height,
                          )
                      : undefined
                  }
                  {...(canDragTabs && !touchMode
                    ? webDragContainerProps(tabDragScope, itemKey)
                    : {})}
                >
                  {showTabDropBefore ? <DropIndicator depth={2} g={g} p={p} /> : null}
                  {renderTabRow(block.head, isTabDragging, tabDragHandle, tabTouchDragHandle)}
                  {block.children.map((child) => renderTabRow(child, isTabDragging))}
                  {showTabDropAfter ? <DropIndicator depth={2} g={g} p={p} /> : null}
                </View>
              );
            })}
          </View>
        ) : null}
        {showWsDropAfter ? <DropIndicator depth={1} g={g} p={p} /> : null}
      </View>
    );
  };

  // Filter active projects using the exact exclusion rules.
  const visibleProjects = useMemo(() => {
    if (!isFiltering) {
      return orderedProjects;
    }
    const filtered: { key: string; ref: ProjectRef | null; workspaces: WorkspaceRef[] }[] = [];
    for (const proj of orderedProjects) {
      const matchingWs: WorkspaceRef[] = [];
      for (const ws of proj.workspaces) {
        const model = computeWorkspaceTabModel(ws.key);
        if (model.rows.length > 0) {
          matchingWs.push(ws);
        }
      }
      if (matchingWs.length > 0) {
        filtered.push({ ...proj, workspaces: matchingWs });
      }
    }
    return filtered;
  }, [isFiltering, orderedProjects, computeWorkspaceTabModel]);

  const showPinned =
    settings.showPinnedSection && pinnedWorkspaces.length > 0 && !isFiltering;
  const pinnedCollapsed = collapsedProjectsSet.has(PINNED_SECTION_KEY);
  const showArchivedSection =
    archivedProjects.length > 0 && (!isSearching || settings.searchIncludeArchived);
  const archivedCollapsed = !isSearching && settings.archivedSectionCollapsed;
  const hasNoResults =
    topStatusSessions.length === 0 && visibleProjects.length === 0 && !showArchivedSection;

  const resolvedNewTabMenu = useMemo(() => {
    const baseItems: readonly NewTabMenuItem[] = newTabMenuQuery.data?.items ?? [
      {
        id: "tab:agent",
        label: "Agent",
        kind: "builtin",
        panelId: "paseo/agent",
        shortcut: "⇧⌘A",
        icon: "SquarePen",
      },
      {
        id: "tab:terminal",
        label: "Terminal",
        kind: "builtin",
        panelId: "paseo/terminal",
        shortcut: "⇧⌘T",
        icon: "Terminal",
      },
    ];
    return resolveWorkspaceNewTabMenu(baseItems, livePillsNewTab);
  }, [newTabMenuQuery.data?.items, livePillsNewTab]);

  return (
    <View style={{ flex: 1, backgroundColor: p.surface0 }}>
      <TerminalBridge
        hostIds={onlineHostIds}
        includeScripts={settings.showScripts}
        query={settings.searchScope === "content" ? query : ""}
        onHostUpdate={handleHostTerminalUpdate}
        onHostUnsupported={handleHostUnsupported}
      />

      {settings.showSearchBar ? (
        <View
          style={{
            paddingHorizontal: 8,
            paddingTop: 4,
            paddingBottom: 6,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              height: layout.compact ? 36 : 32,
              paddingLeft: 10,
              paddingRight: 4,
              borderRadius: 999,
              backgroundColor: p.surface1,
              borderWidth: 1,
              borderColor: searchFocused || isSearching ? p.accent : p.border,
              gap: 6,
            }}
          >
            <Icon
              name={isContentSearching ? "Loader" : "Search"}
              size={13}
              color={isContentSearching ? p.accent : p.foregroundMuted}
            />
            <TextInput
              ref={searchInputRef}
              value={searchText}
              onChangeText={setSearchText}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              placeholder={
                settings.searchScope === "content"
                  ? "Search chats & terminals…"
                  : "Search sessions…"
              }
              placeholderTextColor={p.foregroundDim}
              returnKeyType="search"
              style={{
                flex: 1,
                minWidth: 0,
                color: p.foreground,
                fontSize: g.fontSize - 1,
                paddingVertical: 0,
              }}
            />
            {isSearching ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                hitSlop={6}
                onPress={() => setSearchText("")}
                style={{ padding: 3 }}
              >
                <Icon name="X" size={12} color={p.foregroundMuted} />
              </Pressable>
            ) : !searchFocused ? (
              <View pointerEvents="none" style={{ opacity: 0.7 }}>
                <Shortcut action={FOCUS_SEARCH_ACTION_ID} />
              </View>
            ) : null}
            <View style={{ width: 1, height: 14, backgroundColor: p.border }} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={anyExpanded ? "Collapse all" : "Expand all"}
              onPress={toggleExpandCollapseAll}
              style={({ pressed }) => ({
                width: layout.compact ? 30 : 24,
                height: layout.compact ? 30 : 24,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.pressed : "transparent",
              })}
            >
              <Icon
                name={anyExpanded ? "ChevronsDownUp" : "ChevronsUpDown"}
                size={13}
                color={p.foregroundMuted}
              />
            </Pressable>
            <View ref={filterButtonRef} collapsable={false} style={{ position: "relative" }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Filter sidebar"
                onPress={openFilterPopover}
                style={({ pressed }) => ({
                  width: layout.compact ? 30 : 24,
                  height: layout.compact ? 30 : 24,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed
                    ? p.pressed
                    : filterPopoverOpen || hasActiveFilters
                      ? p.activeFill
                      : "transparent",
                })}
              >
                <Icon
                  name="Filter"
                  size={12.5}
                  color={hasActiveFilters || filterPopoverOpen ? p.accent : p.foregroundMuted}
                />
                {hasActiveFilters ? (
                  <View
                    pointerEvents="none"
                    style={{
                      position: "absolute",
                      top: 3,
                      right: 3,
                      width: 5,
                      height: 5,
                      borderRadius: 2.5,
                      backgroundColor: p.accent,
                    }}
                  />
                ) : null}
              </Pressable>
            </View>
            <View ref={sortButtonRef} collapsable={false}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Sidebar search and sort options"
                onPress={openQuickPopover}
                style={({ pressed }) => ({
                  width: layout.compact ? 30 : 24,
                  height: layout.compact ? 30 : 24,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: popoverOpen
                    ? p.activeFill
                    : pressed
                      ? p.pressed
                      : "transparent",
                })}
              >
                <Icon
                  name="ArrowUpDown"
                  size={13}
                  color={popoverOpen ? p.foreground : p.foregroundMuted}
                />
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {topStatusSessions.length > 0 ? (
        <View
          style={{
            borderBottomWidth: 1,
            borderBottomColor: p.border,
            paddingTop: settings.showSearchBar ? 0 : 6,
            paddingBottom: 6,
            marginBottom: 4,
          }}
        >
          {(() => {
            const rows = topStatusSessions.map((entry) => (
              <SessionRow
                key={`status:${entry.ref.key}`}
                agentRef={entry.ref}
                depth={0}
                isActive={activeAgentKey === entry.ref.key}
                isManualPinned={false}
                compact={layout.compact}
                g={g}
                p={p}
                onPress={() => openTopStatusSession(entry)}
                onRename={(title) => promptRenameSession(entry.ref.hostId, entry.ref.id, title)}
                onCopyId={(id) => copyWithToast(id, "agent ID")}
                onArchive={(info) => promptArchiveSession(entry.workspaceKey, entry.ref, info)}
                onDelete={(info) =>
                  promptDeleteActiveSession(entry.workspaceKey, entry.ref, info)
                }
                onContextMenu={(x, y, info) =>
                  openSessionContextMenu(x, y, entry.workspaceKey, entry.ref, info)
                }
              />
            ));
            return topStatusSessions.length > 5 ? (
              <ScrollView
                style={{ height: 180 }}
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{ gap: g.rowGap }}
                keyboardShouldPersistTaps="handled"
              >
                {rows}
              </ScrollView>
            ) : (
              <View style={{ gap: g.rowGap }}>{rows}</View>
            );
          })()}
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1 }}
        scrollEnabled={!(touchMode && dragVisual !== null)}
        contentContainerStyle={{
          paddingTop: settings.showSearchBar || topStatusSessions.length > 0 ? 2 : 6,
          paddingBottom: 18,
          gap: g.sectionGap,
        }}
        keyboardShouldPersistTaps="handled"
      >
        {showPinned ? (
          <View style={{ gap: g.rowGap }}>
            <SectionHeaderRow
              title="Pinned"
              icon="Pin"
              collapsed={pinnedCollapsed}
              collapsedUrgency="none"
              count={orderedPinnedWorkspaces.length}
              g={g}
              p={p}
              onToggle={() => toggleProject(PINNED_SECTION_KEY)}
            />
            {!pinnedCollapsed ? (
              <View style={{ gap: g.rowGap, paddingTop: Math.max(0, g.projectGap - g.rowGap) }}>
                {orderedPinnedWorkspaces.map((wsRef) =>
                  renderWorkspaceBlock(wsRef, {
                    keyPrefix: "pin",
                    showProjectTag: true,
                    wsOrderScopeKey: PINNED_SECTION_KEY,
                    wsCurrentOrderKeys: orderedPinnedWorkspaces.map((w) => w.key),
                    wsRuleSortedKeys: ruleSortedPinnedWorkspaceKeys,
                  }),
                )}
              </View>
            ) : null}
          </View>
        ) : null}

        {visibleProjects.map((proj) => {
          const isCollapsed = !isFiltering && collapsedProjectsSet.has(proj.key);
          const projHostId = proj.ref?.hostId ?? proj.workspaces[0]?.hostId ?? null;
          const hostBadge = projHostId ? (hostBadgeById.get(projHostId) ?? null) : null;
          const urgency = projectUrgencyMap.get(proj.key) ?? "none";
          const isProjPinned = Boolean(settings.manualProjectPins[proj.key]);
          const canDragProjects =
            !isFiltering && (touchMode || !layout.compact) && visibleProjects.length > 1;
          const isProjDragging =
            dragVisual?.scope === PROJECT_DRAG_SCOPE && dragVisual.dragKey === proj.key;
          const showProjDropBefore =
            dragVisual?.scope === PROJECT_DRAG_SCOPE &&
            dragVisual.overKey === proj.key &&
            dragVisual.position === "before";
          const showProjDropAfter =
            dragVisual?.scope === PROJECT_DRAG_SCOPE &&
            dragVisual.overKey === proj.key &&
            dragVisual.position === "after";
          const orderedProjectKeys = orderedProjects.map((item) => item.key);
          const commitProjectDrop = (dragKey: string, targetIndex: number) => {
            const nextPins = applyManualDragMove({
              currentOrder: orderedProjectKeys,
              movedKey: dragKey,
              targetIndex,
              ruleSortedKeys: ruleSortedProjectKeys,
              existingPins: settings.manualProjectPins,
            });
            if (nextPins !== null) {
              handleUpdateProjectPins(nextPins);
            }
          };
          const projDragHandle = webDragHandleProps({
            enabled: canDragProjects && !touchMode,
            scope: PROJECT_DRAG_SCOPE,
            itemKey: proj.key,
            onVisualChange: setDragVisual,
            onCommitDrop: commitProjectDrop,
          });
          const projTouchDragHandle =
            canDragProjects && touchMode ? (
              <TouchDragHandle
                store={touchDragStore}
                scope={PROJECT_DRAG_SCOPE}
                itemKey={proj.key}
                orderedKeys={orderedProjectKeys}
                rowGap={g.sectionGap}
                defaultRowHeight={g.rowHeight}
                color={p.foregroundMuted}
                activeColor={p.accent}
                isDragging={isProjDragging}
                accessibilityLabel="Drag project to reorder"
                onVisualChange={setDragVisual}
                onCommitDrop={commitProjectDrop}
              />
            ) : undefined;
          const projWsRuleKeys = (
            ruleSortedWorkspacesByProjectMap.get(proj.key) ?? proj.workspaces
          ).map((w) => w.key);
          const projWsCurrentKeys = proj.workspaces.map((w) => w.key);

          return (
            <View
              key={proj.key}
              style={{ gap: g.rowGap }}
              onLayout={
                canDragProjects && touchMode
                  ? (ev) =>
                      touchDragStore.registerHeight(
                        PROJECT_DRAG_SCOPE,
                        proj.key,
                        ev.nativeEvent.layout.height,
                      )
                  : undefined
              }
              {...(canDragProjects && !touchMode
                ? webDragContainerProps(PROJECT_DRAG_SCOPE, proj.key)
                : {})}
            >
              {showProjDropBefore ? <DropIndicator depth={0} g={g} p={p} /> : null}
              {proj.ref ? (
                <ProjectHeaderRow
                  projectRef={proj.ref}
                  hostBadge={hostBadge}
                  collapsed={isCollapsed}
                  collapsedUrgency={urgency}
                  workspaceCount={proj.workspaces.length}
                  isManualPinned={isProjPinned}
                  isDragging={isProjDragging}
                  dragHandleProps={projDragHandle}
                  touchDragHandle={projTouchDragHandle}
                  compact={layout.compact}
                  g={g}
                  p={p}
                  onToggle={() => toggleProject(proj.key)}
                  onUnpin={() => unpinManualProject(proj.key)}
                  onNewWorkspace={() => navigation.openProject(proj.ref!)}
                  onDelete={(title) =>
                    promptDeleteActiveProject(proj.key, proj.ref, title, proj.workspaces)
                  }
                  onContextMenu={(x, y, title, rootPath) =>
                    openProjectContextMenu(
                      x,
                      y,
                      proj.key,
                      proj.ref,
                      title,
                      rootPath,
                      proj.workspaces,
                    )
                  }
                />
              ) : (
                <SectionHeaderRow
                  title="Other"
                  icon="Folder"
                  hostBadge={hostBadge}
                  collapsed={isCollapsed}
                  collapsedUrgency={urgency}
                  count={proj.workspaces.length}
                  isManualPinned={isProjPinned}
                  isDragging={isProjDragging}
                  dragHandleProps={projDragHandle}
                  touchDragHandle={projTouchDragHandle}
                  compact={layout.compact}
                  g={g}
                  p={p}
                  onToggle={() => toggleProject(proj.key)}
                  onUnpin={() => unpinManualProject(proj.key)}
                  onDelete={() =>
                    promptDeleteActiveProject(proj.key, null, "Other", proj.workspaces)
                  }
                  onContextMenu={(x, y) =>
                    openProjectContextMenu(x, y, proj.key, null, "Other", null, proj.workspaces)
                  }
                />
              )}

              {!isCollapsed && proj.workspaces.length > 0 ? (
                <View style={{ gap: g.rowGap, paddingTop: Math.max(0, g.projectGap - g.rowGap) }}>
                  {proj.workspaces.map((wsRef) =>
                    renderWorkspaceBlock(wsRef, {
                      keyPrefix: proj.key,
                      wsOrderScopeKey: proj.key,
                      wsCurrentOrderKeys: projWsCurrentKeys,
                      wsRuleSortedKeys: projWsRuleKeys,
                    }),
                  )}
                </View>
              ) : null}
              {showProjDropAfter ? <DropIndicator depth={0} g={g} p={p} /> : null}
            </View>
          );
        })}

        {showArchivedSection ? (
          <View style={{ gap: g.sectionGap, paddingTop: 4 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
              }}
            >
              <View style={{ flex: 1, height: 1, backgroundColor: p.border }} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  archivedCollapsed ? "Expand archived section" : "Collapse archived section"
                }
                onPress={() =>
                  update((cur) => ({
                    ...cur,
                    archivedSectionCollapsed: !cur.archivedSectionCollapsed,
                  }))
                }
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 6,
                  backgroundColor: pressed ? p.pressed : "transparent",
                })}
              >
                <Icon
                  name={archivedCollapsed ? "ChevronRight" : "ChevronDown"}
                  size={11}
                  color={p.foregroundMuted}
                />
                <Icon name="Archive" size={11} color={p.foregroundMuted} />
                <Text
                  style={{
                    color: p.foregroundMuted,
                    fontSize: g.subFontSize,
                    fontWeight: "600",
                  }}
                >
                  Archived
                </Text>
                {totalArchivedSessionCount > 0 ? (
                  <Text style={{ color: p.foregroundDim, fontSize: g.subFontSize }}>
                    {totalArchivedSessionCount}
                  </Text>
                ) : null}
              </Pressable>
              <View style={{ flex: 1, height: 1, backgroundColor: p.border }} />
            </View>

            {!archivedCollapsed ? (
              <View style={{ gap: g.sectionGap }}>
                {archivedProjects.map((proj) => {
                  const projCollapsed =
                    !isSearching && collapsedArchivedProjectsSet.has(proj.groupKey);
                  const archHostBadge = proj.hostId ? (hostBadgeById.get(proj.hostId) ?? null) : null;
                  return (
                    <View key={`arch-proj:${proj.groupKey}`} style={{ gap: g.rowGap }}>
                      <ArchivedProjectHeaderRow
                        title={proj.projectName}
                        hostBadge={archHostBadge}
                        collapsed={projCollapsed}
                        workspaceCount={proj.workspaces.length}
                        compact={layout.compact}
                        g={g}
                        p={p}
                        onToggle={() => toggleArchivedProject(proj.groupKey)}
                        onDelete={() => promptDeleteArchivedProject(proj)}
                        onContextMenu={(x, y) => openArchivedProjectContextMenu(x, y, proj)}
                      />

                      {!projCollapsed ? (
                        <View
                          style={{
                            gap: g.rowGap,
                            paddingTop: Math.max(0, g.projectGap - g.rowGap),
                          }}
                        >
                          {proj.workspaces.map((ws) => {
                            const wsCollapsed =
                              !isSearching &&
                              collapsedArchivedWorkspacesSet.has(ws.workspaceId);
                            const showAll =
                              isSearching || expandedArchivedWs.has(ws.workspaceId);
                            const displayed = showAll
                              ? ws.visibleSessions
                              : ws.visibleSessions.slice(0, ARCHIVED_WS_PAGE_SIZE);
                            const hiddenCount = ws.visibleSessions.length - displayed.length;
                            const liveActiveWsRef = !ws.isWorkspaceArchived
                              ? (activeWorkspaceRefById.get(ws.workspaceId) ?? null)
                              : null;

                            return (
                              <View key={`arch-ws:${ws.workspaceId}`} style={{ gap: g.rowGap }}>
                                <ArchivedWorkspaceRow
                                  activeWorkspaceRef={liveActiveWsRef}
                                  name={ws.name}
                                  rawName={ws.rawName}
                                  directory={ws.directory || ws.projectRootPath}
                                  branch={ws.branch}
                                  isWorkspaceArchived={ws.isWorkspaceArchived}
                                  collapsed={wsCollapsed}
                                  childCount={ws.visibleSessions.length}
                                  showBranchBadges={settings.showBranchBadges}
                                  compact={layout.compact}
                                  g={g}
                                  p={p}
                                  onPress={() => {
                                    if (ws.visibleSessions.length === 0 && ws.isWorkspaceArchived) {
                                      void handleRestoreWorkspace(ws.hostId, ws.workspaceId, ws.name);
                                    } else {
                                      toggleArchivedWorkspace(ws.workspaceId);
                                    }
                                  }}
                                  onRename={(info) => promptRenameArchivedWorkspace(ws, info)}
                                  onCopyPath={(dir) => copyWithToast(dir, "path")}
                                  onUnarchive={(displayName) =>
                                    handleUnarchiveWorkspace(ws, displayName)
                                  }
                                  onDelete={(displayName) =>
                                    promptDeleteArchivedWorkspace(ws, displayName)
                                  }
                                  onContextMenu={(x, y, info) =>
                                    openArchivedWorkspaceContextMenu(x, y, ws, info)
                                  }
                                />
                                {!wsCollapsed && displayed.length > 0 ? (
                                  <View style={{ gap: g.rowGap }}>
                                    {displayed.map((entry) => {
                                      const s = entry.item;
                                      const title = s.title?.trim() || "Untitled session";
                                      const isAct = active.agent?.id === s.id;
                                      return (
                                        <ArchivedSessionRow
                                          key={`arch-s:${s.id}`}
                                          hostId={ws.hostId || archivedHostId}
                                          provider={s.provider}
                                          title={title}
                                          depth={entry.depth}
                                          isActive={isAct}
                                          compact={layout.compact}
                                          g={g}
                                          p={p}
                                          onRename={() => {
                                            const hId = ws.hostId || archivedHostId;
                                            if (hId) {
                                              promptRenameSession(hId, s.id, title);
                                            }
                                          }}
                                          onCopyId={() => copyWithToast(s.id, "agent ID")}
                                          onUnarchive={() => void handleUnarchiveSession(ws, s)}
                                          onDelete={() =>
                                            promptDeleteArchivedSession(ws.hostId || archivedHostId, s)
                                          }
                                          onContextMenu={(x, y) =>
                                            openArchivedSessionContextMenu(x, y, ws, s)
                                          }
                                        />
                                      );
                                    })}
                                    {hiddenCount > 0 ? (
                                      <Pressable
                                        accessibilityRole="button"
                                        onPress={() =>
                                          setExpandedArchivedWs((prev) => {
                                            const next = new Set(prev);
                                            next.add(ws.workspaceId);
                                            return next;
                                          })
                                        }
                                        style={({ pressed }) => ({
                                          paddingLeft: g.railBaseX + 2 * g.indentStep - 8,
                                          paddingVertical: 5,
                                          opacity: pressed ? 0.6 : 0.85,
                                        })}
                                      >
                                        <Text
                                          style={{
                                            color: p.foregroundMuted,
                                            fontSize: g.subFontSize,
                                          }}
                                        >
                                          Show {hiddenCount} more…
                                        </Text>
                                      </Pressable>
                                    ) : null}
                                  </View>
                                ) : null}
                              </View>
                            );
                          })}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}

        {hasNoResults ? (
          <View style={{ paddingHorizontal: 16, paddingVertical: 24, alignItems: "center", gap: 6 }}>
            <Text style={{ color: p.foregroundMuted, fontSize: g.fontSize }}>
              {isSearching
                ? isContentSearching
                  ? "Searching…"
                  : `No matches for "${trimmedQuery}"`
                : "No workspaces yet"}
            </Text>
            {isSearching ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setSearchText("")}
                style={({ pressed }) => ({
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: pressed ? p.pressed : p.chipBg,
                })}
              >
                <Text style={{ color: p.foreground, fontSize: g.subFontSize + 1 }}>
                  Clear filter
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {settings.hiddenProjects.length > 0 ? (
          <View style={{ paddingHorizontal: 12, paddingTop: 4 }}>
            <Pressable
              accessibilityRole="button"
              onPress={openFullSettings}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingVertical: 4,
                opacity: pressed ? 0.6 : 0.75,
              })}
            >
              <Icon name="EyeOff" size={12} color={p.foregroundMuted} />
              <Text style={{ color: p.foregroundMuted, fontSize: g.subFontSize }}>
                {settings.hiddenProjects.length} hidden{" "}
                {settings.hiddenProjects.length === 1 ? "project" : "projects"}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </ScrollView>

      <QuickControlsPopover
        open={popoverOpen}
        anchor={popoverAnchor}
        compact={layout.compact}
        settings={settings}
        p={p}
        onClose={() => setPopoverOpen(false)}
        onChangeSearchScope={(searchScope) => update((cur) => ({ ...cur, searchScope }))}
        onToggleSearchIncludeArchived={() =>
          update((cur) => ({ ...cur, searchIncludeArchived: !cur.searchIncludeArchived }))
        }
        onChangeProjectSort={(projectSort) => update((cur) => ({ ...cur, projectSort }))}
        onChangeWorkspaceSort={(workspaceSort) => update((cur) => ({ ...cur, workspaceSort }))}
        onChangeSessionSort={(sessionSort) => update((cur) => ({ ...cur, sessionSort }))}
        onOpenFullSettings={openFullSettings}
      />

      <FilterPopover
        open={filterPopoverOpen}
        anchor={filterPopoverAnchor}
        compact={layout.compact}
        hostId={archivedHostId ?? onlineHostIds[0] ?? null}
        filterType={filterType}
        filterProviders={filterProviders}
        availableProviders={availableProviders}
        hasActiveFilters={hasActiveFilters}
        p={p}
        onClose={() => setFilterPopoverOpen(false)}
        onChangeType={setFilterType}
        onToggleProvider={toggleFilterProvider}
        onClearAll={clearAllFilters}
      />

      <WorkspaceNewTabPopover
        open={newTabMenuTarget !== null}
        anchor={newTabMenuTarget?.anchor ?? { left: 24, bottom: 96 }}
        workspaceTitle={newTabMenuTarget?.title ?? "Workspace"}
        hostId={newTabMenuTarget?.wsRef.hostId ?? archivedHostId ?? onlineHostIds[0] ?? ""}
        compact={layout.compact}
        items={resolvedNewTabMenu.items}
        showHistorySeparator={resolvedNewTabMenu.showHistorySeparator}
        terminalProfiles={newTabMenuQuery.data?.terminalProfiles ?? []}
        p={p}
        onClose={() => setNewTabMenuTarget(null)}
        onSelectItem={(item: NewTabMenuItem) => {
          const target = newTabMenuTarget;
          if (!target) return;
          if (item.id === "tab:archived-agents") {
            update((cur) => ({ ...cur, archivedSectionCollapsed: false }));
            return;
          }
          if (item.id === "tab:agent") {
            triggerNewTabInWorkspace(target.wsRef, "agent");
            return;
          }
          if (item.id === "tab:browser") {
            if (isElectronDesktopRuntime()) {
              triggerNewTabInWorkspace(target.wsRef, "browser");
            } else {
              void launchRemoteBrowserTab(target.wsRef);
            }
            return;
          }
          if (item.id === "tab:terminal") {
            void launchAndOpenWorkspaceTerminal(target).catch((err) => {
              toast.error(err instanceof Error ? err.message : "Could not open terminal");
            });
            return;
          }
          if (item.panelId) {
            if (workspaceLayout) {
              try {
                workspaceLayout(target.wsRef.id).open(
                  { panelId: item.panelId },
                  { intent: "new" },
                );
                if (activeWorkspaceKey !== target.wsRef.key) {
                  navigation.openWorkspace(target.wsRef);
                }
                dismiss();
                return;
              } catch {
                // Fall through if workspace layout is not mounted yet.
              }
            }
            toast.error(`Could not open ${item.label}`);
          }
        }}
        onSelectProfile={(profile: TerminalProfileItem) => {
          const target = newTabMenuTarget;
          if (!target) return;
          void launchAndOpenWorkspaceTerminal(target, {
            name: profile.name,
            command: profile.command,
            args: profile.args,
          }).catch((err) => {
            toast.error(err instanceof Error ? err.message : `Could not launch ${profile.name}`);
          });
        }}
        onEditProfiles={undefined}
      />

      <ContextMenuHost
        menu={menu}
        compact={layout.compact}
        onClose={() => setMenu(null)}
        p={p}
      />
      <RenameModal dialog={renameDialog} onClose={() => setRenameDialog(null)} p={p} />
      <ConfirmActionModal
        dialog={confirmDialog}
        onClose={() => setConfirmDialog(null)}
        p={p}
      />
    </View>
  );
}
