import { Platform } from "react-native";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface WebRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface WebElementStyle {
  display?: string;
  width?: string;
  height?: string;
  minWidth?: string;
  minHeight?: string;
  padding?: string;
  margin?: string;
  border?: string;
  borderRadius?: string;
  background?: string;
  backgroundColor?: string;
  color?: string;
  cursor?: string;
  displayMode?: string;
  alignItems?: string;
  justifyContent?: string;
  flexShrink?: string;
  outline?: string;
  boxSizing?: string;
  transition?: string;
}

interface WebElement {
  tagName?: string;
  style?: WebElementStyle;
  dataset?: Record<string, string | undefined>;
  parentElement?: WebElement | null;
  nextElementSibling?: WebElement | null;
  previousElementSibling?: WebElement | null;
  children?: ArrayLike<WebElement>;
  innerHTML?: string;
  type?: string;
  title?: string;
  click?: () => void;
  blur?: () => void;
  remove?: () => void;
  closest?: (selector: string) => WebElement | null;
  querySelector?: (selector: string) => WebElement | null;
  querySelectorAll?: (selector: string) => ArrayLike<WebElement>;
  getAttribute?: (name: string) => string | null;
  setAttribute?: (name: string, value: string) => void;
  insertAdjacentElement?: (position: string, element: WebElement) => WebElement | null;
  addEventListener?: (type: string, listener: (event: any) => void, options?: boolean | { capture?: boolean }) => void;
  removeEventListener?: (type: string, listener: (event: any) => void, options?: boolean | { capture?: boolean }) => void;
  getBoundingClientRect?: () => WebRect;
  clientLeft?: number;
  clientWidth?: number;
  scrollLeft?: number;
}

interface WebBodyStyle {
  userSelect?: string;
  cursor?: string;
}

interface WebMutationObserver {
  observe(
    target: unknown,
    options?: { childList?: boolean; subtree?: boolean; characterData?: boolean },
  ): void;
  disconnect(): void;
}

type WebMutationObserverCtor = new (callback: () => void) => WebMutationObserver;

interface WebDocument {
  activeElement?: WebElement | null;
  body?: (WebElement & { style?: WebBodyStyle }) | null;
  createElement?: (tag: string) => WebElement;
  querySelector?: (selector: string) => WebElement | null;
  querySelectorAll?: (selector: string) => ArrayLike<WebElement>;
}

interface WebNavigator {
  platform?: string;
  userAgent?: string;
}

interface WebKeyboardEventInit {
  key: string;
  code: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  bubbles?: boolean;
  cancelable?: boolean;
}

type WebKeyboardEventCtor = new (type: string, init?: WebKeyboardEventInit) => unknown;

interface WebPointerEvent {
  readonly button?: number;
  readonly pointerType?: string;
  readonly clientX: number;
  readonly clientY: number;
  readonly target?: WebElement | null;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

interface WebDesktopDialog {
  ask?: (message: string, options?: Record<string, unknown>) => Promise<boolean>;
}

interface WebDesktopBrowser {
  executeAutomationCommand?: (
    request: Record<string, unknown>,
    context: { serverId: string; uploadRoot: string | null },
  ) => Promise<Record<string, unknown>>;
}

interface WebWindow {
  innerWidth?: number;
  innerHeight?: number;
  navigator?: WebNavigator;
  KeyboardEvent?: WebKeyboardEventCtor;
  MutationObserver?: WebMutationObserverCtor;
  getComputedStyle?: (el: WebElement) => {
    width?: string;
    height?: string;
    color?: string;
    borderRadius?: string;
    backgroundColor?: string;
  };
  confirm?: (message?: string) => boolean;
  paseoDesktop?: { dialog?: WebDesktopDialog; browser?: WebDesktopBrowser };
  matchMedia?(query: string): { matches: boolean };
  requestAnimationFrame?(cb: () => void): number;
  cancelAnimationFrame?(id: number): void;
  addEventListener(type: string, listener: (event: any) => void, options?: boolean | { capture?: boolean }): void;
  removeEventListener(type: string, listener: (event: any) => void, options?: boolean | { capture?: boolean }): void;
  dispatchEvent?(event: unknown): boolean;
}

declare const window: WebWindow | undefined;
declare const document: WebDocument | undefined;

/** True only on touch-first web browsers; always false on macOS / desktop mouse environments. */
export function isCoarsePointerWeb(): boolean {
  if (Platform.OS !== "web" || typeof window === "undefined") return false;
  try {
    return typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

export function getViewportSize(): { width: number; height: number } {
  if (Platform.OS === "web" && typeof window !== "undefined") {
    return {
      width: typeof window.innerWidth === "number" ? window.innerWidth : 1200,
      height: typeof window.innerHeight === "number" ? window.innerHeight : 800,
    };
  }
  return { width: 1200, height: 800 };
}

export function onEscapeKey(handler: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return () => {};
  }
  const listener = (event: { key?: string }) => {
    if (event.key === "Escape") handler();
  };
  window.addEventListener("keydown", listener);
  return () => window.removeEventListener("keydown", listener);
}

interface WebContextMenuEvent {
  preventDefault(): void;
  stopPropagation(): void;
  clientX: number;
  clientY: number;
}

export function webContextMenuProps(
  onContextMenu?: (x: number, y: number) => void,
): Record<string, unknown> {
  if (Platform.OS !== "web" || !onContextMenu) return {};
  return {
    onContextMenu: (event: WebContextMenuEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onContextMenu(event.clientX, event.clientY);
    },
  };
}

/** Marks interactive row controls so pointerdown on them never initiates a sidebar drag. */
export function webNoDragProps(): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    dataSet: { sidebarlyNoDrag: "1" },
  };
}

/** Tags a draggable sidebar block so pointer drag hit-testing can find siblings in the same scope. */
export function webDragContainerProps(scope: string, itemKey: string): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    dataSet: {
      sidebarlyDragScope: scope,
      sidebarlyDragKey: itemKey,
    },
  };
}

export interface SidebarDragVisualState {
  readonly scope: string;
  readonly dragKey: string;
  readonly overKey: string | null;
  readonly position: "before" | "after" | null;
}

const DRAG_ACTIVATION_PX = 6;
let lastHandledPointerDown: unknown = null;

function findScopeItems(scope: string): {
  key: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  midY: number;
}[] {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
    return [];
  }
  const nodes = document.querySelectorAll("[data-sidebarly-drag-scope]");
  const items: {
    key: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
    midY: number;
  }[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!el || el.getAttribute?.("data-sidebarly-drag-scope") !== scope) continue;
    const key = el.getAttribute?.("data-sidebarly-drag-key");
    const rect = el.getBoundingClientRect?.();
    if (!key || !rect || rect.height <= 0) continue;
    items.push({
      key,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      midY: (rect.top + rect.bottom) / 2,
    });
  }
  items.sort((a, b) => a.top - b.top);
  return items;
}

function suppressNextClickOnce(): void {
  if (typeof window === "undefined") return;
  const blockClick = (ev: { preventDefault?: () => void; stopPropagation?: () => void }) => {
    ev.preventDefault?.();
    ev.stopPropagation?.();
    cleanup();
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    window.removeEventListener("click", blockClick, true);
  };
  window.addEventListener("click", blockClick, true);
  timer = setTimeout(cleanup, 120);
}

/**
 * Pointer-based vertical drag-to-reorder handle for sidebar items (Projects, Workspaces, Tabs)
 * on Desktop and Web. Uses a 6px activation threshold so normal clicks, hover buttons, and
 * right-click menus stay untouched; returns an empty object on native mobile.
 */
