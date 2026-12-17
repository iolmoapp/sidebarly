import type { OwnedSubscription, PaseoAgentListResult, PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { resolveServerAgentPromptAt } from "./shared/activity";
import {
  archivedChangedSub,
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
} from "./shared/rpc";
import { createHandlers } from "./server/handlers";
import { createLocalDaemonPool } from "./server/local-daemon";

interface ArchivedChangedEvent {
  readonly rev: number;
  readonly promptUpdates?: Record<string, string>;
}

export default function contribute(server: PluginServerContext) {
  const pool = createLocalDaemonPool();
  let archivedRev = 0;
  let stopped = false;
  const listeners = new Set<(event: ArchivedChangedEvent) => void>();

  // Shared live watcher for active agents' lastUserMessageAt changes (new prompts, steers, native unarchives).
  const knownActiveAgentIds = new Set<string>();
  const livePromptByAgentId = new Map<string, string>();
  const lastPromptUpdatedAtMs = new Map<string, number>();
  let hasSeededActiveIds = false;
  let watcherStarted = false;
  let watcherReady = false;
  let activeAgentSubscription: OwnedSubscription<PaseoAgentListResult> | null = null;
  let unsubscribeAgentObserver: (() => void) | null = null;

  const broadcast = (event: ArchivedChangedEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Ignore individual subscriber delivery errors.
      }
    }
  };

  const notifyArchivedChanged = (promptUpdates?: Record<string, string>) => {
    archivedRev += 1;
    broadcast(promptUpdates ? { rev: archivedRev, promptUpdates } : { rev: archivedRev });
  };

  const broadcastPromptUpdates = (promptUpdates: Record<string, string>) => {
    if (Object.keys(promptUpdates).length === 0) return;
    broadcast({ rev: archivedRev, promptUpdates });
  };

  const applyAgentSnapshotList = (entries: PaseoAgentListResult["entries"]) => {
    const nextActiveIds = new Set<string>();
    const changed: Record<string, string> = {};
    const nowMs = Date.now();

    for (const entry of entries) {
      const ag = entry.agent;
      if (ag.background || ag.archivedAt) continue;
      nextActiveIds.add(ag.id);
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
        livePromptByAgentId.delete(prevId);
      }
    }
    for (const id of nextActiveIds) {
      knownActiveAgentIds.add(id);
    }

    hasSeededActiveIds = true;
    broadcastPromptUpdates(changed);
  };

  const stopAgentWatcher = () => {
    watcherStarted = false;
    watcherReady = false;
    hasSeededActiveIds = false;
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
        applyAgentSnapshotList(listed.entries);

        unsubscribeAgentObserver = listed.subscription.subscribe({
          snapshot: (snap) => {
            applyAgentSnapshotList(snap.entries);
          },
          update: (msg) => {
            if (msg.type !== "agent_update") return;
            const payload = msg.payload;
            if (payload.kind === "remove") {
              knownActiveAgentIds.delete(payload.agentId);
              livePromptByAgentId.delete(payload.agentId);
              return;
            }
            if (payload.kind !== "upsert") return;
            const ag = payload.agent;
            if (ag.background) return;
            if (ag.archivedAt) {
              knownActiveAgentIds.delete(ag.id);
              livePromptByAgentId.delete(ag.id);
              return;
            }

            const wasActive = knownActiveAgentIds.has(ag.id);
            knownActiveAgentIds.add(ag.id);
            const promptAt = resolveServerAgentPromptAt(ag);
            const promptChanged = Boolean(promptAt && livePromptByAgentId.get(ag.id) !== promptAt);
            if (promptAt && promptChanged) {
              livePromptByAgentId.set(ag.id, promptAt);
              lastPromptUpdatedAtMs.set(ag.id, Date.now());
            }

            if (hasSeededActiveIds && !wasActive) {
              // Newly active session (e.g. native unarchive or new chat): refresh archived list + push prompt time.
              notifyArchivedChanged(promptAt ? { [ag.id]: promptAt } : undefined);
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
  server.handle(getNewTabMenuRpc, handlers.handleGetNewTabMenu);
  server.handle(launchTerminalRpc, handlers.handleLaunchTerminal);

  server.handle(archivedChangedSub, async (_input, { push, signal, paseo }) => {
    const onChange = (event: ArchivedChangedEvent) => {
      void push(event).catch(() => {});
    };
    listeners.add(onChange);
    ensureAgentWatcher(paseo);

    if (livePromptByAgentId.size > 0) {
      void push({
        rev: archivedRev,
        promptUpdates: Object.fromEntries(livePromptByAgentId),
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

  // Automatically refresh the archived tree when any agent or workspace is archived on this host.
  server.addHook("agent.archive.after", async () => {
    notifyArchivedChanged();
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
    await pool.stop();
  };
}
