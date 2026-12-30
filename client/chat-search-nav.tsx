import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import { searchAgentMatchesRpc, type ChatSearchMatch } from "../shared/rpc";
import { searchAgentMatchesForHost } from "./host-rpc";
import {
  clearWebSearchHighlight,
  onEscapeKey,
  scheduleWebSearchRaf,
  scrollAndHighlightWebSearchMatch,
  scrollWebChatToTop,
} from "./web";

export interface ActiveChatSearch {
  readonly agentId: string;
  readonly hostId: string;
  readonly query: string;
  readonly requestId: number;
}

export interface ChatSearchTheme {
  readonly surface1: string;
  readonly surface2: string;
  readonly border: string;
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly accent: string;
}

const DEFAULT_CHAT_SEARCH_THEME: ChatSearchTheme = {
  surface1: "#18181b",
  surface2: "#27272a",
  border: "#3f3f46",
  foreground: "#f4f4f5",
  foregroundMuted: "#a1a1aa",
  accent: "#22c55e",
};

interface ChatSearchStore {
  active: ActiveChatSearch | null;
  theme: ChatSearchTheme;
  nextReqId: number;
  readonly listeners: Set<() => void>;
  ownSearchMatches:
    | ((
        input: RpcInput<typeof searchAgentMatchesRpc>,
      ) => Promise<RpcOutput<typeof searchAgentMatchesRpc>>)
    | null;
  getOwnHostId: () => string | null;
}

const STORE_KEY = Symbol.for("sidebarly.chatSearchStore.v1");

function getStore(): ChatSearchStore {
  const g = globalThis as Record<symbol, unknown>;
  let store = g[STORE_KEY] as ChatSearchStore | undefined;
  if (!store) {
    store = {
      active: null,
      theme: DEFAULT_CHAT_SEARCH_THEME,
      nextReqId: 0,
      listeners: new Set(),
      ownSearchMatches: null,
      getOwnHostId: () => null,
    };
    g[STORE_KEY] = store;
  }
  return store;
}

