import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const archivedSessionSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastActivityAt: z.string(),
  archivedAt: z.string(),
  parentAgentId: z.string().nullable(),
  cwd: z.string(),
});

export type ArchivedSessionItem = z.infer<typeof archivedSessionSchema>;

export const archivedWorkspaceSchema = z.object({
  workspaceId: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  projectRootPath: z.string(),
  directory: z.string(),
  name: z.string(),
  rawName: z.string(),
  branch: z.string().nullable(),
  isWorkspaceArchived: z.boolean(),
  archivedAt: z.string().nullable(),
  createdAt: z.string().nullable(),
  lastActivityAt: z.string(),
  sessions: z.array(archivedSessionSchema),
});

export type ArchivedWorkspaceItem = z.infer<typeof archivedWorkspaceSchema>;

export const listArchivedRpc = defineRpc({
  name: "sidebarly.archived.list",
  input: z.object({
    protectedWorkspaceIds: z.array(z.string()).optional(),
    pruneEmptyActive: z.boolean().optional(),
  }),
  output: z.object({
    hostId: z.string().nullable(),
    workspaces: z.array(archivedWorkspaceSchema),
    activeAgentLastPromptAt: z.record(z.string(), z.string()),
  }),
});

export const renameAgentRpc = defineRpc({
  name: "sidebarly.agent.rename",
  input: z.object({
    hostId: z.string(),
    agentId: z.string(),
    name: z.string().min(1).max(120),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const renameTerminalRpc = defineRpc({
  name: "sidebarly.terminal.rename",
  input: z.object({
    hostId: z.string(),
    terminalId: z.string(),
    title: z.string().min(1).max(120),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const renameWorkspaceRpc = defineRpc({
  name: "sidebarly.workspace.rename",
  input: z.object({
    hostId: z.string(),
    workspaceId: z.string(),
    title: z.string().max(120).nullable(),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const restoreWorkspaceRpc = defineRpc({
  name: "sidebarly.workspace.restore",
  input: z.object({
    hostId: z.string(),
    workspaceId: z.string(),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const unarchiveAgentRpc = defineRpc({
  name: "sidebarly.agent.unarchive",
  input: z.object({
    hostId: z.string(),
    agentId: z.string(),
    workspaceId: z.string(),
    isWorkspaceArchived: z.boolean(),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const unarchiveWorkspaceSessionsRpc = defineRpc({
  name: "sidebarly.workspace.unarchive_sessions",
  input: z.object({
    hostId: z.string(),
    workspaceId: z.string(),
    agentIds: z.array(z.string()).min(1),
  }),
  output: z.object({
    ok: z.literal(true),
    unarchivedCount: z.number(),
    failedCount: z.number(),
  }),
});

export const deleteAgentRpc = defineRpc({
  name: "sidebarly.agent.delete",
  input: z.object({
    hostId: z.string(),
    agentId: z.string(),
    workspaceId: z.string().optional(),
    protectedWorkspaceIds: z.array(z.string()).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    deletedWorkspace: z.boolean().optional(),
    archivedWorkspace: z.boolean().optional(),
    deletedProject: z.boolean().optional(),
  }),
});

export const pruneEmptyWorkspaceRpc = defineRpc({
  name: "sidebarly.workspace.prune_if_empty",
  input: z.object({
    hostId: z.string(),
    workspaceId: z.string(),
    protectedWorkspaceIds: z.array(z.string()).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    deletedWorkspace: z.boolean(),
    archivedWorkspace: z.boolean(),
    deletedProject: z.boolean(),
  }),
});

export const deleteWorkspaceRpc = defineRpc({
  name: "sidebarly.workspace.delete",
  input: z.object({
    hostId: z.string(),
    workspaceId: z.string(),
    mode: z.enum(["active", "archived-workspace", "archived-label"]),
  }),
  output: z.object({
    ok: z.literal(true),
    deletedAgentCount: z.number(),
  }),
});

export const deleteProjectRpc = defineRpc({
  name: "sidebarly.project.delete",
  input: z.object({
    hostId: z.string(),
    projectId: z.string(),
    mode: z.enum(["active", "archived"]),
    workspaces: z.array(
      z.object({
        workspaceId: z.string(),
        isWorkspaceArchived: z.boolean(),
      }),
    ),
  }),
  output: z.object({
    ok: z.literal(true),
    deletedAgentCount: z.number(),
    deletedWorkspaceCount: z.number(),
  }),
});

export const searchContentRpc = defineRpc({
  name: "sidebarly.search.content",
  input: z.object({
    query: z.string().min(1),
    includeArchived: z.boolean(),
    terminalIds: z.array(z.string()),
  }),
  output: z.object({
    agentIds: z.array(z.string()),
    terminalIds: z.array(z.string()),
  }),
});

export const chatSearchMatchSchema = z.object({
  seq: z.number(),
  messageId: z.string().nullable(),
  itemType: z.string(),
  occurrenceInMessage: z.number(),
  matchedText: z.string(),
  snippet: z.string(),
});

export type ChatSearchMatch = z.infer<typeof chatSearchMatchSchema>;

export const searchAgentMatchesRpc = defineRpc({
  name: "sidebarly.search.agent_matches",
  input: z.object({
    hostId: z.string(),
    agentId: z.string().min(1),
    query: z.string().min(1),
  }),
  output: z.object({
    totalMatches: z.number(),
    matches: z.array(chatSearchMatchSchema),
  }),
});

export const newTabMenuItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["builtin", "plugin", "history"]),
  panelId: z.string().nullable(),
  shortcut: z.string().nullable(),
  icon: z.string(),
});

export type NewTabMenuItem = z.infer<typeof newTabMenuItemSchema>;

export const terminalProfileItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  icon: z.string().nullable(),
});

export type TerminalProfileItem = z.infer<typeof terminalProfileItemSchema>;

export const getNewTabMenuRpc = defineRpc({
  name: "sidebarly.new_tab_menu.get",
  input: z.object({}),
  output: z.object({
    items: z.array(newTabMenuItemSchema),
    showHistorySeparator: z.boolean(),
    terminalProfiles: z.array(terminalProfileItemSchema),
    pillsApplied: z.boolean(),
  }),
});

export const launchTerminalRpc = defineRpc({
  name: "sidebarly.workspace.launch_terminal",
  input: z.object({
    hostId: z.string(),
    workspaceId: z.string(),
    directory: z.string().min(1),
    name: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    terminalId: z.string(),
  }),
});

export const draftSyncEventSchema = z.object({
  originClientId: z.string(),
  workspaceId: z.string(),
  action: z.enum(["open", "close"]),
  draftId: z.string().min(1),
  title: z.string().optional(),
});

export type DraftSyncEvent = z.infer<typeof draftSyncEventSchema>;

export const agentSyncEventSchema = z.object({
  action: z.enum(["added", "removed"]),
  workspaceId: z.string(),
  agentId: z.string().min(1),
  isSubagent: z.boolean().optional(),
  wasUnarchived: z.boolean().optional(),
});

export type AgentSyncEvent = z.infer<typeof agentSyncEventSchema>;

export const openDraftSnapshotSchema = z.object({
  workspaceId: z.string(),
  draftId: z.string().min(1),
  title: z.string().optional(),
});

export type OpenDraftSnapshot = z.infer<typeof openDraftSnapshotSchema>;

export const closedDraftSnapshotSchema = z.object({
  workspaceId: z.string(),
  draftId: z.string().min(1),
});

export type ClosedDraftSnapshot = z.infer<typeof closedDraftSnapshotSchema>;

export const browserTabSnapshotSchema = z.object({
  browserId: z.string().min(1),
  workspaceId: z.string().min(1),
  tabId: z.string().optional(),
  url: z.string(),
  title: z.string(),
  customTitle: z.string().optional(),
  isActive: z.boolean().optional(),
  isLoading: z.boolean().optional(),
  canGoBack: z.boolean().optional(),
  canGoForward: z.boolean().optional(),
});

export type BrowserTabSnapshot = z.infer<typeof browserTabSnapshotSchema>;

export const browserCommandInputSchema = z.discriminatedUnion("command", [
  z.object({ command: z.literal("list_tabs") }),
  z.object({
    command: z.literal("new_tab"),
    workspaceId: z.string().min(1),
    url: z.string().optional(),
  }),
  z.object({
    command: z.literal("close_tab"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
  }),
  z.object({
    command: z.literal("navigate"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
    url: z.string().min(1),
  }),
  z.object({
    command: z.literal("back"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
  }),
  z.object({
    command: z.literal("forward"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
  }),
  z.object({
    command: z.literal("reload"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
  }),
  z.object({
    command: z.literal("screenshot"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
  }),
  z.object({
    command: z.literal("tap"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
    nx: z.number().min(0).max(1),
    ny: z.number().min(0).max(1),
  }),
  z.object({
    command: z.literal("scroll"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
    deltaX: z.number(),
    deltaY: z.number(),
  }),
  z.object({
    command: z.literal("type"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
    text: z.string(),
  }),
  z.object({
    command: z.literal("keypress"),
    workspaceId: z.string().optional(),
    browserId: z.string().min(1),
    key: z.string().min(1),
  }),
]);

export type BrowserCommandInput = z.infer<typeof browserCommandInputSchema>;

export const browserCommandResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  browserId: z.string().optional(),
  workspaceId: z.string().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  customTitle: z.string().nullable().optional(),
  isLoading: z.boolean().optional(),
  canGoBack: z.boolean().optional(),
  canGoForward: z.boolean().optional(),
  tabs: z.array(browserTabSnapshotSchema).optional(),
  mimeType: z.string().optional(),
  dataBase64: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  editable: z.boolean().optional(),
});

export type BrowserCommandResult = z.infer<typeof browserCommandResultSchema>;

export const renameBrowserRpc = defineRpc({
  name: "sidebarly.browser.rename",
  input: z.object({
    browserId: z.string().min(1),
    title: z.string().max(120).nullable(),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const syncBrowserTabsRpc = defineRpc({
  name: "sidebarly.browser.sync",
  input: z.object({
    clientId: z.string().min(1),
    tabs: z.array(browserTabSnapshotSchema),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const browserRemoteCommandRpc = defineRpc({
  name: "sidebarly.browser.command",
  input: browserCommandInputSchema,
  output: browserCommandResultSchema,
});

export const browserHostCommandResultRpc = defineRpc({
  name: "sidebarly.browser.command_result",
  input: z.object({
    requestId: z.string().min(1),
    result: browserCommandResultSchema,
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const browserHostCommandSub = defineSubscription({
  name: "sidebarly.browser.host_commands",
  input: z.object({
    clientId: z.string().min(1),
  }),
  event: z.object({
    requestId: z.string().min(1),
    payload: browserCommandInputSchema,
  }),
});

export const syncDraftTabRpc = defineRpc({
  name: "sidebarly.draft.sync",
  input: z.object({
    clientId: z.string().min(1),
    workspaceId: z.string().min(1),
    action: z.enum(["open", "close"]),
    draftId: z.string().min(1),
    title: z.string().optional(),
  }),
  output: z.object({ ok: z.literal(true) }),
});

export const archivedChangedSub = defineSubscription({
  name: "sidebarly.archived.changed",
  input: z.object({}),
  event: z.object({
    rev: z.number(),
    promptUpdates: z.record(z.string(), z.string()).optional(),
    draftEvent: draftSyncEventSchema.optional(),
    agentEvent: agentSyncEventSchema.optional(),
    activeAgentIdsSnapshot: z.array(z.string()).optional(),
    openDraftsSnapshot: z.array(openDraftSnapshotSchema).optional(),
    closedDraftsSnapshot: z.array(closedDraftSnapshotSchema).optional(),
    browserTabsSnapshot: z.array(browserTabSnapshotSchema).optional(),
    browserHostOnline: z.boolean().optional(),
  }),
});
