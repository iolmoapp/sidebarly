import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";

type AnySidebarlyRpc = Parameters<PluginClientContext["rpc"]>[0];
import { useSyncExternalStore } from "react";
import {
  archivedChangedSub,
  listArchivedRpc,
  searchAgentMatchesRpc,
  searchContentRpc,
  type ArchivedWorkspaceItem,
} from "../shared/rpc";

export type HostArchivedWorkspaceItem = ArchivedWorkspaceItem & {
  readonly hostId: string;
};

interface RegisteredSidebarlyHost {
  readonly instanceId: string;
  readonly client: PluginClientContext;
  readonly registeredAt: number;
  hostId: string;
  resolving: Promise<string | null> | null;
}

interface SidebarlyHostRegistryState {
  readonly entries: Map<string, RegisteredSidebarlyHost>;
  readonly listeners: Set<() => void>;
  version: number;
  remoteArchivedRev: number;
}

const REGISTRY_KEY = Symbol.for("sidebarly.hostRegistry.v1");

function getRegistry(): SidebarlyHostRegistryState {
  const g = globalThis as Record<symbol, unknown>;
  let state = g[REGISTRY_KEY] as SidebarlyHostRegistryState | undefined;
  if (!state) {
    state = {
      entries: new Map(),
      listeners: new Set(),
      version: 0,
      remoteArchivedRev: 0,
    };
    g[REGISTRY_KEY] = state;
  }
  return state;
}

