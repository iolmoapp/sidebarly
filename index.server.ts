import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OwnedSubscription, PaseoAgentListResult, PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { resolveServerAgentPromptAt } from "./shared/activity";
import {
  archivedChangedSub,
  browserHostCommandResultRpc,
  browserHostCommandSub,
  browserRemoteCommandRpc,
  deleteAgentRpc,
  deleteProjectRpc,
  deleteWorkspaceRpc,
  getNewTabMenuRpc,
  launchTerminalRpc,
  listArchivedRpc,
  pruneEmptyWorkspaceRpc,
  renameAgentRpc,
  renameBrowserRpc,
  renameTerminalRpc,
  renameWorkspaceRpc,
  restoreWorkspaceRpc,
  searchAgentMatchesRpc,
  searchContentRpc,
  syncBrowserTabsRpc,
  syncDraftTabRpc,
  unarchiveAgentRpc,
  unarchiveWorkspaceSessionsRpc,
  type AgentSyncEvent,
  type BrowserCommandInput,
  type BrowserCommandResult,
  type BrowserTabSnapshot,
  type ClosedDraftSnapshot,
  type DraftSyncEvent,
  type OpenDraftSnapshot,
} from "./shared/rpc";
import { createHandlers } from "./server/handlers";
import { createLocalDaemonPool, resolvePaseoHome } from "./server/local-daemon";

interface ArchivedChangedEvent {
  readonly rev: number;
  readonly promptUpdates?: Record<string, string>;
  readonly draftEvent?: DraftSyncEvent;
  readonly agentEvent?: AgentSyncEvent;
  readonly activeAgentIdsSnapshot?: string[];
  readonly openDraftsSnapshot?: OpenDraftSnapshot[];
  readonly closedDraftsSnapshot?: ClosedDraftSnapshot[];
  readonly browserTabsSnapshot?: BrowserTabSnapshot[];
  readonly browserHostOnline?: boolean;
}

const MAX_RECENTLY_CLOSED_DRAFTS = 200;
const MAX_OPEN_DRAFTS = 100;
const MAX_BROWSER_CUSTOM_TITLES = 500;
const BROWSER_COMMAND_TIMEOUT_MS = 18_000;

function browserTitlesFilePath(): string {
  return path.join(resolvePaseoHome(), "plugin-data", "sidebarly", "browser-titles.json");
}

