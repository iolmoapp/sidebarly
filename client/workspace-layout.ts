import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  PluginClientContext,
  PluginOpenScreenInput,
  PluginSidebarViewController,
  PluginWorkspaceLayout,
  WorkspaceRef,
} from "@getpaseo/plugin/client";

export type WorkspaceLayoutGetter = (workspaceId: string) => PluginWorkspaceLayout;
export type OpenSettingsFn = (id: string) => void;
export type OpenScreenFn = (input: PluginOpenScreenInput) => void;

export interface SidebarlyHostContextValue {
  readonly workspaceLayout?: WorkspaceLayoutGetter;
  readonly sidebarView?: PluginSidebarViewController;
  readonly openSettings?: OpenSettingsFn;
  readonly openScreen?: OpenScreenFn;
}

export const SidebarlyHostContext = createContext<SidebarlyHostContextValue>({});

export function useSidebarlyHost(): SidebarlyHostContextValue {
  return useContext(SidebarlyHostContext);
}

export function extractHostContext(client: PluginClientContext): SidebarlyHostContextValue {
  const candidate = client as PluginClientContext & {
    workspaceLayout?: WorkspaceLayoutGetter;
  };
  return {
    workspaceLayout:
      typeof candidate.workspaceLayout === "function"
        ? (workspaceId: string) => candidate.workspaceLayout!(workspaceId)
        : undefined,
    sidebarView: client.sidebarView,
    openSettings:
      typeof client.openSettings === "function"
        ? (id: string) => client.openSettings(id)
        : undefined,
    openScreen:
      typeof client.openScreen === "function"
        ? (input: PluginOpenScreenInput) => client.openScreen(input)
        : undefined,
  };
}

export interface FocusedTabInfo {
  readonly tabId: string;
  readonly panelId: string;
  readonly terminalId: string | null;
  readonly agentId: string | null;
  readonly browserId: string | null;
}

export interface DraftTabEntry {
  readonly tabId: string;
  readonly workspaceKey: string;
  readonly title: string;
  readonly sortTitle: string;
  readonly createdAt: string;
}

export type WorkspaceDraftMap = ReadonlyMap<string, readonly DraftTabEntry[]>;

export const EMPTY_DRAFTS: WorkspaceDraftMap = new Map();

const NOOP_SUBSCRIBE = () => () => {};
// Persist first-seen timestamps across sidebar remounts so draft tabs keep stable temporal order.
const draftFirstSeenAt = new Map<string, string>();
const MAX_TRACKED_DRAFT_TIMESTAMPS = 512;

function stampDraftCreatedAt(tabId: string, baseMs: number, offsetIdx: number): string {
  const existing = draftFirstSeenAt.get(tabId);
  if (existing) return existing;
  const createdAt = new Date(baseMs + offsetIdx).toISOString();
  draftFirstSeenAt.set(tabId, createdAt);
  if (draftFirstSeenAt.size > MAX_TRACKED_DRAFT_TIMESTAMPS) {
    const oldest = draftFirstSeenAt.keys().next().value;
    if (oldest !== undefined) draftFirstSeenAt.delete(oldest);
  }
  return createdAt;
}

function readWorkspaceDraftEntries(
  workspaceLayout: WorkspaceLayoutGetter,
  wsKey: string,
  wsId: string,
): { entries: DraftTabEntry[]; sig: string } {
  try {
    const state = workspaceLayout(wsId).get();
    const draftTabs = state.tabs.filter((tab) => tab.panelId === "paseo/draft");
    if (draftTabs.length === 0) return { entries: [], sig: "" };
    const baseMs = Date.now();
    const entries: DraftTabEntry[] = [];
    const sigParts: string[] = [];
    for (let i = 0; i < draftTabs.length; i += 1) {
      const tab = draftTabs[i]!;
      const title = tab.title.trim() || "New Agent";
      const createdAt = stampDraftCreatedAt(tab.id, baseMs, i);
      entries.push({
        tabId: tab.id,
        workspaceKey: wsKey,
        title,
        sortTitle: title.toLowerCase(),
        createdAt,
      });
      sigParts.push(`${tab.id}\u0001${title}`);
    }
    return { entries, sig: sigParts.join("\u0000") };
  } catch {
    return { entries: [], sig: "" };
  }
}

/**
 * Subscribes to open `paseo/draft` (New Agent) tabs across active workspaces on this plugin's host.
 * Only triggers React state updates when a workspace's draft tab list or titles actually change.
 */
