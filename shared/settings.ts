import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const sortModeValues = ["recent", "name", "created"] as const;
export type SortMode = (typeof sortModeValues)[number];

export const searchScopeValues = ["title", "content"] as const;
export type SearchScope = (typeof searchScopeValues)[number];

export const densityValues = ["compact", "standard", "relaxed"] as const;
export type SidebarDensity = (typeof densityValues)[number];

export const manualTabPinSchema = z.object({
  index: z.number().int().min(0),
  pinnedAt: z.number(),
});

export type ManualTabPin = z.infer<typeof manualTabPinSchema>;
export type WorkspaceManualTabPins = Readonly<Record<string, ManualTabPin>>;

export const sidebarlySettingsSchema = z.object({
  collapsedProjects: z.array(z.string()).default([]),
  collapsedWorkspaces: z.array(z.string()).default([]),
  archivedSectionCollapsed: z.boolean().default(false),
  collapsedArchivedProjects: z.array(z.string()).default([]),
  collapsedArchivedWorkspaces: z.array(z.string()).default([]),
  hiddenProjects: z.array(z.string()).default([]),
  manualTabPins: z
    .record(z.string(), z.record(z.string(), manualTabPinSchema))
    .default({}),
  projectSort: z.enum(sortModeValues).default("recent"),
  workspaceSort: z.enum(sortModeValues).default("recent"),
  sessionSort: z.enum(sortModeValues).default("created"),
  searchIncludeArchived: z.boolean().default(false),
  searchScope: z.enum(searchScopeValues).default("title"),
  showSearchBar: z.boolean().default(true),
  showPinnedSection: z.boolean().default(true),
  showClosedSessions: z.boolean().default(true),
  dimClosedSessions: z.boolean().default(true),
  showEmptyProjects: z.boolean().default(false),
  showBranchBadges: z.boolean().default(true),
  showDiffStats: z.boolean().default(true),
  showScripts: z.boolean().default(true),
  density: z.enum(densityValues).default("standard"),
});

export type SidebarlySettings = z.infer<typeof sidebarlySettingsSchema>;

export const DEFAULT_SIDEBARLY_SETTINGS: SidebarlySettings = sidebarlySettingsSchema.parse({});

export const sidebarlySettings = defineSettings({
  id: "sidebar",
  scope: "device",
  version: 4,
  schema: sidebarlySettingsSchema,
  migrate(raw) {
    if (!raw || typeof raw !== "object") return {};
    return sidebarlySettingsSchema.parse(raw);
  },
});