function notifyStore(): void {
  const store = getStore();
  for (const listener of store.listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function requestChatSearchJump(params: {
  readonly agentId: string;
  readonly hostId: string;
  readonly query: string;
}): void {
  const trimmed = params.query.trim();
  if (!params.agentId || !trimmed) {
    clearChatSearch();
    return;
  }
  const store = getStore();
  store.nextReqId += 1;
  store.active = {
    agentId: params.agentId,
    hostId: params.hostId,
    query: trimmed,
    requestId: store.nextReqId,
  };
  notifyStore();
}

export function clearChatSearch(): void {
  const store = getStore();
  if (store.active !== null) {
    store.active = null;
    notifyStore();
  }
  clearWebSearchHighlight();
}

export function setChatSearchTheme(theme: ChatSearchTheme): void {
  const store = getStore();
  const prev = store.theme;
  if (
    prev.surface1 === theme.surface1 &&
    prev.surface2 === theme.surface2 &&
    prev.border === theme.border &&
    prev.foreground === theme.foreground &&
    prev.foregroundMuted === theme.foregroundMuted &&
    prev.accent === theme.accent
  ) {
    return;
  }
  store.theme = theme;
  notifyStore();
}

function useActiveChatSearch(): ActiveChatSearch | null {
  return useSyncExternalStore(
    (cb) => {
      const store = getStore();
      store.listeners.add(cb);
      return () => store.listeners.delete(cb);
    },
    () => getStore().active,
    () => null,
  );
}

function useChatSearchTheme(): ChatSearchTheme {
  return useSyncExternalStore(
    (cb) => {
      const store = getStore();
      store.listeners.add(cb);
      return () => store.listeners.delete(cb);
    },
    () => getStore().theme,
    () => DEFAULT_CHAT_SEARCH_THEME,
  );
}

// ---------------------------------------------------------------------------
// Stream viewport capture context (shared between <ChatFind> and agent-chat-scroll)
// ---------------------------------------------------------------------------

interface ViewportRefLike {
  current?: {
    scrollToMessage?: (messageId: string) => void;
    scrollToBottom?: (reason?: string) => void;
    holdRow?: (rowId: string, onRelease?: () => void, anchorOffset?: number) => void;
  } | null;
}

interface NativeListRefLike {
  scrollToIndex?: (params: {
    index: number;
    animated?: boolean;
    viewPosition?: number;
    viewOffset?: number;
  }) => void;
  scrollToOffset?: (params: { offset: number; animated?: boolean }) => void;
  cancelScroll?: () => void;
}

interface ChatSearchHostHandle {
  setWebScrollEl(el: unknown): void;
  setNativeListRef(ref: NativeListRefLike | null): void;
  setNativeListData(data: readonly unknown[]): void;
  setNativeDisengageFollow(fn: (() => void) | null): void;
  setHistoryLoader(loader: { hasOlderHistory: boolean; canLoadEarlier: boolean; onLoadEarlier: () => void } | null): void;
}

const ChatSearchHostContext = createContext<ChatSearchHostHandle | null>(null);

interface StreamItemLike {
  readonly seqStart?: number;
  readonly seqEnd?: number;
  readonly seq?: number;
  readonly id?: string;
  readonly messageId?: string;
  readonly item?: {
    readonly type?: string;
    readonly text?: string;
    readonly message?: string;
    readonly messageId?: string;
    readonly id?: string;
    readonly data?: { readonly text?: string };
  };
}

function extractItemMeta(raw: unknown): {
  seq: number | null;
  messageId: string | null;
  altIds: readonly string[];
  itemType: string;
  text: string;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as StreamItemLike & {
    kind?: string;
    timelineCursor?: { seq?: number } | null;
    clientMessageId?: string;
    source?: { id?: string; messageId?: string; kind?: string } | null;
    row?: StreamItemLike;
    timelineItem?: StreamItemLike["item"];
  };
  const item = entry.item ?? entry.timelineItem ?? (entry.row?.item ?? null);
  const itemType =
    (typeof entry.kind === "string" && entry.kind) ||
    (typeof item?.type === "string" && item.type) ||
    (typeof (entry as { type?: unknown }).type === "string"
      ? String((entry as { type?: unknown }).type)
      : "");
  const messageId =
    (entry.kind === "plugin" && typeof entry.source?.id === "string" && entry.source.id) ||
    (typeof entry.id === "string" && entry.id) ||
    (typeof entry.messageId === "string" && entry.messageId) ||
    (typeof entry.clientMessageId === "string" && entry.clientMessageId) ||
    (typeof item?.messageId === "string" && item.messageId) ||
    (typeof item?.id === "string" && item.id) ||
    null;
  const altIds: string[] = [];
  for (const candidate of [
    entry.id,
    entry.messageId,
    entry.clientMessageId,
    entry.source?.id,
    entry.source?.messageId,
    item?.messageId,
    item?.id,
  ]) {
    if (typeof candidate === "string" && candidate && !altIds.includes(candidate)) {
      altIds.push(candidate);
    }
  }
  const seq =
    typeof entry.timelineCursor?.seq === "number"
      ? entry.timelineCursor.seq
      : typeof entry.seqStart === "number"
        ? entry.seqStart
        : typeof entry.seq === "number"
          ? entry.seq
          : typeof entry.row?.seqStart === "number"
            ? entry.row.seqStart
            : null;
  const text =
    (typeof (entry as { text?: unknown }).text === "string"
      ? String((entry as { text?: unknown }).text)
      : "") ||
    (typeof item?.text === "string" && item.text) ||
    (typeof item?.message === "string" && item.message) ||
    (typeof item?.data?.text === "string" && item.data.text) ||
    "";
  return { seq, messageId, altIds, itemType, text };
}

function scanInMemoryMatches(items: readonly unknown[], query: string): ChatSearchMatch[] {
  const trimmed = query.trim();
  if (!trimmed || items.length === 0) return [];
  const lowerPhrase = trimmed.toLowerCase();
  const terms = [...new Set(lowerPhrase.split(/\s+/).filter(Boolean))].slice(0, 6);

  const run = (needles: readonly string[]): ChatSearchMatch[] => {
    const out: ChatSearchMatch[] = [];
    for (let i = 0; i < items.length; i += 1) {
      if (out.length >= 500) break;
      const meta = extractItemMeta(items[i]);
      if (!meta || !meta.text) continue;
      if (
        meta.itemType &&
        meta.itemType !== "user_message" &&
        meta.itemType !== "assistant_message" &&
        meta.itemType !== "error" &&
        meta.itemType !== "plugin"
      ) {
        continue;
      }
      const lower = meta.text.toLowerCase();
      const hits: Array<{ pos: number; len: number }> = [];
      for (const needle of needles) {
        let idx = lower.indexOf(needle, 0);
        while (idx !== -1) {
          hits.push({ pos: idx, len: needle.length });
          idx = lower.indexOf(needle, idx + Math.max(1, needle.length));
          if (hits.length >= 200) break;
        }
      }
      if (hits.length === 0) continue;
      hits.sort((a, b) => a.pos - b.pos || b.len - a.len);
      let lastEnd = -1;
      let occ = 0;
      for (const h of hits) {
        if (h.pos < lastEnd) continue;
        lastEnd = h.pos + h.len;
        const start = Math.max(0, h.pos - 32);
        const end = Math.min(meta.text.length, h.pos + h.len + 48);
        out.push({
          seq: meta.seq ?? i,
          messageId: meta.messageId,
          itemType: meta.itemType || "assistant_message",
          occurrenceInMessage: occ,
          matchedText: meta.text.slice(h.pos, h.pos + h.len),
          snippet: meta.text.slice(start, end).replace(/\s+/g, " ").trim(),
        });
        occ += 1;
        if (out.length >= 500) break;
      }
    }
    return out;
  };

  const phraseHits = run([lowerPhrase]);
  if (phraseHits.length > 0 || terms.length <= 1) return phraseHits;
  return run(terms);
}

function findNativeListRowIndex(data: readonly unknown[], match: ChatSearchMatch): number {
  const lowerNeedle = match.matchedText.toLowerCase();
  const lowerSnippet = match.snippet.slice(0, 48).toLowerCase();

  // Pass 1: exact messageId match
  if (match.messageId) {
    for (let i = 0; i < data.length; i += 1) {
      const meta = extractItemMeta(data[i]);
      if (meta?.messageId && meta.messageId === match.messageId) {
        return i;
      }
      // Some LegendList rows wrap an array of items or nested messageId.
      const raw = data[i] as Record<string, unknown> | null | undefined;
      if (raw && typeof raw === "object") {
        if (raw.id === match.messageId || raw.key === match.messageId) return i;
        if (typeof raw.rowKey === "string" && raw.rowKey.includes(match.messageId)) return i;
      }
    }
  }

  // Pass 2: seqStart match
  for (let i = 0; i < data.length; i += 1) {
    const meta = extractItemMeta(data[i]);
    if (meta?.seq !== null && meta?.seq === match.seq) {
      return i;
    }
  }

  // Pass 3: snippet / text match
  if (lowerSnippet.length >= 8) {
    for (let i = 0; i < data.length; i += 1) {
      const meta = extractItemMeta(data[i]);
      if (meta?.text && meta.text.toLowerCase().includes(lowerSnippet)) {
        return i;
      }
    }
  }
  if (lowerNeedle) {
    for (let i = 0; i < data.length; i += 1) {
      const meta = extractItemMeta(data[i]);
      if (meta?.text && meta.text.toLowerCase().includes(lowerNeedle)) {
        return i;
      }
    }
  }

  return -1;
}

function SidebarlyChatSearchHost({
  chatAgentId: agentId,
  chatServerId: serverId,
  chatItems: items,
  chatViewportRef: viewportRef,
  chatRevealLoadedMessage: revealLoadedMessage,
  chatVisibleMessageIds: visibleMessageIds,
  children,
}: {
  readonly chatAgentId: string;
  readonly chatServerId: string;
  readonly chatItems: readonly unknown[];
  readonly chatViewportRef: ViewportRefLike | null;
  readonly chatRevealLoadedMessage?: (messageId: string) => void;
  readonly chatVisibleMessageIds?: { has?: (id: string) => boolean } | null;
  readonly children: ReactNode;
}) {
  const activeSearch = useActiveChatSearch();
  const theme = useChatSearchTheme();
  const isTargetAgent = Boolean(activeSearch && activeSearch.agentId === agentId);

  const webScrollElRef = useRef<unknown>(null);
  const nativeListRef = useRef<NativeListRefLike | null>(null);
  const nativeListDataRef = useRef<readonly unknown[]>([]);
  const nativeDisengageFollowRef = useRef<(() => void) | null>(null);
  const historyLoaderRef = useRef<{ hasOlderHistory: boolean; canLoadEarlier: boolean; onLoadEarlier: () => void } | null>(null);
  const itemsRef = useRef<readonly unknown[]>(items);
  itemsRef.current = items;
  const viewportRefLatest = useRef<ViewportRefLike | null>(viewportRef);
  viewportRefLatest.current = viewportRef;
  const revealRefLatest = useRef(revealLoadedMessage);
  revealRefLatest.current = revealLoadedMessage;
  const visibleIdsRef = useRef(visibleMessageIds);
  visibleIdsRef.current = visibleMessageIds;

  const [matches, setMatches] = useState<ChatSearchMatch[]>([]);
  const [loading, setLoading] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [jumpRev, setJumpRev] = useState(0);

  const hostHandle = useRef<ChatSearchHostHandle>({
    setWebScrollEl(el) {
      webScrollElRef.current = el;
    },
    setNativeListRef(ref) {
      nativeListRef.current = ref;
    },
    setNativeListData(data) {
      nativeListDataRef.current = data;
    },
    setNativeDisengageFollow(fn) {
      nativeDisengageFollowRef.current = fn;
    },
    setHistoryLoader(loader) {
      historyLoaderRef.current = loader;
    },
  }).current;

  // Fetch all matches for this session when triggered from Sidebarly's Title + chat search.
  const searchReqId = isTargetAgent ? (activeSearch?.requestId ?? 0) : 0;
  const searchQuery = isTargetAgent ? (activeSearch?.query ?? "") : "";
  const searchHostId = isTargetAgent ? (activeSearch?.hostId || serverId) : "";

  useEffect(() => {
    if (!isTargetAgent || !searchQuery) {
      setMatches([]);
      setLoading(false);
      setCurrentIndex(0);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setCurrentIndex(0);

    const store = getStore();
    const runSearch = async () => {
      let rpcMatches: ChatSearchMatch[] = [];
      if (store.ownSearchMatches) {
        try {
          const res = await searchAgentMatchesForHost({
            hostId: searchHostId,
            agentId,
            query: searchQuery,
            ownSearchAgentMatches: store.ownSearchMatches,
            ownHostId: store.getOwnHostId(),
          });
          rpcMatches = res.matches;
        } catch {
          rpcMatches = [];
        }
      }
      if (cancelled) return;

      const finalMatches =
        rpcMatches.length > 0 ? rpcMatches : scanInMemoryMatches(itemsRef.current, searchQuery);
      setMatches(finalMatches);
      setLoading(false);
      setCurrentIndex(0);
      if (finalMatches.length > 0) {
        setJumpRev((r) => r + 1);
      }
    };

    void runSearch();
    return () => {
      cancelled = true;
    };
  }, [isTargetAgent, searchReqId, searchQuery, searchHostId, agentId]);

  // Execute the actual scroll + highlight jump whenever currentIndex or jumpRev changes.
  useEffect(() => {
    if (!isTargetAgent || matches.length === 0 || jumpRev === 0) return;
    const match = matches[currentIndex];
    if (!match) return;

    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const rafCleanups: Array<() => void> = [];
    let historyPagePulls = 0;

    const resolveTargetMessageId = (): string | null => {
      // First resolve live DOM data-message-id from ChatFind's StreamItems by seq or any altId.
      for (const raw of itemsRef.current) {
        const meta = extractItemMeta(raw);
        if (!meta?.messageId) continue;
        if (meta.seq === match.seq) return meta.messageId;
        if (match.messageId && meta.altIds.includes(match.messageId)) return meta.messageId;
      }
      return match.messageId;
    };

    const attemptJump = (attempt: number) => {
      if (cancelled) return;
      const msgId = resolveTargetMessageId();

      if (Platform.OS === "web") {
        if (msgId) {
          try {
            revealRefLatest.current?.(msgId);
          } catch {
            // Ignore reveal errors.
          }
          try {
            viewportRefLatest.current?.current?.scrollToMessage?.(msgId);
          } catch {
            // Ignore scrollToMessage errors.
          }
        }

        const scroller = webScrollElRef.current;
        const ok = scrollAndHighlightWebSearchMatch(scroller, {
          messageId: msgId,
          matchedText: match.matchedText,
          occurrenceInMessage: match.occurrenceInMessage,
          topInsetPx: 84,
        });

        if (ok) {
          // One settling pass after dynamic markdown/virtualizer heights finish layout.
          if (attempt < 2) {
            timers.push(
              setTimeout(() => {
                if (cancelled) return;
                scrollAndHighlightWebSearchMatch(webScrollElRef.current, {
                  messageId: resolveTargetMessageId(),
                  matchedText: match.matchedText,
                  occurrenceInMessage: match.occurrenceInMessage,
                  topInsetPx: 84,
                });
              }, 140),
            );
          }
          return;
        }

        // If message is not yet loaded in visible history, trigger Paseo's Load earlier pagination.
        const isKnownVisible =
          msgId && visibleIdsRef.current?.has ? visibleIdsRef.current.has(msgId) : false;
        if (!isKnownVisible && historyPagePulls < 10) {
          const loader = historyLoaderRef.current;
          if (loader?.hasOlderHistory && loader.canLoadEarlier) {
            historyPagePulls += 1;
            try {
              loader.onLoadEarlier();
            } catch {
              // Ignore pagination error.
            }
          } else {
            scrollWebChatToTop(scroller);
          }
        }
        if (attempt < 24) {
          timers.push(setTimeout(() => attemptJump(attempt + 1), attempt < 4 ? 140 : 320));
        }
        return;
      }

      // Mobile (iOS / Android): use Paseo's cross-platform viewportRef.scrollToMessage first,
      // then fall back to native list ref if unavailable.
      const isLoadedInItems = Boolean(
        msgId &&
          itemsRef.current.some((raw) => {
            const m = extractItemMeta(raw);
            return m && (m.messageId === msgId || m.seq === match.seq || m.altIds.includes(msgId));
          }),
      );
      const vp = viewportRefLatest.current?.current;
      if (msgId && isLoadedInItems && typeof vp?.scrollToMessage === "function") {
        try {
          revealRefLatest.current?.(msgId);
        } catch {
          // Ignore reveal errors.
        }
        try {
          vp.scrollToMessage(msgId);
        } catch {
          // Fall through to native list ref.
        }
        const isKnownVisible = visibleIdsRef.current?.has ? visibleIdsRef.current.has(msgId) : true;
        if (attempt === 0 || !isKnownVisible) {
          timers.push(
            setTimeout(() => {
              if (cancelled) return;
              const settledId = resolveTargetMessageId();
              if (!settledId) return;
              try {
                revealRefLatest.current?.(settledId);
              } catch {
                // Ignore.
              }
              try {
                viewportRefLatest.current?.current?.scrollToMessage?.(settledId);
              } catch {
                // Ignore.
              }
            }, 180),
          );
        }
        return;
      }

      const listRef = nativeListRef.current;
      const data = nativeListDataRef.current;
      if (listRef && data.length > 0) {
        const rowIdx = findNativeListRowIndex(data, {
          ...match,
          messageId: msgId,
        });
        if (rowIdx >= 0 && typeof listRef.scrollToIndex === "function") {
          // Disengage Paseo's stick-to-bottom so LegendList does not snap back after layout shrinks.
          try {
            nativeDisengageFollowRef.current?.();
          } catch {
            // Ignore disengage error.
          }
          try {
            vp?.holdRow?.(msgId ?? "", () => {}, 0);
          } catch {
            // Ignore holdRow error.
          }
          const jumpToRow = (idx: number) => {
            try {
              nativeListRef.current?.cancelScroll?.();
              nativeListRef.current?.scrollToIndex?.({
                index: idx,
                animated: false,
                viewPosition: 0.45,
              });
            } catch {
              // Ignore scrollToIndex race.
            }
          };
          jumpToRow(rowIdx);
          if (attempt === 0) {
            for (const delay of [140, 340]) {
              timers.push(
                setTimeout(() => {
                  if (cancelled) return;
                  const retryIdx = findNativeListRowIndex(nativeListDataRef.current, {
                    ...match,
                    messageId: resolveTargetMessageId(),
                  });
                  if (retryIdx >= 0) jumpToRow(retryIdx);
                }, delay),
              );
            }
          }
          return;
        }
      }

      if (!isLoadedInItems && historyPagePulls < 10) {
        const loader = historyLoaderRef.current;
        if (loader?.hasOlderHistory && loader.canLoadEarlier) {
          historyPagePulls += 1;
          try {
            loader.onLoadEarlier();
          } catch {
            // Ignore pagination error.
          }
        } else if (typeof listRef?.scrollToOffset === "function") {
          try {
            listRef.scrollToOffset({ offset: 0, animated: false });
          } catch {
            // Ignore offset error.
          }
        }
      }

      if (attempt < 24) {
        timers.push(setTimeout(() => attemptJump(attempt + 1), attempt < 4 ? 160 : 340));
      }
    };

    rafCleanups.push(scheduleWebSearchRaf(() => attemptJump(0)));

    return () => {
      cancelled = true;
      for (const stopRaf of rafCleanups) stopRaf();
      for (const t of timers) clearTimeout(t);
    };
  }, [isTargetAgent, matches, currentIndex, jumpRev]);

  // Dismiss on Escape on web when the match widget is open.
  useEffect(() => {
    if (!isTargetAgent) return;
    return onEscapeKey(() => clearChatSearch());
  }, [isTargetAgent]);

  // Clean up highlight on unmount if this chat owned the active search.
  useEffect(() => {
    return () => {
      if (getStore().active?.agentId === agentId) {
        clearWebSearchHighlight();
      }
    };
  }, [agentId]);

  const total = matches.length;
  const canCycle = total > 1;

  const goPrev = useCallback(() => {
    if (total <= 1) return;
    setCurrentIndex((prev) => (prev - 1 + total) % total);
    setJumpRev((r) => r + 1);
  }, [total]);

  const goNext = useCallback(() => {
    if (total <= 1) return;
    setCurrentIndex((prev) => (prev + 1) % total);
    setJumpRev((r) => r + 1);
  }, [total]);

  const closeBar = useCallback(() => {
    clearChatSearch();
  }, []);

  const arrowColor = canCycle ? theme.foreground : theme.foregroundMuted;

  return (
    <ChatSearchHostContext.Provider value={hostHandle}>
      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
        {children}
        {isTargetAgent ? (
          <View
            pointerEvents="box-none"
            style={{
              position: "absolute",
              top: Platform.OS === "web" ? 10 : 124,
              right: 14,
              zIndex: 60,
              elevation: 20,
              alignItems: "flex-end",
            }}
          >
            <View
              testID="sidebarly-chat-search-widget"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingLeft: 10,
                paddingRight: 6,
                paddingVertical: 5,
                borderRadius: 999,
                backgroundColor: theme.surface1,
                borderWidth: StyleSheet.hairlineWidth > 0 ? 1 : 1,
                borderColor: theme.border,
                shadowColor: "#000000",
                shadowOpacity: 0.28,
                shadowRadius: 8,
                shadowOffset: { width: 0, height: 3 },
                elevation: 6,
              }}
            >
              <Icon name="Search" size={12} color={theme.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{
                  color: theme.foreground,
                  fontSize: 12,
                  maxWidth: 110,
                  marginRight: 2,
                }}
              >
                {searchQuery}
              </Text>
              {loading ? (
                <ActivityIndicator size="small" color={theme.foregroundMuted} />
              ) : (
                <Text
                  testID="sidebarly-chat-search-counter"
                  style={{
                    color: theme.foregroundMuted,
                    fontSize: 12,
                    fontVariant: ["tabular-nums"],
                    minWidth: 28,
                    textAlign: "center",
                  }}
                >
                  {total > 0 ? `${currentIndex + 1}/${total}` : "0/0"}
                </Text>
              )}
              <View
                style={{
                  width: StyleSheet.hairlineWidth || 1,
                  height: 14,
                  backgroundColor: theme.border,
                  marginHorizontal: 2,
                }}
              />
              <Pressable
                testID="sidebarly-chat-search-prev"
                accessibilityRole="button"
                accessibilityLabel="Previous search match"
                accessibilityState={{ disabled: !canCycle }}
                disabled={!canCycle}
                onPress={goPrev}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 24,
                  height: 24,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: canCycle ? (pressed ? 0.65 : 1) : 0.3,
                  backgroundColor: canCycle && pressed ? theme.surface2 : "transparent",
                })}
              >
                <Icon name="ChevronUp" size={15} color={arrowColor} />
              </Pressable>
              <Pressable
                testID="sidebarly-chat-search-next"
                accessibilityRole="button"
                accessibilityLabel="Next search match"
                accessibilityState={{ disabled: !canCycle }}
                disabled={!canCycle}
                onPress={goNext}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 24,
                  height: 24,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: canCycle ? (pressed ? 0.65 : 1) : 0.3,
                  backgroundColor: canCycle && pressed ? theme.surface2 : "transparent",
                })}
              >
                <Icon name="ChevronDown" size={15} color={arrowColor} />
              </Pressable>
              <Pressable
                testID="sidebarly-chat-search-close"
                accessibilityRole="button"
                accessibilityLabel="Close search match bar"
                onPress={closeBar}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 22,
                  height: 22,
                  borderRadius: 999,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: pressed ? 0.6 : 0.85,
                  backgroundColor: pressed ? theme.surface2 : "transparent",
                })}
              >
                <Icon name="X" size={13} color={theme.foregroundMuted} />
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>
    </ChatSearchHostContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Stable ref capture wrapper for Paseo's `agent-chat-scroll` (Web + Mobile)
