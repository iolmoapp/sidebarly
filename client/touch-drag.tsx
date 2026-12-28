import { useEffect, useMemo, useRef } from "react";
import { PanResponder, Platform, View } from "react-native";
import { isCoarsePointerWeb, type SidebarDragVisualState } from "./web";

/**
 * True ONLY on touch devices (native iOS/Android or coarse-pointer touch browsers).
 * Always false on macOS / desktop mouse devices so desktop UI stays completely unchanged.
 */
export function isTouchDevice(): boolean {
  if (Platform.OS !== "web") return true;
  return isCoarsePointerWeb();
}

export type TouchDragVisualState = SidebarDragVisualState;

export class TouchDragStore {
  private readonly heightsByScope = new Map<string, Map<string, number>>();
  private activeVisual: TouchDragVisualState | null = null;
  private readonly listeners = new Set<() => void>();

  registerHeight(scope: string, key: string, height: number): void {
    if (!Number.isFinite(height) || height <= 0) return;
    let map = this.heightsByScope.get(scope);
    if (!map) {
      map = new Map();
      this.heightsByScope.set(scope, map);
    }
    map.set(key, height);
  }

  unregisterHeight(scope: string, key: string): void {
    const map = this.heightsByScope.get(scope);
    if (!map) return;
    map.delete(key);
    if (map.size === 0) this.heightsByScope.delete(scope);
  }

  getHeight(scope: string, key: string, fallback = 44): number {
    return this.heightsByScope.get(scope)?.get(key) ?? fallback;
  }

  getVisual(): TouchDragVisualState | null {
    return this.activeVisual;
  }

