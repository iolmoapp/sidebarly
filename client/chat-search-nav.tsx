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
import {
  extractVisibleSearchText,
  pickBestSnippetOccurrenceIndex,
  splitSafeMarkdownBlocks,
} from "../shared/search-text";
import { searchAgentMatchesForHost } from "./host-rpc";
import {
  clearWebSearchHighlight,
  installWebTopEdgeFadePatch,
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
  getState?: () => {
    scroll?: number;
    scrollLength?: number;
    contentLength?: number;
  };
}

interface MeasurableNativeNode {
  measureInWindow?: (cb: (x: number, y: number, width: number, height: number) => void) => void;
  setNativeProps?: (props: Record<string, unknown>) => void;
}

interface FiberLike {
  return?: FiberLike | null;
  child?: FiberLike | null;
  sibling?: FiberLike | null;
  memoizedProps?: Record<string, unknown> | null;
  stateNode?: unknown;
}

function isTopEdgeFadeProps(props: Record<string, unknown> | null | undefined): boolean {
  if (!props || typeof props !== "object") return false;
  if (props.testID === "sidebar-top-scrim") return true;
  if (props.edge !== "top") return false;
  if (
    typeof props.solidFraction === "number" &&
    (props.backdrop === "surface0" ||
      props.backdrop === "surfaceWorkspace" ||
      props.backdrop === "surfaceSidebar" ||
      props.backdrop === "surface3")
  ) {
    return true;
  }
  return typeof props.gradientId === "string" && props.gradientId.startsWith("edge-fade-");
}

