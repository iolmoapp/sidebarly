import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Platform, Pressable, Text, View } from "react-native";
import {
  useAgent,
  useProject,
  useTerminal,
  useWorkspace,
  type AgentRef,
  type ProjectRef,
  type TerminalRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import type { WorkspaceIndicator } from "@getpaseo/plugin";
import { Icon, ProjectIcon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import type { SidebarHostBadge } from "./host-appearance";
import type { SidebarGeometry, SidebarPalette } from "./theme";
import { webContextMenuProps, webNoDragProps } from "./web";

export function DropIndicator({
  depth,
  g,
  p,
}: {
  depth: number;
  g: SidebarGeometry;
  p: SidebarPalette;
}) {
  const left = depth === 0 ? 10 : g.railBaseX + depth * g.indentStep - 12;
  return (
    <View
      pointerEvents="none"
      style={{
        position: "relative",
        height: 0,
        zIndex: 20,
      }}
    >
      <View
        style={{
          position: "absolute",
          left,
          right: 10,
          top: -1,
          height: 2,
          borderRadius: 1,
          backgroundColor: p.accent,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: left - 3,
          top: -3,
          width: 6,
          height: 6,
          borderRadius: 3,
          backgroundColor: p.accent,
        }}
      />
    </View>
  );
}

export type RowUrgency =
  | "permission"
  | "error"
  | "running"
  | "waiting"
  | "attention"
  | "idle"
  | "closed"
  | "none";

export function urgencyRank(u: RowUrgency): number {
  switch (u) {
    case "permission":
      return 6;
    case "error":
      return 5;
    case "running":
      return 4;
    case "waiting":
      return 3;
    case "attention":
      return 2;
    case "idle":
      return 1;
    case "closed":
      return 0;
    case "none":
      return -1;
  }
}

export function workspaceIndicatorToUrgency(indicator: WorkspaceIndicator): RowUrgency {
  switch (indicator) {
    case "needs_input":
      return "permission";
    case "failed":
      return "error";
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "attention":
      return "attention";
    case "done":
      return "none";
  }
}

const RunningDot = memo(function RunningDot({ p }: { p: SidebarPalette }) {
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 1100,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== "web",
      }),
    );
    loop.start();
    return () => {
      loop.stop();
      spin.setValue(0);
    };
  }, [spin]);

  const rotate = spin.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  const ringTrack = p.isDark ? "rgba(92,170,246,0.28)" : "rgba(38,138,224,0.24)";

  return (
    <View
      style={{
        width: 14,
        height: 14,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Animated.View
        pointerEvents="none"
        style={{
          position: "absolute",
          width: 14,
          height: 14,
          borderRadius: 7,
          borderWidth: 1.5,
          borderColor: ringTrack,
          borderTopColor: p.statusRunning,
          transform: [{ rotate }],
        }}
      />
      <View
        style={{
          width: 7,
          height: 7,
          borderRadius: 3.5,
          backgroundColor: p.statusRunning,
        }}
      />
    </View>
  );
});