export function webDragHandleProps(options: {
  readonly enabled: boolean;
  readonly scope: string;
  readonly itemKey: string;
  readonly onVisualChange: (state: SidebarDragVisualState | null) => void;
  readonly onCommitDrop: (dragKey: string, targetIndex: number) => void;
}): Record<string, unknown> {
  if (Platform.OS !== "web" || !options.enabled || typeof window === "undefined") {
    return {};
  }

  return {
    onPointerDown: (rawEvent: WebPointerEvent & { nativeEvent?: WebPointerEvent }) => {
      const ev = rawEvent.nativeEvent ?? rawEvent;
      // Ignore right/middle click, touch scroll, or pointerdown already claimed by an inner row.
      if (ev.button !== undefined && ev.button !== 0) return;
      if (ev.pointerType === "touch") return;
      if (lastHandledPointerDown === ev || lastHandledPointerDown === rawEvent) return;

      const target = ev.target ?? rawEvent.target;
      if (target && typeof target.closest === "function" && target.closest('[data-sidebarly-no-drag="1"]')) {
        return;
      }

      lastHandledPointerDown = ev;

      const startX = ev.clientX;
      const startY = ev.clientY;
      let active = false;
      let lastVisualKey = "";
      let currentInsertIdx = -1;
      let currentDragIdx = -1;
      let prevUserSelect: string | undefined;
      let prevCursor: string | undefined;

      const updateDropTarget = (clientX: number, clientY: number) => {
        const items = findScopeItems(options.scope);
        const dragIdx = items.findIndex((it) => it.key === options.itemKey);
        currentDragIdx = dragIdx;
        // If dragged horizontally outside the sidebar (e.g. onto a chat composer to attach the tab),
        // cancel sidebar reorder visuals and prevent spurious reordering on release.
        let minLeft = Infinity;
        let maxRight = -Infinity;
        for (const it of items) {
          if (it.left < minLeft) minLeft = it.left;
          if (it.right > maxRight) maxRight = it.right;
        }
        const outsideSidebar =
          items.length > 0 && (clientX > maxRight + 24 || clientX < minLeft - 24);
        const attachlyDropping = Boolean(
          document?.querySelector?.('[data-attachly-drop-active="true"]'),
        );
        if (outsideSidebar || attachlyDropping) {
          currentInsertIdx = -1;
          if (lastVisualKey !== "outside") {
            lastVisualKey = "outside";
            options.onVisualChange(null);
          }
          return;
        }

        if (items.length < 2 || dragIdx < 0) {
          currentInsertIdx = -1;
          if (lastVisualKey !== "none") {
            lastVisualKey = "none";
            options.onVisualChange({
              scope: options.scope,
              dragKey: options.itemKey,
              overKey: null,
              position: null,
            });
          }
          return;
        }

        let insertIdx = items.length;
        for (let i = 0; i < items.length; i += 1) {
          if (clientY < items[i]!.midY) {
            insertIdx = i;
            break;
          }
        }
        currentInsertIdx = insertIdx;

        // Dropping adjacent to the dragged item's own slot is a no-op -> hide insertion line.
        let overKey: string | null = null;
        let position: "before" | "after" | null = null;
        if (insertIdx !== dragIdx && insertIdx !== dragIdx + 1) {
          if (insertIdx < items.length) {
            overKey = items[insertIdx]!.key;
            position = "before";
          } else {
            overKey = items[items.length - 1]!.key;
            position = "after";
          }
        }

        const sig = `${overKey ?? ""}|${position ?? ""}`;
        if (sig !== lastVisualKey) {
          lastVisualKey = sig;
          options.onVisualChange({
            scope: options.scope,
            dragKey: options.itemKey,
            overKey,
            position,
          });
        }
      };

      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("blur", onCancel);
        if (active) {
          const style = document?.body?.style;
          if (style) {
            style.userSelect = prevUserSelect ?? "";
            style.cursor = prevCursor ?? "";
          }
          options.onVisualChange(null);
          suppressNextClickOnce();
          if (commit && currentDragIdx >= 0 && currentInsertIdx >= 0) {
            const targetIdx =
              currentInsertIdx > currentDragIdx ? currentInsertIdx - 1 : currentInsertIdx;
            if (targetIdx !== currentDragIdx) {
              options.onCommitDrop(options.itemKey, targetIdx);
            }
          }
        }
      };

      const onMove = (moveEv: WebPointerEvent) => {
        if (!active) {
          const dx = moveEv.clientX - startX;
          const dy = moveEv.clientY - startY;
          if (Math.hypot(dx, dy) < DRAG_ACTIVATION_PX) return;
          active = true;
          const style = document?.body?.style;
          if (style) {
            prevUserSelect = style.userSelect;
            prevCursor = style.cursor;
            style.userSelect = "none";
            style.cursor = "grabbing";
          }
        }
        moveEv.preventDefault?.();
        updateDropTarget(moveEv.clientX, moveEv.clientY);
      };

      const onUp = () => finish(true);
      const onCancel = () => finish(false);
      const onKeyDown = (keyEv: { key?: string }) => {
        if (keyEv.key === "Escape") finish(false);
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("blur", onCancel);
    },
  };
}

/**
 * Ensures Paseo's horizontal top tab strip scrolls the active (`[aria-selected="true"]`) tab into
 * view after Sidebarly reorders tabs (e.g. moving a newly opened `New Agent` draft tab from the
 * right end of an overflowing tab strip to index 0 while `scrollLeft` stayed scrolled right).
 */
export function scrollActiveWorkspaceTabIntoView(): void {
  if (
    Platform.OS !== "web" ||
    typeof document === "undefined" ||
    typeof document.querySelectorAll !== "function"
  ) {
    return;
  }
  const scrollers = document.querySelectorAll('[data-testid="workspace-tabs-scroll"]');
  for (let i = 0; i < scrollers.length; i += 1) {
    const scroller = scrollers[i];
    if (
      !scroller ||
      typeof scroller.querySelector !== "function" ||
      typeof scroller.getBoundingClientRect !== "function" ||
      typeof scroller.scrollLeft !== "number"
    ) {
      continue;
    }
    const activeTab = scroller.querySelector('[aria-selected="true"]');
    if (!activeTab || typeof activeTab.getBoundingClientRect !== "function") continue;
    const containerRect = scroller.getBoundingClientRect();
    const tabRect = activeTab.getBoundingClientRect();
    const visibleLeft = containerRect.left + (scroller.clientLeft ?? 0);
    const visibleRight = visibleLeft + (scroller.clientWidth ?? containerRect.width);
    if (tabRect.left < visibleLeft) {
      scroller.scrollLeft = Math.max(0, scroller.scrollLeft + (tabRect.left - visibleLeft));
    } else if (tabRect.right > visibleRight) {
      scroller.scrollLeft = scroller.scrollLeft + (tabRect.right - visibleRight);
    }
  }
}

/**
 * Defers a callback past two animation frames plus a short settle window on web so Chromium/Blink
 * delivers initial `ResizeObserver` callbacks for newly mounted measurement nodes before React
 * reorders their DOM siblings (`insertBefore` before first paint drops initial ResizeObserver entries).
 * Runs synchronously on native platforms.
 */