function hideFiberHostNodes(root: FiberLike): number {
  let hidden = 0;
  const fabricMgr = (
    globalThis as {
      nativeFabricUIManager?: {
        setNativeProps?: (node: unknown, props: Record<string, unknown>) => void;
      };
    }
  ).nativeFabricUIManager;
  const queue: Array<{ f: FiberLike; depth: number }> = [{ f: root, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < 32) {
    const cur = queue.shift()!;
    visited += 1;
    const sn = cur.f.stateNode as {
      node?: unknown;
      setNativeProps?: (p: Record<string, unknown>) => void;
      canonical?: { setNativeProps?: (p: Record<string, unknown>) => void } | null;
    } | null | undefined;
    if (sn && typeof sn === "object") {
      if (sn.node && typeof fabricMgr?.setNativeProps === "function") {
        try {
          fabricMgr.setNativeProps(sn.node, {
            opacity: 0,
            height: 0,
            width: 0,
            display: "none",
            pointerEvents: "none",
          });
          hidden += 1;
        } catch {
          // Ignore Fabric setNativeProps rejection on unsupported child view.
        }
      }
      const target =
        typeof sn.setNativeProps === "function"
          ? sn
          : typeof sn.canonical?.setNativeProps === "function"
            ? sn.canonical
            : null;
      if (target?.setNativeProps) {
        try {
          target.setNativeProps({
            style: { opacity: 0, height: 0, width: 0, display: "none" },
            opacity: 0,
            pointerEvents: "none",
          });
          hidden += 1;
        } catch {
          // Ignore non-mutable host node.
        }
      }
    }
    if (cur.depth < 6) {
      let ch = cur.f.child ?? null;
      while (ch) {
        queue.push({ f: ch, depth: cur.depth + 1 });
        ch = ch.sibling ?? null;
      }
    }
  }
  return hidden;
}

/**
 * Hides any Paseo top EdgeFade blackout gradient that already mounted before Sidebarly loaded
 * (e.g. FloatingHeaderLayout on cold boot or hot reload). Safe no-op if fiber handle is absent.
 */
function hideMountedTopEdgeFades(hostNode: unknown): void {
  if (Platform.OS === "web" || !hostNode || typeof hostNode !== "object") return;
  const rec = hostNode as Record<string, unknown>;
  const start = (rec.__internalInstanceHandle ??
    rec._internalFiberInstanceHandleDEV ??
    rec._internalInstanceHandle ??
    null) as FiberLike | null;
  if (!start || typeof start !== "object") return;

  // Walk all the way up to the FiberRoot, skipping our own already-visited child branch (`prev`)
  // so every sibling subtree (FloatingHeaderLayout overlay, SidebarListScroll scrim) is reached in O(1).
  let prev: FiberLike = start;
  let anc: FiberLike | null = start.return ?? null;
  for (let up = 0; up < 200 && anc; up += 1) {
    let sib = anc.child ?? null;
    while (sib) {
      if (sib !== prev) {
        const queue: Array<{ f: FiberLike; depth: number }> = [{ f: sib, depth: 0 }];
        let seen = 0;
        while (queue.length > 0 && seen < 160) {
          const cur = queue.shift()!;
          seen += 1;
          if (isTopEdgeFadeProps(cur.f.memoizedProps)) {
            hideFiberHostNodes(cur.f);
            continue;
          }
          if (cur.depth < 10) {
            let ch = cur.f.child ?? null;
            while (ch) {
              queue.push({ f: ch, depth: cur.depth + 1 });
              ch = ch.sibling ?? null;
            }
          }
        }
      }
      sib = sib.sibling ?? null;
    }
    prev = anc;
    anc = anc.return ?? null;
  }
}

interface NativeRowHit {
  readonly matchedText: string;
  readonly snippet: string;
}

interface NativeRowSlot {
  readonly id: number;
  readonly order: number;
  hits: readonly NativeRowHit[];
  measuredY: number | null;
  measuredHeight: number | null;
  measure?: (cb: (y: number, height: number) => void) => void;
}

interface NativeRowCoordinator {
  rowIndex: number;
  rowMsgId: string | null;
  rowAltIds: readonly string[];
  rowSeq: number | null;
  nextSlotId: number;
  nextOrder: number;
  version: number;
  readonly slots: Map<number, NativeRowSlot>;
  readonly listeners: Set<() => void>;
  setRowBoxNode(node: MeasurableNativeNode | null): void;
  registerSlot(
    order: number,
    hits: readonly NativeRowHit[],
    measure?: (cb: (y: number, height: number) => void) => void,
  ): number;
  updateSlot(
    id: number,
    hits: readonly NativeRowHit[],
    measure?: (cb: (y: number, height: number) => void) => void,
  ): void;
  unregisterSlot(id: number): void;
  allocateOrder(): number;
  subscribe(listener: () => void): () => void;
  getSnapshot(): number;
  getOrderedFlatHits(): {
    readonly flat: ReadonlyArray<{ readonly slotId: number; readonly localIdx: number; readonly hit: NativeRowHit }>;
    readonly startBySlotId: ReadonlyMap<number, number>;
  };
  measureAndCenterSlot(
    hl: ChatSearchHighlightValue,
    cb: (rect: { y: number; height: number } | null) => void,
  ): void;
  refreshMeasurements(): void;
}

interface ChatSearchHostHandle {
  setWebScrollEl(el: unknown): void;
  setNativeListRef(ref: NativeListRefLike | null): void;
  setNativeListData(data: readonly unknown[]): void;
  setNativeDisengageFollow(fn: (() => void) | null): void;
  noteNativeScroll(offsetY: number): void;
  registerNativeRow(coord: NativeRowCoordinator): () => void;
  setHistoryLoader(loader: { hasOlderHistory: boolean; canLoadEarlier: boolean; onLoadEarlier: () => void } | null): void;
}

interface ChatSearchHighlightValue {
  readonly searchReqId: number;
  readonly query: string;
  readonly activeMatchedText: string;
  readonly activeSnippet: string;
  readonly activeMessageId: string | null;
  readonly activeSeq: number | null;
  readonly activeRowIndex: number;
  readonly activeOccurrenceInMessage: number;
  readonly activeExpectedCount: number;
  readonly jumpRev: number;
  readonly terms: readonly string[];
  readonly regex: RegExp | null;
}

const ChatSearchHostContext = createContext<ChatSearchHostHandle | null>(null);
const ChatSearchHighlightContext = createContext<ChatSearchHighlightValue | null>(null);
const ChatSearchRowContext = createContext<NativeRowCoordinator | null>(null);
const InsideNativeMarkdownContext = createContext<boolean>(false);

const NATIVE_OTHER_HL_BG = "rgba(250, 204, 21, 0.32)";
const NATIVE_OTHER_HL_BG_INT = 0x52facc15 | 0;
const NATIVE_ACTIVE_HL_BG = "#fb923c";
const NATIVE_ACTIVE_HL_BG_INT = 0xfffb923c | 0;
const NATIVE_ACTIVE_HL_FG = "#111827";
const NATIVE_ACTIVE_HL_FG_INT = 0xff111827 | 0;

function rowMatchesHighlight(
  row: Pick<NativeRowCoordinator, "rowIndex" | "rowMsgId" | "rowAltIds" | "rowSeq">,
  hl: ChatSearchHighlightValue,
): boolean {
  // When Paseo splits one assistant message across multiple LegendList rows (intro, UI card, footer),
  // activeRowIndex pinpoints the exact chunk that owns the current occurrence.
  if (hl.activeRowIndex >= 0 && row.rowIndex >= 0) {
    return row.rowIndex === hl.activeRowIndex;
  }
  if (hl.activeMessageId) {
    if (row.rowMsgId === hl.activeMessageId || row.rowAltIds.includes(hl.activeMessageId)) {
      return true;
    }
  }
  if (hl.activeSeq !== null && row.rowSeq !== null && row.rowSeq === hl.activeSeq) {
    return true;
  }
  return false;
}

function createNativeRowCoordinator(
  initial: { rowIndex: number; rowMsgId: string | null; rowAltIds: readonly string[]; rowSeq: number | null },
): NativeRowCoordinator {
  let notifyQueued = false;
  let measureQueued = false;
  let rowBoxNode: MeasurableNativeNode | null = null;

  // Strictly transitive visual top-to-bottom sort: slots with measuredY sort by measuredY;
  // any slot whose measuredY is still null inherits a monotonic key from its preceding measured slot by order.
  const sortSlotsTopToBottom = (): NativeRowSlot[] => {
    const byOrder = [...coord.slots.values()].sort((a, b) => a.order - b.order || a.id - b.id);
    const keyById = new Map<number, number>();
    let lastMeasuredY: number | null = null;
    for (const s of byOrder) {
      if (s.measuredY !== null) {
        keyById.set(s.id, s.measuredY);
        lastMeasuredY = s.measuredY;
      } else if (lastMeasuredY !== null) {
        keyById.set(s.id, lastMeasuredY + 1 + s.order * 0.001);
      } else {
        keyById.set(s.id, Number.POSITIVE_INFINITY);
      }
    }
    return byOrder.sort((a, b) => {
      const ka = keyById.get(a.id) ?? Number.POSITIVE_INFINITY;
      const kb = keyById.get(b.id) ?? Number.POSITIVE_INFINITY;
      if (ka !== kb && Number.isFinite(ka) && Number.isFinite(kb) && Math.abs(ka - kb) > 4) {
        return ka - kb;
      }
      return a.order - b.order || a.id - b.id;
    });
  };

  const coord: NativeRowCoordinator = {
    rowIndex: initial.rowIndex,
    rowMsgId: initial.rowMsgId,
    rowAltIds: initial.rowAltIds,
    rowSeq: initial.rowSeq,
    nextSlotId: 1,
    nextOrder: 0,
    version: 0,
    slots: new Map(),
    listeners: new Set(),
    setRowBoxNode(node) {
      rowBoxNode = node;
    },
    allocateOrder() {
      const o = coord.nextOrder;
      coord.nextOrder += 1;
      return o;
    },
    registerSlot(order, hits, measure) {
      const id = coord.nextSlotId;
      coord.nextSlotId += 1;
      coord.slots.set(id, { id, order, hits, measuredY: null, measuredHeight: null, measure });
      scheduleNotify();
      coord.refreshMeasurements();
      return id;
    },
    updateSlot(id, hits, measure) {
      const prev = coord.slots.get(id);
      if (!prev) return;
      const sameLen = prev.hits.length === hits.length;
      const sameText =
        sameLen &&
        prev.hits.every((h, idx) => h.matchedText === hits[idx]!.matchedText && h.snippet === hits[idx]!.snippet);
      prev.measure = measure;
      if (!sameText) {
        prev.hits = hits;
        scheduleNotify();
      }
    },
    unregisterSlot(id) {
      if (coord.slots.delete(id)) {
        scheduleNotify();
      }
    },
    subscribe(listener) {
      coord.listeners.add(listener);
      return () => {
        coord.listeners.delete(listener);
      };
    },
    getSnapshot() {
      return coord.version;
    },
    getOrderedFlatHits() {
      const ordered = sortSlotsTopToBottom();
      const flat: Array<{ slotId: number; localIdx: number; hit: NativeRowHit }> = [];
      const startBySlotId = new Map<number, number>();
      for (const slot of ordered) {
        startBySlotId.set(slot.id, flat.length);
        for (let i = 0; i < slot.hits.length; i += 1) {
          flat.push({ slotId: slot.id, localIdx: i, hit: slot.hits[i]! });
        }
      }
      return { flat, startBySlotId };
    },
    refreshMeasurements() {
      if (measureQueued) return;
      measureQueued = true;
      setTimeout(() => {
        measureQueued = false;
        const allSlots = [...coord.slots.values()];
        if (allSlots.length <= 1) return;
        const prevSig = sortSlotsTopToBottom().map((s) => s.id).join(",");
        let remaining = allSlots.length;
        const doneOne = () => {
          remaining -= 1;
          if (remaining === 0) {
            const nextSig = sortSlotsTopToBottom().map((s) => s.id).join(",");
            if (nextSig !== prevSig) {
              scheduleNotify();
            }
          }
        };
        for (const slot of allSlots) {
          if (!slot.measure) {
            doneOne();
            continue;
          }
          try {
            slot.measure((y, height) => {
              if (height > 0 || y !== 0) {
                slot.measuredY = y;
                slot.measuredHeight = height;
              }
              doneOne();
            });
          } catch {
            doneOne();
          }
        }
      }, 60);
    },
    measureAndCenterSlot(hl, cb) {
      const allSlots = [...coord.slots.values()];
      if (allSlots.length === 0) {
        cb(null);
        return;
      }
      const prevOrderSig = sortSlotsTopToBottom().map((s) => s.id).join(",");
      let remaining = allSlots.length;
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        const nextOrderSig = sortSlotsTopToBottom().map((s) => s.id).join(",");
        if (nextOrderSig !== prevOrderSig) {
          scheduleNotify();
        }
        const { flat } = coord.getOrderedFlatHits();
        if (flat.length === 0) {
          cb(null);
          return;
        }
        const pickedFlatIdx = pickBestSnippetOccurrenceIndex(
          flat.map((f) => f.hit),
          hl.activeOccurrenceInMessage,
          hl.activeSnippet,
          hl.activeExpectedCount,
        );
        const picked = flat[pickedFlatIdx];
        const slot = picked ? coord.slots.get(picked.slotId) : undefined;
        if (slot && slot.measuredY !== null && (slot.measuredHeight ?? 0) > 0) {
          cb({ y: slot.measuredY, height: slot.measuredHeight! });
          return;
        }
        // Fallback when nested inline <Text> (e.g. inside Pressable links) reports empty bounds:
        // interpolate vertically across the row's measured container box.
        if (rowBoxNode?.measureInWindow) {
          try {
            rowBoxNode.measureInWindow((_rx, ry, _rw, rh) => {
              if (rh > 0) {
                const frac = (pickedFlatIdx + 0.5) / Math.max(1, flat.length);
                cb({ y: ry + rh * frac - 12, height: 24 });
              } else {
                cb(null);
              }
            });
            return;
          } catch {
            // Fall through.
          }
        }
        cb(null);
      };

      // Safety timeout in case a detached native node drops its measureInWindow callback.
      const guardTimer = setTimeout(finish, 120);
      for (const slot of allSlots) {
        if (!slot.measure) {
          remaining -= 1;
          if (remaining === 0) {
            clearTimeout(guardTimer);
            finish();
          }
          continue;
        }
        try {
          slot.measure((y, height) => {
            if (height > 0 || y !== 0) {
              slot.measuredY = y;
              slot.measuredHeight = height;
            }
            remaining -= 1;
            if (remaining === 0) {
              clearTimeout(guardTimer);
              finish();
            }
          });
        } catch {
          remaining -= 1;
          if (remaining === 0) {
            clearTimeout(guardTimer);
            finish();
          }
        }
      }
    },
  };

  function scheduleNotify() {
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      coord.version += 1;
      for (const listener of coord.listeners) {
        try {
          listener();
        } catch {
          // Ignore subscriber error.
        }
      }
    });
  }

  return coord;
}

