import { K8s } from '@kinvolk/headlamp-plugin/lib';
import type { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo } from 'react';
import { getAllowedNamespaces } from './allowedNamespaces';
import {
  ListCoverage,
  listCoverage,
  NamespaceLimit,
  readNamespaceLimit,
  requestOf,
  strictestLimit,
} from './readScope';

/** The selected clusters and how the settings limit the namespaces read in each. */
export interface ReadScope {
  clusters: string[];
  limitFor: (cluster?: string) => NamespaceLimit;
}

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/**
 * The read scope of the selected clusters (see readScope.ts). The settings are
 * read on each render, which is cheap; the result keeps its identity while
 * they stay the same, so it can sit in a memo's dependencies.
 */
export function useReadScope(): ReadScope {
  const clusters = K8s.useSelectedClusters();
  const storage = browserStorage();
  const limits = clusters.map(c => readNamespaceLimit(c, getAllowedNamespaces, storage));
  const key = JSON.stringify([clusters, limits]);
  return useMemo(() => {
    const byCluster = new Map(clusters.map((c, i) => [c, limits[i]]));
    // A view in one cluster may not name it; then assume the strictest limit.
    const unnamed = strictestLimit(limits);
    const limitFor = (cluster?: string) => byCluster.get(cluster ?? '') ?? unnamed;
    return { clusters, limitFor };
    // Keyed by value: the limits are read anew on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/** Headlamp's `useList` result for instances of `K`. */
type ListResult<K extends KubeObject> = ReturnType<typeof KubeObject.useList<K>>;

/**
 * Lists `kind` with Headlamp's `useList` and says how far the result can be
 * trusted (`list`), the cluster settings included. What the list needs is
 * what it asked for (`requestOf`). The one way to list in this plugin, so
 * every result comes with its state; a lint rule keeps it so.
 */
export function useCoveredList<K extends KubeObject>(
  kind: (new (...args: any) => K) & typeof KubeObject<any>,
  // `clusters` would list clusters the coverage does not count; use `cluster`.
  options?: Omit<NonNullable<Parameters<typeof KubeObject.useList<K>>[0]>, 'clusters'>
): { query: ListResult<K>; list: ListCoverage } {
  const query = kind.useList<K>(options);
  const { clusters, limitFor } = useReadScope();
  const list = listCoverage(
    query,
    requestOf(kind, options?.namespace),
    options?.cluster ? [options.cluster] : clusters,
    limitFor
  );
  return { query, list };
}
