import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Linking,
  Pressable,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { z } from "zod";
import { browserRemoteCommandRpc, type BrowserCommandResult } from "../shared/rpc";
import {
  REMOTE_BROWSER_PANEL_ID,
  formatBrowserDefaultTitle,
  formatBrowserTabTitle,
  normalizeBrowserNavigationUrl,
  renameBrowserTabRemote,
  useSyncedBrowserState,
} from "./browser-sync";
import { RenameModal, type RenameDialogState } from "./context-menu";
import { buildPalette } from "./theme";
import { useSidebarlyHost } from "./workspace-layout";

export { REMOTE_BROWSER_PANEL_ID };

export const remoteBrowserPanelParamsSchema = z.object({
  browserId: z.string(),
});

export type RemoteBrowserPanelParams = z.infer<typeof remoteBrowserPanelParamsSchema>;

interface FrameSnapshot {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}

const POLL_INTERVAL_MS = 1_200;

export function RemoteBrowserPanel({
  theme,
  layout,
  workspaceId,
  params,
  tab,
}: PluginWorkspacePanelProps<RemoteBrowserPanelParams>) {
  const { browserId } = params;
  const { setTitle } = tab;
  const toast = useToast();
  const sendCommand = useRpc(browserRemoteCommandRpc);
  const { workspaceLayout } = useSidebarlyHost();
  const browserState = useSyncedBrowserState();
  const syncedTab = browserState.byId.get(browserId) ?? null;
  const hostOnline = browserState.hostOnline;
  const p = useMemo(() => buildPalette(theme), [theme]);
  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  const [urlInput, setUrlInput] = useState(() =>
    syncedTab?.url && syncedTab.url !== "about:blank" ? syncedTab.url : "",
  );
  const [urlFocused, setUrlFocused] = useState(false);
  const [liveMeta, setLiveMeta] = useState<{
    url: string;
    title: string;
    customTitle: string | null;
    isLoading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
  }>(() => ({
    url: syncedTab?.url ?? "about:blank",
    title: syncedTab?.title ?? "",
    customTitle: syncedTab?.customTitle ?? null,
    isLoading: syncedTab?.isLoading ?? false,
    canGoBack: syncedTab?.canGoBack ?? false,
    canGoForward: syncedTab?.canGoForward ?? false,
  }));

  const [frame, setFrame] = useState<FrameSnapshot | null>(null);
  const [noFrameBlank, setNoFrameBlank] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [typeDraft, setTypeDraft] = useState("");
  const [viewportBox, setViewportBox] = useState({ width: 0, height: 0 });
  const [tapDot, setTapDot] = useState<{ x: number; y: number } | null>(null);
  const [renameDialog, setRenameDialog] = useState<RenameDialogState | null>(null);
  const [isTabFocused, setIsTabFocused] = useState(true);

  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const sawLiveTabRef = useRef(Boolean(syncedTab));
  const refreshTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const t of refreshTimersRef.current) clearTimeout(t);
      refreshTimersRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (!workspaceLayout) {
      setIsTabFocused(true);
      return;
    }
    let handle: ReturnType<typeof workspaceLayout>;
    try {
      handle = workspaceLayout(workspaceId);
    } catch {
      setIsTabFocused(true);
      return;
    }
    const updateFocus = () => {
      try {
        const state = handle.get();
        setIsTabFocused(!state.focusedTabId || state.focusedTabId === tab.id);
      } catch {
        setIsTabFocused(true);
      }
    };
    updateFocus();
    return handle.subscribe(updateFocus);
  }, [workspaceLayout, workspaceId, tab.id]);

  useEffect(() => {
    if (!syncedTab) return;
    sawLiveTabRef.current = true;
    setLiveMeta((prev) => ({
      url: syncedTab.url || prev.url,
      title: syncedTab.title ?? prev.title,
      customTitle: syncedTab.customTitle ?? null,
      isLoading: syncedTab.isLoading ?? prev.isLoading,
      canGoBack: syncedTab.canGoBack ?? prev.canGoBack,
      canGoForward: syncedTab.canGoForward ?? prev.canGoForward,
    }));
  }, [syncedTab]);

  const effectiveUrl = syncedTab?.url || liveMeta.url || "about:blank";
  const effectiveTitle = syncedTab?.title || liveMeta.title || "";
  const effectiveCustomTitle = syncedTab ? (syncedTab.customTitle ?? null) : liveMeta.customTitle;
  const effectiveCanGoBack = syncedTab?.canGoBack ?? liveMeta.canGoBack;
  const effectiveCanGoForward = syncedTab?.canGoForward ?? liveMeta.canGoForward;
  const effectiveIsLoading = syncedTab?.isLoading ?? liveMeta.isLoading;
  const displayTitle = formatBrowserTabTitle({
    customTitle: effectiveCustomTitle,
    title: effectiveTitle,
    url: effectiveUrl,
  });
  const defaultTitle = formatBrowserDefaultTitle({
    title: effectiveTitle,
    url: effectiveUrl,
  });

  useEffect(() => {
    setTitle(displayTitle);
  }, [displayTitle, setTitle]);

  useEffect(() => {
    if (!urlFocused) {
      setUrlInput(effectiveUrl === "about:blank" ? "" : effectiveUrl);
    }
  }, [effectiveUrl, urlFocused]);

  const applyMetaFromResult = useCallback((res: BrowserCommandResult) => {
    if (
      res.url === undefined &&
      res.title === undefined &&
      res.customTitle === undefined &&
      res.isLoading === undefined &&
      res.canGoBack === undefined &&
      res.canGoForward === undefined
    ) {
      return;
    }
    setLiveMeta((prev) => ({
      url: res.url ?? prev.url,
      title: res.title ?? prev.title,
      customTitle: res.customTitle !== undefined ? res.customTitle : prev.customTitle,
      isLoading: res.isLoading ?? prev.isLoading,
      canGoBack: res.canGoBack ?? prev.canGoBack,
      canGoForward: res.canGoForward ?? prev.canGoForward,
    }));
  }, []);

  const captureFrame = useCallback(
    async (explicit = false) => {
      if (!mountedRef.current || !hostOnline) return;
      if (inFlightRef.current && !explicit) return;
      inFlightRef.current = true;
      try {
        const res = await sendCommand({
          command: "screenshot",
          workspaceId,
          browserId,
        });
        if (!mountedRef.current) return;
        applyMetaFromResult(res);
        if (res.ok && res.dataBase64) {
          const mime = res.mimeType || "image/png";
          setFrame({
            uri: `data:${mime};base64,${res.dataBase64}`,
            width: res.width && res.width > 0 ? res.width : 1280,
            height: res.height && res.height > 0 ? res.height : 800,
          });
          setNoFrameBlank(false);
          setLastError(null);
        } else if (res.error === "screenshot_no_frame") {
          setNoFrameBlank(true);
          setLastError(null);
        } else if (res.error) {
          setLastError(res.error);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setLastError(err instanceof Error ? err.message : "Could not fetch browser frame.");
      } finally {
        inFlightRef.current = false;
      }
    },
    [hostOnline, sendCommand, workspaceId, browserId, applyMetaFromResult],
  );

  const scheduleFollowUpCaptures = useCallback(
    (delaysMs: readonly number[] = [220, 750]) => {
      for (const ms of delaysMs) {
        const timer = setTimeout(() => {
          refreshTimersRef.current = refreshTimersRef.current.filter((t) => t !== timer);
          void captureFrame(true);
        }, ms);
        refreshTimersRef.current.push(timer);
      }
    },
    [captureFrame],
  );

  useEffect(() => {
    if (!hostOnline || !isTabFocused) return;
    void captureFrame(true);
    const interval = setInterval(() => {
      void captureFrame(false);
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [hostOnline, isTabFocused, captureFrame]);

  const handleRename = useCallback(() => {
    setRenameDialog({
      modalTitle: "Rename browser tab",
      currentName: effectiveCustomTitle || displayTitle,
      placeholder: defaultTitle,
      hint: `Leave blank to restore the page title (${defaultTitle}).`,
      allowEmpty: true,
      onSave: async (nextTitle) => {
        try {
          await renameBrowserTabRemote(browserId, nextTitle);
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "Could not rename browser tab");
          throw err;
        }
      },
    });
  }, [effectiveCustomTitle, displayTitle, defaultTitle, browserId, toast]);

  const handleCopyId = useCallback(() => {
    void copyText(browserId)
      .then(() => toast.show("Copied browser ID"))
      .catch(() => toast.error("Failed to copy"));
  }, [browserId, toast]);

  const handleOpenExternal = useCallback(() => {
    if (!/^https?:\/\//i.test(effectiveUrl)) return;
    void Linking.openURL(effectiveUrl).catch(() => toast.error("Could not open URL"));
  }, [effectiveUrl, toast]);

  const handleNavigate = useCallback(async () => {
    const normalized = normalizeBrowserNavigationUrl(urlInput);
    if (!normalized) {
      toast.error("Enter a valid URL (e.g. https://example.com or localhost:3000)");
      return;
    }
    setBusy(true);
    setLastError(null);
    setUrlFocused(false);
    try {
      const res = await sendCommand({
        command: "navigate",
        workspaceId,
        browserId,
        url: normalized,
      });
      if (!mountedRef.current) return;
      applyMetaFromResult(res);
      if (!res.ok) {
        setLastError(res.error ?? "Navigation failed.");
      } else {
        setNoFrameBlank(false);
        scheduleFollowUpCaptures([250, 800, 1600]);
      }
    } catch (err) {
      if (mountedRef.current) {
        setLastError(err instanceof Error ? err.message : "Navigation failed.");
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [urlInput, sendCommand, workspaceId, browserId, applyMetaFromResult, scheduleFollowUpCaptures, toast]);

  const handleNavAction = useCallback(
    async (action: "back" | "forward" | "reload") => {
      setBusy(true);
      try {
        const res = await sendCommand({ command: action, workspaceId, browserId });
        if (!mountedRef.current) return;
        applyMetaFromResult(res);
        if (!res.ok && res.error) {
          toast.error(res.error);
        } else {
          scheduleFollowUpCaptures([250, 850]);
        }
      } catch (err) {
        if (mountedRef.current) {
          toast.error(err instanceof Error ? err.message : `Could not ${action}`);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [sendCommand, workspaceId, browserId, applyMetaFromResult, scheduleFollowUpCaptures, toast],
  );

  const handleScroll = useCallback(
    async (deltaY: number) => {
      try {
        const res = await sendCommand({
          command: "scroll",
          workspaceId,
          browserId,
          deltaX: 0,
          deltaY,
        });
        if (res.ok) scheduleFollowUpCaptures([180]);
      } catch {
        // Ignore transient scroll errors.
      }
    },
    [sendCommand, workspaceId, browserId, scheduleFollowUpCaptures],
  );

  const handleSendText = useCallback(async () => {
    if (!typeDraft) return;
    const text = typeDraft;
    setTypeDraft("");
    try {
      const res = await sendCommand({ command: "type", workspaceId, browserId, text });
      if (!res.ok && res.error) toast.error(res.error);
      else scheduleFollowUpCaptures([180]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not send text");
    }
  }, [typeDraft, sendCommand, workspaceId, browserId, scheduleFollowUpCaptures, toast]);

  const handleKeypress = useCallback(
    async (key: string) => {
      try {
        const res = await sendCommand({ command: "keypress", workspaceId, browserId, key });
        if (!res.ok && res.error) toast.error(res.error);
        else scheduleFollowUpCaptures([200, 700]);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : `Could not send ${key}`);
      }
    },
    [sendCommand, workspaceId, browserId, scheduleFollowUpCaptures, toast],
  );

  const handleCloseLocalTab = useCallback(() => {
    try {
      workspaceLayout?.(workspaceId).close(tab.id);
    } catch {
      // Ignore if already closed.
    }
  }, [workspaceLayout, workspaceId, tab.id]);

  // Fit the screenshot aspect ratio inside the available viewport container for exact tap mapping.
  const fittedSize = useMemo(() => {
    if (!frame || viewportBox.width <= 0 || viewportBox.height <= 0) {
      return { width: 0, height: 0 };
    }
    const aspect = frame.width / Math.max(1, frame.height);
    let drawW = viewportBox.width;
    let drawH = drawW / aspect;
    if (drawH > viewportBox.height) {
      drawH = viewportBox.height;
      drawW = drawH * aspect;
    }
    return {
      width: Math.max(1, Math.floor(drawW)),
      height: Math.max(1, Math.floor(drawH)),
    };
  }, [frame, viewportBox]);

  const handleImagePress = useCallback(
    (ev: GestureResponderEvent) => {
      if (!hostOnline || fittedSize.width <= 0 || fittedSize.height <= 0) return;
      const ne = ev.nativeEvent as GestureResponderEvent["nativeEvent"] & {
        offsetX?: number;
        offsetY?: number;
      };
      const locationX = typeof ne.locationX === "number" ? ne.locationX : (ne.offsetX ?? 0);
      const locationY = typeof ne.locationY === "number" ? ne.locationY : (ne.offsetY ?? 0);
      const nx = Math.max(0, Math.min(1, locationX / fittedSize.width));
      const ny = Math.max(0, Math.min(1, locationY / fittedSize.height));
      setTapDot({ x: locationX, y: locationY });
      setTimeout(() => {
        if (mountedRef.current) setTapDot(null);
      }, 420);

      void sendCommand({ command: "tap", workspaceId, browserId, nx, ny })
        .then((res) => {
          if (!mountedRef.current) return;
          if (res.ok && res.editable) {
            setKeyboardOpen(true);
          }
          scheduleFollowUpCaptures([220, 750]);
        })
        .catch(() => {});
    },
    [hostOnline, fittedSize, sendCommand, workspaceId, browserId, scheduleFollowUpCaptures],
  );

  const onViewportLayout = useCallback((ev: LayoutChangeEvent) => {
    const { width, height } = ev.nativeEvent.layout;
    setViewportBox((prev) =>
      Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
        ? prev
        : { width, height },
    );
  }, []);

  const isTrueBlankUrl = effectiveUrl === "about:blank";
  const isNoFrameState = isTrueBlankUrl || (noFrameBlank && !frame);
  const tabClosedRemotely = hostOnline && sawLiveTabRef.current && !syncedTab;
  const canOpenExternal = /^https?:\/\//i.test(effectiveUrl);
  const iconBtnSize = layout.compact ? 32 : 28;

  const renderToolbarIcon = (options: {
    icon: string;
    label: string;
    onPress: () => void;
    disabled?: boolean;
    active?: boolean;
  }) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={options.label}
      disabled={options.disabled}
      onPress={options.onPress}
      style={({ pressed }) => ({
        width: iconBtnSize,
        height: iconBtnSize,
        borderRadius: 7,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: options.active
          ? p.activeFill
          : pressed && !options.disabled
            ? p.pressed
            : "transparent",
        opacity: options.disabled ? 0.35 : 1,
      })}
    >
      <Icon
        name={options.icon}
        size={layout.compact ? 17 : 15}
        color={options.active ? p.foreground : p.foregroundMuted}
      />
    </Pressable>
  );

  return (
    <View style={{ flex: 1, backgroundColor: p.surface0 }}>
      {/* Top address & navigation bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: layout.compact ? 8 : 10,
          paddingVertical: 6,
          borderBottomWidth: 1,
          borderBottomColor: p.border,
          backgroundColor: p.surface1,
        }}
      >
        {renderToolbarIcon({
          icon: "ChevronLeft",
          label: "Back",
          disabled: !hostOnline || !effectiveCanGoBack || busy,
          onPress: () => void handleNavAction("back"),
        })}
        {renderToolbarIcon({
          icon: "ChevronRight",
          label: "Forward",
          disabled: !hostOnline || !effectiveCanGoForward || busy,
          onPress: () => void handleNavAction("forward"),
        })}
        {renderToolbarIcon({
          icon: "RotateCw",
          label: "Reload",
          disabled: !hostOnline || busy,
          onPress: () => void handleNavAction("reload"),
        })}

        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            height: layout.compact ? 34 : 30,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: urlFocused ? p.accent : p.border,
            backgroundColor: p.surface0,
            paddingHorizontal: 9,
            gap: 6,
          }}
        >
          <Icon name="Globe" size={13} color={p.foregroundMuted} />
          <TextInput
            value={urlInput}
            onChangeText={setUrlInput}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onSubmitEditing={() => void handleNavigate()}
            editable={hostOnline && !tabClosedRemotely}
            placeholder="Enter URL (https://… or localhost:3000)"
            placeholderTextColor={p.foregroundDim}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="go"
            selectTextOnFocus
            style={{
              flex: 1,
              color: p.foreground,
              fontSize: layout.compact ? baseFont - 1 : smFont + 0.5,
              paddingVertical: 0,
            }}
          />
          {urlFocused && urlInput.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Navigate"
              onPress={() => void handleNavigate()}
              style={{
                paddingHorizontal: 7,
                paddingVertical: 3,
                borderRadius: 5,
                backgroundColor: p.accent,
              }}
            >
              <Text style={{ color: p.accentForeground, fontSize: 11, fontWeight: "600" }}>Go</Text>
            </Pressable>
          ) : null}
        </View>

        {renderToolbarIcon({
          icon: "Copy",
          label: "Copy browser ID",
          onPress: handleCopyId,
        })}
        {canOpenExternal
          ? renderToolbarIcon({
              icon: "ExternalLink",
              label: "Open in device browser",
              onPress: handleOpenExternal,
            })
          : null}
      </View>

      {/* Main viewport */}
      <View
        onLayout={onViewportLayout}
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: p.surface0,
          overflow: "hidden",
        }}
      >
        {!hostOnline ? (
          <View style={{ padding: 24, alignItems: "center", gap: 10, maxWidth: 340 }}>
            <Icon name="WifiOff" size={28} color={p.foregroundMuted} />
            <Text style={{ color: p.foreground, fontSize: baseFont + 1, fontWeight: "600", textAlign: "center" }}>
              Mac Desktop browser is offline
            </Text>
            <Text style={{ color: p.foregroundMuted, fontSize: smFont + 1, textAlign: "center", lineHeight: 18 }}>
              Open Paseo Desktop on your Mac to view and interact with this browser tab remotely.
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 4 }}>
              <Pressable
                accessibilityRole="button"
                onPress={handleCopyId}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: p.border,
                  backgroundColor: pressed ? p.pressed : p.surface1,
                })}
              >
                <Icon name="Copy" size={14} color={p.foreground} />
                <Text style={{ color: p.foreground, fontSize: smFont + 1 }}>
                  Copy ID ({browserId.slice(0, 7)})
                </Text>
              </Pressable>
              {canOpenExternal ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={handleOpenExternal}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 8,
                    backgroundColor: p.accent,
                    opacity: pressed ? 0.85 : 1,
                  })}
                >
                  <Icon name="ExternalLink" size={14} color={p.accentForeground} />
                  <Text style={{ color: p.accentForeground, fontSize: smFont + 1, fontWeight: "600" }}>
                    Open on phone
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : tabClosedRemotely ? (
          <View style={{ padding: 24, alignItems: "center", gap: 10, maxWidth: 320 }}>
            <Icon name="Globe" size={28} color={p.foregroundMuted} />
            <Text style={{ color: p.foreground, fontSize: baseFont + 1, fontWeight: "600", textAlign: "center" }}>
              Browser tab closed on Mac
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={handleCloseLocalTab}
              style={({ pressed }) => ({
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: p.accent,
                opacity: pressed ? 0.85 : 1,
              })}
            >
              <Text style={{ color: p.accentForeground, fontSize: smFont + 1, fontWeight: "600" }}>
                Close tab
              </Text>
            </Pressable>
          </View>
        ) : frame && fittedSize.width > 0 && fittedSize.height > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remote browser viewport for ${displayTitle}. Tap to click page.`}
            onPress={handleImagePress}
            style={{
              width: fittedSize.width,
              height: fittedSize.height,
              position: "relative",
              backgroundColor: "#ffffff",
            }}
          >
            <Image
              source={{ uri: frame.uri }}
              resizeMode="contain"
              style={{
                width: fittedSize.width,
                height: fittedSize.height,
              }}
            />
            {tapDot ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: tapDot.x - 10,
                  top: tapDot.y - 10,
                  width: 20,
                  height: 20,
                  borderRadius: 10,
                  borderWidth: 2,
                  borderColor: p.accent,
                  backgroundColor: "rgba(76,139,245,0.22)",
                }}
              />
            ) : null}
          </Pressable>
        ) : isNoFrameState ? (
          <View style={{ padding: 24, alignItems: "center", gap: 10, maxWidth: 340 }}>
            <Icon name="Globe" size={28} color={p.foregroundMuted} />
            <Text
              numberOfLines={2}
              style={{
                color: p.foreground,
                fontSize: baseFont + 1,
                fontWeight: "600",
                textAlign: "center",
              }}
            >
              {isTrueBlankUrl ? displayTitle : displayTitle}
            </Text>
            {!isTrueBlankUrl ? (
              <Text
                numberOfLines={2}
                style={{ color: p.foregroundDim, fontSize: smFont, textAlign: "center" }}
              >
                {effectiveUrl}
              </Text>
            ) : null}
            <Text
              style={{
                color: p.foregroundMuted,
                fontSize: smFont + 1,
                textAlign: "center",
                lineHeight: 18,
              }}
            >
              {isTrueBlankUrl
                ? "Enter a URL above to load a page in this Mac browser tab."
                : "No live frame from Mac yet (page may be loading or failed to reach the address)."}
            </Text>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "center",
                gap: 8,
                marginTop: 2,
              }}
            >
              {!isTrueBlankUrl ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void captureFrame(true)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: p.border,
                    backgroundColor: pressed ? p.pressed : p.surface1,
                  })}
                >
                  <Icon name="RefreshCw" size={13} color={p.foreground} />
                  <Text style={{ color: p.foreground, fontSize: smFont }}>Retry</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={handleCopyId}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: p.border,
                  backgroundColor: pressed ? p.pressed : p.surface1,
                })}
              >
                <Icon name="Copy" size={13} color={p.foregroundMuted} />
                <Text style={{ color: p.foregroundMuted, fontSize: smFont }}>
                  {browserId.slice(0, 7)}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={{ padding: 24, alignItems: "center", gap: 8, maxWidth: 320 }}>
            <Text style={{ color: p.foregroundMuted, fontSize: smFont + 1, textAlign: "center" }}>
              {lastError ? lastError : "Loading live browser frame…"}
            </Text>
            {lastError ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void captureFrame(true)}
                style={({ pressed }) => ({
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: p.border,
                  backgroundColor: pressed ? p.pressed : p.surface1,
                })}
              >
                <Text style={{ color: p.foreground, fontSize: smFont + 1 }}>Retry</Text>
              </Pressable>
            ) : null}
          </View>
        )}
      </View>

      {/* Expandable remote keyboard bar */}
      {keyboardOpen && hostOnline && !tabClosedRemotely ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 8,
            paddingVertical: 6,
            borderTopWidth: 1,
            borderTopColor: p.border,
            backgroundColor: p.surface1,
          }}
        >
          <TextInput
            autoFocus
            value={typeDraft}
            onChangeText={setTypeDraft}
            onSubmitEditing={() => void handleSendText()}
            placeholder="Type into focused element…"
            placeholderTextColor={p.foregroundDim}
            returnKeyType="send"
            style={{
              flex: 1,
              height: 34,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: p.border,
              backgroundColor: p.surface0,
              color: p.foreground,
              paddingHorizontal: 10,
              fontSize: baseFont - 1,
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send text"
            onPress={() => void handleSendText()}
            style={({ pressed }) => ({
              paddingHorizontal: 10,
              height: 34,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: p.accent,
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text style={{ color: p.accentForeground, fontSize: smFont + 0.5, fontWeight: "600" }}>
              Send
            </Text>
          </Pressable>
          {(["Enter", "Backspace", "Escape"] as const).map((keyName) => (
            <Pressable
              key={keyName}
              accessibilityRole="button"
              accessibilityLabel={`Send ${keyName} key`}
              onPress={() => void handleKeypress(keyName)}
              style={({ pressed }) => ({
                paddingHorizontal: 8,
                height: 34,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: p.border,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.pressed : p.surface0,
              })}
            >
              <Text style={{ color: p.foreground, fontSize: smFont - 0.5 }}>
                {keyName === "Backspace" ? "⌫" : keyName === "Escape" ? "Esc" : "↵"}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {/* Compact bottom control strip */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 8,
          paddingVertical: 5,
          borderTopWidth: 1,
          borderTopColor: p.border,
          backgroundColor: p.surface1,
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {renderToolbarIcon({
            icon: "ChevronUp",
            label: "Scroll up",
            disabled: !hostOnline || tabClosedRemotely,
            onPress: () => void handleScroll(-380),
          })}
          {renderToolbarIcon({
            icon: "ChevronDown",
            label: "Scroll down",
            disabled: !hostOnline || tabClosedRemotely,
            onPress: () => void handleScroll(380),
          })}
          {renderToolbarIcon({
            icon: "Keyboard",
            label: keyboardOpen ? "Hide keyboard input" : "Type into page",
            disabled: !hostOnline || tabClosedRemotely,
            active: keyboardOpen,
            onPress: () => setKeyboardOpen((v) => !v),
          })}
          {renderToolbarIcon({
            icon: "RefreshCw",
            label: "Refresh frame",
            disabled: !hostOnline || tabClosedRemotely,
            onPress: () => void captureFrame(true),
          })}
          {renderToolbarIcon({
            icon: "Pencil",
            label: "Rename browser tab",
            onPress: handleRename,
          })}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy browser ID"
            onPress={handleCopyId}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 7,
              paddingVertical: 3,
              borderRadius: 6,
              backgroundColor: pressed ? p.pressed : p.chipBg,
            })}
          >
            <Icon name="Copy" size={11} color={p.foregroundMuted} />
            <Text style={{ color: p.foregroundMuted, fontSize: 11 }}>
              {browserId.slice(0, 7)}
            </Text>
          </Pressable>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 3.5,
                backgroundColor: !hostOnline
                  ? p.statusDanger
                  : effectiveIsLoading || busy
                    ? p.statusWarning
                    : p.statusSuccess,
              }}
            />
            <Text style={{ color: p.foregroundMuted, fontSize: 11 }}>
              {!hostOnline ? "Offline" : effectiveIsLoading || busy ? "Loading" : "Live"}
            </Text>
          </View>
        </View>
      </View>

      <RenameModal dialog={renameDialog} onClose={() => setRenameDialog(null)} p={p} />
    </View>
  );
}