// ---------------------------------------------------------------------------

function assignRef(ref: unknown, value: unknown): void {
  if (!ref) return;
  if (typeof ref === "function") {
    try {
      (ref as (v: unknown) => void)(value);
    } catch {
      // Ignore upstream ref callback error.
    }
  } else if (typeof ref === "object" && "current" in (ref as Record<string, unknown>)) {
    try {
      (ref as { current: unknown }).current = value;
    } catch {
      // Ignore read-only ref.
    }
  }
}

function SidebarlyScrollCaptureWrapper({
  origType,
  origProps,
  origFn,
  isWebDiv,
}: {
  readonly origType: unknown;
  readonly origProps: Record<string, unknown>;
  readonly origFn: JsxFn;
  readonly isWebDiv: boolean;
}) {
  const host = useContext(ChatSearchHostContext);
  const hostRef = useRef(host);
  hostRef.current = host;

  const origRef = origProps.ref;
  const origRefLatest = useRef(origRef);
  origRefLatest.current = origRef;
  const origOnScrollBeginDragLatest = useRef<((event: unknown) => void) | undefined>(
    typeof origProps.onScrollBeginDrag === "function"
      ? (origProps.onScrollBeginDrag as (event: unknown) => void)
      : undefined,
  );
  origOnScrollBeginDragLatest.current =
    typeof origProps.onScrollBeginDrag === "function"
      ? (origProps.onScrollBeginDrag as (event: unknown) => void)
      : undefined;

  if (!isWebDiv && host && Array.isArray(origProps.data)) {
    host.setNativeListData(origProps.data as readonly unknown[]);
  }
  useEffect(() => {
    if (isWebDiv || !host) return;
    host.setNativeDisengageFollow(() => {
      origOnScrollBeginDragLatest.current?.({ nativeEvent: { contentOffset: { y: 0 } } });
    });
    return () => {
      host.setNativeDisengageFollow(null);
    };
  }, [isWebDiv, host]);

  const mergedRef = useCallback(
    (node: unknown) => {
      assignRef(origRefLatest.current, node);
      if (isWebDiv) {
        hostRef.current?.setWebScrollEl(node);
      } else {
        hostRef.current?.setNativeListRef((node as NativeListRefLike | null) ?? null);
      }
    },
    [isWebDiv],
  );

  return origFn(origType, {
    ...origProps,
    ref: mergedRef,
  }) as ReactNode;
}