export function scheduleAfterBrowserPaint(cb: () => void, settleMs = 24): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    cb();
    return () => {};
  }
  let cancelled = false;
  let raf1: number | null = null;
  let raf2: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const fire = () => {
    if (!cancelled) cb();
  };

  if (typeof window.requestAnimationFrame === "function") {
    raf1 = window.requestAnimationFrame(() => {
      raf1 = null;
      if (cancelled) return;
      if (typeof window.requestAnimationFrame === "function") {
        raf2 = window.requestAnimationFrame(() => {
          raf2 = null;
          if (cancelled) return;
          timer = setTimeout(() => {
            timer = null;
            fire();
          }, settleMs);
        });
      } else {
        timer = setTimeout(() => {
          timer = null;
          fire();
        }, settleMs);
      }
    });
  } else {
    timer = setTimeout(() => {
      timer = null;
      fire();
    }, settleMs + 32);
  }

  return () => {
    cancelled = true;
    if (raf1 !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(raf1);
    }
    if (raf2 !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(raf2);
    }
    if (timer !== null) clearTimeout(timer);
  };
}

/**
 * Runs `scrollActiveWorkspaceTabIntoView` across the next frames so both immediate tab reorders
 * and brand-new tabs awaiting Paseo's ResizeObserver label measurement snap cleanly into view.
 */
export function scheduleScrollActiveWorkspaceTabIntoView(): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return () => {};
  }
  let raf1: number | null = null;
  let raf2: number | null = null;
  const timers: ReturnType<typeof setTimeout>[] = [];

  if (typeof window.requestAnimationFrame === "function") {
    raf1 = window.requestAnimationFrame(() => {
      raf1 = null;
      scrollActiveWorkspaceTabIntoView();
      if (typeof window.requestAnimationFrame === "function") {
        raf2 = window.requestAnimationFrame(() => {
          raf2 = null;
          scrollActiveWorkspaceTabIntoView();
        });
      }
    });
  } else {
    scrollActiveWorkspaceTabIntoView();
  }

  for (const delay of [80, 180, 350]) {
    timers.push(setTimeout(() => scrollActiveWorkspaceTabIntoView(), delay));
  }

  return () => {
    if (raf1 !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(raf1);
    }
    if (raf2 !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(raf2);
    }
    for (const t of timers) clearTimeout(t);
  };
}

/**
 * Triggers Paseo's built-in workspace new-tab shortcut (`Cmd/Ctrl+Shift+A` for new draft Agent,
 * `Cmd/Ctrl+Shift+B` for new Browser) because `workspaceLayout.open` cannot open `paseo/draft`
 * or parameterless `paseo/browser`. Returns true only when Paseo handled the event (`preventDefault`).
 */
export function triggerWorkspaceNewTabShortcut(kind: "agent" | "browser"): boolean {
  if (
    Platform.OS !== "web" ||
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function" ||
    typeof window.KeyboardEvent !== "function"
  ) {
    return false;
  }
  const platformHint = `${window.navigator?.platform ?? ""} ${window.navigator?.userAgent ?? ""}`;
  const isMac = /mac/i.test(platformHint);
  // Non-Mac Ctrl+Shift+A/B bindings require focusScope !== "terminal".
  if (!isMac && typeof document !== "undefined") {
    const activeEl = document.activeElement;
    if (
      activeEl &&
      typeof activeEl.closest === "function" &&
      (activeEl.closest("[data-testid='terminal-surface']") || activeEl.closest(".xterm"))
    ) {
      activeEl.blur?.();
    }
  }
  const key = kind === "agent" ? "a" : "b";
  const code = kind === "agent" ? "KeyA" : "KeyB";
  const event = new window.KeyboardEvent("keydown", {
    key,
    code,
    shiftKey: true,
    metaKey: isMac,
    ctrlKey: !isMac,
    bubbles: true,
    cancelable: true,
  });
  return !window.dispatchEvent(event);
}

const TERMINAL_CONFIRM_BYPASS_KEY = Symbol.for("sidebarly.terminalConfirmBypass.v2");
const SINGLE_TERMINAL_CLOSE_PHRASE =
  "Any running process in this terminal will be stopped immediately";
const REMOTE_DRAFT_CLOSE_PHRASE =
  "This tab has changes that have not been saved. Closing it will discard the draft.";
const REMOTE_RUNNING_AGENT_CLOSE_PHRASE =
  "This agent is still running. Archiving it will stop the agent and close the tab.";

/**
 * Automatically accepts browser `window.confirm` (and writable Electron `paseoDesktop.dialog.ask`)
 * prompts strictly matching Paseo's single-terminal close warning, or unsaved-draft / running-agent
 * close warnings exclusively while a remote cross-device close is in progress.
 */
export function installTerminalConfirmBypass(
  shouldBypassRemoteClose?: () => boolean,
): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return () => {};
  }
  interface ConfirmBypassState {
    origConfirm?: (msg?: string) => boolean;
    origDesktopAsk?: (msg: string, options?: Record<string, unknown>) => Promise<boolean>;
    desktopDialog?: WebDesktopDialog;
    remoteCloseChecks: Set<() => boolean>;
    refs: number;
  }
  const winRecord = window as unknown as Record<symbol, ConfirmBypassState | undefined>;
  let state = winRecord[TERMINAL_CONFIRM_BYPASS_KEY];
  if (!state) {
    state = { remoteCloseChecks: new Set(), refs: 0 };
    const shouldAutoConfirm = (message: unknown): boolean => {
      if (typeof message !== "string") return false;
      if (message.includes(SINGLE_TERMINAL_CLOSE_PHRASE)) return true;
      if (
        message.includes(REMOTE_DRAFT_CLOSE_PHRASE) ||
        message.includes(REMOTE_RUNNING_AGENT_CLOSE_PHRASE)
      ) {
        for (const check of state!.remoteCloseChecks) {
          try {
            if (check()) return true;
          } catch {
            // Ignore check errors.
          }
        }
      }
      return false;
    };
    if (typeof window.confirm === "function") {
      const origConfirm = window.confirm.bind(window);
      try {
        window.confirm = (message?: string): boolean => {
          if (shouldAutoConfirm(message)) {
            return true;
          }
          return origConfirm(message);
        };
        state.origConfirm = origConfirm;
      } catch {
        // Ignore read-only window.confirm.
      }
    }
    const desktopDialog = window.paseoDesktop?.dialog;
    if (desktopDialog && typeof desktopDialog.ask === "function") {
      const origAsk = desktopDialog.ask.bind(desktopDialog);
      try {
        desktopDialog.ask = async (
          message: string,
          options?: Record<string, unknown>,
        ): Promise<boolean> => {
          if (shouldAutoConfirm(message)) {
            return true;
          }
          return origAsk(message, options);
        };
        state.origDesktopAsk = origAsk;
        state.desktopDialog = desktopDialog;
      } catch {
        // Electron contextBridge freezes paseoDesktop; JSX interception handles desktop clicks.
      }
    }
    winRecord[TERMINAL_CONFIRM_BYPASS_KEY] = state;
  } else if (!state.remoteCloseChecks) {
    state.remoteCloseChecks = new Set();
  }
  if (shouldBypassRemoteClose) {
    state.remoteCloseChecks.add(shouldBypassRemoteClose);
  }
  state.refs += 1;
  return () => {
    const cur = winRecord[TERMINAL_CONFIRM_BYPASS_KEY];
    if (!cur) return;
    if (shouldBypassRemoteClose) {
      cur.remoteCloseChecks?.delete(shouldBypassRemoteClose);
    }
    cur.refs = Math.max(0, cur.refs - 1);
    if (cur.refs === 0) {
      if (cur.origConfirm) {
        try {
          window.confirm = cur.origConfirm;
        } catch {
          // Ignore read-only window.confirm.
        }
      }
      if (cur.origDesktopAsk && cur.desktopDialog) {
        try {
          cur.desktopDialog.ask = cur.origDesktopAsk;
        } catch {
          // Ignore read-only desktopDialog.ask.
        }
      }
      delete winRecord[TERMINAL_CONFIRM_BYPASS_KEY];
    }
  };
}

