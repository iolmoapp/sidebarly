import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from "react";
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
  readonly panelId: string;
  readonly terminalId: string | null;
  readonly agentId: string | null;
}

const NOOP_SUBSCRIBE = () => () => {};

/**
 * Tracks the focused tab inside `activeWorkspace` on the plugin's host so active terminal rows
 * highlight accurately instead of leaving a session row highlighted while viewing a terminal.
 */
export function useFocusedTab(activeWorkspace: WorkspaceRef | null): FocusedTabInfo | null {
  const { workspaceLayout } = useSidebarlyHost();
  const workspaceId = activeWorkspace?.id ?? null;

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
      return `${tab.panelId}\u0000${terminalId}\u0000${agentId}`;
    } catch {
      return null;
    }
  }, [workspaceLayout, workspaceId]);

  const rawKey = useSyncExternalStore(subscribe, getKey, getKey);

  return useMemo(() => {
    if (!rawKey) return null;
    const [panelId, terminalId, agentId] = rawKey.split("\u0000");
    return {
      panelId,
      terminalId: terminalId || null,
      agentId: agentId || null,
    };
  }, [rawKey]);
}
