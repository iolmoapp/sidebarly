import { Platform } from "react-native";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface WebWindow {
  innerWidth?: number;
  innerHeight?: number;
  addEventListener(type: string, listener: (event: { key?: string }) => void): void;
  removeEventListener(type: string, listener: (event: { key?: string }) => void): void;
}

declare const window: WebWindow | undefined;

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