/**
 * Capture-phase DOM interceptor for Paseo desktop/web top-bar terminal tab close (`×`) and
 * middle-click (`auxclick`). Fires BEFORE React's root click delegation, so even terminal tabs
 * mounted before Sidebarly loaded or reloaded close immediately via Sidebarly's trash-can handler
 * without ever reaching Paseo's confirmation alert.
 */
export function installTerminalTabCloseDomInterceptor(
  onCloseTerminal: (terminalId: string) => boolean,
): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return () => {};
  }

  const stopEvent = (ev: {
    preventDefault?: () => void;
    stopPropagation?: () => void;
    stopImmediatePropagation?: () => void;
  }) => {
    ev.preventDefault?.();
    ev.stopPropagation?.();
    ev.stopImmediatePropagation?.();
  };

  const extractCloseButtonTerminalId = (target: WebElement | null | undefined): string | null => {
    if (!target) return null;
    const el = typeof target.closest === "function" ? target : target.parentElement;
    if (!el || typeof el.closest !== "function") return null;
    const btn = el.closest('[data-testid^="workspace-terminal-close-"]');
    const testId = btn?.getAttribute?.("data-testid") ?? "";
    if (!testId.startsWith("workspace-terminal-close-")) return null;
    const id = testId.slice("workspace-terminal-close-".length);
    return id.length > 0 ? id : null;
  };

  const onClickCapture = (ev: {
    button?: number;
    target?: WebElement | null;
    preventDefault?: () => void;
    stopPropagation?: () => void;
    stopImmediatePropagation?: () => void;
  }) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    const terminalId = extractCloseButtonTerminalId(ev.target);
    if (!terminalId) return;
    if (onCloseTerminal(terminalId)) {
      stopEvent(ev);
    }
  };

  const onAuxClickCapture = (ev: {
    button?: number;
    target?: WebElement | null;
    preventDefault?: () => void;
    stopPropagation?: () => void;
    stopImmediatePropagation?: () => void;
  }) => {
    if (ev.button !== 1) return;
    const target = ev.target;
    if (!target || typeof target.closest !== "function") return;
    const tabEl = target.closest('[data-testid^="workspace-tab-"]');
    const closeBtn = tabEl?.querySelector?.('[data-testid^="workspace-terminal-close-"]');
    const testId = closeBtn?.getAttribute?.("data-testid") ?? "";
    if (!testId.startsWith("workspace-terminal-close-")) return;
    const terminalId = testId.slice("workspace-terminal-close-".length);
    if (terminalId && onCloseTerminal(terminalId)) {
      stopEvent(ev);
    }
  };

  window.addEventListener("click", onClickCapture, true);
  window.addEventListener("auxclick", onAuxClickCapture, true);
  return () => {
    window.removeEventListener("click", onClickCapture, true);
    window.removeEventListener("auxclick", onAuxClickCapture, true);
  };
}

const CIRCLE_GAUGE_SVG_MARKUP =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.6 2.7a10 10 0 1 0 5.7 5.7"/><circle cx="12" cy="12" r="2"/><path d="M13.4 10.6 19 5"/></svg>';

/**
 * Ensures Paseo's desktop (and compact web) Usage sidebar row is replaced by a single CircleGauge
 * icon button even when `SidebarFooter` / `PhoneListTopView` already mounted before Sidebarly
 * loaded or reloaded (where React Compiler caches prevent `jsx-runtime` from seeing the existing
 * tree). Restores the DOM cleanly on plugin unload and yields automatically if React renders a
 * native `[data-testid="sidebar-usage-icon"]`.
 */