export default function contribute(server: PluginServerContext) {
  const pool = createLocalDaemonPool();
  let archivedRev = 0;
  let stopped = false;
  const listeners = new Set<(event: ArchivedChangedEvent) => void>();

  // Shared live watcher for active agents' lastUserMessageAt changes (new prompts, steers, native unarchives).
  const knownActiveAgentIds = new Set<string>();
  const knownWorkspaceByAgentId = new Map<string, string>();
  const livePromptByAgentId = new Map<string, string>();
  const lastPromptUpdatedAtMs = new Map<string, number>();
  const openDraftsByKey = new Map<string, { workspaceId: string; draftId: string; title?: string }>();
  const recentlyClosedDraftsByKey = new Map<string, ClosedDraftSnapshot>();
  // Connected Paseo Desktop browser host bridges (for syncing Mac browser tabs & relaying mobile control).
  const desktopBrowserHosts = new Map<
    string,
    {
      push: (event: { requestId: string; payload: BrowserCommandInput }) => Promise<void>;
    }
  >();
  const browserTabsByHostClientId = new Map<string, BrowserTabSnapshot[]>();
  const browserCustomTitles = new Map<string, string>();
  let browserTitlesSaveQueue: Promise<void> = Promise.resolve();
  const pendingBrowserCommands = new Map<
    string,
    {
      hostClientId: string;
      resolve: (result: BrowserCommandResult) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let browserReqSeq = 0;
  let hasSeededActiveIds = false;
  let activeAgentsSnapshotComplete = false;
  let watcherStarted = false;
  let watcherReady = false;
  let activeAgentSubscription: OwnedSubscription<PaseoAgentListResult> | null = null;
  let unsubscribeAgentObserver: (() => void) | null = null;

  const draftMapKey = (workspaceId: string, draftId: string) => `${workspaceId}\u0000${draftId}`;

  const setBoundedMap = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };

  const broadcast = (event: ArchivedChangedEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Ignore individual subscriber delivery errors.
      }
    }
  };

  const notifyArchivedChanged = (
    promptUpdates?: Record<string, string>,
    agentEvent?: AgentSyncEvent,
  ) => {
    archivedRev += 1;
    broadcast({
      rev: archivedRev,
      ...(promptUpdates && Object.keys(promptUpdates).length > 0 ? { promptUpdates } : {}),
      ...(agentEvent ? { agentEvent } : {}),
    });
  };

  const broadcastPromptUpdates = (promptUpdates: Record<string, string>) => {
    if (Object.keys(promptUpdates).length === 0) return;
    broadcast({ rev: archivedRev, promptUpdates });
  };

  const persistBrowserCustomTitles = (): Promise<void> => {
    const serialized = JSON.stringify(Object.fromEntries(browserCustomTitles), null, 2);
    const filePath = browserTitlesFilePath();
    browserTitlesSaveQueue = browserTitlesSaveQueue
      .catch(() => {})
      .then(async () => {
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, serialized, "utf8");
      })
      .catch(() => {});
    return browserTitlesSaveQueue;
  };

  void readFile(browserTitlesFilePath(), "utf8")
    .then((raw) => {
      if (stopped) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      let loaded = 0;
      for (const [id, title] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof id === "string" && id && typeof title === "string" && title.trim()) {
          if (!browserCustomTitles.has(id)) {
            setBoundedMap(browserCustomTitles, id, title.trim(), MAX_BROWSER_CUSTOM_TITLES);
            loaded += 1;
          }
        }
      }
      if (loaded > 0 && listeners.size > 0) {
        broadcastBrowserState();
      }
    })
    .catch(() => {});

  const aggregateBrowserTabs = (): BrowserTabSnapshot[] => {
    const byId = new Map<string, BrowserTabSnapshot>();
    for (const [hostClientId, tabs] of browserTabsByHostClientId) {
      if (!desktopBrowserHosts.has(hostClientId)) continue;
      for (const tab of tabs) {
        if (!byId.has(tab.browserId)) {
          const customTitle = browserCustomTitles.get(tab.browserId);
          byId.set(tab.browserId, customTitle ? { ...tab, customTitle } : { ...tab, customTitle: undefined });
        }
      }
    }
    return [...byId.values()];
  };

  const broadcastBrowserState = () => {
    broadcast({
      rev: archivedRev,
      browserTabsSnapshot: aggregateBrowserTabs(),
      browserHostOnline: desktopBrowserHosts.size > 0,
    });
  };

  const pickBrowserHostClientId = (browserId?: string): string | null => {
    if (browserId) {
      for (const [hostClientId, tabs] of browserTabsByHostClientId) {
        if (!desktopBrowserHosts.has(hostClientId)) continue;
        if (tabs.some((t) => t.browserId === browserId)) return hostClientId;
      }
    }
    const first = desktopBrowserHosts.keys().next().value;
    return typeof first === "string" ? first : null;
  };

  const applyAgentSnapshotList = (
    entries: PaseoAgentListResult["entries"],
    hasMore?: boolean,
  ) => {
    const nextActiveIds = new Set<string>();
    const changed: Record<string, string> = {};
    const nowMs = Date.now();

    for (const entry of entries) {
      const ag = entry.agent;
      if (ag.background || ag.archivedAt) continue;
      nextActiveIds.add(ag.id);
      if (ag.workspaceId) knownWorkspaceByAgentId.set(ag.id, ag.workspaceId);
      const promptAt = resolveServerAgentPromptAt(ag);
      if (promptAt && livePromptByAgentId.get(ag.id) !== promptAt) {
        livePromptByAgentId.set(ag.id, promptAt);
        lastPromptUpdatedAtMs.set(ag.id, nowMs);
        changed[ag.id] = promptAt;
      }
    }

    for (const prevId of [...knownActiveAgentIds]) {
      if (!nextActiveIds.has(prevId)) {
        knownActiveAgentIds.delete(prevId);
        knownWorkspaceByAgentId.delete(prevId);
        livePromptByAgentId.delete(prevId);
      }
    }
    for (const id of nextActiveIds) {
      knownActiveAgentIds.add(id);
    }

    hasSeededActiveIds = true;
    activeAgentsSnapshotComplete = !hasMore;

    if (activeAgentsSnapshotComplete || Object.keys(changed).length > 0) {
      broadcast({
        rev: archivedRev,
        ...(Object.keys(changed).length > 0 ? { promptUpdates: changed } : {}),
        ...(activeAgentsSnapshotComplete
          ? { activeAgentIdsSnapshot: [...knownActiveAgentIds] }
          : {}),
      });
    }
  };

  const stopAgentWatcher = () => {
    watcherStarted = false;
    watcherReady = false;
    hasSeededActiveIds = false;
    activeAgentsSnapshotComplete = false;
    const unsub = unsubscribeAgentObserver;
    unsubscribeAgentObserver = null;
    if (unsub) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    const sub = activeAgentSubscription;
    activeAgentSubscription = null;
    if (sub) {
      void sub.release().catch(() => {});
    }
  };

  const ensureAgentWatcher = (paseo: PaseoApi) => {
    if (stopped || watcherStarted || listeners.size === 0) return;
    watcherStarted = true;

    void paseo.agents
      .list({
        filter: { includeBackground: false },
        page: { limit: 200 },
        subscribe: {},
      })
      .then((listed) => {
        if (stopped || listeners.size === 0) {
          void listed.subscription.release().catch(() => {});
          watcherStarted = false;
          return;
        }
        activeAgentSubscription = listed.subscription;
        watcherReady = true;
        applyAgentSnapshotList(listed.entries, listed.pageInfo?.hasMore);

        unsubscribeAgentObserver = listed.subscription.subscribe({
          snapshot: (snap) => {
            applyAgentSnapshotList(snap.entries, snap.pageInfo?.hasMore);
          },
          update: (msg) => {
            if (msg.type !== "agent_update") return;
            const payload = msg.payload;
            if (payload.kind === "remove") {
              const wasActive = knownActiveAgentIds.delete(payload.agentId);
              const prevWsId = knownWorkspaceByAgentId.get(payload.agentId) ?? "";
              knownWorkspaceByAgentId.delete(payload.agentId);
              livePromptByAgentId.delete(payload.agentId);
              if (hasSeededActiveIds) {
                notifyArchivedChanged(
                  undefined,
                  wasActive
                    ? { action: "removed", workspaceId: prevWsId, agentId: payload.agentId }
                    : undefined,
                );
              }
              return;
            }
            if (payload.kind !== "upsert") return;
            const ag = payload.agent;
            if (ag.background) return;
            if (ag.archivedAt) {
              const wasActive = knownActiveAgentIds.delete(ag.id);
              const prevWsId = ag.workspaceId || knownWorkspaceByAgentId.get(ag.id) || "";
              knownWorkspaceByAgentId.delete(ag.id);
              livePromptByAgentId.delete(ag.id);
              if (hasSeededActiveIds && wasActive) {
                notifyArchivedChanged(undefined, {
                  action: "removed",
                  workspaceId: prevWsId,
                  agentId: ag.id,
                });
              }
              return;
            }

            const wasActive = knownActiveAgentIds.has(ag.id);
            knownActiveAgentIds.add(ag.id);
            if (ag.workspaceId) knownWorkspaceByAgentId.set(ag.id, ag.workspaceId);
            const promptAt = resolveServerAgentPromptAt(ag);
            const promptChanged = Boolean(promptAt && livePromptByAgentId.get(ag.id) !== promptAt);
            if (promptAt && promptChanged) {
              livePromptByAgentId.set(ag.id, promptAt);
              lastPromptUpdatedAtMs.set(ag.id, Date.now());
            }

            if (hasSeededActiveIds && !wasActive) {
              // Newly active session (e.g. native unarchive or new chat): refresh archived list + sync open tab.
              notifyArchivedChanged(
                promptAt ? { [ag.id]: promptAt } : undefined,
                ag.workspaceId
                  ? {
                      action: "added",
                      workspaceId: ag.workspaceId,
                      agentId: ag.id,
                      isSubagent: Boolean(ag.labels?.["paseo.parent-agent-id"]),
                      wasUnarchived: true,
                    }
                  : undefined,
              );
            } else if (promptChanged && promptAt) {
              // Real user input (new prompt or mid-turn steer): push prompt timestamp without refetching archive tree.
              broadcastPromptUpdates({ [ag.id]: promptAt });
            }
          },
        });
      })
      .catch(() => {
        watcherStarted = false;
        watcherReady = false;
      });
  };

  const handlers = createHandlers(pool, () => notifyArchivedChanged());

  server.handle(listArchivedRpc, handlers.handleListArchived);
  server.handle(renameAgentRpc, handlers.handleRenameAgent);
  server.handle(renameTerminalRpc, handlers.handleRenameTerminal);
  server.handle(renameWorkspaceRpc, handlers.handleRenameWorkspace);
  server.handle(restoreWorkspaceRpc, handlers.handleRestoreWorkspace);
  server.handle(unarchiveAgentRpc, handlers.handleUnarchiveAgent);
  server.handle(unarchiveWorkspaceSessionsRpc, handlers.handleUnarchiveWorkspaceSessions);
  server.handle(deleteAgentRpc, handlers.handleDeleteAgent);
  server.handle(pruneEmptyWorkspaceRpc, handlers.handlePruneEmptyWorkspace);
  server.handle(deleteWorkspaceRpc, handlers.handleDeleteWorkspace);
  server.handle(deleteProjectRpc, handlers.handleDeleteProject);
  server.handle(searchContentRpc, handlers.handleSearchContent);
  server.handle(searchAgentMatchesRpc, handlers.handleSearchAgentMatches);
  server.handle(getNewTabMenuRpc, handlers.handleGetNewTabMenu);
  server.handle(launchTerminalRpc, handlers.handleLaunchTerminal);
  server.handle(syncBrowserTabsRpc, async (input) => {
    if (desktopBrowserHosts.has(input.clientId)) {
      browserTabsByHostClientId.set(input.clientId, input.tabs);
      broadcastBrowserState();
    } else {
      // Cache briefly in case initial sync arrives slightly before host_commands subscription attaches.
      browserTabsByHostClientId.set(input.clientId, input.tabs);
    }
    return { ok: true as const };
  });
  server.handle(renameBrowserRpc, async (input) => {
    const trimmed = input.title?.trim() ?? "";
    if (trimmed) {
      setBoundedMap(browserCustomTitles, input.browserId, trimmed, MAX_BROWSER_CUSTOM_TITLES);
    } else {
      browserCustomTitles.delete(input.browserId);
    }
    await persistBrowserCustomTitles();
    broadcastBrowserState();
    return { ok: true as const };
  });
  server.handle(browserHostCommandResultRpc, async (input) => {
    const pending = pendingBrowserCommands.get(input.requestId);
    if (pending) {
      pendingBrowserCommands.delete(input.requestId);
      clearTimeout(pending.timer);
      const res = input.result;
      if (res.ok && res.tabs) {
        const enrichedTabs = res.tabs.map((tab) => {
          const customTitle = browserCustomTitles.get(tab.browserId);
          return customTitle ? { ...tab, customTitle } : { ...tab, customTitle: undefined };
        });
        pending.resolve({ ...res, tabs: enrichedTabs });
      } else if (res.ok && res.browserId) {
        const customTitle = browserCustomTitles.get(res.browserId) ?? null;
        pending.resolve({ ...res, customTitle });
      } else {
        pending.resolve(res);
      }
    }
    return { ok: true as const };
  });
  server.handle(browserRemoteCommandRpc, async (input) => {
    const targetBrowserId = "browserId" in input ? input.browserId : undefined;
    const hostClientId = pickBrowserHostClientId(targetBrowserId);
    const host = hostClientId ? desktopBrowserHosts.get(hostClientId) : undefined;
    if (!hostClientId || !host) {
      return {
        ok: false,
        error: "Desktop browser host is offline. Open Paseo Desktop on your Mac.",
      };
    }

    browserReqSeq += 1;
    const requestId = `sbb_${Date.now().toString(36)}_${browserReqSeq}`;
    const result = await new Promise<BrowserCommandResult>((resolve) => {
      const timer = setTimeout(() => {
        pendingBrowserCommands.delete(requestId);
        resolve({ ok: false, error: "Browser host timed out responding." });
      }, BROWSER_COMMAND_TIMEOUT_MS);

      pendingBrowserCommands.set(requestId, { hostClientId, resolve, timer });
      void host.push({ requestId, payload: input }).catch(() => {
        const current = pendingBrowserCommands.get(requestId);
        if (current) {
          pendingBrowserCommands.delete(requestId);
          clearTimeout(current.timer);
          resolve({ ok: false, error: "Could not reach Desktop browser host." });
        }
      });
    });
    if (input.command === "close_tab" && result.ok && browserCustomTitles.delete(input.browserId)) {
      void persistBrowserCustomTitles();
    }
    return result;
  });
  server.handle(browserHostCommandSub, async (input, { push, signal }) => {
    const { clientId } = input;
    desktopBrowserHosts.set(clientId, {
      push: (event) => push(event),
    });
    if (!browserTabsByHostClientId.has(clientId)) {
      browserTabsByHostClientId.set(clientId, []);
    }
    broadcastBrowserState();

    const cleanup = () => {
      const current = desktopBrowserHosts.get(clientId);
      if (current) {
        desktopBrowserHosts.delete(clientId);
      }
      browserTabsByHostClientId.delete(clientId);
      for (const [reqId, pending] of [...pendingBrowserCommands.entries()]) {
        if (pending.hostClientId !== clientId) continue;
        pendingBrowserCommands.delete(reqId);
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, error: "Desktop browser host disconnected." });
      }
      broadcastBrowserState();
    };
    signal.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  });
  server.handle(syncDraftTabRpc, async (input) => {
    const key = draftMapKey(input.workspaceId, input.draftId);
    if (input.action === "open") {
      recentlyClosedDraftsByKey.delete(key);
      setBoundedMap(
        openDraftsByKey,
        key,
        {
          workspaceId: input.workspaceId,
          draftId: input.draftId,
          ...(input.title ? { title: input.title } : {}),
        },
        MAX_OPEN_DRAFTS,
      );
    } else {
      openDraftsByKey.delete(key);
      setBoundedMap(
        recentlyClosedDraftsByKey,
        key,
        { workspaceId: input.workspaceId, draftId: input.draftId },
        MAX_RECENTLY_CLOSED_DRAFTS,
      );
    }
    broadcast({
      rev: archivedRev,
      draftEvent: {
        originClientId: input.clientId,
        workspaceId: input.workspaceId,
        action: input.action,
        draftId: input.draftId,
        ...(input.title ? { title: input.title } : {}),
      },
    });
    return { ok: true as const };
  });

  server.handle(archivedChangedSub, async (_input, { push, signal, paseo }) => {
    const onChange = (event: ArchivedChangedEvent) => {
      void push(event).catch(() => {});
    };
    listeners.add(onChange);
    ensureAgentWatcher(paseo);

    const hasPrompts = livePromptByAgentId.size > 0;
    const hasOpenDrafts = openDraftsByKey.size > 0;
    const hasClosedDrafts = recentlyClosedDraftsByKey.size > 0;
    const hasActiveSnapshot = hasSeededActiveIds && activeAgentsSnapshotComplete;
    const browserTabsSnapshot = aggregateBrowserTabs();
    const browserHostOnline = desktopBrowserHosts.size > 0;
    if (
      hasPrompts ||
      hasOpenDrafts ||
      hasClosedDrafts ||
      hasActiveSnapshot ||
      browserHostOnline ||
      browserTabsSnapshot.length > 0
    ) {
      void push({
        rev: archivedRev,
        ...(hasPrompts ? { promptUpdates: Object.fromEntries(livePromptByAgentId) } : {}),
        ...(hasActiveSnapshot ? { activeAgentIdsSnapshot: [...knownActiveAgentIds] } : {}),
        ...(hasOpenDrafts ? { openDraftsSnapshot: [...openDraftsByKey.values()] } : {}),
        ...(hasClosedDrafts ? { closedDraftsSnapshot: [...recentlyClosedDraftsByKey.values()] } : {}),
        browserTabsSnapshot,
        browserHostOnline,
      }).catch(() => {});
    }

    const cleanup = () => {
      listeners.delete(onChange);
      if (listeners.size === 0) {
        stopAgentWatcher();
      }
    };
    signal.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  });

  // Automatically refresh clients when any agent is created or archived on this host (e.g. from mobile).
  server.addHook("agent.create.after", async ({ agent }) => {
    if (listeners.size === 0 || agent.background) return;
    const nowIso = new Date().toISOString();
    knownActiveAgentIds.add(agent.id);
    if (agent.workspaceId) knownWorkspaceByAgentId.set(agent.id, agent.workspaceId);
    if (!livePromptByAgentId.has(agent.id)) {
      livePromptByAgentId.set(agent.id, nowIso);
    }
    lastPromptUpdatedAtMs.set(agent.id, Date.now());
    notifyArchivedChanged(
      { [agent.id]: livePromptByAgentId.get(agent.id) ?? nowIso },
      agent.workspaceId
        ? {
            action: "added",
            workspaceId: agent.workspaceId,
            agentId: agent.id,
            isSubagent: Boolean(agent.parentAgentId),
            wasUnarchived: false,
          }
        : undefined,
    );
  });
  server.addHook("agent.archive.after", async ({ agent }) => {
    if (agent.background) {
      notifyArchivedChanged();
      return;
    }
    knownActiveAgentIds.delete(agent.id);
    const prevWsId = agent.workspaceId || knownWorkspaceByAgentId.get(agent.id) || "";
    knownWorkspaceByAgentId.delete(agent.id);
    livePromptByAgentId.delete(agent.id);
    notifyArchivedChanged(undefined, {
      action: "removed",
      workspaceId: prevWsId,
      agentId: agent.id,
    });
  });
  server.addHook("workspace.archive.after", async () => {
    notifyArchivedChanged();
  });

  // Belt-and-suspenders: if the live agent watcher hasn't already observed a turn's prompt timestamp,
  // fetch just that agent so last-user-input ordering always updates promptly.
  server.addHook("agent.turn.before", async ({ agent }) => {
    if (listeners.size === 0) return;
    const recentMs = lastPromptUpdatedAtMs.get(agent.id) ?? 0;
    if (watcherReady && Date.now() - recentMs < 1_000) return;
    const fetched = await pool.call((daemon) => daemon.fetchAgent(agent.id)).catch(() => null);
    if (!fetched || fetched.agent.background || fetched.agent.archivedAt) return;
    const promptAt = resolveServerAgentPromptAt(fetched.agent);
    if (!promptAt) return;
    if (livePromptByAgentId.get(agent.id) !== promptAt) {
      livePromptByAgentId.set(agent.id, promptAt);
      lastPromptUpdatedAtMs.set(agent.id, Date.now());
      broadcastPromptUpdates({ [agent.id]: promptAt });
    }
  });

  return async () => {
    stopped = true;
    stopAgentWatcher();
    listeners.clear();
    for (const [reqId, pending] of [...pendingBrowserCommands.entries()]) {
      pendingBrowserCommands.delete(reqId);
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "Sidebarly plugin stopped." });
    }
    desktopBrowserHosts.clear();
    browserTabsByHostClientId.clear();
    await pool.stop();
  };
}