export function StatusDot({
  urgency,
  p,
}: {
  urgency: RowUrgency;
  p: SidebarPalette;
}) {
  if (urgency === "none") return null;

  if (urgency === "running" || urgency === "waiting") {
    return <RunningDot p={p} />;
  }

  if (urgency === "attention") {
    return (
      <View
        style={{
          width: 14,
          height: 14,
          borderRadius: 7,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: p.isDark ? "rgba(63,195,128,0.22)" : "rgba(34,160,96,0.18)",
        }}
      >
        <View
          style={{
            width: 7,
            height: 7,
            borderRadius: 3.5,
            backgroundColor: p.statusSuccess,
          }}
        />
      </View>
    );
  }

  let color = p.dotIdle;
  let size = 6;
  if (urgency === "permission") {
    color = p.statusWarning;
    size = 7;
  } else if (urgency === "error") {
    color = p.statusDanger;
    size = 7;
  } else if (urgency === "closed") {
    color = p.dotClosed;
    size = 5;
  }

  return (
    <View
      style={{
        width: 12,
        height: 12,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

function TreeGuides({
  depth,
  g,
  p,
}: {
  depth: number;
  g: SidebarGeometry;
  p: SidebarPalette;
}) {
  if (depth <= 0) return null;
  const lines: ReactNode[] = [];
  for (let col = 0; col < depth; col += 1) {
    const x = g.railBaseX + col * g.indentStep;
    lines.push(
      <View
        key={col}
        pointerEvents="none"
        style={{
          position: "absolute",
          left: x,
          top: -g.rowGap,
          bottom: -g.rowGap,
          width: 1,
          backgroundColor: p.guide,
        }}
      />,
    );
  }
  return <>{lines}</>;
}

function ActionIconButton({
  icon,
  label,
  onPress,
  onHoverChange,
  p,
  size = 13,
  danger = false,
  active = false,
}: {
  icon: string;
  label: string;
  onPress(): void;
  onHoverChange?: (hovered: boolean) => void;
  p: SidebarPalette;
  size?: number;
  danger?: boolean;
  active?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      {...webNoDragProps()}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={3}
      onHoverIn={() => {
        setHovered(true);
        onHoverChange?.(true);
      }}
      onHoverOut={() => {
        setHovered(false);
        onHoverChange?.(false);
      }}
      onPress={(e) => {
        e.stopPropagation?.();
        onPress();
      }}
      style={({ pressed }) => ({
        width: 22,
        height: 22,
        borderRadius: 5,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? p.pressed : hovered ? p.hover : "transparent",
      })}
    >
      <Icon
        name={icon}
        size={size}
        color={
          danger && hovered
            ? p.statusDanger
            : active || hovered
              ? p.foreground
              : p.foregroundMuted
        }
      />
    </Pressable>
  );
}

function ManualPinButton({
  itemLabel,
  onUnpin,
  onHoverChange,
  p,
}: {
  itemLabel: string;
  onUnpin(): void;
  onHoverChange?: (hovered: boolean) => void;
  p: SidebarPalette;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      {...webNoDragProps()}
      accessibilityRole="button"
      accessibilityLabel={`Unpin ${itemLabel} and restore sort order`}
      hitSlop={4}
      onHoverIn={() => {
        setHovered(true);
        onHoverChange?.(true);
      }}
      onHoverOut={() => {
        setHovered(false);
        onHoverChange?.(false);
      }}
      onPress={(e) => {
        e.stopPropagation?.();
        onUnpin();
      }}
      style={({ pressed }) => ({
        width: 22,
        height: 22,
        borderRadius: 5,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? p.pressed : hovered ? p.hover : "transparent",
      })}
    >
      <Icon
        name={hovered ? "PinOff" : "Pin"}
        size={12.5}
        color={hovered ? p.foreground : p.foregroundMuted}
      />
    </Pressable>
  );
}

function RowHoverButtons({
  itemLabel,
  onRename,
  onCopyId,
  onArchive,
  onDelete,
  onButtonHoverChange,
  archiveLabel,
  archiveIcon = "Archive",
  archiveDanger = false,
  deleteLabel,
  p,
}: {
  itemLabel: string;
  onRename?: () => void;
  onCopyId?: () => void;
  onArchive?: () => void;
  onDelete?: () => void;
  onButtonHoverChange?: (id: string, hovered: boolean) => void;
  archiveLabel?: string;
  archiveIcon?: string;
  archiveDanger?: boolean;
  deleteLabel?: string;
  p: SidebarPalette;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 1 }}>
      {onRename ? (
        <ActionIconButton
          icon="Pencil"
          label={`Rename ${itemLabel}`}
          onPress={onRename}
          onHoverChange={
            onButtonHoverChange ? (h) => onButtonHoverChange("rename", h) : undefined
          }
          p={p}
          size={12.5}
        />
      ) : null}
      {onCopyId ? (
        <ActionIconButton
          icon="Copy"
          label={`Copy ID of ${itemLabel}`}
          onPress={onCopyId}
          onHoverChange={
            onButtonHoverChange ? (h) => onButtonHoverChange("copy-id", h) : undefined
          }
          p={p}
          size={12.5}
        />
      ) : null}
      {onArchive ? (
        <ActionIconButton
          icon={archiveIcon}
          label={archiveLabel ?? `Archive ${itemLabel}`}
          onPress={onArchive}
          onHoverChange={
            onButtonHoverChange ? (h) => onButtonHoverChange("archive", h) : undefined
          }
          p={p}
          size={12.5}
          danger={archiveDanger}
        />
      ) : null}
      {onDelete ? (
        <ActionIconButton
          icon="Trash2"
          label={deleteLabel ?? `Delete ${itemLabel}`}
          onPress={onDelete}
          onHoverChange={
            onButtonHoverChange ? (h) => onButtonHoverChange("delete", h) : undefined
          }
          p={p}
          size={12.5}
          danger
        />
      ) : null}
    </View>
  );
}

function WorkspaceHoverButtons({
  itemLabel,
  isPinned = false,
  onTogglePin,
  onRename,
  onCopyPath,
  onArchiveOrRestore,
  onDelete,
  archiveIcon,
  archiveLabel,
  archiveDanger,
  deleteLabel,
  onButtonHoverChange,
  p,
}: {
  itemLabel: string;
  isPinned?: boolean;
  onTogglePin?: () => void;
  onRename?: () => void;
  onCopyPath?: () => void;
  onArchiveOrRestore?: () => void;
  onDelete?: () => void;
  archiveIcon: string;
  archiveLabel: string;
  archiveDanger: boolean;
  deleteLabel?: string;
  onButtonHoverChange: (id: string, hovered: boolean) => void;
  p: SidebarPalette;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 1 }}>
      {onTogglePin ? (
        <ActionIconButton
          icon={isPinned ? "PinOff" : "Pin"}
          label={isPinned ? `Unpin ${itemLabel}` : `Pin ${itemLabel}`}
          onPress={onTogglePin}
          onHoverChange={(h) => onButtonHoverChange("pin", h)}
          p={p}
          size={12.5}
          active={isPinned}
        />
      ) : null}
      {onRename ? (
        <ActionIconButton
          icon="Pencil"
          label={`Rename ${itemLabel}`}
          onPress={onRename}
          onHoverChange={(h) => onButtonHoverChange("rename", h)}
          p={p}
          size={12.5}
        />
      ) : null}
      {onCopyPath ? (
        <ActionIconButton
          icon="Copy"
          label={`Copy path of ${itemLabel}`}
          onPress={onCopyPath}
          onHoverChange={(h) => onButtonHoverChange("copy-path", h)}
          p={p}
          size={12.5}
        />
      ) : null}
      {onArchiveOrRestore ? (
        <ActionIconButton
          icon={archiveIcon}
          label={archiveLabel}
          onPress={onArchiveOrRestore}
          onHoverChange={(h) => onButtonHoverChange("archive", h)}
          p={p}
          size={12.5}
          danger={archiveDanger}
        />
      ) : null}
      {onDelete ? (
        <ActionIconButton
          icon="Trash2"
          label={deleteLabel ?? `Delete ${itemLabel}`}
          onPress={onDelete}
          onHoverChange={(h) => onButtonHoverChange("delete", h)}
          p={p}
          size={12.5}
          danger
        />
      ) : null}
    </View>
  );
}

interface ProjectHeaderBaseProps {
  title: string;
  leadingIcon: ReactNode;
  hostLabel?: string | null;
  hostBadge?: SidebarHostBadge | null;
  collapsed: boolean;
  collapsedUrgency: RowUrgency;
  workspaceCount: number;
  muted?: boolean;
  compact?: boolean;
  isManualPinned?: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  g: SidebarGeometry;
  p: SidebarPalette;
  onToggle(): void;
  onUnpin?: () => void;
  onNewWorkspace?: () => void;
  onDelete?: () => void;
  deleteLabel?: string;
  onContextMenu?: (x: number, y: number) => void;
}