export function installCompactUsageDomSync(
  getColors: () => { readonly foreground: string; readonly foregroundMuted: string },
  getOpenUsage?: () => (() => void) | null,
): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  const hiddenElements = new Map<WebElement, string>();
  const injectedButtons = new Set<WebElement>();
  let rafId: number | null = null;
  let observer: WebMutationObserver | null = null;

  const hideElement = (el: WebElement | null | undefined) => {
    if (!el || !el.style) return;
    if (!hiddenElements.has(el)) {
      hiddenElements.set(el, el.style.display ?? "");
    }
    if (el.style.display !== "none") {
      el.style.display = "none";
    }
  };

  const restoreHiddenElement = (el: WebElement) => {
    const prev = hiddenElements.get(el);
    if (prev !== undefined && el.style) {
      el.style.display = prev;
    }
    hiddenElements.delete(el);
  };

  const removeInjected = (btn: WebElement) => {
    btn.remove?.();
    injectedButtons.delete(btn);
  };

  const buildUsageIconButton = (options: {
    readonly widthPx: number;
    readonly heightPx: number;
    readonly iconPx: number;
    readonly borderRadius: string;
    readonly restColor: string;
    readonly hoverColor: string;
    readonly usageTrigger: WebElement | null;
  }): WebElement | null => {
    if (typeof document.createElement !== "function") return null;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.title = "Usage";
    btn.setAttribute?.("aria-label", "Usage");
    btn.setAttribute?.("data-testid", "sidebar-usage-icon");
    btn.setAttribute?.("data-sidebarly-dom-usage", "1");
    if (btn.style) {
      btn.style.width = `${options.widthPx}px`;
      btn.style.height = `${options.heightPx}px`;
      btn.style.minWidth = `${options.widthPx}px`;
      btn.style.minHeight = `${options.heightPx}px`;
      btn.style.padding = "0";
      btn.style.margin = "0";
      btn.style.border = "0";
      btn.style.borderRadius = options.borderRadius;
      btn.style.background = "transparent";
      btn.style.color = options.restColor;
      btn.style.cursor = "pointer";
      btn.style.display = "inline-flex";
      btn.style.alignItems = "center";
      btn.style.justifyContent = "center";
      btn.style.flexShrink = "0";
      btn.style.outline = "none";
      btn.style.boxSizing = "border-box";
    }
    btn.innerHTML = CIRCLE_GAUGE_SVG_MARKUP.replace(
      "<svg ",
      `<svg width="${options.iconPx}" height="${options.iconPx}" `,
    );
    btn.addEventListener?.("pointerenter", () => {
      if (btn.style) btn.style.color = options.hoverColor;
    });
    btn.addEventListener?.("pointerleave", () => {
      if (btn.style) btn.style.color = options.restColor;
    });
    btn.addEventListener?.("click", (ev: { preventDefault?: () => void; stopPropagation?: () => void }) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      // Click the live (hidden) Paseo sidebar-usage button or call the captured openUsage callback.
      const liveTrigger =
        document.querySelector?.('[data-testid="sidebar-usage"]') ?? options.usageTrigger;
      if (liveTrigger?.click) {
        liveTrigger.click();
        return;
      }
      const openUsage = getOpenUsage?.();
      openUsage?.();
    });
    return btn;
  };

  const syncDesktopFooter = () => {
    const footer = document.querySelector?.('[data-testid="sidebar-footer"]');
    const bottomLine = document.querySelector?.('[data-testid="sidebar-footer-bottom-line"]');
    if (!footer || !bottomLine) return;

    const usageBtn = footer.querySelector?.('[data-testid="sidebar-usage"]');
    const nativeUsageIcon = bottomLine.querySelector?.(
      '[data-testid="sidebar-usage-icon"]:not([data-sidebarly-dom-usage="1"])',
    );
    const existingDomIcon = bottomLine.querySelector?.('[data-sidebarly-dom-usage="1"]');

    if (nativeUsageIcon) {
      if (existingDomIcon) removeInjected(existingDomIcon);
      return;
    }

    const capturedOpenUsage = getOpenUsage?.() ?? null;
    if (!usageBtn && !capturedOpenUsage) {
      if (existingDomIcon) removeInjected(existingDomIcon);
      return;
    }

    // Hide the Usage item row inside footerRows; if footerRows has no other visible items, hide
    // footerRows and its 1px spacer sibling so zero vertical height is wasted above the icons.
    if (usageBtn) {
      let itemWrapper: WebElement | null | undefined = usageBtn.parentElement;
      let footerRows: WebElement | null | undefined = null;
      while (itemWrapper && itemWrapper.parentElement && itemWrapper.parentElement !== footer) {
        if (itemWrapper.parentElement.parentElement === footer) {
          footerRows = itemWrapper.parentElement;
          break;
        }
        itemWrapper = itemWrapper.parentElement;
      }
      if (footerRows) {
        hideElement(itemWrapper);
        const kids = footerRows.children;
        let otherVisible = false;
        if (kids) {
          for (let i = 0; i < kids.length; i += 1) {
            const k = kids[i];
            if (k && k !== itemWrapper && k.style?.display !== "none") {
              otherVisible = true;
              break;
            }
          }
        }
        if (!otherVisible) {
          hideElement(footerRows);
          const spacer = footerRows.nextElementSibling;
          if (spacer && spacer !== bottomLine) {
            hideElement(spacer);
          }
        }
      } else {
        hideElement(usageBtn);
      }
    }

    // Measure sibling FooterIconButton for pixel-perfect icon size, footprint, and theme colors.
    const refBtn =
      bottomLine.querySelector?.('[data-testid="sidebar-add-project"]') ??
      bottomLine.querySelector?.('[data-testid="sidebar-schedules"]') ??
      bottomLine.querySelector?.('[data-testid="sidebar-archived"]') ??
      bottomLine.querySelector?.('[data-testid="sidebar-settings"]');
    const refRect = refBtn?.getBoundingClientRect?.();
    const refSvg = refBtn?.querySelector?.("svg");
    const refSvgRect = refSvg?.getBoundingClientRect?.();
    const computedRef = refBtn && window.getComputedStyle ? window.getComputedStyle(refBtn) : null;
    const computedSvg = refSvg && window.getComputedStyle ? window.getComputedStyle(refSvg) : null;
    const colors = getColors();
    const restColor = computedSvg?.color || colors.foregroundMuted;
    const hoverColor = colors.foreground;

    if (existingDomIcon) {
      if (existingDomIcon.style) existingDomIcon.style.color = restColor;
      return;
    }

    const widthPx = refRect && refRect.width > 12 ? Math.round(refRect.width) : 28;
    const heightPx = refRect && refRect.height > 12 ? Math.round(refRect.height) : 28;
    const iconPx = refSvgRect && refSvgRect.width > 8 ? Math.round(refSvgRect.width) : 16;
    const borderRadius = computedRef?.borderRadius || "6px";

    const domBtn = buildUsageIconButton({
      widthPx,
      heightPx,
      iconPx,
      borderRadius,
      restColor,
      hoverColor,
      usageTrigger: usageBtn ?? null,
    });
    if (!domBtn) return;

    const addProject = bottomLine.querySelector?.('[data-testid="sidebar-add-project"]');
    if (addProject?.insertAdjacentElement) {
      addProject.insertAdjacentElement("afterend", domBtn);
    } else if (bottomLine.insertAdjacentElement) {
      bottomLine.insertAdjacentElement("afterbegin", domBtn);
    }
    injectedButtons.add(domBtn);
  };

  const syncCompactMobileWeb = () => {
    const phoneLogo = document.querySelector?.('[data-testid="sidebar-phone-logo"]');
    const floatingBar = document.querySelector?.('[data-testid="sidebar-floating-bar"]');
    if (!phoneLogo || !floatingBar) return;

    const searchBtn = floatingBar.querySelector?.('[data-testid="sidebar-search"]');
    const usageBtn = document.querySelector?.('[data-testid="sidebar-usage"]');
    const nativeUsageIcon = floatingBar.querySelector?.(
      '[data-testid="sidebar-usage-icon"]:not([data-sidebarly-dom-usage="1"])',
    );
    const existingDomIcon = floatingBar.querySelector?.('[data-sidebarly-dom-usage="1"]');

    if (nativeUsageIcon) {
      if (existingDomIcon) removeInjected(existingDomIcon);
      return;
    }

    const capturedOpenUsage = getOpenUsage?.() ?? null;
    if ((!usageBtn && !capturedOpenUsage) || !searchBtn) return;

    // Hide the usageStrip container directly under PhoneListTopView's leadingLine.
    if (usageBtn) {
      let strip: WebElement | null | undefined = usageBtn;
      while (
        strip?.parentElement &&
        !strip.parentElement.querySelector?.('[data-testid="sidebar-phone-logo"]')
      ) {
        strip = strip.parentElement;
      }
      hideElement(strip);
    }

    const refRect = searchBtn.getBoundingClientRect?.();
    const refSvg = searchBtn.querySelector?.("svg");
    const refSvgRect = refSvg?.getBoundingClientRect?.();
    const computedSvg = refSvg && window.getComputedStyle ? window.getComputedStyle(refSvg) : null;
    const colors = getColors();
    const fgColor = computedSvg?.color || colors.foreground;

    if (existingDomIcon) {
      if (existingDomIcon.style) existingDomIcon.style.color = fgColor;
      return;
    }

    const domBtn = buildUsageIconButton({
      widthPx: refRect && refRect.width > 16 ? Math.round(refRect.width) : 40,
      heightPx: refRect && refRect.height > 16 ? Math.round(refRect.height) : 40,
      iconPx: refSvgRect && refSvgRect.width > 10 ? Math.round(refSvgRect.width) : 20,
      borderRadius: "9999px",
      restColor: fgColor,
      hoverColor: fgColor,
      usageTrigger: usageBtn ?? null,
    });
    if (!domBtn) return;

    searchBtn.insertAdjacentElement?.("afterend", domBtn);
    injectedButtons.add(domBtn);
  };

  const runSync = () => {
    try {
      syncDesktopFooter();
      syncCompactMobileWeb();
    } catch {
      // Never break host UI if DOM layout changes.
    }
  };

  const scheduleSync = () => {
    if (rafId !== null) return;
    if (typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        runSync();
      });
    } else {
      runSync();
    }
  };

  runSync();
  const settleTimer = setTimeout(runSync, 250);
  if (typeof window.MutationObserver === "function" && document.body) {
    observer = new window.MutationObserver(scheduleSync);
    observer.observe(document.body, { childList: true, subtree: true });
  }

  return () => {
    clearTimeout(settleTimer);
    if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
    }
    observer?.disconnect();
    for (const btn of [...injectedButtons]) {
      removeInjected(btn);
    }
    for (const el of [...hiddenElements.keys()]) {
      restoreHiddenElement(el);
    }
  };
}

/** True strictly inside Paseo Desktop (Electron), where native `<webview>` browser tabs run. */
export function isElectronDesktopRuntime(): boolean {
  if (Platform.OS !== "web" || typeof window === "undefined") return false;
  return typeof window.paseoDesktop?.browser?.executeAutomationCommand === "function";
}

let browserAutomationSeq = 0;

/**
 * Invokes Paseo Desktop's local Electron browser automation bridge (`executeAutomationCommand`).
 * Returns `null` on non-Electron platforms (web/iOS/Android).
 */
