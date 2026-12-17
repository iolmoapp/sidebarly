import { useEffect, useState, type ReactNode } from "react";
import { Modal as RNModal, Platform, Pressable, Text, View } from "react-native";
import { Icon, Modal, ProviderIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { NewTabMenuItem, TerminalProfileItem } from "../shared/rpc";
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

export type FilterTypeMode = "all" | "sessions" | "terminals";
export type FilterStatusMode = "all" | "running" | "attention";

export interface PopoverAnchor {
  readonly left: number;
  readonly bottom: number;
}

export type QuickControlsAnchor = PopoverAnchor;

/** Opens down and to the right from the button's bottom-left corner, clamped inside viewport. */
function clampDownRightPosition(
  anchorLeft: number,
  anchorBottom: number,
  widthPx: number,
): { left: number; top: number; maxHeight: number } {
  const { width, height } = getViewportSize();
  const left = Math.max(VIEWPORT_PAD, Math.min(anchorLeft, width - widthPx - VIEWPORT_PAD));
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
  leading,
  shortcut,
  compact,
  p,
  onPress,
}: {
  label: string;
  selected?: boolean;
  icon?: string;
  leading?: ReactNode;
  shortcut?: string | null;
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
      {leading ? (
        <View style={{ width: 15, alignItems: "center", justifyContent: "center" }}>{leading}</View>
      ) : icon ? (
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
      {shortcut ? (
        <View
          style={{
            paddingHorizontal: 5,
            paddingVertical: 1.5,
            borderRadius: 5,
            backgroundColor: p.chipBg,
          }}
        >
          <Text style={{ color: p.foregroundMuted, fontSize: 11 }}>{shortcut}</Text>
        </View>
      ) : null}
      {selected ? <Icon name="Check" size={13.5} color={p.foreground} /> : null}
    </Pressable>
  );
}

function Divider({ p }: { p: SidebarPalette }) {
  return <View style={{ height: 1, backgroundColor: p.border, marginVertical: 5 }} />;
}

function DownRightPopoverShell({
  open,
  anchor,
  compact,
  modalTitle,
  closeLabel,
  width = POPOVER_WIDTH,
  p,
  onClose,
  children,
}: {
  open: boolean;
  anchor: PopoverAnchor;
  compact: boolean;
  modalTitle: string;
  closeLabel: string;
  width?: number;
  p: SidebarPalette;
  onClose(): void;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    return onEscapeKey(onClose);
  }, [open, onClose]);

  if (!open) return null;

  if (Platform.OS === "web" && !compact) {
    const pos = clampDownRightPosition(anchor.left, anchor.bottom, width);
    return (
      <RNModal transparent visible animationType="none" onRequestClose={onClose}>
        <Pressable accessibilityLabel={closeLabel} onPress={onClose} style={{ flex: 1 }}>
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: pos.left,
              top: pos.top,
              width,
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
            <ScrollView showsVerticalScrollIndicator={false}>{children}</ScrollView>
          </Pressable>
        </Pressable>
      </RNModal>
    );
  }

  return (
    <Modal title={modalTitle} open onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Modal.Content contentContainerStyle={{ padding: 12 }}>{children}</Modal.Content>
    </Modal>
  );
}

export function QuickControlsPopover({
  open,
  anchor,
  compact,
  settings,
  p,
  onClose,
  onChangeSearchScope,
  onToggleSearchIncludeArchived,
  onChangeProjectSort,
  onChangeWorkspaceSort,
  onChangeSessionSort,
  onOpenFullSettings,
}: {
  open: boolean;
  anchor: QuickControlsAnchor;
  compact: boolean;
  settings: SidebarlySettings;
  p: SidebarPalette;
  onClose(): void;
  onChangeSearchScope(scope: SearchScope): void;
  onToggleSearchIncludeArchived(): void;
  onChangeProjectSort(mode: SortMode): void;
  onChangeWorkspaceSort(mode: SortMode): void;
  onChangeSessionSort(mode: SortMode): void;
  onOpenFullSettings(): void;
}) {
  return (
    <DownRightPopoverShell
      open={open}
      anchor={anchor}
      compact={compact}
      modalTitle="Sidebar options"
      closeLabel="Close quick settings"
      p={p}
      onClose={onClose}
    >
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
    </DownRightPopoverShell>
  );
}

function formatProviderLabel(provider: string): string {
  const lower = provider.toLowerCase();
  if (lower === "claude" || lower === "claude-code") return "Claude";
  if (lower === "codex") return "Codex";
  if (lower === "antigravity" || lower === "agy") return "Antigravity";
  if (lower === "pi") return "Pi";
  if (lower === "opencode") return "OpenCode";
  if (lower === "gemini") return "Gemini";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function FilterPopover({
  open,
  anchor,
  compact,
  hostId,
  filterType,
  filterStatus,
  filterProviders,
  availableProviders,
  hasActiveFilters,
  p,
  onClose,
  onChangeType,
  onChangeStatus,
  onToggleProvider,
  onClearAll,
}: {
  open: boolean;
  anchor: PopoverAnchor;
  compact: boolean;
  hostId: string | null;
  filterType: FilterTypeMode;
  filterStatus: FilterStatusMode;
  filterProviders: ReadonlySet<string>;
  availableProviders: readonly string[];
  hasActiveFilters: boolean;
  p: SidebarPalette;
  onClose(): void;
  onChangeType(mode: FilterTypeMode): void;
  onChangeStatus(mode: FilterStatusMode): void;
  onToggleProvider(provider: string): void;
  onClearAll(): void;
}) {
  return (
    <DownRightPopoverShell
      open={open}
      anchor={anchor}
      compact={compact}
      modalTitle="Filter sidebar"
      closeLabel="Close filters"
      p={p}
      onClose={onClose}
    >
      <View style={{ gap: 1 }}>
        <SectionLabel label="Type" p={p} />
        <OptionRow
          label="All items"
          icon="Layers"
          selected={filterType === "all"}
          compact={compact}
          p={p}
          onPress={() => onChangeType("all")}
        />
        <OptionRow
          label="Sessions"
          icon="MessageSquare"
          selected={filterType === "sessions"}
          compact={compact}
          p={p}
          onPress={() => onChangeType("sessions")}
        />
        <OptionRow
          label="Terminals"
          icon="Terminal"
          selected={filterType === "terminals"}
          compact={compact}
          p={p}
          onPress={() => onChangeType("terminals")}
        />

        <Divider p={p} />

        <SectionLabel label="Status" p={p} />
        <OptionRow
          label="Any status"
          selected={filterStatus === "all"}
          compact={compact}
          p={p}
          onPress={() => onChangeStatus("all")}
        />
        <OptionRow
          label="Running"
          selected={filterStatus === "running"}
          leading={
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: p.statusRunning,
              }}
            />
          }
          compact={compact}
          p={p}
          onPress={() => onChangeStatus(filterStatus === "running" ? "all" : "running")}
        />
        <OptionRow
          label="Needs attention"
          selected={filterStatus === "attention"}
          leading={
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: p.statusSuccess,
              }}
            />
          }
          compact={compact}
          p={p}
          onPress={() => onChangeStatus(filterStatus === "attention" ? "all" : "attention")}
        />

        {availableProviders.length > 0 ? (
          <>
            <Divider p={p} />
            <SectionLabel label="Harnesses" p={p} />
            {availableProviders.map((provider) => (
              <OptionRow
                key={provider}
                label={formatProviderLabel(provider)}
                selected={filterProviders.has(provider)}
                leading={
                  hostId ? (
                    <ProviderIcon
                      provider={provider}
                      hostId={hostId}
                      size={13.5}
                      color={filterProviders.has(provider) ? p.foreground : p.foregroundMuted}
                    />
                  ) : undefined
                }
                icon={hostId ? undefined : "Bot"}
                compact={compact}
                p={p}
                onPress={() => onToggleProvider(provider)}
              />
            ))}
          </>
        ) : null}

        {hasActiveFilters ? (
          <>
            <Divider p={p} />
            <OptionRow
              label="Clear filters"
              icon="RotateCcw"
              compact={compact}
              p={p}
              onPress={() => {
                onClearAll();
                onClose();
              }}
            />
          </>
        ) : null}
      </View>
    </DownRightPopoverShell>
  );
}