  setVisual(next: TouchDragVisualState | null): void {
    const prev = this.activeVisual;
    if (
      prev === next ||
      (prev &&
        next &&
        prev.scope === next.scope &&
        prev.dragKey === next.dragKey &&
        prev.overKey === next.overKey &&
        prev.position === next.position)
    ) {
      return;
    }
    this.activeVisual = next;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Pure React Native 6-dot vertical grip glyph (matches Lucide GripVertical) with zero icon-context
 * dependencies so it works identically inside Sidebarly and Paseo's isolated bottom-sheet portals.
 */
export function GripDots({
  color,
  dotSize = 2.5,
  gap = 2.5,
}: {
  color: string;
  dotSize?: number;
  gap?: number;
}) {
  const dotStyle = {
    width: dotSize,
    height: dotSize,
    borderRadius: dotSize / 2,
    backgroundColor: color,
  };
  const rowStyle = {
    flexDirection: "row" as const,
    gap,
  };
  return (
    <View pointerEvents="none" style={{ gap, alignItems: "center", justifyContent: "center" }}>
      <View style={rowStyle}>
        <View style={dotStyle} />
        <View style={dotStyle} />
      </View>
      <View style={rowStyle}>
        <View style={dotStyle} />
        <View style={dotStyle} />
      </View>
      <View style={rowStyle}>
        <View style={dotStyle} />
        <View style={dotStyle} />
      </View>
    </View>
  );
}

interface TouchDragMetrics {
  readonly keys: readonly string[];
  readonly dragIdx: number;
  readonly startAnchorY: number;
  readonly slots: { readonly key: string; readonly midY: number }[];
}

function buildTouchDragMetrics(
  store: TouchDragStore,
  scope: string,
  orderedKeys: readonly string[],
  dragKey: string,
  rowGap: number,
  defaultRowHeight: number,
): TouchDragMetrics | null {
  const dragIdx = orderedKeys.indexOf(dragKey);
  if (orderedKeys.length < 2 || dragIdx < 0) return null;

  let cursorY = 0;
  let startAnchorY = 0;
  const slots: { readonly key: string; readonly midY: number }[] = [];

  for (let i = 0; i < orderedKeys.length; i += 1) {
    const key = orderedKeys[i]!;
    const h = store.getHeight(scope, key, defaultRowHeight);
    if (i === dragIdx) {
      // Anchor at the vertical center of the row's header where the grip handle sits.
      startAnchorY = cursorY + Math.min(h / 2, 22);
    }
    slots.push({ key, midY: cursorY + h / 2 });
    cursorY += h + rowGap;
  }

  return { keys: orderedKeys, dragIdx, startAnchorY, slots };
}

/**
 * Mobile/touch-only drag handle using React Native PanResponder capture so touching & dragging the
 * symbol reorders items smoothly without triggering parent long-press (right-click) or row press.
 */
export function TouchDragHandle({
  store,
  scope,
  itemKey,
  orderedKeys,
  rowGap = 2,
  defaultRowHeight = 42,
  hitSlop,
  color,
  activeColor,
  isDragging = false,
  accessibilityLabel,
  onVisualChange,
  onCommitDrop,
}: {
  store: TouchDragStore;
  scope: string;
  itemKey: string;
  orderedKeys: readonly string[];
  rowGap?: number;
  defaultRowHeight?: number;
  hitSlop?: { readonly top?: number; readonly bottom?: number; readonly left?: number; readonly right?: number };
  color: string;
  activeColor?: string;
  isDragging?: boolean;
  accessibilityLabel?: string;
  onVisualChange?: (state: TouchDragVisualState | null) => void;
  onCommitDrop: (dragKey: string, targetIndex: number) => void;
}) {
  const latestRef = useRef({
    store,
    scope,
    itemKey,
    orderedKeys,
    rowGap,
    defaultRowHeight,
    onVisualChange,
    onCommitDrop,
  });
  latestRef.current = {
    store,
    scope,
    itemKey,
    orderedKeys,
    rowGap,
    defaultRowHeight,
    onVisualChange,
    onCommitDrop,
  };

  const sessionRef = useRef<{
    metrics: TouchDragMetrics | null;
    insertIdx: number;
    lastSig: string;
  }>({
    metrics: null,
    insertIdx: -1,
    lastSig: "",
  });

  // Clear drag state if this row unmounts mid-drag.
  useEffect(() => {
    return () => {
      if (sessionRef.current.metrics !== null) {
        sessionRef.current.metrics = null;
        latestRef.current.store.setVisual(null);
        latestRef.current.onVisualChange?.(null);
      }
    };
  }, []);

  const panResponder = useMemo(() => {
    const emitVisual = (next: TouchDragVisualState | null) => {
      latestRef.current.store.setVisual(next);
      latestRef.current.onVisualChange?.(next);
    };

    const finish = (commit: boolean) => {
      const s = sessionRef.current;
      const metrics = s.metrics;
      const insertIdx = s.insertIdx;
      s.metrics = null;
      s.insertIdx = -1;
      s.lastSig = "";
      emitVisual(null);

      if (commit && metrics && insertIdx >= 0) {
        const targetIdx = insertIdx > metrics.dragIdx ? insertIdx - 1 : insertIdx;
        if (targetIdx !== metrics.dragIdx) {
          latestRef.current.onCommitDrop(latestRef.current.itemKey, targetIdx);
        }
      }
    };

    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponderCapture: () => true,
      onShouldBlockNativeResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        const cur = latestRef.current;
        const metrics = buildTouchDragMetrics(
          cur.store,
          cur.scope,
          cur.orderedKeys,
          cur.itemKey,
          cur.rowGap,
          cur.defaultRowHeight,
        );
        sessionRef.current = {
          metrics,
          insertIdx: metrics ? metrics.dragIdx : -1,
          lastSig: "init",
        };
        if (metrics) {
          emitVisual({
            scope: cur.scope,
            dragKey: cur.itemKey,
            overKey: null,
            position: null,
          });
        }
      },
      onPanResponderMove: (_evt, gestureState) => {
        const s = sessionRef.current;
        const metrics = s.metrics;
        if (!metrics) return;

        const currentY = metrics.startAnchorY + gestureState.dy;
        let insertIdx = metrics.slots.length;
        for (let i = 0; i < metrics.slots.length; i += 1) {
          if (currentY < metrics.slots[i]!.midY) {
            insertIdx = i;
            break;
          }
        }
        s.insertIdx = insertIdx;

        let overKey: string | null = null;
        let position: "before" | "after" | null = null;
        if (insertIdx !== metrics.dragIdx && insertIdx !== metrics.dragIdx + 1) {
          if (insertIdx < metrics.slots.length) {
            overKey = metrics.slots[insertIdx]!.key;
            position = "before";
          } else {
            overKey = metrics.slots[metrics.slots.length - 1]!.key;
            position = "after";
          }
        }

        const sig = `${overKey ?? ""}|${position ?? ""}`;
        if (sig !== s.lastSig) {
          s.lastSig = sig;
          emitVisual({
            scope: latestRef.current.scope,
            dragKey: latestRef.current.itemKey,
            overKey,
            position,
          });
        }
      },
      onPanResponderRelease: () => finish(true),
      onPanResponderTerminate: () => finish(false),
    });
  }, []);

  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={accessibilityLabel ?? "Drag to reorder"}
      hitSlop={hitSlop ?? { top: 6, bottom: 6, left: 6, right: 6 }}
      style={{
        width: 28,
        height: 28,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        opacity: isDragging ? 1 : 0.72,
      }}
      {...panResponder.panHandlers}
    >
      <GripDots color={isDragging && activeColor ? activeColor : color} />
    </View>
  );
}
