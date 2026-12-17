import { mkdir, readFile, writeFile } from "node:fs/promises";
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
  renameAgentRpc,
  renameTerminalRpc,
  renameWorkspaceRpc,
  restoreWorkspaceRpc,
  searchContentRpc,
  unarchiveAgentRpc,
  unarchiveWorkspaceSessionsRpc,
} from "../shared/rpc";
import { resolvePaseoHome, type LocalDaemonClient, type LocalDaemonPool } from "./local-daemon";

const MAX_ACTIVE_WORKSPACE_PAGES = 5;
const MAX_ARCHIVED_WORKSPACE_PAGES = 3;
const MAX_ARCHIVED_AGENT_PAGES = 5;
const PAGE_SIZE = 200;
const MAX_SEARCH_TERMS = 6;
const MAX_TERMINALS_TO_SCAN = 40;
const TERMINAL_CAPTURE_TIMEOUT_MS = 1500;
const BATCH_CONCURRENCY = 4;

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

function maxIso(a: string | null | undefined, b: string | null | undefined): string {
  const left = a ?? "";
  const right = b ?? "";
  return left >= right ? left : right;
}

function toIsoString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value instanceof Date) return value.toISOString();
  return null;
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

export function createHandlers(pool: LocalDaemonPool, notifyArchivedChanged: () => void) {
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

  async function collectActiveWorkspaceIds(daemon: LocalDaemonClient): Promise<Set<string>> {
    const ids = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_ACTIVE_WORKSPACE_PAGES; page += 1) {
      const res = await daemon
        .fetchWorkspaces({ page: { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) } })
        .catch(() => null);
      if (!res || res.entries.length === 0) break;
      for (const ws of res.entries) ids.add(ws.id);
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
      cursor = res.pageInfo.nextCursor;
    }
    return ids;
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

    await pool.call(async (daemon) => {
      let workspaceId = input.workspaceId;
      if (!workspaceId) {
        const fetched = await daemon.fetchAgent(input.agentId).catch(() => null);
        workspaceId = fetched?.agent.workspaceId || undefined;
      }

      await daemon.deleteAgent(input.agentId);

      // If the session belonged to an actually archived workspace that now has no archived sessions left,
      // automatically delete (tombstone) the archived workspace; never touch active/label workspaces.
      if (workspaceId && !workspaceId.startsWith("cwd:")) {
        const activeWsIds = await collectActiveWorkspaceIds(daemon);
        if (!activeWsIds.has(workspaceId)) {
          const remainingArchived = await collectWorkspaceArchivedAgentIds(daemon, workspaceId);
          if (remainingArchived.size === 0) {
            await recordDeletedWorkspaceIds([workspaceId]);
            deletedWorkspace = true;
          }
        }
      }
    }, 30_000);

    notifyArchivedChanged();
    return { ok: true, deletedWorkspace };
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
        const activeWsIds = await collectActiveWorkspaceIds(daemon);
        if (!activeWsIds.has(input.workspaceId)) {
          await recordDeletedWorkspaceIds([input.workspaceId]);
        }
        return;
      }

      // Active workspace: kill terminals, permanently delete all active + archived sessions, remove from active, tombstone.
      await killWorkspaceTerminals(daemon, input.workspaceId);
      const [activeIds, archivedIds] = await Promise.all([
        collectWorkspaceActiveAgentIds(daemon, input.workspaceId),
        collectWorkspaceArchivedAgentIds(daemon, input.workspaceId),
      ]);
      deletedAgentCount = await deleteAgentIds(daemon, [...activeIds, ...archivedIds]);
      await daemon.archiveWorkspace(input.workspaceId, undefined, { force: true });
      await recordDeletedWorkspaceIds([input.workspaceId]);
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

  async function handleListArchived(): Promise<RpcOutput<typeof listArchivedRpc>> {
    const deletedWorkspaceIds = await readDeletedWorkspaceIds();
    return pool.call(async (daemon) => {
      const hostId = daemon.getLastServerInfoMessage()?.serverId ?? null;

      // 1. Active workspaces (paginated within Paseo's limit <= 200) + projects + active agent prompt timestamps.
      const projectsRes = await daemon.listProjects().catch(() => null);
      const projectMetaById = new Map<string, { name: string; rootPath: string }>();
      for (const proj of projectsRes?.projects ?? []) {
        projectMetaById.set(proj.projectId, {
          name: proj.projectDisplayName,
          rootPath: proj.projectRootPath,
        });
      }

      const activeAgentLastPromptAt: Record<string, string> = {};
      let activeAgentCursor: string | undefined;
      for (let page = 0; page < MAX_ARCHIVED_AGENT_PAGES; page += 1) {
        const res = await daemon
          .fetchAgents({
            filter: { includeBackground: false },
            page: { limit: PAGE_SIZE, ...(activeAgentCursor ? { cursor: activeAgentCursor } : {}) },
          })
          .catch(() => null);
        if (!res || res.entries.length === 0) break;
        for (const entry of res.entries) {
          const ag = entry.agent;
          if (ag.archivedAt || ag.background) continue;
          const promptAt = toIsoString(ag.lastUserMessageAt) ?? toIsoString(ag.createdAt);
          if (promptAt) activeAgentLastPromptAt[ag.id] = promptAt;
        }
        if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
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
          const projMeta = projectMetaById.get(ws.projectId);
          activeWorkspaceById.set(ws.id, {
            workspaceId: ws.id,
            projectId: ws.projectId,
            projectName:
              projMeta?.name ?? ws.projectDisplayName ?? fallbackProjectName(ws.workspaceDirectory),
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
          if (ws.projectId) allArchivedProjectIds.add(ws.projectId);
          if (archivedWorkspacesById.has(ws.workspaceId)) continue;
          if (deletedWorkspaceIds.has(ws.workspaceId)) continue;
          const projMeta = projectMetaById.get(ws.projectId);
          archivedWorkspacesById.set(ws.workspaceId, {
            workspaceId: ws.workspaceId,
            projectId: ws.projectId,
            projectName: projMeta?.name ?? ws.projectName,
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
          const createdAt = toIsoString(ag.createdAt) ?? archivedAt;
          const updatedAt = toIsoString(ag.updatedAt) ?? archivedAt;
          const lastUserAt = toIsoString(ag.lastUserMessageAt);
          // Prefer real prompt activity over updatedAt so archiving/renaming never inflates recency.
          const lastActivityAt = lastUserAt ?? createdAt;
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
            createdAt: activeWs.createdAt ?? (earliestCreated || null),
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

      // 5. Auto-delete (retroactively & live) any actually archived workspace left with 0 archived sessions,
      // and any actually archived project left with 0 active workspaces and 0 remaining archived workspaces.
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

        const activeProjectIds = new Set<string>();
        for (const ws of activeWorkspaceById.values()) {
          if (ws.projectId) activeProjectIds.add(ws.projectId);
        }
        const remainingArchivedProjectIds = new Set<string>();
        for (const ws of workspacesMap.values()) {
          if (ws.projectId) remainingArchivedProjectIds.add(ws.projectId);
        }

        for (const projectId of allArchivedProjectIds) {
          if (
            !projectId ||
            projectId.startsWith("cwd:") ||
            projectId.startsWith("__sidebarly_") ||
            activeProjectIds.has(projectId) ||
            remainingArchivedProjectIds.has(projectId)
          ) {
            continue;
          }
          if (projectMetaById.has(projectId)) {
            await daemon.removeProject(projectId).catch(() => {});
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

  async function handleGetNewTabMenu(): Promise<RpcOutput<typeof getNewTabMenuRpc>> {
    const home = resolvePaseoHome();

    const terminalProfiles: TerminalProfileItem[] = [];
    const enabledPluginIds = new Set<string>();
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
        plugins?: Record<string, { enabled?: unknown }>;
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
    let pillsMenu: PillsNewTabMenuRaw | null = null;
    try {
      const rawPills = await readFile(
        path.join(home, "plugin-settings", "pills", "pills.json"),
        "utf8",
      );
      const parsed = JSON.parse(rawPills) as {
        values?: { newTabMenu?: PillsNewTabMenuRaw };
        newTabMenu?: PillsNewTabMenuRaw;
      };
      pillsMenu = parsed.values?.newTabMenu ?? parsed.newTabMenu ?? null;
    } catch {
      pillsMenu = null;
    }

    const pillsActive = Boolean(pillsMenu && pillsMenu.enabled !== false);
    const hiddenSet = new Set<string>(
      pillsActive && Array.isArray(pillsMenu?.hiddenIds) ? pillsMenu.hiddenIds : [],
    );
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
    for (const item of knownItems) {
      if (typeof item.id !== "string" || !item.id.startsWith("tab:plugin:")) continue;
      if (seenIds.has(item.id)) continue;
      const rest = item.id.slice("tab:plugin:".length);
      const colonIdx = rest.indexOf(":");
      if (colonIdx <= 0 || colonIdx === rest.length - 1) continue;
      const pluginId = rest.slice(0, colonIdx);
      const panelSlug = rest.slice(colonIdx + 1);
      if (hasPluginConfigList && !enabledPluginIds.has(pluginId)) continue;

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

    const visible = pillsActive ? catalog.filter((item) => !hiddenSet.has(item.id)) : catalog;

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
    const cleanedArgs = (input.args ?? [])
      .map((arg) => arg.replace(/\{\{\{[^}]*\}\}\}/g, "").trim())
      .filter((arg) => arg.length > 0);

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
    handleDeleteWorkspace,
    handleDeleteProject,
    handleListArchived,
    handleSearchContent,
    handleGetNewTabMenu,
    handleLaunchTerminal,
  };
}
