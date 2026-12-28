import { Fragment, useEffect, useState } from "react";
import { Keyboard, Modal as RNModal, Platform, Pressable, Text, View } from "react-native";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { SidebarPalette } from "./theme";
import { getViewportSize, onEscapeKey } from "./web";

export interface ContextMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
  onPress(): void;
}

export interface ContextMenuState {
  readonly title: string;
  readonly subtitle?: string;
  readonly x: number;
  readonly y: number;
  readonly items: readonly ContextMenuItem[];
}

const MENU_WIDTH = 220;
const ROW_ESTIMATE = 34;
const VIEWPORT_PAD = 8;

function clampPosition(x: number, y: number, count: number): { left: number; top: number } {
  const { width, height } = getViewportSize();
  const estHeight = 40 + count * ROW_ESTIMATE;
  return {
    left: Math.max(VIEWPORT_PAD, Math.min(x, width - MENU_WIDTH - VIEWPORT_PAD)),
    top: Math.max(VIEWPORT_PAD, Math.min(y, height - estHeight - VIEWPORT_PAD)),
  };
}

function MenuActionRow({
  item,
  compact,
  p,
  onSelect,
}: {
  item: ContextMenuItem;
  compact: boolean;
  p: SidebarPalette;
  onSelect(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const color = item.disabled
    ? p.foregroundDim
    : item.danger
      ? p.statusDanger
      : p.foreground;
  const iconColor = item.disabled
    ? p.foregroundDim
    : item.danger
      ? p.statusDanger
      : p.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.label}
      disabled={item.disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onSelect}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 9,
        minHeight: compact ? 42 : 30,
        paddingHorizontal: compact ? 12 : 10,
        paddingVertical: compact ? 8 : 5,
        borderRadius: 6,
        backgroundColor: pressed
          ? p.pressed
          : hovered && !item.disabled
            ? p.hover
            : "transparent",
        opacity: item.disabled ? 0.5 : 1,
      })}
    >
      {item.icon ? (
        <View style={{ width: 16, alignItems: "center", justifyContent: "center" }}>
          <Icon name={item.icon} size={compact ? 16 : 14} color={iconColor} />
        </View>
      ) : null}
      <Text
        numberOfLines={1}
        style={{
          flex: 1,
          color,
          fontSize: compact ? 14 : 13,
          fontWeight: item.danger ? "500" : "400",
        }}
      >
        {item.label}
      </Text>
    </Pressable>
  );
}

export function ContextMenuHost({
  menu,
  compact,
  onClose,
  p,
}: {
  menu: ContextMenuState | null;
  compact: boolean;
  onClose(): void;
  p: SidebarPalette;
}) {
  useEffect(() => {
    if (!menu) return;
    return onEscapeKey(onClose);
  }, [menu, onClose]);

  if (!menu) return null;

  if (Platform.OS === "web" && !compact) {
    const pos = clampPosition(menu.x, menu.y, menu.items.length);
    return (
      <RNModal transparent visible animationType="none" onRequestClose={onClose}>
        <Pressable accessibilityLabel="Close menu" onPress={onClose} style={{ flex: 1 }}>
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: pos.left,
              top: pos.top,
              width: MENU_WIDTH,
              backgroundColor: p.surface1,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: p.border,
              padding: 5,
              shadowColor: "#000000",
              shadowOpacity: p.isDark ? 0.45 : 0.14,
              shadowRadius: 14,
              shadowOffset: { width: 0, height: 6 },
              elevation: 8,
            }}
          >
            <View style={{ paddingHorizontal: 10, paddingVertical: 5 }}>
              <Text
                numberOfLines={1}
                style={{ color: p.foregroundMuted, fontSize: 11, fontWeight: "600" }}
              >
                {menu.title}
              </Text>
              {menu.subtitle ? (
                <Text
                  numberOfLines={1}
                  style={{ color: p.foregroundDim, fontSize: 10.5, marginTop: 1 }}
                >
                  {menu.subtitle}
                </Text>
              ) : null}
            </View>
            <View style={{ height: 1, backgroundColor: p.border, marginVertical: 4 }} />
            {menu.items.map((item) => (
              <Fragment key={item.id}>
                {item.separatorBefore ? (
                  <View style={{ height: 1, backgroundColor: p.border, marginVertical: 4 }} />
                ) : null}
                <MenuActionRow
                  item={item}
                  compact={false}
                  p={p}
                  onSelect={() => {
                    onClose();
                    item.onPress();
                  }}
                />
              </Fragment>
            ))}
          </Pressable>
        </Pressable>
      </RNModal>
    );
  }

  return (
    <Modal title={menu.title} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content contentContainerStyle={{ padding: 12, gap: 4 }}>
        {menu.subtitle ? (
          <Text
            numberOfLines={1}
            style={{
              color: p.foregroundMuted,
              fontSize: 12,
              paddingHorizontal: 12,
              paddingBottom: 6,
            }}
          >
            {menu.subtitle}
          </Text>
        ) : null}
        {menu.items.map((item) => (
          <Fragment key={item.id}>
            {item.separatorBefore ? (
              <View style={{ height: 1, backgroundColor: p.border, marginVertical: 6 }} />
            ) : null}
            <MenuActionRow
              item={item}
              compact
              p={p}
              onSelect={() => {
                onClose();
                item.onPress();
              }}
            />
          </Fragment>
        ))}
      </Modal.Content>
    </Modal>
  );
}

