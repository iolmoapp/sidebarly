import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const sortModeValues = [
  "temporal-desc", // Temporal ↓ : recent to older
  "temporal-asc", // Temporal ↑ : older to recent
  "alpha-asc", // Alphabetical ↓ : A to Z
  "alpha-desc", // Alphabetical ↑ : Z to A
] as const;
export type SortMode = (typeof sortModeValues)[number];
export type SortField = "temporal" | "alpha";
export type SortArrow = "down" | "up";

export function normalizeSortMode(raw: unknown, fallback: SortMode): SortMode {
  if (raw === "temporal-desc" || raw === "temporal-asc" || raw === "alpha-asc" || raw === "alpha-desc") {
    return raw;
  }
  if (raw === "recent") return "temporal-desc";
  if (raw === "created") return "temporal-asc";
  if (raw === "name") return "alpha-asc";
  return fallback;
}

export function parseSortMode(mode: SortMode): { field: SortField; arrow: SortArrow } {
  switch (mode) {
    case "temporal-desc":
      return { field: "temporal", arrow: "down" };
    case "temporal-asc":
      return { field: "temporal", arrow: "up" };
    case "alpha-asc":
      return { field: "alpha", arrow: "down" };
    case "alpha-desc":
      return { field: "alpha", arrow: "up" };
  }
}

/**
 * First click on an unselected field selects it with a downward arrow (A->Z or recent->older).
 * Clicking the already-selected field flips its arrow (Z->A or older->recent).
 */
export function toggleSortMode(current: SortMode, clickedField: SortField): SortMode {
  if (clickedField === "temporal") {
    return current === "temporal-desc" ? "temporal-asc" : "temporal-desc";
  }
  return current === "alpha-asc" ? "alpha-desc" : "alpha-asc";
}

function sortModeField(defaultValue: SortMode) {
  return z
    .preprocess((val) => normalizeSortMode(val, defaultValue), z.enum(sortModeValues))
    .default(defaultValue);
}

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
  manualWorkspacePins: z
    .record(z.string(), z.record(z.string(), manualTabPinSchema))
    .default({}),
  manualProjectPins: z.record(z.string(), manualTabPinSchema).default({}),
  projectSort: sortModeField("temporal-desc"),
  workspaceSort: sortModeField("temporal-desc"),
  sessionSort: sortModeField("temporal-asc"),
  searchIncludeArchived: z.boolean().default(false),
  searchScope: z.enum(searchScopeValues).default("title"),
  showSearchBar: z.boolean().default(true),
  showPinnedSection: z.boolean().default(true),
  showClosedSessions: z.boolean().default(true),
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
  version: 8,
  schema: sidebarlySettingsSchema,
  migrate(raw) {
    if (!raw || typeof raw !== "object") return {};
    return sidebarlySettingsSchema.parse(raw);
  },
});