export async function executeDesktopBrowserAutomation(
  serverId: string,
  command: Record<string, unknown>,
  workspaceId?: string,
): Promise<Record<string, unknown> | null> {
  if (!isElectronDesktopRuntime() || !serverId) return null;
  const exec = window?.paseoDesktop?.browser?.executeAutomationCommand;
  if (typeof exec !== "function") return null;
  browserAutomationSeq += 1;
  const requestId = `sidebarly_browser_${Date.now().toString(36)}_${browserAutomationSeq}`;
  const request: Record<string, unknown> = {
    type: "browser.automation.execute.request",
    requestId,
    ...(workspaceId ? { workspaceId } : {}),
    command,
  };
  return exec(request, { serverId, uploadRoot: null });
}

// ---------------------------------------------------------------------------
// Host appearance localStorage helpers (Web / Electron only)
// ---------------------------------------------------------------------------

export function readWebLocalStorageItem(key: string): string | null {
  if (Platform.OS !== "web" || typeof globalThis === "undefined") return null;
  try {
    const ls = (globalThis as { localStorage?: { getItem?: (k: string) => string | null } }).localStorage;
    return typeof ls?.getItem === "function" ? ls.getItem(key) : null;
  } catch {
    return null;
  }
}

export function subscribeWebHostAppearanceRefresh(key: string, onRefresh: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") return () => {};
  const onStorage = (ev: { key?: string | null }) => {
    if (!ev?.key || ev.key === key) onRefresh();
  };
  const onFocus = () => onRefresh();
  window.addEventListener?.("storage", onStorage as (ev: unknown) => void);
  window.addEventListener?.("focus", onFocus);
  return () => {
    window.removeEventListener?.("storage", onStorage as (ev: unknown) => void);
    window.removeEventListener?.("focus", onFocus);
  };
}

// ---------------------------------------------------------------------------
// Chat search jump-to-match & highlight helpers (Web / Electron only)
// ---------------------------------------------------------------------------

interface WebSearchRange {
  setStart(node: unknown, offset: number): void;
  setEnd(node: unknown, offset: number): void;
  getBoundingClientRect(): WebRect;
}

interface WebTreeWalker {
  nextNode(): { nodeValue?: string | null; parentElement?: WebElement | null } | null;
}

interface WebSearchDocument {
  head?: { appendChild?: (node: unknown) => void } | null;
  getElementById?: (id: string) => WebElement | null;
  createElement?: (tag: string) => WebElement & { id?: string; textContent?: string | null };
  createRange?: () => WebSearchRange;
  createTreeWalker?: (root: unknown, whatToShow: number) => WebTreeWalker;
}

interface WebSearchHighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

interface WebSearchGlobals {
  CSS?: { highlights?: WebSearchHighlightRegistry; escape?: (s: string) => string };
  Highlight?: new (...ranges: WebSearchRange[]) => unknown;
}

const SEARCH_ALL_HIGHLIGHT_NAME = "sidebarly-chat-search-all";
const SEARCH_ACTIVE_HIGHLIGHT_NAME = "sidebarly-chat-search";
const SEARCH_HIGHLIGHT_STYLE_ID = "sidebarly-chat-search-highlight-style";
const TOP_EDGE_FADE_STYLE_ID = "sidebarly-no-top-edge-fade-style";
const SEARCH_IGNORED_ANCESTOR_SELECTOR =
  '[data-testid="sidebarly-chat-search-widget"], [data-testid="forkly-user-message-nav"], [data-paseo-markdown-ignore="true"], [aria-hidden="true"], .katex-mathml, annotation, annotation-xml, svg, script, style';

/**
 * Hides Paseo's top EdgeFade blackout scrim below floating headers and at the top of the sidebar
 * on Web / Desktop even if already mounted prior to plugin load.
 */
export function installWebTopEdgeFadePatch(): () => void {
  if (Platform.OS !== "web") return () => {};
  const doc = document as unknown as WebSearchDocument | undefined;
  if (!doc || typeof doc.getElementById !== "function" || typeof doc.createElement !== "function") {
    return () => {};
  }
  const css = [
    '[data-testid="sidebar-top-scrim"] { display: none !important; opacity: 0 !important; }',
    'div:has(> svg linearGradient[id^="edge-fade-"][y1="0%"][y2="100%"]) { display: none !important; opacity: 0 !important; }',
  ].join("\n");
  let style = doc.getElementById(TOP_EDGE_FADE_STYLE_ID) as
    | (WebElement & { id?: string; textContent?: string | null })
    | null;
  if (!style) {
    style = doc.createElement("style");
    style.id = TOP_EDGE_FADE_STYLE_ID;
    doc.head?.appendChild?.(style);
  }
  style.textContent = css;
  return () => {
    try {
      doc.getElementById?.(TOP_EDGE_FADE_STYLE_ID)?.remove?.();
    } catch {
      // Ignore cleanup error.
    }
  };
}

interface ActiveWebHighlightSpec {
  scroller: WebElement;
  query: string;
  matchedText: string;
  snippet?: string;
  messageId: string | null;
  occurrenceInMessage: number;
  expectedCountInMessage?: number;
}

export interface WebSearchAlignResult {
  readonly ok: boolean;
  readonly messageId: string | null;
  readonly visibleCount: number;
  readonly pickedIndex: number;
  readonly visibleHits: ReadonlyArray<{ readonly matchedText: string; readonly snippet: string }>;
}

let activeHighlightSpec: ActiveWebHighlightSpec | null = null;
let highlightObserver: WebMutationObserver | null = null;
let highlightScrollTarget: WebElement | null = null;
let highlightScrollListener: (() => void) | null = null;
let highlightRafId: number | null = null;

function ensureSearchHighlightStyle(): void {
  const doc = document as unknown as WebSearchDocument | undefined;
  if (!doc || typeof doc.getElementById !== "function" || typeof doc.createElement !== "function") {
    return;
  }
  const css = [
    `::highlight(${SEARCH_ALL_HIGHLIGHT_NAME}) { background-color: rgba(250, 204, 21, 0.30); color: inherit; }`,
    `::highlight(${SEARCH_ACTIVE_HIGHLIGHT_NAME}) { background-color: rgba(251, 146, 60, 0.72); color: #111827; }`,
  ].join("\n");
  const existing = doc.getElementById(SEARCH_HIGHLIGHT_STYLE_ID) as
    | (WebElement & { textContent?: string | null })
    | null;
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const style = doc.createElement("style");
  style.id = SEARCH_HIGHLIGHT_STYLE_ID;
  style.textContent = css;
  doc.head?.appendChild?.(style);
}

function stopPersistentHighlightObserver(): void {
  if (highlightRafId !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame?.(highlightRafId);
    highlightRafId = null;
  }
  highlightObserver?.disconnect();
  highlightObserver = null;
  if (highlightScrollTarget && highlightScrollListener) {
    highlightScrollTarget.removeEventListener?.("scroll", highlightScrollListener);
  }
  highlightScrollTarget = null;
  highlightScrollListener = null;
}

export function clearWebSearchHighlight(): void {
  activeHighlightSpec = null;
  if (Platform.OS !== "web") return;
  stopPersistentHighlightObserver();
  try {
    const g = globalThis as unknown as WebSearchGlobals;
    g.CSS?.highlights?.delete?.(SEARCH_ALL_HIGHLIGHT_NAME);
    g.CSS?.highlights?.delete?.(SEARCH_ACTIVE_HIGHLIGHT_NAME);
  } catch {
    // Ignore unsupported CSS Custom Highlight API.
  }
}