export interface RenameDialogState {
  readonly modalTitle: string;
  readonly currentName: string;
  readonly placeholder: string;
  readonly hint?: string;
  readonly allowEmpty?: boolean;
  onSave(nextTitle: string | null): Promise<void>;
}

export function RenameModal({
  dialog,
  onClose,
  p,
}: {
  dialog: RenameDialogState | null;
  onClose(): void;
  p: SidebarPalette;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (dialog) {
      setDraft(dialog.currentName);
      setBusy(false);
    }
  }, [dialog]);

  if (!dialog) return null;

  const trimmed = draft.trim();
  const canSave = !busy && (dialog.allowEmpty || trimmed.length > 0);

  const dismissWithKeyboard = () => {
    Keyboard.dismiss();
    onClose();
  };

  const submit = async () => {
    if (!canSave) return;
    setBusy(true);
    try {
      await dialog.onSave(trimmed.length > 0 ? trimmed : null);
      Keyboard.dismiss();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={dialog.modalTitle}
      open
      onOpenChange={(open) => !open && !busy && dismissWithKeyboard()}
    >
      <Modal.Content contentContainerStyle={{ padding: 16, gap: 14 }}>
        <TextInput
          autoFocus
          value={draft}
          onChangeText={setDraft}
          placeholder={dialog.placeholder}
          placeholderTextColor={p.foregroundDim}
          onSubmitEditing={() => void submit()}
          style={{
            color: p.foreground,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
            fontSize: 14,
          }}
        />
        {dialog.hint ? (
          <Text style={{ color: p.foregroundMuted, fontSize: 12 }}>{dialog.hint}</Text>
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={dismissWithKeyboard}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: p.border,
              backgroundColor: pressed ? p.pressed : p.surface1,
            })}
          >
            <Text style={{ color: p.foreground, fontSize: 13 }}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={!canSave}
            onPress={() => void submit()}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: p.accent,
              opacity: !canSave ? 0.5 : pressed ? 0.85 : 1,
            })}
          >
            <Text style={{ color: p.accentForeground, fontSize: 13, fontWeight: "600" }}>
              {busy ? "Saving…" : "Save"}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

export interface ConfirmDialogState {
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  readonly danger?: boolean;
  onConfirm(): Promise<void>;
}

export function ConfirmActionModal({
  dialog,
  onClose,
  p,
}: {
  dialog: ConfirmDialogState | null;
  onClose(): void;
  p: SidebarPalette;
}) {
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (dialog) setBusy(false);
  }, [dialog]);

  if (!dialog) return null;

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await dialog.onConfirm();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={dialog.title} open onOpenChange={(open) => !open && !busy && onClose()}>
      <Modal.Content contentContainerStyle={{ padding: 16, gap: 16 }}>
        <Text style={{ color: p.foreground, fontSize: 13.5, lineHeight: 20 }}>{dialog.body}</Text>
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={onClose}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: p.border,
              backgroundColor: pressed ? p.pressed : p.surface1,
            })}
          >
            <Text style={{ color: p.foreground, fontSize: 13 }}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void confirm()}
            style={({ pressed }) => ({
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              backgroundColor: dialog.danger ? p.statusDanger : p.accent,
              opacity: busy ? 0.6 : pressed ? 0.85 : 1,
            })}
          >
            <Text
              style={{
                color: dialog.danger ? "#ffffff" : p.accentForeground,
                fontSize: 13,
                fontWeight: "600",
              }}
            >
              {busy ? "Working…" : dialog.confirmLabel}
            </Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