function ProjectHeaderBase({
  title,
  leadingIcon,
  hostLabel = null,
  hostBadge = null,
  collapsed,
  collapsedUrgency,
  workspaceCount,
  muted = false,
  compact = false,
  isManualPinned = false,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  g,
  p,
  onToggle,
  onUnpin,
  onNewWorkspace,
  onDelete,
  deleteLabel,
  onContextMenu,
}: ProjectHeaderBaseProps) {
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);
  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };
  const showHoverDelete = Platform.OS === "web" && !compact && hovered && Boolean(onDelete);
  const webProps = webContextMenuProps(onContextMenu);

  return (
    <View
      style={{ paddingHorizontal: 6, opacity: isDragging ? 0.45 : 1 }}
      {...webProps}
      {...dragHandleProps}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${collapsed ? "Expand" : "Collapse"} project ${title}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onToggle}
        onLongPress={onContextMenu ? () => onContextMenu(24, 24) : undefined}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft: 4,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          gap: 6,
          backgroundColor: pressed ? p.pressed : hovered ? p.hover : "transparent",
        })}
      >
        <View style={{ width: 14, alignItems: "center", justifyContent: "center" }}>
          <Icon
            name={collapsed ? "ChevronRight" : "ChevronDown"}
            size={g.chevronSize}
            color={p.foregroundMuted}
          />
        </View>
        {leadingIcon}
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: muted ? p.foregroundMuted : p.foreground,
            fontSize: g.projectFontSize,
            fontWeight: "600",
          }}
        >
          {title}
        </Text>
        {!showHoverDelete && (hostBadge || hostLabel) ? (
          <View
            accessibilityLabel={hostBadge?.label ?? hostLabel ?? undefined}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: hostBadge && !hostBadge.showLabel ? 4 : 5,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: hostBadge?.tintBg ?? p.chipBg,
              maxWidth: hostBadge && !hostBadge.showLabel ? undefined : 92,
            }}
          >
            {hostBadge ? (
              <Icon
                name={hostBadge.icon}
                size={11}
                color={hostBadge.color ?? p.foregroundMuted}
              />
            ) : null}
            {!hostBadge || hostBadge.showLabel ? (
              <Text
                numberOfLines={1}
                style={{
                  color: hostBadge?.color ?? p.foregroundMuted,
                  fontSize: 10,
                  flexShrink: 1,
                }}
              >
                {hostBadge?.label ?? hostLabel}
              </Text>
            ) : null}
          </View>
        ) : null}
        {collapsed && workspaceCount > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {collapsedUrgency !== "none" ? (
              <StatusDot urgency={collapsedUrgency} p={p} />
            ) : null}
            <Text style={{ color: p.foregroundMuted, fontSize: g.subFontSize }}>
              {workspaceCount}
            </Text>
          </View>
        ) : null}
        {showHoverDelete && onDelete ? (
          <ActionIconButton
            icon="Trash2"
            label={deleteLabel ?? `Delete project ${title}`}
            onPress={() => {
              setHoveredChild(null);
              onDelete();
            }}
            onHoverChange={(h) => setChildHover("delete", h)}
            p={p}
            size={13}
            danger
          />
        ) : null}
        {isManualPinned && onUnpin ? (
          <ManualPinButton
            itemLabel={title}
            onUnpin={() => {
              setHoveredChild(null);
              onUnpin();
            }}
            onHoverChange={(h) => setChildHover("pin", h)}
            p={p}
          />
        ) : null}
        {onNewWorkspace ? (
          <ActionIconButton
            icon="Plus"
            label={`New workspace in ${title}`}
            onPress={onNewWorkspace}
            onHoverChange={(h) => setChildHover("plus", h)}
            p={p}
            size={14}
          />
        ) : null}
        {touchDragHandle}
      </Pressable>
    </View>
  );
}

export const ProjectHeaderRow = memo(function ProjectHeaderRow({
  projectRef,
  hostLabel = null,
  hostBadge = null,
  collapsed,
  collapsedUrgency,
  workspaceCount,
  muted = false,
  compact = false,
  isManualPinned = false,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  g,
  p,
  onToggle,
  onUnpin,
  onNewWorkspace,
  onDelete,
  onContextMenu,
}: {
  projectRef: ProjectRef;
  hostLabel?: string | null;
  hostBadge?: SidebarHostBadge | null;
  collapsed: boolean;
  collapsedUrgency: RowUrgency;
  workspaceCount: number;
  muted?: boolean;
  compact?: boolean;
  isManualPinned?: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  g: SidebarGeometry;
  p: SidebarPalette;
  onToggle(): void;
  onUnpin?: () => void;
  onNewWorkspace?: () => void;
  onDelete?: (projectTitle: string) => void;
  onContextMenu?: (x: number, y: number, projectTitle: string, rootPath: string) => void;
}) {
  const project = useProject(projectRef);
  if (!project) return null;

  return (
    <ProjectHeaderBase
      title={project.displayName}
      leadingIcon={
        <View style={{ opacity: muted ? 0.7 : 1 }}>
          <ProjectIcon project={projectRef} size={16} displayName={project.displayName} />
        </View>
      }
      hostLabel={hostLabel}
      hostBadge={hostBadge}
      collapsed={collapsed}
      collapsedUrgency={collapsedUrgency}
      workspaceCount={workspaceCount}
      muted={muted}
      compact={compact}
      isManualPinned={isManualPinned}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
      touchDragHandle={touchDragHandle}
      g={g}
      p={p}
      onToggle={onToggle}
      onUnpin={onUnpin}
      onNewWorkspace={onNewWorkspace}
      onDelete={onDelete ? () => onDelete(project.displayName) : undefined}
      onContextMenu={
        onContextMenu ? (x, y) => onContextMenu(x, y, project.displayName, project.rootPath) : undefined
      }
    />
  );
});

export const SectionHeaderRow = memo(function SectionHeaderRow({
  title,
  icon,
  hostLabel = null,
  hostBadge = null,
  collapsed,
  collapsedUrgency,
  count,
  muted = false,
  compact = false,
  isManualPinned = false,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  g,
  p,
  onToggle,
  onUnpin,
  onDelete,
  onContextMenu,
}: {
  title: string;
  icon: string;
  hostLabel?: string | null;
  hostBadge?: SidebarHostBadge | null;
  collapsed: boolean;
  collapsedUrgency: RowUrgency;
  count: number;
  muted?: boolean;
  compact?: boolean;
  isManualPinned?: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  g: SidebarGeometry;
  p: SidebarPalette;
  onToggle(): void;
  onUnpin?: () => void;
  onDelete?: () => void;
  onContextMenu?: (x: number, y: number) => void;
}) {
  return (
    <ProjectHeaderBase
      title={title}
      leadingIcon={
        <View style={{ width: 16, alignItems: "center", justifyContent: "center" }}>
          <Icon name={icon} size={14} color={p.foregroundMuted} />
        </View>
      }
      hostLabel={hostLabel}
      hostBadge={hostBadge}
      collapsed={collapsed}
      collapsedUrgency={collapsedUrgency}
      workspaceCount={count}
      muted={muted}
      compact={compact}
      isManualPinned={isManualPinned}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
      touchDragHandle={touchDragHandle}
      g={g}
      p={p}
      onToggle={onToggle}
      onUnpin={onUnpin}
      onDelete={onDelete}
      onContextMenu={onContextMenu}
    />
  );
});

