import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  ArchivedSessionItem,
  ArchivedWorkspaceItem,
  NewTabMenuItem,
  TerminalProfileItem,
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
  searchAgentMatchesRpc,
  searchContentRpc,
  ChatSearchMatch,
  unarchiveAgentRpc,
  unarchiveWorkspaceSessionsRpc,
} from "../shared/rpc";
import { maxIso, resolveServerAgentPromptAt, toIsoString } from "../shared/activity";
import { extractVisibleSearchText } from "../shared/search-text";
import { resolvePaseoHome, type LocalDaemonClient, type LocalDaemonPool } from "./local-daemon";

const MAX_ACTIVE_WORKSPACE_PAGES = 5;
const MAX_ARCHIVED_WORKSPACE_PAGES = 3;
const MAX_ARCHIVED_AGENT_PAGES = 5;
const PAGE_SIZE = 200;
const MAX_SEARCH_TERMS = 6;
const MAX_TERMINALS_TO_SCAN = 40;
const TERMINAL_CAPTURE_TIMEOUT_MS = 1500;
const BATCH_CONCURRENCY = 4;
const ACTIVE_WORKSPACE_PRUNE_GRACE_MS = 30_000;
const NEW_PROJECT_PRUNE_GRACE_MS = 60_000;

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (filename: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function splitSearchTerms(rawQuery: string): string[] {
  const parts = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return [...new Set(parts)].slice(0, MAX_SEARCH_TERMS);
}

function fallbackProjectName(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed || trimmed === "/") return "/";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function deletedWorkspacesFilePath(): string {
  return path.join(resolvePaseoHome(), "plugin-data", "sidebarly", "deleted-workspaces.json");
}

async function readDeletedWorkspaceIds(): Promise<Set<string>> {
  try {
    const raw = await readFile(deletedWorkspacesFilePath(), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0));
  } catch {
    return new Set();
  }
}

async function recordDeletedWorkspaceIds(ids: Iterable<string>): Promise<void> {
  const existing = await readDeletedWorkspaceIds();
  let changed = false;
  for (const id of ids) {
    if (id && !existing.has(id)) {
      existing.add(id);
      changed = true;
    }
  }
  if (!changed) return;
  const filePath = deletedWorkspacesFilePath();
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify([...existing], null, 2), "utf8");
}

/**
 * Conservatively checks if a local/installed plugin directory still declares any `addWorkspacePanel`.
 * Fails open (`true`) if unreadable so valid panels are never mistakenly hidden.
 */
async function pluginDeclaresWorkspacePanel(pluginDir: string | undefined): Promise<boolean> {
  if (!pluginDir) return true;
  const candidateFiles: string[] = [];

  for (const entry of ["index.client.tsx", "index.client.ts", "index.client.js", "index.client.mjs"]) {
    candidateFiles.push(path.join(pluginDir, entry));
  }

  const collectClientFiles = async (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await collectClientFiles(full, depth + 1);
      } else if (/\.(?:tsx?|mjs|cjs|js)$/.test(ent.name)) {
        candidateFiles.push(full);
      }
    }
  };
  await collectClientFiles(path.join(pluginDir, "client"), 0);

  let readAny = false;
  for (const filePath of candidateFiles) {
    try {
      const content = await readFile(filePath, "utf8");
      readAny = true;
      if (content.includes("addWorkspacePanel")) return true;
    } catch {
      // Missing candidate filename; continue scanning.
    }
  }
  return !readAny;
}

function addHiddenItemAliases(hiddenSet: Set<string>, rawId: string): void {
  const id = rawId.trim();
  if (!id) return;
  hiddenSet.add(id);
  if (id.startsWith("tab:plugin:")) {
    const rest = id.slice("tab:plugin:".length);
    const sep = rest.indexOf(":") > 0 ? rest.indexOf(":") : rest.indexOf("/");
    if (sep > 0 && sep < rest.length - 1) {
      const pluginId = rest.slice(0, sep);
      const panelSlug = rest.slice(sep + 1);
      hiddenSet.add(`tab:plugin:${pluginId}:${panelSlug}`);
      hiddenSet.add(`tab:plugin:${pluginId}/${panelSlug}`);
      hiddenSet.add(`plugin:${pluginId}:${panelSlug}`);
      hiddenSet.add(`${pluginId}/${panelSlug}`);
    }
  }
}

