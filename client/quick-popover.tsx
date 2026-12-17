import { useEffect, useState } from "react";
import { Modal as RNModal, Platform, Pressable, Text, View } from "react-native";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import type { SearchScope, SidebarlySettings, SortMode } from "../shared/settings";
import type { SidebarPalette } from "./theme";
import { getViewportSize, onEscapeKey } from "./web";

const POPOVER_WIDTH = 248;
const VIEWPORT_PAD = 8;

const SORT_OPTIONS: readonly { value: SortMode; label: string }[] = [
  { value: "recent", label: "Recent activity" },
  { value: "name", label: "Name (A–Z)" },
  { value: "created", label: "Created (oldest first)" },
];

const SEARCH_SCOPE_OPTIONS: readonly { value: SearchScope; label: string }[] = [
  { value: "title", label: "Title only" },
  { value: "content", label: "Title + chat & terminals" },
];

function clampPopoverPosition(
  anchorRight: number,
  anchorBottom: number,
): { left: number; top: number; maxHeight: number } {
  const { width, height } = getViewportSize();
  const left = Math.max(
    VIEWPORT_PAD,
    Math.min(anchorRight - POPOVER_WIDTH, width - POPOVER_WIDTH - VIEWPORT_PAD),
  );
  const top = Math.max(VIEWPORT_PAD, Math.min(anchorBottom + 6, height - 220));
  const maxHeight = Math.max(200, height - top - VIEWPORT_PAD * 2);
  return { left, top, maxHeight };
}

function SectionLabel({ label, p }: { label: string; p: SidebarPalette }) {
  return (
    <Text
      style={{
        color: p.foregroundMuted,
        fontSize: 11,
        fontWeight: "600",
        paddingHorizontal: 10,
        paddingTop: 6,
        paddingBottom: 3,
      }}
    >
      {label}
    </Text>
  );
}

function OptionRow({
  label,
  selected,
  icon,
  compact,
  p,
  onPress,
}: {
  label: string;
  selected?: boolean;
  icon?: string;
  compact: boolean;
  p: SidebarPalette;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: compact ? 40 : 30,
        paddingHorizontal: 10,
        paddingVertical: compact ? 8 : 5,
        borderRadius: 7,
        backgroundColor: selected
          ? p.activeFill
          : pressed
            ? p.pressed
            : hovered
              ? p.hover
              : "transparent",
      })}
    >
      {icon ? (
        <View style={{ width: 15, alignItems: "center", justifyContent: "center" }}>
          <Icon name={icon} size={13.5} color={selected ? p.foreground : p.foregroundMuted} />
        </View>
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          flex: 1,
          color: p.foreground,
          fontSize: compact ? 14 : 13,
          fontWeight: selected ? "600" : "400",
        }}
      >
        {label}
      </Text>
      {selected ? <Icon name="Check" size={13.5} color={p.foreground} /> : null}
    </Pressable>
  );
}

function Divider({ p }: { p: SidebarPalette }) {
  return <View style={{ height: 1, backgroundColor: p.border, marginVertical: 5 }} />;
}

export interface QuickControlsAnchor {
  readonly right: number;
  readonly bottom: number;
}

export function QuickControlsPopover({
  open,
  anchor,
  compact,
  settings,
  allExpanded,
  p,
  onClose,
  onChangeSearchScope,
  onToggleSearchIncludeArchived,
  onChangeProjectSort,
  onChangeWorkspaceSort,
  onChangeSessionSort,
  onToggleAllProjects,
  onOpenFullSettings,
}: {
  open: boolean;
  anchor: QuickControlsAnchor;
  compact: boolean;
  settings: SidebarlySettings;
  allExpanded: boolean;
  p: SidebarPalette;
  onClose(): void;
  onChangeSearchScope(scope: SearchScope): void;
  onToggleSearchIncludeArchived(): void;
  onChangeProjectSort(mode: SortMode): void;
  onChangeWorkspaceSort(mode: SortMode): void;
  onChangeSessionSort(mode: SortMode): void;
  onToggleAllProjects(): void;
  onOpenFullSettings(): void;
}) {
  useEffect(() => {
    if (!open) return;
    return onEscapeKey(onClose);
  }, [open, onClose]);

  if (!open) return null;

  const content = (
    <View style={{ gap: 1 }}>
      <SectionLabel label="Search" p={p} />
      {SEARCH_SCOPE_OPTIONS.map((opt) => (
        <OptionRow
          key={opt.value}
          label={opt.label}
          selected={settings.searchScope === opt.value}
          compact={compact}
          p={p}
          onPress={() => onChangeSearchScope(opt.value)}
        />
      ))}
      <OptionRow
        label="Include archived in search"
        icon="Archive"
        selected={settings.searchIncludeArchived}
        compact={compact}
        p={p}
        onPress={onToggleSearchIncludeArchived}
      />

      <Divider p={p} />

      <SectionLabel label="Projects" p={p} />
      {SORT_OPTIONS.map((opt) => (
        <OptionRow
          key={`p-${opt.value}`}
          label={opt.label}
          selected={settings.projectSort === opt.value}
          compact={compact}
          p={p}
          onPress={() => onChangeProjectSort(opt.value)}
        />
      ))}
      <OptionRow
        label={allExpanded ? "Collapse all" : "Expand all"}
        icon={allExpanded ? "ChevronsDownUp" : "ChevronsUpDown"}
        compact={compact}
        p={p}
        onPress={() => {
          onToggleAllProjects();
          onClose();
        }}
      />

      <Divider p={p} />

      <SectionLabel label="Workspaces" p={p} />
      {SORT_OPTIONS.map((opt) => (
        <OptionRow
          key={`w-${opt.value}`}
          label={opt.label}
          selected={settings.workspaceSort === opt.value}
          compact={compact}
          p={p}
          onPress={() => onChangeWorkspaceSort(opt.value)}
        />
      ))}

      <Divider p={p} />

      <SectionLabel label="Tabs" p={p} />
      {SORT_OPTIONS.map((opt) => (
        <OptionRow
          key={`s-${opt.value}`}
          label={opt.label}
          selected={settings.sessionSort === opt.value}
          compact={compact}
          p={p}
          onPress={() => onChangeSessionSort(opt.value)}
        />
      ))}

      <Divider p={p} />

      <OptionRow
        label="Sidebarly settings…"
        icon="SlidersHorizontal"
        compact={compact}
        p={p}
        onPress={() => {
          onClose();
          onOpenFullSettings();
        }}
      />
    </View>
  );

  if (Platform.OS === "web" && !compact) {
    const pos = clampPopoverPosition(anchor.right, anchor.bottom);
    return (
      <RNModal transparent visible animationType="none" onRequestClose={onClose}>
        <Pressable accessibilityLabel="Close quick settings" onPress={onClose} style={{ flex: 1 }}>
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: pos.left,
              top: pos.top,
              width: POPOVER_WIDTH,
              maxHeight: pos.maxHeight,
              backgroundColor: p.surface1,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: p.border,
              padding: 6,
              shadowColor: "#000000",
              shadowOpacity: p.isDark ? 0.48 : 0.14,
              shadowRadius: 16,
              shadowOffset: { width: 0, height: 8 },
              elevation: 10,
            }}
          >
            <ScrollView showsVerticalScrollIndicator={false}>{content}</ScrollView>
          </Pressable>
        </Pressable>
      </RNModal>
    );
  }

  return (
    <Modal title="Sidebar options" open onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Content contentContainerStyle={{ padding: 12 }}>{content}</Modal.Content>
    </Modal>
  );
}
