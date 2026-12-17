import { Platform } from "react-native";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface WebElement {
  blur?: () => void;
  closest?: (selector: string) => unknown;
}

interface WebDocument {
  activeElement?: WebElement | null;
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

interface WebWindow {
  innerWidth?: number;
  innerHeight?: number;
  navigator?: WebNavigator;
  KeyboardEvent?: WebKeyboardEventCtor;
  addEventListener(type: string, listener: (event: { key?: string }) => void): void;
  removeEventListener(type: string, listener: (event: { key?: string }) => void): void;
  dispatchEvent?(event: unknown): boolean;
}

declare const window: WebWindow | undefined;
declare const document: WebDocument | undefined;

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
