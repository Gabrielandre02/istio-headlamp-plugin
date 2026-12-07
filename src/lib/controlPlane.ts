import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { getAllowedNamespaces } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { useMemo } from 'react';
import { isIncomplete, ListState, listState } from './access';
import {
  controlPlaneNamespace,
  controlPlaneNamespaceKnown,
  forbiddenDataPlaneNamespaces,
  hasRunningIstiod,
  isIstiod,
  ISTIOD_SELECTOR,
  istiodNamespaces,
  runningMeshConfigNames,
  stoppedMeshConfigNames,
} from './controlPlaneParse';
import { namespacesScoped } from './overviewParse';

export * from './controlPlaneParse';

/**
 * The namespace istiod runs in, found from its `app=istiod` label across the
 * cluster; only a running istiod counts (`controlPlaneNamespace`). Accounts
 * that cannot list Deployments cluster-wide get `istio-system`, as before.
 */
export function useControlPlaneNamespace(): {
  namespace: string;
  /** Every namespace an istiod was found in, scaled to zero or not, `namespace` among them unless it is the fallback. */
  istiodNamespaces: string[];
  /** Mesh config ConfigMaps in `namespace` that no running istiod reads; see `stoppedMeshConfigNames`. */
  stoppedMeshConfigs: string[];
  /** Mesh config ConfigMaps the running istiods in `namespace` read; see `runningMeshConfigNames`. */
  runningMeshConfigs: string[];
  loading: boolean;
  /**
   * The lookup found no istiod and could have missed one: it failed somewhere
   * (403, 5xx, dropped), or cluster settings limited it to some namespaces.
   */
  unknown: boolean;
  /** Cluster settings limited the lookup to the namespaces they allow. */
  scoped: boolean;
  /** The lookup was refused with a 403 somewhere. */
  denied: boolean;
  /** `namespace` was found, not the fallback; see `controlPlaneNamespaceKnown`. */
  known: boolean;
  /** How far the cluster-wide lookup got; `loading` also while Headlamp probes the apiVersion. */
  discovery: ListState;
  forbiddenNamespaces: string[];
} {
  const query = K8s.ResourceClasses.Deployment.useList({ labelSelector: ISTIOD_SELECTOR });
  const [istiods] = query;
  const clusters = K8s.useSelectedClusters();
  const lookup = listState(query);
  // With allowed namespaces set, Headlamp lists Deployments only there.
  const scoped = namespacesScoped(query, clusters, getAllowedNamespaces);

  return useMemo(() => {
    const errors = query.errors ?? [];
    const istiodFound = (istiods ?? []).some(isIstiod);
    const runningIstiodFound = hasRunningIstiod(istiods ?? []);
    const forbidden = errors.some(error => error?.status === 403);
    const namespace = controlPlaneNamespace(istiods ?? []);
    return {
      namespace,
      istiodNamespaces: istiodNamespaces(istiods ?? []),
      stoppedMeshConfigs: stoppedMeshConfigNames(istiods ?? [], namespace),
      runningMeshConfigs: runningMeshConfigNames(istiods ?? [], namespace),
      // Headlamp lists start from placeholder data, so isLoading stays false
      // while a failing request is retried; the list state does not.
      loading: query.isLoading || lookup === 'loading',
      unknown: !istiodFound && (isIncomplete(lookup) || (scoped && lookup === 'complete')),
      scoped,
      denied: forbidden,
      known: controlPlaneNamespaceKnown(runningIstiodFound, lookup, scoped),
      discovery: lookup,
      forbiddenNamespaces: forbiddenDataPlaneNamespaces(errors),
    };
  }, [istiods, query.errors, query.isLoading, lookup, scoped]);
}