function notifyRegistry(state: SidebarlyHostRegistryState): void {
  state.version += 1;
  for (const listener of state.listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

async function resolveEntryHostId(
  state: SidebarlyHostRegistryState,
  entry: RegisteredSidebarlyHost,
): Promise<string | null> {
  if (entry.hostId) return entry.hostId;
  if (entry.resolving) return entry.resolving;
  const p = entry.client
    .rpc(listArchivedRpc, { pruneEmptyActive: false })
    .then((res) => {
      const id = res.hostId?.trim() ?? "";
      if (id && state.entries.has(entry.instanceId)) {
        const changed = entry.hostId !== id;
        entry.hostId = id;
        if (changed) notifyRegistry(state);
      }
      return id || null;
    })
    .catch(() => null)
    .finally(() => {
      entry.resolving = null;
    });
  entry.resolving = p;
  return p;
}

/**
 * Registers one host's Sidebarly plugin client in the shared cross-host registry so
 * the single active Sidebarly view can dispatch delete/rename/archive/search RPCs
 * directly to whichever connected host owns the target session, workspace, or project.
 */
export function registerSidebarlyHostClient(client: PluginClientContext): () => void {
  const state = getRegistry();
  const instanceId = `sb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const entry: RegisteredSidebarlyHost = {
    instanceId,
    client,
    registeredAt: Date.now(),
    hostId: "",
    resolving: null,
  };
  state.entries.set(instanceId, entry);
  notifyRegistry(state);

  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubArchived: (() => void) | null = null;

  const probe = () => {
    if (disposed) return;
    void resolveEntryHostId(state, entry).then((id) => {
      if (disposed) return;
      if (!id) {
        retryTimer = setTimeout(probe, 3_000);
      }
    });
  };
  probe();

  // Mirror remote hosts' archived/deleted updates into the active sidebar view.
  try {
    unsubArchived = client.subscribe(archivedChangedSub, {}, () => {
      if (disposed) return;
      state.remoteArchivedRev += 1;
      notifyRegistry(state);
    });
  } catch {
    // Ignore if subscription is unavailable.
  }

  return () => {
    disposed = true;
    if (retryTimer !== null) clearTimeout(retryTimer);
    try {
      unsubArchived?.();
    } catch {
      // Ignore cleanup errors.
    }
    if (state.entries.delete(instanceId)) {
      notifyRegistry(state);
    }
  };
}

export function subscribeSidebarlyHostRegistry(listener: () => void): () => void {
  const state = getRegistry();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function useSidebarlyHostRegistryVersion(): number {
  return useSyncExternalStore(
    subscribeSidebarlyHostRegistry,
    () => getRegistry().version,
    () => 0,
  );
}

export function getSidebarlyHostClient(hostId: string): PluginClientContext | null {
  if (!hostId) return null;
  const state = getRegistry();
  let best: RegisteredSidebarlyHost | null = null;
  for (const entry of state.entries.values()) {
    if (entry.hostId !== hostId) continue;
    if (!best || entry.registeredAt >= best.registeredAt) {
      best = entry;
    }
  }
  return best?.client ?? null;
}

export function listSidebarlyHostEntries(): readonly {
  readonly hostId: string;
  readonly client: PluginClientContext;
}[] {
  const state = getRegistry();
  const byHost = new Map<string, RegisteredSidebarlyHost>();
  for (const entry of state.entries.values()) {
    if (!entry.hostId) continue;
    const prev = byHost.get(entry.hostId);
    if (!prev || entry.registeredAt >= prev.registeredAt) {
      byHost.set(entry.hostId, entry);
    }
  }
  return [...byHost.values()].map((e) => ({ hostId: e.hostId, client: e.client }));
}

export async function refreshUnresolvedSidebarlyHosts(): Promise<void> {
  const state = getRegistry();
  const unresolved = [...state.entries.values()].filter((e) => !e.hostId);
  if (unresolved.length === 0) return;
  await Promise.allSettled(unresolved.map((e) => resolveEntryHostId(state, e)));
}

/**
 * Routes a host-scoped Sidebarly RPC to the connected host that owns `hostId`.
 * Falls back to `fallbackRpc` when targeting the current sidebar view's own host.
 */
export async function invokeSidebarlyRpcForHost<C extends AnySidebarlyRpc>(
  hostId: string,
  contract: C,
  input: RpcInput<C>,
  fallbackRpc: (args: RpcInput<C>) => Promise<RpcOutput<C>>,
  ownHostId: string | null,
  hostLabel?: string | null,
): Promise<RpcOutput<C>> {
  let targetClient = getSidebarlyHostClient(hostId);
  if (!targetClient && hostId && (!ownHostId || hostId !== ownHostId)) {
    await refreshUnresolvedSidebarlyHosts();
    targetClient = getSidebarlyHostClient(hostId);
  }
  if (targetClient) {
    return (await targetClient.rpc(contract, input)) as RpcOutput<C>;
  }
  if (!hostId || !ownHostId || hostId === ownHostId) {
    return fallbackRpc(input);
  }
  throw new Error(
    `Install and enable Sidebarly on ${hostLabel?.trim() || "this host"} to perform this action there.`,
  );
}

export async function fetchArchivedAcrossHosts(params: {
  ownListArchived: (
    input: RpcInput<typeof listArchivedRpc>,
  ) => Promise<RpcOutput<typeof listArchivedRpc>>;
  protectedWorkspaceIds: string[];
  pruneEmptyActive: boolean;
}): Promise<{
  hostId: string | null;
  workspaces: HostArchivedWorkspaceItem[];
  activeAgentLastPromptAt: Record<string, string>;
}> {
  await refreshUnresolvedSidebarlyHosts();
  const ownRes = await params.ownListArchived({
    protectedWorkspaceIds: params.protectedWorkspaceIds,
    pruneEmptyActive: params.pruneEmptyActive,
  });
  const ownHostId = ownRes.hostId ?? null;
  const workspaces: HostArchivedWorkspaceItem[] = ownRes.workspaces.map((ws) => ({
    ...ws,
    hostId: ownHostId ?? "",
  }));
  const activeAgentLastPromptAt: Record<string, string> = {
    ...ownRes.activeAgentLastPromptAt,
  };

  const remoteHosts = listSidebarlyHostEntries().filter(
    (entry) => entry.hostId && entry.hostId !== ownHostId,
  );
  if (remoteHosts.length > 0) {
    const remoteResults = await Promise.allSettled(
      remoteHosts.map(async (entry) => ({
        hostId: entry.hostId,
        res: await entry.client.rpc(listArchivedRpc, { pruneEmptyActive: false }),
      })),
    );
    for (const outcome of remoteResults) {
      if (outcome.status !== "fulfilled") continue;
      const { hostId, res } = outcome.value;
      const effectiveHostId = res.hostId ?? hostId;
      for (const ws of res.workspaces) {
        workspaces.push({ ...ws, hostId: effectiveHostId });
      }
      for (const [agentId, ts] of Object.entries(res.activeAgentLastPromptAt)) {
        if (!ts) continue;
        const prev = activeAgentLastPromptAt[agentId];
        if (!prev || ts > prev) {
          activeAgentLastPromptAt[agentId] = ts;
        }
      }
    }
  }

  return { hostId: ownHostId, workspaces, activeAgentLastPromptAt };
}

export async function searchContentAcrossHosts(params: {
  ownSearchContent: (
    input: RpcInput<typeof searchContentRpc>,
  ) => Promise<RpcOutput<typeof searchContentRpc>>;
  ownHostId: string | null;
  input: RpcInput<typeof searchContentRpc>;
}): Promise<RpcOutput<typeof searchContentRpc>> {
  const agentIds = new Set<string>();
  const terminalIds = new Set<string>();

  const remoteHosts = listSidebarlyHostEntries().filter(
    (entry) => entry.hostId && entry.hostId !== params.ownHostId,
  );

  const calls: Promise<RpcOutput<typeof searchContentRpc>>[] = [
    params.ownSearchContent(params.input),
    ...remoteHosts.map((entry) => entry.client.rpc(searchContentRpc, params.input)),
  ];

  const settled = await Promise.allSettled(calls);
  for (const outcome of settled) {
    if (outcome.status !== "fulfilled") continue;
    for (const id of outcome.value.agentIds) agentIds.add(id);
    for (const id of outcome.value.terminalIds) terminalIds.add(id);
  }
  return {
    agentIds: [...agentIds],
    terminalIds: [...terminalIds],
  };
}

export async function searchAgentMatchesForHost(params: {
  hostId: string;
  agentId: string;
  query: string;
  ownSearchAgentMatches: (
    input: RpcInput<typeof searchAgentMatchesRpc>,
  ) => Promise<RpcOutput<typeof searchAgentMatchesRpc>>;
  ownHostId: string | null;
}): Promise<RpcOutput<typeof searchAgentMatchesRpc>> {
  return invokeSidebarlyRpcForHost(
    params.hostId,
    searchAgentMatchesRpc,
    { hostId: params.hostId, agentId: params.agentId, query: params.query },
    params.ownSearchAgentMatches,
    params.ownHostId,
  );
}
