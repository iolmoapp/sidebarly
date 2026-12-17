import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useProject,
  useProjects,
  type PluginSurfaceProps,
  type ProjectRef,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsSwitch, Shortcut, useToast } from "@getpaseo/plugin/client/ui";
import {
  parseSortMode,
  toggleSortMode,
  type SearchScope,
  type SidebarDensity,
  type SortField,
  type SortMode,
} from "../shared/settings";
import { FOCUS_SEARCH_ACTION_ID } from "./sidebar-view";
import { buildPalette, type SidebarPalette } from "./theme";
import { useSidebarlyPrefs } from "./use-prefs";
import { useSidebarlyHost } from "./workspace-layout";

export const SIDEBARLY_VIEW_ID = "sidebarly";

const NOOP_SUBSCRIBE = () => () => {};

const SORT_FIELDS: readonly { field: SortField; label: string }[] = [
  { field: "temporal", label: "Temporal" },
  { field: "alpha", label: "Alphabetical" },
];

const DENSITY_OPTIONS: readonly { value: SidebarDensity; label: string }[] = [
  { value: "compact", label: "Compact" },
  { value: "standard", label: "Standard" },
  { value: "relaxed", label: "Relaxed" },
];

const SEARCH_SCOPE_OPTIONS: readonly { value: SearchScope; label: string }[] = [
  { value: "title", label: "Title only" },
  { value: "content", label: "Title + chat & terminals" },
];

function CardSection({
  title,
  subtitle,
  right,
  p,
  children,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  p: SidebarPalette;
  children: ReactNode;
}) {
  return (
    <View style={{ gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 2,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: p.foreground, fontSize: 13.5, fontWeight: "600" }}>{title}</Text>
          {subtitle ? (
            <Text style={{ color: p.foregroundMuted, fontSize: 12 }}>{subtitle}</Text>
          ) : null}
        </View>
        {right}
      </View>
      <View
        style={{
          backgroundColor: p.surface1,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: p.border,
          overflow: "hidden",
        }}
      >
        {children}
      </View>
    </View>
  );
}

function CardDivider({ p }: { p: SidebarPalette }) {
  return <View style={{ height: 1, backgroundColor: p.border }} />;
}

function ToggleRow({
  label,
  hint,
  value,
  disabled = false,
  onValueChange,
}: {
  label: string;
  hint?: string;
  value: boolean;
  disabled?: boolean;
  p: SidebarPalette;
  onValueChange(next: boolean): void;
}) {
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 2, opacity: disabled ? 0.5 : 1 }}>
      <SettingsSwitch
        label={label}
        hint={hint}
        value={value}
        disabled={disabled}
        onValueChange={onValueChange}
      />
    </View>
  );
}