export const ArchivedProjectHeaderRow = memo(function ArchivedProjectHeaderRow({
  title,
  hostLabel = null,
  hostBadge = null,
  collapsed,
  workspaceCount,
  compact = false,
  g,
  p,
  onToggle,
  onDelete,
  onContextMenu,
}: {
  title: string;
  hostLabel?: string | null;
  hostBadge?: SidebarHostBadge | null;
  collapsed: boolean;
  workspaceCount: number;
  compact?: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onToggle(): void;
  onDelete?: () => void;
  onContextMenu?: (x: number, y: number) => void;
}) {
  return (
    <ProjectHeaderBase
      title={title}
      leadingIcon={null}
      hostLabel={hostLabel}
      hostBadge={hostBadge}
      collapsed={collapsed}
      collapsedUrgency="none"
      workspaceCount={workspaceCount}
      muted
      compact={compact}
      g={g}
      p={p}
      onToggle={onToggle}
      onDelete={onDelete}
      deleteLabel={`Delete archived items in ${title}`}
      onContextMenu={onContextMenu}
    />
  );
});

export const WorkspaceGroupRow = memo(function WorkspaceGroupRow({
  workspaceRef,
  depth = 1,
  collapsed,
  childCount,
  isActiveRow,
  showProjectTag = false,
  showBranchBadges,
  showDiffStats,
  isManualOrderPinned = false,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  compact,
  g,
  p,
  onPress,
  onUnpinOrder,
  onTogglePin,
  onRename,
  onCopyPath,
  onArchive,
  onDelete,
  onOpenNewMenu,
  onContextMenu,
}: {
  workspaceRef: WorkspaceRef;
  depth?: number;
  collapsed: boolean;
  childCount: number;
  isActiveRow: boolean;
  showProjectTag?: boolean;
  showBranchBadges: boolean;
  showDiffStats: boolean;
  isManualOrderPinned?: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onUnpinOrder?: () => void;
  onTogglePin(pinned: boolean): void;
  onRename(info: { title: string; name: string }): void;
  onCopyPath(directory: string): void;
  onArchive(title: string): void;
  onDelete(title: string): void;
  onOpenNewMenu?: (
    anchor: { left: number; bottom: number },
    info: { title: string; directory: string },
  ) => void;
  onContextMenu(
    x: number,
    y: number,
    info: {
      title: string;
      name: string;
      directory: string;
      pinned: boolean;
    },
  ): void;
}) {
  const workspace = useWorkspace(workspaceRef);
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);
  const plusBtnRef = useRef<View | null>(null);

  if (!workspace) return null;

  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };

  const title = workspace.title?.trim() || workspace.name;
  const isPinned = workspace.pinnedAt !== null;
  const urgency = workspaceIndicatorToUrgency(workspace.indicator);
  const showBranch =
    showBranchBadges &&
    Boolean(workspace.branch) &&
    (workspace.kind === "worktree" || workspace.branch !== title);
  const hasDiff =
    showDiffStats &&
    workspace.diffStat !== null &&
    (workspace.diffStat.additions > 0 || workspace.diffStat.deletions > 0);
  const isEmpty = childCount === 0;
  const showHoverBar = Platform.OS === "web" && !compact && hovered;
  const handleContextMenu = (x: number, y: number) =>
    onContextMenu(x, y, {
      title,
      name: workspace.name,
      directory: workspace.directory,
      pinned: isPinned,
    });
  const webProps = webContextMenuProps(handleContextMenu);
  // Aligns the 14px chevron center with column `depth` (`g.railBaseX + depth * g.indentStep`).
  const paddingLeft = g.railBaseX + depth * g.indentStep - 14;

  return (
    <View
      style={{ position: "relative", paddingHorizontal: 6, opacity: isDragging ? 0.45 : 1 }}
      {...webProps}
      {...dragHandleProps}
    >
      <TreeGuides depth={depth} g={g} p={p} />
      {isActiveRow ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 2,
            top: 4,
            bottom: 4,
            width: 3,
            borderRadius: 2,
            backgroundColor: p.activeBar,
          }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          isEmpty
            ? `Open workspace ${title}`
            : `${collapsed ? "Expand" : "Collapse"} workspace ${title}`
        }
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onPress}
        onLongPress={() => handleContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: isActiveRow ? p.activeBorder : "transparent",
          gap: 6,
          backgroundColor: isActiveRow
            ? p.activeFill
            : pressed
              ? p.pressed
              : hovered
                ? p.hover
                : "transparent",
        })}
      >
        <View style={{ width: 14, alignItems: "center", justifyContent: "center" }}>
          {isEmpty ? (
            <View
              style={{
                width: 4,
                height: 4,
                borderRadius: 2,
                backgroundColor: p.foregroundDim,
              }}
            />
          ) : (
            <Icon
              name={collapsed ? "ChevronRight" : "ChevronDown"}
              size={g.chevronSize}
              color={p.foregroundMuted}
            />
          )}
        </View>
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            color: p.foreground,
            fontSize: g.fontSize,
            fontWeight: isActiveRow ? "600" : "500",
          }}
        >
          {title}
        </Text>
        {showProjectTag ? (
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 2,
              minWidth: 0,
              color: p.foregroundDim,
              fontSize: g.subFontSize,
            }}
          >
            {workspace.projectDisplayName}
          </Text>
        ) : null}
        {isPinned && !showProjectTag && !showHoverBar ? (
          <Icon name="Pin" size={11} color={p.foregroundMuted} />
        ) : null}
        {showBranch && workspace.branch && !showHoverBar ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              flexShrink: 2,
              minWidth: 0,
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: p.chipBg,
            }}
          >
            <Icon
              name={workspace.kind === "worktree" ? "FolderGit2" : "GitBranch"}
              size={10}
              color={p.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={{ color: p.foregroundMuted, fontSize: g.subFontSize - 0.5 }}
            >
              {workspace.branch}
            </Text>
          </View>
        ) : null}
        <View style={{ flex: 1 }} />
        {showHoverBar ? (
          <WorkspaceHoverButtons
            itemLabel={title}
            isPinned={isPinned}
            onTogglePin={() => {
              setHoveredChild(null);
              onTogglePin(isPinned);
            }}
            onRename={() => onRename({ title, name: workspace.name })}
            onCopyPath={() => onCopyPath(workspace.directory)}
            onArchiveOrRestore={() => {
              setHoveredChild(null);
              onArchive(title);
            }}
            onDelete={() => {
              setHoveredChild(null);
              onDelete(title);
            }}
            archiveIcon="Archive"
            archiveLabel={`Archive workspace ${title}`}
            archiveDanger={false}
            deleteLabel={`Delete workspace ${title}`}
            onButtonHoverChange={setChildHover}
            p={p}
          />
        ) : hasDiff && workspace.diffStat ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
            {workspace.diffStat.additions > 0 ? (
              <Text style={{ color: p.statusSuccess, fontSize: g.subFontSize }}>
                +{workspace.diffStat.additions}
              </Text>
            ) : null}
            {workspace.diffStat.deletions > 0 ? (
              <Text style={{ color: p.statusDanger, fontSize: g.subFontSize }}>
                -{workspace.diffStat.deletions}
              </Text>
            ) : null}
          </View>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          {collapsed && childCount > 0 ? (
            <View
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 9,
                backgroundColor: p.chipBg,
              }}
            >
              <Text style={{ color: p.foregroundMuted, fontSize: g.subFontSize - 0.5 }}>
                {childCount}
              </Text>
            </View>
          ) : null}
          {collapsed || isEmpty ? <StatusDot urgency={urgency} p={p} /> : null}
          {isManualOrderPinned && onUnpinOrder ? (
            <ManualPinButton
              itemLabel={title}
              onUnpin={() => {
                setHoveredChild(null);
                onUnpinOrder();
              }}
              onHoverChange={(h) => setChildHover("pin-order", h)}
              p={p}
            />
          ) : null}
          {onOpenNewMenu ? (
            <View ref={plusBtnRef} collapsable={false}>
              <ActionIconButton
                icon="Plus"
                label={`New tab in ${title}`}
                onPress={() => {
                  setHoveredChild(null);
                  const node = plusBtnRef.current as
                    | (View & {
                        measureInWindow?(
                          cb: (x: number, y: number, width: number, height: number) => void,
                        ): void;
                      })
                    | null;
                  if (node && typeof node.measureInWindow === "function") {
                    node.measureInWindow((x, y, _w, h) => {
                      onOpenNewMenu(
                        { left: x, bottom: y + h },
                        { title, directory: workspace.directory },
                      );
                    });
                  } else {
                    onOpenNewMenu(
                      { left: 24, bottom: 96 },
                      { title, directory: workspace.directory },
                    );
                  }
                }}
                onHoverChange={(h) => setChildHover("plus", h)}
                p={p}
                size={13}
              />
            </View>
          ) : null}
          {touchDragHandle}
        </View>
      </Pressable>
    </View>
  );
});