function guessProfileProvider(profile: TerminalProfileItem): string {
  const hint = (profile.icon || profile.command || profile.name).toLowerCase();
  if (hint.includes("codex")) return "codex";
  if (hint === "pi" || hint.startsWith("pi ")) return "pi";
  if (hint.includes("agy") || hint.includes("antigravity")) return "antigravity";
  if (hint.includes("claude")) return "claude";
  if (hint.includes("opencode")) return "opencode";
  return profile.icon || profile.command;
}

export function WorkspaceNewTabPopover({
  open,
  anchor,
  workspaceTitle,
  hostId,
  compact,
  items,
  showHistorySeparator,
  terminalProfiles,
  p,
  onClose,
  onSelectItem,
  onSelectProfile,
  onEditProfiles,
}: {
  open: boolean;
  anchor: PopoverAnchor;
  workspaceTitle: string;
  hostId: string;
  compact: boolean;
  items: readonly NewTabMenuItem[];
  showHistorySeparator: boolean;
  terminalProfiles: readonly TerminalProfileItem[];
  p: SidebarPalette;
  onClose(): void;
  onSelectItem(item: NewTabMenuItem): void;
  onSelectProfile(profile: TerminalProfileItem): void;
  onEditProfiles?: () => void;
}) {
  let insertedHistorySep = false;

  return (
    <DownRightPopoverShell
      open={open}
      anchor={anchor}
      compact={compact}
      modalTitle={`New in ${workspaceTitle}`}
      closeLabel="Close new tab menu"
      width={244}
      p={p}
      onClose={onClose}
    >
      <View style={{ gap: 1 }}>
        {items.map((item) => {
          const needsSep =
            showHistorySeparator && !insertedHistorySep && item.kind === "history";
          if (needsSep) insertedHistorySep = true;
          return (
            <View key={item.id}>
              {needsSep ? <Divider p={p} /> : null}
              <OptionRow
                label={item.label}
                icon={item.icon}
                shortcut={item.shortcut}
                compact={compact}
                p={p}
                onPress={() => {
                  onClose();
                  onSelectItem(item);
                }}
              />
            </View>
          );
        })}

        {terminalProfiles.length > 0 ? (
          <>
            {items.length > 0 ? <Divider p={p} /> : null}
            <SectionLabel label="Terminal profiles" p={p} />
            {terminalProfiles.map((profile) => (
              <OptionRow
                key={profile.id}
                label={profile.name}
                leading={
                  <ProviderIcon
                    provider={guessProfileProvider(profile)}
                    hostId={hostId}
                    size={14}
                    color={p.foregroundMuted}
                  />
                }
                compact={compact}
                p={p}
                onPress={() => {
                  onClose();
                  onSelectProfile(profile);
                }}
              />
            ))}
            {onEditProfiles ? (
              <>
                <Divider p={p} />
                <OptionRow
                  label="Edit profiles"
                  compact={compact}
                  p={p}
                  onPress={() => {
                    onClose();
                    onEditProfiles();
                  }}
                />
              </>
            ) : null}
          </>
        ) : null}
      </View>
    </DownRightPopoverShell>
  );
}