const EMPTY_STRING_LIST: readonly string[] = [];

function ChatSearchRowScope({
  rowIndex,
  rowMsgId,
  rowAltIds,
  rowSeq,
  children,
}: {
  readonly rowIndex: number;
  readonly rowMsgId: string | null;
  readonly rowAltIds: readonly string[];
  readonly rowSeq: number | null;
  readonly children: ReactNode;
}) {
  const host = useContext(ChatSearchHostContext);

  const coordRef = useRef<NativeRowCoordinator | null>(null);
  if (!coordRef.current) {
    coordRef.current = createNativeRowCoordinator({ rowIndex, rowMsgId, rowAltIds, rowSeq });
  }
  const coord = coordRef.current;
  coord.rowIndex = rowIndex;
  coord.rowMsgId = rowMsgId;
  coord.rowAltIds = rowAltIds;
  coord.rowSeq = rowSeq;

  useEffect(() => {
    if (!host) return;
    return host.registerNativeRow(coord);
  }, [host, coord, rowIndex, rowMsgId, rowSeq]);

  return (
    <ChatSearchRowContext.Provider value={coord}>
      <View
        collapsable={false}
        ref={(node) => {
          coord.setRowBoxNode((node as unknown as MeasurableNativeNode | null) ?? null);
        }}
      >
        {children}
      </View>
    </ChatSearchRowContext.Provider>
  );
}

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

function collectHitsInPlainString(str: string, regex: RegExp): NativeRowHit[] {
  regex.lastIndex = 0;
  const out: NativeRowHit[] = [];
  let m: RegExpExecArray | null = regex.exec(str);
  while (m) {
    const full = m[0];
    if (!full) {
      regex.lastIndex += 1;
      m = regex.exec(str);
      continue;
    }
    const s = Math.max(0, m.index - 32);
    const e = Math.min(str.length, m.index + full.length + 48);
    out.push({
      matchedText: full,
      snippet: str.slice(s, e).replace(/\s+/g, " ").trim(),
    });
    if (out.length >= 100) break;
    m = regex.exec(str);
  }
  return out;
}

function collectHitsFromTextChildren(rawChildren: unknown, regex: RegExp): NativeRowHit[] {
  if (typeof rawChildren === "string") {
    return collectHitsInPlainString(rawChildren, regex);
  }
  if (Array.isArray(rawChildren)) {
    const out: NativeRowHit[] = [];
    for (const child of rawChildren) {
      if (typeof child === "string") {
        out.push(...collectHitsInPlainString(child, regex));
      }
    }
    return out;
  }
  return [];
}

