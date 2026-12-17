import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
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
  type PluginSidebarViewProps,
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
  archivedChangedSub,
  deleteAgentRpc,
  deleteProjectRpc,
  deleteWorkspaceRpc,
  getNewTabMenuRpc,
  launchTerminalRpc,
  listArchivedRpc,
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
  type FilterStatusMode,
  type FilterTypeMode,
  type PopoverAnchor,
  type QuickControlsAnchor,
} from "./quick-popover";
import {
  computeSyncedOrder,
  sortTabItemsByRule,
  tabItemKeyForAgent,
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
import {
  ArchivedProjectHeaderRow,
  ArchivedSessionRow,
  ArchivedWorkspaceRow,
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
import { useFocusedTab, useSidebarlyHost } from "./workspace-layout";

const UNGROUPED_PROJECT_KEY = "__sidebarly_ungrouped__";
const PINNED_SECTION_KEY = "__sidebarly_pinned__";
const KEY_SEP = "\u0000";
const EMPTY_TERM_ENTRIES: readonly TerminalEntry[] = [];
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
  readonly isRunning: boolean;
  readonly needsAttention: boolean;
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
    };

interface ArchivedSessionTreeEntry {
  readonly item: ArchivedSessionItem;
  readonly depth: number;
}

interface ArchivedProjectGroup {
  readonly projectId: string;
  readonly projectName: string;
  readonly projectRootPath: string;
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly workspaces: readonly (ArchivedWorkspaceItem & {
    readonly visibleSessions: readonly ArchivedSessionTreeEntry[];
  })[];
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
    if (mode === "name") {
      const aTitle = (a.title?.trim() || "Untitled session").toLowerCase();
      const bTitle = (b.title?.trim() || "Untitled session").toLowerCase();
      return aTitle.localeCompare(bTitle);
    }
    if (mode === "recent") {
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
    }
    return a.createdAt.localeCompare(b.createdAt);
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

  const listArchived = useRpc(listArchivedRpc);
  const renameAgent = useRpc(renameAgentRpc);
  const renameTerminal = useRpc(renameTerminalRpc);
  const renameWorkspace = useRpc(renameWorkspaceRpc);
  const restoreWorkspace = useRpc(restoreWorkspaceRpc);
  const unarchiveAgent = useRpc(unarchiveAgentRpc);
  const unarchiveWorkspaceSessions = useRpc(unarchiveWorkspaceSessionsRpc);
  const deleteAgent = useRpc(deleteAgentRpc);
  const deleteWorkspace = useRpc(deleteWorkspaceRpc);
  const deleteProject = useRpc(deleteProjectRpc);
  const searchContent = useRpc(searchContentRpc);
  const getNewTabMenu = useRpc(getNewTabMenuRpc);
  const launchTerminal = useRpc(launchTerminalRpc);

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

  // Search-bar filter popover (type, status, harnesses).
  const [filterType, setFilterType] = useState<FilterTypeMode>("all");
  const [filterStatus, setFilterStatus] = useState<FilterStatusMode>("all");
  const [filterProviders, setFilterProviders] = useState<ReadonlySet<string>>(() => new Set());
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [filterPopoverAnchor, setFilterPopoverAnchor] = useState<PopoverAnchor>({
    left: 24,
    bottom: 90,
  });
  const filterButtonRef = useRef<View | null>(null);
  const hasActiveFilters =
    filterType !== "all" || filterStatus !== "all" || filterProviders.size > 0;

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
    setFilterStatus("all");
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
    staleTime: 10_000,
    retry: 1,
  });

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
  const multiHost = onlineHostIds.length > 1;

  // Archived data query + live daemon subscription invalidation.
  const [archivedRev, setArchivedRev] = useState(0);
  useSubscription(archivedChangedSub, {}, (event) => {
    setArchivedRev(event.rev);
  });

  const archivedQuery = useQuery({
    queryKey: ["sidebarly", "archived", archivedRev],
    queryFn: () => listArchived({}),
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
    ],
    queryFn: () =>
      searchContent({
        query: debouncedQuery,
        includeArchived: settings.searchIncludeArchived,
        terminalIds: allOpenTerminalIds,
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

  // Track active tab in the focused workspace to highlight terminals accurately.
  const focusedTab = useFocusedTab(active.workspace);
  const activeWorkspaceKey = active.workspace?.key ?? null;
  const activeTerminalId =
    focusedTab?.panelId === "paseo/terminal" ? focusedTab.terminalId : null;
  const activeNonSessionTab =
    focusedTab !== null &&
    focusedTab.panelId !== "paseo/agent" &&
    focusedTab.panelId !== "paseo/terminal";
  const activeAgentKey =
    activeTerminalId !== null || activeNonSessionTab ? null : (active.agent?.key ?? null);

  // 1. Projects
  const allProjectRefs = useProjects({ orderBy: ["displayName", "asc"] });
  const activeProjectIdsSet = useMemo(
    () => new Set(allProjectRefs.map((ref) => ref.id)),
    [allProjectRefs],
  );

  // 2. Workspaces (grouped by project, sorted per user preference)
  const workspaceComparator = useCallback(
    (a: PluginWorkspaceSnapshot, b: PluginWorkspaceSnapshot) => {
      const aPinned = a.pinnedAt !== null;
      const bPinned = b.pinnedAt !== null;
      if (aPinned !== bPinned) return aPinned ? -1 : 1;

      if (settings.workspaceSort === "name") {
        const aName = (a.title?.trim() || a.name).toLowerCase();
        const bName = (b.title?.trim() || b.name).toLowerCase();
        return aName.localeCompare(bName);
      }
      if (settings.workspaceSort === "created") {
        return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
      }
      const aTime = a.lastPromptAt ?? a.createdAt ?? "";
      const bTime = b.lastPromptAt ?? b.createdAt ?? "";
      if (aTime !== bTime) return bTime.localeCompare(aTime);
      return (a.title?.trim() || a.name).localeCompare(b.title?.trim() || b.name);
    },
    [settings.workspaceSort],
  );

  const workspaceGroups = useWorkspaces({
    where: (ws) => !ws.background,
    orderBy: workspaceComparator,
    groupBy: (ws) => ws.project?.key ?? UNGROUPED_PROJECT_KEY,
  });

  const { activeWorkspaceRefById, projectKeyByWorkspaceKey } = useMemo(() => {
    const byId = new Map<string, WorkspaceRef>();
    const projByWs = new Map<string, string>();
    for (const group of workspaceGroups) {
      for (const wsRef of group.items) {
        byId.set(wsRef.id, wsRef);
        projByWs.set(wsRef.key, group.key);
      }
    }
    return { activeWorkspaceRefById: byId, projectKeyByWorkspaceKey: projByWs };
  }, [workspaceGroups]);

  const projectRecentGroups = useWorkspaces({
    where: (ws) => !ws.background,
    orderBy: (a, b) =>
      (b.lastPromptAt ?? b.createdAt ?? "").localeCompare(a.lastPromptAt ?? a.createdAt ?? ""),
    groupBy: (ws) => ws.project?.key ?? UNGROUPED_PROJECT_KEY,
  });

  const projectCreatedGroups = useWorkspaces({
    where: (ws) => !ws.background,
    orderBy: ["createdAt", "asc"],
    groupBy: (ws) => ws.project?.key ?? UNGROUPED_PROJECT_KEY,
  });

  const pinnedWorkspaces = useWorkspaces({
    where: (ws) => !ws.background && ws.pinnedAt !== null,
    orderBy: ["pinnedAt", "desc"],
  });

  const urgentProjectGroups = useWorkspaces({
    where: (ws) => !ws.background && ws.indicator !== "done",
    orderBy: (a, b) =>
      urgencyRank(workspaceIndicatorToUrgency(b.indicator)) -
      urgencyRank(workspaceIndicatorToUrgency(a.indicator)),
    groupBy: (ws) => ({
      key: ws.project?.key ?? UNGROUPED_PROJECT_KEY,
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
        a.requiresAttention || a.attentionReason === "permission" || a.attentionReason === "error"
          ? "1"
          : "0",
        (a.title?.trim() || "Untitled session").toLowerCase(),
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

  // Top status section: working (blue dot) first, then finished (green dot, most recent first).
  const workingAgentRefs = useAgents({
    where: (a) =>
      !a.background &&
      a.attentionReason !== "permission" &&
      (a.status === "running" || a.status === "initializing" || a.backgroundWork.count > 0),
    orderBy: ["lastActivityAt", "desc"],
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
    orderBy: (a, b) => {
      const aTime = a.lastActivityAt >= a.updatedAt ? a.lastActivityAt : a.updatedAt;
      const bTime = b.lastActivityAt >= b.updatedAt ? b.lastActivityAt : b.updatedAt;
      return bTime.localeCompare(aTime);
    },
  });

  const activeAgentLastPromptAt = archivedQuery.data?.activeAgentLastPromptAt;
  const archivedFetchedAtIso = useMemo(
    () => (archivedQuery.dataUpdatedAt > 0 ? new Date(archivedQuery.dataUpdatedAt).toISOString() : ""),
    [archivedQuery.dataUpdatedAt],
  );

  // Index per-workspace agent entries + parent relationships.
  const { workspaceAgentIndex, agentWorkspaceKeyByAgentKey } = useMemo(() => {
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

    for (const group of agentMetaGroups) {
      const ref = group.items[0];
      if (!ref || !group.title) continue;
      const [
        workspaceKey = "",
        parentRaw = "",
        createdAt = "",
        rawLastActivityAt = "",
        runningFlag = "0",
        provider = "",
        attentionFlag = "0",
        sortTitle = "",
      ] = group.title.split(KEY_SEP);
      if (!workspaceKey) continue;

      // Prefer real lastUserMessageAt over updatedAt so unarchiving/renaming does not fake recency.
      const serverPromptAt = activeAgentLastPromptAt?.[ref.id];
      const hasLiveNewerActivity =
        runningFlag === "1" ||
        (archivedFetchedAtIso.length > 0 && rawLastActivityAt > archivedFetchedAtIso);
      const lastActivityAt =
        serverPromptAt && !hasLiveNewerActivity ? serverPromptAt : rawLastActivityAt;

      wsByAgent.set(ref.key, workspaceKey);
      const entry: AgentMetaEntry = {
        ref,
        itemKey: tabItemKeyForAgent(ref.id),
        workspaceKey,
        parentAgentKey: parentRaw || null,
        provider,
        isRunning: runningFlag === "1",
        needsAttention: attentionFlag === "1",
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

    return { workspaceAgentIndex: byWs, agentWorkspaceKeyByAgentKey: wsByAgent };
  }, [agentMetaGroups, activeAgentLastPromptAt, archivedFetchedAtIso]);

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
    if (filterType === "terminals") return new Set<string>();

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
        if (filterStatus === "running" && !entry.isRunning) continue;
        if (filterStatus === "attention" && !entry.needsAttention) continue;
        set.add(entry.ref.key);
      }
    }
    return set;
  }, [
    isFiltering,
    isSearching,
    filterType,
    filterStatus,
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
    const append = (refs: readonly AgentRef[]) => {
      for (const ref of refs) {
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
    return out;
  }, [
    workingAgentRefs,
    finishedAgentRefs,
    matchedActiveAgentKeys,
    agentWorkspaceKeyByAgentKey,
    projectKeyByWorkspaceKey,
  ]);

  // Compute unified top-level Tabs (sessions + terminals) rule order & synced order for any workspace.
  const computeWorkspaceTabModel = useCallback(
    (wsKey: string) => {
      const wsAgents = workspaceAgentIndex.get(wsKey);
      const termEntries = allTerminalsByWs.get(wsKey) ?? EMPTY_TERM_ENTRIES;
      const wsPins = settings.manualTabPins[wsKey] ?? EMPTY_WS_PINS;

      type TopItem =
        | (SortableTabMeta & { readonly kind: "session"; readonly agent: AgentMetaEntry })
        | (SortableTabMeta & { readonly kind: "terminal"; readonly term: TerminalEntry });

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
        } else {
          const allowTerminalsByFilter =
            filterType !== "sessions" &&
            (filterType === "terminals" ||
              (filterStatus === "all" && filterProviders.size === 0));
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

      const fullTotal = (wsAgents ? wsAgents.allAgentKeys.size : 0) + termEntries.length;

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
      settings.manualTabPins,
      settings.sessionSort,
      matchedActiveAgentKeys,
      isSearching,
      isFiltering,
      filterType,
      filterStatus,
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

  useWorkspaceTabSync({
    activeWorkspace: active.workspace,
    workspaceLayout,
    compact: layout.compact,
    ruleSortedKeys: activeWorkspaceTabModel?.ruleSortedKeys ?? [],
    syncedItemOrder: activeWorkspaceTabModel?.syncedKeys ?? [],
    pins: activeWorkspaceTabModel?.pins ?? EMPTY_WS_PINS,
    onUpdatePins: handleUpdateWorkspacePins,
  });

  // Workspaces per project are already sorted by workspaceComparator (using real lastPromptAt, never polluted by unarchive).
  const workspacesByProjectMap = useMemo(() => {
    const map = new Map<string, readonly WorkspaceRef[]>();
    for (const group of workspaceGroups) {
      map.set(group.key, group.items);
    }
    return map;
  }, [workspaceGroups]);

  // Order active projects using `projectSort` ("recent" | "name" | "created").
  const orderedProjects = useMemo(() => {
    const hiddenSet = new Set(settings.hiddenProjects);
    const visible: { key: string; ref: ProjectRef | null; workspaces: readonly WorkspaceRef[] }[] =
      [];

    const projectRefByKey = new Map<string, ProjectRef>();
    for (const ref of allProjectRefs) projectRefByKey.set(ref.key, ref);

    const seen = new Set<string>();
    for (const ref of allProjectRefs) {
      if (hiddenSet.has(ref.key)) continue;
      const wsList = workspacesByProjectMap.get(ref.key) ?? [];
      if (wsList.length === 0 && !settings.showEmptyProjects) continue;
      seen.add(ref.key);
      visible.push({ key: ref.key, ref, workspaces: wsList });
    }

    const ungroupedWs = workspacesByProjectMap.get(UNGROUPED_PROJECT_KEY);
    if (ungroupedWs && ungroupedWs.length > 0 && !hiddenSet.has(UNGROUPED_PROJECT_KEY)) {
      visible.push({ key: UNGROUPED_PROJECT_KEY, ref: null, workspaces: ungroupedWs });
    }
    for (const [projKey, wsList] of workspacesByProjectMap) {
      if (projKey === UNGROUPED_PROJECT_KEY || seen.has(projKey) || hiddenSet.has(projKey)) {
        continue;
      }
      visible.push({
        key: projKey,
        ref: projectRefByKey.get(projKey) ?? null,
        workspaces: wsList,
      });
    }

    if (settings.projectSort === "recent") {
      const recentOrder = new Map<string, number>();
      projectRecentGroups.forEach((grp, idx) => recentOrder.set(grp.key, idx));

      visible.sort((a, b) => {
        if (a.key === UNGROUPED_PROJECT_KEY) return 1;
        if (b.key === UNGROUPED_PROJECT_KEY) return -1;
        const aRank = recentOrder.get(a.key) ?? Number.MAX_SAFE_INTEGER;
        const bRank = recentOrder.get(b.key) ?? Number.MAX_SAFE_INTEGER;
        return aRank - bRank;
      });
    } else if (settings.projectSort === "created") {
      const createdOrder = new Map<string, number>();
      projectCreatedGroups.forEach((grp, idx) => createdOrder.set(grp.key, idx));
      visible.sort((a, b) => {
        if (a.key === UNGROUPED_PROJECT_KEY) return 1;
        if (b.key === UNGROUPED_PROJECT_KEY) return -1;
        const aRank = createdOrder.get(a.key) ?? Number.MAX_SAFE_INTEGER;
        const bRank = createdOrder.get(b.key) ?? Number.MAX_SAFE_INTEGER;
        return aRank - bRank;
      });
    }

    return visible;
  }, [
    allProjectRefs,
    workspacesByProjectMap,
    projectRecentGroups,
    projectCreatedGroups,
    settings.hiddenProjects,
    settings.showEmptyProjects,
    settings.projectSort,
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
        projectId: string;
        projectName: string;
        projectRootPath: string;
        workspaces: (ArchivedWorkspaceItem & {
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

      let proj = byProject.get(ws.projectId);
      if (!proj) {
        proj = {
          projectId: ws.projectId,
          projectName: ws.projectName,
          projectRootPath: ws.projectRootPath,
          workspaces: [],
        };
        byProject.set(ws.projectId, proj);
      }
      proj.workspaces.push({ ...ws, visibleSessions });
    }

    const groups: ArchivedProjectGroup[] = [];
    for (const proj of byProject.values()) {
      const sortedWorkspaces = [...proj.workspaces].sort((a, b) => {
        if (settings.workspaceSort === "name") {
          return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        }
        if (settings.workspaceSort === "created") {
          return (a.createdAt ?? a.lastActivityAt).localeCompare(b.createdAt ?? b.lastActivityAt);
        }
        return b.lastActivityAt.localeCompare(a.lastActivityAt);
      });

      const lastActivityAt = sortedWorkspaces.reduce(
        (acc, w) => (w.lastActivityAt > acc ? w.lastActivityAt : acc),
        "",
      );
      const createdAt = sortedWorkspaces.reduce((acc, w) => {
        const val = w.createdAt ?? w.lastActivityAt;
        return acc === "" || (val && val < acc) ? val : acc;
      }, "");

      groups.push({
        projectId: proj.projectId,
        projectName: proj.projectName,
        projectRootPath: proj.projectRootPath,
        createdAt,
        lastActivityAt,
        workspaces: sortedWorkspaces,
      });
    }

    groups.sort((a, b) => {
      if (settings.projectSort === "name") {
        return a.projectName.toLowerCase().localeCompare(b.projectName.toLowerCase());
      }
      if (settings.projectSort === "created") {
        return a.createdAt.localeCompare(b.createdAt);
      }
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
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
    if (settings.showPinnedSection && pinnedWorkspaces.length > 0 && !collapsedProjectsSet.has(PINNED_SECTION_KEY)) {
      return true;
    }
    for (const proj of orderedProjects) {
      if (!collapsedProjectsSet.has(proj.key)) return true;
      for (const ws of proj.workspaces) {
        if (!collapsedWorkspacesSet.has(ws.key)) return true;
      }
    }
    if (archivedProjects.length > 0) {
      if (!settings.archivedSectionCollapsed) return true;
      for (const proj of archivedProjects) {
        if (!collapsedArchivedProjectsSet.has(proj.projectId)) return true;
        for (const ws of proj.workspaces) {
          if (!collapsedArchivedWorkspacesSet.has(ws.workspaceId)) return true;
        }
      }
    }
    return false;
  }, [
    settings.showPinnedSection,
    settings.archivedSectionCollapsed,
    pinnedWorkspaces.length,
    orderedProjects,
    archivedProjects,
    collapsedProjectsSet,
    collapsedWorkspacesSet,
    collapsedArchivedProjectsSet,
    collapsedArchivedWorkspacesSet,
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
      const allArchProjIds = archivedProjects.map((proj) => proj.projectId);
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
      navigation.openAgent(entry.ref);
    },
    [update, navigation],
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

  const killTerminal = useCallback(
    async (wsKey: string, termRef: TerminalRef) => {
      try {
        await paseo.terminals.ref(termRef).kill();
        unpinManualTab(wsKey, tabItemKeyForTerminal(termRef.id));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not close terminal");
      }
    },
    [paseo, toast, unpinManualTab],
  );

  const archiveAgent = useCallback(
    async (wsKey: string, agentRef: AgentRef) => {
      try {
        await paseo.agents.ref(agentRef).archive();
        unpinManualTab(wsKey, tabItemKeyForAgent(agentRef.id));
        invalidateArchived();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not archive session");
      }
    },
    [paseo, toast, unpinManualTab, invalidateArchived],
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
    async (wsId: string, name: string) => {
      if (!archivedHostId) return;
      try {
        await restoreWorkspace({ hostId: archivedHostId, workspaceId: wsId });
        invalidateArchived();
        toast.show(`Unarchived workspace ${name}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not unarchive workspace");
      }
    },
    [archivedHostId, restoreWorkspace, invalidateArchived, toast],
  );

  const runUnarchiveWorkspaceSessions = useCallback(
    async (ws: ArchivedWorkspaceItem, displayName: string) => {
      if (!archivedHostId) return;
      const agentIds = ws.sessions.map((s) => s.id);
      if (agentIds.length === 0) return;
      try {
        const res = await unarchiveWorkspaceSessions({
          hostId: archivedHostId,
          workspaceId: ws.workspaceId,
          agentIds,
        });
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
    [archivedHostId, unarchiveWorkspaceSessions, invalidateArchived, toast],
  );

  const handleUnarchiveWorkspace = useCallback(
    (ws: ArchivedWorkspaceItem, displayName: string) => {
      if (ws.isWorkspaceArchived) {
        void handleRestoreWorkspace(ws.workspaceId, displayName);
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
    async (ws: ArchivedWorkspaceItem, session: ArchivedSessionItem) => {
      if (!archivedHostId) return;
      const title = session.title?.trim() || "Untitled session";
      try {
        await unarchiveAgent({
          hostId: archivedHostId,
          agentId: session.id,
          workspaceId: ws.workspaceId,
          isWorkspaceArchived: ws.isWorkspaceArchived,
        });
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
    [archivedHostId, unarchiveAgent, invalidateArchived, toast],
  );

  const promptRenameArchivedWorkspace = useCallback(
    (ws: ArchivedWorkspaceItem, info: { title: string; rawName: string }) => {
      const liveRef = !ws.isWorkspaceArchived
        ? (activeWorkspaceRefById.get(ws.workspaceId) ?? null)
        : null;
      if (liveRef) {
        promptRenameActiveWorkspace(liveRef, { title: info.title, name: info.rawName });
        return;
      }
      if (!archivedHostId) return;
      setRenameDialog({
        modalTitle: "Rename workspace",
        currentName: info.title,
        placeholder: info.rawName,
        hint: `Leave blank to restore the default name (${info.rawName}).`,
        allowEmpty: true,
        onSave: async (nextTitle) => {
          try {
            await renameWorkspace({
              hostId: archivedHostId,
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
        return changed ? { ...cur, manualTabPins: nextPins } : cur;
      });
    },
    [update],
  );

  const promptDeleteActiveSession = useCallback(
    (wsKey: string, agentRef: AgentRef, info: { title: string; running: boolean }) => {
      setConfirmDialog({
        title: "Delete session permanently",
        body: info.running
          ? `"${info.title}" is currently running. Permanently delete this session and erase its conversation history? This cannot be undone.`
          : `Permanently delete "${info.title}" and erase its conversation history? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            await deleteAgent({ hostId: agentRef.hostId, agentId: agentRef.id });
            unpinManualTab(wsKey, tabItemKeyForAgent(agentRef.id));
            invalidateArchived();
            toast.show(`Deleted ${info.title}`);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete session");
          }
        },
      });
    },
    [deleteAgent, unpinManualTab, invalidateArchived, toast],
  );

  const promptDeleteArchivedSession = useCallback(
    (session: ArchivedSessionItem) => {
      if (!archivedHostId) return;
      const title = session.title?.trim() || "Untitled session";
      setConfirmDialog({
        title: "Delete archived session permanently",
        body: `Permanently delete archived session "${title}" and erase its conversation history? This cannot be undone.`,
        confirmLabel: "Delete permanently",
        danger: true,
        onConfirm: async () => {
          try {
            const res = await deleteAgent({
              hostId: archivedHostId,
              agentId: session.id,
              workspaceId: session.workspaceId,
            });
            invalidateArchived();
            toast.show(
              res.deletedWorkspace
                ? `Deleted ${title} and empty archived workspace`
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
    (ws: ArchivedWorkspaceItem, displayName: string) => {
      if (!archivedHostId) return;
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
              hostId: archivedHostId,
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
            invalidateArchived();
            toast.show(`Deleted project ${title}`);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not delete project");
          }
        },
      });
    },
    [archivedHostId, deleteProject, clearDeletedWorkspacePins, invalidateArchived, toast],
  );

  const promptDeleteArchivedProject = useCallback(
    (proj: ArchivedProjectGroup) => {
      if (!archivedHostId) return;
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
              hostId: archivedHostId,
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
            update((cur) =>
              cur.hiddenProjects.includes(projectKey)
                ? cur
                : { ...cur, hiddenProjects: [...cur.hiddenProjects, projectKey] },
            );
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
    ) => {
      const items: ContextMenuItem[] = [
        {
          id: "pin-workspace",
          label: info.pinned ? "Unpin workspace" : "Pin workspace",
          icon: info.pinned ? "PinOff" : "Pin",
          onPress: () => togglePinWorkspace(wsRef, info.pinned),
        },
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
          onPress: () => navigation.openAgent(agentRef),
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
      ws: ArchivedWorkspaceItem,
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
    (x: number, y: number, ws: ArchivedWorkspaceItem, session: ArchivedSessionItem) => {
      const title = session.title?.trim() || "Untitled session";
      const items: ContextMenuItem[] = [
        {
          id: "rename-archived",
          label: "Rename session…",
          icon: "Pencil",
          onPress: () => {
            if (archivedHostId) promptRenameSession(archivedHostId, session.id, title);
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
          onPress: () => promptDeleteArchivedSession(session),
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

  // Reusable renderer for one Active Workspace + its unified synced Tabs (Sessions & Terminals).
  const renderWorkspaceBlock = (
    wsRef: WorkspaceRef,
    options: { keyPrefix: string; showProjectTag?: boolean },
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
          : activeTerminalId !== null && row.ref.id === activeTerminalId,
      );
    const isWorkspaceRowActive = isThisWorkspaceActive && (isCollapsed || !hasActiveChild);

    return (
      <View key={`${options.keyPrefix}:${wsRef.key}`} style={{ gap: g.rowGap }}>
        <WorkspaceGroupRow
          workspaceRef={wsRef}
          depth={1}
          collapsed={isCollapsed}
          childCount={model.totalCount}
          isActiveRow={isWorkspaceRowActive}
          showProjectTag={options.showProjectTag}
          showBranchBadges={settings.showBranchBadges}
          showDiffStats={settings.showDiffStats}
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
          onTogglePin={(pinned) => togglePinWorkspace(wsRef, pinned)}
          onRename={(info) => promptRenameActiveWorkspace(wsRef, info)}
          onCopyPath={(directory) => copyWithToast(directory, "path")}
          onArchive={(title) => promptArchiveWorkspace(wsRef, title)}
          onDelete={(title) => promptDeleteActiveWorkspace(wsRef, title)}
          onOpenNewMenu={(anchor, info) => openWorkspaceNewTabMenu(wsRef, anchor, info)}
          onContextMenu={(x, y, info) => openWorkspaceContextMenu(x, y, wsRef, info)}
        />
        {!isCollapsed && hasChildren ? (
          <View style={{ gap: g.rowGap }}>
            {model.rows.map((row) => {
              const isManualPinned = Boolean(model.pins[row.itemKey]);
              if (row.kind === "session") {
                return (
                  <SessionRow
                    key={`${options.keyPrefix}:s:${row.ref.key}`}
                    agentRef={row.ref}
                    depth={row.depth}
                    isActive={activeAgentKey === row.ref.key}
                    isManualPinned={row.canManualPin && isManualPinned}
                    dimClosedSessions={settings.dimClosedSessions}
                    compact={layout.compact}
                    g={g}
                    p={p}
                    onPress={() => navigation.openAgent(row.ref)}
                    onUnpin={() => unpinManualTab(wsRef.key, row.itemKey)}
                    onRename={(title) =>
                      promptRenameSession(row.ref.hostId, row.ref.id, title)
                    }
                    onCopyId={(id) => copyWithToast(id, "agent ID")}
                    onArchive={(info) => promptArchiveSession(wsRef.key, row.ref, info)}
                    onDelete={(info) => promptDeleteActiveSession(wsRef.key, row.ref, info)}
                    onContextMenu={(x, y, info) =>
                      openSessionContextMenu(x, y, wsRef.key, row.ref, info)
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
                  compact={layout.compact}
                  g={g}
                  p={p}
                  onPress={() => navigation.openTerminal(row.ref)}
                  onUnpin={() => unpinManualTab(wsRef.key, row.itemKey)}
                  onRename={(title) =>
                    promptRenameTerminal(row.ref.hostId, row.ref.id, title)
                  }
                  onCopyId={(id) => copyWithToast(id, "terminal ID")}
                  onClose={() => void killTerminal(wsRef.key, row.ref)}
                  onContextMenu={(x, y, info) =>
                    openTerminalContextMenu(x, y, wsRef.key, row.ref, info)
                  }
                />
              );
            })}
          </View>
        ) : null}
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
                dimClosedSessions={settings.dimClosedSessions}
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
              count={pinnedWorkspaces.length}
              g={g}
              p={p}
              onToggle={() => toggleProject(PINNED_SECTION_KEY)}
            />
            {!pinnedCollapsed ? (
              <View style={{ gap: g.rowGap, paddingTop: Math.max(0, g.projectGap - g.rowGap) }}>
                {pinnedWorkspaces.map((wsRef) =>
                  renderWorkspaceBlock(wsRef, {
                    keyPrefix: "pin",
                    showProjectTag: true,
                  }),
                )}
              </View>
            ) : null}
          </View>
        ) : null}

        {visibleProjects.map((proj) => {
          const isCollapsed = !isSearching && collapsedProjectsSet.has(proj.key);
          const hostLabel =
            multiHost && proj.ref ? (hostLabelById.get(proj.ref.hostId) ?? null) : null;
          const urgency = projectUrgencyMap.get(proj.key) ?? "none";

          return (
            <View key={proj.key} style={{ gap: g.rowGap }}>
              {proj.ref ? (
                <ProjectHeaderRow
                  projectRef={proj.ref}
                  hostLabel={hostLabel}
                  collapsed={isCollapsed}
                  collapsedUrgency={urgency}
                  workspaceCount={proj.workspaces.length}
                  compact={layout.compact}
                  g={g}
                  p={p}
                  onToggle={() => toggleProject(proj.key)}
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
                  collapsed={isCollapsed}
                  collapsedUrgency={urgency}
                  count={proj.workspaces.length}
                  compact={layout.compact}
                  g={g}
                  p={p}
                  onToggle={() => toggleProject(proj.key)}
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
                    renderWorkspaceBlock(wsRef, { keyPrefix: proj.key }),
                  )}
                </View>
              ) : null}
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
                    !isSearching && collapsedArchivedProjectsSet.has(proj.projectId);
                  return (
                    <View key={`arch-proj:${proj.projectId}`} style={{ gap: g.rowGap }}>
                      <ArchivedProjectHeaderRow
                        title={proj.projectName}
                        collapsed={projCollapsed}
                        workspaceCount={proj.workspaces.length}
                        compact={layout.compact}
                        g={g}
                        p={p}
                        onToggle={() => toggleArchivedProject(proj.projectId)}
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
                                      void handleRestoreWorkspace(ws.workspaceId, ws.name);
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
                                          hostId={archivedHostId}
                                          provider={s.provider}
                                          title={title}
                                          depth={entry.depth}
                                          isActive={isAct}
                                          compact={layout.compact}
                                          g={g}
                                          p={p}
                                          onRename={() => {
                                            if (archivedHostId) {
                                              promptRenameSession(archivedHostId, s.id, title);
                                            }
                                          }}
                                          onCopyId={() => copyWithToast(s.id, "agent ID")}
                                          onUnarchive={() => void handleUnarchiveSession(ws, s)}
                                          onDelete={() => promptDeleteArchivedSession(s)}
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
        filterStatus={filterStatus}
        filterProviders={filterProviders}
        availableProviders={availableProviders}
        hasActiveFilters={hasActiveFilters}
        p={p}
        onClose={() => setFilterPopoverOpen(false)}
        onChangeType={setFilterType}
        onChangeStatus={setFilterStatus}
        onToggleProvider={toggleFilterProvider}
        onClearAll={clearAllFilters}
      />

      <WorkspaceNewTabPopover
        open={newTabMenuTarget !== null}
        anchor={newTabMenuTarget?.anchor ?? { left: 24, bottom: 96 }}
        workspaceTitle={newTabMenuTarget?.title ?? "Workspace"}
        hostId={newTabMenuTarget?.wsRef.hostId ?? archivedHostId ?? onlineHostIds[0] ?? ""}
        compact={layout.compact}
        items={
          newTabMenuQuery.data?.items ?? [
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
          ]
        }
        showHistorySeparator={newTabMenuQuery.data?.showHistorySeparator ?? false}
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
          if (item.id === "tab:terminal") {
            if (activeWorkspaceKey !== target.wsRef.key) {
              navigation.openWorkspace(target.wsRef);
            }
            void launchTerminal({
              hostId: target.wsRef.hostId,
              workspaceId: target.wsRef.id,
              directory: target.directory,
            })
              .then(({ terminalId }) => {
                navigation.openTerminal({
                  kind: "terminal",
                  hostId: target.wsRef.hostId,
                  id: terminalId,
                  key: `${target.wsRef.hostId}:${terminalId}`,
                });
                dismiss();
              })
              .catch((err) => {
                toast.error(err instanceof Error ? err.message : "Could not open terminal");
              });
            return;
          }
          if (item.panelId) {
            if (activeWorkspaceKey !== target.wsRef.key) {
              navigation.openWorkspace(target.wsRef);
            }
            if (workspaceLayout) {
              try {
                workspaceLayout(target.wsRef.id).open(
                  { panelId: item.panelId },
                  { intent: "new" },
                );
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
          if (activeWorkspaceKey !== target.wsRef.key) {
            navigation.openWorkspace(target.wsRef);
          }
          void launchTerminal({
            hostId: target.wsRef.hostId,
            workspaceId: target.wsRef.id,
            directory: target.directory,
            name: profile.name,
            command: profile.command,
            args: profile.args,
          })
            .then(({ terminalId }) => {
              navigation.openTerminal({
                kind: "terminal",
                hostId: target.wsRef.hostId,
                id: terminalId,
                key: `${target.wsRef.hostId}:${terminalId}`,
              });
              dismiss();
            })
            .catch((err) => {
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
