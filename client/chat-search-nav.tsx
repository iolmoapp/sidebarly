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
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import { searchAgentMatchesRpc, type ChatSearchMatch } from "../shared/rpc";
import { searchAgentMatchesForHost } from "./host-rpc";
import {
  clearWebSearchHighlight,
  onEscapeKey,
  scheduleWebSearchRaf,
  scrollAndHighlightWebSearchMatch,
  scrollWebChatToTop,
  syncWebSearchHighlightsOnly,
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
    scrollToMessage?: (messageId: string, options?: unknown) => void;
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

interface ChatSearchHighlightValue {
  readonly query: string;
  readonly activeMatchedText: string;
  readonly terms: readonly string[];
  readonly regex: RegExp | null;
}

const ChatSearchHostContext = createContext<ChatSearchHostHandle | null>(null);
const ChatSearchHighlightContext = createContext<ChatSearchHighlightValue | null>(null);

function escapeRegexLiteral(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildNativeHighlightRegex(query: string, matchedText?: string): {
  terms: string[];
  regex: RegExp | null;
} {
  const phraseTokens = query.trim().split(/\s+/).filter(Boolean);
  const terms = [...new Set(phraseTokens.map((t) => t.toLowerCase()))].slice(0, 6);
  if (terms.length === 0) return { terms: [], regex: null };
  const patterns: string[] = [];
  if (matchedText && matchedText.trim()) {
    const mt = matchedText.trim().split(/\s+/).filter(Boolean);
    if (mt.length > 0) patterns.push(mt.map(escapeRegexLiteral).join("\\s+"));
  }
  patterns.push(phraseTokens.map(escapeRegexLiteral).join("\\s+"));
  if (terms.length > 1) {
    const sorted = [...terms].sort((a, b) => b.length - a.length);
    for (const t of sorted) patterns.push(escapeRegexLiteral(t));
  }
  const uniquePatterns = [...new Set(patterns)];
  try {
    return { terms, regex: new RegExp(`(${uniquePatterns.join("|")})`, "giu") };
  } catch {
    return { terms, regex: null };
  }
}

function textMayContainTerm(value: unknown, terms: readonly string[]): boolean {
  if (terms.length === 0) return false;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    for (const term of terms) {
      if (lower.includes(term)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    for (const child of value) {
      if (typeof child === "string") {
        const lower = child.toLowerCase();
        for (const term of terms) {
          if (lower.includes(term)) return true;
        }
      }
    }
  }
  return false;
}

function highlightNativeStringNode(
  str: string,
  regex: RegExp,
  origJsx: JsxFn,
  keyPrefix: string,
): ReactNode {
  regex.lastIndex = 0;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let matchIdx = 0;
  let m: RegExpExecArray | null = regex.exec(str);
  while (m) {
    const full = m[0];
    if (!full) {
      regex.lastIndex += 1;
      m = regex.exec(str);
      continue;
    }
    if (m.index > lastIndex) {
      parts.push(str.slice(lastIndex, m.index));
    }
    parts.push(
      origJsx(
        Text,
        {
          __sidebarlyHl: true,
          style: {
            backgroundColor: "#fb923c",
            color: "#111827",
          },
          children: full,
        },
        `${keyPrefix}-${matchIdx}`,
      ) as ReactNode,
    );
    matchIdx += 1;
    lastIndex = m.index + full.length;
    if (matchIdx >= 100) break;
    m = regex.exec(str);
  }
  if (parts.length === 0) return str;
  if (lastIndex < str.length) {
    parts.push(str.slice(lastIndex));
  }
  return parts;
}

function SidebarlyNativeHighlightText({
  origType,
  origProps,
  origFn,
  origJsx,
}: {
  readonly origType: unknown;
  readonly origProps: Record<string, unknown>;
  readonly origFn: JsxFn;
  readonly origJsx: JsxFn;
}) {
  const hl = useContext(ChatSearchHighlightContext);
  if (!hl?.regex || !textMayContainTerm(origProps.children, hl.terms)) {
    return origFn(origType, origProps) as ReactNode;
  }
  const rawChildren = origProps.children;
  let nextChildren: unknown = rawChildren;
  if (typeof rawChildren === "string") {
    nextChildren = highlightNativeStringNode(rawChildren, hl.regex, origJsx, "hl");
  } else if (Array.isArray(rawChildren)) {
    nextChildren = rawChildren.map((child, idx) =>
      typeof child === "string"
        ? highlightNativeStringNode(child, hl.regex!, origJsx, `hl-${idx}`)
        : child,
    );
  }
  return origFn(origType, { ...origProps, __sidebarlyHl: true, children: nextChildren }) as ReactNode;
}

const MD_PROTECTED_TOKEN_RE =
  /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|==[^=\n]+==|!?\[[^\]\n]*\]\([^)\n]*\)|<[^>\n]+>|https?:\/\/[^\s<>)\]]+|\$\$[\s\S]*?\$\$)/g;
