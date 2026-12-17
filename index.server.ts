import type { PluginServerContext } from "@getpaseo/plugin/server";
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

export default function contribute(server: PluginServerContext) {
  const pool = createLocalDaemonPool();
  let archivedRev = 0;
  const listeners = new Set<(rev: number) => void>();

  const notifyArchivedChanged = () => {
    archivedRev += 1;
    for (const listener of listeners) {
      try {
        listener(archivedRev);
      } catch {
        // Ignore individual subscriber delivery errors.
      }
    }
  };

  const handlers = createHandlers(pool, notifyArchivedChanged);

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

  server.handle(archivedChangedSub, async (_input, { push, signal }) => {
    const onChange = (rev: number) => {
      void push({ rev }).catch(() => {});
    };
    listeners.add(onChange);
    const cleanup = () => {
      listeners.delete(onChange);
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

  return async () => {
    listeners.clear();
    await pool.stop();
  };
}