function highlightNativeStringNode(
  str: string,
  regex: RegExp,
  origJsx: JsxFn,
  keyPrefix: string,
  activeLocalIdx: number,
  counter: { idx: number },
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
    const isActive = counter.idx === activeLocalIdx;
    counter.idx += 1;
    parts.push(
      origJsx(
        Text,
        {
          __sidebarlyHl: true,
          style: isActive
            ? {
                backgroundColor: NATIVE_ACTIVE_HL_BG,
                color: NATIVE_ACTIVE_HL_FG,
              }
            : {
                backgroundColor: NATIVE_OTHER_HL_BG,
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

function useSlotActiveLocalIndex(
  row: NativeRowCoordinator | null,
  hl: ChatSearchHighlightValue,
  hits: readonly NativeRowHit[],
  nodeRef: { current: MeasurableNativeNode | null },
): number {
  const orderRef = useRef<number | null>(null);
  if (row && orderRef.current === null) {
    orderRef.current = row.allocateOrder();
  }
  const slotIdRef = useRef<number | null>(null);

  const measureFn = useCallback(
    (cb: (y: number, height: number) => void) => {
      const node = nodeRef.current;
      if (node && typeof node.measureInWindow === "function") {
        node.measureInWindow((_x, y, _w, h) => cb(y, h));
      } else {
        cb(0, 0);
      }
    },
    [nodeRef],
  );

  useEffect(() => {
    if (!row || hits.length === 0) {
      if (row && slotIdRef.current !== null) {
        row.unregisterSlot(slotIdRef.current);
        slotIdRef.current = null;
      }
      return;
    }
    if (slotIdRef.current === null) {
      slotIdRef.current = row.registerSlot(orderRef.current ?? 0, hits, measureFn);
    } else {
      row.updateSlot(slotIdRef.current, hits, measureFn);
    }
  }, [row, hits, measureFn]);

  useEffect(() => {
    return () => {
      if (row && slotIdRef.current !== null) {
        row.unregisterSlot(slotIdRef.current);
        slotIdRef.current = null;
      }
    };
  }, [row]);

  useSyncExternalStore(
    useCallback((cb) => (row ? row.subscribe(cb) : () => {}), [row]),
    () => (row ? row.getSnapshot() : 0),
    () => 0,
  );

  if (!row || slotIdRef.current === null || !rowMatchesHighlight(row, hl)) {
    return -1;
  }
  const { flat, startBySlotId } = row.getOrderedFlatHits();
  if (flat.length === 0) return -1;
  const start = startBySlotId.get(slotIdRef.current);
  if (start === undefined) return -1;
  const pickedFlatIdx = pickBestSnippetOccurrenceIndex(
    flat.map((f) => f.hit),
    hl.activeOccurrenceInMessage,
    hl.activeSnippet,
    hl.activeExpectedCount,
  );
  if (pickedFlatIdx >= start && pickedFlatIdx < start + hits.length) {
    return pickedFlatIdx - start;
  }
  return -1;
}

function SidebarlyNativeHighlightTextActive({
  origType,
  origProps,
  origFn,
  origJsx,
  hl,
}: {
  readonly origType: unknown;
  readonly origProps: Record<string, unknown>;
  readonly origFn: JsxFn;
  readonly origJsx: JsxFn;
  readonly hl: ChatSearchHighlightValue;
}) {
  const row = useContext(ChatSearchRowContext);
  const nodeRef = useRef<MeasurableNativeNode | null>(null);
  const origRefLatest = useRef(origProps.ref);
  origRefLatest.current = origProps.ref;
  const mergedRef = useCallback((node: unknown) => {
    nodeRef.current = (node as MeasurableNativeNode | null) ?? null;
    assignRef(origRefLatest.current, node);
  }, []);

  const origOnLayoutLatest = useRef<((ev: unknown) => void) | undefined>(
    typeof origProps.onLayout === "function" ? (origProps.onLayout as (ev: unknown) => void) : undefined,
  );
  origOnLayoutLatest.current =
    typeof origProps.onLayout === "function" ? (origProps.onLayout as (ev: unknown) => void) : undefined;
  const handleLayout = useCallback(
    (ev: unknown) => {
      origOnLayoutLatest.current?.(ev);
      row?.refreshMeasurements();
    },
    [row],
  );

  const hits = hl.regex ? collectHitsFromTextChildren(origProps.children, hl.regex) : [];
  const activeLocalIdx = useSlotActiveLocalIndex(row, hl, hits, nodeRef);

  if (!hl.regex || hits.length === 0) {
    return origFn(origType, origProps) as ReactNode;
  }

  const counter = { idx: 0 };
  const rawChildren = origProps.children;
  let nextChildren: unknown = rawChildren;
  if (typeof rawChildren === "string") {
    nextChildren = highlightNativeStringNode(rawChildren, hl.regex, origJsx, "hl", activeLocalIdx, counter);
  } else if (Array.isArray(rawChildren)) {
    nextChildren = rawChildren.map((child, idx) =>
      typeof child === "string"
        ? highlightNativeStringNode(child, hl.regex!, origJsx, `hl-${idx}`, activeLocalIdx, counter)
        : child,
    );
  }
  return origFn(origType, {
    ...origProps,
    __sidebarlyHl: true,
    ref: mergedRef,
    onLayout: handleLayout,
    children: nextChildren,
  }) as ReactNode;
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
  const insideMd = useContext(InsideNativeMarkdownContext);
  if (insideMd || !hl?.regex || !textMayContainTerm(origProps.children, hl.terms)) {
    return origFn(origType, origProps) as ReactNode;
  }
  return (
    <SidebarlyNativeHighlightTextActive
      origType={origType}
      origProps={origProps}
      origFn={origFn}
      origJsx={origJsx}
      hl={hl}
    />
  );
}

const MD_PROTECTED_TOKEN_RE =
  /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|==[^=\n]+==|!?\[[^\]\n]*\]\([^)\n]*\)|<[^>\n]+>|https?:\/\/[^\s<>)\]]+|\$\$[\s\S]*?\$\$)/g;
const MD_UNSAFE_MATCH_CHARS_RE = /[`*_~=[\]()\\<>#\n]/;

function wrapMarkdownProseMatches(
  prose: string,
  regex: RegExp,
  onlyOccurrenceIdx: number | null,
  counter: { idx: number },
  hitsOut?: NativeRowHit[],
): string {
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
      const occ = counter.idx;
      counter.idx += 1;
      if (hitsOut) {
        const s = Math.max(0, m.index - 32);
        const e = Math.min(prose.length, m.index + full.length + 48);
        hitsOut.push({
          matchedText: full,
          snippet: prose.slice(s, e).replace(/\s+/g, " ").trim(),
        });
      }
      if (onlyOccurrenceIdx === null || onlyOccurrenceIdx === occ) {
        out += prose.slice(lastIndex, m.index);
        out += `==${full}==`;
        lastIndex = m.index + full.length;
      }
      count += 1;
      if (count >= 120) break;
    }
    m = regex.exec(prose);
  }
  if (lastIndex === 0) return prose;
  return out + prose.slice(lastIndex);
}

function highlightNativeMarkdownString(
  markdown: string,
  regex: RegExp,
  onlyOccurrenceIdx: number | null = null,
): { readonly markdown: string; readonly hits: NativeRowHit[] } {
  const hits: NativeRowHit[] = [];
  if (!markdown) return { markdown, hits };
  MD_PROTECTED_TOKEN_RE.lastIndex = 0;
  const counter = { idx: 0 };
  let out = "";
  let lastIndex = 0;
  let m: RegExpExecArray | null = MD_PROTECTED_TOKEN_RE.exec(markdown);
  while (m) {
    const token = m[0];
    if (m.index > lastIndex) {
      out += wrapMarkdownProseMatches(
        markdown.slice(lastIndex, m.index),
        regex,
        onlyOccurrenceIdx,
        counter,
        hits,
      );
    }
    if (token.startsWith("[") && !token.includes("`")) {
      const splitIdx = token.indexOf("](");
      if (splitIdx > 1) {
        const label = token.slice(1, splitIdx);
        const rest = token.slice(splitIdx);
        out += `[${wrapMarkdownProseMatches(label, regex, onlyOccurrenceIdx, counter, hits)}${rest}`;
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
    out += wrapMarkdownProseMatches(
      markdown.slice(lastIndex),
      regex,
      onlyOccurrenceIdx,
      counter,
      hits,
    );
  }
  return { markdown: out, hits };
}

function SidebarlyNativeMarkdownBlock({
  origType,
  origProps,
  origFn,
  blockMarkdown,
  hl,
}: {
  readonly origType: unknown;
  readonly origProps: Record<string, unknown>;
  readonly origFn: JsxFn;
  readonly blockMarkdown: string;
  readonly hl: ChatSearchHighlightValue;
}) {
  const row = useContext(ChatSearchRowContext);
  const boxRef = useRef<MeasurableNativeNode | null>(null);
  const scan = hl.regex
    ? highlightNativeMarkdownString(blockMarkdown, hl.regex, null)
    : { markdown: blockMarkdown, hits: [] as NativeRowHit[] };
  const activeLocalIdx = useSlotActiveLocalIndex(row, hl, scan.hits, boxRef);

  if (!hl.regex || scan.hits.length === 0) {
    return (
      <InsideNativeMarkdownContext.Provider value={true}>
        {origFn(origType, { ...origProps, __sidebarlyMdHl: true, markdown: blockMarkdown }) as ReactNode}
      </InsideNativeMarkdownContext.Provider>
    );
  }

  const isActiveBlock = activeLocalIdx >= 0;
  // When a single paragraph contains multiple matches and owns the active match, highlight only
  // the active occurrence in vivid orange so stepping Prev/Next visibly moves the selection.
  const finalMarkdown =
    isActiveBlock && scan.hits.length > 1
      ? highlightNativeMarkdownString(blockMarkdown, hl.regex, activeLocalIdx).markdown
      : scan.markdown;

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
  // Active match: vivid solid orange + dark ink; other visible matches: soft amber inheriting theme ink.
  const highlightStyle = isActiveBlock
    ? {
        backgroundColor: isProcessedStyle ? NATIVE_ACTIVE_HL_BG_INT : NATIVE_ACTIVE_HL_BG,
        color: isProcessedStyle ? NATIVE_ACTIVE_HL_FG_INT : NATIVE_ACTIVE_HL_FG,
      }
    : {
        backgroundColor: isProcessedStyle ? NATIVE_OTHER_HL_BG_INT : NATIVE_OTHER_HL_BG,
      };

  return (
    <InsideNativeMarkdownContext.Provider value={true}>
      <View
        collapsable={false}
        ref={(node) => {
          boxRef.current = (node as unknown as MeasurableNativeNode | null) ?? null;
        }}
      >
        {origFn(origType, {
          ...origProps,
          __sidebarlyMdHl: true,
          markdown: finalMarkdown,
          md4cFlags: { ...existingFlags, highlight: true },
          markdownStyle: { ...existingStyle, highlight: highlightStyle },
        }) as ReactNode}
      </View>
    </InsideNativeMarkdownContext.Provider>
  );
}

