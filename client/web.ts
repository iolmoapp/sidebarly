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

interface WebElement {
  blur?: () => void;
  closest?: (selector: string) => unknown;
  querySelector?: (selector: string) => WebElement | null;
  getAttribute?: (name: string) => string | null;
  getBoundingClientRect?: () => WebRect;
  clientLeft?: number;
  clientWidth?: number;
  scrollLeft?: number;
}

interface WebBodyStyle {
  userSelect?: string;
  cursor?: string;
}

interface WebDocument {
  activeElement?: WebElement | null;
  body?: { style?: WebBodyStyle } | null;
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

interface WebWindow {
  innerWidth?: number;
  innerHeight?: number;
  navigator?: WebNavigator;
  KeyboardEvent?: WebKeyboardEventCtor;
  confirm?: (message?: string) => boolean;
  paseoDesktop?: { dialog?: WebDesktopDialog };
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

function findScopeItems(scope: string): { key: string; top: number; bottom: number; midY: number }[] {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
    return [];
  }
  const nodes = document.querySelectorAll("[data-sidebarly-drag-scope]");
  const items: { key: string; top: number; bottom: number; midY: number }[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!el || el.getAttribute?.("data-sidebarly-drag-scope") !== scope) continue;
    const key = el.getAttribute?.("data-sidebarly-drag-key");
    const rect = el.getBoundingClientRect?.();
    if (!key || !rect || rect.height <= 0) continue;
    items.push({
      key,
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

      const updateDropTarget = (clientY: number) => {
        const items = findScopeItems(options.scope);
        const dragIdx = items.findIndex((it) => it.key === options.itemKey);
        currentDragIdx = dragIdx;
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
        updateDropTarget(moveEv.clientY);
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

/**
 * Automatically accepts browser `window.confirm` (and writable Electron `paseoDesktop.dialog.ask`)
 * prompts strictly matching Paseo's single-terminal close warning
 * ("Any running process in this terminal will be stopped immediately."), leaving bulk close and
 * every other confirmation dialog untouched.
 */
export function installTerminalConfirmBypass(): () => void {
  if (Platform.OS !== "web" || typeof window === "undefined") {
    return () => {};
  }
  interface ConfirmBypassState {
    origConfirm?: (msg?: string) => boolean;
    origDesktopAsk?: (msg: string, options?: Record<string, unknown>) => Promise<boolean>;
    desktopDialog?: WebDesktopDialog;
    refs: number;
  }
  const winRecord = window as unknown as Record<symbol, ConfirmBypassState | undefined>;
  let state = winRecord[TERMINAL_CONFIRM_BYPASS_KEY];
  if (!state) {
    state = { refs: 0 };
    if (typeof window.confirm === "function") {
      const origConfirm = window.confirm.bind(window);
      try {
        window.confirm = (message?: string): boolean => {
          if (typeof message === "string" && message.includes(SINGLE_TERMINAL_CLOSE_PHRASE)) {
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
          if (typeof message === "string" && message.includes(SINGLE_TERMINAL_CLOSE_PHRASE)) {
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
  }
  state.refs += 1;
  return () => {
    const cur = winRecord[TERMINAL_CONFIRM_BYPASS_KEY];
    if (!cur) return;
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