export function scheduleWebSearchRaf(cb: () => void): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    const t = setTimeout(cb, 16);
    return () => clearTimeout(t);
  }
  if (typeof window.requestAnimationFrame === "function") {
    const id = window.requestAnimationFrame(cb);
    return () => window.cancelAnimationFrame?.(id);
  }
  const t = setTimeout(cb, 16);
  return () => clearTimeout(t);
}

export function scrollWebChatToTop(scrollEl: unknown): void {
  if (Platform.OS !== "web" || !scrollEl || typeof scrollEl !== "object") return;
  const el = scrollEl as { scrollTop?: number };
  if (typeof el.scrollTop === "number") {
    el.scrollTop = 0;
  }
}

function escapeAttrValue(val: string): string {
  const esc = (globalThis as unknown as WebSearchGlobals).CSS?.escape;
  if (typeof esc === "function") return esc(val);
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapeRegex(val: string): string {
  return val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSearchRegexes(query: string, matchedText?: string): RegExp[] {
  const regexes: RegExp[] = [];
  const seen = new Set<string>();
  const addPattern = (pat: string) => {
    if (!pat || seen.has(pat)) return;
    seen.add(pat);
    try {
      regexes.push(new RegExp(pat, "giu"));
    } catch {
      // Ignore malformed pattern.
    }
  };

  for (const raw of [matchedText ?? "", query]) {
    const tokens = raw.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      addPattern(tokens.map(escapeRegex).join("\\s+"));
    }
  }
  const uniqueTerms = [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 6);
  if (uniqueTerms.length > 1) {
    uniqueTerms.sort((a, b) => b.length - a.length);
    addPattern(uniqueTerms.map(escapeRegex).join("|"));
  }
  return regexes;
}

interface WebTextRangeHit {
  readonly range: WebSearchRange;
  readonly rect: WebRect;
  readonly matchedText: string;
  readonly snippet: string;
}

function findAllTextRangesInElement(
  root: WebElement,
  query: string,
  matchedText?: string,
): WebTextRangeHit[] {
  const doc = document as unknown as WebSearchDocument | undefined;
  if (!doc || typeof doc.createTreeWalker !== "function" || typeof doc.createRange !== "function") {
    return [];
  }
  const regexes = buildSearchRegexes(query, matchedText);
  if (regexes.length === 0) return [];

  const walker = doc.createTreeWalker(root, 4);
  const textNodes: Array<{ node: { nodeValue?: string | null }; start: number; end: number }> = [];
  let combined = "";
  let current = walker.nextNode();
  while (current) {
    const val = current.nodeValue ?? "";
    const parent = current.parentElement;
    if (val.length > 0 && !(parent && parent.closest?.(SEARCH_IGNORED_ANCESTOR_SELECTOR))) {
      const start = combined.length;
      combined += val;
      textNodes.push({ node: current, start, end: combined.length });
    }
    current = walker.nextNode();
  }
  if (!combined) return [];

  const hits: Array<{ start: number; end: number }> = [];
  for (const re of regexes) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null = re.exec(combined);
    while (m) {
      const len = m[0].length;
      if (len > 0) {
        hits.push({ start: m.index, end: m.index + len });
        if (hits.length >= 200) break;
      } else {
        re.lastIndex += 1;
      }
      m = re.exec(combined);
    }
    if (hits.length > 0) break;
  }
  if (hits.length === 0) return [];

  const out: WebTextRangeHit[] = [];
  let nodeIdx = 0;
  for (const hit of hits) {
    while (nodeIdx < textNodes.length && textNodes[nodeIdx]!.end <= hit.start) {
      nodeIdx += 1;
    }
    const startNode = textNodes[nodeIdx];
    if (!startNode || hit.start < startNode.start) continue;
    let endIdx = nodeIdx;
    while (endIdx < textNodes.length && textNodes[endIdx]!.end < hit.end) {
      endIdx += 1;
    }
    const endNode = textNodes[endIdx];
    if (!endNode) continue;
    try {
      const range = doc.createRange();
      range.setStart(startNode.node, hit.start - startNode.start);
      range.setEnd(endNode.node, hit.end - endNode.start);
      const rect = range.getBoundingClientRect();
      const s = Math.max(0, hit.start - 32);
      const e = Math.min(combined.length, hit.end + 48);
      out.push({
        range,
        rect,
        matchedText: combined.slice(hit.start, hit.end),
        snippet: combined.slice(s, e).replace(/\s+/g, " ").trim(),
      });
    } catch {
      // Skip invalid range.
    }
  }
  return out;
}

function normalizeSnippetWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function pickTargetRangeIndex(
  targetRanges: ReadonlyArray<{ row: WebElement; hit: WebTextRangeHit }>,
  occurrenceInMessage: number,
  snippet?: string,
  expectedCountInMessage?: number,
): number {
  const n = targetRanges.length;
  if (n <= 1) return 0;

  // Fast path: server count matches DOM count 1-to-1 -> exact index.
  if (
    expectedCountInMessage === n &&
    occurrenceInMessage >= 0 &&
    occurrenceInMessage < n
  ) {
    return occurrenceInMessage;
  }

  // When server count differs from rendered DOM count (e.g. plugin cards / hidden syntax),
  // disambiguate using surrounding snippet word overlap before falling back to proportional index.
  if (snippet && snippet.trim().length >= 4) {
    const wantWords = normalizeSnippetWords(snippet);
    if (wantWords.length > 0) {
      let bestIdx = -1;
      let bestScore = 0;
      let tied = false;
      for (let i = 0; i < n; i += 1) {
        const domSnippet = targetRanges[i]!.hit.snippet;
        const domWords = new Set(normalizeSnippetWords(domSnippet));
        let score = 0;
        for (const w of wantWords) {
          if (domWords.has(w)) score += w.length;
        }
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
          tied = false;
        } else if (score === bestScore && score > 0) {
          tied = true;
        }
      }
      if (bestIdx >= 0 && bestScore > 0 && !tied) {
        return bestIdx;
      }
    }
  }

  if (occurrenceInMessage <= 0) return 0;
  if (expectedCountInMessage && expectedCountInMessage > 1) {
    const ratio = Math.min(1, Math.max(0, occurrenceInMessage / (expectedCountInMessage - 1)));
    return Math.min(n - 1, Math.max(0, Math.round(ratio * (n - 1))));
  }
  return occurrenceInMessage < n ? occurrenceInMessage : n - 1;
}