function SidebarlyNativeHighlightMarkdownActive({
  origType,
  origProps,
  origFn,
  rawMarkdown,
  hl,
}: {
  readonly origType: unknown;
  readonly origProps: Record<string, unknown>;
  readonly origFn: JsxFn;
  readonly rawMarkdown: string;
  readonly hl: ChatSearchHighlightValue;
}) {
  const blocks = splitSafeMarkdownBlocks(rawMarkdown);
  const matchingBlockCount =
    blocks.length > 1 && hl.regex
      ? blocks.filter((b) => textMayContainTerm(extractVisibleSearchText(b), hl.terms)).length
      : 0;

  if (blocks.length > 1 && matchingBlockCount >= 2) {
    return (
      <View style={{ gap: 10 }}>
        {blocks.map((block, idx) => (
          <SidebarlyNativeMarkdownBlock
            key={idx}
            origType={origType}
            origProps={origProps}
            origFn={origFn}
            blockMarkdown={block}
            hl={hl}
          />
        ))}
      </View>
    );
  }

  return (
    <SidebarlyNativeMarkdownBlock
      origType={origType}
      origProps={origProps}
      origFn={origFn}
      blockMarkdown={rawMarkdown}
      hl={hl}
    />
  );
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
  const insideMd = useContext(InsideNativeMarkdownContext);
  const rawMarkdown = typeof origProps.markdown === "string" ? origProps.markdown : "";
  if (insideMd || !hl?.regex || !rawMarkdown || !textMayContainTerm(rawMarkdown, hl.terms)) {
    return origFn(origType, origProps) as ReactNode;
  }
  return (
    <SidebarlyNativeHighlightMarkdownActive
      origType={origType}
      origProps={origProps}
      origFn={origFn}
      rawMarkdown={rawMarkdown}
      hl={hl}
    />
  );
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
      const visibleText = extractVisibleSearchText(meta.text);
      if (!visibleText) continue;
      const lower = visibleText.toLowerCase();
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
        const end = Math.min(visibleText.length, h.pos + h.len + 48);
        out.push({
          seq: meta.seq ?? i,
          messageId: meta.messageId,
          itemType: meta.itemType || "assistant_message",
          occurrenceInMessage: occ,
          matchedText: visibleText.slice(h.pos, h.pos + h.len),
          snippet: visibleText.slice(start, end).replace(/\s+/g, " ").trim(),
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

const ROW_TEXT_IGNORED_KEYS = new Set([
  "id",
  "key",
  "rowKey",
  "messageId",
  "clientMessageId",
  "turnId",
  "agentId",
  "serverId",
  "kind",
  "type",
  "role",
  "provider",
  "timestamp",
  "createdAt",
  "updatedAt",
  "url",
  "src",
  "href",
  "language",
  "lang",
  "itemType",
  "status",
  "source",
  "pluginId",
  "pluginItemId",
  "itemKind",
  "version",
  "timelineCursor",
]);

function extractNativeRowSearchableText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const rec = raw as Record<string, unknown>;
  // Plugin-transformed split chunks (e.g. Cleanly text/UI blocks) carry the entire unsplit
  // message inside `source`; scan ONLY this chunk's own `data` payload so each chunk counts its own hits.
  if (rec.kind === "plugin" && rec.data && typeof rec.data === "object") {
    const data = rec.data as Record<string, unknown>;
    if (typeof data.markdown === "string") return extractVisibleSearchText(data.markdown);
    if (typeof data.text === "string") return extractVisibleSearchText(data.text);
    if (typeof data.code === "string") {
      // Cleanly UI block specs store code in `data.code`; strip url/src/href/Load(...) just like ```ui blocks.
      return extractVisibleSearchText(`\`\`\`ui\n${data.code}\n\`\`\``);
    }
    const parts: string[] = [];
    const visitData = (val: unknown, depth: number) => {
      if (depth > 4 || parts.length >= 60 || val === null || val === undefined) return;
      if (typeof val === "string") {
        if (val.length >= 2) parts.push(val);
        return;
      }
      if (Array.isArray(val)) {
        for (const item of val) visitData(item, depth + 1);
        return;
      }
      if (typeof val === "object") {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (ROW_TEXT_IGNORED_KEYS.has(k)) continue;
          visitData(v, depth + 1);
        }
      }
    };
    visitData(data, 0);
    return extractVisibleSearchText(parts.join("\n"));
  }
  const meta = extractItemMeta(raw);
  if (meta?.text) return extractVisibleSearchText(meta.text);
  const parts: string[] = [];
  const visit = (val: unknown, depth: number) => {
    if (depth > 4 || parts.length >= 60 || val === null || val === undefined) return;
    if (typeof val === "string") {
      if (val.length >= 2) parts.push(val);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item, depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (ROW_TEXT_IGNORED_KEYS.has(k)) continue;
        visit(v, depth + 1);
      }
    }
  };
  visit(raw, 0);
  return extractVisibleSearchText(parts.join("\n"));
}

function findAllNativeListRowIndices(data: readonly unknown[], match: ChatSearchMatch): number[] {
  const indices: number[] = [];

  // Pass 1: exact messageId / altId match (collects ALL split chunks belonging to one message).
  if (match.messageId) {
    for (let i = 0; i < data.length; i += 1) {
      const meta = extractItemMeta(data[i]);
      if (meta && (meta.messageId === match.messageId || meta.altIds.includes(match.messageId))) {
        indices.push(i);
        continue;
      }
      const raw = data[i] as Record<string, unknown> | null | undefined;
      if (raw && typeof raw === "object") {
        if (raw.id === match.messageId || raw.key === match.messageId) {
          indices.push(i);
          continue;
        }
        if (typeof raw.rowKey === "string" && raw.rowKey.includes(match.messageId)) {
          indices.push(i);
        }
      }
    }
    if (indices.length > 0) return indices;
  }

  // Pass 2: exact seq match.
  if (typeof match.seq === "number" && match.seq >= 0) {
    for (let i = 0; i < data.length; i += 1) {
      const meta = extractItemMeta(data[i]);
      if (meta?.seq !== null && meta?.seq === match.seq) {
        indices.push(i);
      }
    }
    if (indices.length > 0) return indices;
  }

  const single = findNativeListRowIndex(data, match);
  return single >= 0 ? [single] : [];
}

function countVisibleHitsInRow(raw: unknown, regex: RegExp | null, coord?: NativeRowCoordinator): number {
  if (coord && coord.slots.size > 0) {
    return coord.getOrderedFlatHits().flat.length;
  }
  if (regex) {
    const visible = extractNativeRowSearchableText(raw);
    if (visible) {
      const hits = collectHitsInPlainString(visible, regex);
      if (hits.length > 0) return hits.length;
    }
  }
  return 0;
}