function SidebarlyHistorySlotCapture({
  hasOlder,
  canLoad,
  onLoad,
  children,
}: {
  readonly hasOlder: boolean;
  readonly canLoad: boolean;
  readonly onLoad: () => void;
  readonly children: ReactNode;
}) {
  const host = useContext(ChatSearchHostContext);
  useEffect(() => {
    host?.setHistoryLoader({ hasOlderHistory: hasOlder, canLoadEarlier: canLoad, onLoadEarlier: onLoad });
    return () => {
      host?.setHistoryLoader(null);
    };
  }, [host, hasOlder, canLoad, onLoad]);
  return children;
}

// ---------------------------------------------------------------------------
// Composable `react/jsx-runtime` patch installation
// ---------------------------------------------------------------------------

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  [key: symbol]: unknown;
}

const PATCH_KEY = Symbol.for("sidebarly.chatSearchNavPatch.v2");

type PatchHandler = (
  orig: JsxFn,
  origJsx: JsxFn,
  type: unknown,
  props: Record<string, unknown>,
  key?: unknown,
) => unknown;

interface PatchState {
  active: boolean;
  nextId: number;
  handlers: Array<{ id: number; fn: PatchHandler }>;
}

function isChatFindProps(type: unknown, props: Record<string, unknown>): boolean {
  if (typeof type !== "function") return false;
  if (type === SidebarlyChatSearchHost || type === SidebarlyScrollCaptureWrapper) return false;
  return (
    typeof props.agentId === "string" &&
    typeof props.serverId === "string" &&
    Array.isArray(props.items) &&
    "viewportRef" in props &&
    typeof props.revealLoadedMessage === "function" &&
    "visibleMessageIds" in props
  );
}

