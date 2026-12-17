import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSettings } from "@getpaseo/plugin/client";
import {
  DEFAULT_SIDEBARLY_SETTINGS,
  sidebarlySettings,
  type SidebarlySettings,
} from "../shared/settings";

export interface UseSidebarlyPrefsResult {
  readonly settings: SidebarlySettings;
  readonly ready: boolean;
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly update: (updater: (current: SidebarlySettings) => SidebarlySettings) => void;
  readonly reset: () => Promise<boolean>;
}

/**
 * Wraps device-scoped `useSettings(sidebarlySettings)` with immediate optimistic updates and
 * one-at-a-time revision-safe saves so rapid collapse/expand clicks never lag or send stale revisions.
 */
export function useSidebarlyPrefs(): UseSidebarlyPrefsResult {
  const state = useSettings(sidebarlySettings);
  const [optimistic, setOptimistic] = useState<SidebarlySettings | null>(null);

  const revision = state.status === "ready" ? state.revision : null;
  const revisionRef = useRef<string | null>(null);
  const committedRef = useRef<SidebarlySettings>(DEFAULT_SIDEBARLY_SETTINGS);
  const pendingRef = useRef<SidebarlySettings | null>(null);
  const inFlightRef = useRef(false);
  const saveFnRef = useRef(state.save);
  const reloadFnRef = useRef(state.reload);
  saveFnRef.current = state.save;
  reloadFnRef.current = state.reload;

  const committedJson = state.status === "ready" ? JSON.stringify(state.values) : null;
  const committed = useMemo<SidebarlySettings>(() => {
    if (state.status !== "ready") return DEFAULT_SIDEBARLY_SETTINGS;
    return state.values;
    // Stabilize reference across `useSettings` safeParse allocations.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [committedJson]);

  const flushOne = useCallback(async () => {
    if (inFlightRef.current) return;
    if (pendingRef.current === null || revisionRef.current === null) return;
    inFlightRef.current = true;
    const next = pendingRef.current;
    const rev = revisionRef.current;
    pendingRef.current = null;
    try {
      const ok = await saveFnRef.current(next, rev);
      if (!ok) {
        await reloadFnRef.current();
      }
    } finally {
      inFlightRef.current = false;
      // If no further edits queued and revision already caught up, clear optimistic overlay.
      if (pendingRef.current === null && revisionRef.current !== rev) {
        setOptimistic(null);
      }
    }
  }, []);

  useEffect(() => {
    if (state.status === "ready") {
      revisionRef.current = state.revision;
      committedRef.current = committed;
      if (pendingRef.current !== null && !inFlightRef.current) {
        void flushOne();
      } else if (!inFlightRef.current && pendingRef.current === null) {
        setOptimistic(null);
      }
    }
  }, [state.status, revision, committed, flushOne]);

  const update = useCallback(
    (updater: (current: SidebarlySettings) => SidebarlySettings) => {
      const base = pendingRef.current ?? optimistic ?? committedRef.current;
      const next = updater(base);
      setOptimistic(next);
      pendingRef.current = next;
      if (revisionRef.current !== null && !inFlightRef.current) {
        void flushOne();
      }
    },
    [optimistic, flushOne],
  );

  return {
    settings: optimistic ?? committed,
    ready: state.status === "ready",
    saving: state.saving,
    saveError: state.saveError,
    update,
    reset: state.reset,
  };
}
