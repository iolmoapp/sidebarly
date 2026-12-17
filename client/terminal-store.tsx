import { Component, useEffect, useMemo, type ReactNode } from "react";
import { useTerminals, type TerminalRef } from "@getpaseo/plugin/client";

export interface TerminalEntry {
  readonly ref: TerminalRef;
  readonly workspaceKey: string;
  readonly createdAt: string;
  readonly sortTitle: string;
  readonly isScript: boolean;
}

export type WorkspaceTerminalMap = ReadonlyMap<string, readonly TerminalEntry[]>;

export const EMPTY_TERMINALS: WorkspaceTerminalMap = new Map();

const SEP = "\u0000";

interface HostErrorBoundaryProps {
  hostId: string;
  onUnsupported(hostId: string): void;
  children: ReactNode;
}

interface HostErrorBoundaryState {
  hasError: boolean;
}

class HostTerminalErrorBoundary extends Component<
  HostErrorBoundaryProps,
  HostErrorBoundaryState
> {
  state: HostErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): HostErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch() {
    this.props.onUnsupported(this.props.hostId);
  }

  render() {
    return this.state.hasError ? null : this.props.children;
  }
}

function HostTerminalWatcher({
  hostId,
  includeScripts,
  query,
  onUpdate,
}: {
  hostId: string;
  includeScripts: boolean;
  query: string;
  onUpdate(
    hostId: string,
    allByWorkspace: WorkspaceTerminalMap,
    titleMatchIds: readonly string[],
  ): void;
}) {
  // Group per terminal ref carrying sort metadata in `title` so Sessions & Terminals sort uniformly.
  const metaGroups = useTerminals({
    hosts: [hostId],
    where: (term) => includeScripts || !term.isScript,
    orderBy: ["createdAt", "asc"],
    groupBy: (term) => ({
      key: term.ref.key,
      title: [
        term.workspace.key,
        term.createdAt ?? "",
        (term.title.trim() || (term.isScript ? "Script" : "Terminal")).toLowerCase(),
        term.isScript ? "1" : "0",
      ].join(SEP),
    }),
  });

  const matchingRefs = useTerminals({
    hosts: [hostId],
    where: (term) => {
      if (!includeScripts && term.isScript) return false;
      if (!query) return false;
      const title = term.title.trim().toLowerCase();
      const terms = query.split(/\s+/).filter(Boolean);
      return terms.length > 0 && terms.every((t) => title.includes(t));
    },
  });

  const allByWorkspace = useMemo(() => {
    const next = new Map<string, TerminalEntry[]>();
    for (const group of metaGroups) {
      const ref = group.items[0];
      if (!ref || !group.title) continue;
      const [workspaceKey = "", createdAt = "", sortTitle = "", scriptFlag = "0"] =
        group.title.split(SEP);
      if (!workspaceKey) continue;
      const entry: TerminalEntry = {
        ref,
        workspaceKey,
        createdAt,
        sortTitle,
        isScript: scriptFlag === "1",
      };
      const list = next.get(workspaceKey);
      if (list) list.push(entry);
      else next.set(workspaceKey, [entry]);
    }
    return next as WorkspaceTerminalMap;
  }, [metaGroups]);

  const titleMatchIds = useMemo(() => matchingRefs.map((r) => r.id), [matchingRefs]);

  const signature = useMemo(() => {
    const wsPart = [...allByWorkspace]
      .map(
        ([wsKey, entries]) =>
          `${wsKey}:${entries.map((e) => `${e.ref.key}~${e.createdAt}~${e.sortTitle}`).join(",")}`,
      )
      .sort()
      .join("|");
    return `${wsPart}##${titleMatchIds.join(",")}`;
  }, [allByWorkspace, titleMatchIds]);

  useEffect(() => {
    onUpdate(hostId, allByWorkspace, titleMatchIds);
    // Signature captures every terminal ref and sort-metadata change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, signature, onUpdate]);

  useEffect(() => {
    return () => {
      onUpdate(hostId, EMPTY_TERMINALS, []);
    };
  }, [hostId, onUpdate]);

  return null;
}

/**
 * Headless per-host terminal watcher. Isolates each host inside its own ErrorBoundary so a host
 * that does not advertise `terminalCollection` never breaks terminals on other hosts or the tree.
 */
export function TerminalBridge({
  hostIds,
  includeScripts,
  query,
  onHostUpdate,
  onHostUnsupported,
}: {
  hostIds: readonly string[];
  includeScripts: boolean;
  query: string;
  onHostUpdate(
    hostId: string,
    allByWorkspace: WorkspaceTerminalMap,
    titleMatchIds: readonly string[],
  ): void;
  onHostUnsupported(hostId: string): void;
}) {
  return (
    <>
      {hostIds.map((hostId) => (
        <HostTerminalErrorBoundary
          key={hostId}
          hostId={hostId}
          onUnsupported={onHostUnsupported}
        >
          <HostTerminalWatcher
            hostId={hostId}
            includeScripts={includeScripts}
            query={query}
            onUpdate={onHostUpdate}
          />
        </HostTerminalErrorBoundary>
      ))}
    </>
  );
}

export function mergeHostTerminalMaps(
  perHost: ReadonlyMap<string, WorkspaceTerminalMap>,
): WorkspaceTerminalMap {
  const merged = new Map<string, TerminalEntry[]>();
  for (const hostMap of perHost.values()) {
    for (const [wsKey, entries] of hostMap) {
      const existing = merged.get(wsKey);
      if (existing) existing.push(...entries);
      else merged.set(wsKey, [...entries]);
    }
  }
  return merged;
}