export function createHandlers(pool: LocalDaemonPool, notifyArchivedChanged: () => void) {
  let hasCompletedInitialProjectSweep = false;
  const knownProjectIds = new Set<string>();
  const newlySeenProjectAt = new Map<string, number>();
  const recentlyRestoredWsAt = new Map<string, number>();

  async function verifyOwnHost(hostId: string): Promise<void> {
    const ownHostId = await pool.call(async (daemon) => {
      return daemon.getLastServerInfoMessage()?.serverId ?? null;
    });
    if (!ownHostId || ownHostId !== hostId) {
      throw new Error("Action is only available on this plugin's host.");
    }
  }

  async function handleRenameAgent(
    input: RpcInput<typeof renameAgentRpc>,
  ): Promise<RpcOutput<typeof renameAgentRpc>> {
    await verifyOwnHost(input.hostId);
    const trimmed = input.name.trim();
    if (!trimmed) throw new Error("Session name cannot be empty.");
    await pool.call((daemon) => daemon.updateAgent(input.agentId, { name: trimmed }));
    notifyArchivedChanged();
    return { ok: true };
  }

  async function handleRenameTerminal(
    input: RpcInput<typeof renameTerminalRpc>,
  ): Promise<RpcOutput<typeof renameTerminalRpc>> {
    await verifyOwnHost(input.hostId);
    const trimmed = input.title.trim();
    if (!trimmed) throw new Error("Terminal name cannot be empty.");
    await pool.call((daemon) =>
      daemon.renameTerminal({ terminalId: input.terminalId, title: trimmed }),
    );
    return { ok: true };
  }

  async function collectWorkspaceArchivedAgentIds(
    daemon: LocalDaemonClient,
    workspaceId: string,
  ): Promise<Set<string>> {
    const ids = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_ARCHIVED_AGENT_PAGES; page += 1) {
      const res = await daemon
        .fetchAgents({
          filter: { workspaceId, archivedOnly: true, includeBackground: false },
          page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!res || res.entries.length === 0) break;
      for (const entry of res.entries) {
        if (entry.agent.archivedAt && !entry.agent.background) {
          ids.add(entry.agent.id);
        }
      }
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
      cursor = res.pageInfo.nextCursor;
    }
    return ids;
  }

  async function collectWorkspaceActiveAgentIds(
    daemon: LocalDaemonClient,
    workspaceId: string,
  ): Promise<Set<string>> {
    const ids = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_ARCHIVED_AGENT_PAGES; page += 1) {
      const res = await daemon
        .fetchAgents({
          filter: { workspaceId, includeBackground: false },
          page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!res || res.entries.length === 0) break;
      for (const entry of res.entries) {
        if (!entry.agent.archivedAt && !entry.agent.background) {
          ids.add(entry.agent.id);
        }
      }
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
      cursor = res.pageInfo.nextCursor;
    }
    return ids;
  }

  async function killWorkspaceTerminals(
    daemon: LocalDaemonClient,
    workspaceId: string,
  ): Promise<void> {
    const listed = await daemon
      .listTerminals(undefined, undefined, { workspaceId })
      .catch(() => null);
    const terminals = listed?.terminals ?? [];
    for (let i = 0; i < terminals.length; i += BATCH_CONCURRENCY) {
      const batch = terminals.slice(i, i + BATCH_CONCURRENCY);
      await Promise.allSettled(batch.map((t) => daemon.killTerminal(t.id)));
    }
  }

  async function deleteAgentIds(
    daemon: LocalDaemonClient,
    agentIds: Iterable<string>,
  ): Promise<number> {
    const unique = [...new Set(agentIds)];
    let deleted = 0;
    for (let i = 0; i < unique.length; i += BATCH_CONCURRENCY) {
      const batch = unique.slice(i, i + BATCH_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((id) => daemon.deleteAgent(id)));
      for (const res of results) {
        if (res.status === "fulfilled") deleted += 1;
      }
    }
    return deleted;
  }

  async function collectActiveWorkspaceProjectMap(
    daemon: LocalDaemonClient,
  ): Promise<{
    byId: Map<string, string>;
    backgroundProjectIds: Set<string>;
    complete: boolean;
  }> {
    const byId = new Map<string, string>();
    const backgroundProjectIds = new Set<string>();
    let complete = true;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_ACTIVE_WORKSPACE_PAGES; page += 1) {
      const res = await daemon
        .fetchWorkspaces({ page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) } })
        .catch(() => null);
      if (!res) {
        complete = false;
        break;
      }
      if (res.entries.length === 0) break;
      for (const ws of res.entries) {
        if (ws.background) {
          if (ws.projectId) backgroundProjectIds.add(ws.projectId);
          continue;
        }
        byId.set(ws.id, ws.projectId ?? "");
      }
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
      if (page === MAX_ACTIVE_WORKSPACE_PAGES - 1) complete = false;
      cursor = res.pageInfo.nextCursor;
    }
    return { byId, backgroundProjectIds, complete };
  }

  async function collectActiveWorkspaceIds(daemon: LocalDaemonClient): Promise<Set<string>> {
    const { byId } = await collectActiveWorkspaceProjectMap(daemon);
    return new Set(byId.keys());
  }

  /** Conservative check: returns true if any matching non-background agent exists or if the query fails. */
  async function hasAnyWorkspaceAgent(
    daemon: LocalDaemonClient,
    workspaceId: string,
    archivedOnly: boolean,
  ): Promise<boolean> {
    const res = await daemon
      .fetchAgents({
        filter: {
          workspaceId,
          includeBackground: false,
          ...(archivedOnly ? { archivedOnly: true } : {}),
        },
        page: { limit: 20 },
      })
      .catch(() => null);
    if (!res) return true;
    return res.entries.some((entry) =>
      archivedOnly
        ? Boolean(entry.agent.archivedAt) && !entry.agent.background
        : !entry.agent.archivedAt && !entry.agent.background,
    );
  }

  /** Removes a Paseo project record (never files on disk) when it has 0 active workspaces and 0 archived items. */
  async function pruneProjectIfEmpty(
    daemon: LocalDaemonClient,
    projectId: string,
  ): Promise<boolean> {
    if (!projectId || projectId.startsWith("cwd:") || projectId.startsWith("__sidebarly_")) {
      return false;
    }
    const projectsRes = await daemon.listProjects().catch(() => null);
    if (!projectsRes || !projectsRes.projects.some((p) => p.projectId === projectId)) {
      return false;
    }

    const {
      byId: activeWsMap,
      backgroundProjectIds,
      complete: activeWsComplete,
    } = await collectActiveWorkspaceProjectMap(daemon);
    if (!activeWsComplete || backgroundProjectIds.has(projectId)) return false;
    for (const wsProjId of activeWsMap.values()) {
      if (wsProjId === projectId) return false;
    }

    const deletedWorkspaceIds = await readDeletedWorkspaceIds();
    const archivedAgentWsIds = new Set<string>();
    let agentCursor: string | undefined;
    for (let page = 0; page < MAX_ARCHIVED_AGENT_PAGES; page += 1) {
      const res = await daemon
        .fetchAgents({
          filter: { archivedOnly: true, includeBackground: false },
          page: { limit: PAGE_SIZE, ...(agentCursor ? { cursor: agentCursor } : {}) },
        })
        .catch(() => null);
      if (!res) return false;
      if (res.entries.length === 0) break;
      for (const entry of res.entries) {
        const ag = entry.agent;
        if (!ag.archivedAt || ag.background) continue;
        if (ag.workspaceId) archivedAgentWsIds.add(ag.workspaceId);
        const proj = entry.project as { projectId?: string } | undefined;
        if (proj?.projectId === projectId) return false;
      }
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
      if (page === MAX_ARCHIVED_AGENT_PAGES - 1) return false;
      agentCursor = res.pageInfo.nextCursor;
    }

    const emptyArchivedWsIds: string[] = [];
    let wsBefore: { archivedAt: string; workspaceId: string } | undefined;
    for (let page = 0; page < MAX_ARCHIVED_WORKSPACE_PAGES; page += 1) {
      const res = await daemon
        .listArchivedWorkspaces({
          limit: PAGE_SIZE,
          includeBackground: false,
          ...(wsBefore ? { before: wsBefore } : {}),
        })
        .catch(() => null);
      if (!res) return false;
      if (res.workspaces.length === 0) break;
      for (const ws of res.workspaces) {
        if (ws.projectId !== projectId || deletedWorkspaceIds.has(ws.workspaceId)) continue;
        if (archivedAgentWsIds.has(ws.workspaceId)) return false;
        emptyArchivedWsIds.push(ws.workspaceId);
      }
      if (!res.hasMore) break;
      if (page === MAX_ARCHIVED_WORKSPACE_PAGES - 1) return false;
      const last = res.workspaces[res.workspaces.length - 1];
      if (!last) break;
      wsBefore = { archivedAt: last.archivedAt, workspaceId: last.workspaceId };
    }

    if (emptyArchivedWsIds.length > 0) {
      await recordDeletedWorkspaceIds(emptyArchivedWsIds);
    }

    const removed = await daemon
      .removeProject(projectId)
      .then(() => true)
      .catch(() => false);
    if (removed) {
      knownProjectIds.delete(projectId);
      newlySeenProjectAt.delete(projectId);
    }
    return removed;
  }

  /**
   * Enforces the two workspace/project rules when an active workspace loses a tab:
   * 1. 0 active tabs & 0 archived tabs -> permanently delete workspace (and empty project).
   * 2. 0 active tabs & >=1 archived tabs -> archive workspace (disappears from Active, remains in Archived).
   */
  async function pruneActiveWorkspaceIfEmpty(
    daemon: LocalDaemonClient,
    workspaceId: string,
    protectedWorkspaceIds?: readonly string[],
  ): Promise<{ deletedWorkspace: boolean; archivedWorkspace: boolean; deletedProject: boolean }> {
    if (!workspaceId || workspaceId.startsWith("cwd:")) {
      return { deletedWorkspace: false, archivedWorkspace: false, deletedProject: false };
    }
    if (!Array.isArray(protectedWorkspaceIds) || protectedWorkspaceIds.includes(workspaceId)) {
      return { deletedWorkspace: false, archivedWorkspace: false, deletedProject: false };
    }

    const { byId: activeWsMap } = await collectActiveWorkspaceProjectMap(daemon);
    const projectId = activeWsMap.get(workspaceId);
    if (projectId === undefined) {
      return { deletedWorkspace: false, archivedWorkspace: false, deletedProject: false };
    }

    const [hasActiveAgents, hasArchivedAgents, listedTerms] = await Promise.all([
      hasAnyWorkspaceAgent(daemon, workspaceId, false),
      hasAnyWorkspaceAgent(daemon, workspaceId, true),
      daemon.listTerminals(undefined, undefined, { workspaceId }).catch(() => null),
    ]);

    if (hasActiveAgents || !listedTerms || listedTerms.terminals.length > 0) {
      return { deletedWorkspace: false, archivedWorkspace: false, deletedProject: false };
    }

    recentlyRestoredWsAt.delete(workspaceId);
    await daemon.archiveWorkspace(workspaceId, undefined, { force: true });

    if (hasArchivedAgents) {
      // Rule 2: no active tabs, has archived tabs -> disappears from Active, stays in Archived.
      return { deletedWorkspace: false, archivedWorkspace: true, deletedProject: false };
    }

    // Rule 1: no active tabs and no archived tabs -> deleted (tombstone workspace + prune empty project).
    await recordDeletedWorkspaceIds([workspaceId]);
    const deletedProject = projectId ? await pruneProjectIfEmpty(daemon, projectId) : false;
    return { deletedWorkspace: true, archivedWorkspace: false, deletedProject };
  }

  /** Restores only the workspace record while keeping previously archived sessions archived. */
  async function restoreWorkspaceOnly(
    daemon: LocalDaemonClient,
    workspaceId: string,
    keepUnarchivedAgentId?: string,
  ): Promise<void> {
    const previouslyArchived = await collectWorkspaceArchivedAgentIds(daemon, workspaceId);
    if (keepUnarchivedAgentId) {
      previouslyArchived.delete(keepUnarchivedAgentId);
    }

    await daemon.restoreWorkspace(workspaceId);

    if (previouslyArchived.size === 0) return;

    // Paseo's restoreWorkspace automatically unarchives agents stamped at workspace archive time;
    // re-archive those so unarchiving a workspace stays strictly a workspace-only step.
    const toReArchive: string[] = [];
    const activeIds = await collectWorkspaceActiveAgentIds(daemon, workspaceId);
    for (const id of activeIds) {
      if (previouslyArchived.has(id)) toReArchive.push(id);
    }

    for (let i = 0; i < toReArchive.length; i += BATCH_CONCURRENCY) {
      const batch = toReArchive.slice(i, i + BATCH_CONCURRENCY);
      await Promise.allSettled(batch.map((id) => daemon.archiveAgent(id)));
    }
  }

  async function unarchiveSingleAgent(daemon: LocalDaemonClient, agentId: string): Promise<void> {
    try {
      await daemon.refreshAgent(agentId);
    } catch (err) {
      // refreshAgent clears archivedAt before loading provider history; treat already-unarchived as success.
      const fetched = await daemon.fetchAgent(agentId).catch(() => null);
      if (fetched && !fetched.agent.archivedAt) return;
      throw err;
    }
  }

  async function handleRenameWorkspace(
    input: RpcInput<typeof renameWorkspaceRpc>,
  ): Promise<RpcOutput<typeof renameWorkspaceRpc>> {
    await verifyOwnHost(input.hostId);
    const nextTitle = input.title?.trim() ? input.title.trim() : null;
    await pool.call((daemon) => daemon.setWorkspaceTitle(input.workspaceId, nextTitle));
    notifyArchivedChanged();
    return { ok: true };
  }

  async function handleRestoreWorkspace(
    input: RpcInput<typeof restoreWorkspaceRpc>,
  ): Promise<RpcOutput<typeof restoreWorkspaceRpc>> {
    await verifyOwnHost(input.hostId);
    await pool.call((daemon) => restoreWorkspaceOnly(daemon, input.workspaceId), 30_000);
    recentlyRestoredWsAt.set(input.workspaceId, Date.now());
    notifyArchivedChanged();
    return { ok: true };
  }

  async function handleUnarchiveAgent(
    input: RpcInput<typeof unarchiveAgentRpc>,
  ): Promise<RpcOutput<typeof unarchiveAgentRpc>> {
    await verifyOwnHost(input.hostId);
    await pool.call(async (daemon) => {
      if (input.isWorkspaceArchived) {
        await restoreWorkspaceOnly(daemon, input.workspaceId, input.agentId);
        const fetched = await daemon.fetchAgent(input.agentId).catch(() => null);
        if (!fetched || fetched.agent.archivedAt) {
          await unarchiveSingleAgent(daemon, input.agentId);
        }
      } else {
        await unarchiveSingleAgent(daemon, input.agentId);
      }
    }, 30_000);
    notifyArchivedChanged();
    return { ok: true };
  }

  async function handleUnarchiveWorkspaceSessions(
    input: RpcInput<typeof unarchiveWorkspaceSessionsRpc>,
  ): Promise<RpcOutput<typeof unarchiveWorkspaceSessionsRpc>> {
    await verifyOwnHost(input.hostId);
    const uniqueIds = [...new Set(input.agentIds)];
    let unarchivedCount = 0;
    let failedCount = 0;

    await pool.call(async (daemon) => {
      for (let i = 0; i < uniqueIds.length; i += BATCH_CONCURRENCY) {
        const batch = uniqueIds.slice(i, i + BATCH_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map((agentId) => unarchiveSingleAgent(daemon, agentId)),
        );
        for (const res of results) {
          if (res.status === "fulfilled") unarchivedCount += 1;
          else failedCount += 1;
        }
      }
    }, 60_000);

    notifyArchivedChanged();
    return { ok: true, unarchivedCount, failedCount };
  }

  async function handleDeleteAgent(
    input: RpcInput<typeof deleteAgentRpc>,
  ): Promise<RpcOutput<typeof deleteAgentRpc>> {
    await verifyOwnHost(input.hostId);
    let deletedWorkspace = false;
    let archivedWorkspace = false;
    let deletedProject = false;

    await pool.call(async (daemon) => {
      let workspaceId = input.workspaceId;
      if (!workspaceId) {
        const fetched = await daemon.fetchAgent(input.agentId).catch(() => null);
        workspaceId = fetched?.agent.workspaceId || undefined;
      }

      await daemon.deleteAgent(input.agentId);

      if (workspaceId && !workspaceId.startsWith("cwd:")) {
        const { byId: activeWsMap } = await collectActiveWorkspaceProjectMap(daemon);
        if (!activeWsMap.has(workspaceId)) {
          // Rule 1 for archived workspaces: 0 archived sessions left -> tombstone workspace & prune empty project.
          const hasArchived = await hasAnyWorkspaceAgent(daemon, workspaceId, true);
          if (!hasArchived) {
            let archivedProjectId = "";
            let wsBefore: { archivedAt: string; workspaceId: string } | undefined;
            for (let page = 0; page < MAX_ARCHIVED_WORKSPACE_PAGES; page += 1) {
              const res = await daemon
                .listArchivedWorkspaces({
                  limit: PAGE_SIZE,
                  includeBackground: false,
                  ...(wsBefore ? { before: wsBefore } : {}),
                })
                .catch(() => null);
              if (!res || res.workspaces.length === 0) break;
              const match = res.workspaces.find((w) => w.workspaceId === workspaceId);
              if (match) {
                archivedProjectId = match.projectId ?? "";
                break;
              }
              if (!res.hasMore) break;
              const last = res.workspaces[res.workspaces.length - 1];
              if (!last) break;
              wsBefore = { archivedAt: last.archivedAt, workspaceId: last.workspaceId };
            }
            await recordDeletedWorkspaceIds([workspaceId]);
            deletedWorkspace = true;
            if (archivedProjectId) {
              deletedProject = await pruneProjectIfEmpty(daemon, archivedProjectId);
            }
          }
        } else {
          // Rule 1 / Rule 2 for active workspaces.
          const pruned = await pruneActiveWorkspaceIfEmpty(
            daemon,
            workspaceId,
            input.protectedWorkspaceIds,
          );
          deletedWorkspace = pruned.deletedWorkspace;
          archivedWorkspace = pruned.archivedWorkspace;
          deletedProject = pruned.deletedProject;
        }
      }
    }, 30_000);

    notifyArchivedChanged();
    return { ok: true, deletedWorkspace, archivedWorkspace, deletedProject };
  }

  async function handlePruneEmptyWorkspace(
    input: RpcInput<typeof pruneEmptyWorkspaceRpc>,
  ): Promise<RpcOutput<typeof pruneEmptyWorkspaceRpc>> {
    await verifyOwnHost(input.hostId);
    const result = await pool.call(
      (daemon) =>
        pruneActiveWorkspaceIfEmpty(daemon, input.workspaceId, input.protectedWorkspaceIds),
      30_000,
    );
    if (result.deletedWorkspace || result.archivedWorkspace || result.deletedProject) {
      notifyArchivedChanged();
    }
    return { ok: true, ...result };
  }

  async function handleDeleteWorkspace(
    input: RpcInput<typeof deleteWorkspaceRpc>,
  ): Promise<RpcOutput<typeof deleteWorkspaceRpc>> {
    await verifyOwnHost(input.hostId);
    let deletedAgentCount = 0;

    await pool.call(async (daemon) => {
      if (input.mode === "archived-label") {
        // Active workspace acting as an archived label: delete ONLY its archived sessions.
        const archivedIds = await collectWorkspaceArchivedAgentIds(daemon, input.workspaceId);
        deletedAgentCount = await deleteAgentIds(daemon, archivedIds);
        return;
      }

      if (input.mode === "archived-workspace") {
        const archivedIds = await collectWorkspaceArchivedAgentIds(daemon, input.workspaceId);
        deletedAgentCount = await deleteAgentIds(daemon, archivedIds);
        // Guard against tombstoning if the workspace was restored concurrently.
        const { byId: activeWsMap } = await collectActiveWorkspaceProjectMap(daemon);
        if (!activeWsMap.has(input.workspaceId)) {
          let archivedProjectId = "";
          const listed = await daemon
            .listArchivedWorkspaces({ limit: PAGE_SIZE, includeBackground: false })
            .catch(() => null);
          archivedProjectId =
            listed?.workspaces.find((w) => w.workspaceId === input.workspaceId)?.projectId ?? "";
          await recordDeletedWorkspaceIds([input.workspaceId]);
          if (archivedProjectId) {
            await pruneProjectIfEmpty(daemon, archivedProjectId);
          }
        }
        return;
      }

      // Active workspace: kill terminals, permanently delete all active + archived sessions, remove from active, tombstone.
      const { byId: activeWsMap } = await collectActiveWorkspaceProjectMap(daemon);
      const projectId = activeWsMap.get(input.workspaceId) ?? "";
      await killWorkspaceTerminals(daemon, input.workspaceId);
      const [activeIds, archivedIds] = await Promise.all([
        collectWorkspaceActiveAgentIds(daemon, input.workspaceId),
        collectWorkspaceArchivedAgentIds(daemon, input.workspaceId),
      ]);
      deletedAgentCount = await deleteAgentIds(daemon, [...activeIds, ...archivedIds]);
      await daemon.archiveWorkspace(input.workspaceId, undefined, { force: true });
      await recordDeletedWorkspaceIds([input.workspaceId]);
      if (projectId) {
        await pruneProjectIfEmpty(daemon, projectId);
      }
    }, 60_000);

    notifyArchivedChanged();
    return { ok: true, deletedAgentCount };
  }

  async function handleDeleteProject(
    input: RpcInput<typeof deleteProjectRpc>,
  ): Promise<RpcOutput<typeof deleteProjectRpc>> {
    await verifyOwnHost(input.hostId);
    let deletedAgentCount = 0;
    let deletedWorkspaceCount = 0;

    await pool.call(async (daemon) => {
      if (input.mode === "archived") {
        // Never touch active projects, active workspaces, or active sessions.
        const liveActiveWsIds = await collectActiveWorkspaceIds(daemon);
        const toTombstone: string[] = [];

        for (const ws of input.workspaces) {
          const archivedIds = await collectWorkspaceArchivedAgentIds(daemon, ws.workspaceId);
          deletedAgentCount += await deleteAgentIds(daemon, archivedIds);
          if (ws.isWorkspaceArchived && !liveActiveWsIds.has(ws.workspaceId)) {
            toTombstone.push(ws.workspaceId);
            deletedWorkspaceCount += 1;
          }
        }
        if (toTombstone.length > 0) {
          await recordDeletedWorkspaceIds(toTombstone);
        }
        return;
      }

      // Active project: permanently delete every workspace and session belonging to this project, then remove project.
      const wsIds = new Set<string>(input.workspaces.map((w) => w.workspaceId));
      let wsCursor: string | undefined;
      for (let page = 0; page < MAX_ACTIVE_WORKSPACE_PAGES; page += 1) {
        const res = await daemon
          .fetchWorkspaces({ page: { limit: PAGE_SIZE, ...(wsCursor ? { cursor: wsCursor } : {}) } })
          .catch(() => null);
        if (!res || res.entries.length === 0) break;
        for (const ws of res.entries) {
          if (ws.projectId === input.projectId) wsIds.add(ws.id);
        }
        if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
        wsCursor = res.pageInfo.nextCursor;
      }

      let wsBefore: { archivedAt: string; workspaceId: string } | undefined;
      for (let page = 0; page < MAX_ARCHIVED_WORKSPACE_PAGES; page += 1) {
        const res = await daemon
          .listArchivedWorkspaces({
            limit: PAGE_SIZE,
            includeBackground: false,
            ...(wsBefore ? { before: wsBefore } : {}),
          })
          .catch(() => null);
        if (!res || res.workspaces.length === 0) break;
        for (const ws of res.workspaces) {
          if (ws.projectId === input.projectId) wsIds.add(ws.workspaceId);
        }
        if (!res.hasMore) break;
        const last = res.workspaces[res.workspaces.length - 1];
        if (!last) break;
        wsBefore = { archivedAt: last.archivedAt, workspaceId: last.workspaceId };
      }

      for (const wsId of wsIds) {
        await killWorkspaceTerminals(daemon, wsId);
        const [activeIds, archivedIds] = await Promise.all([
          collectWorkspaceActiveAgentIds(daemon, wsId),
          collectWorkspaceArchivedAgentIds(daemon, wsId),
        ]);
        deletedAgentCount += await deleteAgentIds(daemon, [...activeIds, ...archivedIds]);
      }

      if (input.projectId && !input.projectId.startsWith("__sidebarly_")) {
        await daemon.removeProject(input.projectId);
      } else {
        for (const wsId of wsIds) {
          await daemon.archiveWorkspace(wsId, undefined, { force: true }).catch(() => {});
        }
      }

      if (wsIds.size > 0) {
        await recordDeletedWorkspaceIds(wsIds);
        deletedWorkspaceCount = wsIds.size;
      }
    }, 90_000);

    notifyArchivedChanged();
    return { ok: true, deletedAgentCount, deletedWorkspaceCount };
  }

  async function handleListArchived(
    input: RpcInput<typeof listArchivedRpc> = {},
  ): Promise<RpcOutput<typeof listArchivedRpc>> {
    const deletedWorkspaceIds = await readDeletedWorkspaceIds();
    return pool.call(async (daemon) => {
      const hostId = daemon.getLastServerInfoMessage()?.serverId ?? null;
      const now = Date.now();

      // 1. Active workspaces (paginated within Paseo's limit <= 200) + projects + active agent prompt timestamps + terminals.
      const [projectsRes, terminalsRes] = await Promise.all([
        daemon.listProjects().catch(() => null),
        daemon.listTerminals().catch(() => null),
      ]);
      const projectMetaById = new Map<string, { name: string; rootPath: string }>();
      for (const proj of projectsRes?.projects ?? []) {
        projectMetaById.set(proj.projectId, {
          name: proj.projectDisplayName,
          rootPath: proj.projectRootPath,
        });
      }

      // Track newly added projects after the initial retroactive sweep so freshly added projects get a grace window.
      if (projectsRes) {
        if (!hasCompletedInitialProjectSweep) {
          for (const proj of projectsRes.projects) knownProjectIds.add(proj.projectId);
          hasCompletedInitialProjectSweep = true;
        } else {
          for (const proj of projectsRes.projects) {
            if (!knownProjectIds.has(proj.projectId)) {
              knownProjectIds.add(proj.projectId);
              newlySeenProjectAt.set(proj.projectId, now);
            }
          }
        }
      }

      const activeTerminalWsIds = new Set<string>();
      const activeTerminalCwds = new Set<string>();
      for (const term of terminalsRes?.terminals ?? []) {
        if (term.workspaceId) activeTerminalWsIds.add(term.workspaceId);
        else if (term.cwd) activeTerminalCwds.add(term.cwd);
      }

      const activeAgentLastPromptAt: Record<string, string> = {};
      const activeAgentWsIds = new Set<string>();
      let activeAgentsComplete = true;
      let activeAgentCursor: string | undefined;
      for (let page = 0; page < MAX_ARCHIVED_AGENT_PAGES; page += 1) {
        const res = await daemon
          .fetchAgents({
            filter: { includeBackground: false },
            page: { limit: PAGE_SIZE, ...(activeAgentCursor ? { cursor: activeAgentCursor } : {}) },
          })
          .catch(() => null);
        if (!res) {
          activeAgentsComplete = false;
          break;
        }
        if (res.entries.length === 0) break;
        for (const entry of res.entries) {
          const ag = entry.agent;
          if (ag.archivedAt || ag.background) continue;
          if (ag.workspaceId) activeAgentWsIds.add(ag.workspaceId);
          const promptAt = resolveServerAgentPromptAt(ag);
          if (promptAt) activeAgentLastPromptAt[ag.id] = promptAt;
        }
        if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
        if (page === MAX_ARCHIVED_AGENT_PAGES - 1) activeAgentsComplete = false;
        activeAgentCursor = res.pageInfo.nextCursor;
      }

      const activeWorkspaceById = new Map<
        string,
        {
          workspaceId: string;
          projectId: string;
          projectName: string;
          projectRootPath: string;
          directory: string;
          name: string;
          rawName: string;
          branch: string | null;
          createdAt: string | null;
        }
      >();

      const backgroundProjectIds = new Set<string>();
      let activeWorkspacesComplete = true;
      let wsCursor: string | undefined;
      for (let page = 0; page < MAX_ACTIVE_WORKSPACE_PAGES; page += 1) {
        const res = await daemon
          .fetchWorkspaces({
            page: { limit: PAGE_SIZE, ...(wsCursor ? { cursor: wsCursor } : {}) },
          })
          .catch(() => null);
        if (!res) {
          activeWorkspacesComplete = false;
          break;
        }
        if (res.entries.length === 0) break;
        for (const ws of res.entries) {
          if (ws.background) {
            if (ws.projectId) backgroundProjectIds.add(ws.projectId);
            continue;
          }
          const projMeta = ws.projectId ? projectMetaById.get(ws.projectId) : undefined;
          activeWorkspaceById.set(ws.id, {
            workspaceId: ws.id,
            projectId: ws.projectId ?? "__sidebarly_ungrouped__",
            projectName:
              projMeta?.name ??
              ws.projectDisplayName ??
              (ws.projectId ? fallbackProjectName(ws.workspaceDirectory) : "Other"),
            projectRootPath: projMeta?.rootPath ?? ws.projectRootPath ?? ws.workspaceDirectory,
            directory: ws.workspaceDirectory,
            name: ws.title?.trim() || ws.name,
            rawName: ws.name,
            branch: ws.branch ?? null,
            createdAt: toIsoString(ws.createdAt),
          });
        }
        if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
        if (page === MAX_ACTIVE_WORKSPACE_PAGES - 1) {
          activeWorkspacesComplete = false;
        }
        wsCursor = res.pageInfo.nextCursor;
      }

      // 2. Paginate archived workspaces.
      const archivedWorkspacesById = new Map<string, ArchivedWorkspaceItem>();
      const allArchivedProjectIds = new Set<string>();
      let archivedWorkspacesComplete = true;
      let wsBefore: { archivedAt: string; workspaceId: string } | undefined;
      for (let page = 0; page < MAX_ARCHIVED_WORKSPACE_PAGES; page += 1) {
        const res = await daemon
          .listArchivedWorkspaces({
            limit: PAGE_SIZE,
            includeBackground: false,
            ...(wsBefore ? { before: wsBefore } : {}),
          })
          .catch(() => null);
        if (!res) {
          archivedWorkspacesComplete = false;
          break;
        }
        if (res.workspaces.length === 0) break;
        for (const ws of res.workspaces) {
          if (ws.projectId) allArchivedProjectIds.add(ws.projectId);
          if (archivedWorkspacesById.has(ws.workspaceId)) continue;
          if (deletedWorkspaceIds.has(ws.workspaceId)) continue;
          const projMeta = ws.projectId ? projectMetaById.get(ws.projectId) : undefined;
          archivedWorkspacesById.set(ws.workspaceId, {
            workspaceId: ws.workspaceId,
            projectId: ws.projectId ?? "__sidebarly_ungrouped__",
            projectName: projMeta?.name ?? ws.projectName ?? "Other",
            projectRootPath: projMeta?.rootPath ?? "",
            directory: projMeta?.rootPath ?? "",
            name: ws.name,
            rawName: ws.name,
            branch: ws.branch ?? null,
            isWorkspaceArchived: true,
            archivedAt: ws.archivedAt,
            createdAt: ws.archivedAt,
            lastActivityAt: ws.archivedAt,
            sessions: [],
          });
        }
        if (!res.hasMore) break;
        if (page === MAX_ARCHIVED_WORKSPACE_PAGES - 1) archivedWorkspacesComplete = false;
        const last = res.workspaces[res.workspaces.length - 1];
        if (!last) break;
        wsBefore = { archivedAt: last.archivedAt, workspaceId: last.workspaceId };
      }

      // 3. Paginate archived agents (covers both live workspaces and archived workspaces).
      const seenAgentIds = new Set<string>();
      const archivedSessionsByWs = new Map<string, ArchivedSessionItem[]>();
      const fallbackProjectByWs = new Map<
        string,
        { projectId: string; projectName: string; projectRootPath: string }
      >();
      let archivedAgentsComplete = true;
      let cursor: string | undefined;

      for (let page = 0; page < MAX_ARCHIVED_AGENT_PAGES; page += 1) {
        const res = await daemon
          .fetchAgents({
            filter: { archivedOnly: true, includeBackground: false },
            page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
          })
          .catch(() => null);
        if (!res) {
          archivedAgentsComplete = false;
          break;
        }
        if (res.entries.length === 0) break;

        for (const entry of res.entries) {
          const ag = entry.agent;
          const archivedAt = toIsoString(ag.archivedAt);
          if (!archivedAt || ag.background || seenAgentIds.has(ag.id)) continue;
          seenAgentIds.add(ag.id);

          const wsId = ag.workspaceId || `cwd:${ag.cwd}`;
          const labels = ag.labels ?? {};
          const sourceCreatedAt = toIsoString(labels["forkly.sourceCreatedAt"]);
          const createdAt = sourceCreatedAt ?? toIsoString(ag.createdAt) ?? archivedAt;
          const updatedAt = toIsoString(ag.updatedAt) ?? archivedAt;
          // Prefer real prompt activity over updatedAt so archiving/renaming/forking never inflates recency.
          const lastActivityAt = resolveServerAgentPromptAt(ag) ?? createdAt;
          const parentAgentId =
            typeof ag.labels?.["paseo.parent-agent-id"] === "string"
              ? ag.labels["paseo.parent-agent-id"]
              : null;

          if (!fallbackProjectByWs.has(wsId) && entry.project) {
            const proj = entry.project as {
              projectId?: string;
              projectDisplayName?: string;
              projectRootPath?: string;
            };
            if (proj.projectId && proj.projectDisplayName) {
              fallbackProjectByWs.set(wsId, {
                projectId: proj.projectId,
                projectName: proj.projectDisplayName,
                projectRootPath: proj.projectRootPath ?? ag.cwd,
              });
            }
          }

          const item: ArchivedSessionItem = {
            id: ag.id,
            workspaceId: wsId,
            title: ag.title ?? null,
            provider: ag.provider,
            createdAt,
            updatedAt,
            lastActivityAt,
            archivedAt,
            parentAgentId,
            cwd: ag.cwd,
          };

          const list = archivedSessionsByWs.get(wsId) ?? [];
          list.push(item);
          archivedSessionsByWs.set(wsId, list);
        }

        if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
        if (page === MAX_ARCHIVED_AGENT_PAGES - 1) {
          archivedAgentsComplete = false;
        }
        cursor = res.pageInfo.nextCursor;
      }

      // 4. Merge archived sessions into their workspaces (archived workspaces, active workspaces, or cwd fallback).
      const workspacesMap = new Map<string, ArchivedWorkspaceItem>(archivedWorkspacesById);

      for (const [wsId, sessions] of archivedSessionsByWs) {
        const latestActivity = sessions.reduce((acc, s) => maxIso(acc, s.lastActivityAt), "");
        const earliestCreated = sessions.reduce(
          (acc, s) => (acc === "" || s.createdAt < acc ? s.createdAt : acc),
          "",
        );

        const existing = workspacesMap.get(wsId);
        if (existing) {
          workspacesMap.set(wsId, {
            ...existing,
            directory: sessions[0]?.cwd || existing.directory || existing.projectRootPath,
            createdAt: earliestCreated || existing.createdAt,
            lastActivityAt: latestActivity || existing.lastActivityAt,
            sessions,
          });
          continue;
        }

        const activeWs = activeWorkspaceById.get(wsId);
        if (activeWs) {
          workspacesMap.set(wsId, {
            workspaceId: wsId,
            projectId: activeWs.projectId,
            projectName: activeWs.projectName,
            projectRootPath: activeWs.projectRootPath,
            directory: activeWs.directory,
            name: activeWs.name,
            rawName: activeWs.rawName,
            branch: activeWs.branch,
            isWorkspaceArchived: false,
            archivedAt: null,
            createdAt: earliestCreated || activeWs.createdAt || null,
            lastActivityAt: latestActivity,
            sessions,
          });
          continue;
        }

        const fallbackProj = fallbackProjectByWs.get(wsId);
        const sampleCwd = sessions[0]?.cwd ?? "/";
        const projName = fallbackProj?.projectName ?? fallbackProjectName(sampleCwd);
        workspacesMap.set(wsId, {
          workspaceId: wsId,
          projectId: fallbackProj?.projectId ?? `cwd:${sampleCwd}`,
          projectName: projName,
          projectRootPath: fallbackProj?.projectRootPath ?? sampleCwd,
          directory: sampleCwd,
          name: projName,
          rawName: projName,
          branch: null,
          isWorkspaceArchived: true,
          archivedAt: latestActivity || null,
          createdAt: earliestCreated || null,
          lastActivityAt: latestActivity,
          sessions,
        });
      }

      // 5. Enforce the 2 workspace/project rules (live & retroactive):
      // Rule 1: 0 active tabs & 0 archived tabs -> delete workspace / project.
      // Rule 2: 0 active tabs & >=1 archived tabs -> active workspace/project disappears from Active, remains in Archived.
      if (activeWorkspacesComplete && archivedAgentsComplete) {
        const emptyArchivedWsIds: string[] = [];
        for (const [wsId, ws] of workspacesMap) {
          if (
            ws.isWorkspaceArchived &&
            ws.sessions.length === 0 &&
            !activeWorkspaceById.has(wsId) &&
            !wsId.startsWith("cwd:")
          ) {
            emptyArchivedWsIds.push(wsId);
            workspacesMap.delete(wsId);
          }
        }
        if (emptyArchivedWsIds.length > 0) {
          await recordDeletedWorkspaceIds(emptyArchivedWsIds);
        }

        const canPruneActive =
          input.pruneEmptyActive === true &&
          Array.isArray(input.protectedWorkspaceIds) &&
          activeAgentsComplete &&
          archivedWorkspacesComplete &&
          terminalsRes !== null &&
          projectsRes !== null;

        if (canPruneActive) {
          const protectedSet = new Set(input.protectedWorkspaceIds);
          const deletedActiveWsIds: string[] = [];
          for (const [wsId, activeWs] of [...activeWorkspaceById.entries()]) {
            if (wsId.startsWith("cwd:")) continue;
            if (protectedSet.has(wsId)) continue;
            if (activeAgentWsIds.has(wsId)) continue;
            if (
              activeTerminalWsIds.has(wsId) ||
              (activeWs.directory && activeTerminalCwds.has(activeWs.directory))
            ) {
              continue;
            }
            if (!archivedSessionsByWs.has(wsId) && activeWs.createdAt) {
              const createdMs = Date.parse(activeWs.createdAt);
              if (Number.isFinite(createdMs) && now - createdMs < ACTIVE_WORKSPACE_PRUNE_GRACE_MS) {
                continue;
              }
            }
            const restoredAt = recentlyRestoredWsAt.get(wsId);
            if (restoredAt !== undefined) {
              if (now - restoredAt < ACTIVE_WORKSPACE_PRUNE_GRACE_MS) continue;
              recentlyRestoredWsAt.delete(wsId);
            }

            const archivedOk = await daemon
              .archiveWorkspace(wsId, undefined, { force: true })
              .then(() => true)
              .catch(() => false);
            if (!archivedOk) continue;

            activeWorkspaceById.delete(wsId);
            if (archivedSessionsByWs.has(wsId)) {
              // Rule 2: keep in Archived (no tombstone) while removing from Active.
              const existingArchived = workspacesMap.get(wsId);
              if (existingArchived) {
                workspacesMap.set(wsId, {
                  ...existingArchived,
                  isWorkspaceArchived: true,
                  archivedAt: new Date(now).toISOString(),
                });
              }
            } else {
              // Rule 1: 0 active tabs & 0 archived tabs -> delete (tombstone).
              deletedActiveWsIds.push(wsId);
            }
          }
          if (deletedActiveWsIds.length > 0) {
            await recordDeletedWorkspaceIds(deletedActiveWsIds);
          }
        }

        const activeProjectIds = new Set<string>(backgroundProjectIds);
        for (const ws of activeWorkspaceById.values()) {
          if (ws.projectId) activeProjectIds.add(ws.projectId);
        }
        const remainingArchivedProjectIds = new Set<string>();
        for (const ws of workspacesMap.values()) {
          if (ws.projectId) remainingArchivedProjectIds.add(ws.projectId);
        }

        const candidateProjectIds = new Set<string>(allArchivedProjectIds);
        if (canPruneActive) {
          for (const projectId of projectMetaById.keys()) {
            candidateProjectIds.add(projectId);
          }
        }

        for (const projectId of candidateProjectIds) {
          if (
            !projectId ||
            projectId.startsWith("cwd:") ||
            projectId.startsWith("__sidebarly_") ||
            activeProjectIds.has(projectId) ||
            remainingArchivedProjectIds.has(projectId)
          ) {
            continue;
          }
          if (!allArchivedProjectIds.has(projectId)) {
            const newlySeen = newlySeenProjectAt.get(projectId);
            if (newlySeen !== undefined && now - newlySeen < NEW_PROJECT_PRUNE_GRACE_MS) {
              continue;
            }
          }
          if (projectMetaById.has(projectId)) {
            const removed = await daemon
              .removeProject(projectId)
              .then(() => true)
              .catch(() => false);
            if (removed) {
              knownProjectIds.delete(projectId);
              newlySeenProjectAt.delete(projectId);
            }
          }
        }
      }

      return {
        hostId,
        workspaces: [...workspacesMap.values()],
        activeAgentLastPromptAt,
      };
    }, 20_000);
  }

  async function searchChatsSqlite(terms: readonly string[]): Promise<string[]> {
    if (terms.length === 0) return [];
    let sqlite: SqliteModule;
    try {
      const moduleName = "node:sqlite";
      sqlite = (await import(moduleName)) as unknown as SqliteModule;
    } catch {
      return [];
    }

    const dbPath = path.join(resolvePaseoHome(), "paseo.db");
    let db: SqliteDatabase | null = null;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const clauses: string[] = [];
      const params: string[] = [];

      // Each word must match either message text in timeline_rows or streamed chunks in timeline_text.
      for (const term of terms) {
        const pattern = `%${escapeLike(term)}%`;
        clauses.push(`(
          EXISTS (
            SELECT 1 FROM timeline_rows r
            WHERE r.scope_id = s.id
              AND r.retired_by IS NULL
              AND r.item_type IN ('user_message', 'assistant_message', 'error', 'plugin')
              AND LOWER(COALESCE(
                json_extract(r.row, '$.item.text'),
                json_extract(r.row, '$.item.message'),
                ''
              )) LIKE ? ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM timeline_text t
            JOIN timeline_rows r ON r.scope_id = t.scope_id AND r.seq_start = t.seq_start
            WHERE t.scope_id = s.id
              AND r.retired_by IS NULL
              AND r.item_type IN ('user_message', 'assistant_message', 'error', 'plugin')
              AND LOWER(t.text_json) LIKE ? ESCAPE '\\'
          )
        )`);
        params.push(pattern, pattern);
      }

      const sql = `
        SELECT DISTINCT s.agent_id
        FROM timeline_scopes s
        WHERE s.subagent_id IS NULL AND ${clauses.join(" AND ")}
      `;
      const rows = db.prepare(sql).all(...params);
      return rows
        .map((row) => row.agent_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors on read-only DB handle.
      }
    }
  }

  async function searchTerminalsContent(
    terminalIds: readonly string[],
    terms: readonly string[],
  ): Promise<string[]> {
    if (terminalIds.length === 0 || terms.length === 0) return [];
    const ids = [...new Set(terminalIds)].slice(0, MAX_TERMINALS_TO_SCAN);

    const matched: string[] = [];
    await pool
      .call(async (daemon) => {
        await Promise.all(
          ids.map(async (terminalId) => {
            try {
              const res = await Promise.race([
                daemon.captureTerminal(terminalId, { stripAnsi: true }),
                new Promise<null>((resolve) =>
                  setTimeout(() => resolve(null), TERMINAL_CAPTURE_TIMEOUT_MS),
                ),
              ]);
              if (!res || !Array.isArray(res.lines)) return;
              const joined = res.lines.join("\n").toLowerCase();
              if (terms.every((t) => joined.includes(t))) {
                matched.push(terminalId);
              }
            } catch {
              // Terminal may have closed or belong to another host.
            }
          }),
        );
      }, 6000)
      .catch(() => {});

    return matched;
  }

  async function handleSearchContent(
    input: RpcInput<typeof searchContentRpc>,
  ): Promise<RpcOutput<typeof searchContentRpc>> {
    const terms = splitSearchTerms(input.query);
    if (terms.length === 0) {
      return { agentIds: [], terminalIds: [] };
    }

    const [agentIds, terminalIds] = await Promise.all([
      searchChatsSqlite(terms),
      searchTerminalsContent(input.terminalIds, terms),
    ]);

    return { agentIds, terminalIds };
  }

  async function handleSearchAgentMatches(
    input: RpcInput<typeof searchAgentMatchesRpc>,
  ): Promise<RpcOutput<typeof searchAgentMatchesRpc>> {
    const trimmed = input.query.trim();
    const terms = splitSearchTerms(trimmed);
    if (!trimmed || terms.length === 0) {
      return { totalMatches: 0, matches: [] };
    }

    let sqlite: SqliteModule;
    try {
      const moduleName = "node:sqlite";
      sqlite = (await import(moduleName)) as unknown as SqliteModule;
    } catch {
      return { totalMatches: 0, matches: [] };
    }

    const dbPath = path.join(resolvePaseoHome(), "paseo.db");
    let db: SqliteDatabase | null = null;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      const scopeRows = db
        .prepare(
          "SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL ORDER BY id ASC",
        )
        .all(input.agentId);
      const scopeIds = scopeRows
        .map((r) => r.id)
        .filter((id): id is number => typeof id === "number" || typeof id === "string");
      if (scopeIds.length === 0) {
        return { totalMatches: 0, matches: [] };
      }

      const placeholders = scopeIds.map(() => "?").join(", ");
      const rowSql = `
        SELECT scope_id, seq_start, item_type, row
        FROM timeline_rows
        WHERE scope_id IN (${placeholders})
          AND retired_by IS NULL
          AND item_type IN ('user_message', 'assistant_message', 'error', 'plugin')
        ORDER BY scope_id ASC, seq_start ASC
      `;
      const timelineRows = db.prepare(rowSql).all(...scopeIds);

      const textSql = `
        SELECT scope_id, seq_start, text_json
        FROM timeline_text
        WHERE scope_id IN (${placeholders})
        ORDER BY scope_id ASC, seq_start ASC, seq ASC
      `;
      const textRows = db.prepare(textSql).all(...scopeIds);
      const chunksByKey = new Map<string, string[]>();
      for (const tr of textRows) {
        const key = `${String(tr.scope_id)}:${String(tr.seq_start)}`;
        let chunk = "";
        if (typeof tr.text_json === "string") {
          try {
            const parsed = JSON.parse(tr.text_json);
            chunk = typeof parsed === "string" ? parsed : String(parsed ?? "");
          } catch {
            chunk = tr.text_json;
          }
        }
        if (!chunk) continue;
        let list = chunksByKey.get(key);
        if (!list) {
          list = [];
          chunksByKey.set(key, list);
        }
        list.push(chunk);
      }

      interface RowCandidate {
        readonly seq: number;
        readonly messageId: string | null;
        readonly itemType: string;
        readonly text: string;
      }

      const candidates: RowCandidate[] = [];
      for (const r of timelineRows) {
        const seq = typeof r.seq_start === "number" ? r.seq_start : Number(r.seq_start ?? 0);
        const itemType = typeof r.item_type === "string" ? r.item_type : "assistant_message";
        let messageId: string | null = null;
        let inlineText = "";
        if (typeof r.row === "string") {
          try {
            const parsed = JSON.parse(r.row) as {
              item?: {
                text?: unknown;
                message?: unknown;
                messageId?: unknown;
                id?: unknown;
                data?: { text?: unknown; source?: unknown };
              };
            };
            const item = parsed?.item;
            if (item) {
              if (typeof item.id === "string" && item.id) {
                messageId = item.id;
              } else if (typeof (item as { clientMessageId?: unknown }).clientMessageId === "string" && (item as { clientMessageId?: string }).clientMessageId) {
                messageId = (item as { clientMessageId: string }).clientMessageId;
              } else if (typeof item.messageId === "string" && item.messageId) {
                messageId = item.messageId;
              }
              if (typeof item.text === "string" && item.text) {
                inlineText = item.text;
              } else if (typeof item.message === "string" && item.message) {
                inlineText = item.message;
              } else if (itemType === "plugin" && typeof item.data?.text === "string") {
                inlineText = item.data.text;
              }
            }
          } catch {
            // Ignore malformed row JSON.
          }
        }
        const key = `${String(r.scope_id)}:${String(r.seq_start)}`;
        const streamed = chunksByKey.get(key)?.join("") ?? "";
        const combined =
          inlineText && streamed
            ? inlineText.includes(streamed)
              ? inlineText
              : streamed.includes(inlineText)
                ? streamed
                : `${inlineText}\n${streamed}`
            : inlineText || streamed;
        if (!combined.trim()) continue;
        candidates.push({ seq, messageId, itemType, text: combined });
      }

      const MAX_MATCHES = 500;
      const lowerPhrase = trimmed.toLowerCase();
      const normalizeForMarkdownSearch = (s: string): string =>
        s.replace(/[`*_~]+/g, "").replace(/\s+/g, " ");
      const normalizedPhrase = normalizeForMarkdownSearch(lowerPhrase).trim();

      const collectForNeedles = (
        poolCandidates: readonly RowCandidate[],
        needles: readonly string[],
        useNormalizedText: boolean,
      ): ChatSearchMatch[] => {
        const out: ChatSearchMatch[] = [];
        for (const cand of poolCandidates) {
          if (out.length >= MAX_MATCHES) break;
          const visibleText = extractVisibleSearchText(cand.text);
          const haystack = useNormalizedText
            ? normalizeForMarkdownSearch(visibleText)
            : visibleText;
          const lower = haystack.toLowerCase();
          const hits: Array<{ pos: number; len: number }> = [];
          for (const needle of needles) {
            if (!needle) continue;
            let idx = lower.indexOf(needle, 0);
            while (idx !== -1) {
              hits.push({ pos: idx, len: needle.length });
              idx = lower.indexOf(needle, idx + Math.max(1, needle.length));
              if (hits.length >= 200) break;
            }
          }
          if (hits.length === 0) continue;
          hits.sort((a, b) => a.pos - b.pos || b.len - a.len);
          // Deduplicate overlapping hits when scanning multiple terms.
          let lastEnd = -1;
          let occ = 0;
          for (const h of hits) {
            if (h.pos < lastEnd) continue;
            lastEnd = h.pos + h.len;
            const start = Math.max(0, h.pos - 32);
            const end = Math.min(haystack.length, h.pos + h.len + 48);
            const snippet = haystack.slice(start, end).replace(/\s+/g, " ").trim();
            out.push({
              seq: cand.seq,
              messageId: cand.messageId,
              itemType: cand.itemType,
              occurrenceInMessage: occ,
              matchedText: haystack.slice(h.pos, h.pos + h.len),
              snippet,
            });
            occ += 1;
            if (out.length >= MAX_MATCHES) break;
          }
        }
        return out;
      };

      let matches = collectForNeedles(candidates, [lowerPhrase], false);
      if (matches.length === 0 && normalizedPhrase) {
        matches = collectForNeedles(candidates, [normalizedPhrase], true);
      }
      if (matches.length === 0 && terms.length > 1) {
        // Prefer messages that contain every term; skip tiny <=2-char filler tokens when longer ones exist.
        const allTermsPool = candidates.filter((c) => {
          const lower = extractVisibleSearchText(c.text).toLowerCase();
          return terms.every((t) => lower.includes(t));
        });
        const meaningfulTerms = terms.filter((t) => t.length >= 3);
        const searchTerms = meaningfulTerms.length > 0 ? meaningfulTerms : terms;
        matches = collectForNeedles(
          allTermsPool.length > 0 ? allTermsPool : candidates,
          searchTerms,
          false,
        );
      }
      return {
        totalMatches: matches.length,
        matches,
      };
    } catch {
      return { totalMatches: 0, matches: [] };
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  async function handleGetNewTabMenu(): Promise<RpcOutput<typeof getNewTabMenuRpc>> {
    const home = resolvePaseoHome();

    const terminalProfiles: TerminalProfileItem[] = [];
    const enabledPluginIds = new Set<string>();
    const enabledPluginPaths = new Map<string, string>();
    let hasPluginConfigList = false;

    try {
      const rawCfg = await readFile(path.join(home, "config.json"), "utf8");
      const parsed = JSON.parse(rawCfg) as {
        daemon?: {
          terminalProfiles?: Array<{
            id?: unknown;
            name?: unknown;
            command?: unknown;
            args?: unknown;
            icon?: unknown;
          }>;
        };
        plugins?: Record<string, { enabled?: unknown; path?: unknown }>;
      };

      const rawProfiles = parsed.daemon?.terminalProfiles;
      if (Array.isArray(rawProfiles)) {
        for (const prof of rawProfiles) {
          if (
            typeof prof.id === "string" &&
            typeof prof.name === "string" &&
            typeof prof.command === "string" &&
            prof.name.trim() &&
            prof.command.trim()
          ) {
            terminalProfiles.push({
              id: prof.id,
              name: prof.name.trim(),
              command: prof.command.trim(),
              args: Array.isArray(prof.args)
                ? prof.args.filter((a): a is string => typeof a === "string")
                : [],
              icon: typeof prof.icon === "string" && prof.icon.trim() ? prof.icon.trim() : null,
            });
          }
        }
      }

      if (parsed.plugins && typeof parsed.plugins === "object") {
        hasPluginConfigList = true;
        for (const [id, entry] of Object.entries(parsed.plugins)) {
          if (entry && entry.enabled !== false) {
            enabledPluginIds.add(id);
            if (typeof entry.path === "string" && entry.path.trim()) {
              enabledPluginPaths.set(id, entry.path.trim());
            }
          }
        }
      }
    } catch {
      // Ignore missing or unreadable config.json.
    }

    interface PillsNewTabMenuRaw {
      enabled?: boolean;
      hideNewByDefault?: boolean;
      order?: string[];
      hiddenIds?: string[];
      knownItems?: Array<{ id?: string; label?: string; source?: string; kind?: string }>;
    }
    const settingsCandidates: Array<readonly [string, string]> = [];
    if (!hasPluginConfigList || enabledPluginIds.has("pillsly")) {
      settingsCandidates.push(["pillsly", "pillsly.json"]);
    }
    if (!hasPluginConfigList || enabledPluginIds.has("pills")) {
      settingsCandidates.push(["pills", "pills.json"]);
    }

    let pillsMenu: PillsNewTabMenuRaw | null = null;
    for (const [pluginDir, fileName] of settingsCandidates) {
      try {
        const rawPills = await readFile(
          path.join(home, "plugin-settings", pluginDir, fileName),
          "utf8",
        );
        const parsed = JSON.parse(rawPills) as {
          values?: { newTabMenu?: PillsNewTabMenuRaw };
          newTabMenu?: PillsNewTabMenuRaw;
        };
        pillsMenu = parsed.values?.newTabMenu ?? parsed.newTabMenu ?? null;
        if (pillsMenu) break;
      } catch {
        // Try next settings path.
      }
    }

    const pillsActive = Boolean(pillsMenu && pillsMenu.enabled !== false);
    const hiddenSet = new Set<string>();
    if (pillsActive && Array.isArray(pillsMenu?.hiddenIds)) {
      for (const rawId of pillsMenu.hiddenIds) {
        if (typeof rawId === "string") addHiddenItemAliases(hiddenSet, rawId);
      }
    }
    const orderList = pillsActive && Array.isArray(pillsMenu?.order) ? pillsMenu.order : [];

    const catalog: NewTabMenuItem[] = [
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
      {
        id: "tab:browser",
        label: "Browser",
        kind: "builtin",
        panelId: "paseo/browser",
        shortcut: "⇧⌘B",
        icon: "Globe",
      },
    ];

    const seenIds = new Set(catalog.map((item) => item.id));
    const knownItems = Array.isArray(pillsMenu?.knownItems) ? pillsMenu.knownItems : [];
    const pluginPanelCheckCache = new Map<string, boolean>();
    for (const item of knownItems) {
      if (typeof item.id !== "string" || !item.id.startsWith("tab:plugin:")) continue;
      if (seenIds.has(item.id)) continue;
      const rest = item.id.slice("tab:plugin:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx <= 0 || colonIdx === rest.length - 1) continue;
      const pluginId = rest.slice(0, colonIdx);
      const panelSlug = rest.slice(colonIdx + 1);
      if (hasPluginConfigList && !enabledPluginIds.has(pluginId)) continue;

      let hasWorkspacePanel = pluginPanelCheckCache.get(pluginId);
      if (hasWorkspacePanel === undefined) {
        hasWorkspacePanel = await pluginDeclaresWorkspacePanel(enabledPluginPaths.get(pluginId));
        pluginPanelCheckCache.set(pluginId, hasWorkspacePanel);
      }
      if (!hasWorkspacePanel) continue;

      const label =
        typeof item.label === "string" && item.label.trim() ? item.label.trim() : panelSlug;
      const icon =
        panelSlug === "preview"
          ? "Eye"
          : panelSlug === "gallery"
            ? "LayoutGrid"
            : "PanelsTopLeft";

      seenIds.add(item.id);
      catalog.push({
        id: item.id,
        label,
        kind: "plugin",
        panelId: `${pluginId}/${panelSlug}`,
        shortcut: null,
        icon,
      });
    }

    catalog.push({
      id: "tab:archived-agents",
      label: "Archived agents",
      kind: "history",
      panelId: null,
      shortcut: null,
      icon: "ArchiveRestore",
    });

    const visible = pillsActive
      ? catalog.filter(
          (item) =>
            !hiddenSet.has(item.id) &&
            !(item.panelId && hiddenSet.has(item.panelId)),
        )
      : catalog;

    let ordered = visible;
    if (pillsActive && orderList.length > 0) {
      const rank = new Map<string, number>();
      orderList.forEach((id, idx) => {
        if (!rank.has(id)) rank.set(id, idx);
      });
      ordered = visible
        .map((item, naturalIndex) => ({
          item,
          naturalIndex,
          orderIndex: rank.get(item.id) ?? Number.MAX_SAFE_INTEGER,
        }))
        .sort((a, b) => a.orderIndex - b.orderIndex || a.naturalIndex - b.naturalIndex)
        .map((entry) => entry.item);
    }

    let lastLaunchIdx = -1;
    let firstHistoryIdx = -1;
    for (let i = 0; i < ordered.length; i += 1) {
      if (ordered[i]!.kind === "history") {
        if (firstHistoryIdx === -1) firstHistoryIdx = i;
      } else {
        lastLaunchIdx = i;
      }
    }
    const showHistorySeparator =
      lastLaunchIdx !== -1 && firstHistoryIdx !== -1 && lastLaunchIdx < firstHistoryIdx;

    return {
      items: ordered,
      showHistorySeparator,
      terminalProfiles,
      pillsApplied: pillsActive,
    };
  }

  async function handleLaunchTerminal(
    input: RpcInput<typeof launchTerminalRpc>,
  ): Promise<RpcOutput<typeof launchTerminalRpc>> {
    await verifyOwnHost(input.hostId);
    const promptSentinel = "{{{prompt}}}";
    const cleanedArgs = (input.args ?? []).flatMap((arg) => {
      if (arg === promptSentinel) return [];
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0 && arg.slice(eqIdx + 1) === promptSentinel) return [];
      const replaced = arg.split(promptSentinel).join("").trim();
      return replaced.length > 0 ? [replaced] : [];
    });

    const created = await pool.call(
      (daemon) =>
        daemon.createTerminal(input.directory, input.name, undefined, {
          workspaceId: input.workspaceId,
          ...(input.command ? { command: input.command } : {}),
          ...(cleanedArgs.length > 0 ? { args: cleanedArgs } : {}),
        }),
      20_000,
    );

    const terminalId = created.terminal?.id;
    if (!terminalId) {
      throw new Error(created.error || "Could not create terminal");
    }
    return { ok: true, terminalId };
  }

  return {
    handleRenameAgent,
    handleRenameTerminal,
    handleRenameWorkspace,
    handleRestoreWorkspace,
    handleUnarchiveAgent,
    handleUnarchiveWorkspaceSessions,
    handleDeleteAgent,
    handlePruneEmptyWorkspace,
    handleDeleteWorkspace,
    handleDeleteProject,
    handleListArchived,
    handleSearchContent,
    handleSearchAgentMatches,
    handleGetNewTabMenu,
    handleLaunchTerminal,
  };
}
