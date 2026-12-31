import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { useZtunnelPresence } from './detect';
import { ZtunnelPresence } from './ztunnelPresence';

/**
 * The ztunnel presence of a cluster, read once however many rows need it.
 *
 * Headlamp renders a plugin column's cells inside its own table, with no
 * plugin component above the rows, so no context provider can hold one read
 * for the table. Instead the components that need the presence share a store
 * per cluster, and one of them, the host, mounts the probe that reads it. When
 * the host leaves (a row scrolls out, a page changes), the next one takes over.
 */

interface Snapshot {
  readonly value: ZtunnelPresence;
  readonly host?: symbol;
}

interface Entry {
  /**
   * Replaced only when the value or the host changes, so a row that joins or
   * leaves redraws no other row. React compares it by identity.
   */
  snapshot: Snapshot;
  users: Set<symbol>;
  listeners: Set<() => void>;
}

const NONE: Snapshot = { value: 'checking' };
const entries = new Map<string, Entry>();
const noSubscription = () => () => {};

function entryOf(key: string): Entry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { snapshot: NONE, users: new Set(), listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function update(entry: Entry, snapshot: Snapshot) {
  entry.snapshot = snapshot;
  entry.listeners.forEach(listener => listener());
}

function join(key: string, id: symbol) {
  const entry = entryOf(key);
  entry.users.add(id);
  if (!entry.snapshot.host) update(entry, { ...entry.snapshot, host: id });
}

// The value stays when the last user leaves, so a later page shows it at once.
// Its own probe answers before paint and replaces it, `checking` included:
// with the cache gone the old verdict no longer holds.
function leave(key: string, id: symbol) {
  const entry = entries.get(key);
  if (!entry?.users.delete(id) || entry.snapshot.host !== id) return;
  const [next] = entry.users;
  update(entry, { value: entry.snapshot.value, host: next });
}

function publish(key: string, value: ZtunnelPresence) {
  const entry = entryOf(key);
  if (entry.snapshot.value === value) return;
  update(entry, { ...entry.snapshot, value });
}

/** Forgets every cluster's presence. For tests. */
export function resetSharedZtunnelPresence() {
  entries.clear();
}

/**
 * The ztunnel presence of `cluster`, for a component that needs it only
 * sometimes, such as a Pod istio-cni marked enrolled. With `wanted` false
 * nothing is read or followed. The returned `probe` must be rendered: it is
 * the read when this component is the cluster's host, and nothing otherwise.
 */
export function useSharedZtunnelPresence(
  cluster: string | undefined,
  wanted: boolean
): { presence: ZtunnelPresence; probe: JSX.Element | null } {
  const key = cluster ?? '';
  const [id] = useState(() => Symbol('ztunnel presence user'));
  // Before paint, so the host's probe has answered by the time a badge shows.
  useLayoutEffect(() => {
    if (!wanted) return;
    join(key, id);
    return () => leave(key, id);
  }, [key, wanted, id]);
  const subscribe = useCallback(
    (listener: () => void) => {
      const { listeners } = entryOf(key);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [key]
  );
  const snapshot = useSyncExternalStore(wanted ? subscribe : noSubscription, () =>
    wanted ? entries.get(key)?.snapshot ?? NONE : NONE
  );
  return {
    presence: snapshot.value,
    probe: wanted && snapshot.host === id ? <ZtunnelProbe cluster={cluster} /> : null,
  };
}

/**
 * The ztunnel presence of `cluster` as the rows that need it have read it,
 * without reading it here: `checking` until one of them does.
 */
export function useReadZtunnelPresence(cluster: string | undefined): ZtunnelPresence {
  const key = cluster ?? '';
  const subscribe = useCallback(
    (listener: () => void) => {
      const { listeners } = entryOf(key);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [key]
  );
  return useSyncExternalStore(subscribe, () => (entries.get(key)?.snapshot ?? NONE).value);
}

function ZtunnelProbe({ cluster }: { cluster?: string }) {
  const presence = useZtunnelPresence(cluster);
  useLayoutEffect(() => {
    publish(cluster ?? '', presence);
  }, [cluster, presence]);
  return null;
}