export const SessionRow = memo(function SessionRow({
  agentRef,
  depth,
  isActive,
  isManualPinned,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  compact,
  g,
  p,
  onPress,
  onUnpin,
  onRename,
  onCopyId,
  onArchive,
  onDelete,
  onContextMenu,
}: {
  agentRef: AgentRef;
  depth: number;
  isActive: boolean;
  isManualPinned: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onUnpin?: () => void;
  onRename(currentTitle: string): void;
  onCopyId(id: string): void;
  onArchive(info: { title: string; running: boolean }): void;
  onDelete(info: { title: string; running: boolean }): void;
  onContextMenu(
    x: number,
    y: number,
    info: { title: string; id: string; running: boolean; pinned: boolean },
  ): void;
}) {
  const agent = useAgent(agentRef);
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);

  if (!agent) return null;

  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };

  const title = agent.title?.trim() || "Untitled session";
  const isClosed = agent.status === "closed";
  const isRunning =
    agent.status === "running" ||
    agent.status === "initializing" ||
    agent.backgroundWork.count > 0;
  let urgency: RowUrgency = "idle";
  if (agent.attentionReason === "permission") {
    urgency = "permission";
  } else if (agent.status === "error" || agent.attentionReason === "error") {
    urgency = "error";
  } else if (isRunning) {
    urgency = "running";
  } else if (agent.requiresAttention) {
    urgency = "attention";
  } else if (isClosed) {
    urgency = "closed";
  }

  const clampedDepth = Math.min(depth, 4);
  const paddingLeft =
    clampedDepth === 0 ? 10 : g.railBaseX + clampedDepth * g.indentStep - 15;
  const handleContextMenu = (x: number, y: number) =>
    onContextMenu(x, y, { title, id: agent.id, running: isRunning, pinned: isManualPinned });
  const webProps = webContextMenuProps(handleContextMenu);
  const iconColor = isActive ? p.foreground : p.foregroundMuted;
  const showHoverBar = Platform.OS === "web" && !compact && hovered;

  return (
    <View
      style={{ position: "relative", paddingHorizontal: 6, opacity: isDragging ? 0.45 : 1 }}
      {...webProps}
      {...dragHandleProps}
    >
      <TreeGuides depth={clampedDepth} g={g} p={p} />
      {isActive ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 2,
            top: 4,
            bottom: 4,
            width: 3,
            borderRadius: 2,
            backgroundColor: p.activeBar,
          }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open session ${title}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onPress}
        onLongPress={() => handleContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: isActive ? p.activeBorder : "transparent",
          gap: 7,
          backgroundColor: isActive
            ? p.activeFill
            : pressed
              ? p.pressed
              : hovered
                ? p.hover
                : "transparent",
        })}
      >
        <View
          style={{
            width: 16,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ProviderIcon
            provider={agent.provider}
            hostId={agent.hostId}
            size={g.iconSize}
            color={iconColor}
          />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: p.foreground,
            fontSize: g.fontSize,
            fontWeight: isActive ? "600" : "400",
          }}
        >
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          {showHoverBar ? (
            <RowHoverButtons
              itemLabel={title}
              onRename={() => onRename(title)}
              onCopyId={() => onCopyId(agent.id)}
              onArchive={() => onArchive({ title, running: isRunning })}
              onDelete={() => {
                setHoveredChild(null);
                onDelete({ title, running: isRunning });
              }}
              onButtonHoverChange={setChildHover}
              p={p}
            />
          ) : agent.backgroundWork.count > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 8,
                backgroundColor: p.chipBg,
              }}
            >
              <Icon name="Activity" size={10} color={p.statusRunning} />
              <Text style={{ color: p.foregroundMuted, fontSize: g.subFontSize - 0.5 }}>
                {agent.backgroundWork.count}
              </Text>
            </View>
          ) : null}
          {isManualPinned && onUnpin ? (
            <ManualPinButton
              itemLabel={title}
              onUnpin={() => {
                setHoveredChild(null);
                onUnpin();
              }}
              onHoverChange={(h) => setChildHover("pin", h)}
              p={p}
            />
          ) : null}
          <StatusDot urgency={urgency} p={p} />
          {touchDragHandle}
        </View>
      </Pressable>
    </View>
  );
});

