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
});

export type AgentSyncEvent = z.infer<typeof agentSyncEventSchema>;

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
  }),
});
