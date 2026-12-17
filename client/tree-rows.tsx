import { memo, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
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
import type { HoverAction } from "../shared/settings";
import type { SidebarGeometry, SidebarPalette } from "./theme";
import { webContextMenuProps } from "./web";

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

export function StatusDot({
  urgency,
  p,
}: {
  urgency: RowUrgency;
  p: SidebarPalette;
}) {
  if (urgency === "none") return null;

  if (urgency === "running") {
    return (
      <View
        style={{
          width: 14,
          height: 14,
          borderRadius: 7,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: p.isDark ? "rgba(92,170,246,0.2)" : "rgba(38,138,224,0.16)",
        }}
      >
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
  }

  if (urgency === "attention") {
    return (
      <View
        style={{
          width: 12,
          height: 12,
          borderRadius: 6,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1.5,
          borderColor: p.accent,
        }}
      >
        <View
          style={{
            width: 5,
            height: 5,
            borderRadius: 2.5,
            backgroundColor: p.accent,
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
  } else if (urgency === "waiting") {
    color = p.statusWarning;
    size = 6;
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
      accessibilityRole="button"
      accessibilityLabel={`Unpin ${itemLabel} and restore tab order`}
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
  actions,
  itemLabel,
  onRename,
  onCopyId,
  onArchive,
  onButtonHoverChange,
  archiveLabel,
  p,
}: {
  actions: readonly HoverAction[];
  itemLabel: string;
  onRename?: () => void;
  onCopyId?: () => void;
  onArchive?: () => void;
  onButtonHoverChange?: (id: string, hovered: boolean) => void;
  archiveLabel?: string;
  p: SidebarPalette;
}) {
  if (actions.length === 0) return null;
  const has = (a: HoverAction) => actions.includes(a);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 1 }}>
      {has("rename") && onRename ? (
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
      {has("copy-id") && onCopyId ? (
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
      {has("archive") && onArchive ? (
        <ActionIconButton
          icon="Archive"
          label={archiveLabel ?? `Archive ${itemLabel}`}
          onPress={onArchive}
          onHoverChange={
            onButtonHoverChange ? (h) => onButtonHoverChange("archive", h) : undefined
          }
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
  hostLabel: string | null;
  collapsed: boolean;
  collapsedUrgency: RowUrgency;
  workspaceCount: number;
  muted?: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onToggle(): void;
  onNewWorkspace?: () => void;
  onContextMenu?: (x: number, y: number) => void;
}

function ProjectHeaderBase({
  title,
  leadingIcon,
  hostLabel,
  collapsed,
  collapsedUrgency,
  workspaceCount,
  muted = false,
  g,
  p,
  onToggle,
  onNewWorkspace,
  onContextMenu,
}: ProjectHeaderBaseProps) {
  const [hovered, setHovered] = useState(false);
  const webProps = webContextMenuProps(onContextMenu);

  return (
    <View style={{ paddingHorizontal: 6 }} {...webProps}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${collapsed ? "Expand" : "Collapse"} project ${title}`}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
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
        {hostLabel ? (
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 4,
              backgroundColor: p.chipBg,
              maxWidth: 72,
            }}
          >
            <Text numberOfLines={1} style={{ color: p.foregroundMuted, fontSize: 10 }}>
              {hostLabel}
            </Text>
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
        {onNewWorkspace ? (
          <ActionIconButton
            icon="Plus"
            label={`New workspace in ${title}`}
            onPress={onNewWorkspace}
            p={p}
            size={14}
          />
        ) : null}
      </Pressable>
    </View>
  );
}

export const ProjectHeaderRow = memo(function ProjectHeaderRow({
  projectRef,
  hostLabel,
  collapsed,
  collapsedUrgency,
  workspaceCount,
  muted = false,
  g,
  p,
  onToggle,
  onNewWorkspace,
  onContextMenu,
}: {
  projectRef: ProjectRef;
  hostLabel: string | null;
  collapsed: boolean;
  collapsedUrgency: RowUrgency;
  workspaceCount: number;
  muted?: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onToggle(): void;
  onNewWorkspace?: () => void;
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
      collapsed={collapsed}
      collapsedUrgency={collapsedUrgency}
      workspaceCount={workspaceCount}
      muted={muted}
      g={g}
      p={p}
      onToggle={onToggle}
      onNewWorkspace={onNewWorkspace}
      onContextMenu={
        onContextMenu ? (x, y) => onContextMenu(x, y, project.displayName, project.rootPath) : undefined
      }
    />
  );
});

export const SectionHeaderRow = memo(function SectionHeaderRow({
  title,
  icon,
  collapsed,
  collapsedUrgency,
  count,
  muted = false,
  g,
  p,
  onToggle,
  onContextMenu,
}: {
  title: string;
  icon: string;
  collapsed: boolean;
  collapsedUrgency: RowUrgency;
  count: number;
  muted?: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onToggle(): void;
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
      hostLabel={null}
      collapsed={collapsed}
      collapsedUrgency={collapsedUrgency}
      workspaceCount={count}
      muted={muted}
      g={g}
      p={p}
      onToggle={onToggle}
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
  g,
  p,
  onPress,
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
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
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
  const [hovered, setHovered] = useState(false);

  if (!workspace) return null;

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
    <View style={{ position: "relative", paddingHorizontal: 6 }} {...webProps}>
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
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={onPress}
        onLongPress={() => handleContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 8,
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
        {isPinned && !showProjectTag ? (
          <Icon name="Pin" size={11} color={p.foregroundMuted} />
        ) : null}
        {showBranch && workspace.branch ? (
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
        {hasDiff && workspace.diffStat ? (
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
  hoverActions,
  dimClosedSessions,
  compact,
  g,
  p,
  onPress,
  onUnpin,
  onRename,
  onCopyId,
  onArchive,
  onContextMenu,
}: {
  agentRef: AgentRef;
  depth: number;
  isActive: boolean;
  isManualPinned: boolean;
  hoverActions: readonly HoverAction[];
  dimClosedSessions: boolean;
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onUnpin(): void;
  onRename(currentTitle: string): void;
  onCopyId(id: string): void;
  onArchive(info: { title: string; running: boolean }): void;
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
  const isRunning = agent.status === "running" || agent.status === "initializing";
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
  const paddingLeft = g.railBaseX + clampedDepth * g.indentStep - 15;
  const handleContextMenu = (x: number, y: number) =>
    onContextMenu(x, y, { title, id: agent.id, running: isRunning, pinned: isManualPinned });
  const webProps = webContextMenuProps(handleContextMenu);
  const titleColor = isActive
    ? p.foreground
    : dimClosedSessions && isClosed
      ? p.foregroundMuted
      : p.foreground;
  const iconColor = isActive ? p.foreground : p.foregroundMuted;
  const showHoverBar = Platform.OS === "web" && !compact && hovered && hoverActions.length > 0;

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
          paddingRight: 8,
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
            color: titleColor,
            fontSize: g.fontSize,
            fontWeight: isActive ? "600" : "400",
          }}
        >
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          {showHoverBar ? (
            <RowHoverButtons
              actions={hoverActions}
              itemLabel={title}
              onRename={() => onRename(title)}
              onCopyId={() => onCopyId(agent.id)}
              onArchive={() => onArchive({ title, running: isRunning })}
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
          <StatusDot urgency={urgency} p={p} />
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
  hoverActions,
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
  hoverActions: readonly HoverAction[];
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
  const showHoverBar = Platform.OS === "web" && !compact && hovered && hoverActions.length > 0;

  return (
    <View style={{ position: "relative", paddingHorizontal: 6 }} {...webProps}>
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
          paddingRight: 8,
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
            color: isActive ? p.foreground : p.foregroundMuted,
            fontSize: g.fontSize - 0.5,
            fontWeight: isActive ? "600" : "400",
          }}
        >
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          {showHoverBar ? (
            <RowHoverButtons
              actions={hoverActions}
              itemLabel={title}
              onRename={() => onRename(title)}
              onCopyId={() => onCopyId(terminalRef.id)}
              onArchive={onClose}
              onButtonHoverChange={setChildHover}
              archiveLabel={`Close ${title}`}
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
        </View>
      </Pressable>
    </View>
  );
});

export const ArchivedWorkspaceRow = memo(function ArchivedWorkspaceRow({
  name,
  branch,
  isWorkspaceArchived,
  collapsed,
  childCount,
  showBranchBadges,
  g,
  p,
  onPress,
  onContextMenu,
}: {
  name: string;
  branch: string | null;
  isWorkspaceArchived: boolean;
  collapsed: boolean;
  childCount: number;
  showBranchBadges: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onContextMenu(x: number, y: number): void;
}) {
  const [hovered, setHovered] = useState(false);
  const webProps = webContextMenuProps(onContextMenu);
  const paddingLeft = g.railBaseX + g.indentStep - 14;
  const isEmpty = childCount === 0;

  return (
    <View style={{ position: "relative", paddingHorizontal: 6 }} {...webProps}>
      <TreeGuides depth={1} g={g} p={p} />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${collapsed ? "Expand" : "Collapse"} archived workspace ${name}`}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={onPress}
        onLongPress={() => onContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 8,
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
        {showBranchBadges && branch && branch !== name ? (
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
        {isWorkspaceArchived ? (
          <Icon name="Archive" size={11} color={p.foregroundDim} />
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
});

export const ArchivedSessionRow = memo(function ArchivedSessionRow({
  agentId,
  hostId,
  provider,
  title,
  depth,
  isActive,
  hoverActions,
  compact,
  g,
  p,
  onPress,
  onRename,
  onCopyId,
  onContextMenu,
}: {
  agentId: string;
  hostId: string;
  provider: string;
  title: string;
  depth: number;
  isActive: boolean;
  hoverActions: readonly HoverAction[];
  compact: boolean;
  g: SidebarGeometry;
  p: SidebarPalette;
  onPress(): void;
  onRename(): void;
  onCopyId(): void;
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
  const archivedHoverActions = hoverActions.filter(
    (a) => a === "rename" || a === "copy-id",
  );
  const showHoverBar =
    Platform.OS === "web" && !compact && hovered && archivedHoverActions.length > 0;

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
        accessibilityRole="button"
        accessibilityLabel={`Open archived session ${title}`}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        onPress={onPress}
        onLongPress={() => onContextMenu(24, 24)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          minHeight: g.rowHeight,
          paddingLeft,
          paddingRight: 8,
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
            actions={archivedHoverActions}
            itemLabel={title}
            onRename={onRename}
            onCopyId={onCopyId}
            onButtonHoverChange={setChildHover}
            p={p}
          />
        ) : null}
      </Pressable>
    </View>
  );
});