const MD_UNSAFE_MATCH_CHARS_RE = /[`*_~=[\]()\\<>#\n]/;

function wrapMarkdownProseMatches(prose: string, regex: RegExp): string {
  regex.lastIndex = 0;
  let out = "";
  let lastIndex = 0;
  let count = 0;
  let m: RegExpExecArray | null = regex.exec(prose);
  while (m) {
    const full = m[0];
    if (!full) {
      regex.lastIndex += 1;
      m = regex.exec(prose);
      continue;
    }
    const prevChar = m.index > 0 ? prose[m.index - 1] : "";
    const nextChar = m.index + full.length < prose.length ? prose[m.index + full.length] : "";
    const safeToWrap =
      !MD_UNSAFE_MATCH_CHARS_RE.test(full) &&
      prevChar !== "=" &&
      nextChar !== "=";
    if (safeToWrap) {
      out += prose.slice(lastIndex, m.index);
      out += `==${full}==`;
      lastIndex = m.index + full.length;
      count += 1;
      if (count >= 120) break;
    }
    m = regex.exec(prose);
  }
  if (lastIndex === 0) return prose;
  return out + prose.slice(lastIndex);
}

function highlightNativeMarkdownString(markdown: string, regex: RegExp): string {
  if (!markdown) return markdown;
  MD_PROTECTED_TOKEN_RE.lastIndex = 0;
  let out = "";
  let lastIndex = 0;
  let m: RegExpExecArray | null = MD_PROTECTED_TOKEN_RE.exec(markdown);
  while (m) {
    const token = m[0];
    if (m.index > lastIndex) {
      out += wrapMarkdownProseMatches(markdown.slice(lastIndex, m.index), regex);
    }
    if (token.startsWith("[") && !token.includes("`")) {
      const splitIdx = token.indexOf("](");
      if (splitIdx > 1) {
        const label = token.slice(1, splitIdx);
        const rest = token.slice(splitIdx);
        out += `[${wrapMarkdownProseMatches(label, regex)}${rest}`;
      } else {
        out += token;
      }
    } else {
      out += token;
    }
    lastIndex = m.index + token.length;
    m = MD_PROTECTED_TOKEN_RE.exec(markdown);
  }
  if (lastIndex < markdown.length) {
    out += wrapMarkdownProseMatches(markdown.slice(lastIndex), regex);
  }
  return out;
}

