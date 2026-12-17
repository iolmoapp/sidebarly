export function toIsoString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? value.toISOString() : null;
  }
  return null;
}

export function maxIso(a: string | null | undefined, b: string | null | undefined): string {
  const left = a ?? "";
  const right = b ?? "";
  return left >= right ? left : right;
}

export interface ServerAgentActivityLike {
  readonly createdAt?: unknown;
  readonly lastUserMessageAt?: unknown;
  readonly labels?: Readonly<Record<string, unknown>> | null;
}

/**
 * Authoritative session activity timestamp based strictly on last user input (never `updatedAt`),
 * honoring Forkly's inherited source timestamps until a real user prompt is sent.
 */
export function resolveServerAgentPromptAt(agent: ServerAgentActivityLike): string | null {
  const labels = agent.labels ?? {};
  const sourceCreatedAt = toIsoString(labels["forkly.sourceCreatedAt"]);
  const sourceLastActivityAt = toIsoString(labels["forkly.sourceLastActivityAt"]);
  const effectiveCreatedAt = sourceCreatedAt ?? toIsoString(agent.createdAt);
  return toIsoString(agent.lastUserMessageAt) ?? sourceLastActivityAt ?? effectiveCreatedAt;
}

export interface ClientAgentActivityInput {
  readonly serverPromptAt: string | undefined;
  readonly cachedPromptAt: string | undefined;
  readonly rawCreatedAt: string;
  readonly rawLastActivityAt: string;
  readonly forkSourceLastActivityAt: string;
  readonly forkSetupCompletedAt: string;
  readonly running: boolean;
}

/**
 * Resolves the temporal ordering key for an active session:
 * - Always prefers the server's last-user-input timestamp (even while running or right after unarchive).
 * - Uses the locally cached pre-archive timestamp on frame 0 so unarchiving never jumps to top.
 * - Uses Forkly's inherited source timestamp during initial fork setup before the first server sync.
 * - Falls back to raw snapshot timestamps only for brand-new or remote-host sessions not yet synced.
 */
export function resolveClientAgentLastActivityAt(input: ClientAgentActivityInput): string {
  if (input.serverPromptAt) return input.serverPromptAt;
  if (input.cachedPromptAt) return input.cachedPromptAt;

  if (input.forkSourceLastActivityAt && !input.running) {
    const rawActMs = Date.parse(input.rawLastActivityAt);
    const setupAnchorMs = input.forkSetupCompletedAt
      ? Date.parse(input.forkSetupCompletedAt) + 5_000
      : Date.parse(input.rawCreatedAt) + 15_000;
    if (Number.isFinite(rawActMs) && Number.isFinite(setupAnchorMs) && rawActMs <= setupAnchorMs) {
      return input.forkSourceLastActivityAt;
    }
  }

  return input.rawLastActivityAt || input.rawCreatedAt;
}

/** Merges server snapshot prompt timestamps with monotonic live updates so stale queries cannot roll back newer input. */
export function mergePromptTimestampMaps(
  base: Readonly<Record<string, string>> | undefined,
  live: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = base ? { ...base } : {};
  for (const [id, liveTs] of Object.entries(live)) {
    if (!liveTs) continue;
    const prev = merged[id];
    merged[id] = prev ? maxIso(prev, liveTs) : liveTs;
  }
  return merged;
}

/**
 * Sorts agent refs descending by last user input timestamp so concurrently running sessions
 * stay stably ordered and never leapfrog each other while streaming.
 */
export function sortRefsByLastUserInputDesc<T extends { readonly id: string; readonly key: string }>(
  refs: readonly T[],
  getActivityAt: (ref: T) => string,
): T[] {
  if (refs.length <= 1) return [...refs];
  return refs
    .map((ref, idx) => ({ ref, idx, ts: getActivityAt(ref) }))
    .sort((a, b) => {
      if (a.ts !== b.ts) {
        if (!a.ts) return 1;
        if (!b.ts) return -1;
        return b.ts.localeCompare(a.ts);
      }
      return a.idx - b.idx;
    })
    .map((entry) => entry.ref);
}