function resolveNativeTargetRowAndLocalOcc(
  data: readonly unknown[],
  match: ChatSearchMatch,
  regex: RegExp | null,
  expectedCountInMessage: number,
  mountedRows: ReadonlySet<NativeRowCoordinator>,
): {
  readonly targetRowIdx: number;
  readonly localOcc: number;
  readonly localExpected: number;
} {
  const rowIndices = findAllNativeListRowIndices(data, match);
  if (rowIndices.length === 0) {
    return {
      targetRowIdx: -1,
      localOcc: match.occurrenceInMessage,
      localExpected: expectedCountInMessage,
    };
  }
  if (rowIndices.length === 1) {
    return {
      targetRowIdx: rowIndices[0]!,
      localOcc: match.occurrenceInMessage,
      localExpected: expectedCountInMessage,
    };
  }

  const coordByRowIdx = new Map<number, NativeRowCoordinator>();
  for (const c of mountedRows) {
    if (c.rowIndex >= 0) coordByRowIdx.set(c.rowIndex, c);
  }

  const rowCounts = rowIndices.map((rIdx) =>
    countVisibleHitsInRow(data[rIdx], regex, coordByRowIdx.get(rIdx)),
  );
  const totalCount = rowCounts.reduce((acc, n) => acc + n, 0);

  if (totalCount > 0) {
    const clampedOcc = Math.min(totalCount - 1, Math.max(0, match.occurrenceInMessage));
    let cursor = 0;
    for (let i = 0; i < rowIndices.length; i += 1) {
      const cnt = rowCounts[i]!;
      if (cnt > 0 && clampedOcc < cursor + cnt) {
        return {
          targetRowIdx: rowIndices[i]!,
          localOcc: clampedOcc - cursor,
          localExpected: cnt,
        };
      }
      cursor += cnt;
    }
  }

  // Fallback if split row payloads are opaque: map occurrence proportionally across chunks.
  const denom = Math.max(1, expectedCountInMessage - 1);
  const frac = Math.min(1, Math.max(0, match.occurrenceInMessage / denom));
  const chunkIdx = Math.min(rowIndices.length - 1, Math.round(frac * (rowIndices.length - 1)));
  return {
    targetRowIdx: rowIndices[chunkIdx]!,
    localOcc: 0,
    localExpected: 1,
  };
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

  const hostRootViewRef = useRef<MeasurableNativeNode | null>(null);
  const webScrollElRef = useRef<unknown>(null);
  const nativeListRef = useRef<NativeListRefLike | null>(null);
  const nativeListDataRef = useRef<readonly unknown[]>([]);
  const nativeDisengageFollowRef = useRef<(() => void) | null>(null);
  const lastNativeScrollYRef = useRef<number>(0);
  const lastNativeRowIdxRef = useRef<number>(-1);
  const nativeRowsRef = useRef<Set<NativeRowCoordinator>>(new Set());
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
  const matchesRef = useRef<ChatSearchMatch[]>(matches);
  matchesRef.current = matches;
  const reconciledMsgIdsRef = useRef<Set<string>>(new Set());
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

  // Suppress any pre-mounted top EdgeFade blackout gradient on cold boot / hot reload.
  useEffect(() => {
    if (Platform.OS === "web") return;
    const run = () => hideMountedTopEdgeFades(hostRootViewRef.current);
    run();
    const t1 = setTimeout(run, 180);
    const t2 = setTimeout(run, 750);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [agentId]);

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
    noteNativeScroll(offsetY) {
      if (typeof offsetY === "number" && Number.isFinite(offsetY)) {
        lastNativeScrollYRef.current = offsetY;
      }
    },
    registerNativeRow(coord) {
      nativeRowsRef.current.add(coord);
      return () => {
        nativeRowsRef.current.delete(coord);
      };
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
    reconciledMsgIdsRef.current.clear();
    lastNativeRowIdxRef.current = -1;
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

    const sameMessageCount = matches.filter(
      (m) => (msgId && m.messageId === msgId) || m.seq === match.seq,
    ).length;

    // Keep all visible occurrences highlighted even while older history pages are loading.
    if (Platform.OS === "web" && webScrollElRef.current) {
      syncWebSearchHighlightsOnly(webScrollElRef.current, {
        query: searchQuery,
        matchedText: match.matchedText,
        snippet: match.snippet,
        messageId: msgId,
        occurrenceInMessage: match.occurrenceInMessage,
        expectedCountInMessage: sameMessageCount,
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

      let activeOcc = match.occurrenceInMessage;
      let activeExpected = sameMessageCount;
      const runWebAlign = () =>
        scrollAndHighlightWebSearchMatch(webScrollElRef.current, {
          query: searchQuery,
          messageId: msgId,
          matchedText: match.matchedText,
          snippet: match.snippet,
          occurrenceInMessage: activeOcc,
          expectedCountInMessage: activeExpected,
        });

      const reconcileWithRenderedDom = (res: ReturnType<typeof runWebAlign>) => {
        if (!res.ok || !msgId || res.visibleCount <= 0) return;
        if (reconciledMsgIdsRef.current.has(msgId)) return;
        reconciledMsgIdsRef.current.add(msgId);

        const curMatches = matchesRef.current;
        let first = -1;
        let last = -1;
        for (let i = 0; i < curMatches.length; i += 1) {
          const m = curMatches[i]!;
          if (m.messageId === msgId || m.seq === match.seq) {
            if (first === -1) first = i;
            last = i;
          }
        }
        if (first === -1) return;
        const oldCount = last - first + 1;
        if (oldCount === res.visibleCount) return;

        const clampedPicked = Math.min(res.visibleCount - 1, Math.max(0, res.pickedIndex));
        activeOcc = clampedPicked;
        activeExpected = res.visibleCount;

        const base = curMatches[first]!;
        const replacement: ChatSearchMatch[] = res.visibleHits.map((hit, occ) => ({
          seq: base.seq,
          messageId: msgId,
          itemType: base.itemType,
          occurrenceInMessage: occ,
          matchedText: hit.matchedText || base.matchedText,
          snippet: hit.snippet || base.snippet,
        }));
        const nextMatches = [
          ...curMatches.slice(0, first),
          ...replacement,
          ...curMatches.slice(last + 1),
        ];
        const nextIdx =
          currentIndex >= first && currentIndex <= last
            ? first + clampedPicked
            : currentIndex > last
              ? currentIndex + (res.visibleCount - oldCount)
              : currentIndex;
        // Mark the reconciled index already settled so React does not double-scroll.
        pendingJumpRef.current = {
          jumpKey: `${searchReqId}:${nextIdx}:${jumpRev}`,
          pagesRequested: state.pagesRequested,
          lastLoadAt: state.lastLoadAt,
          settled: true,
        };
        matchesRef.current = nextMatches;
        setMatches(nextMatches);
        setCurrentIndex(nextIdx);
      };

      kickVirtualizer();
      let frame = 0;
      const tryAlign = () => {
        if (cancelled) return;
        frame += 1;
        const aligned = runWebAlign();
        if (aligned.ok) {
          cleanupScroll();
          state.settled = true;
          reconcileWithRenderedDom(aligned);
          // Settle passes after dynamic markdown/code blocks finish layout.
          for (const delay of [140, 320]) {
            timers.push(
              setTimeout(() => {
                if (!cancelled) {
                  const settledRes = runWebAlign();
                  reconcileWithRenderedDom(settledRes);
                }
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

    // Phase 2 (Mobile iOS / Android): Center the EXACT active occurrence at 46% viewport height,
    // supporting multi-row split assistant messages (intro + plugin UI card + footer) and intra-row stepping.
    const nativeRegex = buildNativeHighlightRegex(searchQuery, match.matchedText).regex;
    const targetNative = resolveNativeTargetRowAndLocalOcc(
      nativeListDataRef.current,
      { ...match, messageId: msgId },
      nativeRegex,
      sameMessageCount,
      nativeRowsRef.current,
    );

    const findActiveNativeCoord = (targetRowIdx: number): NativeRowCoordinator | null => {
      if (targetRowIdx >= 0) {
        for (const coord of nativeRowsRef.current) {
          if (coord.rowIndex === targetRowIdx) return coord;
        }
      }
      for (const coord of nativeRowsRef.current) {
        if (msgId && (coord.rowMsgId === msgId || coord.rowAltIds.includes(msgId))) {
          return coord;
        }
        if (coord.rowSeq !== null && coord.rowSeq === match.seq) {
          return coord;
        }
      }
      return null;
    };

    const centerActiveNativeSlot = (
      targetRowIdx: number,
      onDone?: (centered: boolean, absDelta: number) => void,
    ) => {
      if (cancelled) return;
      const coord = findActiveNativeCoord(targetRowIdx);
      const rootNode = hostRootViewRef.current;
      const hlSnap = highlightCtxValue.current;
      if (!coord || !hlSnap || !rootNode?.measureInWindow) {
        onDone?.(false, Number.POSITIVE_INFINITY);
        return;
      }
      try {
        rootNode.measureInWindow((_rx, ry, _rw, rh) => {
          if (cancelled || rh <= 0) {
            onDone?.(false, Number.POSITIVE_INFINITY);
            return;
          }
          coord.measureAndCenterSlot(hlSnap, (slotRect) => {
            if (cancelled || !slotRect) {
              onDone?.(false, Number.POSITIVE_INFINITY);
              return;
            }
            const desiredY = ry + rh * 0.46;
            const slotMidY = slotRect.y + slotRect.height * 0.5;
            const delta = slotMidY - desiredY;
            const absDelta = Math.abs(delta);
            // Reject wildly stale off-screen coordinates before scrollToIndex has settled.
            if (absDelta > Math.max(rh * 3, 2400)) {
              onDone?.(false, absDelta);
              return;
            }
            const list = nativeListRef.current;
            const st = list?.getState?.();
            const currentScroll =
              typeof st?.scroll === "number" && Number.isFinite(st.scroll)
                ? st.scroll
                : lastNativeScrollYRef.current;
            if (absDelta > 14 && list?.scrollToOffset) {
              const rawNext = Math.max(0, currentScroll + delta);
              const maxScroll =
                typeof st?.contentLength === "number" &&
                typeof st?.scrollLength === "number" &&
                st.contentLength > st.scrollLength
                  ? st.contentLength - st.scrollLength
                  : Number.POSITIVE_INFINITY;
              const nextOffset = Math.min(maxScroll, rawNext);
              try {
                nativeDisengageFollowRef.current?.();
                list.cancelScroll?.();
                list.scrollToOffset({ offset: nextOffset, animated: false });
                lastNativeScrollYRef.current = nextOffset;
              } catch {
                // Ignore scrollToOffset race.
              }
            }
            onDone?.(true, absDelta);
          });
        });
      } catch {
        onDone?.(false, Number.POSITIVE_INFINITY);
      }
    };

    const jumpNative = (attempt: number) => {
      if (cancelled) return;
      const listRef = nativeListRef.current;
      const data = nativeListDataRef.current;
      const vp = viewportRefLatest.current?.current;
      const resolved = resolveNativeTargetRowAndLocalOcc(
        data,
        { ...match, messageId: msgId },
        nativeRegex,
        sameMessageCount,
        nativeRowsRef.current,
      );
      const rowIdx = resolved.targetRowIdx >= 0 ? resolved.targetRowIdx : targetNative.targetRowIdx;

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

        const activeCoord = findActiveNativeCoord(rowIdx);
        const sameMountedRow =
          rowIdx === lastNativeRowIdxRef.current &&
          activeCoord !== null &&
          activeCoord.slots.size > 0;

        if (sameMountedRow) {
          state.settled = true;
          centerActiveNativeSlot(rowIdx);
          timers.push(setTimeout(() => { if (!cancelled) centerActiveNativeSlot(rowIdx); }, 180));
          return;
        }

        const scrollRow = (idx: number) => {
          try {
            nativeDisengageFollowRef.current?.();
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
        lastNativeRowIdxRef.current = rowIdx;
        state.settled = true;

        // Progressive settle loop handles LegendList dynamic height measurement across tall UI cards.
        const settlePass = (pass: number) => {
          if (cancelled || pass >= 4) return;
          centerActiveNativeSlot(rowIdx, (centered, absDelta) => {
            if (cancelled) return;
            if (!centered) {
              scrollRow(rowIdx);
              timers.push(setTimeout(() => settlePass(pass + 1), 200));
            } else if (absDelta > 28 && pass < 3) {
              timers.push(setTimeout(() => settlePass(pass + 1), 180));
            }
          });
        };
        timers.push(setTimeout(() => settlePass(0), 180));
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
  const activeMatch = matches[currentIndex] ?? null;
  const activeMatchedText = activeMatch?.matchedText ?? searchQuery;
  const activeSnippet = activeMatch?.snippet ?? "";
  const activeResolved = activeMatch
    ? findLoadedMatchInItems(
        Platform.OS !== "web" && nativeListDataRef.current.length > 0
          ? nativeListDataRef.current
          : items,
        activeMatch,
      )
    : { loaded: false, messageId: null };
  const activeMessageId = activeResolved.messageId ?? activeMatch?.messageId ?? null;
  const activeSeq = activeMatch ? activeMatch.seq : null;
  const activeMessageCount = activeMatch
    ? matches.filter(
        (m) => (activeMessageId && m.messageId === activeMessageId) || m.seq === activeMatch.seq,
      ).length
    : 0;
  const highlightCtxValue = useRef<ChatSearchHighlightValue | null>(null);
  if (isTargetAgent && searchQuery) {
    const prev = highlightCtxValue.current;
    const built =
      prev && prev.query === searchQuery && prev.activeMatchedText === activeMatchedText
        ? { terms: prev.terms, regex: prev.regex }
        : buildNativeHighlightRegex(searchQuery, activeMatchedText);
    const nativeTarget =
      Platform.OS !== "web" && activeMatch
        ? resolveNativeTargetRowAndLocalOcc(
            nativeListDataRef.current,
            { ...activeMatch, messageId: activeMessageId },
            built.regex,
            activeMessageCount,
            nativeRowsRef.current,
          )
        : null;
    const activeRowIndex = nativeTarget ? nativeTarget.targetRowIdx : -1;
    const activeOccurrenceInMessage = nativeTarget
      ? nativeTarget.localOcc
      : (activeMatch?.occurrenceInMessage ?? 0);
    const activeExpectedCount = nativeTarget
      ? nativeTarget.localExpected
      : activeMessageCount;

    if (
      !prev ||
      prev.searchReqId !== searchReqId ||
      prev.query !== searchQuery ||
      prev.activeMatchedText !== activeMatchedText ||
      prev.activeSnippet !== activeSnippet ||
      prev.activeMessageId !== activeMessageId ||
      prev.activeSeq !== activeSeq ||
      prev.activeRowIndex !== activeRowIndex ||
      prev.activeOccurrenceInMessage !== activeOccurrenceInMessage ||
      prev.activeExpectedCount !== activeExpectedCount ||
      prev.jumpRev !== jumpRev
    ) {
      highlightCtxValue.current = {
        searchReqId,
        query: searchQuery,
        activeMatchedText,
        activeSnippet,
        activeMessageId,
        activeSeq,
        activeRowIndex,
        activeOccurrenceInMessage,
        activeExpectedCount,
        jumpRev,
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
        <View
          collapsable={false}
          ref={(node) => {
            hostRootViewRef.current = (node as unknown as MeasurableNativeNode | null) ?? null;
          }}
          style={{ flex: 1, minHeight: 0, position: "relative" }}
        >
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

  const origOnScrollLatest = useRef<((event: unknown) => void) | undefined>(
    typeof origProps.onScroll === "function"
      ? (origProps.onScroll as (event: unknown) => void)
      : undefined,
  );
  origOnScrollLatest.current =
    typeof origProps.onScroll === "function"
      ? (origProps.onScroll as (event: unknown) => void)
      : undefined;

  const origRenderItemLatest = useRef<((info: Record<string, unknown>) => ReactNode) | undefined>(
    typeof origProps.renderItem === "function"
      ? (origProps.renderItem as (info: Record<string, unknown>) => ReactNode)
      : undefined,
  );
  origRenderItemLatest.current =
    typeof origProps.renderItem === "function"
      ? (origProps.renderItem as (info: Record<string, unknown>) => ReactNode)
      : undefined;

  const handleNativeScroll = useCallback((ev: unknown) => {
    const y = (ev as { nativeEvent?: { contentOffset?: { y?: number } } } | null)?.nativeEvent
      ?.contentOffset?.y;
    if (typeof y === "number") {
      hostRef.current?.noteNativeScroll(y);
    }
    origOnScrollLatest.current?.(ev);
  }, []);

  const wrappedRenderItem = useCallback((info: Record<string, unknown>) => {
    const rendered = origRenderItemLatest.current?.(info);
    const meta = extractItemMeta(info?.item);
    const rowIndex = typeof info?.index === "number" ? info.index : -1;
    if (!meta || (!meta.messageId && meta.seq === null)) {
      return rendered;
    }
    return (
      <ChatSearchRowScope
        rowIndex={rowIndex}
        rowMsgId={meta.messageId}
        rowAltIds={meta.altIds.length > 0 ? meta.altIds : EMPTY_STRING_LIST}
        rowSeq={meta.seq}
      >
        {rendered}
      </ChatSearchRowScope>
    );
  }, []);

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

  if (isWebDiv) {
    return origFn(origType, {
      ...origProps,
      ref: mergedRef,
    }) as ReactNode;
  }

  return origFn(origType, {
    ...origProps,
    ref: mergedRef,
    onScroll: handleNativeScroll,
    ...(typeof origProps.renderItem === "function" ? { renderItem: wrappedRenderItem } : {}),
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
  legacySentinels?: Map<symbol, { sentinel: PatchState; id: number }>;
  __sidebarlyInertSentinel?: boolean;
}

const INERT_CHAT_SEARCH_HANDLER: PatchHandler = (orig, _origJsx, type, props, key) =>
  orig(type, props, key);

function claimLegacyChatSearchPatches(
  rt: MutableJsxRuntime,
  sentinels: Map<symbol, { sentinel: PatchState; id: number }>,
): void {
  for (const prevKey of PREV_PATCH_KEYS) {
    const prev = rt[prevKey] as PatchState | undefined;
    if (prev?.__sidebarlyInertSentinel && Array.isArray(prev.handlers)) {
      if (!sentinels.has(prevKey)) {
        const id = prev.nextId++;
        prev.handlers.push({ id, fn: INERT_CHAT_SEARCH_HANDLER });
        sentinels.set(prevKey, { sentinel: prev, id });
      }
      continue;
    }
    if (prev && Array.isArray(prev.handlers)) {
      prev.active = false;
      prev.handlers = [];
    }
    // Occupy the legacy v2 slot with an inert sentinel so older hosts connecting AFTER v3
    // append into this unused list instead of stacking a duplicate jsx-runtime wrapper,
    // and never empty the list (calling clearChatSearch) when disconnecting while v3 is active.
    const sentinel: PatchState = {
      active: false,
      nextId: 2,
      handlers: [{ id: 1, fn: INERT_CHAT_SEARCH_HANDLER }],
      __sidebarlyInertSentinel: true,
    };
    rt[prevKey] = sentinel;
    sentinels.set(prevKey, { sentinel, id: 1 });
  }
}

function releaseLegacyChatSearchPatches(
  rt: MutableJsxRuntime,
  sentinels: Map<symbol, { sentinel: PatchState; id: number }>,
): void {
  for (const [prevKey, entry] of sentinels) {
    entry.sentinel.handlers = entry.sentinel.handlers.filter((h) => h.id !== entry.id);
    if (entry.sentinel.handlers.length === 0 && rt[prevKey] === entry.sentinel) {
      delete rt[prevKey];
    }
  }
  sentinels.clear();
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
  const removeWebEdgeFadePatch = installWebTopEdgeFadePatch();

  const rt = resolveMutableJsxRuntime();
  if (!rt) {
    return () => {
      removeWebEdgeFadePatch();
      clearChatSearch();
    };
  }
  const handler: PatchHandler = (orig, origJsx, type, props, key) => {
    // Remove Paseo's top EdgeFade blackout gradient below floating mobile headers & sidebar top scrim.
    if (typeof type !== "string" && isTopEdgeFadeProps(props)) {
      return null;
    }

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

    // Native (iOS / Android) word highlighting (1-hook passthrough when search is closed;
    // wrapping unconditionally ensures memoized plugin cards highlight immediately on open chats).
    if (
      Platform.OS !== "web" &&
      type === Text &&
      !("__sidebarlyHl" in props) &&
      !(typeof props.testID === "string" && props.testID.startsWith("sidebarly-chat-search-")) &&
      (typeof props.children === "string" || Array.isArray(props.children))
    ) {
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

    // Native (iOS / Android) EnrichedMarkdown highlighting via built-in MD4C `==...==` highlight spans.
    if (
      Platform.OS !== "web" &&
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
    if (!existing.legacySentinels) {
      existing.legacySentinels = new Map();
    }
    claimLegacyChatSearchPatches(rt, existing.legacySentinels);
    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      removeWebEdgeFadePatch();
      existing.handlers = existing.handlers.filter((h) => h.id !== id);
      existing.active = existing.handlers.length > 0;
      if (!existing.active) {
        if (existing.legacySentinels) {
          releaseLegacyChatSearchPatches(rt, existing.legacySentinels);
        }
        clearChatSearch();
      }
    };
  }

  const state: PatchState = {
    active: true,
    nextId: 2,
    handlers: [{ id: 1, fn: handler }],
    legacySentinels: new Map(),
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
    claimLegacyChatSearchPatches(rt, state.legacySentinels!);
  } catch {
    // Non-writable jsx-runtime fallback.
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    removeWebEdgeFadePatch();
    state.handlers = state.handlers.filter((h) => h.id !== 1);
    state.active = state.handlers.length > 0;
    if (!state.active) {
      if (state.legacySentinels) {
        releaseLegacyChatSearchPatches(rt, state.legacySentinels);
      }
      clearChatSearch();
    }
  };
}