function SidebarlyNativeHighlightMarkdown({
  origType,
  origProps,
  origFn,
}: {
  readonly origType: unknown;
  readonly origProps: Record<string, unknown>;
  readonly origFn: JsxFn;
}) {
  const hl = useContext(ChatSearchHighlightContext);
  const rawMarkdown = typeof origProps.markdown === "string" ? origProps.markdown : "";
  if (!hl?.regex || !rawMarkdown || !textMayContainTerm(rawMarkdown, hl.terms)) {
    return origFn(origType, origProps) as ReactNode;
  }
  const highlightedMarkdown = highlightNativeMarkdownString(rawMarkdown, hl.regex);
  if (highlightedMarkdown === rawMarkdown) {
    return origFn(origType, origProps) as ReactNode;
  }
  const existingFlags =
    origProps.md4cFlags && typeof origProps.md4cFlags === "object"
      ? (origProps.md4cFlags as Record<string, unknown>)
      : {};
  const existingStyle =
    origProps.markdownStyle && typeof origProps.markdownStyle === "object"
      ? (origProps.markdownStyle as Record<string, unknown>)
      : {};
  const isProcessedStyle =
    typeof (existingStyle.paragraph as { color?: unknown } | undefined)?.color === "number" ||
    typeof (existingStyle.code as { color?: unknown } | undefined)?.color === "number";
  // React Native native color ints are signed 32-bit ARGB (same output as processColor).
  const highlightStyle = {
    backgroundColor: isProcessedStyle ? (0xfffb923c | 0) : "#fb923c",
    color: isProcessedStyle ? (0xff111827 | 0) : "#111827",
  };
  return origFn(origType, {
    ...origProps,
    __sidebarlyMdHl: true,
    markdown: highlightedMarkdown,
    md4cFlags: { ...existingFlags, highlight: true },
    markdownStyle: { ...existingStyle, highlight: highlightStyle },
  }) as ReactNode;
}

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

  // Pass 1: exact messageId / altId match
  if (match.messageId) {
    for (let i = 0; i < data.length; i += 1) {
      const meta = extractItemMeta(data[i]);
      if (meta && (meta.messageId === match.messageId || meta.altIds.includes(match.messageId))) {
        return i;
      }
      const raw = data[i] as Record<string, unknown> | null | undefined;
      if (raw && typeof raw === "object") {
        if (raw.id === match.messageId || raw.key === match.messageId) return i;
        if (typeof raw.rowKey === "string" && raw.rowKey.includes(match.messageId)) return i;
      }
    }
  }

  // Pass 2: exact seq match
  if (typeof match.seq === "number" && match.seq >= 0) {
    for (let i = 0; i < data.length; i += 1) {
      const meta = extractItemMeta(data[i]);
      if (meta?.seq !== null && meta?.seq === match.seq) {
        return i;
      }
    }
  }

  // Pass 3: only fall back to snippet/text matching when neither messageId nor seq could identify
  // a specific row (never match an unrelated loaded row when the target message is still unloaded!).
  if (match.messageId) {
    return -1;
  }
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