export const TerminalRow = memo(function TerminalRow({
  terminalRef,
  depth,
  isActive,
  isManualPinned,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  compact,
  g,
  p,
  onPress,
  onUnpin,
  onRename,
  onCopyId,
  onClose,
  onContextMenu,
}: {
  terminalRef: TerminalRef;
  depth: number;
  isActive: boolean;
  isManualPinned: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onUnpin(): void;
  onRename(currentTitle: string): void;
  onCopyId(id: string): void;
  onClose(): void;
  onContextMenu(
    x: number,
    y: number,
    info: { title: string; id: string; isScript: boolean; pinned: boolean },
  ): void;
}) {
  const terminal = useTerminal(terminalRef);
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);

  if (!terminal) return null;

  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };

  const isScript = terminal.isScript;
  const title = terminal.title.trim() || (isScript ? "Script" : "Terminal");
  const iconName = isScript ? "Play" : "SquareTerminal";
  const paddingLeft = g.railBaseX + depth * g.indentStep - 15;
  const handleContextMenu = (x: number, y: number) =>
    onContextMenu(x, y, { title, id: terminalRef.id, isScript, pinned: isManualPinned });
  const webProps = webContextMenuProps(handleContextMenu);
  const showHoverBar = Platform.OS === "web" && !compact && hovered;

  return (
    <View
      style={{ position: "relative", paddingHorizontal: 6, opacity: isDragging ? 0.45 : 1 }}
      {...webProps}
      {...dragHandleProps}
    >
      <TreeGuides depth={depth} g={g} p={p} />
      {isActive ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 2,
            top: 4,
            bottom: 4,
            width: 3,
            borderRadius: 2,
            backgroundColor: p.activeBar,
          }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open ${isScript ? "script" : "terminal"} ${title}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onPress}
        onLongPress={() => handleContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: isActive ? p.activeBorder : "transparent",
          gap: 7,
          backgroundColor: isActive
            ? p.activeFill
            : pressed
              ? p.pressed
              : hovered
                ? p.hover
                : "transparent",
        })}
      >
        <View
          style={{
            width: 16,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            name={iconName}
            size={g.iconSize - 1}
            color={isActive ? p.foreground : p.foregroundMuted}
          />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: p.foreground,
            fontSize: g.fontSize,
            fontWeight: isActive ? "600" : "400",
          }}
        >
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          {showHoverBar ? (
            <RowHoverButtons
              itemLabel={title}
              onRename={() => onRename(title)}
              onCopyId={() => onCopyId(terminalRef.id)}
              onDelete={onClose}
              onButtonHoverChange={setChildHover}
              deleteLabel={`Close ${title}`}
              p={p}
            />
          ) : null}
          {isManualPinned ? (
            <ManualPinButton
              itemLabel={title}
              onUnpin={() => {
                setHoveredChild(null);
                onUnpin();
              }}
              onHoverChange={(h) => setChildHover("pin", h)}
              p={p}
            />
          ) : null}
          {touchDragHandle}
        </View>
      </Pressable>
    </View>
  );
});

export const DraftTabRow = memo(function DraftTabRow({
  title,
  depth,
  isActive,
  isManualPinned,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  compact,
  g,
  p,
  onPress,
  onUnpin,
  onClose,
  onContextMenu,
}: {
  title: string;
  depth: number;
  isActive: boolean;
  isManualPinned: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onUnpin(): void;
  onClose(): void;
  onContextMenu(x: number, y: number, info: { title: string; pinned: boolean }): void;
}) {
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);

  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };

  const label = title.trim() || "New Agent";
  const paddingLeft = g.railBaseX + depth * g.indentStep - 15;
  const handleContextMenu = (x: number, y: number) =>
    onContextMenu(x, y, { title: label, pinned: isManualPinned });
  const webProps = webContextMenuProps(handleContextMenu);
  const showHoverBar = Platform.OS === "web" && !compact && hovered;

  return (
    <View
      style={{ position: "relative", paddingHorizontal: 6, opacity: isDragging ? 0.45 : 1 }}
      {...webProps}
      {...dragHandleProps}
    >
      <TreeGuides depth={depth} g={g} p={p} />
      {isActive ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 2,
            top: 4,
            bottom: 4,
            width: 3,
            borderRadius: 2,
            backgroundColor: p.activeBar,
          }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open ${label}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onPress}
        onLongPress={() => handleContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: isActive ? p.activeBorder : "transparent",
          gap: 7,
          backgroundColor: isActive
            ? p.activeFill
            : pressed
              ? p.pressed
              : hovered
                ? p.hover
                : "transparent",
        })}
      >
        <View
          style={{
            width: 16,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            name="SquarePen"
            size={g.iconSize - 1}
            color={isActive ? p.foreground : p.foregroundMuted}
          />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: p.foreground,
            fontSize: g.fontSize,
            fontWeight: isActive ? "600" : "400",
          }}
        >
          {label}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          {showHoverBar ? (
            <ActionIconButton
              icon="X"
              label={`Close ${label}`}
              onPress={() => {
                setHoveredChild(null);
                onClose();
              }}
              onHoverChange={(h) => setChildHover("close", h)}
              p={p}
              size={12.5}
              danger
            />
          ) : null}
          {isManualPinned ? (
            <ManualPinButton
              itemLabel={label}
              onUnpin={() => {
                setHoveredChild(null);
                onUnpin();
              }}
              onHoverChange={(h) => setChildHover("pin", h)}
              p={p}
            />
          ) : null}
          {touchDragHandle}
        </View>
      </Pressable>
    </View>
  );
});