function paintActiveWebHighlights(spec: ActiveWebHighlightSpec): {
  activeRange: WebTextRangeHit | null;
  targetRow: WebElement | null;
  visibleCount: number;
  pickedIndex: number;
  visibleHits: ReadonlyArray<{ readonly matchedText: string; readonly snippet: string }>;
} {
  const { scroller, query, matchedText, snippet, messageId, occurrenceInMessage, expectedCountInMessage } = spec;
  if (typeof scroller.querySelectorAll !== "function") {
    return { activeRange: null, targetRow: null, visibleCount: 0, pickedIndex: 0, visibleHits: [] };
  }

  let targetRow: WebElement | null = null;
  let activeRange: WebTextRangeHit | null = null;
  let visibleCount = 0;
  let pickedIndex = 0;
  let visibleHits: Array<{ matchedText: string; snippet: string }> = [];
  const allRanges: WebSearchRange[] = [];
  const seenRows = new Set<WebElement>();

  // 1. Resolve the exact target message row(s) first when messageId is known.
  if (messageId) {
    const escaped = escapeAttrValue(messageId);
    const directMatches = scroller.querySelectorAll(`[data-message-id="${escaped}"]`);
    const targetRanges: Array<{ row: WebElement; hit: WebTextRangeHit }> = [];
    for (let i = 0; i < directMatches.length; i += 1) {
      const candidate = directMatches[i];
      if (!candidate) continue;
      seenRows.add(candidate);
      if (!targetRow) targetRow = candidate;
      const found = findAllTextRangesInElement(candidate, query, matchedText);
      for (const hit of found) {
        allRanges.push(hit.range);
        targetRanges.push({ row: candidate, hit });
      }
    }
    visibleCount = targetRanges.length;
    visibleHits = targetRanges.map((tr) => ({
      matchedText: tr.hit.matchedText,
      snippet: tr.hit.snippet,
    }));
    if (targetRanges.length > 0) {
      pickedIndex = pickTargetRangeIndex(
        targetRanges,
        occurrenceInMessage,
        snippet,
        expectedCountInMessage,
      );
      const picked = targetRanges[pickedIndex]!;
      targetRow = picked.row;
      activeRange = picked.hit;
    }
  }

  // 2. Highlight every other visible occurrence across mounted rows (never stealing targetRow
  //    when a specific messageId was requested and isn't mounted yet!).
  const rows = scroller.querySelectorAll("[data-message-id], [data-history-row-id]");
  const fallbackTargets: Array<{ row: WebElement; hit: WebTextRangeHit }> = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || seenRows.has(row)) continue;
    seenRows.add(row);
    const found = findAllTextRangesInElement(row, query, matchedText);
    for (const hit of found) {
      allRanges.push(hit.range);
      if (!messageId) {
        fallbackTargets.push({ row, hit });
      }
    }
  }

  if (!messageId && fallbackTargets.length > 0) {
    pickedIndex = pickTargetRangeIndex(
      fallbackTargets,
      occurrenceInMessage,
      snippet,
      expectedCountInMessage,
    );
    const picked = fallbackTargets[pickedIndex]!;
    targetRow = picked.row;
    activeRange = picked.hit;
  }

  try {
    ensureSearchHighlightStyle();
    const g = globalThis as unknown as WebSearchGlobals;
    if (g.CSS?.highlights && typeof g.Highlight === "function") {
      if (allRanges.length > 0) {
        g.CSS.highlights.set(SEARCH_ALL_HIGHLIGHT_NAME, new g.Highlight(...allRanges));
      } else {
        g.CSS.highlights.delete(SEARCH_ALL_HIGHLIGHT_NAME);
      }
      if (activeRange) {
        g.CSS.highlights.set(SEARCH_ACTIVE_HIGHLIGHT_NAME, new g.Highlight(activeRange.range));
      } else {
        g.CSS.highlights.delete(SEARCH_ACTIVE_HIGHLIGHT_NAME);
      }
    }
  } catch {
    // Ignore CSS highlight errors.
  }

  return { activeRange, targetRow, visibleCount, pickedIndex, visibleHits };
}

function ensurePersistentHighlightObserver(spec: ActiveWebHighlightSpec): void {
  activeHighlightSpec = spec;
  if (highlightScrollTarget === spec.scroller && highlightObserver) return;
  stopPersistentHighlightObserver();

  const scheduleRepaint = () => {
    if (!activeHighlightSpec || highlightRafId !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      highlightRafId = window.requestAnimationFrame(() => {
        highlightRafId = null;
        if (activeHighlightSpec) paintActiveWebHighlights(activeHighlightSpec);
      });
    } else if (activeHighlightSpec) {
      paintActiveWebHighlights(activeHighlightSpec);
    }
  };

  highlightScrollTarget = spec.scroller;
  highlightScrollListener = scheduleRepaint;
  spec.scroller.addEventListener?.("scroll", scheduleRepaint, false);
  if (typeof window !== "undefined" && typeof window.MutationObserver === "function") {
    highlightObserver = new window.MutationObserver(scheduleRepaint);
    highlightObserver.observe(spec.scroller, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }
}

export function syncWebSearchHighlightsOnly(
  scrollEl: unknown,
  options: {
    readonly query: string;
    readonly matchedText: string;
    readonly snippet?: string;
    readonly messageId: string | null;
    readonly occurrenceInMessage: number;
    readonly expectedCountInMessage?: number;
  },
): void {
  if (Platform.OS !== "web" || !scrollEl || typeof scrollEl !== "object") return;
  const scroller = scrollEl as WebElement;
  const spec: ActiveWebHighlightSpec = {
    scroller,
    query: options.query,
    matchedText: options.matchedText,
    snippet: options.snippet,
    messageId: options.messageId,
    occurrenceInMessage: options.occurrenceInMessage,
    expectedCountInMessage: options.expectedCountInMessage,
  };
  paintActiveWebHighlights(spec);
  ensurePersistentHighlightObserver(spec);
}

export function scrollAndHighlightWebSearchMatch(
  scrollEl: unknown,
  options: {
    readonly query?: string;
    readonly messageId: string | null;
    readonly matchedText: string;
    readonly snippet?: string;
    readonly occurrenceInMessage: number;
    readonly expectedCountInMessage?: number;
  },
): WebSearchAlignResult {
  const empty: WebSearchAlignResult = {
    ok: false,
    messageId: options.messageId,
    visibleCount: 0,
    pickedIndex: 0,
    visibleHits: [],
  };
  if (Platform.OS !== "web" || !scrollEl || typeof scrollEl !== "object") return empty;
  const scroller = scrollEl as WebElement & {
    scrollTop?: number;
    scrollHeight?: number;
    clientHeight?: number;
  };
  if (typeof scroller.querySelectorAll !== "function" || typeof scroller.getBoundingClientRect !== "function") {
    return empty;
  }

  const spec: ActiveWebHighlightSpec = {
    scroller,
    query: options.query ?? options.matchedText,
    matchedText: options.matchedText,
    snippet: options.snippet,
    messageId: options.messageId,
    occurrenceInMessage: options.occurrenceInMessage,
    expectedCountInMessage: options.expectedCountInMessage,
  };

  const { activeRange, targetRow, visibleCount, pickedIndex, visibleHits } =
    paintActiveWebHighlights(spec);
  ensurePersistentHighlightObserver(spec);

  // If a specific messageId was requested and isn't mounted yet, return ok=false so the caller
  // waits for virtualizer mount or loads earlier history instead of scrolling to a wrong row.
  if (!targetRow && !activeRange) return empty;
  const rowRect = targetRow?.getBoundingClientRect?.() ?? null;
  if (targetRow && (!rowRect || rowRect.height <= 0)) return empty;

  const containerRect = scroller.getBoundingClientRect();
  if (containerRect.height <= 0) return empty;

  const focusRect =
    activeRange && (activeRange.rect.height > 0 || activeRange.rect.width > 0)
      ? activeRange.rect
      : rowRect;

  if (focusRect && typeof scroller.scrollTop === "number") {
    // Center the matched text right in the middle of the chat viewport (matching Forkly).
    const desiredTop =
      !activeRange && focusRect.height > containerRect.height * 0.6
        ? containerRect.top + containerRect.height * 0.25
        : containerRect.top + (containerRect.height - focusRect.height) / 2;
    const delta = focusRect.top - desiredTop;
    if (Math.abs(delta) > 2) {
      const maxScroll = Math.max(0, (scroller.scrollHeight ?? 0) - (scroller.clientHeight ?? 0));
      scroller.scrollTop = Math.max(0, Math.min(maxScroll, scroller.scrollTop + delta));
    }
  }

  return {
    ok: true,
    messageId: options.messageId,
    visibleCount,
    pickedIndex,
    visibleHits,
  };
}