function SortToggleRow({
  label,
  hint,
  value,
  p,
  onChange,
}: {
  label: string;
  hint?: string;
  value: SortMode;
  p: SidebarPalette;
  onChange(next: SortMode): void;
}) {
  const parsed = parseSortMode(value);
  const arrowIcon = parsed.arrow === "down" ? "ArrowDown" : "ArrowUp";
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 11, gap: 8 }}>
      <View style={{ gap: 2 }}>
        <Text style={{ color: p.foreground, fontSize: 13.5, fontWeight: "500" }}>{label}</Text>
        {hint ? (
          <Text style={{ color: p.foregroundMuted, fontSize: 12, lineHeight: 16 }}>{hint}</Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {SORT_FIELDS.map((opt) => {
          const active = parsed.field === opt.field;
          return (
            <Pressable
              key={opt.field}
              accessibilityRole="button"
              onPress={() => onChange(toggleSortMode(value, opt.field))}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 11,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: active ? p.foreground : p.border,
                backgroundColor: active
                  ? p.activeFill
                  : pressed
                    ? p.pressed
                    : p.surface0,
              })}
            >
              <Text
                style={{
                  color: active ? p.foreground : p.foregroundMuted,
                  fontSize: 12.5,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {opt.label}
              </Text>
              {active ? <Icon name={arrowIcon} size={13} color={p.foreground} /> : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function SegmentedRow<Value extends string>({
  label,
  hint,
  value,
  options,
  p,
  onChange,
}: {
  label: string;
  hint?: string;
  value: Value;
  options: readonly { value: Value; label: string }[];
  p: SidebarPalette;
  onChange(next: Value): void;
}) {
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 11, gap: 8 }}>
      <View style={{ gap: 2 }}>
        <Text style={{ color: p.foreground, fontSize: 13.5, fontWeight: "500" }}>{label}</Text>
        {hint ? (
          <Text style={{ color: p.foregroundMuted, fontSize: 12, lineHeight: 16 }}>{hint}</Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              onPress={() => onChange(opt.value)}
              style={({ pressed }) => ({
                paddingHorizontal: 11,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: active ? p.foreground : p.border,
                backgroundColor: active
                  ? p.activeFill
                  : pressed
                    ? p.pressed
                    : p.surface0,
              })}
            >
              <Text
                style={{
                  color: active ? p.foreground : p.foregroundMuted,
                  fontSize: 12.5,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function HiddenProjectRow({
  projectRef,
  projectKey,
  onRestore,
  p,
}: {
  projectRef: ProjectRef | null;
  projectKey: string;
  onRestore(): void;
  p: SidebarPalette;
}) {
  return projectRef ? (
    <HiddenResolvedProjectRow projectRef={projectRef} onRestore={onRestore} p={p} />
  ) : (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 10,
      }}
    >
      <Text style={{ flex: 1, color: p.foreground, fontSize: 13 }}>
        {projectKey === "__sidebarly_ungrouped__" ? "Other" : projectKey}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={onRestore}
        style={{
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: p.border,
          backgroundColor: p.surface2,
        }}
      >
        <Text style={{ color: p.foreground, fontSize: 12, fontWeight: "500" }}>Show</Text>
      </Pressable>
    </View>
  );
}

function HiddenResolvedProjectRow({
  projectRef,
  onRestore,
  p,
}: {
  projectRef: ProjectRef;
  onRestore(): void;
  p: SidebarPalette;
}) {
  const project = useProject(projectRef);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 10,
      }}
    >
      <View style={{ flex: 1, gap: 1 }}>
        <Text style={{ color: p.foreground, fontSize: 13.5, fontWeight: "500" }}>
          {project?.displayName ?? projectRef.id}
        </Text>
        {project?.rootPath ? (
          <Text numberOfLines={1} style={{ color: p.foregroundMuted, fontSize: 11.5 }}>
            {project.rootPath}
          </Text>
        ) : null}
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={onRestore}
        style={{
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: p.border,
          backgroundColor: p.surface2,
        }}
      >
        <Text style={{ color: p.foreground, fontSize: 12, fontWeight: "500" }}>Show</Text>
      </Pressable>
    </View>
  );
}

export function SidebarlySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { settings, saving, saveError, update, reset } = useSidebarlyPrefs();
  const { sidebarView } = useSidebarlyHost();
  const toast = useToast();
  const p = useMemo(() => buildPalette(theme), [theme]);

  const allProjects = useProjects();
  const projectRefByKey = useMemo(() => {
    const map = new Map<string, ProjectRef>();
    for (const ref of allProjects) map.set(ref.key, ref);
    return map;
  }, [allProjects]);

  const subscribeView = useCallback(
    (cb: () => void) => (sidebarView ? sidebarView.subscribe(cb) : NOOP_SUBSCRIBE()),
    [sidebarView],
  );
  const readActive = useCallback(
    () => (sidebarView ? sidebarView.isActive(SIDEBARLY_VIEW_ID) : false),
    [sidebarView],
  );
  const isViewActive = useSyncExternalStore(subscribeView, readActive, readActive);

  const handleToggleActiveView = useCallback(async () => {
    if (!sidebarView) return;
    try {
      if (isViewActive) {
        await sidebarView.selectDefault();
        toast.show("Switched back to Paseo default sidebar");
      } else {
        await sidebarView.select(SIDEBARLY_VIEW_ID);
        toast.show("Sidebarly is now your active sidebar");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not switch sidebar view");
    }
  }, [sidebarView, isViewActive, toast]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: p.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 14 : 24,
        gap: 22,
        maxWidth: 780,
        alignSelf: "center",
        width: "100%",
      }}
    >
      {sidebarView ? (
        <CardSection title="Active sidebar" p={p}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingHorizontal: 14,
              paddingVertical: 12,
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: p.foreground, fontSize: 13.5, fontWeight: "500" }}>
                {isViewActive ? "Sidebarly is active" : "Sidebarly is not selected"}
              </Text>
              <Text style={{ color: p.foregroundMuted, fontSize: 12 }}>
                Projects → collapsible Workspaces → nested Sessions & Terminals.
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => void handleToggleActiveView()}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 8,
                backgroundColor: isViewActive ? p.surface2 : p.accent,
                borderWidth: isViewActive ? 1 : 0,
                borderColor: p.border,
                opacity: pressed ? 0.8 : 1,
              })}
            >
              <Icon
                name={isViewActive ? "RotateCcw" : "Check"}
                size={13}
                color={isViewActive ? p.foreground : p.accentForeground}
              />
              <Text
                style={{
                  color: isViewActive ? p.foreground : p.accentForeground,
                  fontSize: 12.5,
                  fontWeight: "600",
                }}
              >
                {isViewActive ? "Use default sidebar" : "Use Sidebarly"}
              </Text>
            </Pressable>
          </View>
        </CardSection>
      ) : null}

      <CardSection title="Search" p={p}>
        <ToggleRow
          label="Show search bar"
          hint="Display the filter bar and quick sort menu at the top of the sidebar."
          value={settings.showSearchBar}
          p={p}
          onValueChange={(showSearchBar) => update((cur) => ({ ...cur, showSearchBar }))}
        />
        <CardDivider p={p} />
        <SegmentedRow<SearchScope>
          label="Search scope"
          hint="Title only matches session titles and hides terminals. Title + chat & terminals searches every word in chats and open terminals."
          value={settings.searchScope}
          options={SEARCH_SCOPE_OPTIONS}
          p={p}
          onChange={(searchScope) => update((cur) => ({ ...cur, searchScope }))}
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Include archived in search"
          hint="Keep the Archived section visible and filtered while searching. Off hides archived results during search."
          value={settings.searchIncludeArchived}
          p={p}
          onValueChange={(searchIncludeArchived) =>
            update((cur) => ({ ...cur, searchIncludeArchived }))
          }
        />
        <CardDivider p={p} />
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 14,
            paddingVertical: 11,
            gap: 12,
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: p.foreground, fontSize: 13.5, fontWeight: "500" }}>
              Focus search shortcut
            </Text>
            <Text style={{ color: p.foregroundMuted, fontSize: 12 }}>
              Change this shortcut in Paseo Settings → Shortcuts.
            </Text>
          </View>
          <Shortcut action={FOCUS_SEARCH_ACTION_ID} />
        </View>
      </CardSection>

      <CardSection
        title="Ordering"
        subtitle="Applies identically to both active projects and the Archived section."
        p={p}
      >
        <SortToggleRow
          label="Projects"
          value={settings.projectSort}
          p={p}
          onChange={(projectSort) => update((cur) => ({ ...cur, projectSort }))}
        />
        <CardDivider p={p} />
        <SortToggleRow
          label="Workspaces"
          hint="Pinned workspaces always appear first inside their project."
          value={settings.workspaceSort}
          p={p}
          onChange={(workspaceSort) => update((cur) => ({ ...cur, workspaceSort }))}
        />
        <CardDivider p={p} />
        <SortToggleRow
          label="Tabs"
          hint="Synchronizes session and terminal order between the top tab bar and the sidebar. Other tabs stay where placed."
          value={settings.sessionSort}
          p={p}
          onChange={(sessionSort) => update((cur) => ({ ...cur, sessionSort }))}
        />
      </CardSection>

      <CardSection title="Layout & display" p={p}>
        <SegmentedRow<SidebarDensity>
          label="Row density"
          value={settings.density}
          options={DENSITY_OPTIONS}
          p={p}
          onChange={(density) => update((cur) => ({ ...cur, density }))}
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Show Pinned section"
          hint="Keep pinned workspaces in a collapsible group at the top."
          value={settings.showPinnedSection}
          p={p}
          onValueChange={(showPinnedSection) =>
            update((cur) => ({ ...cur, showPinnedSection }))
          }
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Show closed sessions"
          hint="Keep closed sessions visible inside their workspace."
          value={settings.showClosedSessions}
          p={p}
          onValueChange={(showClosedSessions) =>
            update((cur) => ({ ...cur, showClosedSessions }))
          }
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Dim closed sessions"
          hint="Use muted text for sessions whose provider process is closed."
          value={settings.dimClosedSessions}
          disabled={!settings.showClosedSessions}
          p={p}
          onValueChange={(dimClosedSessions) =>
            update((cur) => ({ ...cur, dimClosedSessions }))
          }
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Show workspace scripts"
          hint="List running workspace scripts alongside open terminals."
          value={settings.showScripts}
          p={p}
          onValueChange={(showScripts) => update((cur) => ({ ...cur, showScripts }))}
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Show branch badges"
          hint="Display worktree or branch names inline on workspace rows."
          value={settings.showBranchBadges}
          p={p}
          onValueChange={(showBranchBadges) => update((cur) => ({ ...cur, showBranchBadges }))}
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Show diff stats"
          hint="Display +additions / -deletions on workspace rows."
          value={settings.showDiffStats}
          p={p}
          onValueChange={(showDiffStats) => update((cur) => ({ ...cur, showDiffStats }))}
        />
        <CardDivider p={p} />
        <ToggleRow
          label="Show empty projects"
          hint="Display projects that currently have no workspaces."
          value={settings.showEmptyProjects}
          p={p}
          onValueChange={(showEmptyProjects) =>
            update((cur) => ({ ...cur, showEmptyProjects }))
          }
        />
      </CardSection>

      {settings.hiddenProjects.length > 0 ? (
        <CardSection
          title="Hidden projects"
          right={
            <Pressable
              accessibilityRole="button"
              onPress={() => update((cur) => ({ ...cur, hiddenProjects: [] }))}
            >
              <Text style={{ color: p.accent, fontSize: 12.5, fontWeight: "500" }}>
                Show all
              </Text>
            </Pressable>
          }
          p={p}
        >
          {settings.hiddenProjects.map((projectKey, idx) => (
            <View key={projectKey}>
              {idx > 0 ? <CardDivider p={p} /> : null}
              <HiddenProjectRow
                projectKey={projectKey}
                projectRef={projectRefByKey.get(projectKey) ?? null}
                p={p}
                onRestore={() =>
                  update((cur) => ({
                    ...cur,
                    hiddenProjects: cur.hiddenProjects.filter((k) => k !== projectKey),
                  }))
                }
              />
            </View>
          ))}
        </CardSection>
      ) : null}

      <CardSection title="Reset" p={p}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingHorizontal: 14,
            paddingVertical: 12,
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: p.foreground, fontSize: 13.5, fontWeight: "500" }}>
              Restore defaults
            </Text>
            <Text style={{ color: p.foregroundMuted, fontSize: 12 }}>
              Clears collapsed states, hidden projects, pinned items, and display preferences on
              this device.
            </Text>
            {saveError ? (
              <Text style={{ color: p.statusDanger, fontSize: 12, marginTop: 2 }}>{saveError}</Text>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            onPress={() => {
              void reset().then((ok) => {
                if (ok) toast.show("Sidebarly settings reset");
              });
            }}
            style={({ pressed }) => ({
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: p.border,
              backgroundColor: pressed ? p.pressed : p.surface2,
              opacity: saving ? 0.5 : 1,
            })}
          >
            <Text style={{ color: p.foreground, fontSize: 12.5, fontWeight: "500" }}>Reset</Text>
          </Pressable>
        </View>
      </CardSection>

      <View style={{ height: 16 }} />
    </ScrollView>
  );
}