export const BrowserRow = memo(function BrowserRow({
  browserId,
  title,
  url,
  isLoading = false,
  depth,
  isActive,
  isManualPinned,
  isDragging = false,
  dragHandleProps,
  touchDragHandle,
  compact,
  g,
  p,
  onPress,
  onUnpin,
  onRename,
  onCopyId,
  onClose,
  onContextMenu,
}: {
  browserId: string;
  title: string;
  url: string;
  isLoading?: boolean;
  depth: number;
  isActive: boolean;
  isManualPinned: boolean;
  isDragging?: boolean;
  dragHandleProps?: Record<string, unknown>;
  touchDragHandle?: ReactNode;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onUnpin(): void;
  onRename?: (currentTitle: string) => void;
  onCopyId(id: string): void;
  onClose(): void;
  onContextMenu(
    x: number,
    y: number,
    info: { title: string; url: string; browserId: string; pinned: boolean },
  ): void;
}) {
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);

  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };

  const label = title.trim() || "about:blank";
  const paddingLeft = g.railBaseX + depth * g.indentStep - 15;
  const handleContextMenu = (x: number, y: number) =>
    onContextMenu(x, y, { title: label, url, browserId, pinned: isManualPinned });
  const webProps = webContextMenuProps(handleContextMenu);
  const showHoverBar = Platform.OS === "web" && !compact && hovered;

  return (
    <View
      style={{ position: "relative", paddingHorizontal: 6, opacity: isDragging ? 0.45 : 1 }}
      {...webProps}
      {...dragHandleProps}
    >
      <TreeGuides depth={depth} g={g} p={p} />
      {isActive ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 2,
            top: 4,
            bottom: 4,
            width: 3,
            borderRadius: 2,
            backgroundColor: p.activeBar,
          }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open browser ${label}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onPress}
        onLongPress={() => handleContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: isActive ? p.activeBorder : "transparent",
          gap: 7,
          backgroundColor: isActive
            ? p.activeFill
            : pressed
              ? p.pressed
              : hovered
                ? p.hover
                : "transparent",
        })}
      >
        <View
          style={{
            width: 16,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            name="Globe"
            size={g.iconSize - 1}
            color={isLoading ? p.statusRunning : isActive ? p.foreground : p.foregroundMuted}
          />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: p.foreground,
            fontSize: g.fontSize,
            fontWeight: isActive ? "600" : "400",
          }}
        >
          {label}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          {showHoverBar ? (
            <RowHoverButtons
              itemLabel={label}
              onRename={onRename ? () => onRename(label) : undefined}
              onCopyId={() => onCopyId(browserId)}
              onDelete={() => {
                setHoveredChild(null);
                onClose();
              }}
              onButtonHoverChange={setChildHover}
              deleteLabel={`Close ${label}`}
              p={p}
            />
          ) : null}
          {isManualPinned ? (
            <ManualPinButton
              itemLabel={label}
              onUnpin={() => {
                setHoveredChild(null);
                onUnpin();
              }}
              onHoverChange={(h) => setChildHover("pin", h)}
              p={p}
            />
          ) : null}
          {touchDragHandle}
        </View>
      </Pressable>
    </View>
  );
});

interface ArchivedWorkspaceDisplayInfo {
  readonly title: string;
  readonly rawName: string;
  readonly directory: string;
}

function ArchivedWorkspaceRowContent({
  name,
  rawName,
  directory,
  branch,
  isWorkspaceArchived,
  collapsed,
  childCount,
  showBranchBadges,
  compact,
  g,
  p,
  onPress,
  onRename,
  onCopyPath,
  onUnarchive,
  onDelete,
  onContextMenu,
}: {
  name: string;
  rawName: string;
  directory: string;
  branch: string | null;
  isWorkspaceArchived: boolean;
  collapsed: boolean;
  childCount: number;
  showBranchBadges: boolean;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onRename(info: { title: string; rawName: string }): void;
  onCopyPath(directory: string): void;
  onUnarchive(displayName: string): void;
  onDelete(displayName: string): void;
  onContextMenu(x: number, y: number, info: ArchivedWorkspaceDisplayInfo): void;
}) {
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);
  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };

  const handleContextMenu = (x: number, y: number) =>
    onContextMenu(x, y, { title: name, rawName, directory });
  const webProps = webContextMenuProps(handleContextMenu);
  const paddingLeft = g.railBaseX + g.indentStep - 14;
  const isEmpty = childCount === 0;
  const showHoverBar = Platform.OS === "web" && !compact && hovered;
  const unarchiveLabel = isWorkspaceArchived
    ? `Unarchive workspace ${name}`
    : `Unarchive all sessions in ${name}`;
  const deleteLabel = isWorkspaceArchived
    ? `Delete archived workspace ${name}`
    : `Delete archived sessions in ${name}`;

  return (
    <View style={{ position: "relative", paddingHorizontal: 6 }} {...webProps}>
      <TreeGuides depth={1} g={g} p={p} />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${collapsed ? "Expand" : "Collapse"} archived workspace ${name}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onPress}
        onLongPress={() => handleContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: "transparent",
          gap: 6,
          backgroundColor: pressed ? p.pressed : hovered ? p.hover : "transparent",
        })}
      >
        <View style={{ width: 14, alignItems: "center", justifyContent: "center" }}>
          {isEmpty ? (
            <View
              style={{
                width: 4,
                height: 4,
                borderRadius: 2,
                backgroundColor: p.foregroundDim,
              }}
            />
          ) : (
            <Icon
              name={collapsed ? "ChevronRight" : "ChevronDown"}
              size={g.chevronSize}
              color={p.foregroundMuted}
            />
          )}
        </View>
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            color: p.foregroundMuted,
            fontSize: g.fontSize,
            fontWeight: "500",
          }}
        >
          {name}
        </Text>
        {showBranchBadges && branch && branch !== name && !showHoverBar ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              flexShrink: 2,
              minWidth: 0,
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: p.chipBg,
            }}
          >
            <Icon name="GitBranch" size={10} color={p.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={{ color: p.foregroundMuted, fontSize: g.subFontSize - 0.5 }}
            >
              {branch}
            </Text>
          </View>
        ) : null}
        <View style={{ flex: 1 }} />
        {showHoverBar ? (
          <WorkspaceHoverButtons
            itemLabel={name}
            onRename={() => onRename({ title: name, rawName })}
            onCopyPath={directory ? () => onCopyPath(directory) : undefined}
            onArchiveOrRestore={() => {
              setHoveredChild(null);
              onUnarchive(name);
            }}
            onDelete={() => {
              setHoveredChild(null);
              onDelete(name);
            }}
            archiveIcon="ArchiveRestore"
            archiveLabel={unarchiveLabel}
            archiveDanger={false}
            deleteLabel={deleteLabel}
            onButtonHoverChange={setChildHover}
            p={p}
          />
        ) : null}
        {collapsed && childCount > 0 ? (
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 9,
              backgroundColor: p.chipBg,
            }}
          >
            <Text style={{ color: p.foregroundMuted, fontSize: g.subFontSize - 0.5 }}>
              {childCount}
            </Text>
          </View>
        ) : null}
      </Pressable>
    </View>
  );
}