export function useWorkspaceDraftTabs(
  workspaces: readonly WorkspaceRef[],
): WorkspaceDraftMap {
  const { workspaceLayout } = useSidebarlyHost();
  const [draftsByWs, setDraftsByWs] = useState<WorkspaceDraftMap>(EMPTY_DRAFTS);

  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const sigByWsRef = useRef(new Map<string, string>());
  const entriesByWsRef = useRef(new Map<string, readonly DraftTabEntry[]>());

  const targetsKey = useMemo(
    () =>
      workspaces
        .map((ws) => ws.key)
        .sort()
        .join("\u0000"),
    [workspaces],
  );

  useEffect(() => {
    if (!workspaceLayout || workspacesRef.current.length === 0) {
      sigByWsRef.current.clear();
      if (entriesByWsRef.current.size > 0) {
        entriesByWsRef.current.clear();
        setDraftsByWs(EMPTY_DRAFTS);
      }
      return;
    }

    const targets = workspacesRef.current;
    const validKeys = new Set(targets.map((ws) => ws.key));
    let changed = false;

    for (const key of [...sigByWsRef.current.keys()]) {
      if (!validKeys.has(key)) {
        sigByWsRef.current.delete(key);
        if (entriesByWsRef.current.delete(key)) changed = true;
      }
    }

    const syncOne = (wsKey: string, wsId: string, commit: boolean) => {
      const { entries, sig } = readWorkspaceDraftEntries(workspaceLayout, wsKey, wsId);
      const prevSig = sigByWsRef.current.get(wsKey) ?? "";
      if (sig === prevSig) return false;
      if (sig) {
        sigByWsRef.current.set(wsKey, sig);
        entriesByWsRef.current.set(wsKey, entries);
      } else {
        sigByWsRef.current.delete(wsKey);
        entriesByWsRef.current.delete(wsKey);
      }
      if (commit) {
        setDraftsByWs(
          entriesByWsRef.current.size === 0
            ? EMPTY_DRAFTS
            : new Map(entriesByWsRef.current),
        );
      }
      return true;
    };

    const unsubs: (() => void)[] = [];
    for (const ws of targets) {
      if (syncOne(ws.key, ws.id, false)) changed = true;
      try {
        const handle = workspaceLayout(ws.id);
        unsubs.push(
          handle.subscribe(() => {
            syncOne(ws.key, ws.id, true);
          }),
        );
      } catch {
        // Ignore workspaces unavailable on this host.
      }
    }

    if (changed) {
      setDraftsByWs(
        entriesByWsRef.current.size === 0
          ? EMPTY_DRAFTS
          : new Map(entriesByWsRef.current),
      );
    }

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [workspaceLayout, targetsKey]);

  return draftsByWs;
}

/**
 * Tracks the focused tab inside `activeWorkspace` on the plugin's host so active terminal and
 * draft agent rows highlight accurately instead of leaving a session or workspace row highlighted.
 */
export function useFocusedTab(
  activeWorkspace: WorkspaceRef | null,
  ownHostId?: string | null,
): FocusedTabInfo | null {
  const { workspaceLayout } = useSidebarlyHost();
  const isEligible = Boolean(
    activeWorkspace && (!ownHostId || activeWorkspace.hostId === ownHostId),
  );
  const workspaceId = isEligible ? activeWorkspace!.id : null;

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!workspaceLayout || !workspaceId) return NOOP_SUBSCRIBE();
      try {
        return workspaceLayout(workspaceId).subscribe(onStoreChange);
      } catch {
        return NOOP_SUBSCRIBE();
      }
    },
    [workspaceLayout, workspaceId],
  );

  const getKey = useCallback((): string | null => {
    if (!workspaceLayout || !workspaceId) return null;
    try {
      const state = workspaceLayout(workspaceId).get();
      if (!state.focusedTabId) return null;
      const tab = state.tabs.find((item) => item.id === state.focusedTabId);
      if (!tab) return null;
      const terminalId =
        tab.panelId === "paseo/terminal" && tab.params.terminalId !== undefined
          ? String(tab.params.terminalId)
          : "";
      const agentId =
        tab.panelId === "paseo/agent" && tab.params.agentId !== undefined
          ? String(tab.params.agentId)
          : "";
      const browserId =
        (tab.panelId === "paseo/browser" ||
          tab.panelId === "sidebarly/remote-browser" ||
          tab.panelId.endsWith("/remote-browser")) &&
        tab.params.browserId !== undefined
          ? String(tab.params.browserId)
          : "";
      return `${tab.id}\u0000${tab.panelId}\u0000${terminalId}\u0000${agentId}\u0000${browserId}`;
    } catch {
      return null;
    }
  }, [workspaceLayout, workspaceId]);

  const rawKey = useSyncExternalStore(subscribe, getKey, getKey);

  return useMemo(() => {
    if (!rawKey) return null;
    const [tabId, panelId, terminalId, agentId, browserId] = rawKey.split("\u0000");
    return {
      tabId,
      panelId,
      terminalId: terminalId || null,
      agentId: agentId || null,
      browserId: browserId || null,
    };
  }, [rawKey]);
}