function findLoadedMatchInItems(
  items: readonly unknown[],
  match: ChatSearchMatch,
): { loaded: boolean; messageId: string | null } {
  for (const raw of items) {
    const meta = extractItemMeta(raw);
    if (!meta) continue;
    if (match.messageId && (meta.messageId === match.messageId || meta.altIds.includes(match.messageId))) {
      return { loaded: true, messageId: meta.messageId ?? match.messageId };
    }
    if (meta.seq !== null && meta.seq === match.seq) {
      return { loaded: true, messageId: meta.messageId ?? match.messageId };
    }
  }
  return { loaded: false, messageId: match.messageId };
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
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [jumpRev, setJumpRev] = useState(0);
  const [historySignal, setHistorySignal] = useState(0);

  const bumpHistorySignal = useCallback(() => {
    setHistorySignal((s) => s + 1);
  }, []);

  const prevItemsLenRef = useRef(items.length);
  useEffect(() => {
    if (items.length !== prevItemsLenRef.current) {
      prevItemsLenRef.current = items.length;
      setHistorySignal((s) => s + 1);
    }
  }, [items.length]);

  const hostHandle = useRef<ChatSearchHostHandle>({
    setWebScrollEl(el) {
      webScrollElRef.current = el;
    },
    setNativeListRef(ref) {
      nativeListRef.current = ref;
    },
    setNativeListData(data) {
      const prevLen = nativeListDataRef.current.length;
      nativeListDataRef.current = data;
      if (data.length !== prevLen) {
        bumpHistorySignal();
      }
    },
    setNativeDisengageFollow(fn) {
      nativeDisengageFollowRef.current = fn;
    },
    setHistoryLoader(loader) {
      const prev = historyLoaderRef.current;
      historyLoaderRef.current = loader;
      if (
        prev?.hasOlderHistory !== loader?.hasOlderHistory ||
        prev?.canLoadEarlier !== loader?.canLoadEarlier
      ) {
        bumpHistorySignal();
      }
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
      setLoadingOlder(false);
      setCurrentIndex(0);
      clearWebSearchHighlight();
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadingOlder(false);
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
      // Start at the newest match (bottom of chronological list) so ChevronUp walks back in time.
      setCurrentIndex(finalMatches.length > 0 ? finalMatches.length - 1 : 0);
      if (finalMatches.length > 0) {
        setJumpRev((r) => r + 1);
      }
    };

    void runSearch();
    return () => {
      cancelled = true;
    };
  }, [isTargetAgent, searchReqId, searchQuery, searchHostId, agentId]);

  // Tracks active jump pagination across reactive history page arrivals so jumping back in time
  // into unloaded conversation history pulls as many pages as needed cleanly without timing out.
  const pendingJumpRef = useRef<{
    jumpKey: string;
    pagesRequested: number;
    lastLoadAt: number;
    settled: boolean;
  } | null>(null);

  // Execute the actual load-earlier -> virtualizer-mount -> centered scroll + highlight pipeline.
  useEffect(() => {
    if (!isTargetAgent || matches.length === 0 || jumpRev === 0) return;
    const match = matches[currentIndex];
    if (!match) return;

    const jumpKey = `${searchReqId}:${currentIndex}:${jumpRev}`;
    if (!pendingJumpRef.current || pendingJumpRef.current.jumpKey !== jumpKey) {
      pendingJumpRef.current = {
        jumpKey,
        pagesRequested: 0,
        lastLoadAt: 0,
        settled: false,
      };
    }
    const state = pendingJumpRef.current;
    if (state.settled) return;

    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const rafCleanups: Array<() => void> = [];
    let activeAbort: AbortController | null = null;

    const cleanupScroll = () => {
      if (activeAbort && !activeAbort.signal.aborted) {
        try {
          activeAbort.abort();
        } catch {
          // Ignore abort error.
        }
      }
      activeAbort = null;
    };

    const pool =
      Platform.OS !== "web" && nativeListDataRef.current.length > 0
        ? nativeListDataRef.current
        : itemsRef.current;
    const loadedInfo = findLoadedMatchInItems(pool, match);
    const msgId = loadedInfo.messageId;

    // Keep all visible occurrences highlighted even while older history pages are loading.
    if (Platform.OS === "web" && webScrollElRef.current) {
      syncWebSearchHighlightsOnly(webScrollElRef.current, {
        query: searchQuery,
        matchedText: match.matchedText,
        messageId: msgId,
        occurrenceInMessage: match.occurrenceInMessage,
      });
    }

    // Phase 1: Target message is in unloaded older history -> request earlier pages cleanly.
    if (!loadedInfo.loaded) {
      const loader = historyLoaderRef.current;
      if (loader?.hasOlderHistory && state.pagesRequested < 60) {
        setLoadingOlder(true);
        if (loader.canLoadEarlier) {
          const now = Date.now();
          const waitMs = Math.max(0, 140 - (now - state.lastLoadAt));
          const triggerLoad = () => {
            if (cancelled) return;
            const liveLoader = historyLoaderRef.current;
            if (!liveLoader?.hasOlderHistory || !liveLoader.canLoadEarlier) return;
            state.pagesRequested += 1;
            state.lastLoadAt = Date.now();
            try {
              liveLoader.onLoadEarlier();
            } catch {
              // Ignore transient load error.
            }
            // Safety re-check in case pagination finishes without changing canLoadEarlier identity.
            timers.push(setTimeout(() => { if (!cancelled) bumpHistorySignal(); }, 700));
          };
          if (waitMs > 0) {
            timers.push(setTimeout(triggerLoad, waitMs));
          } else {
            triggerLoad();
          }
        } else {
          // A page load is currently in flight; wait peacefully for historySignal / safety tick.
          timers.push(setTimeout(() => { if (!cancelled) bumpHistorySignal(); }, 600));
        }
        return () => {
          cancelled = true;
          for (const t of timers) clearTimeout(t);
        };
      }
      if (!loader && state.pagesRequested < 8) {
        setLoadingOlder(true);
        state.pagesRequested += 1;
        if (Platform.OS === "web") {
          scrollWebChatToTop(webScrollElRef.current);
        } else {
          nativeListRef.current?.scrollToOffset?.({ offset: 0, animated: false });
        }
        timers.push(setTimeout(() => { if (!cancelled) bumpHistorySignal(); }, 450));
        return () => {
          cancelled = true;
          for (const t of timers) clearTimeout(t);
        };
      }
      // Exhausted older history: proceed to best-effort reveal/highlight below.
      setLoadingOlder(false);
    } else {
      setLoadingOlder(false);
    }

    // Phase 2 (Web): Scroll virtualizer to mount target row, then center matched text in middle of viewport.
    if (Platform.OS === "web") {
      const kickVirtualizer = () => {
        if (!msgId) return;
        try {
          revealRefLatest.current?.(msgId);
        } catch {
          // Ignore reveal errors.
        }
        const vp = viewportRefLatest.current?.current;
        if (typeof vp?.scrollToMessage === "function") {
          cleanupScroll();
          try {
            if (typeof AbortController === "function") {
              activeAbort = new AbortController();
              vp.scrollToMessage(msgId, {
                signal: activeAbort.signal,
                targetTop: () => null,
              });
            } else {
              vp.scrollToMessage(msgId);
            }
          } catch {
            // Fall through to DOM alignment.
          }
        }
      };

      const runWebAlign = (): boolean =>
        scrollAndHighlightWebSearchMatch(webScrollElRef.current, {
          query: searchQuery,
          messageId: msgId,
          matchedText: match.matchedText,
          occurrenceInMessage: match.occurrenceInMessage,
        });

      kickVirtualizer();
      let frame = 0;
      const tryAlign = () => {
        if (cancelled) return;
        frame += 1;
        if (runWebAlign()) {
          cleanupScroll();
          state.settled = true;
          // Settle passes after dynamic markdown/code blocks finish layout.
          for (const delay of [140, 320]) {
            timers.push(
              setTimeout(() => {
                if (!cancelled) runWebAlign();
              }, delay),
            );
          }
          return;
        }
        if (frame === 15 || frame === 35) {
          kickVirtualizer();
        }
        if (frame < 60) {
          rafCleanups.push(scheduleWebSearchRaf(tryAlign));
        } else {
          cleanupScroll();
        }
      };

      rafCleanups.push(scheduleWebSearchRaf(tryAlign));

      return () => {
        cancelled = true;
        cleanupScroll();
        for (const stopRaf of rafCleanups) stopRaf();
        for (const t of timers) clearTimeout(t);
      };
    }

    // Phase 2 (Mobile iOS / Android): Disengage follow-bottom and center row at 50% viewport height.
    const jumpNative = (attempt: number) => {
      if (cancelled) return;
      const listRef = nativeListRef.current;
      const data = nativeListDataRef.current;
      const vp = viewportRefLatest.current?.current;
      const rowIdx = findNativeListRowIndex(data, { ...match, messageId: msgId });

      if (msgId) {
        try {
          revealRefLatest.current?.(msgId);
        } catch {
          // Ignore reveal error.
        }
      }

      if (listRef && rowIdx >= 0 && typeof listRef.scrollToIndex === "function") {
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
        const scrollRow = (idx: number) => {
          try {
            nativeListRef.current?.cancelScroll?.();
            nativeListRef.current?.scrollToIndex?.({
              index: idx,
              animated: false,
              viewPosition: 0.5,
            });
          } catch {
            // Ignore scrollToIndex race.
          }
        };
        scrollRow(rowIdx);
        state.settled = true;
        for (const delay of [140, 340]) {
          timers.push(
            setTimeout(() => {
              if (cancelled) return;
              const liveIdx = findNativeListRowIndex(nativeListDataRef.current, {
                ...match,
                messageId: findLoadedMatchInItems(nativeListDataRef.current, match).messageId,
              });
              if (liveIdx >= 0) scrollRow(liveIdx);
            }, delay),
          );
        }
        return;
      }

      if (msgId && typeof vp?.scrollToMessage === "function") {
        try {
          vp.scrollToMessage(msgId);
          state.settled = true;
          return;
        } catch {
          // Retry below.
        }
      }

      if (attempt < 16) {
        timers.push(setTimeout(() => jumpNative(attempt + 1), 160));
      }
    };

    rafCleanups.push(scheduleWebSearchRaf(() => jumpNative(0)));

    return () => {
      cancelled = true;
      cleanupScroll();
      for (const stopRaf of rafCleanups) stopRaf();
      for (const t of timers) clearTimeout(t);
    };
  }, [isTargetAgent, matches, currentIndex, jumpRev, historySignal, searchReqId, searchQuery, bumpHistorySignal]);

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
  const activeMatchedText = matches[currentIndex]?.matchedText ?? searchQuery;
  const highlightCtxValue = useRef<ChatSearchHighlightValue | null>(null);
  if (isTargetAgent && searchQuery) {
    if (
      !highlightCtxValue.current ||
      highlightCtxValue.current.query !== searchQuery ||
      highlightCtxValue.current.activeMatchedText !== activeMatchedText
    ) {
      const built = buildNativeHighlightRegex(searchQuery, activeMatchedText);
      highlightCtxValue.current = {
        query: searchQuery,
        activeMatchedText,
        terms: built.terms,
        regex: built.regex,
      };
    }
  } else {
    highlightCtxValue.current = null;
  }

  return (
    <ChatSearchHostContext.Provider value={hostHandle}>
      <ChatSearchHighlightContext.Provider value={highlightCtxValue.current}>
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
                  testID="sidebarly-chat-search-query"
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
                {loading || loadingOlder ? (
                  <ActivityIndicator size="small" color={theme.foregroundMuted} />
                ) : null}
                {!loading ? (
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
                ) : null}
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
      </ChatSearchHighlightContext.Provider>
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

const PATCH_KEY = Symbol.for("sidebarly.chatSearchNavPatch.v3");
const PREV_PATCH_KEYS = [Symbol.for("sidebarly.chatSearchNavPatch.v2")] as const;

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

    // Native (iOS / Android) word highlighting while search widget is open (zero cost when closed).
    if (
      Platform.OS !== "web" &&
      type === Text &&
      getStore().active !== null &&
      !("__sidebarlyHl" in props) &&
      !(typeof props.testID === "string" && props.testID.startsWith("sidebarly-chat-search-")) &&
      (typeof props.children === "string" || Array.isArray(props.children))
    ) {
      const q = getStore().active?.query ?? "";
      const quickTerms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (textMayContainTerm(props.children, quickTerms)) {
        return origJsx(
          SidebarlyNativeHighlightText,
          {
            origType: type,
            origProps: props,
            origFn: orig,
            origJsx,
          },
          key,
        );
      }
    }

    // Native (iOS / Android) EnrichedMarkdown highlighting via built-in MD4C `==...==` highlight spans.
    if (
      Platform.OS !== "web" &&
      getStore().active !== null &&
      typeof type !== "string" &&
      type !== SidebarlyNativeHighlightMarkdown &&
      typeof props.markdown === "string" &&
      props.markdown.length > 0 &&
      !("__sidebarlyMdHl" in props) &&
      ("markdownStyle" in props ||
        "md4cFlags" in props ||
        "onLinkPress" in props ||
        "flavor" in props ||
        "allowFontScaling" in props)
    ) {
      return origJsx(
        SidebarlyNativeHighlightMarkdown,
        {
          origType: type,
          origProps: props,
          origFn: orig,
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

  // Deactivate older chatSearchNavPatch wrappers without rewinding jsx-runtime so sibling plugins stay intact.
  for (const prevKey of PREV_PATCH_KEYS) {
    const prev = rt[prevKey] as PatchState | undefined;
    if (prev && Array.isArray(prev.handlers)) {
      prev.active = false;
    }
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