function ActiveLabelArchivedWorkspaceRow({
  activeWorkspaceRef,
  fallbackName,
  fallbackRawName,
  fallbackDirectory,
  fallbackBranch,
  collapsed,
  childCount,
  showBranchBadges,
  compact,
  g,
  p,
  onPress,
  onRename,
  onCopyPath,
  onUnarchive,
  onDelete,
  onContextMenu,
}: {
  activeWorkspaceRef: WorkspaceRef;
  fallbackName: string;
  fallbackRawName: string;
  fallbackDirectory: string;
  fallbackBranch: string | null;
  collapsed: boolean;
  childCount: number;
  showBranchBadges: boolean;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onRename(info: { title: string; rawName: string }): void;
  onCopyPath(directory: string): void;
  onUnarchive(displayName: string): void;
  onDelete(displayName: string): void;
  onContextMenu(x: number, y: number, info: ArchivedWorkspaceDisplayInfo): void;
}) {
  const live = useWorkspace(activeWorkspaceRef);
  const name = live ? live.title?.trim() || live.name : fallbackName;
  const rawName = live?.name ?? fallbackRawName;
  const directory = live?.directory ?? fallbackDirectory;
  const branch = live?.branch ?? fallbackBranch;

  return (
    <ArchivedWorkspaceRowContent
      name={name}
      rawName={rawName}
      directory={directory}
      branch={branch}
      isWorkspaceArchived={false}
      collapsed={collapsed}
      childCount={childCount}
      showBranchBadges={showBranchBadges}
      compact={compact}
      g={g}
      p={p}
      onPress={onPress}
      onRename={onRename}
      onCopyPath={onCopyPath}
      onUnarchive={onUnarchive}
      onDelete={onDelete}
      onContextMenu={onContextMenu}
    />
  );
}

export const ArchivedWorkspaceRow = memo(function ArchivedWorkspaceRow({
  activeWorkspaceRef,
  name,
  rawName,
  directory,
  branch,
  isWorkspaceArchived,
  collapsed,
  childCount,
  showBranchBadges,
  compact,
  g,
  p,
  onPress,
  onRename,
  onCopyPath,
  onUnarchive,
  onDelete,
  onContextMenu,
}: {
  activeWorkspaceRef: WorkspaceRef | null;
  name: string;
  rawName: string;
  directory: string;
  branch: string | null;
  isWorkspaceArchived: boolean;
  collapsed: boolean;
  childCount: number;
  showBranchBadges: boolean;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onRename(info: { title: string; rawName: string }): void;
  onCopyPath(directory: string): void;
  onUnarchive(displayName: string): void;
  onDelete(displayName: string): void;
  onContextMenu(x: number, y: number, info: ArchivedWorkspaceDisplayInfo): void;
}) {
  if (activeWorkspaceRef && !isWorkspaceArchived) {
    return (
      <ActiveLabelArchivedWorkspaceRow
        activeWorkspaceRef={activeWorkspaceRef}
        fallbackName={name}
        fallbackRawName={rawName}
        fallbackDirectory={directory}
        fallbackBranch={branch}
        collapsed={collapsed}
        childCount={childCount}
        showBranchBadges={showBranchBadges}
        compact={compact}
        g={g}
        p={p}
        onPress={onPress}
        onRename={onRename}
        onCopyPath={onCopyPath}
        onUnarchive={onUnarchive}
        onDelete={onDelete}
        onContextMenu={onContextMenu}
      />
    );
  }

  return (
    <ArchivedWorkspaceRowContent
      name={name}
      rawName={rawName}
      directory={directory}
      branch={branch}
      isWorkspaceArchived={isWorkspaceArchived}
      collapsed={collapsed}
      childCount={childCount}
      showBranchBadges={showBranchBadges}
      compact={compact}
      g={g}
      p={p}
      onPress={onPress}
      onRename={onRename}
      onCopyPath={onCopyPath}
      onUnarchive={onUnarchive}
      onDelete={onDelete}
      onContextMenu={onContextMenu}
    />
  );
});

export const ArchivedSessionRow = memo(function ArchivedSessionRow({
  hostId,
  provider,
  title,
  depth,
  isActive,
  compact,
  g,
  p,
  onRename,
  onCopyId,
  onUnarchive,
  onDelete,
  onContextMenu,
}: {
  hostId: string;
  provider: string;
  title: string;
  depth: number;
  isActive: boolean;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onRename(): void;
  onCopyId(): void;
  onUnarchive(): void;
  onDelete(): void;
  onContextMenu(x: number, y: number): void;
}) {
  const [rowHovered, setRowHovered] = useState(false);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);
  const hovered = rowHovered || hoveredChild !== null;
  const setChildHover = (id: string, isOver: boolean) => {
    setHoveredChild((cur) => (isOver ? id : cur === id ? null : cur));
  };
  const clampedDepth = Math.min(depth, 4);
  const paddingLeft = g.railBaseX + clampedDepth * g.indentStep - 15;
  const webProps = webContextMenuProps(onContextMenu);
  const showHoverBar = Platform.OS === "web" && !compact && hovered;

  return (
    <View style={{ position: "relative", paddingHorizontal: 6 }} {...webProps}>
      <TreeGuides depth={clampedDepth} g={g} p={p} />
      {isActive ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 2,
            top: 4,
            bottom: 4,
            width: 3,
            borderRadius: 2,
            backgroundColor: p.activeBar,
          }}
        />
      ) : null}
      <Pressable
        accessibilityLabel={`Archived session ${title}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onLongPress={() => onContextMenu(24, 24)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 4,
          paddingVertical: g.rowPadY,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: isActive ? p.activeBorder : "transparent",
          gap: 7,
          backgroundColor: isActive
            ? p.activeFill
            : hovered
              ? p.hover
              : "transparent",
        }}
      >
        <View
          style={{
            width: 16,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ProviderIcon
            provider={provider}
            hostId={hostId}
            size={g.iconSize}
            color={isActive ? p.foreground : p.foregroundMuted}
          />
        </View>
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: isActive ? p.foreground : p.foregroundMuted,
            fontSize: g.fontSize,
            fontWeight: isActive ? "600" : "400",
          }}
        >
          {title}
        </Text>
        {showHoverBar ? (
          <RowHoverButtons
            itemLabel={title}
            onRename={onRename}
            onCopyId={onCopyId}
            onArchive={() => {
              setHoveredChild(null);
              onUnarchive();
            }}
            onDelete={() => {
              setHoveredChild(null);
              onDelete();
            }}
            onButtonHoverChange={setChildHover}
            archiveLabel={`Unarchive ${title}`}
            archiveIcon="ArchiveRestore"
            archiveDanger={false}
            deleteLabel={`Delete archived session ${title}`}
            p={p}
          />
        ) : null}
      </Pressable>
    </View>
  );
});