function resolveMutableJsxRuntime(): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

export function installSidebarlyChatSearchNav(options: {
  readonly ownSearchMatches: (
    input: RpcInput<typeof searchAgentMatchesRpc>,
  ) => Promise<RpcOutput<typeof searchAgentMatchesRpc>>;
  readonly getOwnHostId: () => string | null;
}): () => void {
  const store = getStore();
  store.ownSearchMatches = options.ownSearchMatches;
  store.getOwnHostId = options.getOwnHostId;

  const rt = resolveMutableJsxRuntime();
  if (!rt) {
    return () => {
      clearChatSearch();
    };
  }
  const handler: PatchHandler = (orig, origJsx, type, props, key) => {
    if (isChatFindProps(type, props)) {
      const innerEl = orig(type, props, key);
      return origJsx(
        SidebarlyChatSearchHost,
        {
          chatAgentId: props.agentId as string,
          chatServerId: props.serverId as string,
          chatItems: props.items as readonly unknown[],
          chatViewportRef: (props.viewportRef as ViewportRefLike | null) ?? null,
          chatRevealLoadedMessage: props.revealLoadedMessage as (id: string) => void,
          chatVisibleMessageIds: (props.visibleMessageIds as { has?: (id: string) => boolean } | null) ?? null,
          children: innerEl,
        },
        key,
      );
    }

    const isWebChatScroll = type === "div" && props["data-testid"] === "agent-chat-scroll";
    const isNativeChatScroll =
      !isWebChatScroll &&
      type !== SidebarlyScrollCaptureWrapper &&
      props.testID === "agent-chat-scroll";

    if (isWebChatScroll || isNativeChatScroll) {
      return origJsx(
        SidebarlyScrollCaptureWrapper,
        {
          origType: type,
          origProps: props,
          origFn: orig,
          isWebDiv: isWebChatScroll,
        },
        key,
      );
    }

    if (
      type !== SidebarlyHistorySlotCapture &&
      typeof props.onLoadEarlier === "function" &&
      typeof props.hasOlderHistory === "boolean" &&
      typeof props.canLoadEarlier === "boolean" &&
      "paginationState" in props
    ) {
      const innerEl = orig(type, props, key);
      return origJsx(
        SidebarlyHistorySlotCapture,
        {
          hasOlder: props.hasOlderHistory,
          canLoad: props.canLoadEarlier,
          onLoad: props.onLoadEarlier as () => void,
          children: innerEl,
        },
        key,
      );
    }

    return orig(type, props, key);
  };

  const existing = rt[PATCH_KEY] as PatchState | undefined;
  if (existing && Array.isArray(existing.handlers)) {
    const id = existing.nextId++;
    existing.handlers.push({ id, fn: handler });
    existing.active = true;
    return () => {
      existing.handlers = existing.handlers.filter((h) => h.id !== id);
      existing.active = existing.handlers.length > 0;
      if (!existing.active) clearChatSearch();
    };
  }

  const state: PatchState = {
    active: true,
    nextId: 2,
    handlers: [{ id: 1, fn: handler }],
  };
  const origJsx = rt.jsx;
  const origJsxs = rt.jsxs;

  const wrapCall = (orig: JsxFn): JsxFn => {
    return function sidebarlyChatSearchJsx(
      type: unknown,
      props: Record<string, unknown>,
      key?: unknown,
    ): unknown {
      if (!state.active || state.handlers.length === 0 || !props || typeof props !== "object") {
        return orig(type, props, key);
      }
      const activeHandler = state.handlers[state.handlers.length - 1]!.fn;
      return activeHandler(orig, origJsx, type, props, key);
    };
  };

  try {
    rt.jsx = wrapCall(origJsx);
    rt.jsxs = wrapCall(origJsxs);
    rt[PATCH_KEY] = state;
  } catch {
    // Non-writable jsx-runtime fallback.
  }

  return () => {
    state.handlers = state.handlers.filter((h) => h.id !== 1);
    state.active = state.handlers.length > 0;
    if (!state.active) clearChatSearch();
  };
}
